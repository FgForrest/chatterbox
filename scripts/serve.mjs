// Serves _site/ on http://localhost:$PORT (default 8000).
import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize } from "node:path";

const site = join(new URL("..", import.meta.url).pathname, "_site");
const port = Number(process.env.PORT ?? 8000);
const types = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".json": "application/json",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".webp": "image/webp",
    ".woff2": "font/woff2",
};

const resolve = (urlPath) => {
    const clean = normalize(decodeURIComponent(urlPath)).replace(/^(\.\.[/\\])+/, "");
    const file = join(site, clean);
    if (existsSync(file) && statSync(file).isDirectory()) return join(file, "index.html");
    return file;
};

export function serve(listenPort = port) {
    const server = createServer((request, response) => {
        const file = resolve(new URL(request.url, "http://localhost").pathname);
        if (!file.startsWith(site) || !existsSync(file)) {
            response.writeHead(404).end("Not found");
            return;
        }
        response.writeHead(200, { "content-type": types[extname(file)] ?? "application/octet-stream" });
        createReadStream(file).pipe(response);
    });
    return new Promise((done) => server.listen(listenPort, () => done(server)));
}

if (import.meta.url === `file://${process.argv[1]}`) {
    await serve();
    console.log(`Presentations on http://localhost:${port}/`);
}
