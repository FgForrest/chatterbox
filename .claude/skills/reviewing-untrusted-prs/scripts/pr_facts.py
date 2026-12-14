#!/usr/bin/env python3
"""Collect facts about an untrusted pull request and its author, fields only.

    python3 -I pr_facts.py OWNER/REPO NUMBER --out DIR [--maintainer LOGIN ...]

Prints metadata (numbers, dates, states) and never prints free text. Short
contributor-controlled fields (file names, author names and emails, logins,
repository, branch and workflow-run names) are printed only when they fit a
strict character allowlist and match no hidden-character or instruction rule of
scan_diff.py; otherwise they show as <withheld len=N sha=XXXXXXXX>. Raw values and
free text are written to files for the scanner and the isolated reviewer:

    DIR/raw/*.json             untrusted API responses
    DIR/untrusted/*.txt|md     PR title and body, comments and reviews by anyone
                               who is not a --maintainer, commit messages, and
                               meta-fields.txt with every short field above
    DIR/trusted/*.md           comments and linked issues by a --maintainer

Pass maintainers explicitly: author_association hides private organization
membership (a maintainer can show up as CONTRIBUTOR), so it is no trust signal.
Uses GITHUB_TOKEN from the environment when set, else anonymous (60 calls/h).
"""

from __future__ import annotations

import argparse
import hashlib
import importlib.util
import json
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path

API = "https://api.github.com"
PER_PAGE = 100
PATH_FIELD = re.compile(r"[A-Za-z0-9._/@+()\[\] -]{1,160}")
NAME_FIELD = re.compile(r"[\w .,'()-]{1,80}")
EMAIL_FIELD = re.compile(r"[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,190}")
SLUG_FIELD = re.compile(r"[A-Za-z0-9._/-]{1,140}")


def load_payload_check():
    """Reuse scan_diff.carries_payload. `python3 -I` drops the script directory from sys.path."""
    sys.dont_write_bytecode = True
    spec = importlib.util.spec_from_file_location("scan_diff", Path(__file__).with_name("scan_diff.py"))
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module.carries_payload


carries_payload = load_payload_check()


def get(url: str) -> object:
    req = urllib.request.Request(url, headers={
        "Accept": "application/vnd.github+json",
        "User-Agent": "untrusted-pr-facts",
        "X-GitHub-Api-Version": "2022-11-28",
    })
    token = os.environ.get("GITHUB_TOKEN")
    if token:
        req.add_header("Authorization", f"Bearer {token}")
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            return json.load(resp)
    except urllib.error.HTTPError as err:
        hint = ""
        if err.code in (403, 429) and err.headers.get("x-ratelimit-remaining") == "0":
            hint = "rate limit exhausted: set GITHUB_TOKEN or wait for x-ratelimit-reset"
        return {"_error": err.code, "_url": url, "_hint": hint}


class FieldPrinter:
    """Shows a contributor-controlled short field only when it is plainly harmless, and keeps every raw value."""

    def __init__(self) -> None:
        self.raw: list[str] = []

    def __call__(self, label: str, value: object, allowed: re.Pattern[str]) -> str:
        text = "" if value is None else str(value)
        self.raw.append(f"{label}\t{text}")
        if not text:
            return "-"
        if allowed.fullmatch(text) and not carries_payload(text, warn_rules=False):
            return text
        digest = hashlib.sha256(text.encode("utf-8", "surrogatepass")).hexdigest()[:8]
        return f"<withheld len={len(text)} sha={digest}>"


def days_since(iso: str) -> int:
    then = datetime.fromisoformat(iso.replace("Z", "+00:00"))
    return (datetime.now(timezone.utc) - then).days


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("repo")
    ap.add_argument("number", type=int)
    ap.add_argument("--out", required=True)
    ap.add_argument("--maintainer", action="append", default=[])
    args = ap.parse_args()

    out = Path(args.out)
    for sub in ("raw", "untrusted", "trusted"):
        (out / sub).mkdir(parents=True, exist_ok=True)
    maintainers = {m.lower() for m in args.maintainer}
    repo = f"{API}/repos/{args.repo}"
    n = args.number

    def fetch(name: str, url: str) -> object:
        data = get(url)
        (out / "raw" / f"{name}.json").write_text(json.dumps(data, indent=1))
        return data

    truncated: list[str] = []

    def fetch_all(name: str, url: str, key: str | None = None, max_pages: int = 10) -> object:
        """Follow `page=` until a short page. A list still full after max_pages is noted as truncated."""
        items: list[object] = []
        separator = "&" if "?" in url else "?"
        for page in range(1, max_pages + 1):
            data = get(f"{url}{separator}per_page={PER_PAGE}&page={page}")
            batch = data.get(key) if key and isinstance(data, dict) else data
            if not isinstance(batch, list):
                if page == 1:
                    (out / "raw" / f"{name}.json").write_text(json.dumps(data, indent=1))
                    return data
                break  # the events API, for one, refuses pages past its 300-event window
            items.extend(batch)
            if len(batch) < PER_PAGE:
                break
        else:
            truncated.append(f"{name}={len(items)}+")
        (out / "raw" / f"{name}.json").write_text(json.dumps(items, indent=1))
        return items

    def write_text(trusted: bool, name: str, text: str | None) -> None:
        folder = "trusted" if trusted else "untrusted"
        (out / folder / name).write_text(text or "")

    shown = FieldPrinter()

    pr = fetch("pr", f"{repo}/pulls/{n}")
    if not isinstance(pr, dict) or "_error" in pr:
        print("cannot read the PR:", pr)
        return 1
    author = pr["user"]["login"]
    head_repo = (pr["head"].get("repo") or {}).get("full_name")
    print(f"PR #{n} state={pr['state']} draft={pr['draft']} base={pr['base']['ref']} "
          f"head_repo={shown('head_repo', head_repo, SLUG_FIELD)} "
          f"head_ref={shown('head_ref', pr['head']['ref'], SLUG_FIELD)} head_sha={pr['head']['sha']}")
    print(f"  author={shown('author', author, SLUG_FIELD)} association={pr['author_association']} maintainer={author.lower() in maintainers} "
          f"fork={head_repo != args.repo} maintainer_can_modify={pr.get('maintainer_can_modify')}")
    print(f"  created={pr['created_at']} updated={pr['updated_at']} commits={pr['commits']} "
          f"+{pr['additions']} -{pr['deletions']} files={pr['changed_files']} "
          f"title_len={len(pr['title'])} body_len={len(pr['body'] or '')}")
    write_text(False, "pr-title.txt", pr["title"])
    write_text(False, "pr-body.md", pr["body"])

    files = fetch_all("files", f"{repo}/pulls/{n}/files", max_pages=30)
    for f in files if isinstance(files, list) else []:
        previous = f.get("previous_filename")
        print(f"  file {shown('file', f['filename'], PATH_FIELD)} {f['status']} +{f['additions']} -{f['deletions']}"
              f"{' prev=' + shown('previous_file', previous, PATH_FIELD) if previous else ''}"
              f"{'' if 'patch' in f else ' NO-PATCH(binary or too large)'}")

    commits = fetch_all("commits", f"{repo}/pulls/{n}/commits", max_pages=3)
    emails: Counter[str] = Counter()
    for c in commits if isinstance(commits, list) else []:
        cm = c["commit"]
        emails[cm["author"]["email"]] += 1
        print(f"  commit {c['sha'][:12]} parents={len(c['parents'])} "
              f"author={shown('commit_author', cm['author']['name'], NAME_FIELD)} "
              f"<{shown('commit_email', cm['author']['email'], EMAIL_FIELD)}> {cm['author']['date']} "
              f"committer={shown('committer', cm['committer']['name'], NAME_FIELD)} "
              f"gh_author={shown('gh_author', (c.get('author') or {}).get('login'), SLUG_FIELD)} verified={cm['verification']['verified']} "
              f"({cm['verification']['reason']}) msg_len={len(cm['message'])}")
        write_text(False, f"commit-{c['sha'][:12]}.txt", cm["message"])

    conversation = [
        ("comment", fetch_all("issue_comments", f"{repo}/issues/{n}/comments")),
        ("review", fetch_all("reviews", f"{repo}/pulls/{n}/reviews")),
        ("inline", fetch_all("review_comments", f"{repo}/pulls/{n}/comments")),
    ]
    for kind, items in conversation:
        for c in items if isinstance(items, list) else []:
            login = (c.get("user") or {}).get("login", "?")
            trusted = login.lower() in maintainers
            when = c.get("created_at") or c.get("submitted_at")
            print(f"  {kind} id={c['id']} by={shown('comment_by', login, SLUG_FIELD)} association={c.get('author_association')} "
                  f"trusted={trusted} at={when} state={c.get('state', '')} len={len(c.get('body') or '')}")
            write_text(trusted, f"{kind}-{c['id']}-{login}.md" if trusted else f"{kind}-{c['id']}.md", c.get("body"))

    linked = sorted({int(x) for x in re.findall(r"#(\d{1,7})\b", (pr["title"] or "") + " " + (pr["body"] or ""))})
    branch_ref = re.findall(r"\b(\d{2,7})\b", pr["head"]["ref"])
    for num in linked + [int(x) for x in branch_ref if int(x) not in linked][:2]:
        issue = fetch(f"issue-{num}", f"{repo}/issues/{num}")
        if isinstance(issue, dict) and "user" in issue:
            login = issue["user"]["login"]
            trusted = login.lower() in maintainers
            print(f"  linked #{num} by={shown('issue_by', login, SLUG_FIELD)} trusted={trusted} state={issue['state']} "
                  f"created={issue['created_at']} is_pr={'pull_request' in issue} comments={issue['comments']}")
            write_text(trusted, f"issue-{num}-{login}.md" if trusted else f"issue-{num}.md",
                       (issue.get("title") or "") + "\n\n" + (issue.get("body") or ""))
            if issue["comments"]:
                comments = fetch_all(f"issue-{num}-comments", f"{repo}/issues/{num}/comments")
                for c in comments if isinstance(comments, list) else []:
                    by = (c.get("user") or {}).get("login", "?")
                    ok = by.lower() in maintainers
                    print(f"    issue comment id={c['id']} by={shown('issue_comment_by', by, SLUG_FIELD)} trusted={ok} len={len(c.get('body') or '')}")
                    name = f"issue-{num}-comment-{c['id']}-{by}.md" if ok else f"issue-{num}-comment-{c['id']}.md"
                    write_text(ok, name, c.get("body"))

    runs = fetch_all("runs", f"{repo}/actions/runs?head_sha={pr['head']['sha']}", key="workflow_runs")
    for r in runs if isinstance(runs, list) else []:
        print(f"  run {shown('run_name', r['name'], NAME_FIELD)} event={r['event']} status={r['status']} conclusion={r['conclusion']} "
              f"created={r['created_at']} attempt={r['run_attempt']}")
    for event in ("pull_request_target", "workflow_run", "issue_comment"):
        privileged = fetch_all(f"runs-{event}", f"{repo}/actions/runs?event={event}", key="workflow_runs", max_pages=3)
        for r in privileged if isinstance(privileged, list) else []:
            numbers = {p.get("number") for p in r.get("pull_requests") or []}
            if n in numbers or r.get("head_branch") == pr["head"]["ref"]:
                print(f"  PRIVILEGED run {shown('run_name', r['name'], NAME_FIELD)} event={event} status={r['status']} "
                      f"conclusion={r['conclusion']} created={r['created_at']} head_sha={r['head_sha'][:12]}")

    user = fetch("user", f"{API}/users/{author}")
    if isinstance(user, dict) and "login" in user:
        print(f"AUTHOR {shown('author', user['login'], SLUG_FIELD)} id={user['id']} type={user['type']} created={user['created_at']} "
              f"(age {days_since(user['created_at'])}d) repos={user['public_repos']} gists={user['public_gists']} "
              f"followers={user['followers']} following={user['following']} "
              f"has_name={bool(user.get('name'))} has_bio={bool(user.get('bio'))} has_blog={bool(user.get('blog'))}")
    repos = fetch_all("user_repos", f"{API}/users/{author}/repos?sort=created")
    if isinstance(repos, list):
        forks = [r for r in repos if r["fork"]]
        recent = [r for r in forks if days_since(r["created_at"]) <= 30]
        print(f"  repos own={len(repos) - len(forks)} forks={len(forks)} forks_last_30d={len(recent)} "
              f"stars_total={sum(r['stargazers_count'] for r in repos)}")
    events = fetch_all("user_events", f"{API}/users/{author}/events/public", max_pages=3)
    if isinstance(events, list) and events:
        kinds = Counter(e["type"] for e in events)
        foreign = sum(1 for e in events if e["repo"]["name"].split("/")[0] != author)
        print(f"  events={len(events)} from={events[-1]['created_at']} to={events[0]['created_at']} "
              f"types={dict(kinds.most_common(6))} on_foreign_repos={foreign}")
    query = urllib.parse.quote(f"type:pr author:{author}")
    search = fetch_all("user_prs", f"{API}/search/issues?q={query}&sort=created", key="items")
    if isinstance(search, list):
        outcome: Counter[str] = Counter()
        per_repo: Counter[str] = Counter()
        for it in search:
            repo_name = it["repository_url"].split("/repos/", 1)[1]
            if repo_name.split("/")[0].lower() == author.lower():
                continue
            per_repo[repo_name] += 1
            merged = (it.get("pull_request") or {}).get("merged_at")
            outcome["merged" if merged else it["state"]] += 1
        top = {shown("foreign_repo", name, SLUG_FIELD): count for name, count in per_repo.most_common(6)}
        print(f"  foreign_prs total={sum(per_repo.values())} outcome={dict(outcome)} repos={len(per_repo)} top={top}")
    print(f"  commit_author_emails_distinct={len(emails)}")
    if truncated:
        print(f"  TRUNCATED lists (more items exist than were read): {', '.join(truncated)}")
    write_text(False, "meta-fields.txt", "\n".join(shown.raw))
    print(f"WROTE {out}/untrusted ({len(list((out / 'untrusted').iterdir()))} files), "
          f"{out}/trusted ({len(list((out / 'trusted').iterdir()))} files)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
