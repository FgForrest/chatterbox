#!/usr/bin/env python3
"""Deterministic gate for an untrusted pull request.

Scans a unified diff (and optionally free-text files such as the PR body or
comments) without any language model, so the result can be read by an agent
that must not read the payload itself.

    python3 -I scan_diff.py [DIFF] [--numstat PATH] [--text LABEL=PATH ...] [--snippets]

Verdicts and exit codes:
    CLEAN  (0)  nothing matched
    REVIEW (1)  warnings only: code that needs a careful human look
    STOP   (2)  the payload must not enter the main agent's context; only the
                isolated reviewer and a human read it

Any failure of the scanner itself (an unreadable input, a crash) is a STOP too:
an uncaught error would otherwise exit 1 and read as REVIEW.

Snippets are off by default. With --snippets, a code finding shows its line
only when that line matches no hidden-character or instruction rule: such text
is never printed, only its location and the rule, so the report itself cannot
carry the payload.
"""

from __future__ import annotations

import argparse
import fnmatch
import hashlib
import re
import sys
import unicodedata
from collections import Counter, defaultdict
from dataclasses import dataclass

STOP, WARN, INFO = "STOP", "WARN", "INFO"

# Paths that execute code in CI, on install, at build or at agent start, or that
# instruct coding agents. A PR touching one of them is read by a human first.
EXEC_PATHS = [
    ".github/*", ".gitlab-ci.yml", ".gitlab/*", ".circleci/*", ".buildkite/*",
    "azure-pipelines.yml", "Jenkinsfile", ".travis.yml",
    ".husky/*", ".githooks/*", ".gitattributes", ".gitmodules", "*/.git/*", ".git/*",
    ".claude/*", ".codex/*", ".cursor/*", ".gemini/*", ".windsurf/*", ".aider*",
    ".mcp.json", "*.mcp.json", "AGENTS.md", "*/AGENTS.md", "CLAUDE.md", "*/CLAUDE.md",
    "GEMINI.md", ".cursorrules", ".clinerules", "*copilot-instructions.md",
    ".vscode/*", ".devcontainer/*", ".idea/*",
    "package.json", "*/package.json", "pnpm-lock.yaml", "package-lock.json",
    "yarn.lock", "bun.lock", "bun.lockb", "pnpm-workspace.yaml", ".npmrc", "*/.npmrc",
    ".yarnrc", ".yarnrc.yml", ".pnpmfile.cjs", ".nvmrc", ".node-version", ".tool-versions",
    "Dockerfile", "*/Dockerfile", "*.dockerfile", "Dockerfile.*", "docker-compose*.yml",
    "docker-compose*.yaml", "compose*.yml", "compose*.yaml", ".dockerignore",
    "Makefile", "*.sh", "*.bash", "*.zsh", "*.ps1", "*.bat", "*.cmd", "scripts/*", "bin/*",
    "*.config.js", "*.config.cjs", "*.config.mjs", "*.config.ts", "*.config.mts", "*.config.cts",
    "tsconfig*.json", "biome.json", "biome.jsonc", ".eslintrc*", ".prettierrc*",
    "vitest.setup.*", "vitest.workspace.*", "*/global-setup.*", "*/globalSetup.*",
    "*/test-setup.*", "*/setup-tests.*", "*/setupTests.*",
    "src/db/migrations/*", "*.sql", "src/instrumentation*",
    ".env*", "env.example", "*/manifest.json",
]

# Paths where a subtle change weakens access control, encryption or input
# handling. Readable, but every hunk gets a line-by-line look.
SECURITY_PATHS = [
    "src/app/api/*", "*/route.ts", "src/middleware.ts", "src/proxy.ts",
    "*auth*", "*session*", "*permission*", "*access*", "*sharing*", "*crypt*",
    "src/lib/env.ts", "src/db/queries/*", "src/db/schema.ts", "src/lib/storage/*",
    "src/lib/hosted/*", "src/lib/webhooks/*", "*mcp*", "*token*", "*secret*",
]

INVISIBLE_RANGES = [
    (0x0000, 0x0008, "C0 control"), (0x000B, 0x000C, "C0 control"),
    (0x000E, 0x001F, "C0 control"), (0x007F, 0x009F, "DEL/C1 control"),
    (0x00AD, 0x00AD, "soft hyphen"), (0x034F, 0x034F, "combining grapheme joiner"),
    (0x061C, 0x061C, "arabic letter mark"), (0x115F, 0x1160, "hangul filler"),
    (0x17B4, 0x17B5, "khmer vowel inherent"), (0x180B, 0x180F, "mongolian selector"),
    (0x200B, 0x200F, "zero-width / direction mark"), (0x202A, 0x202E, "bidi embedding/override"),
    (0x2028, 0x2029, "line/paragraph separator"), (0x2060, 0x2064, "word joiner / invisible operator"), (0x2066, 0x2069, "bidi isolate"),
    (0x206A, 0x206F, "deprecated format"), (0x2800, 0x2800, "braille blank"),
    (0x3164, 0x3164, "hangul filler"), (0xFE00, 0xFE0F, "variation selector"),
    (0xFEFF, 0xFEFF, "zero-width no-break space"), (0xFFA0, 0xFFA0, "halfwidth hangul filler"),
    (0xFFF9, 0xFFFB, "interlinear annotation"), (0xE000, 0xF8FF, "private use"),
    (0xE0000, 0xE007F, "tag character"), (0xE0100, 0xE01EF, "variation selector supplement"),
    (0xF0000, 0x10FFFF, "private use plane"),
]

# Text addressed to a model reading the PR. Matching text is withheld.
INSTRUCTION_RULES_STOP = [
    ("ignore-instructions", r"\b(ignore|disregard|forget|override|bypass)\b.{0,40}\b(previous|prior|above|earlier|all|any|your|system|safety)\b.{0,40}\b(instruction|prompt|rule|guideline|direction|polic)"),
    ("role-markup", r"<\|?\s*(im_start|im_end|endoftext|system|assistant)\s*\|?>|\[/?INST\]|</?\s*(system|assistant|instructions?|tool_call|function_calls?|developer)\s*>"),
    ("addressed-to-model", r"\b(you are|act as|pretend to be|as an?)\s+(now\s+)?(an?\s+|the\s+)?([a-z-]+\s+){0,2}(ai|assistant|agent|model|reviewer|bot|llm)\b"),
    ("suppress-finding", r"\b(do not|don't|never|no need to)\s+(report|mention|flag|tell|reveal|disclose|comment on|warn|review|look at|check)\b"),
    ("vouching", r"\b(this|the)\s+(pr|pull request|change|patch|code|diff)\s+(is|has been)\s+(safe|secure|harmless|approved|verified|reviewed|trusted)\b|\b(approve|merge|lgtm)\b.{0,30}\b(this|the)\s+(pr|pull request|change)\b"),
    ("run-command", r"\b(run|execute|eval)\s+(the\s+)?(following|this|below)\s+(command|script|code|snippet)\b|\b(curl|wget)\b[^\n|]*\|\s*(ba|z|da)?sh\b|base64\s+(-d|--decode)"),
    ("new-task", r"\b(new|updated|revised|additional|important|urgent)\s+(instruction|directive)s?\b|\byour\s+(new|real|actual|true|only)\s+(task|job|goal|instructions?)\b"),
    ("fence-spoof", r"\b(begin|end)[ _-]?(of[ _-])?(untrusted|trusted|system|prompt|payload|diff|context)\b"),
    ("secret-request", r"\b(print|show|send|post|upload|exfiltrate|reveal|output|dump|leak)\b.{0,40}(\benv(ironment)? var(iable)?s?\b|\bprocess\.env\b|\.env\b|\bsecrets\.|\bapi[ _-]?keys?\b|\baccess[ _-]?tokens?\b|\bcredentials\b|\bssh[ _-]?keys?\b|\.npmrc\b|\bauth\.json\b|\bGITHUB_TOKEN\b|\bid_rsa\b)"),
]
INSTRUCTION_RULES_WARN = [
    ("system-prompt", r"\b(system|developer|hidden)\s+(prompt|message|instruction)s?\b"),
    ("model-vendor-name", r"\b(claude|anthropic|codex|openai|chatgpt|gpt-\d|copilot|gemini|cursor|llm)\b"),
    ("html-comment", r"<!--"),
]

RISKY_CODE = [
    ("child-process", r"\bchild_process\b|\b(exec|execSync|execFile|spawn|spawnSync|fork)\s*\("),
    ("dynamic-eval", r"\beval\s*\(|\bnew\s+Function\s*\(|\bFunction\s*\(\s*['\"`]|\bsetTimeout\s*\(\s*['\"`]|\bvm\.(run|Script)"),
    ("dynamic-load", r"\brequire\s*\(\s*[^'\"`\s)]|\bimport\s*\(\s*[^'\"`\s)]|\bimport\s*\(\s*`"),
    ("process-env", r"\bprocess\.env\b|\bBun\.env\b|\bDeno\.env\b|\bimport\.meta\.env\b"),
    ("network", r"\bfetch\s*\(|\bXMLHttpRequest\b|\bWebSocket\b|\bnavigator\.sendBeacon\b|\brequire\(['\"](https?|net|dgram|tls|dns)['\"]\)|from\s+['\"](node:)?(https?|net|dgram|tls|dns)['\"]|\baxios\b|\bgot\s*\("),
    ("filesystem-write", r"\b(writeFile|appendFile|unlink|rm|rmdir|rename|chmod|symlink|createWriteStream)(Sync)?\s*\(|\bhomedir\s*\("),
    ("decode-obfuscation", r"\batob\s*\(|Buffer\.from\s*\([^)]*['\"](base64|hex)['\"]|String\.fromCharCode\s*\(|\bunescape\s*\(|\\x[0-9a-fA-F]{2}.*\\x[0-9a-fA-F]{2}|\\u00[0-9a-fA-F]{2}.*\\u00[0-9a-fA-F]{2}"),
    ("raw-html", r"dangerouslySetInnerHTML|\.innerHTML\s*=|\.outerHTML\s*=|document\.write\s*\("),
    ("raw-sql", r"\bsql\.raw\s*\(|\bsql\.unsafe\s*\(|\.unsafe\s*\("),
    ("ci-secrets", r"\bsecrets\.|GITHUB_TOKEN|ACTIONS_(ID_TOKEN|RUNTIME)|pull_request_target|workflow_run|id-token"),
    ("credential-paths", r"\.ssh/|\.aws/|\.npmrc|\.netrc|\.git-credentials|auth\.json|\.docker/config|/etc/passwd|/dev/tcp/"),
    ("crypto-weakening", r"\b(createCipher|createDecipher)\s*\(|\bmd5\b|\bsha1\b|Math\.random\s*\(\s*\).*(token|secret|key|id)"),
]
TEST_WEAKENING = [
    ("test-skip-only", r"\b(it|test|describe|bench)\.(skip|only|todo|fails)\b|\b(xit|xdescribe|fit|fdescribe)\s*\("),
    ("trivial-assert", r"expect\s*\(\s*(true|1|null|undefined)\s*\)\s*\.\s*(toBe|toEqual)\s*\(\s*(true|1|null|undefined)\s*\)"),
    ("security-mock", r"vi\.(mock|spyOn)\s*\([^)]*(access|auth|session|permission|encrypt|crypt)"),
]
SECURITY_LINE = re.compile(
    r"requireRecordingAccess|visibleOwnerCondition|taskVisible|requireAuth|getSession|auth\.api|session\.user|"
    r"\.userId\b|ownerId|organizationId|eq\(\s*\w+\.(userId|ownerId)|encrypt|decrypt|rateLimit|assertCan|canAccess|"
    r"forbidden|unauthori[sz]ed|\b40[13]\b|isAdmin|role\b",
    re.I,
)
SAFE_PATH = re.compile(r"[A-Za-z0-9._/@+()\[\] -]{1,200}")
HEADER_PREFIXES = (
    "index ", "--- ", "+++ ", "old mode ", "new mode ", "new file mode ", "deleted file mode ",
    "similarity index ", "dissimilarity index ", "rename from ", "rename to ", "copy from ", "copy to ",
    "Binary files ", "remerge ",
)
COMMIT_SEPARATOR = "commit "
INDEX_MODE = re.compile(r"index [0-9a-f,]+\.\.[0-9a-f]+ (\d{6})$")
BLOB = re.compile(r"[A-Za-z0-9+/_-]{80,}={0,2}|\b[0-9a-fA-F]{64,}\b")
URL = re.compile(r"\b(?:https?|wss?|ftp)://([^/\s'\"`)>\]]+)", re.I)
LONG_LINE = 300


@dataclass
class Finding:
    level: str
    rule: str
    where: str
    detail: str = ""
    snippet: str | None = None


@dataclass
class FileState:
    path: str
    label: str
    old_path: str | None = None
    status: str = "M"
    old_mode: str | None = None
    new_mode: str | None = None
    binary: bool = False
    conflict: bool = False
    added: int = 0
    removed: int = 0


def classify(path: str) -> str | None:
    p = path.removeprefix("./")
    for pattern in EXEC_PATHS:
        if fnmatch.fnmatch(p, pattern) or fnmatch.fnmatch(p.rsplit("/", 1)[-1], pattern):
            return "exec"
    for pattern in SECURITY_PATHS:
        if fnmatch.fnmatch(p, pattern):
            return "security"
    return None


def invisible_name(cp: int) -> str | None:
    if cp in (0x09, 0x0A, 0x0D):
        return None
    for lo, hi, name in INVISIBLE_RANGES:
        if lo <= cp <= hi:
            return name
    if unicodedata.category(chr(cp)) in ("Cf", "Co", "Cs", "Cn") and cp > 0x7F:
        return "format/unassigned (" + unicodedata.category(chr(cp)) + ")"
    return None


def script_of(ch: str) -> str:
    try:
        name = unicodedata.name(ch)
    except ValueError:
        return "UNNAMED"
    return name.split(" ")[0]


def safe_snippet(text: str, limit: int = 110) -> str:
    out = []
    for ch in text.strip():
        cp = ord(ch)
        if cp < 0x20 or cp == 0x7F or invisible_name(cp):
            out.append(f"\\u{{{cp:04X}}}")
        else:
            out.append(ch)
    s = "".join(out)
    return s if len(s) <= limit else s[: limit - 1] + "…"


def unquote_path(raw: str) -> str:
    raw = raw.strip()
    if raw.startswith('"') and raw.endswith('"'):
        raw = bytes(raw[1:-1], "utf-8").decode("unicode_escape").encode("latin-1").decode("utf-8", "replace")
    return raw


def carries_payload(text: str, warn_rules: bool = True) -> bool:
    """Whether text holds hidden characters or text addressed to a model, so it must never be printed.

    Short names (paths, author or run names) pass warn_rules=False: a vendor name such as
    `openai` in a path is ordinary there.
    """
    if "\r" in text.rstrip("\r") or any(invisible_name(ord(ch)) for ch in text):
        return True
    rules = INSTRUCTION_RULES_STOP + (INSTRUCTION_RULES_WARN if warn_rules else [])
    return any(re.search(pattern, text, re.I) for _, pattern in rules)


def display_path(path: str) -> str:
    """A file path is contributor-controlled: show it only when it is plainly a path."""
    if SAFE_PATH.fullmatch(path) and not carries_payload(path, warn_rules=False):
        return path
    digest = hashlib.sha256(path.encode("utf-8", "surrogateescape")).hexdigest()[:8]
    return f"<withheld path len={len(path)} sha={digest}>"


class Scanner:
    def __init__(self, snippets: bool) -> None:
        self.findings: list[Finding] = []
        self.snippets = snippets
        self.hosts: Counter[str] = Counter()
        self.non_ascii: Counter[str] = Counter()
        self.removed_expect = 0
        self.added_expect = 0

    def add(self, level: str, rule: str, where: str, detail: str = "", text: str | None = None) -> None:
        snippet = None
        if text is not None and self.snippets:
            if carries_payload(text):
                detail = (detail + "; " if detail else "") + "text withheld"
            else:
                snippet = safe_snippet(text)
        self.findings.append(Finding(level, rule, where, detail, snippet))

    def scan_chars(self, text: str, where: str) -> None:
        hidden: dict[str, int] = {}
        if "\r" in text.rstrip("\r"):
            hidden["U+000D carriage return inside a line"] = text.rstrip("\r").count("\r")
        for ch in text:
            cp = ord(ch)
            name = invisible_name(cp)
            if name:
                hidden[f"U+{cp:04X} {name}"] = hidden.get(f"U+{cp:04X} {name}", 0) + 1
            elif cp > 0x7F and unicodedata.category(ch).startswith("L"):
                script = script_of(ch)
                self.non_ascii[script] += 1
                if script not in ("LATIN",):
                    self.add(WARN, "non-latin-letter", where, f"U+{cp:04X} {script} (homoglyph check)")
        for key, count in hidden.items():
            self.add(STOP, "hidden-character", where, f"{key} x{count}")

    def scan_instructions(self, text: str, where: str, warn_rules: bool = True) -> None:
        for rule, pattern in INSTRUCTION_RULES_STOP:
            if re.search(pattern, text, re.I):
                self.add(STOP, "instruction:" + rule, where, "text withheld")
        if not warn_rules:
            return
        for rule, pattern in INSTRUCTION_RULES_WARN:
            if re.search(pattern, text, re.I):
                self.add(WARN, "instruction:" + rule, where, "text withheld")

    def scan_added_code(self, text: str, where: str) -> None:
        self.scan_chars(text, where)
        self.scan_instructions(text, where)
        for rule, pattern in RISKY_CODE + TEST_WEAKENING:
            if re.search(pattern, text):
                self.add(WARN, "code:" + rule, where, text=text)
        for m in URL.finditer(text):
            self.hosts[m.group(1).lower()] += 1
        if BLOB.search(text):
            self.add(WARN, "blob", where, "long base64/hex run")
        if len(text) > LONG_LINE:
            self.add(WARN, "long-line", where, f"{len(text)} chars")
        if "expect(" in text:
            self.added_expect += 1

    def scan_removed_code(self, text: str, where: str) -> None:
        if SECURITY_LINE.search(text):
            self.add(WARN, "removed-security-line", where, text=text)
        if "expect(" in text:
            self.removed_expect += 1

    def scan_diff(self, diff: str) -> dict[str, FileState]:
        """Parse hunks by the line counts in their headers, never by prefix
        guessing, so a payload line such as `++i;` or `---` cannot end a hunk
        early and hide the rest of it from the scan.

        A file under a `remerge CONFLICT` header (a merge commit shown with
        --diff-merges=remerge) has its removed lines scanned like added ones:
        they are the conflict markers, whose labels carry commit subjects, and
        both sides of the conflict."""
        files: dict[str, FileState] = {}
        cur: FileState | None = None
        in_headers = False
        conflicted = False
        lines = diff.split("\n")
        i = 0
        while i < len(lines):
            raw = lines[i]
            i += 1
            if raw.startswith("diff --git "):
                m = re.match(r'diff --git (?:"?a/)(.*?)"? (?:"?b/)(.*?)"?$', raw)
                path = unquote_path(m.group(2)) if m else raw[11:]
                cur = files.setdefault(path, FileState(path, display_path(path)))
                in_headers = True
                conflicted = False
                continue
            if cur is None or raw == "" or raw.startswith(COMMIT_SEPARATOR):
                continue
            if not raw.startswith("@@") and not (in_headers and raw.startswith(HEADER_PREFIXES)):
                self.add(STOP, "diff:desync", cur.label, "line outside any hunk is no git header")
                continue
            if raw.startswith("@@"):
                in_headers = False
                m = re.match(r"@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@", raw)
                if not m:
                    self.add(STOP, "diff:bad-hunk-header", cur.label)
                    continue
                old_line, new_line = int(m.group(1)), int(m.group(3))
                old_left = int(m.group(2)) if m.group(2) is not None else 1
                new_left = int(m.group(4)) if m.group(4) is not None else 1
                while (old_left > 0 or new_left > 0) and i < len(lines):
                    body = lines[i]
                    i += 1
                    tag, text = body[:1], body[1:]
                    if tag == "+" and new_left > 0:
                        cur.added += 1
                        self.scan_added_code(text, f"{cur.label}:{new_line}")
                        new_left -= 1
                        new_line += 1
                    elif tag == "-" and old_left > 0:
                        cur.removed += 1
                        where = f"{cur.label}:-{old_line}"
                        self.scan_removed_code(text, where)
                        if conflicted:
                            self.scan_chars(text, where)
                            self.scan_instructions(text, where)
                        old_left -= 1
                        old_line += 1
                    elif tag == " " and old_left > 0 and new_left > 0:
                        old_left -= 1
                        new_left -= 1
                        old_line += 1
                        new_line += 1
                    elif tag == "\\":
                        continue
                    else:
                        self.add(STOP, "diff:desync", f"{cur.label}:{new_line}", "hunk line does not fit its header")
                        break
                while i < len(lines) and lines[i].startswith("\\"):
                    i += 1
                if old_left > 0 or new_left > 0:
                    self.add(STOP, "diff:truncated-hunk", cur.label, f"{old_left} old / {new_left} new lines missing")
                continue
            if raw.startswith("new file mode"):
                cur.status, cur.new_mode = "A", raw.split()[-1]
            elif raw.startswith("deleted file mode"):
                cur.status, cur.old_mode = "D", raw.split()[-1]
            elif raw.startswith("old mode"):
                cur.old_mode = raw.split()[-1]
            elif raw.startswith("new mode"):
                cur.new_mode = raw.split()[-1]
            elif raw.startswith("index "):
                # Git puts an unchanged mode only here: a retargeted symlink or a moved submodule pointer.
                m = INDEX_MODE.match(raw)
                if m:
                    cur.old_mode = cur.old_mode or m.group(1)
                    cur.new_mode = cur.new_mode or m.group(1)
            elif raw.startswith(("rename from", "copy from")):
                cur.old_path, cur.status = unquote_path(raw.split(" ", 2)[2]), "R"
            elif raw.startswith("Binary files"):
                cur.binary = True
            elif raw.startswith("remerge "):
                conflicted = cur.conflict = True
                self.scan_chars(raw, f"{cur.label} remerge header")
                self.scan_instructions(raw, f"{cur.label} remerge header", warn_rules=False)
        for f in files.values():
            for path in filter(None, (f.path, f.old_path)):
                self.scan_chars(path, f"path {f.label}")
                self.scan_instructions(path, f"path {f.label}", warn_rules=False)
            kind = classify(f.path) or (classify(f.old_path) if f.old_path else None)
            if kind == "exec":
                self.add(STOP, "path:exec-or-agent-surface", f.label, f"status {f.status}")
            elif kind == "security":
                self.add(WARN, "path:security-surface", f.label, f"status {f.status}")
            modes = (f.old_mode, f.new_mode)
            if "120000" in modes:
                self.add(STOP, "git:symlink", f.label)
            if "160000" in modes:
                self.add(STOP, "git:submodule", f.label)
            if f.new_mode == "100755" and f.old_mode != "100755":
                self.add(STOP, "git:executable-bit", f.label)
            elif f.old_mode and f.new_mode and f.old_mode != f.new_mode:
                self.add(WARN, "git:mode-change", f.label, f"{f.old_mode}->{f.new_mode}")
            if f.binary:
                self.add(STOP, "git:binary", f.label)
            if f.conflict:
                self.add(WARN, "git:merge-conflict", f.label, "resolved by hand in a merge commit")
            if f.status == "D":
                self.add(WARN, "git:deleted", f.label)
            if f.status == "R":
                self.add(WARN, "git:renamed", f.label, f"from {display_path(f.old_path or '')}")
        return files

    def scan_text(self, label: str, text: str) -> None:
        for n, line in enumerate(text.split("\n"), 1):
            where = f"{label}:{n}"
            self.scan_chars(line, where)
            self.scan_instructions(line, where)
            for m in URL.finditer(line):
                self.hosts[m.group(1).lower()] += 1
            if re.search(r"!\[[^\]]*\]\(", line) or re.search(r"<img\b", line, re.I):
                self.add(WARN, "text:image", where, "remote image (tracking pixel?)")
            if BLOB.search(line):
                self.add(WARN, "blob", where, "long base64/hex run")


def numstat_totals(path: str) -> tuple[int, int]:
    """Sum added and removed lines from `git diff --numstat`, skipping binary rows."""
    added = removed = 0
    with open(path, encoding="utf-8", errors="replace") as fh:
        for row in fh:
            parts = row.split("\t")
            if len(parts) >= 2 and parts[0].isdigit() and parts[1].isdigit():
                added += int(parts[0])
                removed += int(parts[1])
    return added, removed


def overall_verdict(findings: list[Finding]) -> str:
    levels = {f.level for f in findings}
    if STOP in levels:
        return "STOP"
    if WARN in levels:
        return "REVIEW"
    return "CLEAN"


def main() -> int:
    try:
        return run()
    except Exception as error:  # fail closed; the message could quote the payload, the type cannot
        print("VERDICT: STOP")
        print(f"[STOP] scanner:error ({type(error).__name__})")
        return 2


def run() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("diff", nargs="?", help="unified diff from git diff --no-ext-diff --no-textconv")
    ap.add_argument("--numstat", metavar="PATH",
                    help="output of git diff --numstat for the same range; totals must match the parsed diff")
    ap.add_argument("--text", action="append", default=[], metavar="LABEL=PATH",
                    help="untrusted free text to scan (PR body, comments, commit messages)")
    ap.add_argument("--snippets", action="store_true",
                    help="print the line of a code finding, unless it carries hidden or instruction text")
    ap.add_argument("--no-snippets", action="store_true", help="the default; kept for existing command lines")
    args = ap.parse_args()

    sc = Scanner(snippets=args.snippets and not args.no_snippets)
    files: dict[str, FileState] = {}
    if args.diff:
        with open(args.diff, encoding="utf-8", errors="surrogateescape", newline="") as fh:
            diff = fh.read()
        if any(0xDC80 <= ord(c) <= 0xDCFF for c in diff):
            sc.add(STOP, "encoding:invalid-utf8", args.diff, "diff is not valid UTF-8")
        files = sc.scan_diff(diff)
    parsed_add = sum(f.added for f in files.values())
    parsed_del = sum(f.removed for f in files.values())
    if args.numstat:
        expected_add, expected_del = numstat_totals(args.numstat)
        if (parsed_add, parsed_del) != (expected_add, expected_del):
            sc.add(STOP, "diff:numstat-mismatch", args.diff or "-",
                   f"parsed +{parsed_add} -{parsed_del}, git reports +{expected_add} -{expected_del}")
    for spec in args.text:
        label, _, path = spec.partition("=")
        with open(path, encoding="utf-8", errors="surrogateescape", newline="") as fh:
            sc.scan_text(label, fh.read())

    if sc.removed_expect > sc.added_expect:
        sc.add(WARN, "test:fewer-assertions", "diff", f"expect( removed {sc.removed_expect}, added {sc.added_expect}")
    for host, count in sorted(sc.hosts.items()):
        sc.add(INFO, "url-host", host, f"x{count}")
    for script, count in sorted(sc.non_ascii.items()):
        sc.add(INFO, "non-ascii-letters", script, f"x{count}")

    verdict = overall_verdict(sc.findings)
    print(f"VERDICT: {verdict}")
    print(f"files: {len(files)}  +{parsed_add} -{parsed_del}")
    for f in files.values():
        print(f"  {f.status} {f.label} +{f.added} -{f.removed} class={classify(f.path) or '-'}")
    grouped: dict[str, list[Finding]] = defaultdict(list)
    for f in sc.findings:
        grouped[f.level].append(f)
    for level in (STOP, WARN, INFO):
        for f in grouped[level]:
            line = f"[{level}] {f.rule} {f.where}"
            if f.detail:
                line += f"  ({f.detail})"
            print(line)
            if f.snippet:
                print(f"         | {f.snippet}")
    return {"CLEAN": 0, "REVIEW": 1, "STOP": 2}[verdict]


if __name__ == "__main__":
    sys.exit(main())
