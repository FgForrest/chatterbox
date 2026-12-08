/**
 * The MCP endpoint a Learn run's model calls Riffado's read-only tools
 * through (Task 3.5, path 1): stateless JSON-RPC over HTTP, one request
 * per POST (`initialize`, `tools/list`, `tools/call`).
 *
 * The caller is a run, named by its token (`run-token.ts`); everything else
 * (user, recording, scopes) comes from the run. Each call spends one of the
 * run's lookups, counted in the database so it holds across processes.
 */

import { and, eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { learnRuns, transcriptCorrectionPasses } from "@/db/schema";
import { itemScopeAlmanacUsage } from "@/lib/folders/item-scope";
import { readBoundedJson } from "@/lib/http/bounded-json";
import { LEARN_MCP_TOOLS } from "@/lib/learn/mcp-tools";
import {
    findEntities,
    findFacts,
    getEntity,
    type LearnToolContext,
} from "@/lib/learn/tools";

/** Lookups one run may make over MCP (with the base forms it retries). */
export const MCP_TOOL_BUDGET = 320;
/** The largest request body read; a tool call needs a few hundred bytes. */
export const MCP_MAX_BODY_BYTES = 64 * 1024;
const MAX_ID_LENGTH = 200;
const PROTOCOL_VERSION = "2025-06-18";
const SCOPE_USAGE_CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_SCOPE_USAGE_CACHE_ENTRIES = 1_000;

export interface McpRun {
    id: string;
    /** A Learn run's, or a correction pass's: where its lookups count. */
    kind?: "learn" | "correction";
    attemptStartedAt?: Date;
    userId: string;
    actorUserId?: string | null;
    itemId: string;
    view: "private" | "org";
    /** Its transcript's language, which names are matched in. */
    language?: string | null;
}

type JsonRpcId = string | number | null;

interface JsonRpcRequest {
    jsonrpc: "2.0";
    id?: JsonRpcId;
    method: string;
    params?: Record<string, unknown>;
}

export type JsonRpcResponse =
    | { jsonrpc: "2.0"; id: JsonRpcId; result: unknown }
    | {
          jsonrpc: "2.0";
          id: JsonRpcId;
          error: { code: number; message: string };
      };

export { LEARN_MCP_TOOLS };

type ScopeUsage = Awaited<ReturnType<typeof itemScopeAlmanacUsage>>;
const scopeUsageByRun = new Map<
    string,
    { expiresAt: number; value: Promise<ScopeUsage> }
>();

function scopeUsageForRun(run: McpRun): Promise<ScopeUsage> {
    const now = Date.now();
    const key = JSON.stringify([
        run.kind ?? "learn",
        run.id,
        run.userId,
        run.itemId,
        run.view,
    ]);
    const cached = scopeUsageByRun.get(key);
    if (cached && cached.expiresAt > now) return cached.value;

    for (const [cachedKey, entry] of scopeUsageByRun) {
        if (entry.expiresAt <= now) scopeUsageByRun.delete(cachedKey);
    }
    if (scopeUsageByRun.size >= MAX_SCOPE_USAGE_CACHE_ENTRIES) {
        const oldestKey = scopeUsageByRun.keys().next().value;
        if (oldestKey) scopeUsageByRun.delete(oldestKey);
    }

    const value = itemScopeAlmanacUsage(run.itemId, run.view, run.userId);
    scopeUsageByRun.set(key, {
        expiresAt: now + SCOPE_USAGE_CACHE_TTL_MS,
        value,
    });
    value.catch(() => {
        if (scopeUsageByRun.get(key)?.value === value) {
            scopeUsageByRun.delete(key);
        }
    });
    return value;
}

/** An id JSON-RPC allows, short enough to echo back. */
function isId(value: unknown): boolean {
    return (
        value === undefined ||
        value === null ||
        (typeof value === "number" && Number.isSafeInteger(value)) ||
        (typeof value === "string" && value.length <= MAX_ID_LENGTH)
    );
}

function isRequest(value: unknown): value is JsonRpcRequest {
    return (
        typeof value === "object" &&
        value !== null &&
        (value as { jsonrpc?: unknown }).jsonrpc === "2.0" &&
        typeof (value as { method?: unknown }).method === "string" &&
        isId((value as { id?: unknown }).id)
    );
}

/** The request's JSON body, read no further than `MCP_MAX_BODY_BYTES`. */
export function readMcpBody(
    request: Request,
): ReturnType<typeof readBoundedJson> {
    return readBoundedJson(request, MCP_MAX_BODY_BYTES);
}

/** Spend one lookup of the run's, atomically; false when none is left. */
async function spendLookup(run: McpRun): Promise<boolean> {
    if (run.kind === "correction") return spendPassLookup(run);
    const runId = run.id;
    const spent = await db
        .update(learnRuns)
        .set({
            stats: sql`coalesce(${learnRuns.stats}, '{}'::jsonb) || jsonb_build_object('tool_calls', coalesce((${learnRuns.stats}->>'tool_calls')::int, 0) + 1)`,
            updatedAt: new Date(),
        })
        .where(
            and(
                eq(learnRuns.id, runId),
                eq(learnRuns.status, "running"),
                sql`coalesce((${learnRuns.stats}->>'tool_calls')::int, 0) < ${MCP_TOOL_BUDGET}`,
            ),
        )
        .returning({ id: learnRuns.id });
    return spent.length > 0;
}

async function spendPassLookup(run: McpRun): Promise<boolean> {
    if (!run.attemptStartedAt) return false;
    const passes = transcriptCorrectionPasses;
    const spent = await db
        .update(passes)
        .set({
            stats: sql`coalesce(${passes.stats}, '{}'::jsonb) || jsonb_build_object('tool_calls', coalesce((${passes.stats}->>'tool_calls')::int, 0) + 1)`,
            updatedAt: new Date(),
        })
        .where(
            and(
                eq(passes.id, run.id),
                eq(passes.userId, run.userId),
                eq(passes.startedAt, run.attemptStartedAt),
                eq(passes.status, "running"),
                sql`coalesce((${passes.stats}->>'tool_calls')::int, 0) < ${MCP_TOOL_BUDGET}`,
            ),
        )
        .returning({ id: passes.id });
    return spent.length > 0;
}

function text(value: unknown, isError = false) {
    return {
        content: [{ type: "text", text: JSON.stringify(value) }],
        ...(isError ? { isError: true } : {}),
    };
}

function stringArg(
    args: Record<string, unknown>,
    name: string,
): string | undefined {
    const value = args[name];
    return typeof value === "string" && value.length <= 200 ? value : undefined;
}

/**
 * Answer one JSON-RPC message for `run`; null for a notification, which
 * gets no answer.
 */
export async function handleLearnMcp(
    message: unknown,
    run: McpRun,
): Promise<JsonRpcResponse | null> {
    if (!isRequest(message)) {
        return {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32600, message: "Invalid request" },
        };
    }
    const id = message.id ?? null;
    if (message.id === undefined) return null;
    const answer = (result: unknown): JsonRpcResponse => ({
        jsonrpc: "2.0",
        id,
        result,
    });
    const fail = (code: number, errorMessage: string): JsonRpcResponse => ({
        jsonrpc: "2.0",
        id,
        error: { code, message: errorMessage },
    });

    switch (message.method) {
        case "initialize":
            return answer({
                protocolVersion: PROTOCOL_VERSION,
                capabilities: { tools: {} },
                serverInfo: { name: "riffado-learn", version: "1" },
            });
        case "ping":
            return answer({});
        case "tools/list":
            return answer({ tools: LEARN_MCP_TOOLS });
        case "tools/call": {
            const params = message.params ?? {};
            const name = params.name;
            const args =
                typeof params.arguments === "object" &&
                params.arguments !== null
                    ? (params.arguments as Record<string, unknown>)
                    : {};
            if (!LEARN_MCP_TOOLS.some((tool) => tool.name === name)) {
                return fail(-32602, "Unknown tool");
            }
            const needed = name === "find_entities" ? "text" : "id";
            const value = stringArg(args, needed);
            if (!value) return fail(-32602, `Missing or invalid "${needed}"`);
            if (!(await spendLookup(run))) {
                return answer(
                    text({ error: "This run has used all its lookups" }, true),
                );
            }
            // The run's scopes; the lookup was counted above.
            const context: LearnToolContext = {
                read: {
                    kind: "recording",
                    ownerUserId: run.userId,
                    actorUserId: run.actorUserId ?? run.userId,
                    shared: run.view === "org",
                },
                budget: { remaining: 1 },
                language: run.language ?? null,
                scopeUsage:
                    name === "find_entities"
                        ? await scopeUsageForRun(run)
                        : undefined,
            };
            if (name === "find_entities") {
                return answer(
                    text(
                        await findEntities(context, {
                            text: value,
                            type: stringArg(args, "type"),
                        }),
                    ),
                );
            }
            if (name === "get_entity") {
                return answer(text(await getEntity(context, value)));
            }
            return answer(text(await findFacts(context, value)));
        }
        default:
            return fail(-32601, "Method not found");
    }
}
