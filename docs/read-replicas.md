# Read Replicas, Replica Lag Handling and the `X-Read-After` Marker

This page documents how the API uses PostgreSQL read replicas, how replica lag is
handled, and how clients can guarantee read-your-writes consistency using the
`X-Read-After` marker.

> **Status:** The configuration variables and the `X-Read-After` middleware
> (`src/middleware/readYourWrites.ts`) are implemented. Routing of read queries
> to replicas is wired through the database layer; if you are running a build
> where replica routing is not yet enabled, all reads fall back to the primary
> and the behaviour below still holds (the marker is simply a no-op).

## Configuration

| Variable                           | Default   | Description                                                                                                                          |
| ---------------------------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `DATABASE_READ_URLS`               | _(empty)_ | Comma-separated list of PostgreSQL connection URLs for read replicas. When empty, all reads go to the primary (`DATABASE_URL`).      |
| `DATABASE_REPLICA_MAX_LAG_SECONDS` | `5`       | Maximum acceptable replication lag (in seconds) for a replica to be considered healthy. Replicas lagging more than this are skipped. |
| `DATABASE_READ_AFTER_SECONDS`      | `10`      | How long (in seconds) the `X-Read-After` marker pins a client's reads to the primary after a write.                                  |

Example:

```env
DATABASE_URL=postgres://user:pass@primary:5432/app
DATABASE_READ_URLS=postgres://user:pass@replica1:5432/app,postgres://user:pass@replica2:5432/app
DATABASE_REPLICA_MAX_LAG_SECONDS=5
DATABASE_READ_AFTER_SECONDS=10
```

## Replica selection and health checks

- Read queries are routed to a replica from `DATABASE_READ_URLS` when one is
  available and healthy; writes always go to the primary.
- Replica health is checked by comparing replication lag against
  `DATABASE_REPLICA_MAX_LAG_SECONDS`. A replica whose lag exceeds the threshold
  is treated as unhealthy and skipped for read routing.
- Selection prefers healthy replicas and falls back to the primary when no
  healthy replica is available.

### When all replicas are unhealthy or lagging

If every replica is unhealthy, unreachable, or lagging beyond
`DATABASE_REPLICA_MAX_LAG_SECONDS`, reads transparently fall back to the
primary. Clients do not need to handle this case specially; it only affects
latency and primary load, not correctness.

## The `X-Read-After` marker (read-your-writes)

Replication is asynchronous, so a read immediately after a write can hit a
replica that has not yet received the change. To avoid stale reads, the API
issues a read-your-writes marker after mutating requests.

### When it is issued

- After a successful write (e.g. `POST`, `PUT`, `PATCH`, `DELETE`) the API sets
  the `X-Read-After` response header.
- The marker is a signed, timestamped token. Its value encodes the time of the
  write and is signed by the server so it cannot be forged or extended by
  clients.

### How clients send it back

Clients should echo the marker on subsequent read requests, either as a header
or as a cookie:

- **Header (recommended for API clients):** send the value received in the
  `X-Read-After` response header back as the `X-Read-After` request header.
- **Cookie (recommended for browsers):** the API also sets an `X-Read-After`
  cookie; browsers send it automatically on same-origin requests.

### How long it pins reads to the primary

While a valid marker is present and within `DATABASE_READ_AFTER_SECONDS` of the
write it represents, the client's reads are pinned to the primary so they see
their own writes. Once the window expires, reads resume normal replica routing.

### Signing and expiry

- Markers are signed server-side; tampered or malformed markers are ignored and
  treated as absent (normal replica routing applies).
- Markers expire after `DATABASE_READ_AFTER_SECONDS`. Expired markers are
  ignored.

## CORS considerations for browser clients

Browser clients on a different origin need the marker exposed and allowed:

- The API must expose the `X-Read-After` response header via
  `Access-Control-Expose-Headers: X-Read-After` so JavaScript can read it.
- The API must allow the `X-Read-After` request header via
  `Access-Control-Allow-Headers` so clients can send it back.
- If using the cookie form across origins, configure
  `Access-Control-Allow-Credentials: true` and send requests with
  `credentials: 'include'`.

## Related documentation

- [PostgreSQL migration guide](./postgres-migration.md)
