import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { db } from "@/db";
import {
    dropMeetPersonInTx,
    findDisagreeingMeetSnapshots,
    googleMeetAccountHash,
    isMeetOrgOwner,
    liveMeetSnapshot,
    MEET_CAPTURED_CONFERENCE_PREFIX,
    type MeetScope,
    type MeetTx,
    meetConferenceHash,
    readMeetBindings,
} from "@/db/queries/meet-identities";
import { purgeMeetSourceInTx } from "@/db/queries/meet-roster-lifecycle";
import {
    chatterItems,
    meetPersonUnlinks,
    meetRosterMembers,
    meetRosterSnapshots,
    meetSpeakerEvidence,
    oauthConnections,
    people,
    recordings,
    transcriptions,
    transcriptSpeakers,
    users,
} from "@/db/schema";
import { decryptText, encryptText } from "@/lib/encryption/fields";
import { env } from "@/lib/env";
import { GOOGLE_MEET_READ_SCOPE } from "@/lib/integrations/google/meet-consent";
import { domainLookupHash, lookupHash } from "@/lib/knowledge/lookup-hash";
import { lockOrgPeopleShared } from "@/lib/knowledge/org-people";
import { isInternalMailAddress } from "@/lib/mail/internal-address";
import { sharedItemCondition } from "@/lib/sharing/shared";

export interface MeetRosterCapture {
    conferenceName: string;
    conferenceEnd: Date;
    googleUserIds: readonly string[];
}

interface MeetSourceKey {
    ownerId: string;
    recordingId: string;
}

export interface MeetSourceVersion {
    generation: number;
    eventChoice: string | null;
    calendarEventId: string | null;
    cutAt: Date | null;
    audioMd5: string;
    start: Date;
    end: Date;
}

type Snapshot = typeof meetRosterSnapshots.$inferSelect;

/** Reads the encrypted resource and the capture provenance assigned by the server. */
export function readMeetSnapshotConference(
    snapshot: Pick<Snapshot, "conferenceName">,
) {
    const stored = snapshot.conferenceName;
    const captured = stored.startsWith(MEET_CAPTURED_CONFERENCE_PREFIX);
    return {
        name: decryptText(
            captured
                ? stored.slice(MEET_CAPTURED_CONFERENCE_PREFIX.length)
                : stored,
        ),
        captured,
    };
}

function encryptCapturedConference(name: string) {
    return MEET_CAPTURED_CONFERENCE_PREFIX + encryptText(name);
}

/** Reads the live source with an exclusive recording lock for snapshot writers. */
export async function lockMeetSource(tx: MeetTx, key: MeetSourceKey) {
    const [source] = await tx
        .select({
            generation: recordings.meetRosterGeneration,
            eventChoice: recordings.meetRosterEvent,
            calendarEventId: recordings.calendarEventId,
            cutAt: recordings.cutAt,
            audioMd5: recordings.fileMd5,
            start: chatterItems.occurredAt,
            end: recordings.endTime,
        })
        .from(recordings)
        .innerJoin(chatterItems, eq(chatterItems.id, recordings.id))
        .where(
            and(
                eq(recordings.id, key.recordingId),
                eq(recordings.userId, key.ownerId),
                eq(chatterItems.userId, key.ownerId),
                eq(chatterItems.kind, "audio"),
                isNull(recordings.deletedAt),
                isNull(recordings.audioReapedAt),
                isNull(chatterItems.deletedAt),
                isNull(chatterItems.contentReapedAt),
            ),
        )
        .for("update", { of: recordings });
    return source;
}

/** Reads the current source snapshot in an already authorized scope. */
export async function meetSnapshotFor(
    executor: Pick<typeof db, "select">,
    scopeId: string,
    key: MeetSourceKey,
) {
    const [snapshot] = await executor
        .select()
        .from(meetRosterSnapshots)
        .where(
            and(
                eq(meetRosterSnapshots.userId, scopeId),
                eq(meetRosterSnapshots.recordingId, key.recordingId),
                eq(meetRosterSnapshots.recordingOwnerId, key.ownerId),
            ),
        );
    return snapshot;
}

/** Returns the exact account resources for an authorized snapshot. */
async function meetSnapshotMembers(
    executor: Pick<typeof db, "select">,
    snapshot: Snapshot,
) {
    const members = await executor
        .select({ resource: meetRosterMembers.googleUserId })
        .from(meetRosterMembers)
        .where(
            and(
                eq(meetRosterMembers.userId, snapshot.userId),
                eq(meetRosterMembers.snapshotId, snapshot.id),
            ),
        );
    return members.map(({ resource }) => decryptText(resource)).sort();
}

/** Writes a complete roster into a scope under the parent recording lock. */
export async function insertMeetSnapshot(
    tx: MeetTx,
    key: MeetSourceKey,
    scopeId: string,
    source: Pick<
        MeetSourceVersion,
        "generation" | "audioMd5" | "start" | "end"
    >,
    capture: MeetRosterCapture,
    {
        state,
        pruned,
        restored,
    }: Pick<Snapshot, "state" | "pruned"> & {
        restored?: boolean;
    } = {
        state: "valid",
        pruned: false,
    },
) {
    const current = await lockMeetSource(tx, key);
    if (
        !current ||
        !sameGeneration(
            {
                generation: source.generation,
                audioMd5: source.audioMd5,
                recordingStart: source.start,
                recordingEnd: source.end,
            },
            current,
        ) ||
        (scopeId !== key.ownerId &&
            (!(await isMeetOrgOwner(tx, scopeId)) ||
                !(await isPublished(tx, key, scopeId))))
    ) {
        throw new Error(
            "Meet snapshot source does not match the recording and scope",
        );
    }
    const [snapshot] = await tx
        .insert(meetRosterSnapshots)
        .values({
            userId: scopeId,
            recordingId: key.recordingId,
            recordingOwnerId: key.ownerId,
            generation: source.generation,
            audioMd5: source.audioMd5,
            recordingStart: source.start,
            recordingEnd: source.end,
            conferenceName: restored
                ? encryptText(capture.conferenceName)
                : encryptCapturedConference(capture.conferenceName),
            conferenceHash: meetConferenceHash(scopeId, capture.conferenceName),
            conferenceEnd: capture.conferenceEnd,
            state,
            pruned,
        })
        .returning();
    const members =
        state === "erased" ? [] : [...new Set(capture.googleUserIds)].sort();
    for (let offset = 0; offset < members.length; offset += 4000) {
        await tx.insert(meetRosterMembers).values(
            members.slice(offset, offset + 4000).map((id) => ({
                userId: scopeId,
                snapshotId: snapshot.id,
                googleIdHash: googleMeetAccountHash(scopeId, id),
                googleUserId: encryptText(id),
            })),
        );
    }
    return snapshot;
}

async function deleteSnapshot(tx: MeetTx, snapshot: Snapshot) {
    await tx
        .delete(meetRosterSnapshots)
        .where(
            and(
                eq(meetRosterSnapshots.userId, snapshot.userId),
                eq(meetRosterSnapshots.id, snapshot.id),
            ),
        );
}

async function markMeetSnapshotCaptured(
    tx: MeetTx,
    snapshot: Snapshot,
    name: string,
) {
    await tx
        .update(meetRosterSnapshots)
        .set({ conferenceName: encryptCapturedConference(name) })
        .where(
            and(
                eq(meetRosterSnapshots.userId, snapshot.userId),
                eq(meetRosterSnapshots.id, snapshot.id),
            ),
        );
}

async function markMeetSnapshotsConflicting(
    tx: MeetTx,
    userId: string,
    snapshotIds: string[],
) {
    for (let offset = 0; offset < snapshotIds.length; offset += 4000) {
        const ids = snapshotIds.slice(offset, offset + 4000);
        await tx
            .update(meetRosterSnapshots)
            .set({ state: "conflicting" })
            .where(
                and(
                    eq(meetRosterSnapshots.userId, userId),
                    inArray(meetRosterSnapshots.id, ids),
                    eq(meetRosterSnapshots.state, "valid"),
                ),
            );
        await tx
            .delete(meetSpeakerEvidence)
            .where(
                and(
                    eq(meetSpeakerEvidence.userId, userId),
                    inArray(meetSpeakerEvidence.snapshotId, ids),
                ),
            );
    }
}

function sameGeneration(
    snapshot: Pick<
        Snapshot,
        "generation" | "audioMd5" | "recordingStart" | "recordingEnd"
    >,
    source: Pick<
        MeetSourceVersion,
        "generation" | "audioMd5" | "start" | "end"
    >,
) {
    return (
        snapshot.generation === source.generation &&
        snapshot.audioMd5 === source.audioMd5 &&
        snapshot.recordingStart.getTime() === source.start.getTime() &&
        snapshot.recordingEnd.getTime() === source.end.getTime()
    );
}

function matchesMeetConference(snapshot: Snapshot, capture: MeetRosterCapture) {
    return (
        snapshot.conferenceHash ===
            meetConferenceHash(snapshot.userId, capture.conferenceName) &&
        snapshot.conferenceEnd.getTime() === capture.conferenceEnd.getTime()
    );
}

/** Compares a complete capture including the eligible membership set. */
async function sameMeetCapture(
    tx: MeetTx,
    snapshot: Snapshot,
    capture: MeetRosterCapture,
) {
    if (!matchesMeetConference(snapshot, capture)) return false;
    const ids = await meetSnapshotMembers(tx, snapshot);
    return (
        JSON.stringify(ids) ===
        JSON.stringify([...new Set(capture.googleUserIds)].sort())
    );
}

async function isPublished(tx: MeetTx, key: MeetSourceKey, orgId: string) {
    const [row] = await tx
        .select({ id: chatterItems.id })
        .from(chatterItems)
        .where(
            and(
                eq(chatterItems.id, key.recordingId),
                eq(chatterItems.userId, key.ownerId),
                eq(chatterItems.kind, "audio"),
                isNull(chatterItems.deletedAt),
                isNull(chatterItems.contentReapedAt),
                sharedItemCondition(orgId, chatterItems.id, true),
            ),
        );
    return !!row;
}

/** Applies a fetched roster after rechecking the recording and the owner's active Google grant. */
export async function captureMeetRoster(
    input: MeetSourceKey & {
        source: MeetSourceVersion;
        orgId: string | null;
        eventId: string;
        subject: string;
        connectionId: string;
        observedSnapshotId: string | undefined;
        capture: MeetRosterCapture;
    },
) {
    if (env.IS_HOSTED) return false;
    return db.transaction(async (tx) => {
        await lockOrgPeopleShared(tx);
        const current = await lockMeetSource(tx, input);
        if (
            !current ||
            current.generation !== input.source.generation ||
            current.eventChoice === "" ||
            (current.eventChoice !== null &&
                current.eventChoice !==
                    meetEventKey(input.ownerId, input.eventId)) ||
            (current.calendarEventId !== input.source.calendarEventId &&
                current.calendarEventId !== input.eventId) ||
            current.cutAt?.getTime() !== input.source.cutAt?.getTime() ||
            current.audioMd5 !== input.source.audioMd5 ||
            current.start.getTime() !== input.source.start.getTime() ||
            current.end.getTime() !== input.source.end.getTime()
        )
            return false;
        const [grant] = await tx
            .select({ scopes: oauthConnections.scopes })
            .from(oauthConnections)
            .where(
                and(
                    eq(oauthConnections.id, input.connectionId),
                    eq(oauthConnections.userId, input.ownerId),
                    eq(oauthConnections.provider, "google"),
                    eq(oauthConnections.subject, input.subject),
                    eq(oauthConnections.status, "active"),
                ),
            )
            .for("share");
        if (!grant?.scopes.split(" ").includes(GOOGLE_MEET_READ_SCOPE))
            return false;

        const orgOwned = await isMeetOrgOwner(tx, input.ownerId);
        if (
            orgOwned &&
            (input.orgId !== input.ownerId ||
                !(await isPublished(tx, input, input.ownerId)))
        )
            return false;
        const previous = await meetSnapshotFor(tx, input.ownerId, input);
        const sameSource = previous && sameGeneration(previous, current);
        const previouslyCaptured = previous?.conferenceName.startsWith(
            MEET_CAPTURED_CONFERENCE_PREFIX,
        );
        let snapshot: Snapshot;
        if (previous?.generation === current.generation && previous.pruned) {
            if (
                !sameSource ||
                previous.state !== "valid" ||
                !matchesMeetConference(previous, input.capture)
            )
                return false;
            const fetched = new Set(input.capture.googleUserIds);
            const members = await meetSnapshotMembers(tx, previous);
            const matches = members.every((id) => fetched.has(id));
            if (!matches)
                await markMeetSnapshotsConflicting(tx, previous.userId, [
                    previous.id,
                ]);
            else if (!previouslyCaptured && members.length === fetched.size)
                await markMeetSnapshotCaptured(
                    tx,
                    previous,
                    input.capture.conferenceName,
                );
            snapshot = matches
                ? previous
                : { ...previous, state: "conflicting" };
        } else {
            if (
                previous?.generation === current.generation &&
                previous.state === "erased"
            )
                return false;
            if (
                sameSource &&
                previouslyCaptured &&
                previous.state === "conflicting" &&
                previous.id !== input.observedSnapshotId
            )
                return false;
            const wasValid = sameSource && previous.state === "valid";
            if (
                wasValid &&
                (await sameMeetCapture(tx, previous, input.capture))
            ) {
                snapshot = previous;
                if (!previouslyCaptured)
                    await markMeetSnapshotCaptured(
                        tx,
                        previous,
                        input.capture.conferenceName,
                    );
            } else {
                if (previous) await deleteSnapshot(tx, previous);
                snapshot = await insertMeetSnapshot(
                    tx,
                    input,
                    input.ownerId,
                    current,
                    input.capture,
                    {
                        state:
                            wasValid && previouslyCaptured
                                ? "conflicting"
                                : "valid",
                        pruned: false,
                    },
                );
                if (snapshot.state === "valid")
                    await reconcileMeetRecordingInTx(tx, snapshot);
            }
        }
        if (input.orgId && input.orgId !== input.ownerId)
            await publishMeetRosterInTx(
                tx,
                { ...input, orgId: input.orgId },
                false,
            );
        return snapshot.state === "valid";
    });
}

/** Keeps a manual Calendar selection comparable without copying the event ID. */
export function meetEventKey(ownerId: string, eventId: string) {
    return eventId
        ? domainLookupHash(
              "meet-event-v1",
              JSON.stringify([
                  Buffer.from(ownerId).toString("hex"),
                  Buffer.from(eventId).toString("hex"),
              ]),
          )
        : "";
}

/** Records the owner’s authorized manual selection under the existing recording writer lock. */
export async function selectMeetEventInTx(
    tx: MeetTx,
    key: MeetSourceKey,
    event: string,
) {
    const source = await lockMeetSource(tx, key);
    const eventKey = meetEventKey(key.ownerId, event);
    if (!source || source.eventChoice === eventKey) return;
    if (
        event === "" ||
        eventKey !==
            (source.eventChoice ??
                meetEventKey(key.ownerId, source.calendarEventId ?? ""))
    )
        await purgeMeetSourceInTx(tx, key.ownerId, key.recordingId);
    await tx
        .update(recordings)
        .set({ meetRosterEvent: eventKey })
        .where(
            and(
                eq(recordings.id, key.recordingId),
                eq(recordings.userId, key.ownerId),
            ),
        );
}

/** Copies only a currently published recording's roster and then projects its scoped answers. */
export async function publishMeetRosterInTx(
    tx: MeetTx,
    key: MeetSourceKey & { orgId: string },
    reconcileExisting = true,
) {
    if (env.IS_HOSTED) return;
    if (key.orgId === key.ownerId) return;
    if (!(await isPublished(tx, key, key.orgId))) return;
    const source = await meetSnapshotFor(tx, key.ownerId, key);
    if (!source) return;
    const conference = readMeetSnapshotConference(source);
    if (!conference.captured) return;
    const projection = await meetSnapshotFor(tx, key.orgId, key);
    if (projection?.generation === source.generation) {
        if (projection.state === "erased") return;
        if (projection.pruned) {
            if (projection.state === "valid") {
                const sourceMembers =
                    source.state === "conflicting"
                        ? null
                        : new Set(await meetSnapshotMembers(tx, source));
                if (
                    !sourceMembers ||
                    !(await meetSnapshotMembers(tx, projection)).every((id) =>
                        sourceMembers.has(id),
                    )
                )
                    await markMeetSnapshotsConflicting(tx, projection.userId, [
                        projection.id,
                    ]);
                else if (reconcileExisting)
                    await reconcileMeetRecordingInTx(tx, projection);
            }
            return;
        }
    }
    const capture = {
        conferenceName: conference.name,
        conferenceEnd: source.conferenceEnd,
        googleUserIds: await meetSnapshotMembers(tx, source),
    };
    const version = {
        ...source,
        start: source.recordingStart,
        end: source.recordingEnd,
    };
    const identical =
        projection &&
        projection.state === source.state &&
        projection.pruned === source.pruned &&
        sameGeneration(projection, version) &&
        (await sameMeetCapture(tx, projection, capture));
    if (projection && !identical) await deleteSnapshot(tx, projection);
    const snapshot = identical
        ? projection
        : await insertMeetSnapshot(
              tx,
              key,
              key.orgId,
              version,
              capture,
              source,
          );
    if (snapshot.state === "valid" && (!identical || reconcileExisting))
        await reconcileMeetRecordingInTx(tx, snapshot);
}

async function reconcileMeetRecordingInTx(tx: MeetTx, snapshot: Snapshot) {
    const transcripts = await tx
        .select({ id: transcriptions.id })
        .from(transcriptions)
        .where(
            and(
                eq(transcriptions.recordingId, snapshot.recordingId),
                eq(transcriptions.userId, snapshot.recordingOwnerId),
            ),
        )
        .orderBy(transcriptions.id)
        .for("update");
    for (const transcript of transcripts) {
        await reconcileMeetSnapshotInTx(tx, snapshot, transcript.id);
    }
}

/** Hashes the recording owner’s usable account email for recorder comparisons. */
export function meetRecorderEmailHash(ownerEmail: string | null) {
    return ownerEmail && !isInternalMailAddress(ownerEmail)
        ? lookupHash(ownerEmail)
        : null;
}

async function reconcileMeetSnapshotInTx(
    tx: MeetTx,
    snapshot: Snapshot,
    transcriptionId: string,
    label?: string,
) {
    const scope = {
        userId: snapshot.userId,
        organization: await isMeetOrgOwner(tx, snapshot.userId),
    };
    const [eligible] = await tx
        .select({ ownerEmail: users.email })
        .from(meetRosterSnapshots)
        .innerJoin(
            recordings,
            eq(recordings.id, meetRosterSnapshots.recordingId),
        )
        .innerJoin(chatterItems, eq(chatterItems.id, recordings.id))
        .innerJoin(users, eq(users.id, recordings.userId))
        .where(
            and(
                eq(meetRosterSnapshots.id, snapshot.id),
                eq(meetRosterSnapshots.state, "valid"),
                liveMeetSnapshot(scope),
            ),
        );
    const where = and(
        eq(meetSpeakerEvidence.userId, snapshot.userId),
        eq(meetSpeakerEvidence.snapshotId, snapshot.id),
        eq(meetSpeakerEvidence.transcriptionId, transcriptionId),
        label === undefined ? undefined : eq(meetSpeakerEvidence.label, label),
    );
    if (!eligible) {
        await tx.delete(meetSpeakerEvidence).where(where);
        return;
    }
    const ownerEmailHash = meetRecorderEmailHash(eligible.ownerEmail);
    const rows = await tx
        .select({
            personId: people.id,
            label: transcriptSpeakers.label,
            recorder: sql<boolean>`(${transcriptSpeakers.meetRecorder} or coalesce(${meetSpeakerEvidence.recorder}, false))`,
            revision: transcriptions.revision,
            personEmailHash: people.primaryEmailHash,
        })
        .from(transcriptSpeakers)
        .innerJoin(
            transcriptions,
            eq(transcriptions.id, transcriptSpeakers.transcriptionId),
        )
        .innerJoin(people, eq(people.id, transcriptSpeakers.personId))
        .leftJoin(
            meetSpeakerEvidence,
            and(
                where,
                eq(meetSpeakerEvidence.label, transcriptSpeakers.label),
                eq(meetSpeakerEvidence.personId, people.id),
                eq(
                    meetSpeakerEvidence.transcriptRevision,
                    transcriptions.revision,
                ),
            ),
        )
        .where(
            and(
                eq(transcriptSpeakers.transcriptionId, transcriptionId),
                eq(transcriptSpeakers.userId, snapshot.recordingOwnerId),
                eq(transcriptions.userId, snapshot.recordingOwnerId),
                eq(transcriptions.recordingId, snapshot.recordingId),
                eq(transcriptSpeakers.status, "confirmed"),
                eq(transcriptSpeakers.markedUnknown, false),
                eq(
                    transcriptSpeakers.meetConfirmationGeneration,
                    snapshot.generation,
                ),
                eq(
                    transcriptSpeakers.meetConfirmationRevision,
                    transcriptions.revision,
                ),
                eq(people.userId, snapshot.userId),
                isNull(people.mergedIntoId),
                label === undefined
                    ? undefined
                    : eq(transcriptSpeakers.label, label),
            ),
        );
    await tx.delete(meetSpeakerEvidence).where(where);
    for (let offset = 0; offset < rows.length; offset += 4000) {
        await tx.insert(meetSpeakerEvidence).values(
            rows
                .slice(offset, offset + 4000)
                .map(({ revision, personEmailHash, ...row }) => ({
                    ...row,
                    recorder:
                        row.recorder ||
                        (ownerEmailHash !== null &&
                            personEmailHash === ownerEmailHash),
                    transcriptionId,
                    userId: snapshot.userId,
                    snapshotId: snapshot.id,
                    transcriptRevision: revision,
                })),
        );
    }
}

/** Reconciles the persisted answer, with both its recording and transcript already locked. */
export async function reconcileMeetAnswerInTx(
    tx: MeetTx,
    input: MeetSourceKey & {
        orgId: string | null;
        transcriptionId: string;
        revision: number;
        label: string;
        markConfirmation: boolean;
    },
) {
    if (env.IS_HOSTED) return;
    const [source] = await tx
        .select({
            generation: recordings.meetRosterGeneration,
            eventChoice: recordings.meetRosterEvent,
            audioMd5: recordings.fileMd5,
            email: users.email,
        })
        .from(recordings)
        .innerJoin(users, eq(users.id, recordings.userId))
        .where(
            and(
                eq(recordings.id, input.recordingId),
                eq(recordings.userId, input.ownerId),
            ),
        );
    if (!source) return;

    if (input.markConfirmation) {
        const [speaker] = await tx
            .select({
                emailHash: people.primaryEmailHash,
                audioMd5: transcriptions.audioMd5,
            })
            .from(transcriptSpeakers)
            .innerJoin(people, eq(people.id, transcriptSpeakers.personId))
            .innerJoin(
                transcriptions,
                eq(transcriptions.id, transcriptSpeakers.transcriptionId),
            )
            .where(
                and(
                    eq(transcriptSpeakers.userId, input.ownerId),
                    eq(
                        transcriptSpeakers.transcriptionId,
                        input.transcriptionId,
                    ),
                    eq(transcriptSpeakers.label, input.label),
                    eq(transcriptions.userId, input.ownerId),
                    eq(transcriptions.recordingId, input.recordingId),
                ),
            );
        const eligible =
            speaker &&
            source.eventChoice !== "" &&
            (!speaker.audioMd5 || speaker.audioMd5 === source.audioMd5);
        const ownerEmailHash = meetRecorderEmailHash(source.email);
        await tx
            .update(transcriptSpeakers)
            .set({
                meetConfirmationRevision: eligible ? input.revision : null,
                meetConfirmationGeneration: eligible ? source.generation : null,
                meetRecorder:
                    ownerEmailHash !== null &&
                    speaker?.emailHash === ownerEmailHash,
            })
            .where(
                and(
                    eq(transcriptSpeakers.userId, input.ownerId),
                    eq(
                        transcriptSpeakers.transcriptionId,
                        input.transcriptionId,
                    ),
                    eq(transcriptSpeakers.label, input.label),
                ),
            );
    }
    for (const scopeId of [
        ...new Set([input.ownerId, input.orgId ?? input.ownerId]),
    ].sort()) {
        const snapshot = await meetSnapshotFor(tx, scopeId, input);
        if (snapshot)
            await reconcileMeetSnapshotInTx(
                tx,
                snapshot,
                input.transcriptionId,
                input.label,
            );
    }
}

/** Resolves only the requested Google accounts for a roster, keeping identity resources server-side. */
export async function linkedMeetPeople(
    scope: MeetScope,
    accounts: readonly string[],
    conference: string,
) {
    const hashes = new Map(
        accounts.map((id) => [googleMeetAccountHash(scope.userId, id), id]),
    );
    const links = await readMeetBindings(scope, {
        hashes: [...hashes.keys()],
        excludingConference: conference,
    });
    return new Map(
        links.flatMap((link) => {
            const id = hashes.get(link.googleIdHash);
            return id ? [[id, link.personId] as const] : [];
        }),
    );
}

/** Moves current same-scope evidence and rebuilds only already projected cross-scope sources. */
export async function mergeMeetPersonInTx(
    tx: MeetTx,
    from: { id: string; userId: string },
    to: { id: string; userId: string },
) {
    if (from.userId === to.userId) {
        const vetoes = await tx
            .select()
            .from(meetPersonUnlinks)
            .where(
                and(
                    eq(meetPersonUnlinks.userId, from.userId),
                    eq(meetPersonUnlinks.personId, from.id),
                ),
            );
        if (vetoes.length)
            await tx
                .insert(meetPersonUnlinks)
                .values(
                    vetoes.map(({ actionId: _actionId, ...row }) => ({
                        ...row,
                        personId: to.id,
                    })),
                )
                .onConflictDoNothing();
        await tx
            .update(meetSpeakerEvidence)
            .set({ personId: to.id })
            .where(
                and(
                    eq(meetSpeakerEvidence.userId, from.userId),
                    eq(meetSpeakerEvidence.personId, from.id),
                ),
            );
        const [survivor] = await tx
            .select({ emailHash: people.primaryEmailHash })
            .from(people)
            .where(and(eq(people.id, to.id), eq(people.userId, to.userId)));
        if (survivor?.emailHash) {
            const owners = await tx
                .selectDistinct({ id: users.id, email: users.email })
                .from(meetRosterSnapshots)
                .innerJoin(
                    users,
                    eq(users.id, meetRosterSnapshots.recordingOwnerId),
                )
                .innerJoin(
                    meetSpeakerEvidence,
                    and(
                        eq(
                            meetSpeakerEvidence.snapshotId,
                            meetRosterSnapshots.id,
                        ),
                        eq(meetSpeakerEvidence.userId, to.userId),
                        eq(meetSpeakerEvidence.personId, to.id),
                    ),
                )
                .where(eq(meetRosterSnapshots.userId, to.userId));
            const recorderIds = owners.flatMap(({ id, email }) =>
                meetRecorderEmailHash(email) === survivor.emailHash ? [id] : [],
            );
            if (recorderIds.length)
                await tx
                    .update(meetSpeakerEvidence)
                    .set({ recorder: true })
                    .where(
                        and(
                            eq(meetSpeakerEvidence.userId, to.userId),
                            eq(meetSpeakerEvidence.personId, to.id),
                            inArray(
                                meetSpeakerEvidence.snapshotId,
                                tx
                                    .select({ id: meetRosterSnapshots.id })
                                    .from(meetRosterSnapshots)
                                    .where(
                                        and(
                                            eq(
                                                meetRosterSnapshots.userId,
                                                to.userId,
                                            ),
                                            inArray(
                                                meetRosterSnapshots.recordingOwnerId,
                                                recorderIds,
                                            ),
                                        ),
                                    ),
                            ),
                        ),
                    );
        }
    } else {
        const snapshots = await tx
            .selectDistinct({
                recordingId: meetRosterSnapshots.recordingId,
                ownerId: meetRosterSnapshots.recordingOwnerId,
            })
            .from(meetRosterSnapshots)
            .innerJoin(
                transcriptions,
                eq(transcriptions.recordingId, meetRosterSnapshots.recordingId),
            )
            .innerJoin(
                transcriptSpeakers,
                eq(transcriptSpeakers.transcriptionId, transcriptions.id),
            )
            .where(
                and(
                    eq(meetRosterSnapshots.userId, to.userId),
                    eq(
                        transcriptSpeakers.userId,
                        meetRosterSnapshots.recordingOwnerId,
                    ),
                    eq(transcriptSpeakers.personId, to.id),
                ),
            )
            .orderBy(meetRosterSnapshots.recordingId);
        for (const key of snapshots) {
            const snapshot = await meetSnapshotFor(tx, to.userId, key);
            if (snapshot?.state === "valid")
                await reconcileMeetRecordingInTx(tx, snapshot);
        }
    }
    await dropMeetPersonInTx(tx, from.userId, from.id);
}

/** Removes attributable memberships in the affected recording and its published copy. */
export async function eraseMeetPersonInTx(
    tx: MeetTx,
    scope: MeetScope,
    personId: string,
) {
    const now = new Date();
    const bindings = await readMeetBindings(scope, { personId, now }, tx);
    if (!bindings.length) return;
    const accountHashes = bindings.map(({ googleIdHash }) => googleIdHash);
    type AffectedCopy = Pick<
        Snapshot,
        "id" | "userId" | "conferenceHash" | "state" | "pruned"
    >;
    const affectedScopes = new Map<string, AffectedCopy[]>([
        [scope.userId, []],
    ]);
    const sources = await tx
        .selectDistinct({
            recordingId: meetRosterSnapshots.recordingId,
            ownerId: meetRosterSnapshots.recordingOwnerId,
            conferenceName: meetRosterSnapshots.conferenceName,
        })
        .from(meetRosterMembers)
        .innerJoin(
            meetRosterSnapshots,
            eq(meetRosterSnapshots.id, meetRosterMembers.snapshotId),
        )
        .where(
            and(
                eq(meetRosterMembers.userId, scope.userId),
                eq(meetRosterSnapshots.userId, scope.userId),
                inArray(meetRosterMembers.googleIdHash, accountHashes),
            ),
        )
        .orderBy(meetRosterSnapshots.recordingId);
    for (const key of sources) {
        await lockMeetSource(tx, key);
        const canPruneSharedCopies =
            scope.organization ||
            key.conferenceName.startsWith(MEET_CAPTURED_CONFERENCE_PREFIX);
        const copies = await tx
            .select({
                id: meetRosterSnapshots.id,
                userId: meetRosterSnapshots.userId,
                conferenceHash: meetRosterSnapshots.conferenceHash,
                state: meetRosterSnapshots.state,
                pruned: meetRosterSnapshots.pruned,
            })
            .from(meetRosterSnapshots)
            .where(
                and(
                    eq(meetRosterSnapshots.recordingId, key.recordingId),
                    eq(meetRosterSnapshots.recordingOwnerId, key.ownerId),
                    canPruneSharedCopies
                        ? undefined
                        : eq(meetRosterSnapshots.userId, scope.userId),
                ),
            )
            .orderBy(meetRosterSnapshots.userId);
        for (const copy of copies) {
            const affected = affectedScopes.get(copy.userId) ?? [];
            affected.push(copy);
            affectedScopes.set(copy.userId, affected);
        }
    }
    let sharedAccounts: string[] = [];
    if (affectedScopes.size > 1) {
        const sharedBindings = scope.organization
            ? bindings
            : await readMeetBindings(
                  scope,
                  { personId, now, capturedOnly: true },
                  tx,
              );
        const sharedHashes = new Set(
            sharedBindings.map(({ googleIdHash }) => googleIdHash),
        );
        sharedAccounts = bindings
            .filter(({ googleIdHash }) => sharedHashes.has(googleIdHash))
            .map(({ googleUserId }) => decryptText(googleUserId));
    }
    for (const [userId, copies] of affectedScopes) {
        const hashes =
            userId === scope.userId
                ? accountHashes
                : sharedAccounts.map((id) => googleMeetAccountHash(userId, id));
        if (!hashes.length) continue;
        const conferences = [
            ...new Set(copies.map(({ conferenceHash }) => conferenceHash)),
        ];
        const affectedScope =
            userId === scope.userId
                ? scope
                : { userId, organization: await isMeetOrgOwner(tx, userId) };
        for (let offset = 0; offset < conferences.length; offset += 4000) {
            const snapshotIds = await findDisagreeingMeetSnapshots(
                tx,
                affectedScope,
                conferences.slice(offset, offset + 4000),
                now,
            );
            await markMeetSnapshotsConflicting(tx, userId, snapshotIds);
        }
        for (const copy of copies) {
            await tx
                .delete(meetRosterMembers)
                .where(
                    and(
                        eq(meetRosterMembers.userId, copy.userId),
                        eq(meetRosterMembers.snapshotId, copy.id),
                        inArray(meetRosterMembers.googleIdHash, hashes),
                    ),
                );
            if (copy.state !== "erased" && !copy.pruned)
                await tx
                    .update(meetRosterSnapshots)
                    .set({ pruned: true })
                    .where(
                        and(
                            eq(meetRosterSnapshots.userId, copy.userId),
                            eq(meetRosterSnapshots.id, copy.id),
                        ),
                    );
        }
    }
}
