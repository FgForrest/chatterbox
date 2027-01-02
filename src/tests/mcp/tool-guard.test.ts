import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

vi.mock("@/lib/env", () => ({ env: {} }));
vi.mock("@/db", () => ({ db: {} }));

import { MCP_PERMISSIONS } from "@/lib/authz/catalog";
import type { McpCaller } from "@/lib/mcp/caller";
import { allowedTools } from "@/lib/mcp/registry";
import { ALL_TOOLS } from "@/lib/mcp/tools";

const PROPOSAL_TOOLS = new Set([
    "propose_almanac_changes",
    "propose_recording_changes",
]);
const DECIDING_TOOLS = new Set([
    "decide_almanac_changes",
    "decide_recording_changes",
]);
const PROFILE_WRITES = [
    "create_profile",
    "update_profile",
    "set_folder_profile",
];
const PROFILE_TOOLS = [
    "list_profiles",
    "get_profile",
    "list_ai_providers",
    ...PROFILE_WRITES,
    "get_folder_profiles",
];
const WRITE_TOOLS = new Set([
    ...PROPOSAL_TOOLS,
    ...DECIDING_TOOLS,
    ...PROFILE_WRITES,
    "update_task",
    "create_task",
    "follow_task",
    "merge_tasks",
    "prepare_meeting",
    "edit_agenda",
    "update_agenda",
    "suggest_agenda_points",
]);

const everything: McpCaller = {
    kind: "user",
    userId: "user-alice",
    email: "alice@example.test",
    subject: "alice-sub",
    clientId: "claude",
    roles: new Set(MCP_PERMISSIONS),
    orgUserId: "user-org",
};

describe("the MCP tool registry", () => {
    it("names every tool once, in snake case", () => {
        const names = ALL_TOOLS.map((tool) => tool.name);
        for (const name of names) expect(name).toMatch(/^[a-z_]+$/);
        expect(new Set(names).size).toBe(names.length);
    });

    it.each(
        ALL_TOOLS.map((tool) => [tool.name, tool] as const),
    )("%s needs a known role", (_name, tool) => {
        expect(tool.anyOf.length).toBeGreaterThan(0);
        for (const role of tool.anyOf) expect(MCP_PERMISSIONS).toContain(role);
    });

    it.each(
        ALL_TOOLS.map((tool) => [tool.name, tool] as const),
    )("%s is described and marked read-only unless it writes", (name, tool) => {
        expect(tool.title.trim()).not.toBe("");
        expect(tool.description.trim()).not.toBe("");
        expect(tool.annotations.readOnlyHint).toBe(!WRITE_TOOLS.has(name));
    });

    it.each(
        ALL_TOOLS.map((tool) => [tool.name, tool] as const),
    )("%s has schemas a client can read", (_name, tool) => {
        expect(() =>
            z.toJSONSchema(z.object(tool.input(everything)), { io: "input" }),
        ).not.toThrow();
        expect(() =>
            z.toJSONSchema(z.object(tool.output), { io: "output" }),
        ).not.toThrow();
    });

    it.each(
        ALL_TOOLS.filter(
            (tool) =>
                WRITE_TOOLS.has(tool.name) &&
                !PROPOSAL_TOOLS.has(tool.name) &&
                !DECIDING_TOOLS.has(tool.name) &&
                !PROFILE_WRITES.includes(tool.name),
        ).map((tool) => [tool.name, tool] as const),
    )("%s writes only with tasks:write", (name, tool) => {
        expect(tool.anyOf).toEqual(["tasks:write"]);
        expect(tool.annotations.destructiveHint).toBe(
            name === "merge_tasks" ||
                name === "update_task" ||
                name === "edit_agenda" ||
                name === "update_agenda",
        );
    });

    it("offers curation only to a person holding knowledge:curate, and marks only deciding as destructive", () => {
        const curation = ALL_TOOLS.filter((tool) =>
            tool.anyOf.includes("knowledge:curate"),
        );
        expect(curation.map((tool) => tool.name).sort()).toEqual([
            "decide_almanac_changes",
            "list_almanac_care",
            "list_almanac_proposals",
            "propose_almanac_changes",
        ]);
        for (const tool of curation) {
            expect(tool.anyOf).toEqual(["knowledge:curate"]);
            expect(tool.annotations.destructiveHint).toBe(
                DECIDING_TOOLS.has(tool.name),
            );
            expect(tool.available?.({ ...everything, isCurator: true })).toBe(
                true,
            );
            expect(tool.available?.({ ...everything, isCurator: false })).toBe(
                true,
            );
            expect(
                tool.available?.({
                    kind: "service",
                    subject: "service-sub",
                    clientId: "bot",
                    roles: new Set(MCP_PERMISSIONS),
                    orgUserId: "user-org",
                }),
            ).toBe(false);
        }
    });

    it("offers the care of recordings only to a person holding recordings:organize", () => {
        const care = ALL_TOOLS.filter((tool) =>
            tool.anyOf.includes("recordings:organize"),
        );
        expect(care.map((tool) => tool.name)).toEqual([
            "list_recording_care",
            "list_recording_speakers",
            "propose_recording_changes",
            "list_recording_proposals",
            "decide_recording_changes",
        ]);
        for (const tool of care) {
            expect(tool.anyOf).toEqual(["recordings:organize"]);
            expect(tool.annotations.destructiveHint).toBe(
                DECIDING_TOOLS.has(tool.name),
            );
            expect(tool.available?.(everything)).toBe(true);
            expect(
                tool.available?.({
                    kind: "service",
                    subject: "service-sub",
                    clientId: "bot",
                    roles: new Set(MCP_PERMISSIONS),
                    orgUserId: "user-org",
                }),
            ).toBe(false);
        }
    });

    it("keeps all processing profile tools behind the person-only profile permission", () => {
        const profileTools = ALL_TOOLS.filter(({ name }) =>
            PROFILE_TOOLS.includes(name),
        );
        expect(profileTools.map(({ name }) => name).sort()).toEqual(
            [...PROFILE_TOOLS].sort(),
        );
        expect(
            allowedTools(profileTools, {
                ...everything,
                roles: new Set(["recordings:organize"]),
            }),
        ).toEqual([]);
        expect(
            allowedTools(profileTools, {
                kind: "service",
                subject: "bot",
                clientId: "bot",
                roles: everything.roles,
                orgUserId: "org",
            }),
        ).toEqual([]);
        for (const tool of profileTools) {
            expect(tool.anyOf).toEqual(["profiles:manage"]);
            expect(tool.available?.(everything)).toBe(true);
            expect(tool.annotations.destructiveHint).toBe(
                ["update_profile", "set_folder_profile"].includes(tool.name),
            );
            if (PROFILE_WRITES.includes(tool.name)) {
                const consent = tool.input(everything).explicit_user_consent;
                if (!consent) throw new Error("Missing consent schema");
                expect(z.safeParse(consent, undefined).success).toBe(false);
                expect(z.safeParse(consent, false).success).toBe(false);
                expect(z.safeParse(consent, true).success).toBe(true);
            }
        }
    });

    it("strictly validates nested profile patches and caps prompt sizes", () => {
        const tool = ALL_TOOLS.find(({ name }) => name === "update_profile");
        if (!tool) throw new Error("Missing update_profile");
        const changes = tool.input(everything).changes;
        if (!changes) throw new Error("Missing changes schema");
        for (const value of [
            { typo: {} },
            { tasks: { provider: "provider-id" } },
            { summary: { provider: { id: "provider-id", apiKey: "key" } } },
            { summary: { multiPass: { token: "secret" } } },
            { title: { prompt: { de: "Titel" } } },
            { title: { fullPrompt: "p".repeat(17_000) } },
        ]) {
            expect(z.safeParse(changes, value).success).toBe(false);
        }
        expect(
            z.safeParse(changes, {
                title: { prompt: { en: "Title" } },
                summary: { multiPass: { rounds: 2 }, provider: null },
            }),
        ).toMatchObject({
            success: true,
            data: {
                title: { prompt: { en: "Title" } },
                summary: { multiPass: { rounds: 2 }, provider: null },
            },
        });
    });

    it("offers an optional replacement note under the existing task write role", () => {
        const tool = ALL_TOOLS.find((tool) => tool.name === "update_task");
        if (!tool) throw new Error("missing update_task");
        const schema = z.object(tool.input(everything));
        const base = { task: "task-id", version: 0 };
        for (const note of [undefined, null, "", "Outcome", "n".repeat(2000)]) {
            expect(schema.safeParse({ ...base, note }).success).toBe(true);
        }
        for (const note of [42, false, {}, "n".repeat(2001)]) {
            expect(schema.safeParse({ ...base, note }).success).toBe(false);
        }
        expect(schema.parse({ ...base, note: "  Outcome\n" }).note).toBe(
            "Outcome",
        );
        const json = z.toJSONSchema(schema, { io: "input" });
        expect(json.properties?.note).toMatchObject({
            description: expect.stringContaining("Read the task first"),
        });
        expect(json.required).not.toContain("note");
    });
    it("omits the web disclosure confirmation from the merge tool", () => {
        const tool = ALL_TOOLS.find((entry) => entry.name === "merge_tasks");
        if (!tool) throw new Error("Missing merge_tasks");
        expect(tool.input(everything)).not.toHaveProperty(
            "confirm_private_to_shared",
        );
    });
    it("accepts an optional person reference on task creation", () => {
        const tool = ALL_TOOLS.find((entry) => entry.name === "create_task");
        if (!tool) throw new Error("Missing create_task");
        const schema = z.object(tool.input(everything));
        expect(
            schema.parse({ text: "Task", assignee: "person-id" }),
        ).toHaveProperty("assignee", "person-id");
        expect(schema.safeParse({ text: "Task", assignee: 42 }).success).toBe(
            false,
        );
        expect(schema.safeParse({ text: "Task" }).success).toBe(true);
    });
});
