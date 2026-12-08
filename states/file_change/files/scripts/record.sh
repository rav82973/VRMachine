#!/bin/sh
# record.sh - writes one line to the File Change log.
#
# The state runs it on the minion each time it had to write sshd_config,
# so the log shows when the known good file was put back.
#   record.sh <file> <log file>
set -eu

FILE="${1:-/etc/ssh/sshd_config}"
LOG_FILE="${2:-/var/log/file-change.log}"

SUM="(no file)"
[ -r "$FILE" ] && SUM="$(sha256sum "$FILE" | cut -c1-16)"

printf '%s file_change: %s was put back to the known good copy (sha256 %s...)\n' \
    "$(date '+%Y-%m-%d %H:%M:%S')" "$FILE" "$SUM" >> "$LOG_FILE"
chmod 600 "$LOG_FILE"
echo "Recorded in $LOG_FILE."
