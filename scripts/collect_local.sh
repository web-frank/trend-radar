#!/usr/bin/env bash
# Collect the sources that block datacenter IPs (sources.json entries with "where": "local") from THIS machine,
# then merge the result into your main database.
#
#   scripts/collect_local.sh                       merge into the local DB (./data/radar.db or $RADAR_DB)
#   RADAR_SSH_HOST=myserver RADAR_REMOTE_DIR=/srv/trend-radar scripts/collect_local.sh
#                                                  merge into a database on a remote host (needs ssh access and
#                                                  collector/ at $RADAR_REMOTE_DIR; set RADAR_REMOTE_DB if its DB
#                                                  is not $RADAR_REMOTE_DIR/data/radar.db)
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(dirname "$HERE")"
TMP="$(mktemp -d)/radar_local.db"
trap 'rm -rf "$(dirname "$TMP")"' EXIT

python3 -I "$ROOT/collector/collect.py" --where local --db "$TMP"

if [ -n "${RADAR_SSH_HOST:-}" ]; then
  : "${RADAR_REMOTE_DIR:?set RADAR_REMOTE_DIR to the project directory on the remote host}"
  REMOTE_DB="${RADAR_REMOTE_DB:-$RADAR_REMOTE_DIR/data/radar.db}"
  ssh ${RADAR_SSH_KEY:+-i "$RADAR_SSH_KEY" -o IdentitiesOnly=yes} -o BatchMode=yes "$RADAR_SSH_HOST" \
    'F=$(mktemp /tmp/radar_local.XXXXXX.db) && cat > "$F" && RADAR_DB="$1" python3 "$2/collector/collect.py" --merge "$F"; rm -f "$F"' \
    _ "$REMOTE_DB" "$RADAR_REMOTE_DIR" < "$TMP"
else
  python3 -I "$ROOT/collector/collect.py" --merge "$TMP"
fi
