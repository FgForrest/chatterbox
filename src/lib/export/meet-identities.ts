import { createHash } from "node:crypto";
import { and, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db";
import {
    googleMeetAccountHash,
    hasScopedMeetArchiveData,
    liveMeetEvidence,
    liveMeetSnapshot,
    type MeetTx,
} from "@/db/queries/meet-identities";
import {
    chatterItems,
    meetPersonUnlinks,
    meetRosterMembers,
    meetRosterSnapshots,
    meetSpeakerEvidence,
    people,
    recordings,
    transcriptions,
    transcriptSpeakers,
    users,
} from "@/db/schema";
import { decryptText, encryptText } from "@/lib/encryption/fields";
import { AppError, ErrorCode } from "@/lib/errors";
import {
    type ArchiveScope,
    isPublishedArchive,
    scopeUserId,
} from "@/lib/export/archive-scope";
import {
    insertMeetSnapshot,
    lockMeetSource,
    type MeetSourceVersion,
    meetRecorderEmailHash,
    meetSnapshotFor,
    readMeetSnapshotConference,
} from "@/lib/knowledge/meet-identities";
import { lockOrgPeopleShared } from "@/lib/knowledge/org-people";
import { transcriptSpeakerLabels } from "@/lib/knowledge/speaker-labels";
import { sharedItemCondition } from "@/lib/sharing/shared";
import { readTranscriptTurns } from "@/lib/transcription/read-turns";

const id = z.string().min(1).max(128);
const fingerprint = z.string().regex(/^[a-f0-9]{64}$/);
const googleUserId = z
    .string()
    .max(512)
    .regex(/^users\/[A-Za-z0-9_-]+$/);
const conferenceResource = z
    .string()
    .max(512)
    .regex(/^conferenceRecords\/[A-Za-z0-9_-]+$/);
const answer = z
    .object({
        transcriptionId: id,
        transcriptFingerprint: fingerprint,
        label: z.string().min(1).max(64),
        personId: id,
        recorder: z.boolean(),
    })
    .strict();
const source = z
    .object({
        recordingId: id,
        recordingFingerprint: fingerprint,
        generation: z.number().int().min(0).max(2147483647),
        conferenceName: conferenceResource,
        conferenceEnd: z.iso.datetime(),
        googleUserIds: z.array(googleUserId).max(20_000),
        state: z.enum(["valid", "conflicting", "erased"]),
        pruned: z.boolean().default(false),
        answers: z.array(answer).max(5000),
    })
    .strict();
const veto = z.object({ personId: id, googleUserId }).strict();
export const MEET_IDENTITIES_RESTORE_MAX_BYTES = 16 * 1024 * 1024;

export const meetIdentityRestoreInput = z
    .object({
        archive: z
            .object({
                version: z.literal(1),
                scope: z.enum(["personal", "organization"]),
                sources: z.array(source).max(500),
                unlinks: z.array(veto).max(10_000),
            })
            .strict(),
        recordingIds: z.record(id, id),
        transcriptionIds: z.record(id, id),
        personIds: z.record(id, id),
    })
    .strict();

type RestoreInput = z.infer<typeof meetIdentityRestoreInput>;
type MeetArchive = RestoreInput["archive"];
type ArchiveAnswer = z.infer<typeof answer>;

function hash(value: unknown) {
    return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function recordingFingerprint({
    audioMd5,
    start,
    end,
}: Pick<MeetSourceVersion, "audioMd5" | "start" | "end">) {
    return hash([audioMd5, start.toISOString(), end.toISOString()]);
}

function transcriptFingerprint(
    transcript: Pick<
        typeof transcriptions.$inferSelect,
        "audioMd5" | "source" | "text" | "turns"
    >,
) {
    return hash([
        transcript.source,
        transcript.audioMd5,
        decryptText(transcript.text),
        readTranscriptTurns(transcript),
    ]);
}

/** Reads current roster data in the caller’s short, consistent sidecar transaction. */
export async function collectMeetIdentityArchive(
    executor: Pick<typeof db, "select"> | undefined,
    scope: ArchiveScope,
    recordingIds: string[],
    archivedTranscripts: Pick<
        typeof transcriptions.$inferSelect,
        "id" | "revision" | "audioMd5" | "source" | "text" | "turns"
    >[],
    archivedPersonIds?: ReadonlySet<string>,
): Promise<MeetArchive | null> {
    if (isPublishedArchive(scope)) return null;
    const userId = scopeUserId(scope);
    if (!executor) {
        if (!(await hasScopedMeetArchiveData(userId, recordingIds.length > 0)))
            return null;
        return db.transaction(
            (tx) =>
                collectMeetIdentityArchive(
                    tx,
                    scope,
                    recordingIds,
                    archivedTranscripts,
                    archivedPersonIds,
                ),
            { isolationLevel: "repeatable read", accessMode: "read only" },
        );
    }
    const predicate = liveMeetSnapshot({
        userId,
        organization: scope.kind === "organization",
    });
    const [snapshots, unlinks] = await Promise.all([
        recordingIds.length
            ? executor
                  .select({
                      snapshot: meetRosterSnapshots,
                      start: chatterItems.occurredAt,
                      end: recordings.endTime,
                  })
                  .from(meetRosterSnapshots)
                  .innerJoin(
                      recordings,
                      eq(recordings.id, meetRosterSnapshots.recordingId),
                  )
                  .innerJoin(chatterItems, eq(chatterItems.id, recordings.id))
                  .where(and(predicate, inArray(recordings.id, recordingIds)))
                  .orderBy(recordings.id)
            : [],
        executor
            .select({
                personId: meetPersonUnlinks.personId,
                resource: meetPersonUnlinks.googleUserId,
            })
            .from(meetPersonUnlinks)
            .innerJoin(people, eq(people.id, meetPersonUnlinks.personId))
            .where(
                and(
                    eq(meetPersonUnlinks.userId, userId),
                    eq(people.userId, userId),
                    isNull(people.mergedIntoId),
                ),
            )
            .orderBy(
                meetPersonUnlinks.personId,
                meetPersonUnlinks.googleIdHash,
            ),
    ]);
    const snapshotIds = snapshots.map(({ snapshot }) => snapshot.id);
    const archived = new Map(archivedTranscripts.map((row) => [row.id, row]));
    const [members, evidence] = snapshotIds.length
        ? await Promise.all([
              executor
                  .select({
                      snapshotId: meetRosterMembers.snapshotId,
                      account: meetRosterMembers.googleUserId,
                  })
                  .from(meetRosterMembers)
                  .where(
                      and(
                          eq(meetRosterMembers.userId, userId),
                          inArray(meetRosterMembers.snapshotId, snapshotIds),
                      ),
                  )
                  .orderBy(
                      meetRosterMembers.snapshotId,
                      meetRosterMembers.googleIdHash,
                  ),
              executor
                  .select({
                      snapshotId: meetSpeakerEvidence.snapshotId,
                      transcriptionId: meetSpeakerEvidence.transcriptionId,
                      label: meetSpeakerEvidence.label,
                      personId: meetSpeakerEvidence.personId,
                      recorder: meetSpeakerEvidence.recorder,
                      transcriptRevision:
                          meetSpeakerEvidence.transcriptRevision,
                  })
                  .from(meetSpeakerEvidence)
                  .innerJoin(
                      meetRosterSnapshots,
                      eq(
                          meetRosterSnapshots.id,
                          meetSpeakerEvidence.snapshotId,
                      ),
                  )
                  .innerJoin(
                      transcriptions,
                      eq(
                          transcriptions.id,
                          meetSpeakerEvidence.transcriptionId,
                      ),
                  )
                  .innerJoin(
                      transcriptSpeakers,
                      and(
                          eq(
                              transcriptSpeakers.transcriptionId,
                              meetSpeakerEvidence.transcriptionId,
                          ),
                          eq(
                              transcriptSpeakers.label,
                              meetSpeakerEvidence.label,
                          ),
                      ),
                  )
                  .innerJoin(
                      people,
                      eq(people.id, meetSpeakerEvidence.personId),
                  )
                  .where(
                      and(
                          eq(meetSpeakerEvidence.userId, userId),
                          inArray(meetSpeakerEvidence.snapshotId, snapshotIds),
                          liveMeetEvidence,
                      ),
                  )
                  .orderBy(
                      meetSpeakerEvidence.transcriptionId,
                      meetSpeakerEvidence.label,
                  ),
          ])
        : [[], []];
    const memberLists = new Map<string, string[]>();
    for (const { snapshotId, account } of members) {
        const list = memberLists.get(snapshotId) ?? [];
        list.push(decryptText(account));
        memberLists.set(snapshotId, list);
    }
    const answerLists = new Map<string, ArchiveAnswer[]>();
    const fingerprints = new Map<string, string>();
    for (const { snapshotId, transcriptRevision, ...row } of evidence) {
        const transcript = archived.get(row.transcriptionId);
        if (
            !transcript ||
            transcript.revision !== transcriptRevision ||
            (archivedPersonIds && !archivedPersonIds.has(row.personId))
        )
            continue;
        const fingerprint =
            fingerprints.get(row.transcriptionId) ??
            transcriptFingerprint(transcript);
        fingerprints.set(row.transcriptionId, fingerprint);
        const list = answerLists.get(snapshotId) ?? [];
        list.push({ ...row, transcriptFingerprint: fingerprint });
        answerLists.set(snapshotId, list);
    }
    const sources = snapshots.map(({ snapshot, start, end }) => ({
        recordingId: snapshot.recordingId,
        generation: snapshot.generation,
        recordingFingerprint: recordingFingerprint({
            audioMd5: snapshot.audioMd5,
            start,
            end,
        }),
        conferenceName: readMeetSnapshotConference(snapshot).name,
        conferenceEnd: snapshot.conferenceEnd.toISOString(),
        googleUserIds: (memberLists.get(snapshot.id) ?? []).sort(),
        state: snapshot.state,
        pruned: snapshot.pruned,
        answers: answerLists.get(snapshot.id) ?? [],
    }));
    const filtered = unlinks.flatMap(({ personId, resource }) =>
        !archivedPersonIds || archivedPersonIds.has(personId)
            ? [{ personId, googleUserId: decryptText(resource) }]
            : [],
    );
    return sources.length || filtered.length
        ? { version: 1, scope: scope.kind, sources, unlinks: filtered }
        : null;
}

function mapped(
    mapping: Record<string, string>,
    oldId: string,
): string | undefined {
    return Object.hasOwn(mapping, oldId) ? mapping[oldId] : undefined;
}

async function restoreSource(
    tx: MeetTx,
    scope: ArchiveScope,
    input: RestoreInput,
    row: MeetArchive["sources"][number],
    recordingId: string,
) {
    const userId = scopeUserId(scope);
    const [recording] = await tx
        .select({ ownerId: recordings.userId, ownerEmail: users.email })
        .from(recordings)
        .innerJoin(users, eq(users.id, recordings.userId))
        .where(
            and(
                eq(recordings.id, recordingId),
                scope.kind === "personal"
                    ? eq(recordings.userId, userId)
                    : sharedItemCondition(userId, recordings.id, true),
            ),
        );
    if (!recording) return null;
    const key = { ownerId: recording.ownerId, recordingId };
    const current = await lockMeetSource(tx, key);
    if (
        !current ||
        current.eventChoice !== null ||
        current.generation > row.generation ||
        recordingFingerprint(current) !== row.recordingFingerprint
    )
        return null;
    if (scope.kind === "organization") {
        const [published] = await tx
            .select({ id: chatterItems.id })
            .from(chatterItems)
            .where(
                and(
                    eq(chatterItems.id, recordingId),
                    eq(chatterItems.userId, key.ownerId),
                    sharedItemCondition(userId, chatterItems.id, true),
                ),
            );
        if (!published) return null;
    }
    const capture = {
        conferenceName: row.conferenceName,
        conferenceEnd: new Date(row.conferenceEnd),
        googleUserIds: row.googleUserIds,
    };
    if (
        capture.conferenceEnd < current.start ||
        capture.conferenceEnd > new Date() ||
        (row.state !== "valid" && row.answers.length)
    )
        return null;
    if (
        (await meetSnapshotFor(tx, userId, key)) ||
        (userId !== key.ownerId &&
            (await meetSnapshotFor(tx, key.ownerId, key)))
    )
        return null;

    const answers: (typeof meetSpeakerEvidence.$inferInsert)[] = [];
    const validated = new Set<string>();
    const snapshot = await insertMeetSnapshot(
        tx,
        key,
        userId,
        current,
        capture,
        { state: row.state, pruned: row.pruned, restored: true },
    );
    const transcriptIds = [
        ...new Set(
            row.answers.flatMap(({ transcriptionId }) => {
                const id = mapped(input.transcriptionIds, transcriptionId);
                return id ? [id] : [];
            }),
        ),
    ].sort();
    const rows = transcriptIds.length
        ? await tx
              .select()
              .from(transcriptions)
              .where(
                  and(
                      eq(transcriptions.recordingId, recordingId),
                      eq(transcriptions.userId, key.ownerId),
                      inArray(transcriptions.id, transcriptIds),
                  ),
              )
              .orderBy(transcriptions.id)
              .for("update")
        : [];
    const transcripts = new Map(
        rows.map((transcript) => [
            transcript.id,
            {
                revision: transcript.revision,
                fingerprint: transcriptFingerprint(transcript),
                labels: new Set(transcriptSpeakerLabels(transcript)),
            },
        ]),
    );
    const confirmed = rows.length
        ? await tx
              .select({
                  transcriptionId: transcriptSpeakers.transcriptionId,
                  label: transcriptSpeakers.label,
                  personId: transcriptSpeakers.personId,
                  recorder: transcriptSpeakers.meetRecorder,
                  personEmailHash: people.primaryEmailHash,
              })
              .from(transcriptSpeakers)
              .innerJoin(people, eq(people.id, transcriptSpeakers.personId))
              .innerJoin(
                  transcriptions,
                  eq(transcriptions.id, transcriptSpeakers.transcriptionId),
              )
              .where(
                  and(
                      inArray(
                          transcriptSpeakers.transcriptionId,
                          rows.map(({ id }) => id),
                      ),
                      eq(transcriptSpeakers.userId, key.ownerId),
                      eq(transcriptions.userId, key.ownerId),
                      eq(transcriptions.recordingId, recordingId),
                      eq(transcriptSpeakers.status, "confirmed"),
                      eq(transcriptSpeakers.markedUnknown, false),
                      isNotNull(transcriptSpeakers.confirmedByUserId),
                      eq(
                          transcriptSpeakers.meetConfirmationRevision,
                          transcriptions.revision,
                      ),
                      eq(
                          transcriptSpeakers.meetConfirmationGeneration,
                          current.generation,
                      ),
                      eq(people.userId, userId),
                      isNull(people.mergedIntoId),
                  ),
              )
        : [];
    const speakers = new Map(
        confirmed.map((row) => [
            JSON.stringify([row.transcriptionId, row.label]),
            row,
        ]),
    );
    const ownerEmailHash = meetRecorderEmailHash(recording.ownerEmail);
    for (const entry of row.answers) {
        const transcriptionId = mapped(
            input.transcriptionIds,
            entry.transcriptionId,
        );
        const personId = mapped(input.personIds, entry.personId);
        if (!transcriptionId || !personId) continue;
        const transcript = transcripts.get(transcriptionId);
        if (
            !transcript ||
            transcript.fingerprint !== entry.transcriptFingerprint ||
            !transcript.labels.has(entry.label)
        )
            continue;
        const labelKey = JSON.stringify([transcriptionId, entry.label]);
        if (validated.has(labelKey)) continue;
        const speaker = speakers.get(labelKey);
        if (speaker?.personId !== personId) continue;
        validated.add(labelKey);
        answers.push({
            userId,
            snapshotId: snapshot.id,
            transcriptionId,
            transcriptRevision: transcript.revision,
            label: entry.label,
            personId,
            recorder:
                entry.recorder ||
                speaker.recorder ||
                (ownerEmailHash !== null &&
                    speaker.personEmailHash === ownerEmailHash),
        });
    }
    for (let offset = 0; offset < answers.length; offset += 4000) {
        await tx
            .insert(meetSpeakerEvidence)
            .values(answers.slice(offset, offset + 4000));
    }
    return answers.length;
}

/** Restores a bounded account-scope batch after its mapped dependencies exist. */
export async function restoreMeetIdentityArchive(
    scope: ArchiveScope,
    input: RestoreInput,
) {
    if (isPublishedArchive(scope) || scope.kind !== input.archive.scope)
        throw new AppError(
            ErrorCode.INVALID_INPUT,
            "Meet identity archive scope does not match",
            400,
        );
    const userId = scopeUserId(scope);
    return db.transaction(async (tx) => {
        await lockOrgPeopleShared(tx);
        const result = {
            sources: 0,
            skippedSources: 0,
            answers: 0,
            skippedAnswers: 0,
            unlinks: 0,
            skippedUnlinks: 0,
        };
        const vetoPeople = [
            ...new Set(
                input.archive.unlinks.flatMap(({ personId }) => {
                    const id = mapped(input.personIds, personId);
                    return id ? [id] : [];
                }),
            ),
        ];
        const live = new Set(
            vetoPeople.length
                ? (
                      await tx
                          .select({ id: people.id })
                          .from(people)
                          .where(
                              and(
                                  eq(people.userId, userId),
                                  isNull(people.mergedIntoId),
                                  inArray(people.id, vetoPeople),
                              ),
                          )
                  ).map(({ id }) => id)
                : [],
        );
        const unlinks = input.archive.unlinks
            .flatMap(({ personId, googleUserId }) => {
                const destination = mapped(input.personIds, personId);
                return destination && live.has(destination)
                    ? [
                          {
                              userId,
                              personId: destination,
                              googleIdHash: googleMeetAccountHash(
                                  userId,
                                  googleUserId,
                              ),
                              googleUserId: encryptText(googleUserId),
                          },
                      ]
                    : [];
            })
            .sort(
                (a, b) =>
                    a.personId.localeCompare(b.personId) ||
                    a.googleIdHash.localeCompare(b.googleIdHash),
            );
        for (let offset = 0; offset < unlinks.length; offset += 4000) {
            const inserted = await tx
                .insert(meetPersonUnlinks)
                .values(unlinks.slice(offset, offset + 4000))
                .onConflictDoNothing()
                .returning({ actionId: meetPersonUnlinks.actionId });
            result.unlinks += inserted.length;
        }
        result.skippedUnlinks = input.archive.unlinks.length - result.unlinks;
        const sources = input.archive.sources
            .map((row) => ({
                row,
                recordingId: mapped(input.recordingIds, row.recordingId),
            }))
            .sort((a, b) =>
                (a.recordingId ?? "").localeCompare(b.recordingId ?? ""),
            );
        for (const { row, recordingId } of sources) {
            const restored = recordingId
                ? await restoreSource(tx, scope, input, row, recordingId)
                : null;
            if (restored === null) result.skippedSources++;
            else result.sources++;
            result.answers += restored ?? 0;
            result.skippedAnswers += row.answers.length - (restored ?? 0);
        }
        return result;
    });
}
