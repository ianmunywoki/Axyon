#!/usr/bin/env bash
# Axyon: tell a person that something failed. Run by systemd (OnFailure=axyon-alert@%n.service) with
# the failed unit's name; usable from anything else with a message.
#
#   deploy/alert.sh <what failed>
#
# Settings come from the environment, else from deploy/.env (read as KEY=value lines, never run):
#   ALERT_WEBHOOK_URL  POSTed {"text": "<message>"} (Slack, Mattermost, Google Chat and most chat
#                      tools take this; so do many alerting services' generic webhooks)
#   ALERT_COMMAND      a program run with the message as its one argument (for example one that sends
#                      an email or an SMS)
# With neither set, the message only goes to the system log, and this exits 1 so the alert unit
# shows as failed too. The webhook address never appears on a command line.
set -Eeuo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
env_file="$here/.env"
setting() {
  local key=$1 value
  if [[ -n "${!key:-}" ]]; then
    printf '%s' "${!key}"
    return
  fi
  [[ -r "$env_file" ]] || return 0
  value=$(sed -n "s/^${key}=//p" "$env_file" | tail -n 1)
  value=${value%$'\r'}
  value=${value#\"} && value=${value%\"}
  printf '%s' "$value"
}

what=${1:-something}
host=$(uname -n)
message="Axyon on $host: $what failed at $(date -u +%Y-%m-%dT%H:%M:%SZ). See: journalctl -u $what --since today"
webhook=$(setting ALERT_WEBHOOK_URL)
command=$(setting ALERT_COMMAND)

logger -p user.err -t axyon-alert -- "$message" 2>/dev/null || printf '%s\n' "$message" >&2
sent=false
if [[ -n "$webhook" ]]; then
  json=${message//\\/\\\\}
  json=${json//\"/\\\"}
  if printf '{"text": "%s"}' "$json" |
    curl -fsS -m 15 --retry 3 -o /dev/null -H 'Content-Type: application/json' --data-binary @- -K <(printf 'url = "%s"\n' "$webhook"); then
    sent=true
  else
    printf 'axyon-alert: the webhook did not accept the alert.\n' >&2
  fi
fi
if [[ -n "$command" ]]; then
  if "$command" "$message"; then sent=true; else printf 'axyon-alert: ALERT_COMMAND failed.\n' >&2; fi
fi
$sent || {
  printf 'axyon-alert: no ALERT_WEBHOOK_URL or ALERT_COMMAND reached anyone; the alert is only in the system log.\n' >&2
  exit 1
}
