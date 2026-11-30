#!/usr/bin/env bash
# Production backend (172.28.80.51): copies the newest local backup (backup.sh) to the
# Synology NAS, ENCRYPTED, so the data survives a loss of ECS-DB (migration plan, phase 0).
# The NAS share is readable by other people, and the backups hold personal data (emails,
# IP addresses, password hashes), so only encrypted archives leave this server.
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

# The NAS mount is SHARED with other apps on this host. This script only reads its state and
# writes inside its own folder: it never mounts, unmounts or remounts, never touches
# /etc/fstab, Docker or another app's folder. Every NAS call has a timeout, so a NAS outage
# stalls only this job, never anything else.
# A missing mount looks like an empty folder: refuse to write onto the local disk instead.
# The mount table says cifs (stat -f reports smb2 on newer kernels); findmnt reads it locally.
[ "$(findmnt -n -o FSTYPE --mountpoint "$MOUNT" 2>/dev/null)" = cifs ] || stop "$MOUNT is not mounted from the NAS (cifs)"
timeout 15 stat -f "$MOUNT" >/dev/null 2>&1 || stop "the NAS behind $MOUNT does not answer"
timeout 15 test -d "$DEST" || stop "$DEST does not exist (create APPs/AASTAR-LOGS/backups on the NAS)"
[ -s "$PASS" ] || stop "$PASS is missing or empty"

latest=$(ls -1d "$SRC"/20* 2>/dev/null | sort | tail -n 1)
[ -n "$latest" ] || stop "no backup in $SRC (run backup.sh first)"
name="astar-erp-$(basename "$latest").tar.gz.enc"
if timeout 15 test -e "$DEST/$name"; then echo "$(date -Is) $name is already on the NAS"; exit 0; fi

# AES-256 with a PBKDF2-derived key (no agent or keyring, so it runs the same from cron).
# Open a copy:  openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -pass file:<passfile> -in <file> | tar tzvf -
trap 'timeout 15 rm -f "$DEST/$name.part"' EXIT
tar czf - -C "$latest" . \
  | timeout 900 openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -salt -pass "file:$PASS" -out "$DEST/$name.part"
timeout 30 mv "$DEST/$name.part" "$DEST/$name"

# Retention: only this app's own archives, in its own folder, never deeper.
timeout 60 find "$DEST" -maxdepth 1 -type f -name 'astar-erp-*.tar.gz.enc' -mtime +"$KEEP_DAYS" -delete
echo "$(date -Is) copied $name to the NAS ($(timeout 15 du -h "$DEST/$name" | cut -f1))"
