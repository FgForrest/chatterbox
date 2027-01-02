import { z } from "zod";
import { AppError } from "@/lib/errors";
import type { ProposalScope } from "@/lib/knowledge/change-proposals";
import type { McpCaller } from "@/lib/mcp/caller";
import { McpToolError } from "@/lib/mcp/errors";

const CURATORS_ONLY =
    "Only an Organization curator; `scope: personal` is the person's own Almanac";

/** A person; a service account has no Almanac and curates none. */
export function isPerson(
    caller: McpCaller,
): caller is Extract<McpCaller, { kind: "user" }> {
    return caller.kind === "user";
}

/** Who calls and whose Almanac they mean: a curator the Organization's unless they say, anyone else their own. */
export function almanacOf(
    caller: McpCaller,
    asked: ProposalScope | undefined,
): { userId: string; scope: ProposalScope } {
    if (!isPerson(caller)) throw new McpToolError(CURATORS_ONLY, "denied");
    const curates = caller.isCurator === true;
    const scope = asked ?? (curates ? "org" : "personal");
    if (scope === "org" && !curates) {
        throw new McpToolError(CURATORS_ONLY, "denied");
    }
    return { userId: caller.userId, scope };
}

/** The `scope` argument of the curation tools. */
export const scopeInput = z
    .enum(["org", "personal"])
    .optional()
    .describe(
        "Whose Almanac: `org`, the Organization's (curators only, and their default), or `personal`, the person's own records, relations and types (everyone else's default).",
    );

/** An error of the Almanac's as the agent is told it. */
export function curationFailure(error: unknown): unknown {
    if (!(error instanceof AppError)) return error;
    const details =
        error.details && typeof error.details === "object"
            ? error.details
            : undefined;
    switch (error.statusCode) {
        case 400:
        case 409:
            return new McpToolError(error.message, "invalid", details);
        case 403:
            return new McpToolError(CURATORS_ONLY, "denied");
        case 404:
            return new McpToolError(
                "The Organization is not set up",
                "invalid",
            );
        default:
            return error;
    }
}
