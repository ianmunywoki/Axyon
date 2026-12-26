# Deploying Axyon

The runbook for running Axyon in production at **https://axyon.radd.co.ke**. It works on any Linux server that runs Docker: a VPS in Kenya or a cloud VM. The hosting provider isn't chosen yet, so nothing here depends on one.

Read it once end to end before the first deployment. Commands are run on the server from `/opt/axyon` unless it says otherwise. `dc` is short for `sudo docker compose -f deploy/docker-compose.yml` (set it up in step 4).

**Contents:** [What runs where](#what-runs-where) · [First deployment](#first-deployment) · [Client addresses](#client-addresses) · [Database roles](#database-roles) · [Memory](#memory) · [Updates and rollback](#updates-and-rollback) · [Backups and the restore drill](#backups-and-the-restore-drill) · [Logs and monitoring](#logs-and-monitoring) · [In an incident](#in-an-incident) · [Payments go-live](#payments-go-live) · [Go-live checklist (Gate 1, A8 cutover)](#go-live-checklist-gate-1-a8-cutover) · [Reference](#reference)

---

## What runs where

Five containers on one server, started by `deploy/docker-compose.yml`:

```
                 internet (IPv4 and IPv6)
                    │  only ports 80 and 443 are open
                    ▼
  ┌──────────────────────────────────────────────────────────────────────┐
  │ edge (Caddy)  on the host's own network: binds 80 and 443 itself and  │
  │               sees every visitor's real address                      │
  │               HTTPS certificates (Let's Encrypt), http → https, HSTS │
  │               throws away any X-Forwarded-* / Forwarded a client     │
  │               sends; sets X-Forwarded-For to the real address        │
  │               refuses /v1/signup: the one company is made on the     │
  │               server, by its owner (step 12)                         │
  └──────────────────────────────────────────────────────────────────────┘
                    │  to 172.30.20.10 on network "edge" (nothing published)
                    ▼
  ┌──────────────────────────────────────────────────────────────────────┐
  │ web (Next.js, port 3000)  pages; passes /v1/* on to the API           │
  │                           fixed address 172.30.10.10 on "backend"     │
  └──────────────────────────────────────────────────────────────────────┘
                    │  network "backend" (internal: no way in or out)
                    ▼
  ┌──────────────────────────────────────────────────────────────────────┐
  │ api (Fastify, port 8080)  trusts X-Forwarded-For from 172.30.10.10    │
  │                           only (AXYON_TRUST_PROXY)                    │──▶ network "outbound" (no
  │                           GET /health: the process is up              │    ports): Paystack and
  │                           GET /ready:  the database answers           │    Safaricom only
  └──────────────────────────────────────────────────────────────────────┘
                    │  network "db" (internal)
                    ▼
  ┌──────────────────────────────────────────────────────────────────────┐
  │ postgres 17   data in the "pgdata" volume                             │
  │ migrate       one-shot job: applies new migrations, then exits;       │
  │               the API starts only after it succeeds                   │
  └──────────────────────────────────────────────────────────────────────┘

  On the host: deploy/backup.sh every night (systemd timer) → /var/backups/axyon,
  encrypted to a public key (private key offline) and signed (verifying key offline);
  a failed night alerts a person.
```

Why it is laid out this way:

- **Only the edge can be reached from the internet.** No container publishes a port: Caddy binds 80 and 443 on the host, so the host firewall applies to them. The API and the database are on internal Docker networks. The API's address can't be typed into a browser.
- **The client's address can't be faked, and it is the real one.** Sign-in limits, rate limits and audit logs count by client address. The edge sees the visitor's real IPv4 or IPv6 address and overwrites `X-Forwarded-For` with it; the web server passes it on unchanged; the API believes it only from the web server's fixed address. See [Client addresses](#client-addresses).
- **Least privilege in the database.** The API has six logins, one for each kind of work: people signed in, background work and payment providers, sign-in, client links, claiming jobs, and joining. Each can do nothing until it takes its own narrow role for one transaction, under row-level security, and none can take another's. Only the one-shot migrate job has the schema owner's password. See [Database roles](#database-roles).
- **A private deployment.** The API runs with `AXYON_DEPLOYMENT=private`: one company, RADD's own, never charged, owned by `AXYON_OWNER_EMAIL`, with accounts only at `AXYON_ALLOWED_EMAIL_DOMAINS`. Public sign-up is closed by the API from the first start, and the edge refuses `/v1/signup` too; once the company exists, the database itself refuses any other, for every role. The company is created from the server by its owner, typing at a terminal ([step 12](#12-the-company-and-its-owner)), never from the web: sign-up can't yet prove who controls an address, so whoever knew the owner's address could otherwise take the owner's seat first.
- **The API refuses to start if it is set up wrongly.** It checks its settings, its database logins and the schema version first, and its settings against the database's own record of the deployment, and says exactly what to fix (see [Start-up checks](#start-up-checks)).
- **Exactly one API container.** Sign-in and request limits are kept in the API process's memory. Two API containers would each keep their own, doubling every limit, so don't scale the API out until the limits are shared.
- **Containers are locked down:** read-only file systems, no Linux capabilities (the edge keeps only the right to use ports 80 and 443), no privilege gains, non-root users for the app, logs capped at 50 MB per container. Base images and CI actions are pinned to exact digests and commits.

### Files

| File | What it is |
| --- | --- |
| `Dockerfile` | Builds two images: `api` (also runs the migrate job) and `web`. Node 26 slim (Active LTS), pinned by tag and digest. |
| `.dockerignore` | Keeps `.env` files, `.npmrc`, keys, `deploy/`, `.axyon-dev/`, `.git`, tests and `node_modules` out of every build. |
| `deploy/docker-compose.yml` | The production stack. |
| `deploy/.env.example` | Every setting. `deploy/gen-secrets.sh` turns it into `deploy/.env` (never committed). |
| `deploy/gen-secrets.sh` | Makes `deploy/.env` and every secret in it, and the backup signing key, without any secret on a command line. |
| `deploy/caddy/Caddyfile` | The edge. |
| `deploy/postgres/bootstrap.sql`, `restore-role.sql` | Create the database roles and logins. Run by themselves on the bundled Postgres's first start. |
| `deploy/db-logins.sh` | Makes the API's database logins and gives them their passwords (`--make`), keeps each to its own role (`--separate`), joins them again before going back to an old version (`--rejoin`), and checks them (`--check`). Its SQL is in `deploy/postgres/`. |
| `deploy/backup.sh`, `deploy/restore.sh` | Encrypted, signed backups; verified restores and the restore drill. |
| `deploy/alert.sh`, `deploy/systemd/*` | The nightly backup timer, an alert to a person when it fails, and the encrypted swap. |
| `deploy/rotate-db-password.sh` | A new password for one database login, in Postgres and `.env` together. |
| `packages/api/src/migrate.ts` | The migration runner (`npm run migrate`, or the `migrate` service). |
| `packages/api/src/provision.ts` | The set-up command (`npm run provision`) that creates the deployment's one company and its owner's account, once (step 12). |

---

## First deployment

What you need before you start:

- **A server**: Ubuntu 24.04 LTS or Debian 12, 64-bit, at least 2 vCPUs, **4 GB RAM** with 2 GB of encrypted swap (step 2; the sums are under [Memory](#memory)) and 40 GB of SSD. In Kenya if possible (see [Where backups are kept](#where-backups-are-kept)).
- **SSH access** with a key, as a user that can use `sudo`.
- **DNS control** for `radd.co.ke`.
- **An offline machine** you trust (a laptop that stays with you) for the backup key and the offline copies.
- About two hours.

### 1. DNS

Create an `A` record for `axyon.radd.co.ke` pointing at the server's public IPv4 address, and an `AAAA` record if the server has IPv6. Use a short TTL (300 seconds) until go-live is done. Add a `CAA` record so only Let's Encrypt may issue certificates for it:

```
axyon.radd.co.ke.  CAA  0 issue "letsencrypt.org"
```

Check from your own computer:

```bash
dig +short axyon.radd.co.ke A; dig +short axyon.radd.co.ke AAAA; dig +short axyon.radd.co.ke CAA
```

The certificate can't be issued until this answers with the server's address.

### 2. Harden the server

As your sudo user:

```bash
# Updates now, and security updates automatically from now on.
sudo apt update && sudo apt -y full-upgrade
sudo apt -y install unattended-upgrades age git ufw openssl curl
sudo dpkg-reconfigure -plow unattended-upgrades

# The clock must be right: two-step sign-in codes are based on time.
timedatectl            # "System clock synchronized: yes" and "NTP service: active"
```

**Encrypted swap**, so that building new images while Axyon runs can't use up the memory ([Memory](#memory)).

Linux moves to swap whatever it chooses, and on this server that can be a password or a key: `docker compose` reads every secret in `deploy/.env`, and a restore holds a one-off key in memory. (The containers themselves are kept out of swap.) In a plain swap file it would lie readable on the disk, in the provider's snapshots, and on a disk handed back. So the file is encrypted with a random key that is made new at each start and never written down: after a restart, nobody can read what was there, and nothing needs it.

The unit file is `deploy/systemd/axyon-swap.service`, in the code. The code comes in step 4, so do this part straight after it, **before** step 5 makes any secret:

```bash
sudo apt -y install cryptsetup-bin
sudo swapoff -a                                              # nothing uses plain swap from now on
grep -nE '^[^#].*\sswap\s' /etc/fstab                        # must print nothing: remove any line it prints (sudoedit /etc/fstab)
if [ -e /swapfile ]; then sudo shred -u /swapfile; fi        # an old plain one: overwritten, not just deleted
sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile
sudo cp /opt/axyon/deploy/systemd/axyon-swap.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now axyon-swap.service
```

Check it now, and again after a restart of the server (`sudo reboot`):

```bash
free -m                              # Swap: 2047 (or 2048)
swapon --show=NAME --noheadings      # exactly one line, /dev/dm-…: never /swapfile or a disk partition
sudo cryptsetup status axyon-swap    # "is active and is in use", type: PLAIN, cipher: aes-xts-plain64, keysize: 512 bits
grep -cE '^[^#].*\sswap\s' /etc/fstab   # 0
```

If `swapon --show` names anything but `/dev/dm-…`, stop: secrets could be written to the disk in the clear. If it prints nothing, there is no swap: `systemctl status axyon-swap` says why. Axyon runs without it, but don't build images beside it until it is back.

**SSH by key only.** First make sure your key works (`ssh -i ~/.ssh/id_ed25519 you@server`), then create `/etc/ssh/sshd_config.d/10-axyon.conf`:

```
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin no
```

and reload SSH with `sudo systemctl reload ssh`. Open a **second** SSH session to check you can still get in before closing the first.

**Firewall: only SSH, HTTP and HTTPS.**

```bash
sudo ufw default deny incoming
sudo ufw default allow outgoing
sudo ufw allow 22/tcp          # better: sudo ufw allow from <your office IP> to any port 22 proto tcp
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw allow 443/udp         # HTTP/3
sudo ufw enable
sudo ufw status verbose
```

If the provider has its own firewall (a "security group"), set the same four rules there too, for IPv4 and IPv6.

> **Docker and the firewall.** The edge binds 80 and 443 on the host itself, so these rules apply to it. A port that Docker *publishes* is opened by Docker around ufw: that is why no service in the compose file has a `ports:` line. Never add one (for example 5432 for Postgres).
>
> **The web server is reachable from this server itself.** Caddy runs on the host's network and reaches the web server at `172.30.20.10:3000` on the `axyon-edge` bridge. Any process on this server can reach that address too, and anything that does skips Caddy: it can set its own `X-Forwarded-For` (so it chooses the address its sign-in attempts are counted and audited under) and it skips the edge's `/v1/signup` refusal (the API and the database still refuse sign-up). So: run nothing else on this server, and give no one a shell on it who doesn't already have root.
>
> From **other** machines, nothing may reach `172.30.20.0/24`, even one on the provider's network that adds a route to it through this server. Docker Engine 28.0 and later drop routed traffic to container ports that aren't published (older versions didn't always), so:
>
> - install **Docker Engine 28.0 or later** (step 3);
> - never give a network `gateway_mode_ipv4=nat-unprotected` (that is the setting that opens unpublished ports again);
> - never set `allow-direct-routing` in `/etc/docker/daemon.json` or `DOCKER_INSECURE_NO_IPTABLES_RAW` for the Docker service (these concern published ports, of which there are none, but nothing here needs them);
> - never switch Docker to its nftables firewall (`"firewall-backend": "nftables"` in `/etc/docker/daemon.json` or `--firewall-backend` from Docker 29; the `DOCKER_FIREWALL_BACKEND` environment variable in Docker 28): with it, Docker has no `DOCKER-USER` chain and the rule below silently does nothing (step 10 catches it);
>
> and add this rule as well, so the protection doesn't rest on Docker alone. At the **end** of `/etc/ufw/after.rules` (`sudo nano /etc/ufw/after.rules`), after the last `COMMIT`:
>
> ```
> # Axyon: new connections to the web server's bridge only from the bridge itself.
> # ufw empties DOCKER-USER and refills it from this block at every reload: any other DOCKER-USER rule belongs here too.
> *filter
> :DOCKER-USER - [0:0]
> -A DOCKER-USER -d 172.30.20.0/24 ! -i axyon-edge -m conntrack --ctstate NEW -j DROP
> COMMIT
> ```
>
> then `sudo ufw reload`. Connections made from this server don't pass through `DOCKER-USER`, so Caddy is unaffected; replies to the web server's own outgoing connections aren't `NEW`, so they still arrive. Step 10 checks the rule is in force, and step 11 checks it from outside.

Disk encryption at rest depends on the provider: ask for it, and note the answer in the go-live checklist.

### 3. Install Docker

Install Docker Engine and the Compose plugin from Docker's own repository, following the official guide for your system: <https://docs.docker.com/engine/install/ubuntu/> (or `/debian/`). Then:

```bash
docker version && docker compose version      # Docker Engine 28.0 or later, Docker Compose v2
docker version --format '{{.Server.Version}}'  # must be 28.0 or later (see "Docker and the firewall", step 2)
grep -s firewall-backend /etc/docker/daemon.json   # must print nothing (or "iptables"); step 10 is the real test
```

Don't add everyday users to the `docker` group: membership is the same as root.

### 4. Get the code

```bash
sudo git clone <repository address> /opt/axyon      # a read-only deploy key for a private repository
cd /opt/axyon
sudo git checkout <the commit or tag being released>
alias dc='sudo docker compose -f deploy/docker-compose.yml'
```

(Put the `alias` line in your `~/.bashrc` to keep it.)

Now set up the encrypted swap (step 2), before any secret exists.

### 5. Generate the secrets

```bash
sudo deploy/gen-secrets.sh
```

It creates `deploy/.env` (readable by root only), fills the eight database passwords and `AXYON_SECRET_KEY` with fresh random values, and creates the **backup signing key** at `/etc/axyon/backup-signing.key`. It never changes a value that is already there, so running it again is safe. In a `deploy/.env` from an earlier version it adds the password lines that came since. It never adds a missing `AXYON_SECRET_KEY` line: it stops, because a new key can't open what the old one sealed.

No secret ever appears on a command line: they are read from `/dev/urandom` through pipes and written by the shell itself, so none reaches sudo's log, the process list or your shell history. **Don't generate secrets any other way** (for example `sudo sed … $(openssl rand …)`: sudo would log every value). Check, now and before go-live, that the log holds none:

```bash
sudo journalctl _COMM=sudo | grep -c -E '[0-9a-f]{64}|[A-Za-z0-9+/]{43}='      # 0
```

Then, as the script says:

- **Copy `AXYON_SECRET_KEY` into the offline vault** (step 6). It can't be replaced: it seals every person's two-step sign-in key, the payment provider keys, the mail server passwords and client links, and a restored database is useless without it.

  ```bash
  sudo grep '^AXYON_SECRET_KEY=' deploy/.env     # copy the value into the vault, then clear the screen
  ```

  Never change it on a running system, and never put it anywhere else (chat, email, a ticket, a document).
- **Copy the signing key's public half** (printed by the script, `-----BEGIN PUBLIC KEY-----` …) into the vault as `axyon-backup-signing.pub`. Restores check every backup against it. It isn't secret, but the copy you check with must be one you trust, so keep it offline, not only on the server.

Then fill in **whose deployment this is**. These aren't secrets, so the script leaves them to you, and lists the ones still empty:

```bash
sudoedit deploy/.env
```

- `AXYON_DEPLOYMENT=private` is already there. Leave it: this stack is built for a private deployment.
- `AXYON_OWNER_EMAIL`: the owner's address, the one they will sign in with. For RADD: `ian@radd.co.ke`.
- `AXYON_ALLOWED_EMAIL_DOMAINS`: the email domains whose people may hold an account, comma-separated. For RADD: `radd.co.ke`. They are matched exactly (a sub-domain only if it is listed), and the owner's domain must be one of them.

Docker Compose refuses every command until both are filled in. The API checks all three at every start and stops, saying why, on a value it can't read, an owner outside the domains, an example domain such as `example.com`, or a stand-in such as `<owner>@…`. Get the address right now: in step 12 the company is created for it, for good.

### 6. The backup key pair (offline)

On the **offline machine**, not the server:

```bash
age-keygen -o axyon-backup.key        # prints "Public key: age1…"
```

- `axyon-backup.key` is the **private key**. It decrypts every backup. It never goes to the server. Keep two copies offline, for example in a password manager vault that Ian controls and on an encrypted USB stick in a safe, together with `AXYON_SECRET_KEY` and `axyon-backup-signing.pub`.
- The **public key** (`age1…`) can only encrypt. Put it on the server:

  ```bash
  sudo sed -i "s|^BACKUP_AGE_RECIPIENT=.*|BACKUP_AGE_RECIPIENT=age1…|" deploy/.env      # a public key: fine on a command line
  ```

### 7. Build the images

```bash
sudo sed -i "s|^AXYON_VERSION=.*|AXYON_VERSION=$(git rev-parse --short HEAD)|" deploy/.env
dc build          # 5 to 15 minutes the first time
sudo docker image ls | grep axyon
```

This makes `axyon-api:<version>` and `axyon-web:<version>`. No secret goes into either image: they are given secrets only when they start.

### 8. Start the database and make its logins

```bash
dc up -d postgres
dc ps                     # wait for postgres to show "healthy" (up to a minute the first time)
dc logs postgres | grep -i -E "error|axyon-bootstrap|axyon-restore-role"
```

On its very first start (an empty `pgdata` volume), Postgres runs `deploy/postgres/bootstrap.sql` and `restore-role.sql`, which create every role and login. Then give the API's logins their passwords from `.env`, and check them:

```bash
sudo deploy/db-logins.sh --make
sudo deploy/db-logins.sh --check
```

`--check` must print these six lines and no fault:

```
axyon_api takes axyon_app
axyon_auth_api takes axyon_auth
axyon_joining_api takes axyon_provisioner
axyon_public_api takes axyon_public
axyon_system_api takes axyon_app
axyon_worker_api takes axyon_rules, axyon_worker
```

See [Database roles](#database-roles) for what each is, and for a managed Postgres.

### 9. Run the migrations

```bash
dc run --rm migrate
```

It prints each migration as it applies it, for example:

```
Axyon migrations: database axyon on postgres:5432 as axyon_owner; 11 in this build.
0 applied, 11 pending.
Applied 0001_foundation.sql in 412 ms (sha256 3f1c0e9a6b2d…)
…
Done: applied 11 migrations. The schema is up to date.
```

To check without changing anything (exit code 1 if anything is pending or wrong):

```bash
dc run --rm migrate node packages/api/dist/migrate.js --check
```

How the runner behaves:

- It connects as **`axyon_owner`** (`MIGRATION_DATABASE_URL`) and refuses a superuser or a role with `BYPASSRLS`. To a database that isn't local or private, it insists on `sslmode=verify-full`.
- Each migration runs in **its own transaction**, together with the row that records it: it is applied completely or not at all.
- A **Postgres advisory lock** makes two deploys take turns; the second finds nothing left to do. (The lock belongs to the connection: connect directly, not through PgBouncer in transaction mode.)
- Each applied migration is recorded in `axyon_schema_migrations` with its **SHA-256** (the same as `sha256sum` gives). If a file that was already applied has changed, the runner stops and changes nothing: put the old file back and make the change in a new migration.
- A migration waits at most 30 seconds for a table lock (`MIGRATION_LOCK_TIMEOUT_MS`) and is then rolled back, so it never stalls the running API. Run it again when things are quieter.

### 10. Start everything

```bash
dc up -d
dc ps            # postgres, api, web, edge "healthy" or "running"; migrate "exited (0)"
```

`up` always runs `migrate` first; the API starts only if it succeeds, and the web server only once the API is healthy. The edge then asks Let's Encrypt for the certificate; watch it with `dc logs -f edge`.

**Check that the containers are kept out of swap.** Where the kernel can't enforce it, Docker only warns:

```bash
sudo docker info 2>&1 | grep -i "swap limit"           # must print nothing ("No swap limit support" is the warning)
for s in postgres api web edge; do dc exec -T $s cat /sys/fs/cgroup/memory.swap.max; done     # 0, four times
```

If the API keeps restarting, it is refusing to start: `dc logs api` says why, in plain sentences, each with the fix.

Until step 12 the deployment has no company, and the API says so in its log ("This private deployment has no company yet…"). Nobody can create one from the web meanwhile: sign-up is closed from the first start.

With the stack running, check that the firewall rule from step 2 is **in force**, not just listed. Listing alone proves nothing: ufw creates the chain whether or not anything sends packets to it.

```bash
sudo iptables -S FORWARD | grep -- '-j DOCKER-USER'    # must print a line: Docker sends forwarded traffic through the chain
sudo ufw reload && sudo ufw reload                     # twice, with Docker running: no error from ufw
sudo iptables -S DOCKER-USER | grep -c axyon-edge      # must print 1: the rule is there exactly once
sudo iptables -S FORWARD | grep -- '-j DOCKER-USER'    # still there after the reloads
```

If the first or last line prints nothing, stop: Docker isn't using the chain (check `firewall-backend` and the Docker version).

### 11. Check it

From the server (`/health` and `/ready` are not reachable from outside, on purpose):

```bash
dc exec api node -e "fetch('http://127.0.0.1:8080/health').then(r=>r.text()).then(console.log)"   # {"ok":true}
dc exec api node -e "fetch('http://127.0.0.1:8080/ready').then(r=>r.text()).then(console.log)"    # {"ok":true}
dc logs api | grep "Start-up checks passed"
dc logs api | grep "Private deployment for"
```

The last line must read, with the address and domains from `deploy/.env`:

```
Private deployment for ian@radd.co.ke: public sign-up closed, accounts limited to radd.co.ke.
```

If it says "Open platform" instead, or names another address, stop: `deploy/.env` is wrong.

`/health` means the process is up; `/ready` means the database answers within 2 seconds (it returns 503 `{"ok":false}` otherwise). The container health checks use `/ready` for the API and the sign-in page for the web server.

From your own computer:

```bash
curl -sI http://axyon.radd.co.ke | head -3                    # 308 redirect to https://
curl -sI https://axyon.radd.co.ke/sign-in | grep -i -E "^HTTP|strict-transport|content-security"
curl -s -o /dev/null -w "%{http_code}\n" https://axyon.radd.co.ke/health          # 404: the API's own addresses aren't public
curl -s https://axyon.radd.co.ke/v1/auth/options; echo                            # {"signUp":"closed"}: the API says sign-up is closed
curl -s -o /dev/null -w "%{http_code}\n" -X POST https://axyon.radd.co.ke/v1/signup   # 404: the edge refuses sign-up too
nc -vz -w 5 <server IP> 8080; nc -vz -w 5 <server IP> 3000; nc -vz -w 5 <server IP> 5432   # all must fail
```

**Check the web server can't be reached around Caddy.** From another machine at the same provider (on the server's private network, if it has one), add a route to the bridge through the server and try it:

Two addresses are tried. Since Docker 28.0.2, Docker itself drops packets for a container's own address (`.10`) before they reach `DOCKER-USER`, so the Axyon rule is tested with an address in the same subnet that no container has (`.99`):

```bash
# On the server: zero both counters.
sudo iptables -Z DOCKER-USER; sudo iptables -t raw -Z PREROUTING
# On the other machine:
sudo ip route add 172.30.20.0/24 via <server's address on that network>
nc -vz -w 5 172.30.20.10 3000      # must fail (time out)
nc -vz -w 5 172.30.20.99 3000      # must fail (time out): no container has .99
sudo ip route del 172.30.20.0/24
# On the server:
sudo iptables -t raw -L PREROUTING -v -n | grep 172.30.20.10   # first column above 0: Docker's own rule dropped the first
sudo iptables -L DOCKER-USER -v -n                             # the Axyon rule's first column above 0: it dropped the second
```

- Either connects: stop. Check the Docker version, the firewall backend and the rule in step 2.
- Both fail and both counts are above 0: Docker's rule and the Axyon rule each dropped theirs. Done.
- Both fail and both counts are 0: the packets never reached the server (many providers' networks carry only their own addresses), so this test proved nothing either way. Write "not carried by the provider's network" in the checklist; Docker's own rule (the version check in step 3) and the Axyon rule being in force (step 10) stand.
- Any other mix: stop and look again before going on (on Docker 28.0.0 or 28.0.1 the first count stays 0 and the Axyon rule drops both; upgrade).

**Check the API sees your real address, over IPv4 and over IPv6** (the most important check on this page; see [Client addresses](#client-addresses)). From a computer that has both (a phone hotspot usually does), with a made-up header to prove it is ignored:

```bash
curl -4 -s -o /dev/null -H "X-Forwarded-For: 203.0.113.9" https://axyon.radd.co.ke/v1/me
curl -6 -s -o /dev/null -H "X-Forwarded-For: 203.0.113.9" https://axyon.radd.co.ke/v1/me
```

then on the server `dc logs --since 2m api | grep '/v1/me'`. The `ip` in the two lines must be **your own** IPv4 address and **your own** IPv6 address (`curl -4 ifconfig.co` and `curl -6 ifconfig.co` show them). Never `203.0.113.9`, never `172.30.x.x` or another private address. Also: `dc logs api | grep "private or missing client address"` must find nothing. If either check fails, stop: the sign-in limits can't tell visitors apart.

### 12. The company and its owner

RADD's company and the owner account for **ian@radd.co.ke** are made by **Ian himself**, on the server, with the set-up command (`npm run provision`). It is never done from the web: public sign-up is closed to everyone, the owner included, from the first start.

The image has no npm, so in the API's container the command is the one `npm run provision` runs, `node packages/api/dist/provision.js`. It runs with the API's own settings from `deploy/.env`. It reads the password only from a terminal, typed and not shown: anything piped or redirected into it is refused before it reads, opens or looks up anything, so the password is never left in a shell history, a script or a file.

1. Ian connects to the server over SSH himself, from his own computer, and goes to the code:
   ```bash
   cd /opt/axyon
   sudo docker compose -f deploy/docker-compose.yml run --rm --no-deps api node packages/api/dist/provision.js
   ```
   (`docker compose run` gives the command a terminal: don't add `-T`, and don't pipe or redirect anything into it. `--no-deps` leaves the running stack alone.)
2. It first prints the rules in force. Check them before going on: `Private deployment for ian@radd.co.ke: public sign-up closed, accounts limited to radd.co.ke.` If the address is wrong, press Ctrl-C, correct `deploy/.env` and `dc up -d api`, and start again.
3. It asks for the company name (`RADD Limited`), the KRA PIN, his name, and a password, twice. He types the password from his password manager (12 characters or more; a short sentence works well). Nothing he types for it is shown.
4. "Done. RADD Limited is set up and will never be charged." In the same transaction it records in the database that this deployment is private: from now on the database refuses any further company, for every role, and the command refuses to run again.
5. He opens https://axyon.radd.co.ke/sign-in, signs in, scans the code with his authenticator app and enters a code: two-step sign-in is now on.
6. He is shown **10 recovery codes once**. He keeps them offline (printed in a safe, or in his password manager), not on the server and not in email.
7. Restart the API, so that it checks its settings against the record just made (it refuses to start if they disagree), and check:
   ```bash
   dc restart api && sleep 20
   dc logs --since 1m api | grep -E "Private deployment for|no company yet|will not start"
   # Only the "Private deployment for ian@radd.co.ke: …" line: no "no company yet", no "will not start".
   curl -s https://axyon.radd.co.ke/v1/auth/options; echo                         # {"signUp":"closed"}
   ```

Nobody else runs this command, or types, sees or keeps his password, his authenticator code or his recovery codes. **No AI agent ever runs it or holds his credentials**, not even briefly. There is no "turn two-step off" switch for anyone, administrators included.

Invitations (`/join/…`) are how everyone else joins, so Ian brings people in from Settings › People. Only addresses at `AXYON_ALLOWED_EMAIL_DOMAINS` can be invited.

### 13. Backups

Set up the nightly backup and its alerts now, before any real data goes in: see [Backups and the restore drill](#backups-and-the-restore-drill).

---

## Client addresses

Sign-in limits (wrong passwords per address and email, and per address), the limits on public links and webhooks, and every audit log depend on the API knowing each visitor's real address. **This is the tested layout**:

1. **Caddy runs on the host's own network** (`network_mode: host`). Visitors connect straight to it, over IPv4 or IPv6, so `{remote_host}` is their real address. (With a published port instead, Docker translates addresses; for IPv6 visitors on an IPv4-only Docker network it substitutes the bridge's own address, so every IPv6 visitor would look the same.)
2. Caddy deletes any `X-Forwarded-For`, `Forwarded`, `X-Real-IP` and similar header the visitor sent, and sets `X-Forwarded-For` to `{remote_host}`.
3. Caddy proxies to the web server at its fixed address on the `edge` network, `172.30.20.10:3000`. Nothing is published.
4. Next.js passes `X-Forwarded-For` on unchanged (it only adds the header when it is missing).
5. The API trusts `X-Forwarded-For` only from the web server's fixed address on the `backend` network (`AXYON_TRUST_PROXY=172.30.10.10`), and counts an IPv6 address by its /64 (and, for sign-in, its /56 too: 200 wrong passwords in 15 minutes, and two password checks at a time).

What the API's tests prove for this layout (`packages/api/test/deploy.test.ts`, "client addresses in the deployed layout"): requests arrive from `172.30.10.10` carrying the visitor's IPv4 or IPv6 address; a stranger's wrong passwords for the owner's email hold back only the stranger; a stranger rotating addresses inside one IPv6 /64 and through many emails is one address, capped at 50; a public-link visitor's 600 requests a minute are theirs alone; and if the edge ever passes a private address instead, there is no shared per-address bucket for one visitor to fill for everyone, and the API logs a warning ("private or missing client address") at once and every 15 minutes.

What only a real server can show is the first step, so step 11's `curl -4` and `curl -6` check is required at first deployment and after any change to the edge, the firewall, the provider's network or Docker. If a CDN or load balancer is ever put in front, its address replaces the visitor's: Caddy then needs `trusted_proxies` for its ranges and `{client_ip}`.

The API refuses to start with a trust setting that would let a client choose its own address (`AXYON_TRUST_PROXY=true`, a number of hops, or a range reaching the public internet) unless `AXYON_TRUST_PROXY_ACKNOWLEDGED=yes` is also set, and then warns at every start. The compose file uses the safe form; don't change it.

---

## Database roles

| Role | Login | What it is for | Who has the password |
| --- | --- | --- | --- |
| `postgres` | yes | Administrator (superuser) of the bundled Postgres. Backups and emergencies only. | `deploy/.env` (`POSTGRES_PASSWORD`) |
| `axyon_owner` | yes | Owns the schema; runs migrations. An ordinary role: not a superuser, no `BYPASSRLS`, can't create roles or databases. | `deploy/.env`, given to the **migrate job only** |
| `axyon_api` | yes | The requests of people signed in. Takes `axyon_app`, and sees nothing until a person is named. | `deploy/.env`, given to the **API only**, like the five below |
| `axyon_system_api` | yes | Work that is nobody's: background jobs inside a company, and what payment providers tell us. Takes `axyon_app`, and never counts as a person. | as above |
| `axyon_auth_api` | yes | Sign-in, sessions, and looking up every request's session. Takes `axyon_auth`. **The most valuable: it could sign in as anyone.** | as above |
| `axyon_public_api` | yes | Client links. Takes `axyon_public`. | as above |
| `axyon_worker_api` | yes | Claiming background jobs, and companies' own rules. Takes `axyon_worker` and `axyon_rules`. | as above |
| `axyon_joining_api` | yes | Joining a company, and the set-up command (step 12). Takes `axyon_provisioner`. | as above |
| `axyon_app` | no | Everything a signed-in person does, inside one company, under row-level security. | — |
| `axyon_auth` | no | Sign-in and sessions; the only role that can read password hashes. | — |
| `axyon_provisioner` | no | Creates a workspace, subscription and company: here, only for the set-up command (step 12). The only role that may read or write the database's record of a private deployment. | — |
| `axyon_public` | no | Client links: may only call a few narrow functions. | — |
| `axyon_worker` | no | The background worker (repeating invoice drafts, re-checking open online payments, sending documents to eTIMS, sending email, noting when depreciation is ready, watching the help desk's targets): can read no table, and may only claim a job, finish it, ask each job what is due (ids only), and record what KRA returned for an eTIMS submission take and record an email it sends, and mark a help desk target missed, tell people so and close what has stayed resolved (all it writes for a company; `axyon_app` can't). The rest of the work runs as `axyon_app`, company by company. | — |
| `axyon_rules` | no | A company's automatic rules act in it (wave 3). Whatever a person's rights are, in this role every question about them is answered no, so a rule has only what the role itself is given: nothing until migration 0066. | — |
| `axyon_backup` | socket only | `backup.sh` reads the whole database as it, and can change nothing. No password: it can't sign in over the network. | — |
| `axyon_restore` | socket only | `restore.sh` restores as it: not a superuser, so a restored backup can't run programs or read server files. `BYPASSRLS` to read back the copy; a member of `axyon_owner`. No password: it can't sign in over the network. | — |

Each of the API's logins is `NOINHERIT` and holds no right of its own until it takes its role. `deploy/postgres/bootstrap.sql` and `restore-role.sql` make them all. They contain no password and are safe to run again. `deploy/db-logins.sh --make` runs both, so it also adds a role that came with a later version, and then sets the passwords. The postgres container keeps `axyon_owner`'s and `axyon_api`'s first passwords in its environment; the other five are never given to it.

**What this protects.** A fault that let someone run SQL of their own stays within that login: a client link can't read a table, a member's request can't read a password hash or act as the worker, and nobody's request can do a payment provider's work. **What it doesn't:**

- SQL on `axyon_api` could still name any person in any company, the owner included. Closing that is a second part, DL-2 ([Go-live checklist](#go-live-checklist-gate-1-a8-cutover)).
- SQL on `axyon_auth_api` could make a session for anyone.
- Someone who runs *code* in the API's container has every password in it, and `AXYON_SECRET_KEY`.

**Every night** `backup.sh` checks the logins as `--check` does. If one can take more or less than its role, the backup is kept, the run fails, and the alert says which login and what to run. The usual cause would be an older version's `bootstrap.sql` run by mistake: `dc stop api`, `sudo deploy/db-logins.sh --separate`, `dc up -d`.

### Start-up checks

Whatever `NODE_ENV` says, the API refuses to start, and says why, if:

- `AXYON_DEPLOYMENT` is missing, blank or neither `private` nor `open`; `private` lacks `AXYON_OWNER_EMAIL` or `AXYON_ALLOWED_EMAIL_DOMAINS`; either is blank or can't be read; or the owner's domain isn't one of the allowed ones. Nothing falls back to open sign-up.
- `AXYON_ONLINE_PAYMENTS` is anything other than `on`, `off` or unset (unset is off).
- `AXYON_WORKER` is anything other than `on`, `off` or unset (unset is on).
- `AXYON_DB_CONNECTIONS` is anything other than a whole number from 13 to 50, or unset (unset is 15). Below 13, fewer than three would be left for people.
- `AXYON_PASSWORD_THREADS` is anything other than a whole number from 1 to 8, or unset (unset is 2).
- its settings disagree with the database's own record (written by the set-up command in step 12): the database belongs to a private deployment and the settings don't say private, or name another owner; or the settings say private and the database holds a company the set-up command didn't make; or the database can't be read, or lacks migration 0010.

Unless `NODE_ENV` is `development` or `test` (a typo, "staging" or no `NODE_ENV` at all gets the checks; the image sets `production`), it also refuses to start, and says why, if:

- `AXYON_OWNER_EMAIL` or `AXYON_ALLOWED_EMAIL_DOMAINS` holds a stand-in (`<owner>@…`, `REPLACE_ME`) or a domain kept for examples and tests (`example.com`, `.test` …), which development allows (the set-up command refuses these too);
- `DATABASE_URL`, or the address of any of the other five logins (`AXYON_SYSTEM_DATABASE_URL`, `AXYON_AUTH_DATABASE_URL`, `AXYON_PUBLIC_DATABASE_URL`, `AXYON_WORKER_DATABASE_URL`, `AXYON_JOINING_DATABASE_URL`), is missing or malformed, still holds a placeholder, names a login other than its own, or points at a database that isn't local or private without exactly one `sslmode`, set to `verify-full`; or `MIGRATION_DATABASE_URL` has been given to the API (only the migrate job may have the owner's password);
- `AXYON_SECRET_KEY` is missing, isn't 32 bytes of base64, or doesn't look random;
- `AXYON_PUBLIC_URL` isn't a bare `https://` address (no path, no sign-in details, no trailing slash, not localhost);
- `AXYON_PAYMENTS_DEMO` is set at all (it is a development setting);
- `AXYON_TRUST_PROXY` can't be read, or would let a client choose its own address without `AXYON_TRUST_PROXY_ACKNOWLEDGED=yes` ([Client addresses](#client-addresses)); or `PORT` can't be read;
- a database login can't sign in; is a superuser; has `BYPASSRLS`, `CREATEROLE`, `CREATEDB` or `REPLICATION`; inherits its role's rights (isn't `NOINHERIT`); is missing its role; can take any other role (another login's, the owner, an administrator, `pg_read_all_data`…); owns the database, the schema, a table or a function; holds rights of its own; or may create objects in the schema; or if any of the roles can log in or has been given more than it should. A server that still has one login for everything is refused with the command that puts it right;
- anyone else can take one of the roles or logins. An administrator that is a superuser is passed over, and so is a managed server's administrator listed as a member that can neither take nor inherit the role;
- two logins are not connected to the same database;
- anything in the schema belongs to a role other than one ordinary owner (for example a table made by hand as `postgres`, whose functions would get round row-level security);
- a database login, or any of the roles, may create temporary tables in the database (PostgreSQL gives that right to everyone by default, and `deploy/postgres/bootstrap.sql` takes it away with `REVOKE ALL ON DATABASE … FROM PUBLIC`). A database made by `bootstrap.sql` passes. On a managed database, or where someone has since granted rights on the database, the message names the roles and the statement to run as the administrator; then start the API again;
- the schema has migrations pending, or an applied migration has changed since.

A schema *newer* than the build (after a rollback) is allowed, with a note in the log.

### A managed Postgres instead

To use a managed PostgreSQL 17 (in Kenya, if the provider has one):

1. Remove the `postgres` service and the `pgdata` volume from `deploy/docker-compose.yml`, and the `depends_on: postgres` entries.
2. Create a database called `axyon`. As its administrator, with psql 15 or later:
   ```bash
   psql "postgres://ADMIN@HOST:5432/axyon?sslmode=verify-full" -f deploy/postgres/bootstrap.sql
   psql "postgres://ADMIN@HOST:5432/axyon?sslmode=verify-full" \
     -c '\password axyon_owner' -c '\password axyon_api' -c '\password axyon_system_api' -c '\password axyon_auth_api' \
     -c '\password axyon_public_api' -c '\password axyon_worker_api' -c '\password axyon_joining_api'
   psql "postgres://ADMIN@HOST:5432/axyon?sslmode=verify-full" -tA -f deploy/postgres/check-logins.sql      # must print nothing
   ```
   `\password` sends only a hash: the password is never shown, logged or kept in history. Put the same passwords in `deploy/.env` with `sudoedit` (not on a command line). If the administrator isn't a superuser it may first need `GRANT axyon_owner TO <administrator>` (revoke it afterwards). `restore-role.sql` (for `axyon_restore` and `axyon_backup`) needs a superuser; without one, back up and restore with the provider's own tools and run `restore.sh`'s checks by hand. `db-logins.sh` and `rotate-db-password.sh` work with the bundled Postgres only: here, use `\password`, and run `deploy/postgres/separate-logins.sql` or `rejoin-logins.sql` with `-f` where this guide says `--separate` or `--rejoin`.
3. Change the host in `MIGRATION_DATABASE_URL` and in the API's six addresses (`DATABASE_URL` and the five `AXYON_…_DATABASE_URL`), and add TLS: `…@HOST:5432/axyon?sslmode=verify-full` (plus `&sslrootcert=/run/ca.pem` if the provider's CA isn't a public one, mounting that file in both services). The API and the migrate job refuse to start without `verify-full` to a host that isn't private. Connect directly, not through a pooler in transaction mode.
4. Allow connections only from the server's address.
5. Backups: see `BACKUP_DATABASE_URL` in `deploy/backup.sh`, and keep the provider's own backups switched on.

---

## Memory

Every container has a ceiling, set in `deploy/docker-compose.yml` and changed in `deploy/.env`. One that passes it is stopped and started again by itself; without a ceiling, Linux picks what to stop on the whole server, and that could be the database. The containers don't use swap, and the server's own is encrypted ([step 2](#2-harden-the-server)).

The sums, in MB, for a server with 4 GB (about 3,900 usable):

| Container | Ceiling | What it is made of |
| --- | --- | --- |
| `postgres` | 1,024 | The API's 15 connections, 510 (the table below); shared buffers 128; up to three autovacuum workers × 64 = 192; the backup, `migrate` and the server's own processes about 100; `/dev/shm` at most 64. 994 in all, 30 spare. Queries are not split between processes, which would take more. |
| `api` | 896 | JavaScript 384 (the request limits are inside it: at most about 40 for each limiter that is full); two password threads × 140 = 280; Node itself about 120; the health check, a second Node, about 45; `/tmp` at most 16. 845 in all, 51 spare. |
| `web` | 512 | JavaScript 256; Node and Next.js about 130; the health check about 45; its cache at most 32 and `/tmp` 16. 479 in all, 33 spare. |
| `edge` | 192 | Caddy is told to stay under 160. |
| **All four** | **2,624** | |

The API's connections, and what each may hold in Postgres. They open when first needed and close after ten idle seconds, so these are the most there can be:

| Login | Connections | MB each | MB |
| --- | --- | --- | --- |
| `axyon_api` | 5 | 50 | 250 |
| `axyon_system_api` | 2 | 50 | 100 |
| `axyon_auth_api` | 3 | 20 | 60 |
| `axyon_public_api` | 2 | 15 | 30 |
| `axyon_worker_api` | 2 | 25 | 50 |
| `axyon_joining_api` | 1 | 20 | 20 |
| **All** | **15** | | **510** |

- **Every ceiling reached at once**: 2,624 + 350 for the system = 2,974. That leaves about 900.
- **An ordinary day** is far lower: postgres about 430, api 200, web 190, edge 50, the system 350. About 1,220, which leaves about 2,680.
- **Building the images** (step 7, and every update) needs about 1,200 at once, and 2,000 when the packages have changed, because both images then install theirs together. On an ordinary day that fits in memory. With every ceiling reached it does not (2,974 + 2,000 = 4,974), which is what the 2 GB of swap is for: 3,900 + 2,048 = 5,948.
- `migrate` (256) runs on its own, before the new API starts and never during a build.

Measured on 24 Dec 2026, outside Docker: a connection held 50 after 6,000 requests on PostgreSQL 16 (on 26 Dec, over 3,000 lighter requests on separate logins, not counting shared buffers: people's 15 at most, the worker's 9, joining 7, client links 4, sign-in 3; the system login's was not measured); the API 151 after 32,000; 16 password checks sent at once peaked at 297 on two threads, 552 on four, and took as long either way; the web server 190 after 1,500 pages; the web build 748, the API's compile 418, one package install 979. The system, Caddy, the health check and the autovacuum figures are estimates. Compare with the real server in its first week, and after a build:

```bash
free -m; sudo docker stats --no-stream          # use against each ceiling
for s in postgres api web edge; do sudo docker inspect -f '{{.Name}} stopped for memory: {{.State.OOMKilled}}, restarts: {{.RestartCount}}' $(dc ps -q $s); done
sudo journalctl -k --since -7d | grep -i "out of memory"     # nothing
```

**To change one**: work the sum through again first. `AXYON_DB_CONNECTIONS` and `AXYON_POSTGRES_MEMORY` go together: the other logins keep their 10, people get the rest, and each of theirs is 50 MB. So do `AXYON_PASSWORD_THREADS` and `AXYON_API_MEMORY` (140 MB for each thread). A `_HEAP_MB` is only JavaScript's share: raise the container's ceiling by as much. The API works the postgres and api sums through at every start and logs a `MEMORY WARNING` when they don't fit. Then `dc up -d`; changing `postgres` restarts the database, a few seconds' pause.

Five connections serve far more than five people: each is held for one request's few milliseconds. When a login's are all busy, its next request waits up to 10 seconds, then fails with an error that is logged. The other logins aren't held up: people's slow reports don't stop sign-in, and a flood of client links doesn't stop staff.

**Password checks** (`AXYON_PASSWORD_THREADS`, two): each takes about 0.3 seconds of a processor. They have threads of their own, so nothing else waits behind them. Four for each thread may be running or waiting, eight in all, which clears in two to three seconds; anyone after that is told to wait a few seconds and try again. One address may have two of them (an IPv6 /56 counts as one), and two of the eight are kept for signed-in people and for networks someone has been signed in from in the last 30 days, since the API last started. (On an open deployment, only people whose company has been here a week count, so a stranger can't sign up and take them.) Nobody waits more than ten seconds: a check with no answer by then is given up, its thread is replaced, and the person is told to try again. If they keep being told so, see [Sign-in is being flooded](#sign-in-is-being-flooded). On a server with more processors, raise the number to match them, with the memory.

## Updates and rollback

### Updating

```bash
cd /opt/axyon
sudo git fetch && sudo git checkout <new commit or tag>
sudo sed -i "s|^AXYON_VERSION=.*|AXYON_VERSION=$(git rev-parse --short HEAD)|" deploy/.env
dc build --pull                  # --pull also picks up Node and Debian security fixes
sudo deploy/backup.sh --manual   # a fresh backup just before the schema changes (kept apart from the nightly ones)
dc up -d                         # runs migrate, then replaces api and web
dc ps && dc logs --since 5m api | grep -E "Private deployment for|Start-up checks|will not start|SECURITY WARNING"
```

**The first update that brings separate database logins (26 Dec 2026).** Before it, the API had one login for everything. Do this instead of the block above, in this order, the first three commands straight after each other:

```bash
cd /opt/axyon
sudo git fetch && sudo git checkout <new commit or tag>
sudo deploy/gen-secrets.sh           # adds the five new passwords. Until then Docker Compose refuses every command
sudo deploy/db-logins.sh --make      # makes the logins, and raises AXYON_DB_CONNECTIONS to 15 if it is less
sudo sed -i "s|^AXYON_VERSION=.*|AXYON_VERSION=$(git rev-parse --short HEAD)|" deploy/.env
dc build --pull
sudo deploy/backup.sh --manual
dc stop api                          # from here until the new one is healthy, people see an error: about a minute
sudo deploy/db-logins.sh --separate
dc up -d
dc ps && dc logs --since 5m api | grep -E "Private deployment for|Start-up checks|will not start|SECURITY WARNING"
sudo deploy/db-logins.sh --check
```

- The version that is running carries on until `dc stop api`. You can stop at any line before that, for as long as you like; from `--make` on, the nightly backup works too. Its run ends with an alert that the logins aren't separate yet; the backup is kept.
- If `--separate` is forgotten, the new API refuses to start and says to run it. Nothing is lost.
- `--make` also adds the roles that came with migrations 0027 (`axyon_worker`) and 0065 (`axyon_rules`), which the migration owner may not create. Without them `migrate` stops at those migrations and says so.

**A later version that brings a new role or login** says so in its notes: run `gen-secrets.sh` and `db-logins.sh --make` after the checkout, as above.

The API and web server are replaced one after the other: expect a few seconds of errors during the switch. Rebuild with `--pull` at least monthly even without code changes, and merge Dependabot's base-image updates, to pick up security fixes.

A change to `deploy/caddy/Caddyfile` takes effect with `dc restart edge` (the edge has no admin endpoint to reload through).

### Rolling back

The previous images are still on the server under their old tag:

```bash
sudo docker image ls axyon-api                     # find the previous tag
sudo sed -i "s|^AXYON_VERSION=.*|AXYON_VERSION=<previous tag>|" deploy/.env
dc up -d
```

**To a version from before separate database logins**, join the logins first, **from the newer checkout**, because the older one has no such script:

```bash
dc stop api
sudo deploy/db-logins.sh --rejoin                  # axyon_api takes every role again; the other five can't sign in
sudo git checkout <the older commit>
sudo sed -i "s|^AXYON_VERSION=.*|AXYON_VERSION=<previous tag>|" deploy/.env
dc up -d
```

No data is touched, and the migration stays: with one login it changes nothing. Leave the new lines in `deploy/.env`. The older API may log a `MEMORY WARNING` about 15 connections: set `AXYON_DB_CONNECTIONS=10` if it will stay for long. To come forward again, follow the update above.

If the older version is from **before migration 0065** as well, its API refuses a login that can take a role it doesn't know. After `--rejoin`, as the administrator: `revoke axyon_rules from axyon_api;`. From then on run only that version's own `bootstrap.sql`.

The older build sees migrations it doesn't know, logs a note and runs anyway. That is safe **only because migrations are written to keep the previous version working**: they add tables, columns and functions; they don't rename or drop what the previous version uses (that waits for a later release). If a release ever breaks that rule, rolling back means restoring the backup taken just before the update, losing everything since: say so in the release notes before deploying it.

Keep the last three versions' images; remove older ones with `sudo docker image rm axyon-api:<tag> axyon-web:<tag>`.

---

## Backups and the restore drill

### What happens every night

`deploy/backup.sh`, run by a systemd timer at 02:30 Nairobi time:

1. reads the schema's state (migrations recorded, tables with forced row-level security);
2. runs `pg_dump` in custom format inside the Postgres container, as `axyon_backup`, which can read everything and change nothing, and streams it straight into `age`, encrypted to the **public** key `BACKUP_AGE_RECIPIENT`, hashing it on the way (nothing unencrypted touches the disk);
3. writes a **manifest** (the file's size and SHA-256, the dump's SHA-256, the schema's state, the time) and **signs** it with the signing key in `/etc/axyon` (outside the backup folder);
4. keeps the newest backup of each of the last **14 days** in `daily/` and of each of the last **8 ISO weeks** in `weekly/`, however many runs a day (manual runs, `--manual`, go to `manual/`, last 10 kept, and never push a night out);
5. runs `BACKUP_AFTER_HOOK` (copy off the server), and removes old backups **only after it succeeds**;
6. checks that every database login still takes its own role and no other ([Database roles](#database-roles)); if not, it fails here, with the backup kept (not with `--manual`);
7. pings `BACKUP_PING_URL` (a dead man's switch), and writes `last-success`.

Each backup is three files: `axyon-<UTC time>.dump.age`, `….manifest`, `….manifest.sig`. It stops with an error, keeping nothing half-written and removing nothing, if anything fails; systemd then runs `deploy/alert.sh`, which posts to `ALERT_WEBHOOK_URL` and/or runs `ALERT_COMMAND`, and the ping service raises its own alarm when the pings stop. The server can't read its own backups (only the offline private key can), and nobody who can only write to the backup folder or the off-site copy can make one that a restore accepts.

### Install it

```bash
sudo install -d -m 700 /var/backups/axyon
sudo deploy/backup.sh                                  # a first run by hand: it should say "Backup OK … signed"
sudo cp deploy/systemd/axyon-backup.service deploy/systemd/axyon-backup.timer deploy/systemd/axyon-alert@.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now axyon-backup.timer
systemctl list-timers axyon-backup.timer
journalctl -u axyon-backup.service --since yesterday   # each night's result
```

(The unit files assume `/opt/axyon`; change them if the code lives elsewhere.)

**Alerts.** Set `ALERT_WEBHOOK_URL` (a chat webhook that takes `{"text": "…"}`) and/or `ALERT_COMMAND` in `deploy/.env`, and `BACKUP_PING_URL` to a check at a dead man's switch service (healthchecks.io or similar: it alerts when the nightly ping doesn't arrive, which also covers the server being down). Test both by breaking a backup on purpose:

```bash
sudo systemctl set-environment BACKUP_DIR=relative-path
sudo systemctl start axyon-backup.service            # fails: "BACKUP_DIR must be an absolute path"
sudo systemctl unset-environment BACKUP_DIR
```

The alert must reach a person, and the ping service must show a failure.

### Off the server

A backup that lives only on the server dies with it. Copy each one somewhere else with `BACKUP_AFTER_HOOK`: a small script that is given the new file's path. For example, with an S3-compatible object store and `rclone` set up for root:

```bash
#!/bin/sh
# /usr/local/bin/axyon-offsite (chmod 700), named in BACKUP_AFTER_HOOK
set -eu
for f in "$1" "$1.manifest" "$1.manifest.sig"; do rclone copy "$f" offsite:axyon-backups/; done
```

Give the off-site store its own retention (for example 90 days, plus monthly copies for longer), and credentials that can add files but not delete or replace them (object lock, if the store has it).

### Where backups are kept

> **To confirm with RADD's tax adviser before go-live.** The VAT Act, section 43, requires records to be kept **in Kenya**. Backups contain those records. Until the adviser says otherwise, keep the server and every off-site copy with providers whose storage is in Kenya, and ask the adviser: (a) whether encrypted copies held outside Kenya are acceptable; (b) how long records must be kept (commonly five years for tax records). The live database keeps every posted entry for good (append-only); 14 daily and 8 weekly backups cover only about two months, so longer-term copies (for example one a month, kept for the full period) may be needed.

### The restore drill

A backup that has never been restored is a hope, not a backup. Do the drill **before go-live**, then **monthly**, and after any change to the database or the backup scripts. It takes about 20 minutes.

Do it on the **offline machine or another computer with Docker**, never on the production server (the private key must not go there):

```bash
# 1. A copy of the code, one backup with its manifest and signature, and the two offline keys.
git clone <repository address> axyon-drill && cd axyon-drill
scp you@server:'/var/backups/axyon/daily/axyon-<timestamp>.dump.age*' .     # three files

# 2. A throwaway Postgres from the same compose file (any passwords; nothing else starts). Compose
#    wants every setting it names, so the deployment's own three are here too, as on the server.
(umask 077; {
  # One made-up password for every empty password line in the example file.
  grep -oE '^[A-Z_]+_PASSWORD=$' deploy/.env.example | while read -r line; do echo "$line$(openssl rand -hex 32)"; done
  echo "AXYON_SECRET_KEY=$(openssl rand -base64 32)"
  echo AXYON_DEPLOYMENT=private
  echo AXYON_OWNER_EMAIL=ian@radd.co.ke
  echo AXYON_ALLOWED_EMAIL_DOMAINS=radd.co.ke
} > deploy/.env)
docker compose -f deploy/docker-compose.yml up -d postgres

# 3. Verify, restore and check.
deploy/restore.sh --signer /path/to/axyon-backup-signing.pub --identity /path/to/axyon-backup.key axyon-<timestamp>.dump.age
```

`restore.sh` first checks the manifest's **signature** against the offline public key and the file's size and **SHA-256** against the manifest, and refuses before decrypting anything if either fails. Then it decrypts and restores into a new database `axyon_restore_check` in one transaction, **as `axyon_restore`, not as a superuser**, and checks the copy as that role: the migrations and the tables with forced row-level security match the manifest, everything belongs to `axyon_owner`, and **every journal entry balances**. It never writes over a database that has tables in it.

Write the result in the drill log (date, backup file, how long the restore took, the counts, who did it, pass or fail). Then remove everything:

```bash
docker compose -f deploy/docker-compose.yml down -v && cd .. && rm -rf axyon-drill
```

A deeper drill, once a quarter: put the real `AXYON_SECRET_KEY` from the vault into the drill's `deploy/.env`, **set `AXYON_WORKER=off` there** (with the real key, the drill's copy could otherwise send the email that was waiting when the backup was taken), give the logins their passwords (`sudo deploy/db-logins.sh --make`), restore with `--into axyon`, start the whole stack locally, and sign in as a test person, to prove the key and the data belong together. The owner's address must be the server's: the API checks it against the restored database and refuses to start if it differs. Copy the domains from the server too: **nothing checks those**, and a wider list lets more addresses in.

### Disaster recovery (a new server)

1. Steps 1 to 8 of [First deployment](#first-deployment) on the new server, but in step 5 first put the **original `AXYON_SECRET_KEY`** from the vault into `deploy/.env`, then run `gen-secrets.sh` (it keeps a value that is already there):
   ```bash
   sudo install -m 600 deploy/.env.example deploy/.env
   sudoedit deploy/.env                 # paste the original value after AXYON_SECRET_KEY=, and fill in
                                        # AXYON_OWNER_EMAIL and AXYON_ALLOWED_EMAIL_DOMAINS as before
   sudo deploy/gen-secrets.sh
   ```
   The database passwords are new ones: a backup holds no logins, and step 8 makes them on this server.
   The owner's address must be the one the company was set up for: the API checks it against the restored database and refuses to start if it differs.
2. Copy the backup's `.manifest` and `.manifest.sig` to the new server (they hold nothing secret), for example into `/root/`. On your offline machine, decrypt and stream the backup itself; the key stays with you, and the server holds what arrives encrypted to a one-off key in memory until it matches the signed manifest:
   ```bash
   age -d -i axyon-backup.key axyon-<timestamp>.dump.age | ssh you@new-server \
     'cd /opt/axyon && sudo deploy/restore.sh --signer /root/axyon-backup-signing.pub --manifest /root/axyon-<timestamp>.dump.age.manifest --into axyon -'
   ```
   (Copy `axyon-backup-signing.pub` from the vault too. `sudo` can't ask for a password here, since the data is using the connection, so give your user a temporary `NOPASSWD` rule for `/opt/axyon/deploy/restore.sh` and remove it afterwards.)
3. Email that was waiting when the backup was taken may have gone out since. Axyon never sends a message past its life (15 minutes to 48 hours, by kind), so this matters for a backup less than two days old. If a company has email on, start with `AXYON_WORKER=off` in `deploy/.env`, have its owner look at Settings › Email and cancel what already went, then remove the setting and run `dc up -d` again.
   `dc up -d`: the migrate job finds everything already applied, and the API starts. Don't run the set-up command (step 12): the restored database already has its company and its record of the deployment, and the command would refuse anyway.
4. **Take out again the files taken out since the backup.** A restore brings back each of them, with its name. If the old database can still be read, its record says which they were: on it, as the database administrator, `select company_id, name, how, removed_at from file_erasures where removed_at > '<time of the backup>' order by removed_at;`. Otherwise ask each company's owner. The people who took them out do it again, in the app.
5. Point DNS at the new server; check as in step 11; take a backup.

---

## Logs and monitoring

**Logs.** `dc logs -f api` (or `web`, `edge`, `postgres`, `migrate`). Each container keeps at most 5 files of 10 MB. The API writes one JSON line per request with the client's address; it never writes cookies, session tokens or `Authorization` headers, and hides the secret part of client links, invitations and M-Pesa callback addresses. The edge keeps **no access log**, because those addresses carry their secret in the URL; the API's own log covers every `/v1` request. Those 50 MB roll over after a few hundred thousand requests, and they live only on the server: before go-live, ship container logs off the server (a log service or a second machine) so that an incident can still be investigated if the server is lost or tampered with.

**What to watch** (an uptime service such as UptimeRobot or a self-hosted Uptime Kuma is enough to start):

| Check | How | Alert when |
| --- | --- | --- |
| The site answers | `https://axyon.radd.co.ke/sign-in` from outside, every minute | not 200 for 3 minutes |
| Certificate | the same check's certificate expiry | under 14 days (Caddy renews at 30) |
| Containers healthy | `docker compose ps` on the server, or `docker inspect --format '{{.State.Health.Status}}' axyon-api-1` | anything not healthy |
| Backups ran | `BACKUP_PING_URL` (dead man's switch) and `OnFailure` alerts | no ping for 26 hours, or any failure |
| Restarts | `docker inspect -f '{{.RestartCount}} {{.State.OOMKilled}}'` for each container, every few minutes | the count goes up. A container that reached its memory ceiling is started again by itself, and the API then forgets its sign-in and request limits |
| Sign-in flood | `dc logs --since 10m api \| grep -c '"url":"/v1/auth/login"'`, every few minutes | far above an ordinary morning (start at 100). See [Sign-in is being flooded](#sign-in-is-being-flooded) |
| Swap encrypted | `swapon --show=NAME --noheadings` on the server, daily | anything but one `/dev/dm-…` line |
| Disk | `df -h /var/lib/docker /var/backups` | above 80% |
| Refused start-ups and warnings | `dc logs api \| grep -E "will not start\|SECURITY WARNING\|MEMORY WARNING\|private or missing client address"` | any |

Decide **who is called** when an alert fires, and write the name and number in the go-live checklist.

Sign-in pauses and recovery-code use are in the per-person audit log (`user_audit_log`); company changes in `audit_log`.

---

## In an incident

**End every session** (everyone must sign in again, with their second step):

```bash
dc exec postgres psql -U postgres -d axyon -c "update sessions set revoked_at = now() where revoked_at is null"
```

**Give a database login a new password** (Postgres and `deploy/.env` together, nothing on a command line):

```bash
sudo deploy/rotate-db-password.sh axyon_api && dc up -d --no-deps api      # and so for axyon_system_api, axyon_auth_api,
                                                                          # axyon_public_api, axyon_worker_api, axyon_joining_api
sudo deploy/rotate-db-password.sh axyon_owner         # used by the next migrate run
```

If `deploy/.env` or the API's container may have been read, change all seven, `axyon_auth_api` first, then end every session.

**Shut one kind of work while the rest goes on**, for example client links while they are being abused:

```bash
dc exec postgres psql -U postgres -d axyon -c "alter role axyon_public_api nologin" \
  -c "select pg_terminate_backend(pid) from pg_stat_activity where usename = 'axyon_public_api'"
dc exec postgres psql -U postgres -d axyon -c "alter role axyon_public_api login"      # open it again
```

People signed in carry on. The API's `/ready` answers 503 and its container shows as unhealthy meanwhile, which stops nothing by itself. **Don't restart the API while a login is shut**: it refuses to start without all six. `axyon_system_api` stops background jobs and payment providers' messages, `axyon_joining_api` stops people joining. Shutting `axyon_auth_api` stops everyone.

**If `AXYON_SECRET_KEY` may have leaked**, every sealed value (authenticator keys, payment provider keys) must be treated as exposed: there is no re-sealing tool yet. Rotate the payment providers' keys at Paystack and Safaricom, and ask everyone to move two-step sign-in to a new authenticator (Settings › Sign-in and security).

**If the backup signing key may have leaked**, make a new one (`sudo mv /etc/axyon/backup-signing.key /etc/axyon/backup-signing.key.old && sudo deploy/gen-secrets.sh`), keep its new public half offline, and treat backups made after the suspected leak as unverified.

**If someone may have had the disk, or a snapshot of it**: first check that swap was encrypted (`swapon --show`, and `sudo journalctl -u axyon-swap` for every start since). If it was, `/swapfile` tells them nothing once the server has restarted; while it is still running, whoever is root on it can read everything anyway. If it ever wasn't, treat every secret in `deploy/.env` as exposed, and follow the three parts above.

**When the server is given up**: stop the stack, `sudo systemctl disable --now axyon-swap && sudo shred -u /swapfile`, then remove the server's data and its snapshots with the provider's own tools. `deploy/.env`, the signing key and the database are on that disk too, so ask the provider how the disk is wiped, and note the answer.

### Sign-in is being flooded

Someone sends so many wrong sign-ins that every password-check place is taken, and people who sign in from a network Axyon hasn't seen lately are told "Axyon is busy checking other sign-ins. Wait a few seconds and try again." It gives nobody access and shows no data, and people already signed in carry on. **Don't restart the API to clear it**: a restart forgets which networks are familiar (and the sign-in counts), so the office loses the places kept for it until someone still signed in there opens a page.

**1. See it.** On the server:

```bash
dc logs --no-log-prefix --since 10m api > /tmp/flood.log; chmod 600 /tmp/flood.log     # a copy: a flood soon rolls the log over
grep -c '"url":"/v1/auth/login"' /tmp/flood.log          # sign-ins tried in ten minutes
grep -o '"statusCode":[0-9]*' /tmp/flood.log | sort | uniq -c      # 503: told "busy". 401: wrong password. 429: over a limit
grep -c 'A password check had no answer' /tmp/flood.log  # above 0: the server itself is struggling (free -m, docker stats)
# Who sends them: IPv4 addresses, then IPv6 networks (/48), the busiest first
grep '"url":"/v1/auth/login"' /tmp/flood.log | grep -oE '"ip":"[0-9.]+"' | sort | uniq -c | sort -rn | head -30
grep '"url":"/v1/auth/login"' /tmp/flood.log | grep -oE '"ip":"[0-9a-f]+:[0-9a-f]+:[0-9a-f]+:' | sort | uniq -c | sort -rn | head -30
```

A flood is hundreds of tries from networks nobody here uses. A few 503s with few sign-ins are only a busy moment.

**2. Block the networks.** First make sure that your own address, the office's and the phone company's your people use are not in what you are about to block. A phone company puts many customers behind one address, so block the smallest range that does it, and prefer the edge (a) for such a range.

(a) At the edge, sign-in only: people on that network can still open an invoice they were sent. In `deploy/caddy/Caddyfile`, just above `@signup`, with your ranges in place of these examples:

```
	@flood {
		path /v1/auth/login*
		remote_ip 203.0.113.0/24 2001:db8:12::/48
	}
	respond @flood "Not now" 429
```

```bash
dc exec edge caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile     # "Valid configuration"
dc restart edge                                       # a few seconds' pause. Only the edge: not the API
```

(b) At the firewall, everything from that network, SSH too. For a network that nobody here needs, or when the edge itself is overloaded:

```bash
sudo ufw prepend deny from 203.0.113.0/24
sudo ufw prepend deny from 2001:db8:12::/48
sudo ufw status numbered                              # they stand above the "allow" lines
dc restart edge                                       # ends the connections they already have
```

The provider's own firewall, if it has one that can refuse a range, does the same before the traffic reaches the server.

**3. Check, and undo it later.** Run step 1 again after five minutes, and sign in from a phone that isn't on the office network. New networks may take over: block those too. When it has been quiet for a day, take the block out (`sudo ufw delete deny from 203.0.113.0/24`, or the lines in the Caddyfile and `dc restart edge`), because addresses change hands. Then delete `/tmp/flood.log`: it holds people's addresses.

**If blocking can't keep up** (hundreds of networks, or more traffic than the line carries), the next step is a protection service in front, such as a CDN with a firewall. It would add room to absorb a large flood, a check that a visitor is a person before the sign-in page, and limits for each network, kept somewhere a restart here doesn't touch. It isn't a switch to throw in the middle of an incident:

- It reads everything that passes, passwords and accounts included, in the clear, and perhaps outside Kenya. That is **Ian's decision**, with the adviser's word on data protection.
- Its addresses replace the visitors'. Caddy needs `trusted_proxies` and `{client_ip}` first ([Client addresses](#client-addresses)), or every visitor counts as one and sign-in shuts for all.
- Ports 80 and 443 must then be open to its addresses only, or the flood goes round it. The `CAA` record must allow its certificates.

Keep a record: what happened, when, what was done, by whom.

---

## Payments go-live

Online payments (Paystack, M-Pesa) need, before real money goes through:

- [ ] **A public https address.** Paystack's webhooks and Safaricom's M-Pesa callbacks must reach `https://axyon.radd.co.ke`. `AXYON_PUBLIC_URL` is set from `AXYON_DOMAIN` in the compose file; the API refuses anything but a bare `https://` address.
- [ ] **`AXYON_ONLINE_PAYMENTS=on` in `deploy/.env`**, and the API restarted. Until then (and at Gate 1) it is `off`: the start-up log reads "Online payments: off", and `curl -s -o /dev/null -w '%{http_code}' -X POST https://axyon.radd.co.ke/v1/webhooks/paystack/x` answers 404.
- [ ] **`AXYON_PAYMENTS_DEMO` unset.** It isn't in the compose file, and the API refuses to start if it is set.
- [ ] **The edge overwrites `X-Forwarded-For` with the real address**, over IPv4 and IPv6 (step 11), and `AXYON_TRUST_PROXY` is the web server's address (it is, in the compose file).
- [ ] **The API can reach out** to `api.paystack.co` and `api.safaricom.co.ke` over https (the `outbound` network). Check: `dc exec api node -e "fetch('https://api.paystack.co').then(r=>console.log(r.status))"`.
- [ ] **Keys entered by the owner only**, in Settings › Online payments: Paystack secret key and webhook signing secret; Daraja consumer key and secret, shortcode and passkey. Keys are sealed with `AXYON_SECRET_KEY` and never shown again.
- [ ] **Paystack webhook** set to the address shown on that page (`https://axyon.radd.co.ke/v1/webhooks/paystack/…`).
- [ ] **Sandbox first**, then one small live payment of each kind (card and M-Pesa) end to end: paid, posted to the ledger, receipt shown, and nothing posted twice when the provider retries.
- [ ] **Both parts of the payments inbox are in: migrations 0053 (G2-05) and 0060 (G2-06).** With the first alone, some things a person decides can't be undone: a typed overpayment kept as credit; a payment M-Pesa never confirmed, once a person confirms it; and something set aside by mistake, or confirmed by its provider afterwards. A payment whose code is on another provider payment of another amount also has no way out until G2-06.
- [ ] **Decide about payments still open after an hour.** There is no scheduled sweep yet: today they are re-checked when the client returns or the provider retries (`docs/DECISIONS.md`).

---

## Go-live checklist (Gate 1, A8 cutover)

Tick each item, with the date and who checked it.

**Server and network**
- [ ] Server in Kenya (or the adviser has confirmed otherwise); disk encryption at rest confirmed with the provider.
- [ ] SSH by key only; root login off; password login off; unattended security updates on; clock synchronised.
- [ ] **Swap encrypted**: after a restart of the server, the four checks in step 2 pass. The containers are kept out of it (step 10).
- [ ] Firewall: only 22, 80 and 443 open, at the server and at the provider, for IPv4 and IPv6; ports 3000, 8080 and 5432 not reachable from outside (step 11).
- [ ] Docker Engine 28.0 or later, no `firewall-backend` set; the `DOCKER-USER` rule for `axyon-edge` listed once and `FORWARD` jumping to it, after two `ufw reload`s (step 10). From another machine with a route to `172.30.20.0/24`, neither `.10` nor `.99` answers, and Docker's raw-table counter and the Axyon rule's counter each show a drop, or "not carried by the provider's network" is written here (step 11). Nothing else runs on the server.
- [ ] DNS `A` (and `AAAA`) for `axyon.radd.co.ke` points at the server; `CAA` allows only Let's Encrypt; certificate issued; http redirects to https; HSTS header present.
- [ ] **Client addresses**: over IPv4 and over IPv6, the API log shows the tester's own address, never a forged or private one; no "private or missing client address" warning (step 11).

**Application**
- [ ] Images built from the release commit; `AXYON_VERSION` set to it. CI's `images` job (digest-pinned bases, image scan, no secrets in images) passed for that commit.
- [ ] `deploy/.env` made by `gen-secrets.sh`: `chmod 600`, root-owned, not in git. **No secret in sudo's log** (`journalctl _COMM=sudo` check, step 5).
- [ ] `AXYON_SECRET_KEY`, the age private key and the signing key's public half in the offline vault, in two places, and Ian knows where.
- [ ] Migrations applied; `migrate --check` says up to date.
- [ ] API log shows "Start-up checks passed" and no "SECURITY WARNING"; all containers healthy; `/ready` answers `{"ok":true}`.
- [ ] **Private deployment**: the API's start-up log reads `Private deployment for ian@radd.co.ke: public sign-up closed, accounts limited to radd.co.ke.` (`dc logs api | grep "Private deployment for"`), and nothing says "no company yet" since the restart in step 12.
- [ ] Sign-up is closed: `https://axyon.radd.co.ke/v1/auth/options` answers `{"signUp":"closed"}`, and `POST /v1/signup` answers 404 from the edge (step 11).
- [ ] **Online payments off** (Gate 1): `deploy/.env` has `AXYON_ONLINE_PAYMENTS=off`; the API log reads "Online payments: off"; `POST https://axyon.radd.co.ke/v1/webhooks/paystack/x` and `GET …/v1/public/documents/x/pay` answer 404; Settings › Online payments says they are switched off.
- [ ] Ian ran the set-up command himself, at a terminal on the server, and created RADD's company (step 12); he signed in, set up two-step sign-in and stored his recovery codes offline. No agent or other person ran the command or has his credentials.

**The database** (`docs/DECISIONS.md` says why each is here)
- [ ] **Separate database logins (L9, DL-1)**: `sudo deploy/db-logins.sh --check` prints the six lines of step 8 and no fault, and the API log's "Start-up checks passed" line says "and 5 more logins".
- [ ] **The rehearsal of that update and of going back** ("Updating" and "Rolling back") done once on a copy with Docker, on PostgreSQL 17: date ____________________. The tests ran both on a real PostgreSQL, but without Docker.
- [ ] **DL-2: the person and the company can still be chosen by SQL on `axyon_api`.** Not built yet. It needs a fault nobody knows of, and one company loses nothing to another while there is only one. Either DL-2 is in, or Ian has accepted this in writing for RADD alone: ____________________. **It must be in before a second company, open sign-up, or any access for people outside RADD that uses `axyon_api`.**
- [ ] If this database was in use before migration `0058`: client links that last longer than 180 days, and accounts added or renamed, have been listed and read by Ian ("Table guards", L2). A new database has none.
- [ ] No money account posts to an account that doesn't hold money. As the administrator (`dc exec postgres psql -U postgres -d axyon`), this must list nothing; the migration `go_live_lows` warns with a count when there are any:
  ```sql
  select m.company_id, m.name, m.ledger_account, a.name as posts_to, a.type, a.statement_line from money_accounts m
    left join accounts a on a.company_id = m.company_id and a.code = m.ledger_account
   where a.code is null or a.type <> 'asset' or a.statement_line <> 'Cash and cash equivalents' or a.is_contra or not a.is_active;
  ```
  For each one: look at what was posted through it, correct it by journal with the accountant, then archive it.
- [ ] No invitation is waiting at an address with a plus sign (Settings › People says "This link doesn't work"). Withdraw it and invite the person at their own address.
- [ ] The list of Kenyan public holidays has been read by the accountant or a lawyer, and covers every year people may book leave in (`docs/DECISIONS.md`, "Go-live lows").

**Data safety**
- [ ] Nightly backup timer enabled; first backup taken and **signed**; `last-success` recent.
- [ ] Alerts tested by breaking a backup on purpose: the `OnFailure` alert reached a person, and the dead man's switch showed the failure.
- [ ] Off-site copy working (`BACKUP_AFTER_HOOK`, all three files), in Kenya unless the adviser has confirmed otherwise, with credentials that can't delete or replace.
- [ ] Restore drill done on a separate machine: signature verified, restored as `axyon_restore`, schema matched the manifest, ledger balanced; written in the drill log.
- [ ] Tax adviser asked about VAT Act s.43 (records in Kenya) and how long backups must be kept.

**Payments** (if going live with online payments)
- [ ] Every item in [Payments go-live](#payments-go-live).

**US dollars** (if the company's owner will switch them on, Settings › Currencies)
- [ ] No dollars are held in the books over a month's end that is reported on, until month-end restating (part FX-4) is in: until then a dollar account is shown at the shillings it was recorded at.
- [ ] The accountant has answered the eleven points in `docs/DECISIONS.md`, "FX-1 Currency foundation", before the first US dollar invoice (part FX-2).

**Monitoring and response**
- [ ] Uptime check, certificate expiry, backup ping, disk alerts set up.
- [ ] Container logs shipped off the server.
- [ ] Who is called when an alert fires, and their number: ____________________.
- [ ] The people on call know [In an incident](#in-an-incident): ending every session, rotating database passwords, a flood of sign-ins.

**Sign-off**
- [ ] Independent security review passed.
- [ ] Ian approves go-live.

---

## Reference

### Settings

| Setting | Where | Notes |
| --- | --- | --- |
| `AXYON_DOMAIN` | `.env` | `axyon.radd.co.ke`. Sets the certificate and `AXYON_PUBLIC_URL`. |
| `AXYON_VERSION` | `.env` | Image tag: the git commit deployed. |
| `POSTGRES_PASSWORD`, `AXYON_OWNER_DB_PASSWORD`, `AXYON_API_DB_PASSWORD`, `AXYON_SYSTEM_DB_PASSWORD`, `AXYON_AUTH_DB_PASSWORD`, `AXYON_PUBLIC_DB_PASSWORD`, `AXYON_WORKER_DB_PASSWORD`, `AXYON_JOINING_DB_PASSWORD` | `.env` | Made by `gen-secrets.sh`; given to the API's logins by `db-logins.sh --make`; changed by `rotate-db-password.sh` (`POSTGRES_PASSWORD` apart). Not needed in the vault: a lost one is made again. |
| `AXYON_SECRET_KEY` | `.env` | Made by `gen-secrets.sh`. Irreplaceable: keep offline too. |
| `AXYON_DEPLOYMENT` | `.env` | `private`: this stack is a private deployment. The API does not start without it. |
| `AXYON_ONLINE_PAYMENTS` | `.env` | `off` (the default, and Gate 1's setting): clients pay by the details on their invoice and payments are recorded in Money in; the public pay routes and both webhooks are not served, and no provider keys can be saved. `on` only for the online-payments phase. Anything else stops the API. |
| `AXYON_WORKER` | `.env` (optional) | Unset or `on`: this API process runs the background worker, which makes repeating invoice drafts on their dates, re-checks open online payments every 5 minutes (it asks no provider anything while `AXYON_ONLINE_PAYMENTS` is off), sends invoices and credit notes to eTIMS every minute for companies that have turned it on, watches the help desk's targets every 5 minutes, and notes when a month of depreciation is ready (it never posts one). `off`: it runs no background jobs, so run at least one API process with it on; while it is off everywhere, documents reach eTIMS only when someone presses Send now, and nobody is told that a help desk target is near or missed. With several API processes the database lets one run a job at a time, so leaving it on everywhere is safe. |
| `AXYON_DB_CONNECTIONS` | `.env` (optional) | Database connections the API opens at most, all six logins together, 13 to 50. Ten are the other logins'; people get the rest. Unset: 15. Anything else stops the API. See [Memory](#memory). |
| `AXYON_PASSWORD_THREADS` | `.env` (optional) | Password checks that run at once, 1 to 8, 140 MB each. Unset: 2. Anything else stops the API. See [Memory](#memory). |
| `AXYON_POSTGRES_MEMORY`, `AXYON_API_MEMORY`, `AXYON_WEB_MEMORY` | `.env` (optional) | Each container's ceiling. Unset: `1024m`, `896m`, `512m`. See [Memory](#memory). |
| `AXYON_API_HEAP_MB`, `AXYON_WEB_HEAP_MB` | `.env` (optional) | JavaScript's share of the ceiling, in MB. Unset: 384 and 256. |
| `AXYON_OWNER_EMAIL` | `.env` | The owner's address (`ian@radd.co.ke`). Filled in by you (step 5), never by `gen-secrets.sh`. The company is created for it in step 12, for good. |
| `AXYON_ALLOWED_EMAIL_DOMAINS` | `.env` | `radd.co.ke`: the only email domain whose people may hold an account. Filled in by you (step 5). |
| `BACKUP_AGE_RECIPIENT` | `.env` | The age **public** key. |
| `BACKUP_SIGNING_KEY` | `.env` | Default `/etc/axyon/backup-signing.key`. Never inside `BACKUP_DIR`. |
| `BACKUP_DIR`, `BACKUP_KEEP_DAILY`, `BACKUP_KEEP_WEEKLY`, `BACKUP_KEEP_MANUAL`, `BACKUP_AFTER_HOOK`, `BACKUP_PING_URL` | `.env` | See `deploy/backup.sh`. |
| `ALERT_WEBHOOK_URL`, `ALERT_COMMAND` | `.env` | See `deploy/alert.sh`. |
| `DATABASE_URL`, `AXYON_SYSTEM_DATABASE_URL`, `AXYON_AUTH_DATABASE_URL`, `AXYON_PUBLIC_DATABASE_URL`, `AXYON_WORKER_DATABASE_URL`, `AXYON_JOINING_DATABASE_URL`, `MIGRATION_DATABASE_URL`, `AXYON_PUBLIC_URL`, `AXYON_TRUST_PROXY`, `NODE_ENV` | compose file | Built from the values above. |
| `AXYON_TRUST_PROXY_ACKNOWLEDGED` | not set | Only `yes` accepts a trust setting that lets a client choose its address. Don't. |
| `AXYON_API_URL` | build argument | `http://api:8080`. Next.js fixes it into the web image when it is built. |
| `MIGRATION_LOCK_TIMEOUT_MS` | migrate job | Default 30000. |

### Useful commands

```bash
dc ps                                              # what is running, and its health
dc logs -f --since 10m api                         # follow the API's log
dc run --rm migrate node packages/api/dist/migrate.js --check
dc restart edge                                    # after changing the Caddyfile
dc exec postgres psql -U postgres -d axyon         # an administrator's SQL prompt: careful
dc restart api                                     # restart one service
dc down                                            # stop everything (data stays in the volumes)
```

Never run `dc down -v` on the server: `-v` deletes the database volume.
