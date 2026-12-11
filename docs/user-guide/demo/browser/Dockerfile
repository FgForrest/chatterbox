# Headless Chromium for retaking the user guide's screenshots where no local
# Chrome runs (for example inside a sandbox whose Docker daemon runs elsewhere).
#   docker build -t chatterbox-capture-browser docs/user-guide/demo/browser
# See docs/user-guide/demo/README.md.
FROM debian:trixie-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends chromium chromium-l10n \
    fonts-noto-core fonts-noto-color-emoji fonts-dejavu-core ca-certificates openssl socat \
 && rm -rf /var/lib/apt/lists/*
COPY start.sh /start.sh
ENTRYPOINT ["sh", "/start.sh"]
