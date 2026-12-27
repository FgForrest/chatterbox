/**
 * New relations, types of thing and things a proposal over MCP asks for
 * (`change-proposals.ts`). What is made has a key or id only once it is
 * applied, so nothing else in the proposal can build on it.
 *
 * People are not made this way: a proposal would hold the name of someone
 * with no record, which erasing them could not find.
 */

import type { db } from "@/db";
import { AppError, ErrorCode } from "@/lib/errors";
import { entityTypesOf } from "@/lib/knowledge/change-proposal-records";
import { createEntityInTx, entityNameHmac } from "@/lib/knowledge/entities";
import { isNameRejected } from "@/lib/knowledge/rejected-things";
import { bumpScopeInTx } from "@/lib/knowledge/scope-generation";
import {
    createTypeInTx,
    type RelationReshape,
} from "@/lib/knowledge/vocabulary";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Executor = Pick<typeof db, "select">;

/** A relation, type of thing or thing to make. */
export type CreationChange =
    | ({
          op: "create_relation";
          label: string;
          reason: string;
      } & RelationReshape)
    | { op: "create_type"; label: string; reason: string }
    | {
          op: "create_thing";
          type: string;
          name: string;
          description: string | null;
          reason: string;
      };

/** The operations of {@link CreationChange}. */
export const CREATION_OPS = [
    "create_relation",
    "create_type",
    "create_thing",
] as const satisfies readonly CreationChange["op"][];

/** Whether `change` makes something new. */
export function isCreation(change: { op: string }): change is CreationChange {
    return CREATION_OPS.some((op) => op === change.op);
}

/** The types of thing a creation names. */
export function typesOfCreation(change: CreationChange): string[] {
    switch (change.op) {
        case "create_relation":
            return [...change.subjectTypes, ...change.objectTypes];
        case "create_thing":
            return [change.type];
        default:
            return [];
    }
}

/** The change with its type keys as `mapId` has them, for a restore. */
export function mapCreation(
    change: CreationChange,
    mapId: (id: string) => string,
): CreationChange {
    switch (change.op) {
        case "create_relation":
            return {
                ...change,
                subjectTypes: change.subjectTypes.map(mapId),
                objectTypes: change.objectTypes.map(mapId),
            };
        case "create_thing":
            return { ...change, type: mapId(change.type) };
        default:
            return change;
    }
}

/** The state a creation is proposed on: which of the types it uses are there. A name taken since is refused when applied. */
export async function creationState(
    executor: Executor,
    ownerId: string,
    change: CreationChange,
): Promise<unknown> {
    const keys = [...new Set(typesOfCreation(change))].sort();
    const types = await entityTypesOf(executor, ownerId, keys);
    return keys.map((key) => [key, types.has(key)]);
}

/**
 * Make it inside the caller's transaction, which holds the
 * Organization-people lock, and return its key or id. A thing of a name the
 * curators rejected is refused: making it would allow the name again
 * without anyone saying so.
 */
export async function applyCreationInTx(
    tx: Tx,
    ownerId: string,
    actorId: string,
    change: CreationChange,
): Promise<string> {
    switch (change.op) {
        case "create_relation":
            return createTypeInTx(tx, ownerId, actorId, {
                kind: "relation",
                label: change.label,
                subjectTypes: change.subjectTypes,
                objectTypes: change.objectTypes,
                objectKind:
                    change.objectTypes.length > 0 ? "entity" : "literal",
                cardinality: change.cardinality,
            });
        case "create_type":
            return createTypeInTx(tx, ownerId, actorId, {
                kind: "entity",
                label: change.label,
            });
        case "create_thing": {
            if (
                await isNameRejected(tx, ownerId, entityNameHmac(change.name))
            ) {
                throw new AppError(
                    ErrorCode.CONFLICT,
                    "Curators rejected things of this name for good; `allow_rejected` comes first, in a proposal of its own",
                    409,
                );
            }
            const id = await createEntityInTx(tx, ownerId, {
                typeKey: change.type,
                name: change.name,
                description: change.description,
                createdByUserId: actorId,
            });
            await bumpScopeInTx(tx, [ownerId]);
            return id;
        }
    }
}
