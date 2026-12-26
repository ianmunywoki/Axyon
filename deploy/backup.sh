#!/usr/bin/env bash
# Axyon backup: pg_dump (custom format), encrypted with age to a public key, with a signed manifest.
# Run nightly by deploy/systemd/axyon-backup.timer; run by hand with --manual (before an update).
# docs/DEPLOY.md, "Backups and the restore drill". Exits non-zero, saying why, on any failure; a
# half-written backup is never left behind, and nothing old is removed unless the new one is complete.
#
# Each backup is three files:
#   axyon-<UTC time>.dump.age                the dump, encrypted to BACKUP_AGE_RECIPIENT
#   axyon-<UTC time>.dump.age.manifest       its size and SHA-256, the SHA-256 of the dump inside, the
#                                            migrations recorded and the tables with forced row-level
#                                            security (restore.sh checks the copy against these)
#   axyon-<UTC time>.dump.age.manifest.sig   Ed25519 signature of the manifest
# Only the age PUBLIC key is here, so nobody on this server can read a backup. The signing key is
# here (outside the backup folder) and its public half is kept offline, so nobody who can only write
# to the backup folder or the off-site copy can make a backup that restore.sh will accept.
#
#   deploy/backup.sh            scheduled: daily/, the newest of each day kept for BACKUP_KEEP_DAILY
#                               days and the newest of each ISO week, in weekly/, for BACKUP_KEEP_WEEKLY
#   deploy/backup.sh --manual   manual/, the newest BACKUP_KEEP_MANUAL kept; doesn't touch the others
#
# Settings come from the environment, else from deploy/.env (read as KEY=value lines, never run):
#   BACKUP_AGE_RECIPIENT  required: the age public key (age1…)
#   BACKUP_SIGNING_KEY    default /etc/axyon/backup-signing.key (made by deploy/gen-secrets.sh)
#   BACKUP_DIR            default /var/backups/axyon
#   BACKUP_KEEP_DAILY     days, default 14
#   BACKUP_KEEP_WEEKLY    weeks, default 8
#   BACKUP_KEEP_MANUAL    default 10
#   BACKUP_AFTER_HOOK     optional program, run with the new backup's path: copy it off this server.
#                         Old backups are removed only after it succeeds.
#   BACKUP_PING_URL       optional: requested after each good backup, and with /fail after a failed
#                         one (a dead man's switch such as healthchecks.io: it alerts when the pings stop)
#   BACKUP_DATABASE_URL   only for a managed Postgres: dump with this machine's pg_dump and psql
#                         (version 17 or later) instead of the bundled container. No password in it:
#                         use ~/.pgpass. The role must read every row: pg_read_all_data and BYPASSRLS.
set -Eeuo pipefail
umask 077

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
env_file="$here/.env"

log() { printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }

# The environment wins, then deploy/.env, then the default.
setting() {
  local key=$1 default=${2-} value
  if [[ -n "${!key:-}" ]]; then
    printf '%s' "${!key}"
    return
  fi
  if [[ -r "$env_file" ]]; then
    value=$(sed -n "s/^${key}=//p" "$env_file" | tail -n 1)
    value=${value%$'\r'}
    value=${value#\"} && value=${value%\"}
    value=${value#\'} && value=${value%\'}
    if [[ -n "$value" ]]; then
      printf '%s' "$value"
      return
    fi
  fi
  printf '%s' "$default"
}

ping_url=$(setting BACKUP_PING_URL)
# The URL stays off the command line (it is enough to fake a "backup done").
ping() {
  [[ -n "$ping_url" ]] || return 0
  curl -fsS -m 10 --retry 3 -o /dev/null -K <(printf 'url = "%s%s"\n' "$ping_url" "${1-}") ||
    log "Could not reach BACKUP_PING_URL${1-}." >&2
}
die() {
  log "BACKUP FAILED: $*" >&2
  ping /fail || true
  exit 1
}

manual=false
case "${1-}" in
  '') ;;
  --manual) manual=true ;;
  *) die "unknown option $1 (use --manual or nothing)." ;;
esac

recipient=$(setting BACKUP_AGE_RECIPIENT)
signing_key=$(setting BACKUP_SIGNING_KEY /etc/axyon/backup-signing.key)
dir=$(setting BACKUP_DIR /var/backups/axyon)
keep_daily=$(setting BACKUP_KEEP_DAILY 14)
keep_weekly=$(setting BACKUP_KEEP_WEEKLY 8)
keep_manual=$(setting BACKUP_KEEP_MANUAL 10)
hook=$(setting BACKUP_AFTER_HOOK)
db_url=$(setting BACKUP_DATABASE_URL)

for tool in age flock openssl sha256sum; do command -v "$tool" >/dev/null || die "$tool is not installed."; done
[[ "$recipient" == age1* ]] || die "BACKUP_AGE_RECIPIENT must be the age PUBLIC key (age1…). Make the key pair offline with age-keygen; the private key never comes here."
age --encrypt --recipient "$recipient" --output /dev/null </dev/null 2>/dev/null || die "BACKUP_AGE_RECIPIENT is not a valid age public key."
for n in keep_daily keep_manual; do [[ "${!n}" =~ ^[1-9][0-9]*$ ]] || die "BACKUP_${n^^} must be a whole number, 1 or more."; done
[[ "$keep_weekly" =~ ^[0-9]+$ ]] || die "BACKUP_KEEP_WEEKLY must be a whole number, 0 or more."
[[ "$dir" == /* ]] || die "BACKUP_DIR must be an absolute path."
[[ -r "$signing_key" ]] || die "no backup signing key at $signing_key. Make it with: sudo deploy/gen-secrets.sh"
real_key=$(realpath "$signing_key")
real_dir=$(realpath -m "$dir")
[[ "$real_key" != "$real_dir"/* ]] || die "the signing key must not be inside BACKUP_DIR: whoever can read the backups could then sign their own."
if [[ -n "$db_url" ]]; then
  [[ ! "$db_url" =~ ^[a-z]+://[^/@]*:[^/@]*@ ]] || die "BACKUP_DATABASE_URL holds a password. Put it in ~/.pgpass instead: a command line can be read by other users."
  command -v pg_dump >/dev/null && command -v psql >/dev/null || die "pg_dump and psql (version 17 or later) are needed for BACKUP_DATABASE_URL."
fi
if [[ -n "$hook" && ! -x "$hook" ]]; then die "BACKUP_AFTER_HOOK $hook is not an executable file."; fi

dump() {
  if [[ -n "$db_url" ]]; then
    pg_dump --format=custom --no-password --dbname="$db_url"
  else
    # The bundled Postgres: pg_dump inside its container (same version as the server), over the local
    # socket, so no password is needed or shown. As axyon_backup, which may read everything and write nothing.
    docker compose -f "$here/docker-compose.yml" exec -T postgres \
      pg_dump --username=axyon_backup --dbname=axyon --format=custom --no-password
  fi
}
query() {
  if [[ -n "$db_url" ]]; then
    psql --no-psqlrc --no-password --tuples-only --no-align -v ON_ERROR_STOP=1 --dbname="$db_url" -c "$1"
  else
    docker compose -f "$here/docker-compose.yml" exec -T postgres \
      psql --username=axyon_backup --dbname=axyon --no-psqlrc --no-password --tuples-only --no-align -v ON_ERROR_STOP=1 -c "$1"
  fi
}
login_faults() {
  if [[ -n "$db_url" ]]; then
    psql --no-psqlrc --no-password --tuples-only --no-align -v ON_ERROR_STOP=1 --dbname="$db_url" <"$here/postgres/check-logins.sql"
  else
    docker compose -f "$here/docker-compose.yml" exec -T postgres \
      psql --username=axyon_backup --dbname=axyon --no-psqlrc --no-password --tuples-only --no-align -v ON_ERROR_STOP=1 <"$here/postgres/check-logins.sql"
  fi
}

sub=daily
$manual && sub=manual
mkdir -p "$dir/$sub" "$dir/weekly"
chmod 700 "$dir" "$dir/$sub" "$dir/weekly"
exec 9>"$dir/.lock"
flock --nonblock 9 || die "another backup is still running."

stamp=$(date -u +%Y%m%dT%H%M%SZ)
name="axyon-$stamp.dump.age"
final="$dir/$sub/$name"
work=$(mktemp -d)
trap 'rm -rf "$work"; rm -f "$dir/$sub/.$name".*' EXIT
partial="$dir/$sub/.$name.partial"

# What restore.sh will expect to find in the copy.
facts=$(query "select (select count(*) from axyon_schema_migrations) || ' ' || coalesce((select max(name) from axyon_schema_migrations), '-') || ' ' ||
  (select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind = 'r' and c.relrowsecurity and c.relforcerowsecurity)") ||
  die "could not read the schema's state from the database."
read -r migrations newest rls_forced <<<"$facts"
[[ "$migrations" =~ ^[0-9]+$ && "$rls_forced" =~ ^[0-9]+$ ]] || die "unexpected answer from the database: $facts"

log "Backing up the Axyon database to $final"
# The dump goes once through a pipe: hashed on the way (a FIFO, never a file) and encrypted.
mkfifo "$work/dump"
sha256sum <"$work/dump" >"$work/dump.sha256" &
hasher=$!
dump | tee "$work/dump" | age --encrypt --recipient "$recipient" --output "$partial" ||
  die "pg_dump or age failed (see above). Nothing was kept."
wait "$hasher" || die "could not hash the dump. Nothing was kept."
size=$(stat -c %s "$partial")
((size >= 1024)) || die "the encrypted backup is only $size bytes, so the dump must have failed. Nothing was kept."

read -r dump_sha _ <"$work/dump.sha256"
read -r enc_sha _ < <(sha256sum "$partial")
{
  printf 'axyon-backup-manifest 1\n'
  printf 'file %s\n' "$name"
  printf 'bytes %s\n' "$size"
  printf 'sha256 %s\n' "$enc_sha"
  printf 'dump-sha256 %s\n' "$dump_sha"
  printf 'migrations %s\n' "$migrations"
  printf 'newest-migration %s\n' "$newest"
  printf 'rls-forced-tables %s\n' "$rls_forced"
  printf 'created %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  printf 'kind %s\n' "$sub"
} >"$dir/$sub/.$name.manifest"
openssl pkeyutl -sign -rawin -inkey "$signing_key" -in "$dir/$sub/.$name.manifest" -out "$dir/$sub/.$name.sig" ||
  die "could not sign the manifest. Nothing was kept."
# Check the signature against the public half before trusting any of it.
openssl pkey -in "$signing_key" -pubout -out "$work/signing.pub"
openssl pkeyutl -verify -pubin -rawin -inkey "$work/signing.pub" -in "$dir/$sub/.$name.manifest" -sigfile "$dir/$sub/.$name.sig" >/dev/null ||
  die "the new signature does not verify. Nothing was kept."

# Sidecars first, the backup last: a backup file is only ever seen complete.
mv -f "$dir/$sub/.$name.manifest" "$final.manifest"
mv -f "$dir/$sub/.$name.sig" "$final.manifest.sig"
mv -f "$partial" "$final"

if [[ "$sub" == daily ]] && ((keep_weekly > 0)); then
  for f in "$name" "$name.manifest" "$name.manifest.sig"; do
    ln -f "$dir/daily/$f" "$dir/weekly/$f" 2>/dev/null || cp -p "$dir/daily/$f" "$dir/weekly/$f"
  done
fi

if [[ -n "$hook" ]]; then
  "$hook" "$final" || die "BACKUP_AFTER_HOOK failed. The backup is kept ($final); nothing old was removed."
fi

remove() {
  rm -f -- "$dir/$1/$2" "$dir/$1/$2.manifest" "$dir/$1/$2.manifest.sig"
  log "Removed $1 backup $2"
}
day_of() {
  local s=${1#axyon-}
  printf '%s' "${s:0:8}"
}
week_of() {
  local s=${1#axyon-}
  date -u -d "${s:0:8}" +%G-W%V
}
# Newest first: keep the newest backup of each of the newest `keep` periods; remove the rest.
prune() {
  local in=$1 keep=$2 period=$3 f p last='' kept=0
  while read -r f; do
    p=$("$period" "$f")
    if [[ "$p" == "$last" ]] || ((kept >= keep)); then
      remove "$in" "$f"
      continue
    fi
    last=$p
    kept=$((kept + 1))
  done < <(find "$dir/$in" -maxdepth 1 -type f -name 'axyon-*.dump.age' -printf '%f\n' | sort -r)
}
count_only() { printf '%s' "$1"; }
if [[ "$sub" == manual ]]; then
  prune manual "$keep_manual" count_only
else
  prune daily "$keep_daily" day_of
  prune weekly "$keep_weekly" week_of
fi

# Every night, the same question as deploy/db-logins.sh --check: may each database login take its own role and no
# other? An older bootstrap.sql run by mistake would join them again, and nothing else would say so before the API is
# next started. The backup is good and stays; the run fails, so that a person is told. (Not with --manual, which is
# run in the middle of an update.)
if ! $manual; then
  loose=$(login_faults) || die "the backup is kept ($final), but the database logins could not be checked."
  [[ -z "$loose" ]] || die "the backup is kept ($final), but a database login may take more or less than its role: $(tr '\n' ' ' <<<"$loose")See docs/DEPLOY.md, \"Database roles\"."
fi

date -u +%s >"$dir/last-success"
ping
log "Backup OK: $final ($(numfmt --to=iec --suffix=B "$size")), sha256 ${enc_sha:0:16}…, signed."
