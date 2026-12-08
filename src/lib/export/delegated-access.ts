import {
    actsForOrganization,
    userCuratesOrganizationNow,
} from "@/lib/authz/curator";
import type { ActorContext } from "@/lib/authz/model";
import { isIdpAuthorization } from "@/lib/identity/factory";

/** Recheck the holder, and require the current session's grant for web requests. */
export async function mayUseDelegatedBackup(actor: ActorContext | string) {
    if (!isIdpAuthorization()) return false;
    if (typeof actor === "string") return userCuratesOrganizationNow(actor);
    return (
        (await actsForOrganization(actor)) &&
        (await userCuratesOrganizationNow(actor.actorId))
    );
}
