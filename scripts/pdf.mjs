// Exports decks to pdf/<slug>.pdf through Chrome's own printing of Reveal.js
// print mode (?print-pdf), one 1920x1080 page per slide. Usage:
//   npm run pdf                 every deck
//   npm run pdf -- <slug>...    the named decks
// Chrome: CHROME_PATH, else the first Chrome or Chromium found on this machine.
// CDP_URL (http://host:port) uses an already running Chrome instead, and
// SITE_URL then tells that Chrome where this machine's server answers.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "./serve.mjs";

const root = new URL("..", import.meta.url).pathname;
execFileSync("node", [join(root, "scripts", "build.mjs")], { stdio: "inherit" });

const slugs = process.argv.slice(2).length
    ? process.argv.slice(2)
    : readdirSync(join(root, "decks")).filter((slug) => existsSync(join(root, "decks", slug, "deck.json")));
const port = Number(process.env.PDF_PORT ?? 8765);
const site = process.env.SITE_URL ?? `http://localhost:${port}`;

const chromeCandidates = [
    process.env.CHROME_PATH,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
].filter(Boolean);

async function startChrome() {
    if (process.env.CDP_URL) return { endpoint: process.env.CDP_URL, stop: () => {} };
    const binary = chromeCandidates.find((path) => existsSync(path));
    if (!binary) throw new Error("No Chrome found: set CHROME_PATH or CDP_URL.");
    const debugPort = Number(process.env.CHROME_DEBUG_PORT ?? 9333);
    const profile = mkdtempSync(join(tmpdir(), "deck-pdf-"));
    const chrome = spawn(binary, [
        "--headless=new",
        "--disable-gpu",
        `--remote-debugging-port=${debugPort}`,
        `--user-data-dir=${profile}`,
        "about:blank",
    ], { stdio: "ignore" });
    const endpoint = `http://127.0.0.1:${debugPort}`;
    for (let attempt = 0; attempt < 50; attempt++) {
        try {
            await fetch(`${endpoint}/json/version`);
            return { endpoint, stop: () => chrome.kill() };
        } catch {
            await new Promise((done) => setTimeout(done, 200));
        }
    }
    chrome.kill();
    throw new Error("Chrome did not start.");
}

function connect(webSocketUrl) {
    const socket = new WebSocket(webSocketUrl);
    let id = 0;
    const pending = new Map();
    const listeners = new Set();
    socket.addEventListener("message", (event) => {
        const message = JSON.parse(event.data);
        if (message.id && pending.has(message.id)) {
            const { resolve, reject } = pending.get(message.id);
            pending.delete(message.id);
            if (message.error) reject(new Error(message.error.message));
            else resolve(message.result);
        } else for (const listener of listeners) listener(message);
    });
    const send = (method, params = {}) =>
        new Promise((resolve, reject) => {
            const messageId = ++id;
            pending.set(messageId, { resolve, reject });
            socket.send(JSON.stringify({ id: messageId, method, params }));
        });
    return new Promise((resolve, reject) => {
        socket.addEventListener("open", () => resolve({ send, close: () => socket.close() }));
        socket.addEventListener("error", reject);
    });
}

async function printDeck(endpoint, slug) {
    const target = await (await fetch(`${endpoint}/json/new?about:blank`, { method: "PUT" })).json();
    const page = await connect(target.webSocketDebuggerUrl.replace(/^ws:\/\/[^/]+/, endpoint.replace(/^http/, "ws")));
    try {
        await page.send("Page.enable");
        await page.send("Runtime.enable");
        await page.send("Emulation.setDeviceMetricsOverride", { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false });
        await page.send("Page.navigate", { url: `${site}/decks/${slug}/?print-pdf` });
        const ready = `(async () => {
            for (let i = 0; i < 200 && !(window.Reveal && Reveal.isReady && Reveal.isReady()); i++)
                await new Promise((r) => setTimeout(r, 100));
            await document.fonts.ready;
            await Promise.all([...document.images].map((img) => img.complete ? null : new Promise((r) => { img.onload = img.onerror = r; })));
            await new Promise((r) => setTimeout(r, 1500));
            return document.querySelectorAll('.pdf-page').length;
        })()`;
        const { result } = await page.send("Runtime.evaluate", { expression: ready, awaitPromise: true, returnByValue: true });
        const { stream } = await page.send("Page.printToPDF", {
            printBackground: true,
            preferCSSPageSize: true,
            margins: { top: 0, bottom: 0, left: 0, right: 0 },
            transferMode: "ReturnAsStream",
        });
        const chunks = [];
        for (;;) {
            const chunk = await page.send("IO.read", { handle: stream, size: 1 << 20 });
            chunks.push(Buffer.from(chunk.data, chunk.base64Encoded ? "base64" : "utf8"));
            if (chunk.eof) break;
        }
        await page.send("IO.close", { handle: stream });
        const out = join(root, "pdf", `${slug}.pdf`);
        writeFileSync(out, Buffer.concat(chunks));
        console.log(`pdf/${slug}.pdf (${result.value} pages)`);
    } finally {
        page.close();
        await fetch(`${endpoint}/json/close/${target.id}`).catch(() => {});
    }
}

mkdirSync(join(root, "pdf"), { recursive: true });
const server = await serve(port);
const chrome = await startChrome();
try {
    for (const slug of slugs) await printDeck(chrome.endpoint, slug);
} finally {
    chrome.stop();
    server.close();
}
