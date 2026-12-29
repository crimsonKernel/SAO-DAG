FROM node:24-bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates bubblewrap git ripgrep \
    && rm -rf /var/lib/apt/lists/* \
    && npm install --global @openai/codex@0.141.0 \
    && test "$(codex --version)" = "codex-cli 0.141.0" \
    && install -d -o node -g node -m 0700 /data /data/codex

ENV NODE_ENV=production \
    SAO_HOST=0.0.0.0 \
    SAO_PORT=8787 \
    SAO_DATA_DIR=/data \
    SAO_CODEX_BIN=/usr/local/bin/codex \
    SAO_CODEX_HOME=/data/codex

WORKDIR /app
COPY --chown=node:node server.mjs index.html app.js styles.css ./
COPY --chown=node:node lib ./lib
USER node
EXPOSE 8787
VOLUME ["/data"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:8787/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "--env-file-if-exists=.env", "server.mjs"]
