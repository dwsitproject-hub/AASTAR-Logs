#!/usr/bin/env bash
# docker compose for the HA files, with the settings folder as the project directory:
#   deploy/ha/dc.sh be|fe <docker compose command...>
# Settings (compose .env, production.env, secrets.production.env, service-accounts/) live in
# $ASTAR_RUN_DIR, default /opt/astar-erp-ha (the Zone B pilot uses /opt/astar-erp-pilot).
set -euo pipefail
ROLE="${1:-}"
case "$ROLE" in be|fe) shift ;; *) echo "usage: dc.sh be|fe <docker compose command...>" >&2; exit 2 ;; esac
RUN="${ASTAR_RUN_DIR:-/opt/astar-erp-ha}"
HERE="$(cd "$(dirname "$0")" && pwd)"
[ -f "$RUN/.env" ] || { echo "STOP - $RUN/.env missing (copy deploy/ha/compose.env.example)" >&2; exit 1; }
exec docker compose --project-directory "$RUN" -f "$HERE/$ROLE.compose.yml" "$@"
