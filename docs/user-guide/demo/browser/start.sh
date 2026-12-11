#!/bin/sh
# Chromium with DevTools on port 9223 for agent-browser's --cdp/connect.
# FORWARD="3312:app:3000 ..." serves those ports on this container's
# 127.0.0.1, so the app answers at the same address as APP_URL.
# BROWSER_LANG sets the UI and Accept-Language (default en-US).
for pair in $FORWARD; do
    socat TCP-LISTEN:"${pair%%:*}",fork,reuseaddr,bind=127.0.0.1 TCP:"${pair#*:}" &
done
socat TCP-LISTEN:9223,fork,reuseaddr TCP:127.0.0.1:9222 &
exec chromium --headless=new --no-sandbox --disable-gpu --disable-dev-shm-usage \
    --remote-debugging-port=9222 --user-data-dir=/tmp/profile --window-size=1440,900 \
    --lang="${BROWSER_LANG:-en-US}" --accept-lang="${BROWSER_LANG:-en-US}" \
    "$@" about:blank
