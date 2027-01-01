# Soroban Smart Contracts

This directory contains the Soroban smart contracts powering the ScoutOff decentralized football scouting platform on Stellar.

## Contracts in this Workspace

- **`shared`**: Common types, error codes, and shared utility helpers.
- **`register`**: Player and scout onboarding and identity registration.
- **`progress`**: Milestone submission, validation, and player progression tracking.
- **`subscription`**: Platform subscriptions and access gating.
- **`connection`**: Scout-to-player connection requests, trial offers, and scouting agreements.
- **`player_token`**: Tokenized player scouting representations and rewards.

---

## Subscription Read Views

In addition to `is_subscribed(scout) -> bool`, the `subscription` contract exposes a read-only view for off-chain consumers (backend dashboard, block explorers, integrators):

- `get_subscription(env: Env, scout: Address) -> Option<SubscriptionRecord>` — returns the stored subscription record (tier, expiry ledger, start) for the given scout, or `None` if the scout has never subscribed. No authorization is required; the read extends the record's TTL like other read entrypoints.

---

## Contract Event Catalogue

The backend indexer depends on the exact topic layout and data shape of every `env.events().publish(...)` call. Any change to an event below is a breaking change for the indexer. For the backend view of these events (decoding, persistence, and handling), see [`docs/events.md`](../docs/events.md).

Backend type names refer to the `CONTRACT_EVENT_TYPES` mapping used by the indexer. "Handled" indicates whether the backend currently processes the event; unhandled events are emitted on-chain but ignored by the indexer.

### `register`

| Event symbol   | Topics (position: type)                             | Data shape                                                  | Emitting function       | Backend type (`CONTRACT_EVENT_TYPES`) | Handled |
| -------------- | --------------------------------------------------- | ----------------------------------------------------------- | ----------------------- | ------------------------------------- | ------- |
| `player_reg`   | 0: `Symbol` (`player_reg`), 1: `Address` (player)   | Tuple: `(player_id: u64, position: Symbol, region: Symbol)` | `register_player`       | `PlayerRegistered`                    | Yes     |
| `profile_upd`  | 0: `Symbol` (`profile_upd`), 1: `Address` (player)  | Tuple: `(player_id: u64, field: Symbol)`                    | `update_profile`        | `PlayerProfileUpdated`                | Yes     |
| `progress_lvl` | 0: `Symbol` (`progress_lvl`), 1: `Address` (player) | Tuple: `(player_id: u64, level: u32)`                       | `update_progress_level` | `PlayerProgressLevelUpdated`          | Yes     |
| `scout_reg`    | 0: `Symbol` (`scout_reg`), 1: `Address` (scout)     | Tuple: `(scout_id: u64, region: Symbol)`                    | `register_scout`        | `ScoutRegistered`                     | Yes     |

### `progress`

| Event symbol     | Topics (position: type)                                  | Data shape                                                   | Emitting function   | Backend type (`CONTRACT_EVENT_TYPES`) | Handled |
| ---------------- | -------------------------------------------------------- | ------------------------------------------------------------ | ------------------- | ------------------------------------- | ------- |
| `milestone_sub`  | 0: `Symbol` (`milestone_sub`), 1: `Address` (player)     | Tuple: `(milestone_id: u64, player_id: u64, kind: Symbol)`   | `submit_milestone`  | `MilestoneSubmitted`                  | Yes     |
| `milestone_appr` | 0: `Symbol` (`milestone_appr`), 1: `Address` (validator) | Tuple: `(milestone_id: u64, player_id: u64, approved: bool)` | `approve_milestone` | `MilestoneApproved`                   | Yes     |
| `milestone_rej`  | 0: `Symbol` (`milestone_rej`), 1: `Address` (validator)  | Tuple: `(milestone_id: u64, player_id: u64, reason: Symbol)` | `reject_milestone`  | `MilestoneRejected`                   | Yes     |

### `connection`

| Event symbol  | Topics (position: type)                            | Data shape                                                   | Emitting function    | Backend type (`CONTRACT_EVENT_TYPES`) | Handled |
| ------------- | -------------------------------------------------- | ------------------------------------------------------------ | -------------------- | ------------------------------------- | ------- |
| `conn_req`    | 0: `Symbol` (`conn_req`), 1: `Address` (scout)     | Tuple: `(connection_id: u64, player_id: u64, scout_id: u64)` | `request_connection` | `ConnectionRequested`                 | Yes     |
| `conn_acc`    | 0: `Symbol` (`conn_acc`), 1: `Address` (player)    | Tuple: `(connection_id: u64, player_id: u64, scout_id: u64)` | `accept_connection`  | `ConnectionAccepted`                  | Yes     |
| `conn_closed` | 0: `Symbol` (`conn_closed`), 1: `Address` (caller) | Tuple: `(connection_id: u64, player_id: u64, scout_id: u64)` | `close_connection`   | `ConnectionClosed`                    | Yes     |
| `trial_offer` | 0: `Symbol` (`trial_offer`), 1: `Address` (scout)  | Tuple: `(connection_id: u64, player_id: u64, terms: Symbol)` | `offer_trial`        | `TrialOffered`                        | Yes     |
| `agreement`   | 0: `Symbol` (`agreement`), 1: `Address` (scout)    | Tuple: `(connection_id: u64, player_id: u64, scout_id: u64)` | `sign_agreement`     | `AgreementSigned`                     | Yes     |

### `subscription`

| Event symbol    | Topics (position: type)                             | Data shape                                              | Emitting function     | Backend type (`CONTRACT_EVENT_TYPES`) | Handled |
| --------------- | --------------------------------------------------- | ------------------------------------------------------- | --------------------- | ------------------------------------- | ------- |
| `subscribed`    | 0: `Symbol` (`subscribed`), 1: `Address` (scout)    | Tuple: `(scout_id: u64, tier: Symbol, expires_at: u64)` | `subscribe`           | `SubscriptionCreated`                 | Yes     |
| `sub_cancel`    | 0: `Symbol` (`sub_cancel`), 1: `Address` (scout)    | Tuple: `(scout_id: u64)`                                | `cancel_subscription` | `SubscriptionCancelled`               | Yes     |
| `fee_upd`       | 0: `Symbol` (`fee_upd`), 1: `Address` (admin)       | Tuple: `(old_fee: i128, new_fee: i128)`                 | `set_fee`             | `FeeUpdated`                          | Yes     |
| `fee_withdrawn` | 0: `Symbol` (`fee_withdrawn`), 1: `Address` (admin) | Tuple: `(recipient: Address, amount: i128)`             | `withdraw_fees`       | `FeesWithdrawn`                       | Yes     |
| `paid_contact`  | 0: `Symbol` (`paid_contact`), 1: `Address` (scout)  | Tuple: `(scout_id: u64, player_id: u64, amount: i128)`  | `pay_to_contact`      | `PaidToContact`                       | Yes     |

> **Alias:** `fee_upd` is the on-chain symbol for the fee-update event; the backend maps it to `FeeUpdated` in `CONTRACT_EVENT_TYPES`. Keep the symbol unchanged when editing the emitter.

### `player_token`

| Event symbol     | Topics (position: type)                             | Data shape                                                          | Emitting function | Backend type (`CONTRACT_EVENT_TYPES`) | Handled |
| ---------------- | --------------------------------------------------- | ------------------------------------------------------------------- | ----------------- | ------------------------------------- | ------- |
| `tokens_issued`  | 0: `Symbol` (`tokens_issued`), 1: `Address` (admin) | Tuple: `(player_id: u64, amount: i128)`                             | `issue_tokens`    | `TokensIssued`                        | Yes     |
| `token_bought`   | 0: `Symbol` (`token_bought`), 1: `Address` (buyer)  | Tuple: `(player_id: u64, amount: i128, price: i128)`                | `buy_token`       | `TokenBought`                         | Yes     |
| `fee_dist`       | 0: `Symbol` (`fee_dist`), 1: `Address` (admin)      | Tuple: `(player_id: u64, recipient: Address, amount: i128)`         | `distribute_fee`  | `FeeDistributed`                      | Yes     |
| `token_transfer` | 0: `Symbol` (`token_transfer`), 1: `Address` (from) | Tuple: `(from: Address, to: Address, player_id: u64, amount: i128)` | `transfer_token`  | `TokenTransferred`                    | Yes     |

### Events currently ignored by the backend

The following events are emitted on-chain but are **not** handled by the indexer today (no entry in `CONTRACT_EVENT_TYPES`). They are listed here so contract authors know the backend does not consume them:

| Contract       | Event symbol    | Emitting function                    | Notes                                            |
| -------------- | --------------- | ------------------------------------ | ------------------------------------------------ |
| `register`     | `admin_upd`     | `set_admin`                          | Admin rotation; ignored by indexer.              |
| `progress`     | `validator_upd` | `add_validator` / `remove_validator` | Validator allowlist changes; ignored by indexer. |
| `subscription` | `paused`        | `pause` / `unpause`                  | Pause state changes; ignored by indexer.         |
| `player_token` | `paused`        | `pause` / `unpause`                  | Pause state changes; ignored by indexer.         |

---

## Error Codes

All contracts return the shared `Error` enum defined in [`shared/src/errors.rs`](shared/src/errors.rs). A failed invocation surfaces the numeric code below. These values are part of the ABI and never change.

| Code | Variant              | Returned by                                                                                                       | Meaning                                                                                              |
| ---- | -------------------- | ----------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| 1    | `AlreadyInitialized` | `initialize` (all contracts)                                                                                      | The contract has already been initialized.                                                           |
| 2    | `NotInitialized`     | Any entrypoint that reads config (all contracts)                                                                  | Called before `initialize`.                                                                          |
| 3    | `PlayerNotFound`     | `register::{get_player, update_profile, update_progress_level}`, `connection::{get_connection, close_connection}` | No player is registered under the given id.                                                          |
| 4    | `NotFound`           | `progress::{submit_milestone, approve_milestone}`                                                                 | The referenced milestone does not exist.                                                             |
| 5    | `InvalidInput`       | Most mutating and paginated entrypoints (all contracts)                                                           | An argument failed validation (empty/oversized string, zero amount, bad fee bps, invalid page size). |
| 6    | `AlreadyVerified`    | `player_token::issue_tokens`, `progress::approve_milestone`                                                       | Tokens were already issued, or the milestone was already approved.                                   |
| 7    | `InsufficientFee`    | `subscription::{subscribe, withdraw_fees}`                                                                        | Payment below the required fee, or withdrawal exceeds collected fees.                                |
| 8    | `NotSubscribed`      | `subscription::cancel_subscription` and subscription access guards                                                | The scout has no active subscription.                                                                |
| 9    | `Unauthorized`       | Admin-only and role-gated entrypoints (all contracts)                                                             | The caller is not the admin or an authorized updater.                                                |
| 10   | `ContractPaused`     | State-changing entrypoints (all contracts)                                                                        | The contract is paused by its admin.                                                                 |
| 11   | `Overflow`           | `player_token::{buy_token, distribute_fee}`, `subscription::{initialize, subscribe, pay_to_contact}`              | A checked arithmetic operation overflowed.                                                           |
| 12   | `InsufficientSupply` | `player_token::buy_token`                                                                                         | Fewer unsold tokens remain than were requested.                                                      |

---

## Rust Toolchain & Reproducibility

The Rust compiler toolchain for this workspace is pinned via [`rust-toolchain.toml`](rust-toolchain.toml):

```toml
[toolchain]
channel = "1.81.0"
targets = ["wasm32-unknown-unknown"]
components = ["rustfmt", "clippy"]
```

### Why Pinning Matters

In Soroban smart contract development, the compiled WASM bytecode and resulting contract hashes depend directly on the compiler version, optimization passes, and code generation settings. Pinning the toolchain guarantees:

1. **Deterministic WASM Hashes**: Contract bytecode hashes match across contributor machines, CI runners, and mainnet deployments.
2. **Consistent Linting & Checks**: `clippy` and `rustfmt` checks evaluate identically across all development environments.
3. **No Drift**: Avoids silent breaking changes from upstream compiler updates.

---

## Building and Testing

When you run `cargo` commands inside the `contracts/` directory, `rustup` automatically resolves and uses the pinned toolchain defined in `rust-toolchain.toml`.

### 1. Build Contracts (WASM)

```bash
cd contracts
cargo build --target wasm32-unknown-unknown --release
```

### 2. Run Unit Tests

Contracts compile to host architectures for native testing:

```bash
cargo test --workspace --lib --target x86_64-unknown-linux-gnu
# Or for macOS (Apple Silicon):
cargo test --workspace --lib --target aarch64-apple-darwin
```

### 3. Run Invariant Fuzz Tests

```bash
cargo test --workspace --tests --target x86_64-unknown-linux-gnu -- invariants
```

---

## How to Update the Toolchain

When upgrading to a new stable Rust toolchain:

1. Update `channel` in [`contracts/rust-toolchain.toml`](rust-toolchain.toml).
2. Update the `toolchain:` input in GitHub Actions workflows:
   - [`.github/workflows/contract-ci.yml`](../.github/workflows/contract-ci.yml)
   - [`.github/workflows/rust.yml`](../.github/workflows/rust.yml)
   - [`.github/workflows/ci.yml`](../.github/workflows/ci.yml)
   - [`.github/workflows/soroban-e2e.yml`](../.github/workflows/soroban-e2e.yml)
3. Update references in [`CONTRIBUTING.md`](../CONTRIBUTING.md).
4. Run `cargo test` and `cargo build --release` to verify compilation, test passes, and bytecode stability.

## Role-based administration

All five contracts share per-contract RBAC from `scout_off_shared::access`.
`DEFAULT_ADMIN` manages roles and WASM upgrades; `PAUSER` controls pausing;
`FEE_MANAGER` controls fees; `VALIDATOR_MANAGER` controls progress validators;
`UPDATER_MANAGER` controls register updater allowlists; `MIGRATOR` controls data
migrations. Initialization grants every role to the initial admin. Removing the
last `DEFAULT_ADMIN` is prohibited, including through self-renunciation.
Existing implicit-admin methods remain as compatibility wrappers; delegated
operators use their explicit `*_as` variants. See [the role and upgrade
runbook](../docs/admin-multisig.md#contract-roles) for API details, role hierarchy,
multisig requirements and the one-time `initialize_roles` bootstrap required by
upgraded instances. Shared and per-contract invariant tests cover membership,
unauthorized operations, role isolation and last-admin protection.

---

## Storage & Migration Notes

### Subscription record: `tx_hash` → `started_ledger`

Soroban contracts cannot observe their own transaction hash. The original
`SubscriptionRecord` field named `tx_hash` was therefore mislabelled: `subscribe()`
populated it with `env.ledger().sequence() as u64`, i.e. a ledger sequence, and
`cancel_subscription` copied that value forward. Readers (tests, backend bindings,
future views) could easily misinterpret it as a real transaction hash.

**Decision (lazy migration under a new key).** The stored layout is _not_ mutated
in place, because Soroban `contracttype` structs are encoded by field name and
renaming a field would break decoding of already-persisted entries. Instead:

- A new type `SubscriptionRecordV2 { tier, expires_at, started_ledger: u32 }` is
  introduced and stored under a new storage key. `started_ledger` is a `u32`
  ledger sequence, matching the value that was previously written to `tx_hash`.
- Reads check the V2 key first and fall back to the legacy `SubscriptionRecord`
  key. When a legacy record is found, it is transparently converted
  (`started_ledger = tx_hash as u32`) and re-written under the V2 key, so the
  migration happens lazily on first read/write of each record.
- Writes (`subscribe`, renewals, `cancel_subscription`) always persist the V2
  layout. Legacy entries are never deleted eagerly; they are superseded by the
  V2 entry once migrated.

**Compatibility guarantees.**

- Records written before the upgrade remain readable, renewable and cancellable
  after the upgrade; a migration test covers a legacy-layout record being read
  and renewed.
- No field named `tx_hash` holds a ledger sequence any more; the public type
  exposes `started_ledger: u32` instead.
- Backend code and generated bindings that referenced `tx_hash` must be updated
  to `started_ledger` (and to the `u32` type). Interface/compat CI checks are
  updated accordingly.

---

## WASM Size Budgets & CI Enforcement

Soroban contracts are limited to **65 KB (65536 bytes)** per contract at deployment. To prevent silent size growth that could eventually exceed this hard limit, we enforce per-contract WASM size budgets in CI.

### Overview

- **Budget file**: [`contracts/wasm-size-budgets.json`](wasm-size-budgets.json)
  - Defines maximum WASM size (in bytes) for each contract.
  - Includes a `_de
