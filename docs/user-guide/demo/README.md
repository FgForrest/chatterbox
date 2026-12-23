# User guide demo data

The screenshots in [`content/docs/user-guide/images`](../../../content/docs/user-guide/images) and the meeting recorder's in [`content/docs/guides/images`](../../../content/docs/guides/images) are taken from a Chatterbox stack filled with invented demo data. Everything needed to rebuild that stack and retake every screenshot lives here, so a changed screen means one re-run, not starting over.

| File | What it is |
| --- | --- |
| [`src/lib/demo/user-guide/fixtures.ts`](../../../src/lib/demo/user-guide/fixtures.ts) | The demo data: users, Almanac people and things, AI providers, folders, mail, a meeting agenda, processing profiles and states, and recordings with their transcripts, topics, summaries, cross-item tasks, Learn proposals and AI costs. Edit this to change what the screenshots show. |
| [`src/lib/demo/user-guide/seed.ts`](../../../src/lib/demo/user-guide/seed.ts) | Writes the fixtures into the database through the app's own helpers, so encryption, lookup hashes and sharing work as in real use. It lives under `src/` so `./node_modules/.bin/tsc --noEmit` keeps it in step with the schema. |
| [`docker-compose.demo.yml`](docker-compose.demo.yml) | Overrides `docker-compose.e2e.yml`: its own ports, the organization account, folder exports and a placeholder Google configuration. |
| [`seed.sh`](seed.sh) | Replaces the stack's data with the demo data and gives every recording audio. |
| [`capture.sh`](capture.sh) | Signs in as the demo user and retakes the screenshots with `agent-browser` (`npm i -g agent-browser`). |
| [`capture-recorder.mjs`](capture-recorder.mjs) | Retakes the meeting recorder extension's screenshots in a disposable Chromium with the unpacked extension. |
| [`browser/`](browser) | A headless Chromium image for both scripts where no local Chrome runs. |

The demo user is **alex@example.com** / `demo-password-123`. Priya Raman (**priya@example.com**, same password) owns the recording shared with the Organization. The organization account is **org@example.com** / `demo-organization-pass`. None of these credentials protect anything real.

## Retaking the screenshots

Needs Docker, Node with the repository's dependencies installed (`pnpm install`), and `agent-browser`.

```bash
# In this repository's Docker-in-Docker environment:
export USER_GUIDE_APP_URL=http://docker:3312
export USER_GUIDE_DB_HOST=docker

# 1. Build and start the stack (first build takes a few minutes).
docker compose -p riffado-user-guide -f docker-compose.e2e.yml \
  -f docs/user-guide/demo/docker-compose.demo.yml up -d --build

# 2. Fill it with the demo data. Deletes everything else in this stack.
docs/user-guide/demo/seed.sh

# 3. Retake every screenshot, or only some sections.
docs/user-guide/demo/capture.sh
docs/user-guide/demo/capture.sh transcript settings
```

`seed.sh` restarts the app with `docker compose up` so the Organization account takes the demo's name, which the app sets from `ORG_ACCOUNT_NAME` at start. Run it with the same `USER_GUIDE_*` variables you started the stack with, or the app comes back on the default port and `APP_URL`.

Set `USER_GUIDE_LOCALE=cs-CZ` for both `seed.sh` and `capture.sh` to seed Czech demo content, drive the Czech UI and save screenshots in `content/docs/user-guide/images/cs-CZ/`. Use a Czech browser for the sign-in page. The same credentials work in both languages. An unset locale or `en` uses English demo data and saves screenshots directly in `images/`. To keep both stacks, give the Czech one its own project, ports and browser session.

The sections are `onboarding dashboard recording filing workflow transcript learn summary task_review tasks folders organization almanac profiles settings help palette mail direct_task meetings summary_corrections learn_finish routed_inbox`. The focused sections capture the folder row and profile menu, inline Categorize card, workflow strip, Learn review window, inline Task review and earlier-task chooser, processing-profile list and editor, folder defaults, and the routed-proposals inbox. `mail` captures the client follow-up and its summary and task area as `mail-item`. `direct_task` fills the Add task form on the Mine tab with a colleague as assignee and captures the unsubmitted form as `task-direct`.

`meetings` opens the **Weekly sync** agenda from the list and captures the agenda and its discussion points as `meeting-agenda` and `meeting-points`. It then starts the meeting and marks one point discussed for `meeting-live`. This changes the data: seed again before retaking `meetings`. It runs before `summary_corrections`, `learn_finish` and `routed_inbox`.

`task_review` captures the untouched review, then answers two earlier tasks (one done, one kept open with the suggested assignee) for `task-review-changes`. The answers are saved: seed again before retaking `task_review`.

`summary_corrections` opens the editor on **Call with Lena about pilot scope**, expands the Rotterdam key point with the later Antwerp timing, saves it, then opens its stored remarks. It runs after the read-only sections because saving adds the Hand-edited marker; seed again before retaking its initial state. The pilot-call fixture already includes an encrypted stored remark and the applied count for a completed correction, so no provider call is made. Its numbered speaker links project the confirmed names into the editor. The editor, saved provenance chips and remarks dialog are captured as `summary-edit`, `summary-edited` and `summary-remarks`.

`learn_finish` first selects **Nothing automatic** on the weekly sync, then finishes its Learn review through Knowledge. This prevents the accepted corrections from starting another Learn run against the demo provider. It changes the data: seed again before retaking `learn` or the review shots. It captures the header-opened item Knowledge panel as `item-knowledge`; there is no finished Learn card.

`routed_inbox` signs in as Priya and is last for that reason.

Stop the stack with `docker compose -p riffado-user-guide ... stop`, which keeps the data, or `down -v` to remove it.

### Settings

| Variable | Default | Use |
| --- | --- | --- |
| `USER_GUIDE_APP_URL` | `http://localhost:3312` | Where the app answers. Also the stack's `APP_URL`, so set it before step 1 too. |
| `USER_GUIDE_APP_PORT`, `USER_GUIDE_DB_PORT` | `3312`, `5435` | Published ports. |
| `USER_GUIDE_DB_HOST` | `localhost` | Where `seed.sh` reaches PostgreSQL. |
| `USER_GUIDE_PROJECT` | `riffado-user-guide` | The compose project name. |
| `USER_GUIDE_BROWSER_SESSION` | `riffado-user-guide` | The agent-browser session used by `capture.sh`. |
| `USER_GUIDE_LOCALE` | `en` | The seed and screenshot locale. |
| `USER_GUIDE_SCALE` | `1` | Device pixel ratio of `capture.sh` screenshots (1 to 3). The guide uses 1; 2 suits slides. |
| `USER_GUIDE_IMAGES` | the locale's image folder | Where `capture.sh` writes, for a set that should not replace the guide's images. |

Inside a sandbox whose Docker daemon runs elsewhere, publish on that host and point the variables at it, for example `USER_GUIDE_APP_URL=http://docker:3312 USER_GUIDE_DB_HOST=docker`.

### Without a local Chrome

Run Chromium from [`browser/`](browser) on the stack's network and attach `agent-browser` to it over DevTools. `FORWARD` serves the app on the browser's own `127.0.0.1`, so `APP_URL` works inside it unchanged; `BROWSER_LANG=cs-CZ` gives a Czech browser:

```bash
docker build -t chatterbox-capture-browser docs/user-guide/demo/browser
devtools=127.0.0.1   # or the Docker daemon's IP address, see below
docker run -d --name user-guide-browser --network riffado-user-guide_default \
  --add-host docker:127.0.0.1 -e FORWARD="3312:app:3000" -p "$devtools:9223:9223" --shm-size=1g \
  chatterbox-capture-browser
agent-browser --session riffado-user-guide connect "http://$devtools:9223"
docs/user-guide/demo/capture.sh
```

DevTools has no authentication, and the browser is signed in to the demo stack: anyone who reaches the published port can drive it. Keep it on loopback when the Docker daemon runs on your machine. When the daemon runs elsewhere, as in this repository's Docker-in-Docker environment, set `devtools` to the daemon's own IP address (`getent hosts docker`), as `capture-recorder.mjs` does. That narrows the port to the daemon's network; it does not protect it. DevTools accepts only an IP address or `localhost` as the host. `capture.sh` ends with `close`, so attach again before the next run.

## How the capture works

`capture.sh` drives the browser at 1440×900 by default and uses taller viewports for Settings, mail, the full agenda and task review. Each section opens a page, clicks to the state it needs, and saves one of three kinds of image:

- `page NAME`: the whole window.
- `shot TARGET NAME`: one element, such as a dialog.
- `crop NAME TARGET...`: the window cropped to the box around several elements, such as a menu together with the button that opened it. Cropping runs FFmpeg inside the app container, so no image tools are needed on the host.

Targets are either CSS selectors (`css:[role=dialog]`) or elements found by their text with `tag NAME "text" "closest-selector"`, so most layout changes do not break the script. When a label in the app changes, update the text it looks for.

## The meeting recorder's screenshots

`capture-recorder.mjs` covers the extension's popup (ready, recording, saved), the in-meeting notice and recording pill, the agenda side panel and the Options page after setup. It needs its own stack whose `APP_URL` is `http://localhost:<port>`, because the extension pairs only with `https://` and `http://localhost` servers:

```bash
export USER_GUIDE_PROJECT=riffado-user-guide-rec USER_GUIDE_APP_PORT=3314 USER_GUIDE_DB_PORT=5437 \
  USER_GUIDE_APP_URL=http://localhost:3314
docker compose -p riffado-user-guide-rec -f docker-compose.e2e.yml \
  -f docs/user-guide/demo/docker-compose.demo.yml up -d
docs/user-guide/demo/seed.sh                                 # English data
node docs/user-guide/demo/capture-recorder.mjs en
USER_GUIDE_LOCALE=cs-CZ docs/user-guide/demo/seed.sh         # Czech data
node docs/user-guide/demo/capture-recorder.mjs cs-CZ
```

The script builds the extension into a temporary copy and no Docker image: it starts and removes its own container from the `chatterbox-capture-browser` image, serves a stand-in meeting page under `meet.google.com` inside it, records a few seconds into the demo account and writes the PNGs to `content/docs/guides/images/` or its `cs-CZ/` folder. Each locale takes under half a minute after seeding.

## Changing the demo data

Edit `fixtures.ts`, run `./node_modules/.bin/tsc --noEmit`, then seed and capture again. `seed.sh` stops the demo app while replacing the database, clears the isolated queue produced while filing fixtures, starts the app again, and writes the generated audio. The seed creates the same initial Recordings and Mail profiles as the application migration, freezes those revisions onto filed items, and builds task mentions and proposals through the task helpers. The agenda uses `prepareMeeting`, `patchMeeting` and `addPoint`, and the seed answers its Google Calendar lookup with an invented event. Keep everything invented: no real people, companies or recordings. Dates are relative to the day you seed, so "today" and "overdue" stay true.
