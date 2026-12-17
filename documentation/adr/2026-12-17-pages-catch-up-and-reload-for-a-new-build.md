---
title: An open page catches up after a lost connection and reloads itself for a new build, never over unsaved work
date: 2026-12-17
updated: 2026-12-17 21:53
status: accepted
kind: feature
issues: []
prs: []
areas: [src/app/api/events/route.ts, src/lib/events, src/lib/org/events.ts, src/lib/work-in-progress.ts, src/components/build-watcher.tsx, src/hooks/use-dashboard-refresh.ts]
supersedes: []
superseded-by: []
relates: [2026-12-17-open-page-asks-only-what-changed, 2026-12-17-live-updates-outside-the-organization]
---

# An open page catches up after a lost connection and reloads itself for a new build, never over unsaved work

Every visible signed-in page of the app follows an event stream. The server opens it with `hello`, which
names the build it runs by a keyed mark. When a stream comes back, the page reads what is on screen once
more. When the build is another one, the page loads itself again, at once if nobody uses it and otherwise
when they are done.

## Why

- Changes made while the stream or the database's `LISTEN` connection was down reached no open page.
  The page showed old content until the next poll or until somebody reloaded it.
- A page of an old build runs old code against a new server. Next.js loads the whole page by itself on
  the first `router.refresh()` after an upgrade, and live events trigger such refreshes. Text
  somebody was typing was lost because a colleague had changed something.

## Options considered

### What names the build

- **A keyed mark of the build id (chosen).** HMAC over Next's build id with a key derived from
  `BETTER_AUTH_SECRET`. It is the same in every process of one build and survives a plain restart.
- **The version, the commit or a plain hash of them.** Rejected because the stream would tell which
  release runs, and the hash of a public release can be computed by anybody.
- **The start time of the process.** Rejected because a plain restart would reload every page, and
  several processes would answer with different values.

### How it travels

- **The event stream (chosen).** It breaks when the server goes away, so the page learns of it at once.
- **A header on every response.** Rejected because about 250 calls in the browser have no common
  wrapper that could read it.

### When to reload

- **At once when nobody uses the page, otherwise after they are done (chosen).**
- **Always ask.** Rejected because most open tabs are idle, and an old page left alone keeps its
  problems.
- **Always at once.** Rejected because it destroys unsaved text, uploads and playback.

## Key technical details

- `hello` is sent only when every channel of the stream listens, so nothing falls between the two.
- `createEventChannel` (`src/lib/events/listen.ts`) never calls `listen` twice. The `postgres`
  driver reconnects by itself, also when the first attempt failed, and a second call delivers each
  notification twice. The driver's `onlisten` after the first one becomes `resync`.
- **`EventSource` gives up for good after an error page**, which is what a reverse proxy answers while the
  app is replaced. `src/lib/events/client.ts` then opens a new stream after 1 second, later up to 60.
- A page reads again within 2 seconds at random, and a hidden tab when it is shown, so that all tabs
  do not ask a restarted server in the same moment. Once a minute at most, because some proxies cut
  every stream after a fixed time.
- **Unsaved work errs on the safe side** (`src/lib/work-in-progress.ts`): a text field somebody typed
  into counts until it is emptied or leaves the page, and so does every write on its way. Fields that
  save while they stay filled are excluded with `fieldSavesItself()` and mark their unsaved text with
  `startWork()`, as do uploads, browser transcriptions, queued agenda and filing changes, and choices
  that are not text. **New code that holds unsaved state outside a text field, or runs longer than one
  request, must do the same.**
- A visible page is also left alone for 10 seconds after a key or a click, and for a minute while the
  cursor is in a text field: the old page accepts typing until the new one arrives, and would lose it.
- `useDashboardRefresh` holds a refresh while the page is in use **and** the server may have changed.
  Other direct `router.refresh()` calls come after a person's own save; `beforeunload` asks first when
  they would lose work.
- At most two reloads per tab in 30 minutes, whatever the build: page and stream can answer from
  different builds by turns. After that the page only asks.
- A hidden page that follows nothing but its build closes its stream. Over HTTP/1.1 a browser opens six
  connections to one server for all its tabs.

## Verification

- `src/tests/events/`, `src/tests/sharing/events.test.ts`,
  `src/tests/regressions/dashboard-refresh.test.tsx`, and against a real database that loses the
  listening connection: `src/tests/sharing/org-events.integration.test.ts`.
- In a browser, with the server's image swapped under two open pages of one recording, one idle and one
  with typed text in the summary editor. A colleague then renames a folder. The new version was also
  checked behind nginx with the app away for 20 seconds: the streams got 18 answers with 502, and the
  idle page reloaded 5 seconds after the app was back:

  | | Before | After |
  |---|---|---|
  | Typed text, new build | lost 1.5 s after the rename, no question asked | stays, with a notice; the page reloads 10 s after the edit is closed |
  | Idle page, new build | old page until the rename, then reloads | reloads within seconds |
  | Both pages, plain restart of the same build | nothing missed is read | each reads once what is on screen, no reload |

## Consequences & open follow-ups

- While servers are replaced one by one, a page whose own stream still stands can refresh against a new
  process before it hears of it, and Next.js then reloads it. This needs several processes.
- Images for amd64 and arm64 of one release have different build ids. A deployment that mixes them
  reaches the limit above and then only asks.
- Six visible or dashboard tabs over plain HTTP/1.1 still use up the browser's connections, as before.
  HTTP/2 in front of the app removes the limit.
- The mark does not hide the version from somebody who compares the public script names with a
  published image.

## Related work

- [Live updates outside the Organization](2026-12-17-live-updates-outside-the-organization.md): which changes
  the stream carries, and the access check before each one is sent.
- [An open page asks only what changed](2026-12-17-open-page-asks-only-what-changed.md): the catch-up
  uses its cheap reactions.

## Timeline

- **2026-12-17**: decided with the maintainer and implemented
