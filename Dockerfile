# Pin bun. `oven/bun:1` floated to 1.4.0, which migrates `pnpm-lock.yaml`
# and then fails `--frozen-lockfile` ("lockfile had changes").
FROM oven/bun:1.4.0 AS base
WORKDIR /app

# Install with pnpm, same pin as hosted CI (`.github/workflows/ci.yml`).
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

# The version shown in the footer and /api/health (`YYYY.N` for a release,
# `dev-<sha>` for a dev build) and the repository its release notes, update
# check and bug reports point at. Inlined by `next build`.
ARG APP_VERSION=dev
ENV NEXT_PUBLIC_APP_VERSION=$APP_VERSION
ENV NEXT_PUBLIC_APP_REPOSITORY=$DOCS_REPOSITORY

# `fumadocs-mdx`'s `lastModified` plugin shells out to `git log` for every
# MDX page (see source.config.ts). `curl` installs `posthog-cli` for the
# guarded source-map step below. The pinned `oven/bun:1.4.0` image is
# Debian slim and ships without either, so install them here.
# Builder-stage only -- the `runner` stage below does not inherit this layer.
RUN apt-get update \
    && apt-get install -y --no-install-recommends git curl \
    && rm -rf /var/lib/apt/lists/*

# Compile MDX docs into `src/.source/` before `next build` -- this is what
# the postinstall hook would have done on a non-Docker install.
RUN bunx fumadocs-mdx source.config.ts src/.source

ARG TARGETARCH
ARG POSTHOG_CLI_HOST=https://eu.posthog.com
# BuildKit omits secret values from cache keys, so source-map builds need a distinct cache key.
ARG POSTHOG_SOURCEMAPS=false
# Delete emitted source map files before BuildKit commits the layer.
RUN --mount=type=secret,id=POSTHOG_CLI_API_KEY \
    --mount=type=secret,id=POSTHOG_CLI_PROJECT_ID \
    set -e; \
    if [ "$POSTHOG_SOURCEMAPS" != true ] || \
       [ ! -s /run/secrets/POSTHOG_CLI_API_KEY ] || [ ! -s /run/secrets/POSTHOG_CLI_PROJECT_ID ]; then \
        exec bun run build; \
    fi; \
    POSTHOG_CLI_API_KEY=enabled bun run build; \
    upload_sourcemaps() ( \
        case "$TARGETARCH" in \
            amd64) arch=x86_64; checksum=29f2d4409f08205bab7d52f9cc919e964ea2c867ec568b3acdd9ee3eb4149c3d ;; \
            arm64) arch=aarch64; checksum=eb3d4135fdeac40d7fe8f5706830216d1220d3d20a600f0afa6a0621b6b437a8 ;; \
            *) echo "[docker-build] unsupported posthog-cli architecture: $TARGETARCH"; exit 1 ;; \
        esac; \
        dir="$(mktemp -d)" || exit 1; \
        trap 'rm -rf "$dir"' EXIT; \
        asset="posthog-cli-${arch}-unknown-linux-gnu"; \
        version=0.18.10; \
        curl --proto '=https' --tlsv1.2 -LsSf \
            "https://github.com/PostHog/posthog/releases/download/posthog-cli/v${version}/${asset}.tar.gz" \
            -o "$dir/$asset.tar.gz" || exit 1; \
        printf '%s  %s\n' "$checksum" "$dir/$asset.tar.gz" | sha256sum --check || exit 1; \
        tar -xzf "$dir/$asset.tar.gz" -C "$dir" "$asset/posthog-cli" || exit 1; \
        POSTHOG_CLI_API_KEY="$(cat /run/secrets/POSTHOG_CLI_API_KEY)" || exit 1; \
        POSTHOG_CLI_PROJECT_ID="$(cat /run/secrets/POSTHOG_CLI_PROJECT_ID)" || exit 1; \
        export POSTHOG_CLI_API_KEY POSTHOG_CLI_PROJECT_ID POSTHOG_CLI_HOST; \
        "$dir/$asset/posthog-cli" sourcemap inject --directory .next && \
        "$dir/$asset/posthog-cli" sourcemap upload --directory .next --release-name riffado --delete-after \
    ); \
    upload_sourcemaps || echo "[docker-build] posthog-cli source-map step failed; continuing without it"; \
    find .next -name '*.js.map' -delete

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

# Copy migrations folder
COPY --from=builder /app/src/db/migrations ./src/db/migrations

# Copy entrypoint
COPY docker-entrypoint.sh ./docker-entrypoint.sh
RUN chmod +x docker-entrypoint.sh

EXPOSE 3000
ENTRYPOINT ["./docker-entrypoint.sh"]
CMD ["bun", "server.js"]
