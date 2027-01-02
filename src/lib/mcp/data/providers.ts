import { eq } from "drizzle-orm";
import { db } from "@/db";
import { apiCredentials } from "@/db/schema";
import {
    type DefaultProviderPointers,
    loadDefaultProviderPointers,
} from "@/lib/ai/default-provider";
import type { ActorContext } from "@/lib/authz/model";
import { AppError } from "@/lib/errors";
import { organizationProviderReadContext } from "@/lib/profiles/organization-providers";
import type { ProfileScope } from "@/lib/profiles/settings";

async function organizationProviderOwner(actor: ActorContext, email: string) {
    try {
        return (
            await organizationProviderReadContext({
                actor,
                email,
                userId: actor.actorId,
            })
        ).orgUserId;
    } catch (error) {
        if (
            error instanceof AppError &&
            (error.statusCode === 403 || error.statusCode === 404)
        )
            return null;
        throw error;
    }
}

async function providerRows(ownerId: string, scope: ProfileScope) {
    const rows = await db
        .select({
            id: apiCredentials.id,
            name: apiCredentials.provider,
            model: apiCredentials.defaultModel,
            disabledAt: apiCredentials.disabledAt,
        })
        .from(apiCredentials)
        .where(eq(apiCredentials.userId, ownerId))
        .orderBy(apiCredentials.createdAt, apiCredentials.id);
    return rows.map(({ disabledAt, ...row }) => ({
        ...row,
        scope,
        enabled: disabledAt === null,
    }));
}

/** Provider labels and default pointers visible in the person's settings. */
export async function visibleProfileProviders(
    actor: ActorContext,
    email: string,
    withDefaults = false,
) {
    const orgId = await organizationProviderOwner(actor, email);
    const [personal, organization, personalDefaults, organizationDefaults] =
        await Promise.all([
            providerRows(actor.actorId, "personal"),
            orgId ? providerRows(orgId, "organization") : [],
            withDefaults ? loadDefaultProviderPointers(actor.actorId) : null,
            withDefaults && orgId ? loadDefaultProviderPointers(orgId) : null,
        ]);
    return {
        rows: [...personal, ...organization],
        defaultRoles(id: string) {
            function forProvider(pointers: DefaultProviderPointers | null) {
                return Object.entries(pointers ?? {})
                    .filter(([, pointer]) => pointer === id)
                    .map(([role]) => role);
            }
            return [
                ...new Set([
                    ...forProvider(personalDefaults),
                    ...forProvider(organizationDefaults),
                ]),
            ];
        },
    };
}
