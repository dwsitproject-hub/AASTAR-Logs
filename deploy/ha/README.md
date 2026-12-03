# deploy/ha — AASTAR Logs on two nodes

Compose files for running AASTAR Logs on more than one node (docs/HA-READINESS.md). Today's
single-node files in `deploy/production/` and `deploy/staging/` are unchanged.

| File | What |
|---|---|
| `be.compose.yml` | Two backend containers on one BE server, `DATABASE_URL` required, no data volume, health on `/health/ready` |
| `fe.compose.yml` | One frontend container per FE server, `/api` to `ASTAR_BACKEND_SERVERS` (two addresses, retry on the other), `/health` |
| `compose.env.example` | Per-server settings → `$ASTAR_RUN_DIR/.env` |
| `dc.sh` | `deploy/ha/dc.sh be|fe <compose command>` with the settings folder (default `/opt/astar-erp-ha`) |

The settings folder also holds `production.env`, `secrets.production.env` (both with `DATABASE_URL` /
`DATABASE_PASSWORD`, the same `JWT_SECRET`, `SESSION_AUDIT_HMAC_KEY`, `PASSWORD_AUDIT_HMAC_KEY` on every
node) and `service-accounts/` (the same keys on every BE node).

## Before the first start on a server

```bash
# The /24 from Infra's register must not be routed anywhere on this server.
ip route | grep "$(grep ^ASTAR_SUBNET= $ASTAR_RUN_DIR/.env | cut -d= -f2 | cut -d. -f1-3)." || echo "subnet free"
# The ports must be free.
ss -ltn | grep -E ':(14151|14152|3150) ' || echo "ports free"
# The DWS Hub name must resolve inside a container (no extra_hosts in these files).
docker run --rm --network host node:22-bookworm-slim getent hosts dwshub.kpndomain.com
```

If the Hub name does not resolve inside the container, ask Infra for internal DNS on the server before
going on; do not add `extra_hosts` back (HA guideline v4, R8).

## Proved locally on 3 Dec 2026

Two backend processes on one PostgreSQL 18, the production nginx config in front of both:

- both `/health/ready` 200, one node `sheetsSync: syncing`, the other `following`; `/` on the backend 404 (API only);
- 80 requests through the frontend while one backend was killed at request 30: **80 of 80 succeeded**,
  and the other node took over the Sheets sync;
- `test/sheetWriteLock.test.js`: 24 concurrent sheet writes from two processes, none lost; a node whose copy
  may be stale refuses (409) instead of writing.
