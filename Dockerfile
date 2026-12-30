# Pin bun. `oven/bun:1` floated to 1.4.0, which migrates `pnpm-lock.yaml`
# and then fails `--frozen-lockfile` ("lockfile had changes").
FROM oven/bun:1.4.0 AS base
WORKDIR /app

# Install with pnpm, same pin as CI (`.github/workflows/ci.yml`).
# bun 1.4.0 cannot consume this repo's pnpm lock under `--frozen-lockfile`.
# `--ignore-scripts` skips the `fumadocs-mdx` postinstall (declared in
# package.json by PR #131). That hook needs `source.config.ts` and
# `content/docs/`, which aren't present in this hermetic deps stage --
# only `package.json` + the lockfile + workspace file are. We regenerate
# fumadocs sources explicitly in the builder stage below, where the full
# tree is available.
FROM node:22.20.0-bookworm-slim AS deps
WORKDIR /app
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable && corepack prepare pnpm@11.7.0 --activate
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile --ignore-scripts

# Build Next.js
FROM base AS builder
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .

ENV NEXT_TELEMETRY_DISABLED=1
ENV NODE_ENV=production

# The GitHub repository the docs' "Edit on GitHub" links point at, read
# when the docs are prerendered. The image workflow passes its own
# repository; a plain `docker build .` keeps the upstream one.
ARG DOCS_REPOSITORY=riffado/riffado
ENV DOCS_REPOSITORY=$DOCS_REPOSITORY

# The version shown in the footer (`YYYY.N` for a release, `dev-<sha>` for a
# dev build) and the repository its release notes, update check and bug
# reports point at. Inlined by `next build`.
ARG APP_VERSION=dev
ENV NEXT_PUBLIC_APP_VERSION=$APP_VERSION
ENV NEXT_PUBLIC_APP_REPOSITORY=$DOCS_REPOSITORY

# `fumadocs-mdx`'s `lastModified` plugin shells out to `git log` for every
# MDX page (see source.config.ts). The pinned `oven/bun:1.4.0` image is
# Debian slim and ships without git, so install it here.
# Builder-stage only -- the `runner` stage below does not inherit this layer.
RUN apt-get update \
    && apt-get install -y --no-install-recommends git \
    && rm -rf /var/lib/apt/lists/*

# Compile MDX docs into `src/.source/` before `next build` -- this is what
# the postinstall hook would have done on a non-Docker install.
RUN bunx fumadocs-mdx source.config.ts src/.source

RUN bun run build

# Bundle idempotent migration script with all dependencies
RUN bun build src/db/migrate-idempotent.ts --target=bun --outfile=migrate-idempotent.js

# Bundle one-shot encryption backfill script. Self-host operators run it once
# after upgrading to v0.4.x via:
#   docker compose exec app bun encrypt-backfill.js [--dry-run]
RUN bun build scripts/encrypt-backfill.ts --target=bun --outfile=encrypt-backfill.js

# Bundle the mail maintenance scripts, run by an operator via:
#   docker compose exec app bun backfill-mail-language.js [--dry-run] [--user <id>]
#   docker compose exec app bun unlink-internal-addresses.js [--apply] [--user <id>]
#   docker compose exec app bun mail-segmentation-diff.js [--user <id>] [--samples N]
RUN bun build scripts/backfill-mail-language.ts --target=bun --outfile=backfill-mail-language.js \
    && bun build scripts/unlink-internal-addresses.ts --target=bun --outfile=unlink-internal-addresses.js \
    && bun build scripts/mail-segmentation-diff.ts --target=bun --outfile=mail-segmentation-diff.js

# Bundle the audio encryption tools. The second needs only ENCRYPTION_KEY, no database:
#   docker compose exec app bun audio-encryption.js status|encrypt|decrypt [--user <id>]
#   bun decrypt-audio-file.js <input> <output>
RUN bun build scripts/audio-encryption.ts --target=bun --outfile=audio-encryption.js \
    && bun build scripts/decrypt-audio-file.ts --target=bun --outfile=decrypt-audio-file.js

# Final runtime image
FROM base AS runner
WORKDIR /app

ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
# The standalone server listens on HOSTNAME, which Docker sets to the
# container id: the server would then answer on the container address only,
# and the compose healthcheck (localhost:3000) would never pass.
ENV HOSTNAME=0.0.0.0

# The same repository at run time, for any docs view rendered on request.
ARG DOCS_REPOSITORY=riffado/riffado
ENV DOCS_REPOSITORY=$DOCS_REPOSITORY

# ffmpeg extracts audio from uploaded videos. It is also required by the
# transcription path: OpenAI Whisper rejects any request body above 25 MiB,
# so long meeting recordings are re-encoded to mono Opus before being sent.
# Pure-JS audio encoders cannot match Opus on speech bitrate, so we keep the
# system binary here even though issue #58 removed the duration-parser shell-out.
RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg \
    && rm -rf /var/lib/apt/lists/*

# Copy Next.js standalone output + public files
COPY --from=builder /app/public ./public
COPY --from=builder /app/.next/standalone ./
COPY --from=builder /app/.next/static ./.next/static

# Copy bundled idempotent migration script (no node_modules needed!)
COPY --from=builder /app/migrate-idempotent.js ./migrate-idempotent.js

# Copy bundled encryption backfill script
COPY --from=builder /app/encrypt-backfill.js ./encrypt-backfill.js

# Copy bundled mail maintenance scripts
COPY --from=builder /app/backfill-mail-language.js ./backfill-mail-language.js
COPY --from=builder /app/unlink-internal-addresses.js ./unlink-internal-addresses.js
COPY --from=builder /app/mail-segmentation-diff.js ./mail-segmentation-diff.js

# Copy bundled audio encryption tools
COPY --from=builder /app/audio-encryption.js ./audio-encryption.js
COPY --from=builder /app/decrypt-audio-file.js ./decrypt-audio-file.js

# Copy migrations folder
COPY --from=builder /app/src/db/migrations ./src/db/migrations

# Copy entrypoint
COPY docker-entrypoint.sh ./docker-entrypoint.sh
RUN chmod +x docker-entrypoint.sh

EXPOSE 3000
ENTRYPOINT ["./docker-entrypoint.sh"]
CMD ["bun", "server.js"]
