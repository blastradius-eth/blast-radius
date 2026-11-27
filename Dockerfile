# syntax=docker/dockerfile:1
# Blast Radius in one container: the API, the web app and the background jobs (one Node process).
#
#   docker build -t blast-radius .
#   docker run --init -p 127.0.0.1:8787:8787 -v blast-data:/data --env-file .env blast-radius
#   (or: docker compose up -d --build)
#
# HOST is 0.0.0.0 inside the container so a published port can reach the server, and the server refuses to listen
# on a non-loopback address unless BLAST_API_TOKEN is set (use 32+ random characters; add BLAST_ADMIN_TOKEN for write
# access). Use the token. BLAST_ALLOW_PUBLIC=1 (no token) is only for a port nothing but you can reach: the server
# then answers only to IP-address and localhost Host names (plus BLAST_ALLOWED_HOSTS), so a DNS-rebinding page in
# your browser cannot read it, but anything that reaches the port gets everything, writes included. Keys and tokens
# go in at run time (--env-file, compose env_file), never into the image: .env is not part of the build context.
# For byte-for-byte reproducible builds, pin the base image by digest:
#   FROM node:24-slim@sha256:<digest from `docker buildx imagetools inspect node:24-slim`>
FROM node:24-slim

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8787 \
    BLAST_DATA_DIR=/data \
    BLAST_DB=/data/blast.sqlite

WORKDIR /app

# Dependencies first (this layer is cached until package*.json change): runtime only (viem's tree), no install scripts.
# --omit=optional too: the lockfile marks TypeScript devOptional (viem, abitype and ox name it as an optional peer) and
# its native @typescript/* binary optional, so --omit=dev alone would ship the compiler (about 30 MB nothing runs).
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --omit=optional --ignore-scripts && npm cache clean --force

# The app itself. Node runs the TypeScript directly (type stripping), so there is no build step. Files stay owned by
# root: the server can read them but not change them.
COPY src ./src
COPY web ./web
COPY bin ./bin
COPY docs ./docs

# The index (SQLite) and dataset exports live in a volume owned by the unprivileged node user (uid 1000).
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME ["/data"]

EXPOSE 8787

# GET /api/health never needs a token. Node's own fetch: the slim image has no curl.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 8787) + '/api/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]

# Exec form: node gets SIGTERM directly and `serve` marks its running jobs interrupted before it exits.
CMD ["node", "--disable-warning=ExperimentalWarning", "src/cli.ts", "serve"]
