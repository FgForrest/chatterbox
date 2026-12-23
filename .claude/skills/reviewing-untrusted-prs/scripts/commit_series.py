#!/usr/bin/env python3
"""Write the commit series of an untrusted pull request for the gate.

    python3 -I commit_series.py --repo DIR --base origin/dev --head refs/untrusted/pr-N --out FILE

The series holds every commit the PR adds on top of the base (base..head),
oldest first, one `git show` each, so something added in one commit and removed
in a later one is still scanned. A merge commit appears only as its remerge
diff: what it changes beyond an automatic merge of its parents (a conflict
resolution or a hand edit). A contributor who merges the base branch into the
PR therefore brings none of the base's own changes into the scan, and nothing
they add inside the merge escapes it.

Why not one `git log -p`: with --diff-merges=first-parent a merge of the base
shows the whole base delta, and with --diff-merges=remerge plus --reverse git
reports every file of the merged branch as an add/add conflict.

Git skips the remerge diff of an octopus merge (more than two parents), so such
a commit is a STOP: the series is written, the exit code is 2.

Exit codes: 0 written, 2 written but a commit needs a human, 1 git failed or
the range holds no commit (nothing written: an empty series would scan CLEAN).
"""

from __future__ import annotations

import argparse
import os
import subprocess
import sys
from pathlib import Path


class GitError(Exception):
    pass


def git(repo: str, *args: str) -> bytes:
    result = subprocess.run(["git", "-C", repo, "-c", "core.hooksPath=/dev/null", *args], capture_output=True)
    if result.returncode != 0:
        raise GitError(f"git {args[0]} exited {result.returncode}: "
                       f"{result.stderr.decode('utf-8', 'replace').strip()[:300]}")
    return result.stdout


def show(repo: str, sha: str) -> bytes:
    return git(repo, "show", "-p", "--format=commit %H", "--no-ext-diff", "--no-textconv", "--no-color",
               "--src-prefix=a/", "--dst-prefix=b/", "--diff-merges=remerge", sha)


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--repo", required=True)
    ap.add_argument("--base", required=True, help="current base branch, e.g. origin/dev")
    ap.add_argument("--head", required=True, help="quarantine ref of the PR head")
    ap.add_argument("--out", required=True)
    args = ap.parse_args()

    out = Path(args.out)
    chunks: list[bytes] = []
    needs_human = False
    merges = 0
    try:
        rows = git(args.repo, "rev-list", "--reverse", "--parents", f"{args.base}..{args.head}").decode("ascii")
        commits = [row.split() for row in rows.splitlines() if row.strip()]
        if not commits:
            raise GitError(f"no commit in {args.base}..{args.head}: check both refs")
        for sha, *parents in commits:
            patch = show(args.repo, sha)
            chunks.append(patch if patch.endswith(b"\n") else patch + b"\n")
            if len(parents) > 2:
                needs_human = True
                print(f"STOP octopus merge {sha[:12]} parents={len(parents)}: git shows no remerge diff for it, "
                      "a human reads it")
            elif len(parents) == 2:
                merges += 1
                body = [line for line in patch.split(b"\n")[1:] if line.strip()]
                print(f"merge {sha[:12]} parents=2 remerge-lines={len(body)}"
                      + (" (clean: nothing beyond the automatic merge)" if not body else ""))
    except GitError as error:
        print(f"ERROR {error}", file=sys.stderr)
        return 1

    tmp = out.with_name(out.name + ".tmp")
    tmp.write_bytes(b"".join(chunks))
    os.replace(tmp, out)
    print(f"commits {len(commits)} merges {merges} -> {out}")
    return 2 if needs_human else 0


if __name__ == "__main__":
    sys.exit(main())
