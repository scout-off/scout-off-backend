# Feature Flags

Feature flags are stored in the `feature_flags` table and evaluated by
`src/services/featureFlags.ts`. Each flag has a boolean `enabled` value and an
optional JSON `rules` column. When `rules` is empty or `null`, the flag behaves
exactly like a plain boolean flag.

## Rule syntax

`rules` is an ordered array of rule objects. Rules are evaluated top to bottom
and the first matching rule decides the result. If no rule matches, the flag's
`enabled` value is used as the fallback.

Supported rule keys:

- `allowWallets`: array of wallet addresses. If the caller's account is in the
  list, the flag evaluates to `true`.
- `roles`: array of role names (for example `admin`). If the caller has one of
  the listed roles, the flag evaluates to `true`.
- `percentage`: integer from `0` to `100`. The caller is bucketed deterministically
  using `sha256(flagName + ':' + account) mod 10000 < percentage * 100`.

Unknown keys are rejected by the admin API with `VALIDATION_ERROR`.

## Examples

Allow a specific wallet and roll out to 25% of everyone else:

```json
[
  { "allowWallets": ["0x1234...abcd"] },
  { "percentage": 25 }
]
```

Enable for admins only:

```json
[
  { "roles": ["admin"] }
]
```

## Evaluation behavior

- Rules are compiled and cached per process for O(1) evaluation. The cache is
  invalidated whenever a flag is updated through the admin API.
- Percentage bucketing is deterministic: the same wallet always receives the
  same result for a given flag and percentage.
- Anonymous callers (no authenticated account) skip wallet and percentage rules
  and fall back to the flag's default `enabled` value.
- Allow-list and role rules take precedence over percentage rules when listed
  earlier in the array.

## Admin API

Flags can be created and updated through the existing admin feature flag
endpoints. Every change is audited with the actor, the previous value, and the
new value. Validation failures are returned as `VALIDATION_ERROR`.
