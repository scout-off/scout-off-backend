# Changelog

All notable changes to the ScoutOff backend are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- `CHANGELOG.md` in Keep a Changelog format, replacing the one-off `CHANGES.md`
  implementation notes.

### Changed

- Pull requests now record whether the changelog was updated (see
  `.github/PULL_REQUEST_TEMPLATE.md`).
- Running a saved search (`POST /api/scout/saved-searches/:id/run`) now returns
  the same serialized player shape and pagination/sorting behaviour as
  `GET /api/players`: position aliases are normalized, `sortBy`, `sortOrder`,
  `page`, `pageSize` and cursor parameters are accepted and validated like the
  player-list endpoint, and results are serialized via `serializePlayer`
  (tier names, metadata URI casing) instead of raw player rows. The response
  envelope is unchanged and remains backwards compatible.
- Saved searches now store canonical position values; legacy rows with
  aliases (e.g. `"ST"`, `"striker"`) are normalized when run.
- Bookmarks endpoints now return consistent status codes: creating a bookmark
  returns `201 Created`, and duplicate bookmarks return `409 Conflict` instead
  of `200`/`400`.

### Deprecated

- `CHANGES.md` — historical implementation notes only; new user-facing changes
  belong in this file.

### Removed

### Fixed

- Running a saved search whose stored filter JSON is corrupt now returns
  `422 Unprocessable Entity` with a clear error message instead of `500`.

### Security

## [1.0.0] - 2026-07-27

Baseline release of the ScoutOff backend as documented in
[`docs/history/`](docs/history/) and [`CHANGES.md`](CHANGES.md).

### Added

- Player, scout, subscription, progress and trial-offer APIs with SEP-10 auth.
- Soroban contracts: `register`, `player_token`, `progress`, `subscription`,
  `connection` and `shared`.
- OpenAPI linting with Spectral, request timeouts with `AbortController`
  propagation, a unified cache store, and API docs visibility control.
- GraphQL endpoint, webhooks with dead-letter handling, background jobs,
  rate limiting, audit log, metrics and readiness checks.

[Unreleased]: https://github.com/scout-off/scout-off-backend/compare/v1.0.0...HEAD
[1.0.0]: https://github.com/scout-off/scout-off-backend/releases/tag/v1.0.0