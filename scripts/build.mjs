// Builds the static site into _site/: Reveal.js, fonts, the shared theme and
// assets, every deck under decks/, and an index page listing the decks.
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const out = join(root, "_site");
const modules = join(root, "node_modules");

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

const copy = (from, to, filter) =>
    cpSync(from, join(out, to), { recursive: true, filter });

const reveal = join(modules, "reveal.js", "dist");
copy(join(reveal, "reveal.css"), "vendor/reveal/reveal.css");
copy(join(reveal, "reset.css"), "vendor/reveal/reset.css");
copy(join(reveal, "reveal.js"), "vendor/reveal/reveal.js");
for (const plugin of ["notes", "zoom"])
    copy(join(reveal, "plugin", `${plugin}.js`), `vendor/reveal/plugin/${plugin}.js`);

for (const font of ["bungee", "lobster", "work-sans"])
    copy(join(modules, "@fontsource", font), `vendor/fonts/${font}`, (path) =>
        !/\.(md|json|ts)$/.test(path) && !path.endsWith(".woff"));

copy(join(root, "theme"), "theme");
copy(join(root, "assets"), "assets");

const decks = [];
for (const slug of readdirSync(join(root, "decks")).sort().reverse()) {
    const meta = join(root, "decks", slug, "deck.json");
    if (!existsSync(meta)) continue;
    decks.push({ slug, ...JSON.parse(readFileSync(meta, "utf8")) });
    copy(join(root, "decks", slug), `decks/${slug}`, (path) =>
        !/\.local\.(js|md)$/.test(path));
}

const escape = (text) =>
    String(text).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

writeFileSync(
    join(out, "index.html"),
    `<!doctype html>
<html lang="cs">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Prezentace o Klepně</title>
<link rel="icon" href="assets/klepna-icon.svg">
<link rel="stylesheet" href="theme/index.css">
</head>
<body>
<main>
<header><img src="assets/klepna-logo.png" alt="" width="120" height="120"><h1>Prezentace o Klepně</h1></header>
<ul>
${decks
    .map(
        (deck) => `<li><a href="decks/${deck.slug}/"><strong>${escape(deck.title)}</strong></a>
<span>${escape(deck.date)}</span><p>${escape(deck.description)}</p></li>`,
    )
    .join("\n")}
</ul>
</main>
</body>
</html>
`,
);
writeFileSync(join(out, ".nojekyll"), "");
console.log(`Built ${decks.length} deck(s) into _site/`);
