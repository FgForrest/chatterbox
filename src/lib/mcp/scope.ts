import { and, eq, inArray, isNull, or, type SQL } from "drizzle-orm";
import { recordingItemJoin } from "@/db/items";
import { receivedItemCondition } from "@/db/queries/item-shares";
import { type ChatterItemKind, chatterItems, recordings } from "@/db/schema";
import { holderAccess } from "@/lib/authz/access-state";
import { type ActorContext, LOCAL_MODE_CAPABILITIES } from "@/lib/authz/model";
import { isIdpAuthorization } from "@/lib/identity/factory";
import type { ReadContext } from "@/lib/knowledge/scope";
import type { McpCaller } from "@/lib/mcp/caller";
import {
    sharedItemCondition,
    sharedRecordingCondition,
} from "@/lib/sharing/shared";
import type { RecordingView } from "@/lib/sharing/view";
import {
    type TaskViewer,
    taskViewer,
    taskViewerById,
} from "@/lib/tasks/access";

/**
 * Join condition from a recording to its item, for reads that show what the item holds. The item
 * keeps its own tombstone, which {@link mcpRecordingCondition} does not see.
 */
export const liveRecordingItemJoin = and(
    recordingItemJoin,
    eq(chatterItems.userId, recordings.userId),
    isNull(chatterItems.deletedAt),
);

/**
 * SQL over `recordings`: the recordings this caller may read, as the
 * recordings list shows them. A user reads their own and the
 * Organization-shared ones; a service caller the shared ones alone.
 * Deleted recordings are never readable.
 */
export function mcpRecordingCondition(caller: McpCaller): SQL {
    const shared = caller.orgUserId
        ? sharedRecordingCondition(caller.orgUserId)
        : undefined;
    const visible =
        caller.kind === "service"
            ? shared
            : shared
              ? or(eq(recordings.userId, caller.userId), shared)
              : eq(recordings.userId, caller.userId);
    return and(
        isNull(recordings.deletedAt),
        caller.kind === "user"
            ? or(
                  visible,
                  receivedItemCondition(
                      caller.userId,
                      recordings.id,
                      caller.isCurator === true,
                  ),
              )
            : visible,
    ) as SQL;
}

/** Whether the caller may read mail, its content and what quotes it (D8). */
export function mayReadMail(caller: McpCaller): boolean {
    return caller.roles.has("mail:read");
}

/**
 * SQL over `chatter_items`: the items of `kinds` this caller may read, as
 * {@link mcpRecordingCondition} reads recordings. Mail only for a caller
 * holding `mail:read`, whatever `kinds` asks for.
 */
export function mcpItemCondition(
    caller: McpCaller,
    kinds: readonly ChatterItemKind[],
): SQL {
    const allowed = kinds.filter(
        (kind) => kind !== "mail" || mayReadMail(caller),
    );
    const shared = caller.orgUserId
        ? sharedItemCondition(caller.orgUserId, chatterItems.id)
        : undefined;
    const visible =
        caller.kind === "service"
            ? shared
            : shared
              ? or(eq(chatterItems.userId, caller.userId), shared)
              : eq(chatterItems.userId, caller.userId);
    return and(
        isNull(chatterItems.deletedAt),
        allowed.length > 0
            ? inArray(chatterItems.kind, [...allowed])
            : eq(chatterItems.id, ""),
        caller.kind === "user"
            ? or(
                  visible,
                  receivedItemCondition(
                      caller.userId,
                      chatterItems.id,
                      caller.isCurator === true,
                  ),
              )
            : (visible ?? eq(chatterItems.id, "")),
    ) as SQL;
}

/**
 * The view a caller reads a recording in: the owner's private one for
 * their own recording, the Organization's for anything else.
 */
export function recordingViewFor(
    caller: McpCaller,
    ownerUserId: string,
    itemId?: string,
): RecordingView {
    if (
        caller.kind === "user" &&
        caller.userId !== ownerUserId &&
        itemId &&
        caller.receivedItemIds?.has(itemId)
    )
        return "received";
    return caller.kind === "user" && caller.userId === ownerUserId
        ? "private"
        : "org";
}

/**
 * The knowledge a caller reads: a user their own and the Organization's,
 * a service caller the Organization's alone.
 */
export function knowledgeContextFor(caller: McpCaller): ReadContext {
    return {
        kind: "pages",
        viewerUserId: caller.kind === "user" ? caller.userId : caller.orgUserId,
    };
}

/** Resolve a person's current app capabilities for an MCP call. */
export async function personActorFor(
    caller: Extract<McpCaller, { kind: "user" }>,
): Promise<ActorContext> {
    const idpAuthorization = isIdpAuthorization();
    const access = idpAuthorization ? await holderAccess(caller.userId) : null;
    return {
        kind: "user",
        actorId: caller.userId,
        issuer: null,
        subject: caller.subject,
        capabilities: idpAuthorization
            ? access?.ok === true
                ? access.capabilities
                : new Set()
            : LOCAL_MODE_CAPABILITIES,
        clientId: caller.clientId,
        clientPermissions: caller.roles,
        verifiedAt: access?.ok === true ? access.verifiedAt : null,
    };
}

/** Resolve the task viewer for a person or the Organization's service account. */
export async function taskViewerFor(caller: McpCaller): Promise<TaskViewer> {
    if (caller.kind === "service") return taskViewerById(caller.orgUserId);
    return taskViewer(
        { id: caller.userId, email: caller.email },
        await personActorFor(caller),
    );
}
