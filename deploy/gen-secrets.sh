#!/usr/bin/env bash
# Axyon: make the server's secrets (docs/DEPLOY.md, step 5). Run once, as root, on the server:
#
#   sudo deploy/gen-secrets.sh
#
# - Creates deploy/.env from deploy/.env.example if there is none: mode 600, readable by root only.
# - Fills POSTGRES_PASSWORD, AXYON_OWNER_DB_PASSWORD and the password of each of the API's database logins
#   (32 random bytes, hex) and AXYON_SECRET_KEY (32 random bytes, base64) wherever they are empty. A line
#   that is missing, in a deploy/.env from an earlier version, is added first. A value already there is
#   never changed: data sealed with AXYON_SECRET_KEY can't be opened with another one. (So a missing
#   AXYON_SECRET_KEY line is never added to a file that is already there: it stops and says so.)
# - Leaves AXYON_DEPLOYMENT, AXYON_OWNER_EMAIL and AXYON_ALLOWED_EMAIL_DOMAINS as they are: they are
#   not secrets, and they are the operator's to fill in (step 5). It says which are still empty.
# - Creates the backup signing key (Ed25519) if there is none, at BACKUP_SIGNING_KEY (default
#   /etc/axyon/backup-signing.key, root only, outside the backup folder), and prints its public half
#   to keep offline: restore.sh checks every backup's signature with it.
#
# No secret is ever an argument to a command, so none reaches sudo's log, the process list or shell
# history: random bytes come from /dev/urandom through pipes, and the file is written with the
# shell's own printf. Nothing secret is printed.
#
#   AXYON_ENV_FILE  where to write instead of deploy/.env (default: next to this script)
set -Eeuo pipefail
umask 077

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
env_file=${AXYON_ENV_FILE:-$here/.env}
example="$here/.env.example"

die() {
  printf 'gen-secrets: %s\n' "$*" >&2
  exit 1
}

if [[ $EUID -ne 0 && -z "${AXYON_ENV_FILE:-}" ]]; then die "run it as root: sudo deploy/gen-secrets.sh"; fi
[[ -r "$example" ]] || die "cannot read $example."

# The passwords made here. AXYON_SECRET_KEY is apart: losing it loses what it sealed.
passwords=(POSTGRES_PASSWORD AXYON_OWNER_DB_PASSWORD AXYON_API_DB_PASSWORD AXYON_SYSTEM_DB_PASSWORD AXYON_AUTH_DB_PASSWORD
  AXYON_PUBLIC_DB_PASSWORD AXYON_WORKER_DB_PASSWORD AXYON_JOINING_DB_PASSWORD)

hex32() { od -An -v -tx1 -N32 /dev/urandom | tr -d ' \n'; }
b64_32() { head -c 32 /dev/urandom | base64 -w 0; }

if [[ ! -e "$env_file" ]]; then
  cp "$example" "$env_file"
  printf 'Created %s from .env.example.\n' "$env_file"
fi
chmod 600 "$env_file"

# A file from an earlier version has no line for what came since.
has_line() {
  local line
  while IFS= read -r line || [[ -n "$line" ]]; do [[ "$line" == "$1="* ]] && return 0; done <"$env_file"
  return 1
}
has_line AXYON_SECRET_KEY || die "$env_file has no AXYON_SECRET_KEY line. If this server has data, put its own key back from the offline vault: a new one can't open what the old one sealed. Nothing was changed."
[[ -z "$(tail -c 1 "$env_file")" ]] || printf '\n' >>"$env_file"
for key in "${passwords[@]}"; do
  has_line "$key" || printf '%s=\n' "$key" >>"$env_file"
done

made=()
tmp=$(mktemp "$env_file.XXXXXX")
trap 'rm -f "$tmp"' EXIT
while IFS= read -r line || [[ -n "$line" ]]; do
  value=''
  if [[ "$line" == AXYON_SECRET_KEY= ]]; then
    value=$(b64_32)
  else
    for key in "${passwords[@]}"; do
      if [[ "$line" == "$key=" ]]; then value=$(hex32); fi
    done
  fi
  if [[ -n "$value" ]]; then
    # A random value always has this length; anything else means a tool failed.
    want=64
    [[ "$line" == AXYON_SECRET_KEY= ]] && want=44
    [[ ${#value} -eq $want ]] || die "could not make ${line%=} (got ${#value} characters). Nothing was changed."
    printf '%s%s\n' "$line" "$value" >>"$tmp"
    made+=("${line%=}")
  else
    printf '%s\n' "$line" >>"$tmp"
  fi
done <"$env_file"
chmod 600 "$tmp"
mv -f "$tmp" "$env_file"
trap - EXIT

if ((${#made[@]})); then
  printf 'Made: %s\n' "${made[*]}"
else
  printf 'Every secret already had a value; nothing was changed.\n'
fi
for key in "${passwords[@]}" AXYON_SECRET_KEY; do
  while IFS= read -r line; do
    [[ "$line" == "$key=" ]] && die "$key is still empty in $env_file (is its line missing or changed?)."
  done <"$env_file"
done

# What kind of deployment this is, and whose: for a person to fill in, never made up here.
todo=()
for key in AXYON_DEPLOYMENT AXYON_OWNER_EMAIL AXYON_ALLOWED_EMAIL_DOMAINS; do
  filled=''
  while IFS= read -r line; do
    [[ "$line" == "$key="?* ]] && filled=1
  done <"$env_file"
  [[ -n "$filled" ]] || todo+=("$key")
done

# The backup signing key: on this server, never in the backup folder or any copy of it. Found the
# way backup.sh finds it (the environment, then the last BACKUP_SIGNING_KEY= line in the env file,
# then the usual place), so the key made here is the one every backup is signed with.
signing_key=${BACKUP_SIGNING_KEY:-}
if [[ -z "$signing_key" ]]; then
  while IFS= read -r line || [[ -n "$line" ]]; do
    [[ "$line" == BACKUP_SIGNING_KEY=* ]] && signing_key=${line#BACKUP_SIGNING_KEY=}
  done <"$env_file"
  signing_key=${signing_key%$'\r'}
  signing_key=${signing_key#\"} && signing_key=${signing_key%\"}
  signing_key=${signing_key#\'} && signing_key=${signing_key%\'}
fi
signing_key=${signing_key:-/etc/axyon/backup-signing.key}
[[ "$signing_key" == /* ]] || die "BACKUP_SIGNING_KEY must be a full path, starting with / (it is $signing_key)."
# The folder as it really is (no //, /./, /../ or links), so the checks below can't be spelled around.
key_dir=$(realpath -m -- "$(dirname -- "$signing_key")")
signing_key="$key_dir/$(basename -- "$signing_key")"
# A folder of its own: never directly in a system or shared folder.
case "$key_dir" in
  / | /etc | /root | /var | /var/lib | /var/backups | /var/tmp | /usr | /usr/local | /opt | /srv | /home | /tmp | /mnt | /media | /boot | /run | /dev | /dev/shm)
    die "keep the backup signing key in a folder of its own (for example /etc/axyon), not directly in $key_dir." ;;
esac
# An existing folder must belong to whoever runs this (root on the server) and be writable by no
# one else: in a folder others can write to, they could put a link where the key is about to go.
if [[ -e "$key_dir" ]]; then
  [[ -d "$key_dir" && -O "$key_dir" ]] || die "$key_dir must be a folder owned by $(id -un), for the backup signing key."
  mode=$(stat -c '%a' -- "$key_dir")
  (( (8#$mode & 8#022) == 0 )) || die "$key_dir can be written by others (mode $mode). Use a folder only its owner can write to, for example /etc/axyon."
fi
[[ ! -L "$signing_key" ]] || die "$signing_key is a link. The backup signing key must be a plain file."
if [[ ! -e "$signing_key" ]]; then
  # Only a folder made here is made root-only; one that was already there keeps its mode.
  if [[ ! -d "$key_dir" ]]; then
    mkdir -p "$key_dir"
    chmod 700 "$key_dir"
  fi
  openssl genpkey -algorithm ed25519 -out "$signing_key" 2>/dev/null
  chmod 600 "$signing_key"
  printf 'Made the backup signing key %s.\n' "$signing_key"
fi
openssl pkey -in "$signing_key" -pubout -out "$signing_key.pub"
chmod 644 "$signing_key.pub"

cat <<EOF

Next:
  1. Copy AXYON_SECRET_KEY to the offline vault (it can't be replaced):
       sudo grep '^AXYON_SECRET_KEY=' $env_file
     then clear the screen.
  2. Keep this public key offline too (restore.sh checks each backup's signature with it), saved
     as axyon-backup-signing.pub:
EOF
cat "$signing_key.pub"
if ((${#todo[@]})); then
  cat <<EOF
  3. Fill in yourself (not secrets; Docker Compose refuses to start until they are there), with
       sudoedit $env_file
     ${todo[*]}
     docs/DEPLOY.md, step 5, says what each one is.
EOF
fi
