# syntax=docker/dockerfile:1

# The proxy has no runtime dependencies and Bun runs the TypeScript directly, so
# there is no build stage and no node_modules layer: the image is just the base
# plus ~6 KB of source.
FROM oven/bun:1.4.5-alpine

ENV NODE_ENV=production \
    PORT=8787 \
    HOST=0.0.0.0

WORKDIR /app

# Keep this in the same order as the working tree so build cache stays warm.
COPY --chown=bun:bun package.json ./
COPY --chown=bun:bun src ./src

# The image ships a non-root `bun` user (uid 1000); nothing is written at
# runtime, so the container can also run with a read-only root filesystem.
USER bun

EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -q -O /dev/null "http://127.0.0.1:${PORT}/health" || exit 1

STOPSIGNAL SIGTERM

ENTRYPOINT ["bun", "src/server.ts"]
