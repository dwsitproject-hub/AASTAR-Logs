# AASTAR Logs: HA readiness (API Gateway, two zones, Redis)

**Status:** 3 Dec 2026. Applies *HA, API GW, Redis & DRC — Application Team Guideline v4* to AASTAR Logs, step 1
("Score your app") of its path to HA, plus the plan for steps 2–7. The data migration it depends on is
[MIGRATION-POSTGRES.md](MIGRATION-POSTGRES.md) (phases 1 and 2 run on staging since 30 Nov).

| | Zone A (today) | Zone B |
|---|---|---|
| Frontend | 172.28.80.50, port 3150 | 172.28.96.50 |
| Backend | 172.28.80.51, port 4150 | 172.28.96.51 |
| ALB-Local | VIP 172.28.92.68 | VIP 172.28.103.207 |
| Hostname | `aastar-logs.kpndomain.com` (internal class: office and VPN only) | same |

## 1. The guideline's entry for AASTAR Logs, checked

> *AASTAR Logs — Blocked — 10 services still on SQLite: move to Postgres; lock timers; WebSocket fan-out — L*

| Guideline says | Now | Evidence |
|---|---|---|
| 10 services still on SQLite | **Done on staging, not yet in production.** Accounts, roles, Sheets Config, IP security and the activity log run on PostgreSQL (phase 1); the Google Sheets copies are shared through PostgreSQL with one syncing node and a local read cache per node (phase 2) | `2d9bb3e`, `c08f02c` on SIT; staging `/api/ready` shows `store: postgres`, `sheetsSync: syncing` |
| Lock timers | **Mostly done.** The Sheets sync runs on one node (advisory lock); the activity flush is safe on every node. Left: the activity report claim (two nodes could both e-mail it) | `bulkDataSync.js`, `userActivity.js` |
| WebSocket fan-out | **Half done.** "Data changed" events already reach every node's sockets (each node loads the new copies and broadcasts). Left: the live "who is editing this row" list lives in one node's memory | `realtime.js` |
| — (not mentioned) | **The biggest remaining gap:** Google Sheets writes are queued per process. With two backends, two users on different nodes can be given the same row or write by a row number that another node's delete has just shifted | `sheetMutations.js` ("a second instance would need a shared lock") |
| — (not mentioned) | `/api/ready` returns 503 when the Google sync is older than 5 minutes. As the ALB health check it would take **both** backends out when Google is slow | `server.js` |
| — (not mentioned) | The Docker subnet `172.16.249.0/24` is inside the VPC range 172.16.0.0/12 that v4 forbids | `ASTAR_SUBNET` on both production servers |
| Effort L | **S–M** once production has phases 1 and 2 | §3 |

Verdict: no longer blocked by SQLite. Blocked in production only until the phase-1 cut-over (planned in
MIGRATION-POSTGRES.md), and by the shared write lock below.

## 2. R1–R10 for AASTAR Logs

| # | Rule | Today | Gap and fix | Size |
|---|---|---|---|---|
| R1 | No app ends TLS; trust proxy headers from known hops | ✔ no TLS in the app; `TRUST_PROXY_HOPS` exists (1) | Path becomes user → ALB → FE nginx → ALB internal → BE: `TRUST_PROXY_HOPS=2`; the FE nginx trusts the ALB ranges 172.28.80.0/20 and 172.28.96.0/20 for `X-Forwarded-For`. IP blocking depends on this being right | XS |
| R2 | Same FE image on both FE nodes; no FE state | FE is static files + nginx ✔; `container_name` and host-IP binds fixed in compose | Container name and bind address from env (`ASTAR_*_BIND`), defaults as today | XS |
| R3 | BE only /api + health; FE forwards /api to both BEs | BE serves only `/api` ✔; FE proxies to `BACKEND_URL` = one IP | FE upstream = the ALB internal listener's two zone addresses, retry the other on connect error; WebSocket through the same upstream | S |
| R4 | No session, cache or file in process memory or local disk | Sessions are signed cookies checked against `users.auth_version` ✔; Sheets copies are a cache checked against `mirror.snapshots.version` ✔. In memory: the sheet-write queue ✘, the "who is editing" list ✘, the sign-in rate limits (per node: limits double) and the activity buffer (≤ 1 flush interval lost on a crash) | Write queue and editing list across nodes (§3 A, D); rate limits and activity buffer accepted as per-node (documented) | M |
| R5 | Every job runs once | Sheets sync ✔ (lock); activity flush ✔ (additive upserts); report e-mail ✘ (claim is read-then-write); Apps Script test sync off in production ✔; AIS feed never started ✔; legacy Sheets cache and write queue never started ✔ | Atomic report claim (one `INSERT … ON CONFLICT … WHERE` that only one node can win) | XS |
| R6 | Redis from env | **Not used, and not needed**: no sessions, queues or caches that need Redis | None. The editing list fan-out uses PostgreSQL `LISTEN/NOTIFY`, so the app has one dependency less to fail over | — |
| R7 | DB by hostname, TLS on, reconnect, migrations once | Hostname ✔, pool error handler ✔, migrations once in `release.sh` ✔; **TLS off** (decided 30 Nov: same as the other apps) | **Conflict:** v4 requires TLS with the CA file for Node apps. The code supports it already (`?sslmode=verify-full&sslrootcert=…`); needs the RDS SSL switch-on and the CA mounted — your decision vs. v4 | XS (config) |
| R8 | No fixed IPs; Docker networks outside VPC ranges | `BACKEND_URL` 172.28.80.51, `extra_hosts` pins `dwshub.kpndomain.com` to 172.28.80.50 ✘; subnet 172.16.249.0/24 is inside 172.16.0.0/12 ✘ | Names from env; drop the Hub pin once internal DNS answers inside containers (check below); new /24 from Infra's register outside 172.16.0.0/12 and the office ranges | S |
| R9 | Starts from image + env alone | ✔ since phase 2: an empty node loads its copies from PostgreSQL; settings in `/opt/astar-erp`; schema step idempotent. Images are built on each server (D5 open) | Service-account keys must be on every BE node (same files) | — |
| R10 | Staging = production images and env names | Same image; env names differ: staging has `SHEET_ID_*` seed keys, production `CORS_ORIGINS`, `GOOGLE_CLIENT_ID`, `PASSWORD_AUDIT_HMAC_KEY`, `SMTP_*` | Align the templates (keys present in both, values per environment) | XS |
| — | Health checks | FE `/healthz`; BE `/api/health`, `/api/ready` (includes Google freshness) | FE `/health`; BE `/health/live` and `/health/ready` = database answers and the local copies are loaded, **not** Google freshness; `/api/ready` stays for monitoring | XS |
| — | Graceful stop | ✔ readiness fails on SIGTERM, requests finish, activity flushed, pool closed, hard exit at 10 s | Raise to ~25 s (v4) | XS |
| — | Connection budget | ✔ `DATABASE_POOL_MAX` (10) + the sync lock connection | Two nodes = 22 connections on the shared RDS: check `max_connections` | — |
| — | Weak secrets | ✔ start-up refuses a short `JWT_SECRET`; all nodes must share `JWT_SECRET`, `SESSION_AUDIT_HMAC_KEY`, `PASSWORD_AUDIT_HMAC_KEY` | Same `secrets.production.env` on both BE nodes | — |

**API Gateway candidates:** none. AASTAR Logs has no external callers; the only inbound hook
(`/api/test/apps-script-sheet/events`) is the Apps Script test, switched off in production.

**Every hostname and outside system** (to send to Infra): `aastar-logs.kpndomain.com` (users, Hub redirect
`/api/auth/sso/callback`, launch `/api/auth/sso/login`); `dwshub.kpndomain.com` (SSO, JWKS, SDK); Google Sheets and
OAuth APIs (outbound Internet from both BE nodes); `pgm-d9jn3khh0b3907w4` (ApsaraDB, shared with PCT); optional
`aisstream.io` (not started), SMTP for the activity report (not configured).

## 3. Code and config changes (guideline step 2, on SIT)

Every change keeps today's behaviour by default; the new behaviour comes from env settings used only in Zone B
and after cut-over.

| | Change | Why |
|---|---|---|
| A | **Shared sheet-write lock.** The nine Google Sheets write endpoints take a PostgreSQL advisory lock instead of the per-process queue (same 10 s wait, same 409 "busy" answer). Inside the lock a node first makes sure its local copy is not older than the last write made anywhere: each write records itself and asks the syncing node for an immediate sync; a node whose copy predates the last write waits for the new version (bounded, else 409) | Two nodes must never compute row numbers from different copies |
| B | **Health endpoints:** FE `/health`; BE `/health/live`, `/health/ready` (DB + copies loaded) | ALB checks per v4, independent of Google |
| C | **Atomic report claim** | The activity e-mail is sent once |
| D | **Editing list across nodes** via PostgreSQL `LISTEN/NOTIFY` (only with `DATABASE_URL`) | Users on different nodes see each other's open edits |
| E | **Compose and nginx:** container name and binds from env; FE upstream to two addresses with retry, keepalive 10 s (shorter than the ALB's 75 s), `/api/ws` through the same upstream; `set_real_ip_from` the ALB ranges; `TRUST_PROXY_HOPS` from env; `extra_hosts` optional; graceful stop 25 s | R1, R2, R3, R8 |
| F | **Sync on request:** a write on any node triggers the syncing node's next sync at once instead of within 15 s | Writes appear on every node in seconds |
| G | **Zone B pilot files** in `deploy/zone-b-pilot/` (pre-flight, settings templates, release script for two BE containers, HA check script) copied from PM's and renamed | Guideline steps 4–5 |

### Built on 3 Dec 2026 (SIT, not yet committed)

| | Where | Proof |
|---|---|---|
| A, F | `services/sheetMutations.js` (cross-node advisory lock), `services/bulkDataSync.js` (`ensureFreshForWrite`, sync on request through `LISTEN/NOTIFY`), `services/mirrorStore.js`, migration `0006_sheet_write_order.sql` | `test/sheetWriteLock.test.js`: two processes, 24 concurrent writes, none lost, all numbered; a stale node refuses with 409 |
| B | `server.js` `/health/live`, `/health/ready` (DB + copies, not Google); graceful stop 25 s (`GRACEFUL_STOP_MS`); FE `/health` | Two local nodes: both ready; `/` on the BE answers 404 |
| C | `services/userActivity.js` claims in one `INSERT … ON CONFLICT … WHERE … RETURNING` | Activity tests on SQLite and PostgreSQL |
| D | `services/realtime.js` (`astar_erp_edits` notifications, 75 s expiry, re-announced every 30 s) | `test/realtimeEditsAcrossNodes.test.js` |
| E | `frontend/nginx/backend-upstream.envsh` + both templates (upstream of 1–n servers, retry, keepalive 10 s, trusted ALB ranges); `deploy/ha/` (two-container BE, FE, `REQUIRE_DATABASE_URL`, no volume, no `extra_hosts`, `TRUST_PROXY_HOPS=2`) | nginx 1.27 renders and passes `nginx -t` in today's staging and production settings and behind the ALB; **80 of 80 requests through the frontend while one backend was killed** |

Today's staging and production files are untouched: the new behaviour only starts with `DATABASE_URL` (shared
writes, edits, sync) or with the `deploy/ha` files. Left: G (Zone B pilot scripts) and the decisions in §6.

## 4. Path and gates

| Step | What | Gate |
|---|---|---|
| 0 | Production gets phases 1 and 2 (release, then the data move one week later: MIGRATION-POSTGRES.md P1.1–P1.6) | Production `/api/ready` shows `store: postgres` |
| 1 | This document reviewed by the HA lead | Reviewed |
| 2 | §3 A–G on SIT, deployed to staging with no new env set | Staging unchanged for users |
| 3 | Two-node test on staging: two BE containers on the staging database, the FE pointing at both. Save on one node, read on the other; concurrent creates on both get different VSL IDs; stop one node mid-use; the report e-mail goes once | No errors, no duplicate rows, IDs or e-mails |
| 4 | Zone B pilot (isolated, §5) | Both BE containers healthy, failover passed, nothing reached production |
| 5 | ALB onboarding with the test hostname | Traffic proven through the ALB from the office |
| 6 | Production cut-over in Zone A and B | One FE and one BE stopped: app still works; sync role moves; writes once |
| 7 | Remove the old path: host nginx vhost, fixed IPs, `extra_hosts` | — |

## 5. Zone B pilot: what is specific to AASTAR Logs

| Thing | Pilot setting | Why |
|---|---|---|
| Database | `astar_erp_pilot` on the staging RDS, copied from **staging's** `astar_erp` (production still has its data in SQLite until step 0; after it, a production dump) | Never the production database |
| Google Sheets | **No service-account key on the pilot**, so it cannot read or write any sheet; the pages run on the shared copies already in the copied database | A copied Sheets Config points at production spreadsheets, and the copies-only guard only knows their old IDs |
| Sign-in | The staging Hub with the pilot address added to `astar-erp-staging`'s redirect URIs, or the local dev sign-in on a pilot-only build flag | AASTAR Logs has no password login (switched off on purpose) |
| E-mail | SMTP unset (the report is off) | No real e-mail |
| Docker network | A /24 from Infra's register, outside 172.16.0.0/12 | v4 R8 |
| Ports | Checked with `ss -ltn` on 172.28.96.50/51 first (proposal: FE 3150, BE 14151/14152) | Zone B may run other apps |

## 6. Decisions needed

| # | Decision | Proposal |
|---|---|---|
| H1 | R7 TLS: v4 requires it, 30 Nov decision was "off like the other apps" | Follow v4 at the HA cut-over, together with the other apps on the shared instance |
| H2 | Docker subnet for AASTAR Logs from Infra's register | A /24 outside 172.16.0.0/12 and the office ranges |
| H3 | Pilot sign-in | Staging Hub with a pilot redirect URI |
| H4 | Keep sign-in rate limits per node (limits double with two nodes) or move them to PostgreSQL | Keep per node; IP blocking itself is shared |
| H5 | Fix the copies-only guard for production's current spreadsheet IDs | Do it before the pilot (declined on 30 Nov, but the pilot makes it matter again) |
