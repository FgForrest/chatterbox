#!/usr/bin/env python3
"""Collect facts about an untrusted pull request and its author, fields only.

    python3 -I pr_facts.py OWNER/REPO NUMBER --out DIR [--maintainer LOGIN ...]

Prints metadata (numbers, dates, logins, states) and never prints free text.
Free text is written to files for the scanner and the isolated reviewer:

    DIR/raw/*.json             untrusted API responses
    DIR/untrusted/*.txt|md     PR title and body, comments and reviews by anyone
                               who is not a --maintainer, commit messages
    DIR/trusted/*.md           comments and linked issues by a --maintainer

Pass maintainers explicitly: author_association hides private organization
membership (a maintainer can show up as CONTRIBUTOR), so it is no trust signal.
Uses GITHUB_TOKEN from the environment when set, else anonymous (60 calls/h).
"""

from __future__ import annotations

import argparse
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


def s(value: object, limit: int = 60) -> str:
    return repr(value)[:limit]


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

    def write_text(trusted: bool, name: str, text: str | None) -> None:
        folder = "trusted" if trusted else "untrusted"
        (out / folder / name).write_text(text or "")

    pr = fetch("pr", f"{repo}/pulls/{n}")
    if not isinstance(pr, dict) or "_error" in pr:
        print("cannot read the PR:", pr)
        return 1
    author = pr["user"]["login"]
    head_repo = (pr["head"].get("repo") or {}).get("full_name")
    print(f"PR #{n} state={pr['state']} draft={pr['draft']} base={pr['base']['ref']} "
          f"head_repo={s(head_repo)} head_sha={pr['head']['sha']}")
    print(f"  author={author} association={pr['author_association']} maintainer={author.lower() in maintainers} "
          f"fork={head_repo != args.repo} maintainer_can_modify={pr.get('maintainer_can_modify')}")
    print(f"  created={pr['created_at']} updated={pr['updated_at']} commits={pr['commits']} "
          f"+{pr['additions']} -{pr['deletions']} files={pr['changed_files']} "
          f"title_len={len(pr['title'])} body_len={len(pr['body'] or '')}")
    write_text(False, "pr-title.txt", pr["title"])
    write_text(False, "pr-body.md", pr["body"])

    files = fetch("files", f"{repo}/pulls/{n}/files?per_page=100")
    for f in files if isinstance(files, list) else []:
        print(f"  file {s(f['filename'], 120)} {f['status']} +{f['additions']} -{f['deletions']}"
              f"{' prev=' + s(f.get('previous_filename')) if f.get('previous_filename') else ''}"
              f"{'' if 'patch' in f else ' NO-PATCH(binary or too large)'}")

    commits = fetch("commits", f"{repo}/pulls/{n}/commits?per_page=100")
    emails: Counter[str] = Counter()
    for c in commits if isinstance(commits, list) else []:
        cm = c["commit"]
        emails[cm["author"]["email"]] += 1
        print(f"  commit {c['sha'][:12]} parents={len(c['parents'])} author={s(cm['author']['name'], 40)} "
              f"<{s(cm['author']['email'], 60)}> {cm['author']['date']} committer={s(cm['committer']['name'], 40)} "
              f"gh_author={(c.get('author') or {}).get('login')} verified={cm['verification']['verified']} "
              f"({cm['verification']['reason']}) msg_len={len(cm['message'])}")
        write_text(False, f"commit-{c['sha'][:12]}.txt", cm["message"])

    conversation = [
        ("comment", fetch("issue_comments", f"{repo}/issues/{n}/comments?per_page=100")),
        ("review", fetch("reviews", f"{repo}/pulls/{n}/reviews?per_page=100")),
        ("inline", fetch("review_comments", f"{repo}/pulls/{n}/comments?per_page=100")),
    ]
    for kind, items in conversation:
        for c in items if isinstance(items, list) else []:
            login = (c.get("user") or {}).get("login", "?")
            trusted = login.lower() in maintainers
            when = c.get("created_at") or c.get("submitted_at")
            print(f"  {kind} id={c['id']} by={login} association={c.get('author_association')} "
                  f"trusted={trusted} at={when} state={c.get('state', '')} len={len(c.get('body') or '')}")
            write_text(trusted, f"{kind}-{c['id']}-{login}.md", c.get("body"))

    linked = sorted({int(x) for x in re.findall(r"#(\d{1,7})\b", (pr["title"] or "") + " " + (pr["body"] or ""))})
    branch_ref = re.findall(r"\b(\d{2,7})\b", pr["head"]["ref"])
    for num in linked + [int(x) for x in branch_ref if int(x) not in linked][:2]:
        issue = fetch(f"issue-{num}", f"{repo}/issues/{num}")
        if isinstance(issue, dict) and "user" in issue:
            login = issue["user"]["login"]
            trusted = login.lower() in maintainers
            print(f"  linked #{num} by={login} trusted={trusted} state={issue['state']} "
                  f"created={issue['created_at']} is_pr={'pull_request' in issue} comments={issue['comments']}")
            write_text(trusted, f"issue-{num}-{login}.md", (issue.get("title") or "") + "\n\n" + (issue.get("body") or ""))
            if issue["comments"]:
                comments = fetch(f"issue-{num}-comments", f"{repo}/issues/{num}/comments?per_page=100")
                for c in comments if isinstance(comments, list) else []:
                    by = (c.get("user") or {}).get("login", "?")
                    ok = by.lower() in maintainers
                    print(f"    issue comment id={c['id']} by={by} trusted={ok} len={len(c.get('body') or '')}")
                    write_text(ok, f"issue-{num}-comment-{c['id']}-{by}.md", c.get("body"))

    runs = fetch("runs", f"{repo}/actions/runs?head_sha={pr['head']['sha']}&per_page=50")
    for r in (runs.get("workflow_runs", []) if isinstance(runs, dict) else []):
        print(f"  run {s(r['name'], 40)} event={r['event']} status={r['status']} conclusion={r['conclusion']} "
              f"created={r['created_at']} attempt={r['run_attempt']}")
    for event in ("pull_request_target", "workflow_run", "issue_comment"):
        privileged = fetch(f"runs-{event}", f"{repo}/actions/runs?event={event}&per_page=100")
        for r in (privileged.get("workflow_runs", []) if isinstance(privileged, dict) else []):
            numbers = {p.get("number") for p in r.get("pull_requests") or []}
            if n in numbers or r.get("head_branch") == pr["head"]["ref"]:
                print(f"  PRIVILEGED run {s(r['name'], 40)} event={event} status={r['status']} "
                      f"conclusion={r['conclusion']} created={r['created_at']} head_sha={r['head_sha'][:12]}")

    user = fetch("user", f"{API}/users/{author}")
    if isinstance(user, dict) and "login" in user:
        print(f"AUTHOR {user['login']} id={user['id']} type={user['type']} created={user['created_at']} "
              f"(age {days_since(user['created_at'])}d) repos={user['public_repos']} gists={user['public_gists']} "
              f"followers={user['followers']} following={user['following']} "
              f"has_name={bool(user.get('name'))} has_bio={bool(user.get('bio'))} has_blog={bool(user.get('blog'))}")
    repos = fetch("user_repos", f"{API}/users/{author}/repos?per_page=100&sort=created")
    if isinstance(repos, list):
        forks = [r for r in repos if r["fork"]]
        recent = [r for r in forks if days_since(r["created_at"]) <= 30]
        print(f"  repos own={len(repos) - len(forks)} forks={len(forks)} forks_last_30d={len(recent)} "
              f"stars_total={sum(r['stargazers_count'] for r in repos)}")
    events = fetch("user_events", f"{API}/users/{author}/events/public?per_page=100")
    if isinstance(events, list) and events:
        kinds = Counter(e["type"] for e in events)
        foreign = sum(1 for e in events if e["repo"]["name"].split("/")[0] != author)
        print(f"  events={len(events)} from={events[-1]['created_at']} to={events[0]['created_at']} "
              f"types={dict(kinds.most_common(6))} on_foreign_repos={foreign}")
    query = urllib.parse.quote(f"type:pr author:{author}")
    search = fetch("user_prs", f"{API}/search/issues?q={query}&per_page=100&sort=created")
    if isinstance(search, dict) and "items" in search:
        outcome: Counter[str] = Counter()
        per_repo: Counter[str] = Counter()
        for it in search["items"]:
            repo_name = it["repository_url"].split("/repos/", 1)[1]
            if repo_name.split("/")[0].lower() == author.lower():
                continue
            per_repo[repo_name] += 1
            merged = (it.get("pull_request") or {}).get("merged_at")
            outcome["merged" if merged else it["state"]] += 1
        print(f"  foreign_prs total={sum(per_repo.values())} outcome={dict(outcome)} repos={len(per_repo)} "
              f"top={dict(per_repo.most_common(6))}")
    print(f"  commit_author_emails_distinct={len(emails)}")
    print(f"WROTE {out}/untrusted ({len(list((out / 'untrusted').iterdir()))} files), "
          f"{out}/trusted ({len(list((out / 'trusted').iterdir()))} files)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
