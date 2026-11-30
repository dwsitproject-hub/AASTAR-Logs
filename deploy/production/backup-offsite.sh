#!/usr/bin/env bash
# Production backend (172.28.80.51): copies the newest local backup (backup.sh) to the
# Synology NAS, ENCRYPTED, so the data survives a loss of ECS-DB (migration plan, phase 0).
# The NAS share is readable by other people, and the backups hold personal data (emails,
# IP addresses, password hashes), so only gpg-encrypted archives leave this server.
#
#   /opt/astar-erp/backup-offsite.sh          after backup.sh, from the same cron line
#
# Needs: the host's existing NAS mount /mnt/synology-apps (share APPs on 172.30.1.94), the
# folder APPs/AASTAR-LOGS/backups, and /root/.astar-erp-backup.pass (chmod 600). Keep a copy of
# that passphrase in the IT password manager: without it the NAS copies cannot be opened.
set -euo pipefail
SRC="${SRC:-/opt/astar-erp/backups}"
MOUNT="${MOUNT:-/mnt/synology-apps}"
DEST="${DEST:-$MOUNT/AASTAR-LOGS/backups}"
PASS="${PASS:-/root/.astar-erp-backup.pass}"
KEEP_DAYS="${KEEP_DAYS:-30}"
stop() { echo "$(date -Is) STOP - $*" >&2; exit 1; }

# A missing mount looks like an empty folder: refuse to write onto the local disk instead.
[ "$(stat -f -c %T "$MOUNT" 2>/dev/null)" = cifs ] || stop "$MOUNT is not the NAS (cifs) mount"
[ -d "$DEST" ] || stop "$DEST does not exist (create APPs/AASTAR-LOGS/backups on the NAS)"
[ -s "$PASS" ] || stop "$PASS is missing or empty"

latest=$(ls -1d "$SRC"/20* 2>/dev/null | sort | tail -n 1)
[ -n "$latest" ] || stop "no backup in $SRC (run backup.sh first)"
name="astar-erp-$(basename "$latest").tar.gz.gpg"
if [ -e "$DEST/$name" ]; then echo "$(date -Is) $name is already on the NAS"; exit 0; fi

tar czf - -C "$latest" . \
  | gpg --batch --yes --pinentry-mode loopback --passphrase-file "$PASS" \
        --symmetric --cipher-algo AES256 -o "$DEST/$name.part"
mv "$DEST/$name.part" "$DEST/$name"

# Retention: only this app's own archives in its own folder.
find "$DEST" -maxdepth 1 -type f -name 'astar-erp-*.tar.gz.gpg' -mtime +"$KEEP_DAYS" -delete
echo "$(date -Is) copied $name to the NAS ($(du -h "$DEST/$name" | cut -f1))"
