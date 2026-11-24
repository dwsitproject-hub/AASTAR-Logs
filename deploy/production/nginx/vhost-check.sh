#!/usr/bin/env bash
# Proves a change to the SHARED host nginx broke no other site (guide §8): records how
# every named site on this host answers, before and after, and lists any difference.
#
#   vhost-check.sh before     # before touching /etc/nginx
#   vhost-check.sh after      # after `nginx -t && systemctl reload nginx`
#
# Read-only: it only sends GET / to each server_name through this host's own address.
# Each answer is recorded as status code, redirect target and page <title>, so a site that
# is suddenly served by ANOTHER app shows up even when both answer 200. Two extra lines,
# "(by-ip)" and "(unknown-host)", record which site answers the bare IP address and a name
# no vhost declares: nginx's default server, which a new vhost must not take over.
# Results in /root/nginx-vhost-check/. Wildcard and regex server names are skipped.
set -uo pipefail

STAGE="${1:-}"
case "$STAGE" in before|after) ;; *) echo "usage: vhost-check.sh before|after" >&2; exit 2 ;; esac
HOST_IP="${HOST_IP:-172.28.80.50}"
DIR=/root/nginx-vhost-check
mkdir -p "$DIR" && chmod 700 "$DIR"

nginx -T 2>/dev/null | sed 's/#.*//' | grep -oE '(^|[[:space:];{])server_name[[:space:]][^;]*' \
  | sed -E 's/.*server_name[[:space:]]+//' | tr -s ' \t' '\n\n' \
  | grep -vE '^(_|~|$)' | grep -v '\*' | sort -u > "$DIR/names-$STAGE.txt"
[ -s "$DIR/names-$STAGE.txt" ] || { echo "STOP - no server_name found in nginx -T (run as root?)" >&2; exit 1; }

# probe <curl args...>  ->  CODE[>redirect][|title]   (one token, no spaces)
probe() {
  local out meta code loc title
  out=$(curl -sk -m 8 -w '\n@@%{http_code} %{redirect_url}' "$@" 2>/dev/null)
  meta=${out##*@@}; code=${meta%% *}; loc=${meta#* }
  title=$(printf '%s' "${out%@@*}" | tr '\r\n' '  ' | grep -oiE '<title[^>]*>[^<]{0,80}' | head -1 \
    | sed -E 's/^<[^>]*>//' | sed -E 's/^[[:space:]]+|[[:space:]]+$//g' | tr -s ' \t' '__')
  printf '%s%s%s' "${code:-000}" "${loc:+>$loc}" "${title:+|$title}"
}

{
  printf '(by-ip) http=%s https=%s\n' "$(probe "http://$HOST_IP/")" "$(probe "https://$HOST_IP/")"
  printf '(unknown-host) http=%s https=%s\n' \
    "$(probe --resolve "no-such-site.invalid:80:$HOST_IP" http://no-such-site.invalid/)" \
    "$(probe --resolve "no-such-site.invalid:443:$HOST_IP" https://no-such-site.invalid/)"
  while read -r name; do
    printf '%s http=%s https=%s\n' "$name" \
      "$(probe --resolve "$name:80:$HOST_IP" "http://$name/")" \
      "$(probe --resolve "$name:443:$HOST_IP" "https://$name/")"
  done < "$DIR/names-$STAGE.txt"
} > "$DIR/$STAGE.txt"

echo "$(wc -l < "$DIR/$STAGE.txt") answers recorded in $DIR/$STAGE.txt"
if [ "$STAGE" = after ] && [ -f "$DIR/before.txt" ]; then
  changed=$(awk 'NR == FNR { seen[$1] = $0; next } ($1 in seen) && seen[$1] != $0 { print "CHANGED  " seen[$1] "  ->  " $2 " " $3 }' \
    "$DIR/before.txt" "$DIR/after.txt")
  missing=$(awk 'NR == FNR { seen[$1] = 1; next } !($1 in seen) { print "MISSING  " $1 }' "$DIR/after.txt" "$DIR/before.txt")
  if [ -z "$changed$missing" ]; then
    echo "OK - every site, the bare IP and unknown names answer exactly as before"
  else
    printf '%s\n' "$changed" "$missing" | sed '/^$/d'
    echo "Some answers differ: compare $DIR/before.txt and $DIR/after.txt (a site can change on its own; retry once)."
  fi
fi
