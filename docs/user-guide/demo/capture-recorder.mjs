#!/usr/bin/env node
// From the repository root, after starting and seeding the dedicated recorder demo stack:
//   DOCKER_HOST=tcp://docker:2375 node docs/user-guide/demo/capture-recorder.mjs en
//   DOCKER_HOST=tcp://docker:2375 node docs/user-guide/demo/capture-recorder.mjs cs-CZ
// Seed with USER_GUIDE_LOCALE matching the argument before each locale. This creates a real
// recording in the demo account. Needs Node 22, installed repo dependencies, Docker,
// OpenSSL, and the chatterbox-capture-browser image built from docs/user-guide/demo/browser.
// Defaults to the riffado-user-guide-rec network and http://localhost:3314 inside Chromium.
// USER_GUIDE_PROJECT and USER_GUIDE_APP_PORT override those defaults; the app must use that APP_URL.

import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("../../..", import.meta.url));
const [locale] = process.argv.slice(2);
if (!["en", "cs-CZ"].includes(locale) || process.argv.length !== 3) {
    throw new Error("Usage: node docs/user-guide/demo/capture-recorder.mjs en|cs-CZ");
}
const cs = locale === "cs-CZ";
const project = process.env.USER_GUIDE_PROJECT || "riffado-user-guide-rec";
const appPort = process.env.USER_GUIDE_APP_PORT || "3314";
const app = `http://localhost:${appPort}`;
const browserLanguage = cs ? "cs-CZ" : "en-US";
const room = "https://meet.google.com/dem-owek-lyv";
const agendaTitle = cs ? "Týdenní porada" : "Weekly sync";
const folder = cs ? "Týmové porady" : "Team syncs";
const output = join(repo, "content/docs/guides/images", cs ? "cs-CZ" : "");
const source = join(repo, "extensions/recorder");
const manifest = JSON.parse(await readFile(join(source, "manifest.json"), "utf8"));
const digest = createHash("sha256").update(Buffer.from(manifest.key, "base64")).digest("hex");
const id = [...digest.slice(0, 32)].map(digit => "abcdefghijklmnop"[parseInt(digit, 16)]).join("");
const extension = `chrome-extension://${id}`;
const docker = (...args) => execFileSync("docker", args, { encoding: "utf8", timeout: 60_000 }).trim();

async function waitFor(label, check, timeout = 15_000) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
        const result = await check();
        if (result) return result;
        await delay(100);
    }
    throw new Error(`Timed out waiting for ${label}`);
}

class CDP {
    constructor(url) {
        this.socket = new WebSocket(url);
        this.next = 0;
        this.open = new Promise((resolve, reject) => {
            this.socket.addEventListener("open", resolve, { once: true });
            this.socket.addEventListener("error", reject, { once: true });
        });
    }

    async send(method, params = {}) {
        await this.open;
        const id = ++this.next;
        return new Promise((resolve, reject) => {
            const listen = ({ data }) => {
                const reply = JSON.parse(data);
                if (reply.id !== id) return;
                clearTimeout(timer);
                this.socket.removeEventListener("message", listen);
                if (reply.error) reject(new Error(`${method}: ${reply.error.message}`));
                else resolve(reply.result);
            };
            const timer = setTimeout(() => {
                this.socket.removeEventListener("message", listen);
                reject(new Error(`No response to ${method}`));
            }, 15_000);
            this.socket.addEventListener("message", listen);
            this.socket.send(JSON.stringify({ id, method, params }));
        });
    }

    async evaluate(expression) {
        const reply = await this.send("Runtime.evaluate", {
            expression,
            awaitPromise: true,
            returnByValue: true,
        });
        if (reply.exceptionDetails) {
            throw new Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text);
        }
        return reply.result.value;
    }

    visible(selector) {
        return this.evaluate(`[...document.querySelectorAll(${JSON.stringify(selector)})]
            .some(node => node.getClientRects().length > 0)`);
    }

    async click(selector) {
        await waitFor(selector, () => this.visible(selector));
        const { x, y } = await this.evaluate(`(() => {
            const node = document.querySelector(${JSON.stringify(selector)});
            node.scrollIntoView({ block: "nearest" });
            const box = node.getBoundingClientRect();
            return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
        })()`);
        for (const type of ["mousePressed", "mouseReleased"]) {
            await this.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
        }
    }

    async fill(selector, text) {
        await this.click(selector);
        await this.send("Input.insertText", { text });
    }

    viewport(width, height) {
        return this.send("Emulation.setDeviceMetricsOverride", {
            width, height, deviceScaleFactor: 2, mobile: false,
        });
    }

    async shot(name, clip) {
        const { data } = await this.send("Page.captureScreenshot", {
            format: "png", fromSurface: true, captureBeyondViewport: true,
            clip: { ...clip, scale: 1 },
        });
        await writeFile(join(work, `recorder-${name}.png`), Buffer.from(data, "base64"));
        console.log(`Captured recorder-${name}.png`);
    }

    async bodyShot(name) {
        const clip = await this.evaluate(`(() => {
            const body = document.body.getBoundingClientRect();
            return { x: 0, y: 0, width: Math.ceil(body.right), height: Math.ceil(body.bottom) };
        })()`);
        await this.shot(name, clip);
    }
}

const work = await mkdtemp(join(tmpdir(), "recorder-capture-"));
const browser = `recorder-capture-${locale.toLowerCase()}-${randomUUID().slice(0, 8)}`;
const connections = [];
let created = false;
let devtools;
const connect = url => {
    const client = new CDP(url);
    connections.push(client);
    return client;
};

async function targetList() {
    return (await fetch(`${devtools}/json/list`)).json();
}

async function newPage(url, width, height) {
    const response = await fetch(`${devtools}/json/new?${url}`, { method: "PUT" });
    if (!response.ok) throw new Error(`Chromium could not open ${url}`);
    const page = connect((await response.json()).webSocketDebuggerUrl);
    await page.viewport(width, height);
    await waitFor(url, () => page.evaluate(`location.href === ${JSON.stringify(url)} && document.readyState === "complete"`));
    return page;
}

async function showBanner(page, className) {
    return waitFor(className, async () => {
        const { root } = await page.send("DOM.getDocument", { depth: -1, pierce: true });
        const findHost = node => {
            if (node.attributes?.includes("recorder-meeting-banner")) return node.shadowRoots?.[0];
            for (const child of node.children ?? []) {
                const found = findHost(child);
                if (found) return found;
            }
        };
        const shadow = findHost(root);
        if (!shadow) return;
        const { nodeId } = await page.send("DOM.querySelector", { nodeId: shadow.nodeId, selector: className });
        return nodeId;
    });
}

async function captureBanner(page, name, selector) {
    const nodeId = await showBanner(page, selector);
    const { model: { border } } = await page.send("DOM.getBoxModel", { nodeId });
    await page.shot(name, { x: 150, y: 0, width: 800, height: Math.max(230, Math.ceil(border[5]) + 25) });
}

function microphoneTone() {
    const sampleRate = 16_000;
    const tone = Buffer.alloc(44 + 2 * sampleRate);
    tone.write("RIFF", 0);
    tone.writeUInt32LE(tone.length - 8, 4);
    tone.write("WAVEfmt ", 8);
    tone.writeUInt32LE(16, 16);
    tone.writeUInt16LE(1, 20); // PCM
    tone.writeUInt16LE(1, 22); // Mono
    tone.writeUInt32LE(sampleRate, 24);
    tone.writeUInt32LE(2 * sampleRate, 28);
    tone.writeUInt16LE(2, 32);
    tone.writeUInt16LE(16, 34);
    tone.write("data", 36);
    tone.writeUInt32LE(tone.length - 44, 40);
    for (let i = 0; i < sampleRate; i++) {
        const t = i / sampleRate;
        const amplitude = 3800 + 1400 * Math.cos(2 * Math.PI * 2 * t);
        tone.writeInt16LE(Math.round(amplitude * Math.sin(2 * Math.PI * 320 * t)), 44 + 2 * i);
    }
    return tone;
}

async function startBrowser() {
    const copy = join(work, "extensions/recorder");
    await cp(source, copy, {
        recursive: true,
        filter: file => basename(file) !== "generated",
    });
    await symlink(join(repo, "src"), join(work, "src"));
    await symlink(join(repo, "node_modules"), join(work, "node_modules"));
    await symlink(join(repo, "tsconfig.json"), join(work, "tsconfig.json"));
    execFileSync(process.execPath, [join(copy, "build.mjs")], { cwd: work, stdio: "inherit" });

    const meet = join(work, "meet");
    await mkdir(meet);
    const html = `<!doctype html>
<html lang="${locale}">
<meta charset="utf-8"><title>${agendaTitle}</title>
<style>
    body { margin: 0; background: #19212d; color: #eef2f8; font: 16px system-ui, sans-serif; text-align: center; }
    main { padding-top: 110px; }
    h1 { font-size: 24px; font-weight: 600; margin: 12px 0 8px; }
    p { margin: 0 0 20px; color: #c5d1e2; }
    button { font: inherit; padding: 8px 16px; border: 0; border-radius: 999px; background: #e2ecfe; color: #19212d; }
</style>
<main><h1>${agendaTitle}</h1><p>${cs ? "Ukázková schůzka" : "Demo meeting"}</p>
<button type="button">${cs ? "Přehrát ukázkový zvuk" : "Play demo audio"}</button></main>
<script>
document.querySelector("button").onclick = event => {
    const audio = new AudioContext();
    const tone = audio.createOscillator();
    const level = audio.createGain();
    tone.frequency.value = 230;
    level.gain.value = 0.18;
    tone.connect(level).connect(audio.destination);
    tone.start();
    event.currentTarget.hidden = true;
};
</script>
</html>`;
    await writeFile(join(meet, new URL(room).pathname.slice(1)),
        `HTTP/1.0 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(html)}\r\n\r\n${html}`);
    await writeFile(join(meet, "mic.wav"), microphoneTone());
    execFileSync("openssl", [
        "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
        "-subj", "/CN=meet.google.com", "-keyout", join(meet, "key.pem"), "-out", join(meet, "cert.pem"),
    ], { stdio: ["ignore", "ignore", "pipe"] });

    // Chromium's microphone-only auto-accept switch leaves tab capture available.
    const launcher = `set -e
        socat TCP-LISTEN:"$APP_PORT",fork,reuseaddr,bind=127.0.0.1 TCP:app:3000 &
        socat TCP-LISTEN:9223,fork,reuseaddr TCP:127.0.0.1:9222 &
        cd /meet
        openssl s_server -accept 127.0.0.1:443 -cert cert.pem -key key.pem -HTTP -quiet &
        exec chromium --headless=new --no-sandbox --disable-gpu --disable-dev-shm-usage \\
            --remote-debugging-port=9222 --user-data-dir=/tmp/profile --window-size=1440,900 \\
            --lang="$BROWSER_LANG" --accept-lang="$BROWSER_LANG" --use-fake-device-for-media-stream \\
            --load-extension=/ext --disable-extensions-except=/ext "$@" about:blank`;
    // DevTools is published only on the address the daemon is reached at: loopback for a local one.
    const host = new URL(process.env.DOCKER_HOST || "tcp://localhost:2375").hostname || "localhost";
    const { address } = await lookup(host, { family: 4 });
    docker("create", "--name", browser, "--network", `${project}_default`, "-p", `${address}::9223`,
        "--add-host", "meet.google.com:127.0.0.1",
        "-e", `APP_PORT=${appPort}`, "-e", `BROWSER_LANG=${browserLanguage}`,
        "-e", `LANGUAGE=${browserLanguage.replace("-", "_")}`,
        "--entrypoint", "sh", "chatterbox-capture-browser", "-c",
        launcher, "recorder-browser", `--allowlisted-extension-id=${id}`,
        "--auto-accept-camera-and-microphone-capture", "--use-file-for-fake-audio-capture=/meet/mic.wav",
        "--ignore-certificate-errors", "--no-proxy-server");
    created = true;
    docker("cp", copy, `${browser}:/ext`);
    docker("cp", meet, `${browser}:/meet`);
    docker("start", browser);
    const port = docker("port", browser, "9223/tcp").split("\n")[0].split(":").at(-1);
    devtools = `http://${address}:${port}`;
    try {
        await waitFor(`Chromium DevTools at ${devtools}`, () => targetList().catch(() => null));
    } catch (error) {
        console.error(docker("logs", "--tail", "20", browser));
        throw error;
    }
}

async function prepareRecorder() {
    const appTab = await newPage(`${app}/login`, 1100, 900);
    const signedIn = await appTab.evaluate(`fetch("/api/auth/sign-in/email", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "alex@example.com", password: "demo-password-123" }),
    }).then(response => response.status)`);
    if (signedIn !== 200) throw new Error(`Demo sign-in failed (HTTP ${signedIn})`);
    const options = await newPage(`${extension}/options/options.html`, 640, 1050);
    await options.send("Browser.setPermission", {
        origin: extension, permission: { name: "microphone" }, setting: "granted",
    });
    const language = await options.evaluate("chrome.i18n.getUILanguage()");
    if ((language.startsWith("cs")) !== cs) throw new Error(`Chromium UI language is ${language}; expected ${browserLanguage}`);

    // Host access still goes through the extension's request buttons. Grant the exact
    // requested origins in Chrome first so the native dialogs can be skipped in headless mode.
    const permissions = await newPage("chrome://extensions/", 900, 700);
    const origins = await options.evaluate('import("../lib/platforms.js").then(m => m.MEETING_PROMPT_ORIGINS)');
    await permissions.evaluate(`(async () => {
        for (const host of ${JSON.stringify([`${app}/*`, ...origins])}) {
            await new Promise((resolve, reject) => chrome.developerPrivate.addHostPermission(
                ${JSON.stringify(id)}, host, () => chrome.runtime.lastError
                    ? reject(new Error(chrome.runtime.lastError.message)) : resolve()));
        }
    })()`);

    await options.send("Page.bringToFront");
    await options.click("#accept-data-use");
    const step = await waitFor("microphone or connection step", async () => {
        if (await options.visible("#setup-grant-mic")) return "microphone";
        if (await options.visible("#manual-connection")) return "connection";
    });
    if (step === "microphone") await options.click("#setup-grant-mic");
    const key = await appTab.evaluate(`fetch("/api/settings/recorder/pair", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ label: "Demo capture" }),
    }).then(async response => {
        if (!response.ok) throw new Error("Cannot mint demo recorder key (HTTP " + response.status + ")");
        return (await response.json()).api_key;
    })`);
    await options.click("#manual-connection > summary");
    await options.fill("#server-url", app);
    await options.fill("#api-key", key);
    await options.click("#save-connection");
    await waitFor("paired setup", () => options.visible("#setup-ready"), 22_000);
    await options.click("#setup-meeting-prompt");
    await waitFor("meeting host access", () => options.evaluate(
        'import("../lib/meeting-prompt.js").then(m => m.hasMeetingPromptAccess())',
    ));
    const setup = await options.evaluate(`(() => {
        const { bottom } = document.querySelector("#setup-ready").getBoundingClientRect();
        return { x: 0, y: 0, width: innerWidth, height: Math.ceil(bottom) + 10 };
    })()`);
    await options.shot("setup", setup);
}

async function capture() {
    await prepareRecorder();
    const meeting = await newPage(room, 1100, 900);
    await meeting.click("main button");
    await captureBanner(meeting, "meeting-prompt", ".surface.prompt");

    const popupUrl = `${extension}/popup/popup.html`;
    const popup = await newPage(popupUrl, 328, 850);
    await waitFor("ready popup", () => popup.visible("#start"));
    await popup.click("#folder-row [role=combobox]");
    await popup.fill("[data-combobox-popup] input[type=search]", folder);
    await popup.click(`[cmdk-item][aria-label^=${JSON.stringify(folder)}]`);
    await waitFor("selected folder", () => popup.evaluate(`document.querySelector(
        '#folder-row .recorder-folder-target'
    ).textContent.includes(${JSON.stringify(folder)}) && !document.querySelector('[data-combobox-popup]')`));
    await popup.bodyShot("popup-ready");

    // Reload the popup with the meeting active, as when opened from its toolbar.
    await meeting.send("Page.bringToFront");
    await popup.send("Page.reload");
    await popup.click("#agenda-card button.link:first-of-type");
    const panelTarget = await waitFor("agenda panel", async () =>
        (await targetList()).find(target => target.url.startsWith(`${extension}/agenda/agenda.html`) && target.webSocketDebuggerUrl),
    );
    const panel = connect(panelTarget.webSocketDebuggerUrl);
    await panel.viewport(430, 1050);
    await waitFor("agenda controls", () => panel.visible("#start"));
    if (!(await panel.visible("#agenda, #choices"))) await panel.click("#change-agenda");
    const agendaRow = await waitFor("seeded agenda", () => panel.evaluate(`(() => {
        if (document.querySelector("#title").textContent === ${JSON.stringify(agendaTitle)}) return -1;
        const rows = [...document.querySelectorAll("#choice-list .agenda-option")];
        return rows.findIndex(row => row.querySelector("strong").textContent === ${JSON.stringify(agendaTitle)}) + 1;
    })()`)).catch(async error => {
        console.error(await panel.evaluate("document.body.innerText"));
        throw error;
    });
    if (agendaRow > 0) await panel.click(`#choice-list .agenda-option:nth-child(${agendaRow})`);
    await waitFor("agenda details", () => panel.visible("#points .point"));
    await panel.bodyShot("agenda-panel");

    await panel.click("#start");
    await waitFor("recording", () => panel.visible("#stop"), 30_000);
    await meeting.send("Page.bringToFront");
    await delay(6_000);
    if (await panel.visible("#view-error")) {
        throw new Error(await panel.evaluate('document.querySelector("#error-text").textContent'));
    }
    await captureBanner(meeting, "pill", ".surface.pill");

    const livePopup = await newPage(popupUrl, 328, 850);
    await waitFor("live popup", () => livePopup.visible("#stop"));
    await waitFor("both live audio meters", () => livePopup.evaluate(`
        ["#mic-bar", "#sys-bar"].every(selector => parseFloat(document.querySelector(selector).style.width) > 0)
    `));
    await livePopup.bodyShot("popup-recording");
    await livePopup.click("#stop");
    // Without the agenda when the dialog offers both, otherwise the plain stop.
    const stopNow = ".stop-dialog-actions button:not(:first-child, .stop-dialog-keep)";
    const needsChoice = await waitFor("stop response", async () => {
        if (await livePopup.visible(stopNow)) return "choice";
        if (await livePopup.visible("#view-finalizing, #view-completed")) return "saving";
    });
    if (needsChoice === "choice") await livePopup.click(stopNow);
    await waitFor("saved recording", () => livePopup.visible("#view-completed"), 45_000);
    await livePopup.evaluate('Promise.all(document.querySelector("#completion-check").getAnimations({ subtree: true }).map(animation => animation.finished))');
    await livePopup.bodyShot("uploaded");
}

const started = Date.now();
try {
    await startBrowser();
    await capture();
    await mkdir(output, { recursive: true });
    for (const file of await readdir(work)) {
        if (file.startsWith("recorder-") && file.endsWith(".png")) {
            await cp(join(work, file), join(output, file));
        }
    }
    console.log(`Captured all seven ${locale} screenshots in ${Math.round((Date.now() - started) / 1000)} seconds.`);
} catch (error) {
    console.error(error);
    process.exitCode = 1;
} finally {
    for (const cdp of connections) cdp.socket.close();
    if (created) docker("rm", "-f", browser);
    await rm(work, { recursive: true, force: true });
}
