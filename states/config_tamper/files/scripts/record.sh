#!/bin/sh
# record.sh - writes one line to the Config Tamper log.
#
# The baseline state runs it on the minion each time it had to stop the
# SSH service, so the log shows when the baseline was put back.
#   record.sh <service name> <log file>
set -eu

SERVICE="${1:-ssh}"
LOG_FILE="${2:-/var/log/config-tamper.log}"

printf '%s config_tamper: the service "%s" was running and was stopped again\n' \
    "$(date '+%Y-%m-%d %H:%M:%S')" "$SERVICE" >> "$LOG_FILE"
chmod 600 "$LOG_FILE"
echo "Recorded in $LOG_FILE."
