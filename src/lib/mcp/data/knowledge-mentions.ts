import { sql } from "drizzle-orm";
import {
    countKnowledgeMentions,
    type KnowledgeMentions,
} from "@/db/queries/knowledge-mentions";
import { type ContentItemKind, chatterItems } from "@/db/schema";
import { readableScopes } from "@/lib/knowledge/scope";
import type { McpCaller } from "@/lib/mcp/caller";
import { personMailAddresses } from "@/lib/mcp/data/mail";
import {
    knowledgeContextFor,
    mayReadMail,
    mcpItemCondition,
} from "@/lib/mcp/scope";
import { sharedItemCondition } from "@/lib/sharing/shared";

/** The kinds of item a caller may count: those its permissions let it list. */
export function countableKinds(caller: McpCaller): ContentItemKind[] {
    const listsRecordings = (
        ["transcripts:read", "summaries:read", "tasks:read"] as const
    ).some((role) => caller.roles.has(role));
    return [
        ...(listsRecordings ? (["audio"] as const) : []),
        ...(mayReadMail(caller) ? (["mail"] as const) : []),
    ];
}

/**
 * The recordings and mails naming each person or thing, by its id: only those
 * the caller may both read and list.
 */
export async function knowledgeMentions(
    caller: McpCaller,
    items: readonly { id: string; kind: "person" | "entity" }[],
): Promise<Map<string, KnowledgeMentions>> {
    const kinds = countableKinds(caller);
    if (kinds.length === 0 || items.length === 0) return new Map();
    const people = kinds.includes("mail")
        ? items.filter((item) => item.kind === "person").map((item) => item.id)
        : [];
    const { addresses, hidden } =
        people.length > 0
            ? await personMailAddresses(caller, people)
            : { addresses: [], hidden: [] };
    return countKnowledgeMentions({
        ids: items.map((item) => item.id),
        readable: mcpItemCondition(caller, kinds),
        shared: caller.orgUserId
            ? sharedItemCondition(caller.orgUserId, chatterItems.id)
            : sql`false`,
        orgUserId: caller.orgUserId,
        viewerUserId: caller.kind === "user" ? caller.userId : null,
        scopes: readableScopes(knowledgeContextFor(caller), caller.orgUserId),
        addresses,
        hiddenAddresses: hidden,
    });
}
