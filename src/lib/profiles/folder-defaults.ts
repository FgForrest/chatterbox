import { and, eq, isNull } from "drizzle-orm";
import { db } from "@/db";
import { lockProfileMutation } from "@/db/queries/profile-mutations";
import { restrictedFolderVisibleCondition } from "@/db/queries/restricted-folders";
import {
    folderDefaultProfiles,
    processingProfiles,
    recordingFolders,
} from "@/db/schema";
import { holderAccess } from "@/lib/authz/access-state";
import { actsForOrganization } from "@/lib/authz/curator";
import type { ActorContext } from "@/lib/authz/model";
import { decryptText } from "@/lib/encryption/fields";
import { AppError, ErrorCode } from "@/lib/errors";
import { isIdpAuthorization } from "@/lib/identity/factory";
import { getOrgUserId, isOrgScopeEnabled } from "@/lib/org/config";
import {
    type FolderDefaultProfileDetails,
    folderDefaultProfileDetails,
} from "@/lib/profiles/resolve-for-placement";
import { ensureProfiles } from "@/lib/profiles/seed";
import type { ProfileChannel } from "@/lib/profiles/settings";
import {
    getDefaultProfileState,
    getProfile,
    type ProfileRecord,
} from "@/lib/profiles/store";

interface AccessibleFolder {
    id: string;
    ownerUserId: string;
    parentId: string | null;
    scope: "personal" | "org";
}

function folderNotFound(): AppError {
    return new AppError(ErrorCode.NOT_FOUND, "Folder not found", 404);
}

function rootRefused(): AppError {
    return new AppError(
        ErrorCode.INVALID_INPUT,
        "Root folders cannot have default profiles",
        400,
    );
}

async function accessibleFolder(
    actorUserId: string,
    folderId: string,
): Promise<AccessibleFolder> {
    const organizationUserId = await getOrgUserId();
    const ownerIds = [
        actorUserId,
        ...(organizationUserId && organizationUserId !== actorUserId
            ? [organizationUserId]
            : []),
    ];
    for (const ownerUserId of ownerIds) {
        const [folder] = await db
            .select({
                id: recordingFolders.id,
                ownerUserId: recordingFolders.userId,
                parentId: recordingFolders.parentId,
                restrictedAt: recordingFolders.restrictedAt,
            })
            .from(recordingFolders)
            .where(
                and(
                    eq(recordingFolders.id, folderId),
                    eq(recordingFolders.userId, ownerUserId),
                ),
            )
            .limit(1);
        if (!folder) continue;
        const scope =
            organizationUserId === folder.ownerUserId ? "org" : "personal";
        if (scope === "org" && !isOrgScopeEnabled()) throw folderNotFound();
        let curator = actorUserId === organizationUserId;
        if (scope === "org" && isIdpAuthorization()) {
            const access = await holderAccess(actorUserId);
            if (!access.ok || !access.capabilities.has("use")) {
                if (folder.restrictedAt) throw folderNotFound();
                throw new AppError(
                    ErrorCode.FORBIDDEN,
                    "You can no longer use the Organization",
                    403,
                );
            }
            curator = access.capabilities.has("org.curate");
        }
        if (scope === "org" && folder.restrictedAt) {
            const [visible] = await db
                .select({ id: recordingFolders.id })
                .from(recordingFolders)
                .where(
                    and(
                        eq(recordingFolders.id, folder.id),
                        restrictedFolderVisibleCondition({
                            userId: actorUserId,
                            isCurator: curator,
                        }),
                    ),
                )
                .limit(1);
            if (!visible)
                throw new AppError(
                    ErrorCode.RESTRICTED_FOLDER_NO_ACCESS,
                    ErrorCode.RESTRICTED_FOLDER_NO_ACCESS,
                    403,
                );
        }
        return { ...folder, scope };
    }
    throw folderNotFound();
}

function profileSummary(profile: ProfileRecord | null) {
    return profile
        ? {
              id: profile.id,
              name: profile.name,
              scope: profile.scope,
              channel: profile.channel,
          }
        : null;
}

async function channelDefaults(
    folder: AccessibleFolder,
    actorUserId: string,
    channel: ProfileChannel,
    seed: boolean,
) {
    const defaults = (await folderDefaultProfileDetails({
        folderId: folder.id,
        folderOwnerUserId: folder.ownerUserId,
        actorUserId,
        channel,
        organizationOnly: folder.scope === "org",
    })) satisfies FolderDefaultProfileDetails | null;
    const inherited = folder.parentId
        ? await folderDefaultProfileDetails({
              folderId: folder.parentId,
              folderOwnerUserId: folder.ownerUserId,
              actorUserId,
              channel,
              organizationOnly: folder.scope === "org",
          })
        : null;
    if (seed) await ensureProfiles(folder.ownerUserId);
    const accountDefaultState =
        folder.scope === "personal"
            ? await getDefaultProfileState(
                  folder.ownerUserId,
                  channel,
                  actorUserId,
                  { seed },
              )
            : null;
    const inheritedFolder = defaults?.inheritedFromFolderId
        ? await db
              .select({ name: recordingFolders.name })
              .from(recordingFolders)
              .where(
                  and(
                      eq(recordingFolders.id, defaults.inheritedFromFolderId),
                      eq(recordingFolders.userId, folder.ownerUserId),
                  ),
              )
              .limit(1)
        : [];
    return {
        own: profileSummary(defaults?.own ?? null),
        ownManualOnly: defaults?.ownManualOnly ?? false,
        effective: profileSummary(defaults?.effective ?? null),
        effectiveManualOnly: defaults?.effectiveManualOnly ?? false,
        inheritedFromFolderId: defaults?.inheritedFromFolderId ?? null,
        inheritedFromFolderName: inheritedFolder[0]
            ? decryptText(inheritedFolder[0].name)
            : null,
        inherited: profileSummary(inherited?.effective ?? null),
        inheritedManualOnly: inherited?.effectiveManualOnly ?? false,
        accountDefault: profileSummary(accountDefaultState?.effective ?? null),
        accountDefaultUnavailable:
            accountDefaultState?.explicitUnavailable ?? false,
    };
}

type ChannelDefaults = Awaited<ReturnType<typeof channelDefaults>>;

async function responseBody(
    folder: AccessibleFolder,
    actorUserId: string,
    canEdit: boolean,
    { channel, seed = true }: FolderProfileOptions,
) {
    const channels = channel ? [channel] : (["audio", "mail"] as const);
    const entries = await Promise.all(
        channels.map(
            async (each) =>
                [
                    each,
                    await channelDefaults(folder, actorUserId, each, seed),
                ] as const,
        ),
    );
    const defaults: Partial<Record<ProfileChannel, ChannelDefaults>> =
        Object.fromEntries(entries);
    return { scope: folder.scope, canEdit, defaults };
}

async function mayEditFolderDefault(
    folder: AccessibleFolder,
    actor: ActorContext,
): Promise<boolean> {
    return folder.scope === "personal"
        ? actor.kind === "user" && actor.actorId === folder.ownerUserId
        : actsForOrganization(actor);
}

async function selectedProfile(input: {
    folder: AccessibleFolder;
    actorUserId: string;
    profileId: string;
    channel: ProfileChannel;
}): Promise<ProfileRecord> {
    const organizationUserId = await getOrgUserId();
    const ownerIds =
        input.folder.scope === "org"
            ? organizationUserId
                ? [organizationUserId]
                : []
            : [
                  input.folder.ownerUserId,
                  ...(organizationUserId &&
                  organizationUserId !== input.folder.ownerUserId
                      ? [organizationUserId]
                      : []),
              ];
    for (const ownerUserId of ownerIds) {
        const profile = await getProfile(
            ownerUserId,
            input.profileId,
            input.actorUserId,
        );
        if (!profile) continue;
        if (profile.channel !== input.channel) {
            throw new AppError(
                ErrorCode.INVALID_INPUT,
                "The profile belongs to another channel",
                400,
            );
        }
        if (input.folder.scope === "org" && profile.scope !== "organization") {
            break;
        }
        return profile;
    }
    throw new AppError(
        ErrorCode.INVALID_INPUT,
        input.folder.scope === "org"
            ? "An Organization folder requires an Organization profile"
            : "The profile is not available to this folder's owner",
        400,
    );
}

interface FolderProfileOptions {
    channel?: ProfileChannel;
    seed?: boolean;
}

interface FolderProfileUpdate {
    channel: ProfileChannel;
    profileId: string | null;
    manualOnly: boolean;
}

/** Read the folder assignments visible to this actor. */
export async function readFolderProfiles(
    folderId: string,
    actor: ActorContext,
    options: FolderProfileOptions = {},
) {
    const folder = await accessibleFolder(actor.actorId, folderId);
    if (folder.parentId === null) throw rootRefused();
    return responseBody(
        folder,
        actor.actorId,
        await mayEditFolderDefault(folder, actor),
        options,
    );
}

/** Check folder access before reading and applying the requested assignment. */
export async function writeFolderProfile(
    folderId: string,
    actor: ActorContext,
    readUpdate: () => Promise<FolderProfileUpdate>,
    options: FolderProfileOptions = {},
) {
    const actorUserId = actor.actorId;
    const folder = await accessibleFolder(actorUserId, folderId);
    if (folder.parentId === null) throw rootRefused();
    if (!(await mayEditFolderDefault(folder, actor))) {
        throw new AppError(
            ErrorCode.FORBIDDEN,
            "You cannot change this folder's default profiles",
            403,
        );
    }
    const { channel, profileId, manualOnly } = await readUpdate();
    const selected = profileId
        ? await selectedProfile({ folder, actorUserId, profileId, channel })
        : null;
    let savedProfile: ProfileRecord | null = null;
    if (selected) {
        savedProfile = await db.transaction(async (tx) => {
            await lockProfileMutation(tx, selected.ownerUserId);
            const [live] = await tx
                .select({ id: processingProfiles.id })
                .from(processingProfiles)
                .where(
                    and(
                        eq(processingProfiles.id, selected.id),
                        eq(
                            processingProfiles.ownerUserId,
                            selected.ownerUserId,
                        ),
                        isNull(processingProfiles.archivedAt),
                        isNull(processingProfiles.deletedAt),
                    ),
                )
                .for("share")
                .limit(1);
            if (!live)
                throw new AppError(
                    ErrorCode.CONFLICT,
                    "This profile is no longer available",
                    409,
                );
            await tx
                .insert(folderDefaultProfiles)
                .values({
                    folderId: folder.id,
                    channel,
                    profileId: selected.id,
                    manualOnly: false,
                })
                .onConflictDoUpdate({
                    target: [
                        folderDefaultProfiles.folderId,
                        folderDefaultProfiles.channel,
                    ],
                    set: { profileId: selected.id, manualOnly: false },
                });
            return getProfile(selected.ownerUserId, selected.id, actorUserId, {
                executor: tx,
            });
        });
    } else if (manualOnly) {
        await db
            .insert(folderDefaultProfiles)
            .values({
                folderId: folder.id,
                channel,
                profileId: null,
                manualOnly: true,
            })
            .onConflictDoUpdate({
                target: [
                    folderDefaultProfiles.folderId,
                    folderDefaultProfiles.channel,
                ],
                set: { profileId: null, manualOnly: true },
            });
    } else {
        await db
            .delete(folderDefaultProfiles)
            .where(
                and(
                    eq(folderDefaultProfiles.folderId, folder.id),
                    eq(folderDefaultProfiles.channel, channel),
                ),
            );
    }
    return {
        folder: await responseBody(folder, actorUserId, true, options),
        selected: savedProfile,
    };
}
