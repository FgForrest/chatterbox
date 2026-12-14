import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { findModuleUses, type ModuleUses } from "./factory-uses";

const root = process.cwd();
const FACTORY = "src/lib/storage/factory.ts";
const BACKENDS = [
    "src/lib/storage/local-storage.ts",
    "src/lib/storage/s3-storage.ts",
];
const WATCHED = [
    "createMediaStorage",
    "createPlainStorage",
    "LocalStorage",
    "S3Storage",
    "createStorageProvider",
    "createUserStorageProvider",
];

/** Every module that uses `createPlainStorage()`, how often, and why its bytes must stay exactly as written. */
const PLAIN_STORAGE_USES: Record<string, { references: number; why: string }> =
    {
        "src/lib/mail/raw-storage.ts": {
            references: 3,
            why: "raw mail is sealed with encryptBuffer (RFE1)",
        },
        "src/lib/export/worker.ts": {
            references: 1,
            why: "the backup reads raw mail as stored",
        },
        "scripts/mail-segmentation-diff.ts": {
            references: 1,
            why: "checks raw mail objects",
        },
        "src/lib/export/document-sidecars.ts": {
            references: 1,
            why: "Markdown sidecars are an export the user reads",
        },
        "src/lib/recordings/reconcile-storage.ts": {
            references: 1,
            why: "a rename copies audio and sidecars byte for byte",
        },
        "src/lib/recording-sessions/screenshot-upload.ts": {
            references: 1,
            why: "screenshots are sealed with encryptBuffer and their own AAD",
        },
        "src/lib/recording-sessions/screenshot-storage.ts": {
            references: 1,
            why: "screenshots are sealed with encryptBuffer and their own AAD",
        },
        "src/lib/jobs/storage-deletion-sweep.ts": {
            references: 1,
            why: "deletes screenshot objects recorded in storage_deletions",
        },
        "src/app/api/v1/recordings/[id]/audio/route.ts": {
            references: 1,
            why: "presigned S3 redirect until the audio handoff URL replaces it",
        },
        "src/lib/hosted/transcription/mynah.ts": {
            references: 1,
            why: "presigned URL for Mynah until the audio handoff URL replaces it",
        },
    };

/** Modules that read or write recording media and must get the media store. */
const MEDIA_STORAGE_CALLERS = [
    "src/app/api/recordings/[id]/audio/route.ts",
    "src/app/api/recordings/[id]/peaks/route.ts",
    "src/app/api/v1/recordings/[id]/audio/route.ts",
    "src/app/api/recordings/upload/route.ts",
    "src/app/api/v1/recording-sessions/[id]/chunks/[index]/route.ts",
    "src/lib/transcription/transcribe-recording.ts",
    "src/lib/recordings/cut-job-handler.ts",
    "src/lib/recordings/erase.ts",
    "src/lib/recording-sessions/finalize-job-handler.ts",
    "src/lib/uploads/video-extraction-job-handler.ts",
    "src/lib/export/worker.ts",
    "src/lib/folder-exports/execution.ts",
    "src/lib/sync/sync-recordings.ts",
];

function sourceFiles(directory: string): string[] {
    return readdirSync(join(root, directory), { withFileTypes: true }).flatMap(
        (entry) => {
            const path = `${directory}/${entry.name}`;
            if (entry.isDirectory())
                return path === "src/tests" ? [] : sourceFiles(path);
            return /\.(c|m)?(t|j)sx?$/.test(entry.name) ? [path] : [];
        },
    );
}

const uses = new Map<string, ModuleUses>(
    [...sourceFiles("src"), ...sourceFiles("scripts")]
        .filter((file) => file !== FACTORY && !BACKENDS.includes(file))
        .map((file) => [
            file,
            findModuleUses(
                file,
                readFileSync(join(root, file), "utf8"),
                [FACTORY, ...BACKENDS],
                WATCHED,
            ),
        ]),
);

function referencing(name: string): Record<string, number> {
    return Object.fromEntries(
        [...uses]
            .filter(([, use]) => use.references[name])
            .map(([file, use]) => [file, use.references[name]]),
    );
}

describe("storage factory uses", () => {
    it("lets only the allowlisted modules use the plain store, as often as listed", () => {
        expect(referencing("createPlainStorage")).toEqual(
            Object.fromEntries(
                Object.entries(PLAIN_STORAGE_USES).map(([file, use]) => [
                    file,
                    use.references,
                ]),
            ),
        );
    });

    it("gives every recording media path the media store", () => {
        const media = referencing("createMediaStorage");
        for (const file of MEDIA_STORAGE_CALLERS)
            expect(media[file] ?? 0).toBeGreaterThan(0);
    });

    it("keeps the storage backends and the removed factories out of feature code", () => {
        for (const name of [
            "LocalStorage",
            "S3Storage",
            "createStorageProvider",
            "createUserStorageProvider",
        ])
            expect([name, referencing(name)]).toEqual([name, {}]);
    });

    it("lets no module re-export the factory or load it at run time", () => {
        for (const [file, use] of uses) {
            expect([file, use.reexports, use.dynamicImport]).toEqual([
                file,
                [],
                false,
            ]);
        }
    });

    it("imports the factory and the backends by name outside the plain store allowlist", () => {
        for (const [file, use] of uses) {
            if (file in PLAIN_STORAGE_USES) continue;
            expect([file, use.namespaceImports, use.elementAccesses]).toEqual([
                file,
                0,
                0,
            ]);
        }
    });

    it("leaves no use of a watched module it cannot resolve", () => {
        for (const [file, use] of uses)
            expect([file, use.unresolved]).toEqual([file, 0]);
    });

    it("no longer exports the factories that chose no format", () => {
        const factory = readFileSync(join(root, FACTORY), "utf8");
        expect(factory).not.toMatch(
            /export (async )?function (createStorageProvider|createUserStorageProvider)\b/,
        );
    });
});

describe("the factory use finder", () => {
    const watched = [FACTORY];
    const names = ["createMediaStorage", "createPlainStorage"];
    const find = (path: string, text: string) =>
        findModuleUses(path, text, watched, names);

    it("counts every direct call, also a second one in the same module", () => {
        expect(
            find(
                "src/lib/feature/a.ts",
                `import { createPlainStorage } from "@/lib/storage/factory";
                 export const a = () => createPlainStorage();
                 export const b = () => createPlainStorage().exists("x");`,
            ).references,
        ).toEqual({ createPlainStorage: 2 });
    });

    it("follows an aliased import and a relative path", () => {
        expect(
            find(
                "src/lib/storage/sub/b.ts",
                `import { createPlainStorage as bytes } from "../factory";
                 const make = bytes;
                 export const c = () => make();`,
            ).references,
        ).toEqual({ createPlainStorage: 1 });
    });

    it("follows a namespace import", () => {
        expect(
            find(
                "src/lib/feature/c.ts",
                `import * as storage from "@/lib/storage/factory";
                 export const d = () => storage.createPlainStorage();
                 export const e = () => storage.createMediaStorage();`,
            ).references,
        ).toEqual({ createPlainStorage: 1, createMediaStorage: 1 });
    });

    it("reports re-exports and run-time imports", () => {
        expect(
            find(
                "src/lib/feature/d.ts",
                `export { createPlainStorage as bytes } from "@/lib/storage/factory";
                 export * from "../storage/factory";
                 export const f = async () => (await import("@/lib/storage/factory")).createPlainStorage();`,
            ),
        ).toMatchObject({
            reexports: ["createPlainStorage", "*"],
            dynamicImport: true,
        });
    });

    it("counts element access on a namespace and reports it", () => {
        expect(
            find(
                "src/lib/feature/h.ts",
                `import * as storage from "@/lib/storage/factory";
                 export const h = () => storage["createPlainStorage"]();`,
            ),
        ).toMatchObject({
            references: { createPlainStorage: 1 },
            namespaceImports: 1,
            elementAccesses: 1,
            unresolved: 0,
        });
    });

    it("cannot resolve element access with a computed name", () => {
        expect(
            find(
                "src/lib/feature/i.ts",
                `import * as storage from "@/lib/storage/factory";
                 const name = "createPlainStorage" as const;
                 export const i = () => storage[name]();`,
            ),
        ).toMatchObject({ elementAccesses: 1, unresolved: 1 });
    });

    it("follows destructuring from a namespace", () => {
        expect(
            find(
                "src/lib/feature/j.ts",
                `import * as storage from "@/lib/storage/factory";
                 const { createPlainStorage: bytes, createMediaStorage } = storage;
                 export const j = () => [bytes(), createMediaStorage()];`,
            ),
        ).toMatchObject({
            references: { createPlainStorage: 1, createMediaStorage: 1 },
            namespaceImports: 1,
            unresolved: 0,
        });
    });

    it("cannot resolve a namespace passed on as a value", () => {
        expect(
            find(
                "src/lib/feature/k.ts",
                `import * as storage from "@/lib/storage/factory";
                 const other = storage;
                 export const k = () => other.createPlainStorage();`,
            ),
        ).toMatchObject({ references: {}, unresolved: 1 });
    });

    it("reports an aliased import that is exported again", () => {
        expect(
            find(
                "src/lib/feature/l.ts",
                `import { createPlainStorage as bytes } from "@/lib/storage/factory";
                 import * as storage from "@/lib/storage/factory";
                 export { bytes, storage as all };
                 export default bytes;`,
            ).reexports,
        ).toEqual(["createPlainStorage", "*", "createPlainStorage"]);
    });

    it("treats import-equals of the factory as a namespace import", () => {
        expect(
            find(
                "src/lib/feature/m.ts",
                `import storage = require("@/lib/storage/factory");
                 export const m = () => storage.createPlainStorage();`,
            ),
        ).toMatchObject({
            references: { createPlainStorage: 1 },
            namespaceImports: 1,
        });
    });

    it("resolves a .js specifier to the TypeScript module the way the compiler does", () => {
        expect(
            find(
                "src/lib/feature/n.ts",
                `import { createPlainStorage } from "@/lib/storage/factory.js";
                 export const n = () => createPlainStorage();`,
            ).references,
        ).toEqual({ createPlainStorage: 1 });
        expect(
            find(
                "src/lib/storage/sub/o.ts",
                `import * as storage from "../factory.js";
                 export * from "../factory.js";
                 export const o = () => storage.createMediaStorage();`,
            ),
        ).toMatchObject({
            references: { createMediaStorage: 1 },
            namespaceImports: 1,
            reexports: ["*"],
        });
    });

    it("ignores modules of the same name elsewhere and unrelated properties", () => {
        expect(
            find(
                "src/lib/feature/e.ts",
                `import { createPlainStorage } from "@/lib/other/factory";
                 const config = { createPlainStorage: 1 };
                 export const g = () => createPlainStorage(config.createPlainStorage);`,
            ).references,
        ).toEqual({});
    });
});
