import { readdirSync, readFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const gatedDir = resolve("src/app/(hosted)/admin/(gated)");
const pages = readdirSync(gatedDir, { encoding: "utf8", recursive: true })
    .filter((path) => basename(path) === "page.tsx")
    .sort();

describe("hosted admin page entry points", () => {
    it("finds the gated admin pages", () => {
        expect(pages.length).toBeGreaterThanOrEqual(12);
    });

    it.each(pages)("%s awaits the admin gate before any work", (path) => {
        const source = ts.createSourceFile(
            path,
            readFileSync(resolve(gatedDir, path), "utf8"),
            ts.ScriptTarget.Latest,
        );
        const guardImport = source.statements
            .filter(ts.isImportDeclaration)
            .find(
                ({ moduleSpecifier }) =>
                    ts.isStringLiteral(moduleSpecifier) &&
                    moduleSpecifier.text === "@/lib/hosted/admin/guard",
            );
        const bindings = guardImport?.importClause?.namedBindings;
        expect(
            bindings &&
                ts.isNamedImports(bindings) &&
                bindings.elements.some(
                    (element) =>
                        !element.propertyName &&
                        element.name.text === "requireAdminPage",
                ),
        ).toBe(true);

        const page = source.statements
            .filter(ts.isFunctionDeclaration)
            .find((declaration) =>
                declaration.modifiers?.some(
                    (modifier) =>
                        modifier.kind === ts.SyntaxKind.DefaultKeyword,
                ),
            );
        expect(page?.body?.statements[0]?.getText(source)).toMatch(
            /^await requireAdminPage\(\);?$/,
        );
    });
});
