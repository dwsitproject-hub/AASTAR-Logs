# AASTAR Logs: moving production data from SQLite to ApsaraDB PostgreSQL

**Status:** plan, 30 Nov 2026. It answers the infrastructure review *AASTAR Logs — Production Data Still on SQLite*
(30 Nov 2026) and replaces the phasing in [TECHNICAL-DESIGN.md](TECHNICAL-DESIGN.md) §11, which was written before
staging and production existed. The code changes keep their IDs from TECHNICAL-DESIGN.md §4.6 (C-2 … C-9).

| | Staging | Production |
|---|---|---|
| Backend | 172.28.92.57, container `astar-erp-backend-staging`, volume `astar-erp-staging-data` | 172.28.80.51 (ECS-DB), container `astar-erp-backend`, volume `astar-erp-production-data` |
| RDS | `pgm-d9jx9o06qae8gf3h…`, database `astar_erp` (instance shared with other apps) | `pgm-d9jn3khh0b3907w4…`, database `astar_erp` |
| Accounts | `astar_erp_owner` (migrations), `astar_erp_app` (runtime), `astar_erp_read` | same names |
| Deploy | `deploy/staging/backend/deploy.sh` (branch `SIT`) | `deploy/production/release.sh be <tag>` |

## 1. The review, checked against the code

The review is right about the risk and the direction. Several details are outdated or missing, and they change the
plan: the database schema is already in place, most of the SQLite data is a rebuildable copy of Google Sheets, and
the hard part of running two backend nodes is the background jobs, not the database.

| Review says | Verdict | What the code and servers show |
|---|---|---|
| Production reads and writes SQLite in the backend container; `astar_erp` exists but is unused | ✔ Correct | `DB_PATH=/app/data/erp.db`; only `scripts/db-migrate.js` loads `pg` |
| Backups sit on the same server | ✔ Correct, the most urgent point | `backup.sh` writes to `/opt/astar-erp/backups` on ECS-DB |
| RDS connection uses `sslmode=disable` | ✔ Correct, kept on purpose | SSL is off on both RDS instances, as for every other app on them (staging's and production's instances are both shared, production's with PCT). Decided 30 Nov 2026: no SSL, same as the other apps; traffic stays on the private network |
| "Run `migrate.js` (0001–0003) against `astar_erp`" | ✘ Already done | `release.sh be` (production) and `deploy.sh` (staging) apply the migrations on every backend release; production has run them since v1.0.0 (13 Nov) |
| "28 backend files load `better-sqlite3`" | ~ Roughly | 30 files, but 2 are in `rollback-archive-20260705/` and 3 are one-off scripts. About 25 runtime files, and most of them only read the Sheets copies (phase 2), not the data that exists only here (phase 1) |
| Copy `erp.db`, `login_security.db`, `user_activity.db` | ✔ Right files, but not all of `erp.db` | `erp.db` also holds `sheet_cache` and legacy tables that are not copied (§2) |
| "Decide what to do with `DB6.db`, `vessel_links.db`" | Answered | Every file under `data/databases/` (`DB1…DB10.db`) is a copy of a Google Sheets range, rebuilt on each sync; `vessel_links.db` is rebuilt after each sync. `master_matching.db` and `shpt_file.db` (not in the review) are built from those copies. None holds data that exists nowhere else |
| Freeze writes, run the copy, size the downtime | ~ Simpler than it sounds | Business data is written to Google Sheets, which stay the system of record. Production started fresh on 13 Nov, so the data to copy is small: users, roles, Sheets Config, IP security, ~3 weeks of activity log. The copy takes seconds; the window is a 15–30 minute maintenance stop |
| Two nodes: advisory lock on `sheetsCache.js` and `userActivity.js` timers; WebSocket path | ~ Incomplete | Seven timers need a single runner, not two (§5); the Sheets write queue is held in memory; the live "who is editing" list in `realtime.js` is per node |
| "Done = no `.db` written, empty volume" | ✔ As the final goal | It needs phases 1 **and** 2. After phase 1 alone the volume still holds the Sheets copies (rebuildable, but still files) |
| "Rehearse on staging with a copy of production data" | ✘ Not as written | Production's activity log holds personal data (emails, IP addresses); staging is less protected. Rehearse on staging with staging's own data, and run the copy against production in a dry run inside production (§4, step P1.3) |

What the review does not mention:

- **Google Sheets quota.** Two nodes each running the sync double the Sheets API reads. On 20 Nov three
  instances sharing one service account already exceeded the ~60 reads per minute limit. One sync runner is a
  requirement, not an optimisation.
- **Pending Sheets writes are held in memory** (`services/writeQueue.js`). A crash loses writes that were not yet
  flushed, with one node or two. An outbox table in PostgreSQL fixes that.
- **Duplicate side effects on two nodes:** the activity report e-mail would be sent twice, and the AIS feed
  (`aisStream.js`) would open two subscriptions.
- **Per-node caches** keyed on SQLite file signatures (C-4): after a sync on node A, node B would keep serving old
  dashboards.
- **Rolling frontend deploys** across two FE nodes: for a moment the nodes serve different releases, so a browser
  can ask one node for a file only the other has. The stale-chunk reload (Nov 2026) hides most of it; deploy both FE
  nodes together, or keep the previous release's `/assets/` for a day.

## 2. What is in SQLite today

| File (in `/app/data`) | Tables | Exists only here? | In PostgreSQL | Phase |
|---|---|---|---|---|
| `erp.db` | `users`, `roles`, `spreadsheet_sources`, `spreadsheet_source_changes`, `app_migrations` | **Yes**: accounts, page access, Sheets Config and its history | `app.*` (0001–0003) | 1: copy |
| `erp.db` | `sheet_cache` | No: cache of Sheets reads | not needed | 1: rebuilt on start |
| `erp.db` | `sheets_config`, `users_google_only`, `apps_script_sheet_*` | Legacy / test feature, unused in production | `app.*` exists | 1: copy if not empty, else skip |
| `login_security.db` | `login_ip_security`, `login_ip_allowlist` | **Yes**: IP blocks, allowlist | `security.*` | 1: copy |
| `user_activity.db` | `authentication_events`, `page_visit_events`, `user_action_events`, `session_cookie_events`, `failed_login_attempts`, `daily_user_activity`, `activity_time_buckets`, `report_runs`, `periodic_report_runs` | **Yes**: audit trail | `audit.*`, monthly partitions | 1: copy |
| `databases/DB1…DB10.db` | one table per Sheets range + `_columns`, `_database_meta` | No: rebuilt by every sync | `mirror.*` | 2: rebuilt by sync |
| `databases/vessel_links.db` | `links`, `parent_nodes`, `child_nodes` | No: rebuilt after each sync | `links.*` | 2: rebuilt |
| `master_matching.db`, `shpt_file.db` | `matches`, `rows`, `_meta` | No: built from the copies | to add (migration 0004) | 2: rebuilt |

Before planning the window, measure production (BE 172.28.80.51, read-only):

```bash
docker exec astar-erp-backend node -e "
const D = require('better-sqlite3');
for (const f of ['erp.db', 'login_security.db', 'user_activity.db']) {
  const d = new D('/app/data/' + f, { readonly: true, fileMustExist: true });
  for (const { name } of d.prepare(\"SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name\").all())
    console.log(f.padEnd(18), name.padEnd(30), d.prepare('SELECT COUNT(*) AS c FROM \"' + name + '\"').get().c);
}"
docker exec astar-erp-backend du -sh /app/data /app/data/databases
```

## 3. Target

- One PostgreSQL database `astar_erp` per environment holds everything: `app`, `security` and `audit` (copied
  once) and `mirror` and `links` (rebuilt by the sync). The backend container gets an empty, throw-away volume.
- Runtime connection: `DATABASE_URL` with `astar_erp_app` (no DDL rights), `sslmode=disable` like the other apps (§4, phase 0).
  Migrations keep `MIGRATION_DATABASE_URL` with `astar_erp_owner`.
- One `pg` pool behind one data-access module (`backend/db/pg/`), with repositories per area. The rest of the code
  stops opening database files.
- Background jobs run on exactly one node at a time, chosen by a PostgreSQL advisory lock. Every node serves
  requests.
- Google Sheets remain the system of record for business data; nothing in this plan changes what is written there.

## 4. Phases

Each phase goes to **staging first** (branch `SIT`, `deploy.sh`), is tested there for at least three working days,
and then goes to **production** as a release tag (`release.sh be vX.Y.Z`, then `fe`). Staging and production never
share an RDS database or a service account.

| Phase | Scope | Effort | Staging | Production |
|---|---|---|---|---|
| **0. Protect now** | Encrypted off-server backups on the NAS | ½ day | week 49 | week 49 |
| **1. Data that exists only in SQLite** | C-2, C-6, C-8, C-9 — code built 30 Nov, on SIT | 6–8 days | week 51 | week 2 (2027), one evening |
| **2. Sheets copies (shared copy + local cache)** | Migration 0005, mirror store, sync lock — built 30 Nov, on SIT | 3–4 days | after phase 1 | with or after phase 1 |
| **3. Ready for two nodes** | Job leader, write outbox, realtime fan-out | 4–6 days | week 5 + HA tests | joins topology v3 |

Sizes assume one developer. Weeks are ISO weeks (week 49 = 30 Nov–6 Dec 2026). Business freeze dates around year end
may move phase 1 to production.

### Phase 0. Protect the data now (no code change)

| Step | Where | What |
|---|---|---|
| P0.1 | Production BE | `deploy/production/backup-offsite.sh`, run from the 01:30 cron right after `backup.sh`: the newest backup, tar + AES-256 (`openssl enc`, PBKDF2), to `/mnt/synology-apps/AASTAR-LOGS/backups/` on the Synology NAS (the host's existing mount of share `APPs`), 30 days kept. The passphrase is in `/root/.astar-erp-backup.pass` and in the IT password manager. Restore test: decrypt one copy and check the SQLite files (§13 of the production guide) |
| P0.2 | Staging BE | Optional (staging data is re-creatable): the same script with `DEST` pointing at `APPs/dev/AASTAR-LOGS/backups` |
| — | RDS | No SSL change: SSL stays off, the same as the other apps on these instances (decided 30 Nov 2026) |

Exit: last night's backup is on the NAS, encrypted, and a decrypted copy opens. **Production done 30 Nov 2026:** encrypted copy on the NAS, restore test passed (integrity `ok` on all three files, 11 users), cron installed, the other apps' NAS mounts unchanged. Before that day production had no backup cron: its only backup was from 20 Nov.

### Phase 1. Accounts, roles, Sheets Config, IP security, activity log → PostgreSQL

**Code — built 30 Nov 2026 on `SIT` (not yet released):**

| Piece | Where | What it does |
|---|---|---|
| One SQL interface, two engines | `backend/db/sql.js` | `get` / `all` / `run` / `tx` over SQLite or PostgreSQL. Statements are written once in portable SQL; rows come back in the same shape from both (booleans 1/0, JSON as text, ISO times). On SQLite a transaction holds other callers until it ends |
| The switch | `backend/db/pg/pool.js`, `db/database.js` (`getAppDb`) | `DATABASE_URL` set → PostgreSQL (pool of 10, 15 s statement timeout, `search_path` app, security, audit; password in `DATABASE_PASSWORD`). Not set → the SQLite files exactly as today |
| Callers, now async | `db/database.js`, `services/{roles,spreadsheetSources,sessionAuth,googleAccountAccess,hubSso,localDevLogin,loginSecurity,userActivity,realtime}.js`, `routes/{auth,users,roles,spreadsheetSources}.js`, `middleware/auth.js`, `server.js`, `scripts/seed-admin.js` | Every read and write of accounts, roles, Sheets Config, IP security and activity goes through the interface. A store failure during a session check answers 503, never a sign-out |
| Start-up | `db/database.js` | SQLite: tables and the old one-time conversions, as before. PostgreSQL: refuses to start without the migrated schema. Both: the recovery account and the Administrator role are enforced on every start |
| Schema alignment | `db/migrations/0004_phase1_store_alignment.sql` | Activity log IP columns become text (the log keeps `Unknown`), `changed_fields` text, the admin-implies-approved check dropped, partitions creatable by the app account |
| Readiness | `server.js` `/api/ready` | Checks the active store and reports `store: postgres` or `sqlite` |
| The copy (C-8) | `backend/scripts/migrate-sqlite-to-postgres.js` | Copies the "copy" tables of §2 in one transaction with ids kept and sequences reset, then compares every table row by row (count + checksum of a canonical form). `--dry-run` rolls back; `--verify-only` changes nothing; refuses non-empty targets unless `--replace`; exit code 0 only when all match |
| Tests | `backend/test/` | 152 tests with PostgreSQL, 131 without (the PostgreSQL ones skip): the SQL layer and store tests run on SQLite and on PostgreSQL 18; `postgresPhase1.test.js` fills the SQLite files through the app, copies, verifies, then runs sign-in, roles, the users route, Hub linking, Sheets Config, IP security and the activity log on PostgreSQL |

What stays in `erp.db` during phase 1: the Sheets cache, the legacy Sheets config table and the Apps Script test
tables. They move (or go) in phase 2. Still open in phase 1: the daily `ensure_month_partitions` call (C-6; until
then rows land in the default partition, which works) and turning the SQLite start-up conversions into numbered
migrations (only needed for a database that has never run on SQLite).

**Staging:**

| Step | What |
|---|---|
| S1.1 | Release the phase-1 code with `deploy.sh`, `DATABASE_URL` still commented: proves nothing changed on SQLite |
| S1.2 | `backup.sh`; `docker compose stop backend`; `docker compose run --rm --no-deps backend node scripts/migrate-sqlite-to-postgres.js --dry-run` (expect `OK - dry run`), then the same without `--dry-run`; uncomment `DATABASE_URL` and `DATABASE_PASSWORD` in `.env.staging`; `docker compose up -d --force-recreate backend` |
| S1.3 | Test: Hub sign-in, local admin sign-in, user approval, role edit and its effect after re-login, Sheets Config edit and history, IP block and unblock, activity report page; restart the container and repeat sign-in. `/api/ready` shows `"store":"postgres"` |
| S1.4 | Rollback drill: comment `DATABASE_URL` out, recreate, confirm it runs on SQLite; then go forward again with `--replace` |

**Production (one evening, announced; 15–30 minutes):**

| Step | What |
|---|---|
| P1.1 | Release the phase-1 tag **without** `DATABASE_URL`, a week before: same behaviour on SQLite, code risk separated from data risk |
| P1.2 | Measure the data (§2) |
| P1.3 | Dry run in production while the app runs: `dc.sh be run --rm --no-deps backend node scripts/migrate-sqlite-to-postgres.js --dry-run`. Nothing is kept; it proves the real data copies |
| P1.4 | Window: maintenance notice → `backup.sh` + `backup-offsite.sh` → `dc.sh be stop` → the copy without `--dry-run` (must end `OK - copied and committed`) → uncomment `DATABASE_URL` in `production.env`, add `DATABASE_PASSWORD` to `secrets.production.env` → `dc.sh be up -d --force-recreate` → `/api/ready` shows `"store":"postgres"` |
| P1.5 | Smoke test: sign in through the Hub, open a page per department, approve a test user, check Admin → Activity shows the copied history |
| P1.6 | Rollback, any time in the first 7 days: comment `DATABASE_URL` out, recreate. Changes made after the cut-over (new users, role edits, activity) are not in SQLite; re-enter them by hand. Owner: IT |

Exit: no reads or writes to `login_security.db` and `user_activity.db`, and none to the account tables of `erp.db`, for
7 days; then those files are archived off-server. `erp.db` itself stays until phase 2 (Sheets cache, legacy tables).

### Phase 2. Sheets copies → PostgreSQL (shared copy, local read cache)

**Design, decided 30 Nov 2026:** PostgreSQL holds the shared copy of every spreadsheet; each backend node keeps a
local read cache of it. The ~6,000 lines of page logic (Vessel Status, Live Vessels, Weekly Ops, Contract Dashboard,
Export Summary, Vessel Matching, Stock Summary and the others) keep reading SQLite files and do not change. The
alternative, rewriting every page to query PostgreSQL (the original C-3 to C-5), was judged 3–4 weeks and high risk
for the same HA result.

```
Google Sheets ──(lock holder only)──▶ local copy DBn.db ──publish──▶ PostgreSQL mirror."dbn__<table>" + mirror.snapshots (version)
                                                                          │
                                       every node: version changed ──load─┘──▶ its own DBn.db ──▶ pages (unchanged)
```

**Built 30 Nov 2026 on `SIT`:**

| Piece | Where | What it does |
|---|---|---|
| Registry | `db/migrations/0005_mirror_snapshots.sql` | `mirror.snapshots` (one row per copy: version, source hash, table and column map, `_database_meta`) and `mirror.sync_state` (the syncing node's per-copy outcome and last good sync). The unused example tables of 0001 are dropped |
| Publish / load | `services/mirrorStore.js` | Publish: the copy's tables replaced in `mirror` (all text columns, an ordinal keeps the row order, names over 63 characters shortened with a hash) and the version moved on, in one transaction; readable by `astar_erp_read` for reporting. Load: one consistent read, rebuilt into exactly the SQLite tables the sync builds, swapped in |
| Sync lock | `services/mirrorStore.js` `SyncLock` | A PostgreSQL advisory lock on its own connection: its holder is the only node that reads (and writes) Google Sheets; if that node or its connection goes, another node takes over within seconds |
| The sync | `services/bulkDataSync.js` | With `DATABASE_URL`: every 5 s the lock holder syncs (every 15 s, re-reading Sheets Config first, so a change saved on any node applies) and publishes what changed; every other node loads new versions, rebuilds the vessel links and refreshes open pages. Without `DATABASE_URL`: exactly as before |
| Start-up | `server.js` | With `DATABASE_URL`, the local copies are filled from PostgreSQL before the first request: a node with an empty volume serves data at once and never reads Google for it. `/api/ready` reports `sheetsSync: syncing / following` |
| Tests | `test/mirrorStore.test.js` | Every layout (side-by-side, separate, raw grid) built by the sync's own code, published, loaded back and compared table by table; versions; the read role; the lock and its hand-over; an empty node filling itself and following new versions |

**Proved on 30 Nov with real data** (two backend processes, one PostgreSQL 18, the staging copies of the Vessel,
Stock and TPG spreadsheets): node A took the lock and published 10 copies; node B started with an empty folder,
loaded all 10 before serving, and its copies were identical to A's table by table (DB6: 13,692 rows, 3 MB). Stopping
A, node B took over the lock and synced from Google itself within 12 seconds.

What stays local: the copies themselves (a cache, rebuilt from PostgreSQL), the vessel link graph (rebuilt from the
copies on each node), and, until they are removed, the unused legacy Sheets cache and Apps Script test tables in
`erp.db`. The master-matching, SHPT and cash-flow routes are not mounted by the server and are out of scope.

**Rolling it out:** nothing to switch on. It is active wherever `DATABASE_URL` is set (phase 1), from the release that
carries migration 0005. Staging: `./deploy.sh`, then check `/api/ready` shows `"sheetsSync":"syncing"` and the
`mirror.snapshots` rows appear. Production: the same, after its phase-1 cut-over. Rollback: the previous release
(the local copies are rebuilt by its own sync).

Exit: a backend with an empty volume and `DATABASE_URL` serves every page after loading the shared copies; with two
nodes, one shows `syncing` and the other `following`, and stopping the syncing node moves the role.

### Phase 3. Ready for two backend nodes (topology v3)

| Item | Today | Change |
|---|---|---|
| Sheets sync (`bulkDataSync.js`) | **done in phase 2**: one syncing node (advisory lock), the others load the shared copies | — |
| Sheets cache refresh and persist (`sheetsCache.js`) | two timers | leader only |
| Sheets write queue (`writeQueue.js`) | in memory, flushed every few seconds | `app.sheet_write_outbox` table; any node inserts, the leader flushes; survives restarts |
| Activity flush and report (`userActivity.js`) | two timers, e-mail | flush per node (inserts); report on the leader only |
| AIS feed (`aisStream.js`) | one subscription per process | leader only; positions stored for followers |
| Apps Script test sync | two timers | leader only, or removed (test feature) |
| Realtime (`realtime.js`) | sockets and "who is editing" list in memory | data-updated events through PostgreSQL `LISTEN/NOTIFY` or Redis (v3); editing list in Redis with a TTL. No sticky sessions needed |
| Sessions, SSO | signed JWT cookie checked against `users.auth_version`; SSO state in a sealed cookie | nothing beyond phase 1: no server-side session store |

Leader election: `pg_try_advisory_lock` on a dedicated connection, retried every 15 s; losing the connection ends
the leadership. Test: kill the leader, the other node takes over within 30 s, no duplicate e-mail, no duplicate
Sheets write. Then the four HA tests of the Application Team Guideline v3 on staging.

## 5. Decisions needed

| # | Decision | Who | Proposal |
|---|---|---|---|
| D1 | Off-server backup target | IT | **Decided 30 Nov:** Synology NAS, `APPs/AASTAR-LOGS/backups`, encrypted |
| D2 | RDS SSL | IT | **Decided 30 Nov:** off, the same as the other apps |
| D3 | Production window for phase 1 and 2 | Business (Matthew) | Weekday evening after 19:00, 30 minutes |
| D4 | Data check after the copy | IT (Jerry) runs `--verify`; Matthew checks users and roles | |
| D5 | Realtime fan-out on two nodes | Infra | Redis if topology v3 provides it, else PostgreSQL `LISTEN/NOTIFY` |
| D6 | The four HA tests of Guideline v3 | Infra | Send the test definitions before phase 3 starts |

## 6. Answers to the review's questions

1. **Is a PostgreSQL branch in progress?** No. `SIT` (and `main`) carry phase 0 only: the migration runner and the
   schema, which every release already applies. Phase 1 starts on `SIT`.
2. **Target date and freeze.** Production phase 1 in ISO week 2 of 2027, phase 2 in week 4, each a 15–30 minute stop
   (D3). Business data keeps flowing to Google Sheets; during the stop users cannot open the app.
3. **Who checks the data.** IT runs the copy with `--verify` (counts and checksums per table); Matthew checks
   users, roles and Sheets Config in the app (D4).
4. **Derived files.** `DB*.db`, `vessel_links.db`, `master_matching.db` and `shpt_file.db` are rebuilt from Google
   Sheets by every sync. They hold nothing that exists nowhere else, and they are not copied.
5. **Anything outside the app reading the `.db` files?** Nothing in the repository or on the servers we manage
   besides `backup.sh`. Please confirm no other team's script mounts the volume.
