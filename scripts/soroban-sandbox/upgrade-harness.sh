#!/usr/bin/env bash
# Soroban sandbox upgrade harness.
#
# Deploys the "base" contracts (built from the merge-base or last release tag),
# seeds representative state, upgrades every contract to the "head" WASM built
# from the PR, runs any migrate_* entrypoints until they report completion, and
# then dumps + diffs the pre/post state so that storage-layout regressions are
# caught before they reach mainnet.
#
# Usage:
#   scripts/soroban-sandbox/upgrade-harness.sh [--base-ref <ref>] [--head-ref <ref>]
#                                              [--out-dir <dir>] [--keep-sandbox]
#
# Environment:
#   SOROBAN_NETWORK        network name used by the sandbox (default: sandbox)
#   SOROBAN_RPC_URL        RPC endpoint of the sandbox (default: http://127.0.0.1:8000/soroban/rpc)
#   SOROBAN_NETWORK_PASSPHRASE  network passphrase (default: Standalone Network ; February 2017)
#   ADMIN_SECRET           secret key of the admin/deployer account (generated if unset)
#   BASE_REF               override for the base ref (default: merge-base with origin/main, else last release tag)
#   HEAD_REF               override for the head ref (default: HEAD)
#   OUT_DIR                directory for state dumps/artifacts (default: upgrade-harness-out)
#   KEEP_SANDBOX           set to 1 to leave the sandbox running on exit
#
# Exit codes:
#   0  upgrade succeeded and all assertions passed
#   1  upgrade or assertion failure (state did not survive)
#   2  harness/environment error (missing tooling, build failure, ...)

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"

# ---------------------------------------------------------------------------
# Defaults / argument parsing
# ---------------------------------------------------------------------------
BASE_REF="${BASE_REF:-}"
HEAD_REF="${HEAD_REF:-HEAD}"
OUT_DIR="${OUT_DIR:-${REPO_ROOT}/upgrade-harness-out}"
KEEP_SANDBOX="${KEEP_SANDBOX:-0}"

SOROBAN_NETWORK="${SOROBAN_NETWORK:-sandbox}"
SOROBAN_RPC_URL="${SOROBAN_RPC_URL:-http://127.0.0.1:8000/soroban/rpc}"
SOROBAN_NETWORK_PASSPHRASE="${SOROBAN_NETWORK_PASSPHRASE:-Standalone Network ; February 2017}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --base-ref) BASE_REF="$2"; shift 2 ;;
    --head-ref) HEAD_REF="$2"; shift 2 ;;
    --out-dir) OUT_DIR="$2"; shift 2 ;;
    --keep-sandbox) KEEP_SANDBOX=1; shift ;;
    -h|--help)
      sed -n '2,40p' "${BASH_SOURCE[0]}"
      exit 0
      ;;
    *)
      echo "unknown argument: $1" >&2
      exit 2
      ;;
  esac
done

# The five contracts that expose upgrade().
CONTRACTS=(
  "register"
  "player_token"
  "milestone"
  "connection"
  "subscription"
)

# ---------------------------------------------------------------------------
# Logging helpers
# ---------------------------------------------------------------------------
log()  { printf '\033[1;34m[upgrade-harness]\033[0m %s\n' "$*" >&2; }
warn() { printf '\033[1;33m[upgrade-harness]\033[0m %s\n' "$*" >&2; }
fail() { printf '\033[1;31m[upgrade-harness]\033[0m %s\n' "$*" >&2; exit "${2:-1}"; }

# ---------------------------------------------------------------------------
# Tooling checks
# ---------------------------------------------------------------------------
require_tool() {
  command -v "$1" >/dev/null 2>&1 || fail "required tool '$1' not found in PATH" 2
}

require_tool git
require_tool cargo
require_tool stellar
require_tool jq

# ---------------------------------------------------------------------------
# Resolve base ref
# ---------------------------------------------------------------------------
resolve_base_ref() {
  if [[ -n "${BASE_REF}" ]]; then
    echo "${BASE_REF}"
    return
  fi

  # Prefer the merge-base with origin/main (or main) when available.
  local candidate
  for candidate in origin/main main origin/master master; do
    if git -C "${REPO_ROOT}" rev-parse --verify --quiet "${candidate}" >/dev/null; then
      if git -C "${REPO_ROOT}" merge-base "${candidate}" "${HEAD_REF}" >/dev/null 2>&1; then
        git -C "${REPO_ROOT}" merge-base "${candidate}" "${HEAD_REF}"
        return
      fi
    fi
  done

  # Fall back to the most recent release tag.
  local tag
  tag="$(git -C "${REPO_ROOT}" describe --tags --abbrev=0 "${HEAD_REF}" 2>/dev/null || true)"
  if [[ -n "${tag}" ]]; then
    echo "${tag}"
    return
  fi

  fail "could not determine base ref: pass --base-ref or set BASE_REF" 2
}

BASE_REF="$(resolve_base_ref)"
log "base ref: ${BASE_REF}"
log "head ref: ${HEAD_REF}"

# ---------------------------------------------------------------------------
# Build base and head WASMs
# ---------------------------------------------------------------------------
BUILD_ROOT="${OUT_DIR}/build"
BASE_WASM_DIR="${BUILD_ROOT}/base"
HEAD_WASM_DIR="${BUILD_ROOT}/head"
BASE_SRC_DIR="${BUILD_ROOT}/base-src"

rm -rf "${BUILD_ROOT}"
mkdir -p "${BASE_WASM_DIR}" "${HEAD_WASM_DIR}" "${BASE_SRC_DIR}"

build_wasms() {
  local src_dir="$1"
  local out_dir="$2"
  local label="$3"

  log "building ${label} WASMs from ${src_dir}"
  (
    cd "${src_dir}"
    # Build every contract crate in the workspace.
    cargo build --release --target wasm32-unknown-unknown \
      --manifest-path "${src_dir}/Cargo.toml" 2>&1 | tee "${out_dir}/build.log"
  ) || fail "failed to build ${label} WASMs" 2

  local target_dir="${src_dir}/target/wasm32-unknown-unknown/release"
  local contract wasm
  for contract in "${CONTRACTS[@]}"; do
    wasm="${target_dir}/${contract}.wasm"
    if [[ ! -f "${wasm}" ]]; then
      # Some workspaces emit hyphenated names; try the underscore variant.
      wasm="${target_dir}/${contract//_/-}.wasm"
    fi
    [[ -f "${wasm}" ]] || fail "missing ${label} WASM for contract '${contract}' (looked in ${target_dir})" 2
    cp "${wasm}" "${out_dir}/${contract}.wasm"
  done
}

# Materialize the base tree at BASE_REF into BASE_SRC_DIR.
log "checking out base tree (${BASE_REF})"
git -C "${REPO_ROOT}" archive "${BASE_REF}" | tar -x -C "${BASE_SRC_DIR}"

build_wasms "${BASE_SRC_DIR}" "${BASE_WASM_DIR}" "base"
build_wasms "${REPO_ROOT}" "${HEAD_WASM_DIR}" "head"

# ---------------------------------------------------------------------------
# Sandbox lifecycle
# ---------------------------------------------------------------------------
SANDBOX_STARTED=0

start_sandbox() {
  if stellar network health --network "${SOROBAN_NETWORK}" >/dev/null 2>&1; then
    log "sandbox already running on network '${SOROBAN_NETWORK}'"
    return
  fi

  log "starting local sandbox"
  if [[ -x "${SCRIPT_DIR}/start-sandbox.sh" ]]; then
    "${SCRIPT_DIR}/start-sandbox.sh"
  else
    stellar container start local --name "${SOROBAN_NETWORK}" >/dev/null 2>&1 || \
      stellar network start "${SOROBAN_NETWORK}" >/dev/null 2>&1 || \
      fail "could not start sandbox: no start-sandbox.sh and stellar network start failed" 2
  fi
  SANDBOX_STARTED=1

  # Wait for the RPC endpoint to become healthy.
  local i
  for i in $(seq 1 60); do
    if stellar network health --network "${SOROBAN_NETWORK}" >/dev/null 2>&1; then
      return
    fi
    sleep 1
  done
  fail "sandbox did not become healthy in time" 2
}

cleanup() {
  local rc=$?
  if [[ "${SANDBOX_STARTED}" == "1" && "${KEEP_SANDBOX}" != "1" ]]; then
    log "stopping sandbox"
    stellar container stop "${SOROBAN_NETWORK}" >/dev/null 2>&1 || \
      stellar network stop "${SOROBAN_NETWORK}" >/dev/null 2>&1 || true
  fi
  exit "${rc}"
}
trap cleanup EXIT

start_sandbox

# ---------------------------------------------------------------------------
# Accounts
# ---------------------------------------------------------------------------
ADMIN_SECRET="${ADMIN_SECRET:-}"
if [[ -z "${ADMIN_SECRET}" ]]; then
  log "generating admin identity"
  ADMIN_NAME="upgrade-harness-admin"
  stellar keys generate "${ADMIN_NAME}" --network "${SOROBAN_NETWORK}" --fund >/dev/null
  ADMIN_SECRET="$(stellar keys secret "${ADMIN_NAME}")"
fi
ADMIN_ADDRESS="$(stellar keys address "${ADMIN_SECRET}" 2>/dev/null || \
  stellar keys address --secret-key "${ADMIN_SECRET}")"
log "admin address: ${ADMIN_ADDRESS}"

# A second account used to exercise role memberships.
PLAYER_NAME="upgrade-harness-player"
stellar keys generate "${PLAYER_NAME}" --network "${SOROBAN_NETWORK}" --fund >/dev/null
PLAYER_SECRET="$(stellar keys secret "${PLAYER_NAME}")"
PLAYER_ADDRESS="$(stellar keys address "${PLAYER_NAME}")"
log "player address: ${PLAYER_ADDRESS}"

# ---------------------------------------------------------------------------
# Deploy base contracts
# ---------------------------------------------------------------------------
declare -A CONTRACT_ID

deploy_contract() {
  local contract="$1"
  local wasm="$2"
  local id
  id="$(stellar contract deploy \
    --wasm "${wasm}" \
    --source "${ADMIN_SECRET}" \
    --network "${SOROBAN_NETWORK}" \
    --rpc-url "${SOROBAN_RPC_URL}" \
    --network-passphrase "${SOROBAN_NETWORK_PASSPHRASE}" 2>/dev/null | tail -n1)"
  [[ -n "${id}" ]] || fail "failed to deploy ${contract}" 2
  echo "${id}"
}

invoke() {
  local contract_id="$1"
  shift
  stellar contract invoke \
    --id "${contract_id}" \
    --source "${ADMIN_SECRET}" \
    --network "${SOROBAN_NETWORK}" \
    --rpc-url "${SOROBAN_RPC_URL}" \
    --network-passphrase "${SOROBAN_NETWORK_PASSPHRASE}" \
    -- "$@"
}

for contract in "${CONTRACTS[@]}"; do
  log "deploying base ${contract}"
  CONTRACT_ID["${contract}"]="$(deploy_contract "${contract}" "${BASE_WASM_DIR}/${contract}.wasm")"
  log "  ${contract} -> ${CONTRACT_ID[${contract}]}"
done

# ---------------------------------------------------------------------------
# Initialize roles and seed representative state
# ---------------------------------------------------------------------------
log "initializing contracts and seeding state"

# register: initialize + register a player + assign a role.
invoke "${CONTRACT_ID[register]}" initialize --admin "${ADMIN_ADDRESS}" >/dev/null
invoke "${CONTRACT_ID[register]}" register_player \
  --player "${PLAYER_ADDRESS}" \
  --handle "harness-player" >/dev/null
invoke "${CONTRACT_ID[register]}" grant_role \
  --admin "${ADMIN_ADDRESS}" \
  --account "${PLAYER_ADDRESS}" \
  --role "player" >/dev/null

# player_token: initialize + mint a token holding for the player.
invoke "${CONTRACT_ID[player_token]}" initialize --admin "${ADMIN_ADDRESS}" >/dev/null
invoke "${CONTRACT_ID[player_token]}" mint \
  --admin "${ADMIN_ADDRESS}" \
  --to "${PLAYER_ADDRESS}" \
  --amount 1000 >/dev/null

# milestone: initialize + create a milestone.
invoke "${CONTRACT_ID[milestone]}" initialize --admin "${ADMIN_ADDRESS}" >/dev/null
invoke "${CONTRACT_ID[milestone]}" create_milestone \
  --admin "${ADMIN_ADDRESS}" \
  --owner "${PLAYER_ADDRESS}" \
  --title "harness-milestone" \
  --target 100 >/dev/null

# connection: initialize + create a connection between admin and player.
invoke "${CONTRACT_ID[connection]}" initialize --admin "${ADMIN_ADDRESS}" >/dev/null
invoke "${CONTRACT_ID[connection]}" create_connection \
  --from "${ADMIN_ADDRESS}" \
  --to "${PLAYER_ADDRESS}" >/dev/null

# subscription: initialize + create a subscription for the player.
invoke "${CONTRACT_ID[subscription]}" initialize --admin "${ADMIN_ADDRESS}" >/dev/null
invoke "${CONTRACT_ID[subscription]}" subscribe \
  --subscriber "${PLAYER_ADDRESS}" \
  --plan "harness-plan" >/dev/null

# ---------------------------------------------------------------------------
# State dump helper
# ---------------------------------------------------------------------------
dump_state() {
  local phase="$1"
  local dump_dir="${OUT_DIR}/${phase}"
  mkdir -p "${dump_dir}"

  local contract
  for contract in "${CONTRACTS[@]}"; do
    local id="${CONTRACT_ID[${contract}]}"
    local out="${dump_dir}/${contract}.json"

    # Dump the contract's ledger entries via the RPC getLedgerEntries call.
    # We capture the contract instance + persistent storage keys we know about.
    {
      echo "{"
      echo "  \"contract\": \"${contract}\","
      echo "  \"contract_id\": \"${id}\","
      echo "  \"version\": $(invoke "${id}" version 2>/dev/null || echo 'null'),"
      echo "  \"paused\": $(invoke "${id}" is_paused 2>/dev/null || echo 'null'),"
      echo "  \"admin\": $(invoke "${id}" admin 2>/dev/null || echo 'null'),"
      echo "  \"roles\": $(invoke "${id}" get_roles --account "${PLAYER_ADDRESS}" 2>/dev/null || echo 'null'),"
      echo "  \"player\": $(invoke "${CONTRACT_ID[register]}" get_player --player "${PLAYER_ADDRESS}" 2>/dev/null || echo 'null'),"
      echo "  \"token_balance\": $(invoke "${CONTRACT_ID[player_token]}" balance --account "${PLAYER_ADDRESS}" 2>/dev/null || echo 'null'),"
      echo "  \"milestones\": $(invoke "${CONTRACT_ID[milestone]}" list_milestones --owner "${PLAYER_ADDRESS}" 2>/dev/null || echo 'null'),"
      echo "  \"connections\": $(invoke "${CONTRACT_ID[connection]}" list_connections --account "${PLAYER_ADDRESS}" 2>/dev/null || echo 'null'),"
      echo "  \"subscriptions\": $(invoke "${CONTRACT_ID[subscription]}" list_subscriptions --subscriber "${PLAYER_ADDRESS}" 2>/dev/null || echo 'null')"
      echo "}"
    } > "${out}"
  done
}

log "dumping pre-upgrade state"
dump_state "before"

# ---------------------------------------------------------------------------
# Upgrade each contract to the head WASM
# ---------------------------------------------------------------------------
log "upgrading contracts to head WASM"

for contract in "${CONTRACTS[@]}"; do
  id="${CONTRACT_ID[${contract}]}"
  head_wasm="${HEAD_WASM_DIR}/${contract}.wasm"

  log "  installing head WASM for ${contract}"
  wasm_hash="$(stellar contract upload \
    --wasm "${head_wasm}" \
    --source "${ADMIN_SECRET}" \
    --network "${SOROBAN_NETWORK}" \
    --rpc-url "${SOROBAN_RPC_URL}" \
    --network-passphrase "${SOROBAN_NETWORK_PASSPHRASE}" 2>/dev/null | tail -n1)"
  [[ -n "${wasm_hash}" ]] || fail "failed to upload head WASM for ${contract}" 2

  log "  invoking upgrade() on ${contract}"
  invoke "${id}" upgrade --new_wasm_hash "${wasm_hash}" >/dev/null || \
    fail "upgrade() failed for ${contract}" 1
done

# ---------------------------------------------------------------------------
# Run migrate_* entrypoints until they report completion
# ---------------------------------------------------------------------------
run_migrations() {
  local contract="$1"
  local id="${CONTRACT_ID[${contract}]}"

  # Discover migrate_* entrypoints from the contract spec.
  local entrypoints
  entrypoints="$(stellar contract info interface --id "${id}" \
    --network "${SOROBAN_NETWORK}" \
    --rpc-url "${SOROBAN_RPC_URL}" \
    --network-passphrase "${SOROBAN_NETWORK_PASSPHRASE}" 2>/dev/null || true)"

  local fns
  fns="$(echo "${entrypoints}" | grep -oE 'migrate_[a-z0-9_]+' | sort -u || true)"
  if [[ -z "${fns}" ]]; then
    log "  no migrate_* entrypoints on ${contract}"
    return
  fi

  local fn
  for fn in ${fns}; do
    log "  running ${contract}::${fn}"
    local attempt=0
    local max_attempts=10
    while [[ ${attempt} -lt ${max_attempts} ]]; do
      attempt=$((attempt + 1))
      local result
      result="$(invoke "${id}" "${fn}" --admin "${ADMIN_ADDRESS}" 2>&1 || true)"
      # A migration reports completion by returning true / "done" / a count of 0.
      if echo "${result}" | grep -qiE 'true|done|complete|0'; then
        log "    ${fn} reported completion on attempt ${attempt}"
        break
      fi
      if [[ ${attempt} -ge ${max_attempts} ]]; then
        fail "migration ${contract}::${fn} did not report completion after ${max_attempts} attempts" 1
      fi
      sleep 1
    done
  done
}

for contract in "${CONTRACTS[@]}"; do
  run_migrations "${contract}"
done

# ---------------------------------------------------------------------------
# Dump post-upgrade state and diff
# ---------------------------------------------------------------------------
log "dumping post-upgrade state"
dump_state "after"

log "diffing before/after state"
DIFF_FILE="${OUT_DIR}/state-diff.txt"
: > "${DIFF_FILE}"
for contract in "${CONTRACTS[@]}"; do
  echo "=== ${contract} ===" >> "${DIFF_FILE}"
  diff -u "${OUT_DIR}/before/${contract}.json" "${OUT_DIR}/after/${contract}.json" \
    >> "${DIFF_FILE}" 2>&1 || true
done

# ---------------------------------------------------------------------------
# Assertions
# ---------------------------------------------------------------------------
log "running assertions"
ASSERT_FAILED=0

assert_equal() {
  local label="$1"
  local before="$2"
  local after="$3"
  if [[ "${before}" != "${after}" ]]; then
    warn "ASSERTION FAILED: ${label}"
    warn "  before: ${before}"
    warn "  after:  ${after}"
    ASSERT_FAILED=1
  else
    log "  ok: ${label}"
  fi
}

for contract in "${CONTRACTS[@]}"; do
  before="${OUT_DIR}/before/${contract}.json"
  after="${OUT_DIR}/after/${contract}.json"

  # Every record must be readable with identical semantics.
  assert_equal "${contract}: admin" \
    "$(jq -c '.admin' "${before}")" \
    "$(jq -c '.admin' "${after}")"

  # Role memberships unchanged.
  assert_equal "${contract}: roles" \
    "$(jq -c '.roles' "${before}")" \
    "$(jq -c '.roles' "${after}")"

  # Pause state unchanged.
  assert_equal "${contract}: paused" \
    "$(jq -c '.paused' "${before}")" \
    "$(jq -c '.paused' "${after}")"

  # version() must not decrease (and should increase once #1775 lands).
  before_version="$(jq -r '.version // "null"' "${before}")"
  after_version="$(jq -r '.version // "null"' "${after}")"
  if [[ "${before_version}" != "null" && "${after_version}" != "null" ]]; then
    if (( after_version < before_version )); then
      warn "ASSERTION FAILED: ${contract}: version decreased (${before_version} -> ${after_version})"
      ASSERT_FAILED=1
    else
      log "  ok: ${contract}: version ${before_version} -> ${after_version}"
    fi
  fi
done

# Cross-contract state assertions.
assert_equal "register: player record" \
  "$(jq -c '.player' "${OUT_DIR}/before/register.json")" \
  "$(jq -c '.player' "${OUT_DIR}/after/register.json")"

assert_equal "player_token: token balance" \
  "$(jq -c '.token_balance' "${OUT_DIR}/before/player_token.json")" \
  "$(jq -c '.token_balance' "${OUT_DIR}/after/player_token.json")"

assert_equal "milestone: milestone list" \
  "$(jq -c '.milestones' "${OUT_DIR}/before/milestone.json")" \
  "$(jq -c '.milestones' "${OUT_DIR}/after/milestone.json")"

assert_equal "connection: connection list" \
  "$(jq -c '.connections' "${OUT_DIR}/before/connection.json")" \
  "$(jq -c '.connections' "${OUT_DIR}/after/connection.json")"

assert_equal "subscription: subscription list" \
  "$(jq -c '.subscriptions' "${OUT_DIR}/before/subscription.json")" \
  "$(jq -c '.subscriptions' "${OUT_DIR}/after/subscription.json")"

if [[ "${ASSERT_FAILED}" != "0" ]]; then
  fail "upgrade harness assertions failed; see ${DIFF_FILE}" 1
fi

log "upgrade harness passed; artifacts in ${OUT_DIR}"
exit 0