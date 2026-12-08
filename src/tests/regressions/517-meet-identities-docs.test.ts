import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("keeps the existing Czech backup-guide link on the encryption heading", () => {
    const guide = readFileSync(
        new URL(
            "../../../content/docs/guides/backup-and-restore.cs-CZ.mdx",
            import.meta.url,
        ),
        "utf8",
    );
    expect(guide).toMatch(
        /<span id="whats-encrypted-vs-whats-plaintext" \/>\s+## Co je šifrované a co v otevřeném textu/,
    );
});
