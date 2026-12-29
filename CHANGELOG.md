# Changelog

All notable changes to this project will be documented in this file.

## [Unreleased]

### Changed

- **Recommendations API (#1983):** `getScoutRecommendations` now serializes recommended players with the shared `serializePlayer` helper, so recommendation items share the same player schema as the player list/search endpoints. Recommendation-specific data (`score` and optional `reasons` indicating matched signals) is returned under a nested `recommendation` object.

### Breaking Changes

- **Recommendations API (#1983):** Recommendation response items previously used hand-built, mixed-casing keys (`player_id`, `stellar_address`, `tier`, `score`, …). These are now replaced by the shared player schema plus a nested `recommendation` object. Clients consuming recommendation items must update to the shared player field names and read `score`/`reasons` from `recommendation`. The OpenAPI schema now `$ref`s the shared Player schema for recommendation items.
