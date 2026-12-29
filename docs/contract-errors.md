# Contract Error Codes

Soroban contracts return a numeric error from `contracts/shared/src/errors.rs`.
The table below is the single mapping between those codes and the backend's
`ErrorCode` / HTTP status (`src/utils/contractErrors.ts`).

**The discriminants are part of the on-chain ABI.** New variants must be
appended with a new number and never renumbered or reused — old clients and
already-deployed contracts depend on the current values. `tests/utils/contractErrors.test.ts`
parses the Rust enum and fails if a variant is unmapped, if the backend table has
an extra code, or if a pre-existing value changes.

| Code | Contract variant           | Backend `code`               | HTTP | Meaning                                 |
| ---- | -------------------------- | ---------------------------- | ---- | --------------------------------------- |
| 1    | `AlreadyInitialized`       | `CONFLICT`                   | 409  | Contract is already initialized         |
| 2    | `NotInitialized`           | `INTERNAL_SERVER_ERROR`      | 500  | Contract is not initialized             |
| 3    | `PlayerNotFound`           | `PLAYER_NOT_FOUND`           | 404  | Player not found on-chain               |
| 4    | `NotFound`                 | `NOT_FOUND`                  | 404  | Generic contract resource not found     |
| 5    | `InvalidInput`             | `VALIDATION_ERROR`           | 400  | Contract rejected the input             |
| 6    | `AlreadyVerified`          | `CONFLICT`                   | 409  | Resource is already verified            |
| 7    | `InsufficientFee`          | `INSUFFICIENT_FUNDS`         | 402  | Insufficient funds                      |
| 8    | `NotSubscribed`            | `NOT_SUBSCRIBED`             | 402  | Scout has never subscribed              |
| 9    | `Unauthorized`             | `UNAUTHORIZED`               | 403  | Caller is not authorized                |
| 10   | `ContractPaused`           | `CONTRACT_PAUSED`            | 503  | Contract is paused (see below)          |
| 11   | `Overflow`                 | `INTERNAL_SERVER_ERROR`      | 500  | Arithmetic overflow                     |
| 12   | `InsufficientSupply`       | `INSUFFICIENT_SUPPLY`        | 409  | Not enough unsold tokens                |
| 13   | `ValidatorNotRegistered`   | `VALIDATOR_NOT_REGISTERED`   | 403  | Caller is not a registered validator    |
| 14   | `ValidatorRevoked`         | `VALIDATOR_REVOKED`          | 403  | Validator was revoked                   |
| 15   | `MilestoneNotFound`        | `MILESTONE_NOT_FOUND`        | 404  | No such milestone                       |
| 16   | `MilestoneAlreadyApproved` | `MILESTONE_ALREADY_APPROVED` | 409  | Milestone already approved              |
| 17   | `SelfApprovalForbidden`    | `SELF_APPROVAL_FORBIDDEN`    | 403  | Validator approving their own milestone |
| 18   | `SubscriptionExpired`      | `SUBSCRIPTION_EXPIRED`       | 402  | Subscription expired or was cancelled   |
| 19   | `ContactAlreadyPaid`       | `CONTACT_ALREADY_PAID`       | 409  | Contact with the player already paid    |
| 20   | `FeeBpsOutOfRange`         | `FEE_BPS_OUT_OF_RANGE`       | 400  | Fee is outside 0–10 000 bps             |
| 21   | `ConnectionNotFound`       | `CONNECTION_NOT_FOUND`       | 404  | No such scout–player connection         |
| 22   | `ConnectionAlreadyClosed`  | `CONNECTION_ALREADY_CLOSED`  | 409  | Connection already closed               |
| 23   | `InvalidTier`              | `VALIDATION_ERROR`           | 400  | Subscription tier is not a valid tier   |
| 24   | `InvalidDuration`          | `VALIDATION_ERROR`           | 400  | Subscription duration is out of range   |

## How failures reach clients

`invokeContract()` throws `ContractExecutionError` for simulation, submission
and on-chain failures. The class extracts the numeric code from the RPC error
string (`HostError: Error(Contract, #15)`, `Error(Contract, 15)`, or
`contract error 15`). `src/middleware/errorHandler.ts` then responds with the
mapped `code`, HTTP status and message from the table, so clients see e.g.:

```json
{
  "success": false,
  "error": "Milestone is already approved",
  "code": "MILESTONE_ALREADY_APPROVED",
  "correlationId": "…"
}
```

Service-specific error types (`PaymentError`, `SubscriptionError`,
`ValidatorActionError`, `ContractActionError`) still classify the codes they
care about, but the numeric parsing now goes through
`extractContractErrorCode()` rather than ad-hoc `/#N/` regexes.

## `CONTRACT_PAUSED` (503) and `Retry-After`

A paused contract rejects every state-changing call with `ContractPaused` (code
10). To avoid burning RPC quota on simulations/submissions that are guaranteed
to fail, the backend caches the paused state per contract in the
`contract_state` table. The cache is fed by:

- the on-chain `pause` event (`emit_paused(env, paused)`), decoded per
  `contract_id` and applied within one poll interval — so a pause performed by
  another operator, a multisig or another backend instance is picked up without
  using the admin endpoint;
- the admin pause/unpause endpoints, which update the row optimistically and
  are then confirmed by the event;
- a startup seed that simulates a read of each contract, so a fresh database is
  correct before any event arrives.

Write paths (subscribe, unlock, milestone submit/approve, player register and
profile update, token buy, fee withdrawal) check the cached state **before**
building a transaction and short-circuit with:

- HTTP `503 Service Unavailable`
- `code: "CONTRACT_PAUSED"`
- a `Retry-After` header (seconds) telling clients when it is worth retrying

```json
{
  "success": false,
  "error": "Contract is paused",
  "code": "CONTRACT_PAUSED",
  "correlationId": "…"
}
```

Reads are never blocked by the paused state. Clients should honour
`Retry-After` and back off rather than retrying immediately. The cached state is
exposed in `GET /api/health/dependencies` and via the admin contract-state
endpoint, and transitions emit `contract_paused` / `contract_unpaused` SSE and
webhook events (see `docs/events.md`). The `scout_off_contract_paused{contract}`
gauge reports `1` while a contract is paused and `0` otherwise.

## Adding a variant

1. Append `NewVariant = <next number>,` to the Rust enum with a doc comment.
2. Use it in the contract instead of the closest coarse variant.
3. Add its row to `CONTRACT_ERRORS` (and an `ErrorCode` entry if it is new).
4. If the API needs a dedicated client-visible code, add it to `ErrorCode`.
5. Update this table and run `npm test -- contractErrors`.
