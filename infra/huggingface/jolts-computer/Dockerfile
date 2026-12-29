# Jolts Computer: per-bot browser + workspace service for a free Hugging Face
# Docker Space. Zero npm dependencies; Chromium is driven over CDP by server.mjs.
FROM node:22-bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    chromium \
    fonts-liberation \
    fonts-noto-color-emoji \
    ca-certificates \
    tar \
    bash \
    coreutils \
    git \
    curl \
    python3 \
  && rm -rf /var/lib/apt/lists/*

# Hugging Face Spaces run containers as uid 1000; match that so file permissions
# behave the same locally and on the Space.
RUN useradd --create-home --uid 1000 jolts \
  && mkdir -p /app/data \
  && chown -R jolts:jolts /app

WORKDIR /app
COPY --chown=jolts:jolts server.mjs ./server.mjs

ENV NODE_ENV=production \
    PORT=7860 \
    HOST=0.0.0.0 \
    COMPUTER_DATA_DIR=/app/data \
    CHROMIUM_BIN=chromium

USER jolts
EXPOSE 7860

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||7860)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.mjs"]
