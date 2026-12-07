#!/bin/sh
# fix.sh - the repair script of the Custom Event App sample.
#
# The reactor on the master runs it on a minion when that minion's beacon
# reports the app as broken. This sample only puts the status file back
# and writes a line to a log. Replace the part marked SAMPLE with what
# your own app needs: restart a service, clear a cache, call an API.
set -eu

# Where things are. Salt writes this file from map.jinja.
for settings in /etc/default/custom-event-app /etc/sysconfig/custom-event-app; do
    # shellcheck disable=SC1090
    [ -r "$settings" ] && . "$settings"
done
STATUS_FILE="${STATUS_FILE:-/opt/custom-event-app/app.status}"
LOG_FILE="${LOG_FILE:-/var/log/custom-event-app.log}"
HEALTHY_TEXT="${HEALTHY_TEXT:-ok}"

found="(no file)"
[ -r "$STATUS_FILE" ] && found="$(head -c 200 "$STATUS_FILE")"

# ---- SAMPLE: the repair itself ------------------------------------------
mkdir -p "$(dirname "$STATUS_FILE")"
printf '%s\n' "$HEALTHY_TEXT" > "$STATUS_FILE"
# -------------------------------------------------------------------------

printf '%s fix.sh: status was "%s", set back to "%s"\n' \
    "$(date '+%Y-%m-%d %H:%M:%S')" "$found" "$HEALTHY_TEXT" >> "$LOG_FILE"
echo "Custom Event App repaired: $STATUS_FILE says \"$HEALTHY_TEXT\" again."
