# Chatterbox presentations

Slide decks about Chatterbox (Klepna in Czech), built with [Reveal.js](https://revealjs.com/) and
published to GitHub Pages from this `presentations` branch. The branch has its own history and
shares no files with the application on `dev`.

This repository is public, and so is the site. Decks show invented demo data only: no links to
internal systems or recordings, no instance addresses, no real names.

## Layout

| Path | What it is |
| --- | --- |
| `decks/<date>-<slug>/` | One deck: `index.html`, `deck.json` (title, date, description for the index page), `img/` with its screenshots |
| `theme/klepna.css` | The shared Reveal.js theme: 1960s print look in the Klepna palette |
| `assets/` | Logo and generated background artwork |
| `scripts/` | `build.mjs` (site into `_site/`), `serve.mjs` (local server), `pdf.mjs` (PDF export) |

## Working on a deck

```bash
npm ci
npm run serve        # http://localhost:8000/
```

Press `S` for speaker notes, `F` for full screen, `Esc` for the overview, and Alt+click to zoom
into a screenshot. Rebuild (`npm run serve` again) after editing; the server serves `_site/`.

The screenshots come from the application's demo stack (`docs/user-guide/demo/` on `dev`), so they
show invented people and companies. The Czech deck uses the Czech demo data
(`USER_GUIDE_LOCALE=cs-CZ`).

## PDF

```bash
npm run pdf                              # every deck into pdf/
npm run pdf -- 2026-12-klepna-v-praxi    # one deck
CHROME_PATH=/usr/bin/google-chrome npm run pdf   # a Chrome the script does not find itself
```

`pdf/` is ignored by Git. The script prints Reveal.js print mode (`?print-pdf`) with your installed
Chrome or Chromium, one 1920x1080 page per slide. `CDP_URL=http://host:port` uses a Chrome that
already runs with remote debugging; `SITE_URL` then says where that Chrome reaches this machine's
server.

## Adding a deck

Copy an existing deck folder, rename it `YYYY-MM-<slug>`, edit `deck.json` and `index.html`, and
put its screenshots under `img/`. The index page lists every folder with a `deck.json`, newest
first.

## Publishing

Every push to `presentations` runs `.github/workflows/pages.yml`, which builds `_site/` and
deploys it to GitHub Pages. One-time repository setup by an administrator:

1. **Settings → Pages → Build and deployment → Source: GitHub Actions.**
2. **Settings → Environments → github-pages → Deployment branches and tags:** add
   `presentations` (by default only the default branch may deploy to Pages).

The site is then at `https://<owner>.github.io/<repository>/`.
