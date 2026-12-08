import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("documents the tasks-only resolver's Organization assignee mode", () => {
    const resolver = readFileSync("src/lib/mcp/resolve.ts", "utf8");
    const signature = resolver.indexOf("export async function resolveTarget");
    const jsdoc = resolver.slice(
        resolver.lastIndexOf("/**", signature),
        signature,
    );
    expect(jsdoc).toMatch(
        /any Organization person when `organizationAssignees`/,
    );
});

it("describes the survivor order and loss of access in MCP and both guides", () => {
    const english = [
        "src/lib/mcp/tools/tasks.ts",
        "content/docs/self-hosting/mcp.mdx",
        "content/docs/user-guide/summaries-and-tasks.md",
    ].map((file) => readFileSync(file, "utf8"));
    for (const text of english) {
        expect(text).toContain("Organization-shared item task");
        expect(text).toMatch(/lose access|lose it/);
    }
    for (const file of [
        "content/docs/self-hosting/mcp.cs-CZ.mdx",
        "content/docs/user-guide/summaries-and-tasks.cs-CZ.md",
    ]) {
        expect(readFileSync(file, "utf8")).toContain("přijdou o přístup");
    }
});

it("runs summary route tests with the real lookup hash module", () => {
    for (const file of [
        "src/tests/summary-route.test.ts",
        "src/tests/summary/summary-stream-route.test.ts",
    ]) {
        expect(readFileSync(file, "utf8")).not.toContain(
            'vi.mock("@/lib/knowledge/lookup-hash"',
        );
    }
});

it("keeps the complete environment available to summary routes", () => {
    for (const file of [
        "src/tests/summary-route.test.ts",
        "src/tests/summary/summary-stream-route.test.ts",
    ]) {
        expect(readFileSync(file, "utf8")).not.toMatch(
            /vi\.mock\("@\/lib\/env", \(\) =>/,
        );
    }
});

it("asks users to confirm who gains or loses access to a merged task", () => {
    const english = readFileSync("messages/en.json", "utf8");
    const czech = readFileSync("messages/cs-CZ.json", "utf8");
    expect
        .soft(english)
        .toContain(
            "Confirm who will gain or lose access to the task when you merge.",
        );
    expect(czech).toContain(
        "Potvrďte, kdo sloučením získá nebo ztratí přístup k úkolu.",
    );
});
