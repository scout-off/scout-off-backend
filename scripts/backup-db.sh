#!/usr/bin/env bash
# --- USAGE START ---
# backup-db.sh — Back up the ScoutOff database (SQLite file or PostgreSQL).
#
# Supports both local filesystem destinations and S3/GCS URIs:
#   Local:  BACKUP_DEST=/var/backups/scout-off
#   AWS S3: BACKUP_DEST=s3://my-bucket/scout-off-backups
#   GCS:    BACKUP_DEST=gs://my-bucket/scout-off-backups
#
# When DB_DRIVER=postgres the script produces a logical dump with
# `pg_dump --format=custom`, writes a SHA-256 checksum sidecar, optionally
# encrypts the dump (BACKUP_ENCRYPTION=age|gpg), and invokes an optional
# upload hook (BACKUP_UPLOAD_HOOK) so any storage backend can be plugged in.
#
# Every backup is verified immediately after creation (SQLite: PRAGMA
# integrity_check plus row-count spot-checks; Postgres: restore into a
# throwaway database and run integrity checks). Use --verify-only to run a
# restore-verification drill against an existing backup without creating one.
#
# Environment variables:
#   DB_DRIVER          sqlite (default) or postgres
#   DB_PATH            Path to the SQLite database file (default: scout-off.db)
#   DATABASE_URL       PostgreSQL connection string (or standard PG* env vars)
#   BACKUP_DEST        Destination directory or bucket URI (required for backup mode)
#   BACKUP_ENCRYPTION  Optional: age | gpg (encrypts the dump before upload)
#   BACKUP_UPLOAD_HOOK Optional: command invoked as `$HOOK <file> <remote-name>`
#
# Usage:
#   DB_PATH=/data/scout-off.db BACKUP_DEST=/var/backups/scout-off ./scripts/backup-db.sh
#   DB_DRIVER=postgres DATABASE_URL=postgres://... BACKUP_DEST=/var/backups/scout-off ./scripts/backup-db.sh
#   ./scripts/backup-db.sh --verify-only /var/backups/scout-off/scout-off-20250720T120000Z.db
#   ./scripts/backup-db.sh --verify-only s3://my-bucket/scout-off-backups/scout-off-20250720T120000Z.db
#
# Exit codes:
#   0  Success (backup created and verified, or standalone verify passed)
#   1  Validation, copy, or verification failure
# --- USAGE END ---

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# ─── Configuration ────────────────────────────────────────────────────────────

DB_DRIVER="${DB_DRIVER:-sqlite}"
DB_PATH="${DB_PATH:-scout-off.db}"
BACKUP_DEST="${BACKUP_DEST:-}"
BACKUP_ENCRYPTION="${BACKUP_ENCRYPTION:-}"
BACKUP_UPLOAD_HOOK="${BACKUP_UPLOAD_HOOK:-}"
TIMESTAMP="$(date -u +%Y%m%dT%H%M%SZ)"
DB_BASENAME="$(basename "${DB_PATH}" .db)"
BACKUP_FILENAME="${DB_BASENAME}-${TIMESTAMP}.db"
VERIFY_ONLY=false
BACKUP_TO_VERIFY=""

# ─── Helpers ────────────────────────────────────────────────────────────────────

log() {
  echo "[backup-db] $*"
}

fail() {
  echo "[backup-db] ERROR: $*" >&2
  exit 1
}

require_sqlite3() {
  if ! command -v sqlite3 &>/dev/null && ! command -v python3 &>/dev/null; then
    fail "'sqlite3' CLI (or python3 fallback) is required to create and verify backups."
  fi
}

require_pg_tools() {
  if ! command -v pg_dump &>/dev/null; then
    fail "'pg_dump' is required for PostgreSQL backups."
  fi
  if ! command -v psql &>/dev/null; then
    fail "'psql' is required for PostgreSQL backups."
  fi
}

table_count() {
  local db_path="$1"
  local table="$2"
  local output
  local status

  # Capture output and exit code separately so we can distinguish
  # "query succeeded and returned 0" from "query failed" (locked DB,
  # corrupt file, missing table, etc.).  The previous implementation
  # used `2>/dev/null || echo "0"`, which silently masked any failure
  # and returned 0 — indistinguishable from a genuinely empty table.
  output="$(bash "${SCRIPT_DIR}/sqlite-cli.sh" "${db_path}" "SELECT COUNT(*) FROM \"${table}\";" 2>&1)"
  status=$?

  if [[ "${status}" -ne 0 ]]; then
    fail "table_count() query failed for table '${table}' in '${db_path}' (exit ${status}): ${output}"
  fi

  echo "${output}"
}

capture_source_counts() {
  EXPECT_PLAYERS="$(table_count "${DB_PATH}" "players")"
  EXPECT_EVENTS="$(table_count "${DB_PATH}" "events")"
  EXPECT_MIGRATIONS="$(table_count "${DB_PATH}" "migrations")"
}

write_counts_file() {
  local counts_path="$1"
  cat > "${counts_path}" <<EOF
players=${EXPECT_PLAYERS}
events=${EXPECT_EVENTS}
migrations=${EXPECT_MIGRATIONS}
EOF
}

upload_counts_sidecar() {
  local counts_path="$1"
  local remote_name="${BACKUP_FILENAME}.counts"

  if [[ "${BACKUP_DEST}" == s3://* ]]; then
    aws s3 cp "${counts_path}" "${BACKUP_DEST}/${remote_name}" || fail "Failed to upload counts sidecar to S3."
  elif [[ "${BACKUP_DEST}" == gs://* ]]; then
    gsutil cp "${counts_path}" "${BACKUP_DEST}/${remote_name}" || fail "Failed to upload counts sidecar to GCS."
  else
    cp "${counts_path}" "${BACKUP_DEST}/${remote_name}" || fail "Failed to write counts sidecar locally."
  fi
}

run_verification() {
  local backup_location="$1"
  local counts_file="${2:-}"

  BACKUP_FILE="${backup_location}" \
    COUNTS_FILE="${counts_file}" \
    EXPECT_PLAYERS="${EXPECT_PLAYERS:-}" \
    EXPECT_EVENTS="${EXPECT_EVENTS:-}" \
    EXPECT_MIGRATIONS="${EXPECT_MIGRATIONS:-}" \
    bash "${SCRIPT_DIR}/verify-backup.sh" "${backup_location}" || fail "Backup verification failed for '${backup_location}'."
}

# ─── PostgreSQL helpers ─────────────────────────────────────────────────────────

pg_psql() {
  if [[ -n "${DATABASE_URL:-}" ]]; then
    psql "${DATABASE_URL}" "$@"
  else
    psql "$@"
  fi
}

pg_table_count() {
  local table="$1"
  local output
  local status

  output="$(pg_psql -tAc "SELECT COUNT(*) FROM \"${table}\";" 2>&1)"
  status=$?
  if [[ "${status}" -ne 0 ]]; then
    fail "pg_table_count() query failed for table '${table}' (exit ${status}): ${output}"
  fi
  echo "${output}"
}

capture_pg_source_counts() {
  EXPECT_PLAYERS="$(pg_table_count "players")"
  EXPECT_EVENTS="$(pg_table_count "events")"
  EXPECT_MIGRATIONS="$(pg_table_count "migrations")"
}

encrypt_file() {
  local src="$1"
  local dest="$2"

  case "${BACKUP_ENCRYPTION}" in
    age)
      command -v age &>/dev/null || fail "BACKUP_ENCRYPTION=age requires the 'age' CLI."
      [[ -n "${AGE_RECIPIENT:-}" ]] || fail "BACKUP_ENCRYPTION=age requires AGE_RECIPIENT to be set."
      age -r "${AGE_RECIPIENT}" -o "${dest}" "${src}" || fail "age encryption failed."
      ;;
    gpg)
      command -v gpg &>/dev/null || fail "BACKUP_ENCRYPTION=gpg requires the 'gpg' CLI."
      [[ -n "${GPG_RECIPIENT:-}" ]] || fail "BACKUP_ENCRYPTION=gpg requires GPG_RECIPIENT to be set."
      gpg --batch --yes --encrypt --recipient "${GPG_RECIPIENT}" --output "${dest}" "${src}" || fail "gpg encryption failed."
      ;;
    "")
      cp "${src}" "${dest}" || fail "Failed to stage backup file."
      ;;
    *)
      fail "Unsupported BACKUP_ENCRYPTION value: '${BACKUP_ENCRYPTION}' (expected age or gpg)."
      ;;
  esac
}

upload_file() {
  local local_path="$1"
  local remote_name="$2"

  if [[ -n "${BACKUP_UPLOAD_HOOK}" ]]; then
    "${BACKUP_UPLOAD_HOOK}" "${local_path}" "${remote_name}" || fail "BACKUP_UPLOAD_HOOK failed for '${remote_name}'."
    return
  fi

  if [[ "${BACKUP_DEST}" == s3://* ]]; then
    command -v aws &>/dev/null || fail "'aws' CLI not found. Install it to use S3 backups."
    aws s3 cp "${local_path}" "${BACKUP_DEST}/${remote_name}" || fail "aws s3 cp failed."
  elif [[ "${BACKUP_DEST}" == gs://* ]]; then
    command -v gsutil &>/dev/null || fail "'gsutil' not found. Install the Google Cloud SDK to use GCS backups."
    gsutil cp "${local_path}" "${BACKUP_DEST}/${remote_name}" || fail "gsutil cp failed."
  else
    mkdir -p "${BACKUP_DEST}" || fail "Could not create backup directory '${BACKUP_DEST}'."
    cp "${local_path}" "${BACKUP_DEST}/${remote_name}" || fail "cp failed."
  fi
}

run_postgres_backup() {
  require_pg_tools

  local pg_basename="scout-off"
  local dump_name="${pg_basename}-${TIMESTAMP}.dump"
  local work_dir
  work_dir="$(mktemp -d)"
  trap 'rm -rf "${work_dir}"' EXIT

  local raw_dump="${work_dir}/${dump_name}"
  local staged_dump="${raw_dump}"
  local final_name="${dump_name}"

  log "Starting PostgreSQL logical backup → '${BACKUP_DEST}/${dump_name}'"

  if [[ -n "${DATABASE_URL:-}" ]]; then
    pg_dump --format=custom --no-owner --no-privileges --file="${raw_dump}" "${DATABASE_URL}" \
      || fail "pg_dump failed."
  else
    pg_dump --format=custom --no-owner --no-privileges --file="${raw_dump}" \
      || fail "pg_dump failed."
  fi

  if [[ -n "${BACKUP_ENCRYPTION}" ]]; then
    staged_dump="${raw_dump}.enc"
    final_name="${dump_name}.enc"
    encrypt_file "${raw_dump}" "${staged_dump}"
  fi

  local checksum
  checksum="$(sha256sum "${staged_dump}" | awk '{print $1}')"
  local checksum_file="${work_dir}/${final_name}.sha256"
  echo "${checksum}  ${final_name}" > "${checksum_file}"

  upload_file "${staged_dump}" "${final_name}"
  upload_file "${checksum_file}" "${final_name}.sha256"

  log "Backup complete: ${BACKUP_DEST}/${final_name} (sha256=${checksum})"

  # Verify by restoring into a throwaway database.
  BACKUP_FILE="${BACKUP_DEST}/${final_name}" \
    BACKUP_CHECKSUM_FILE="${BACKUP_DEST}/${final_name}.sha256" \
    DB_DRIVER=postgres \
    bash "${SCRIPT_DIR}/verify-backup.sh" "${BACKUP_DEST}/${final_name}" \
    || fail "PostgreSQL backup verification failed for '${BACKUP_DEST}/${final_name}'."

  log "PostgreSQL backup verified successfully."
}

# ─── Argument parsing ───────────────────────────────────────────────────────────

while [[ $# -gt 0 ]]; do
  case "$1" in
    --verify-only)
      VERIFY_ONLY=true
      BACKUP_TO_VERIFY="${2:-}"
      if [[ -z "${BACKUP_TO_VERIFY}" ]]; then
        fail "--verify-only requires a backup path or URI argument."
      fi
      shift 2
      ;;
    -h|--help)
      # Extract usage text between marker lines so --help is robust to
      # future edits that add/remove lines from the header comment.
      awk '/^# --- USAGE START ---/{found=1; next} /^# --- USAGE END ---/{exit} found{sub(/^# ?/,""); print}' "$0"
      exit 0
      ;;
    *)
      fail "Unknown argument: $1"
      ;;
  esac
done

if [[ "${VERIFY_ONLY}" == true ]]; then
  if [[ "${DB_DRIVER}" == "postgres" ]]; then
    require_pg_tools
  else
    require_sqlite3
  fi
  run_verification "${BACKUP_TO_VERIFY}"
  exit 0
fi

# ─── Validation ───────────────────────────────────────────────────────────────

if [[ -z "${BACKUP_DEST}" ]]; then
  fail "BACKUP_DEST is not set. Provide a local path or an S3/GCS URI."
fi

if [[ "${DB_DRIVER}" == "postgres" ]]; then
  run_postgres_backup
  exit 0
fi

if [[ ! -f "${DB_PATH}" ]]; then
  fail "Database file not found: ${DB_PATH}"
fi

require_sqlite3
capture_source_counts

log "Starting backup of '${DB_PATH}' → '${BACKUP_DEST}/${BACKUP_FILENAME}'"
log "Source row counts: players=${EXPECT_PLAYERS}, events=${EXPECT_EVENTS}, migrations=${EXPECT_MIGRATIONS}"

# ─── Copy ─────────────────────────────────────────────────────────────────────

COUNTS_FILE="$(mktemp)"
write_counts_file "${COUNTS_FILE}"
trap 'rm -f "${COUNTS_FILE}"' EXIT

if [[ "${BACKUP_DEST}" == s3://* ]]; then
  if ! command -v aws &>/dev/null; then
    fail "'aws' CLI not found. Install it to use S3 backups."
  fi
  aws s3 cp "${DB_PATH}" "${BACKUP_DEST}/${BACKUP_FILENAME}" || fail "aws s3 cp failed."
  upload_counts_sidecar "${COUNTS_FILE}"

elif [[ "${BACKUP_DEST}" == gs://* ]]; then
  if ! command -v gsutil &>/dev/null; then
    fail "'gsutil' not found. Install the Google Cloud SDK to use GCS backups."
  fi
  gsutil cp "${DB_PATH}" "${BACKUP_DEST}/${BACKUP_FILENAME}" || fail "gsutil cp failed."
  upload_counts_sidecar "${COUNTS_FILE}"

else
  mkdir -p "${BACKUP_DEST}" || fail "Could not create backup directory '${BACKUP_DEST}'."
  cp "${DB_PATH}" "${BACKUP_DEST}/${BACKUP_FILENAME}" || fail "cp failed."
  upload_counts_sidecar "${COUNTS_FILE}"
fi

log "Backup complete: ${BACKUP_DEST}/${BACKUP_FILENAME}"

# ─── Verify ───────────────────────────────────────────────────────────────────

if [[ "${BACKUP_DEST}" == s3://* || "${BACKUP_DEST}" == gs://* ]]; then
  run_verification "${BACKUP_DEST}/${BACKUP_FILENAME}"
else
  run_verification "${BACKUP_DEST}/${BACKUP_FILENAME}" "${BACKUP_DEST}/${BACKUP_FILENAME}.counts"
fi

log "Backup verified successfully."
