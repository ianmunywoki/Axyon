# Axyon container images: one file, two images (see docs/DEPLOY.md).
#
#   docker build --target api -t axyon-api .    the API; also runs the migrate job (other command)
#   docker build --target web -t axyon-web .    the web app (Next.js standalone server)
#
# No secret is ever passed to a build or stored in a layer: every secret is given to the running
# container by deploy/.env. The one build argument, AXYON_API_URL, is an internal address.
#
# Base image: Node.js 26 (Active LTS to April 2029) on Debian 12 (bookworm), slim, pinned to an exact release AND its digest
# (the multi-platform index; tag and digest from Dependabot, pull request 13, moved to Node 26 on 17 Dec 2026). Both
# FROM lines name it; Dependabot (.github/dependabot.yml) proposes updates to tag and digest together.
# Rebuild with --pull after each bump to pick up Debian security fixes.

# ------------------------------------------------------------------ shared base
FROM node:26.15.1-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214 AS base
ENV NPM_CONFIG_UPDATE_NOTIFIER=false \
    NPM_CONFIG_FUND=false \
    NPM_CONFIG_AUDIT=false \
    NEXT_TELEMETRY_DISABLED=1
WORKDIR /app

# ------------------------------------------------------------------ every dependency, for building
# Manifests first, so this layer is reused until a dependency changes.
FROM base AS deps
COPY package.json package-lock.json ./
COPY packages/ledger/package.json packages/ledger/
COPY packages/db/package.json packages/db/
COPY packages/api/package.json packages/api/
COPY packages/web/package.json packages/web/
# --ignore-scripts: no dependency runs code while installing (the only one with an install
# script is fsevents, which is macOS-only and optional).
RUN --mount=type=cache,target=/root/.npm npm ci --ignore-scripts

# ------------------------------------------------------------------ API: compile
FROM deps AS build-api
COPY tsconfig.base.json ./
COPY packages/ledger packages/ledger
COPY packages/db packages/db
COPY packages/api packages/api
# Development entry points (embedded database, demo payments, sample data) stay out of the image.
RUN npx tsc -b packages/api \
 && rm -f packages/api/dist/dev.* packages/api/dist/dev-db.* packages/api/dist/seed.*

# ------------------------------------------------------------------ API: production dependencies only
# Just what the API needs at run time: no web app, no compiler, no test tools.
FROM base AS api-deps
COPY package.json package-lock.json ./
COPY packages/ledger/package.json packages/ledger/
COPY packages/db/package.json packages/db/
COPY packages/api/package.json packages/api/
COPY packages/web/package.json packages/web/
RUN --mount=type=cache,target=/root/.npm npm ci --omit=dev --ignore-scripts --workspace @axyon/api

# ------------------------------------------------------------------ web: build
FROM deps AS build-web
# Where the web server finds the API. Next.js fixes rewrites when it builds, so this is part of the
# image: changing it means building again. An internal address, not a secret.
ARG AXYON_API_URL=http://api:8080
COPY tsconfig.base.json ./
COPY packages/ledger packages/ledger
COPY packages/web packages/web
RUN npx tsc -b packages/ledger \
 && AXYON_WEB_STANDALONE=1 npm run build -w @axyon/web
# Stop here if the /v1 rewrite to the API didn't make it into the build.
RUN node -e "const m=require('./packages/web/.next/routes-manifest.json');const r=m.rewrites;const all=Array.isArray(r)?r:[...(r.beforeFiles||[]),...(r.afterFiles||[]),...(r.fallback||[])];if(!all.some(x=>String(x.destination).startsWith(process.env.AXYON_API_URL+'/v1/'))){console.error('The /v1 rewrite to '+process.env.AXYON_API_URL+' is missing from the build');process.exit(1)}"

# ------------------------------------------------------------------ shared run-time base
FROM node:26.15.1-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214 AS runtime
# Package managers aren't needed to run the apps: fewer tools for an intruder, fewer scanner findings.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
           /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
           /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-v*
ENV NODE_ENV=production
WORKDIR /app

# ------------------------------------------------------------------ image: api (and migrate)
# Files belong to root and are read-only to the app's user, so the container can run with a
# read-only root file system. Migrate job: same image, command node packages/api/dist/migrate.js
FROM runtime AS api
ENV PORT=8080
COPY --from=api-deps /app/node_modules node_modules
COPY package.json ./
COPY --from=build-api /app/packages/ledger/package.json packages/ledger/
COPY --from=build-api /app/packages/ledger/dist packages/ledger/dist
COPY --from=build-api /app/packages/db/package.json packages/db/
COPY --from=build-api /app/packages/db/dist packages/db/dist
COPY --from=build-api /app/packages/db/migrations packages/db/migrations
COPY --from=build-api /app/packages/api/package.json packages/api/
COPY --from=build-api /app/packages/api/dist packages/api/dist
# The fonts the PDF writer embeds (packages/api/assets/fonts).
COPY --from=build-api /app/packages/api/assets packages/api/assets
USER node
EXPOSE 8080
# Healthy = ready to serve: the database answers (GET /ready).
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/ready',{signal:AbortSignal.timeout(4000)}).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "packages/api/dist/server.js"]

# ------------------------------------------------------------------ image: web
FROM runtime AS web
ENV PORT=3000 \
    HOSTNAME=0.0.0.0
COPY --from=build-web /app/packages/web/.next/standalone ./
COPY --from=build-web /app/packages/web/.next/static packages/web/.next/static
COPY --from=build-web /app/packages/web/public packages/web/public
# The only place Next.js writes at run time (image and data cache). With a read-only root file
# system, mount a tmpfs here (deploy/docker-compose.yml does).
RUN mkdir -p packages/web/.next/cache && chown node:node packages/web/.next/cache
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/sign-in',{redirect:'manual',signal:AbortSignal.timeout(4000)}).then(r=>process.exit(r.status<500?0:1),()=>process.exit(1))"]
CMD ["node", "packages/web/server.js"]
