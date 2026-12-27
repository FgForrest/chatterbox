/**
 * Names an agent proposes for the speakers of a person's own recordings: what
 * a recording's speakers are now, whether a proposed name and the words it
 * rests on hold, and who a change names once it is applied. Storing and
 * deciding proposals is `change-proposals.ts`.
 */
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import { db } from "@/db";
import {
    mailPendingShares,
    people,
    transcriptions,
    transcriptSpeakers,
} from "@/db/schema";
import { decryptText } from "@/lib/encryption/fields";
import { normalizeName } from "@/lib/knowledge/name-match";
import { visibleOwnerCondition } from "@/lib/knowledge/org-people";
import { listPeople, type Person } from "@/lib/knowledge/people";
import { checkPersonName } from "@/lib/knowledge/person-name-check";
import type { SpeakerAnswer } from "@/lib/knowledge/speaker-changes";
import { speakerKey } from "@/lib/knowledge/speaker-label-rules";
import { transcriptSpeakerLabels } from "@/lib/knowledge/speaker-labels";
import { correctionOverlay } from "@/lib/learn/llm-input";
import { renderTurnsForPeople } from "@/lib/learn/render";
import type {
    RecordingChange,
    StaleReason,
    StoredChange,
} from "@/lib/recordings/change-proposal-store";
import { paragraphsOf } from "@/lib/topics/timeline";
import { parseSpeakerTurns } from "@/lib/transcription/diarization";
import { readTranscriptTurns } from "@/lib/transcription/read-turns";
import {
    getPreferredTranscriptSource,
    resolvePrimaryTranscript,
} from "@/lib/v1/serialize";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Executor = Pick<typeof db, "select">;

export type SpeakerChange = Extract<RecordingChange, { op: "name_speaker" }>;

/** What a person answered about a speaker; null while nobody did. */
export type SpeakerAnswered = NonNullable<StoredChange["answered"]>;

interface OwnTurn {
    label: string;
    /** As people read it, its corrections applied, and as it was transcribed. */
    texts: string[];
    /** Where its paragraphs start; none when it has no times. */
    paragraphs: { charStart: number; startMs: number }[];
    startMs: number | null;
    endMs: number | null;
}

/** The transcript of a person's own recording that they and their agent read. */
export interface OwnTranscript {
    id: string;
    revision: number;
    /** Speakers that can be named, in the order they first speak. */
    labels: string[];
    turns: OwnTurn[];
}

/** The transcript of the user's own recording that the app shows them first; null when there is none. */
export async function ownTranscript(
    userId: string,
    recordingId: string,
): Promise<OwnTranscript | null> {
    const [rows, preferred] = await Promise.all([
        db
            .select()
            .from(transcriptions)
            .where(
                and(
                    eq(transcriptions.recordingId, recordingId),
                    eq(transcriptions.userId, userId),
                ),
            )
            .orderBy(asc(transcriptions.createdAt), asc(transcriptions.id)),
        getPreferredTranscriptSource(userId),
    ]);
    const row = resolvePrimaryTranscript(rows, preferred);
    if (!row) return null;
    const { id, revision } = row;
    const labels = transcriptSpeakerLabels(row);
    const stored = readTranscriptTurns(row);
    if (!stored) {
        const parsed = parseSpeakerTurns(decryptText(row.text)) ?? [];
        return {
            id,
            revision,
            labels,
            turns: parsed.map((turn) => ({
                label: speakerKey(turn.speaker),
                texts: [turn.text],
                paragraphs: [],
                startMs: null,
                endMs: null,
            })),
        };
    }
    const corrections = await correctionOverlay(
        { id, userId, recordingId, revision },
        { pending: false, turns: stored },
    );
    const read = renderTurnsForPeople(stored, corrections);
    const { paragraphs } = paragraphsOf(stored);
    return {
        id,
        revision,
        labels,
        turns: stored.map((turn, index) => ({
            label: speakerKey(turn.speaker),
            texts: [read[index]?.text ?? turn.text, turn.text],
            paragraphs: paragraphs.filter(
                ({ turnIndex }) => turnIndex === index,
            ),
            startMs: turn.startMs,
            endMs: turn.endMs,
        })),
    };
}

function comparable(text: string): string {
    return text
        .normalize("NFC")
        .toLowerCase()
        .replace(/[„“”«»]/gu, '"')
        .replace(/[‘’‚]/gu, "'")
        .replace(/\s+/gu, " ")
        .trim();
}

/** Who said the words a name rests on, and about when; null when nobody did. */
export function findQuote(
    { turns }: OwnTranscript,
    quote: string,
): StoredChange["quoted"] | null {
    const wanted = comparable(quote);
    if (!wanted) return null;
    for (const turn of turns) {
        for (const text of turn.texts) {
            const read = comparable(text);
            const at = read.indexOf(wanted);
            if (at < 0) continue;
            const offset = (at / read.length) * text.length;
            const paragraph = turn.paragraphs.findLast(
                ({ charStart }) => charStart <= offset,
            );
            const ms = paragraph?.startMs ?? turn.startMs;
            return {
                label: turn.label,
                ms: ms === null ? null : Math.max(0, Math.round(ms)),
            };
        }
    }
    return null;
}

/** What people answered about the speakers of the user's own transcripts, by transcript and label. */
export async function speakerAnswers(
    executor: Executor,
    userId: string,
    transcriptIds: readonly string[],
): Promise<Map<string, SpeakerAnswered>> {
    if (transcriptIds.length === 0) return new Map();
    const rows = await executor
        .select({
            transcript: transcriptSpeakers.transcriptionId,
            label: transcriptSpeakers.label,
            person: transcriptSpeakers.personId,
            unknown: transcriptSpeakers.markedUnknown,
        })
        .from(transcriptSpeakers)
        .where(
            and(
                eq(transcriptSpeakers.userId, userId),
                inArray(transcriptSpeakers.transcriptionId, [
                    ...new Set(transcriptIds),
                ]),
                eq(transcriptSpeakers.status, "confirmed"),
            ),
        );
    return new Map(
        rows
            // One that lost its person is no answer.
            .filter((row) => row.person !== null || row.unknown)
            .map(({ transcript, label, person, unknown }) => [
                answerKey(transcript, label),
                { person, unknown },
            ]),
    );
}

export function answerKey(transcriptId: string, label: string): string {
    return `${transcriptId}\u0000${label}`;
}

/** Names of the people among `ids` the user sees, one merged away under its own id with the name of who it became. */
export async function visiblePeopleNames(
    userId: string,
    ids: readonly string[],
): Promise<Map<string, { name: string; organization: boolean }>> {
    const read = (wanted: readonly string[]) =>
        db
            .select({
                id: people.id,
                userId: people.userId,
                name: people.displayName,
                mergedIntoId: people.mergedIntoId,
            })
            .from(people)
            .where(
                and(
                    inArray(people.id, [...new Set(wanted)]),
                    visibleOwnerCondition(people.userId, userId),
                ),
            );
    if (ids.length === 0) return new Map();
    const rows = await read(ids);
    const merged = rows.flatMap(({ mergedIntoId }) => mergedIntoId ?? []);
    const kept = new Map(
        merged.length > 0
            ? (await read(merged)).map((row) => [row.id, row])
            : [],
    );
    return new Map(
        rows.flatMap((row) => {
            const now = row.mergedIntoId ? kept.get(row.mergedIntoId) : row;
            return now
                ? [
                      [
                          row.id,
                          {
                              name: decryptText(now.name),
                              organization: now.userId !== userId,
                          },
                      ] as const,
                  ]
                : [];
        }),
    );
}

/** Whether everyone a proposal names by id is still somebody the user sees. */
export async function namedPeopleVisible(
    executor: Executor,
    userId: string,
    changes: readonly RecordingChange[],
): Promise<boolean> {
    const ids = [
        ...new Set(
            changes.flatMap((change) =>
                change.op === "name_speaker" && "id" in change.person
                    ? change.person.id
                    : [],
            ),
        ),
    ];
    if (ids.length === 0) return true;
    const rows = await executor
        .select({ id: people.id })
        .from(people)
        .where(
            and(
                inArray(people.id, ids),
                visibleOwnerCondition(people.userId, userId),
                isNull(people.mergedIntoId),
            ),
        );
    return rows.length === ids.length;
}

/** The user's own recordings that wait to be shared with the Organization, among `ids`. */
export async function recordingsWaitingToBeShared(
    userId: string,
    ids: readonly string[],
): Promise<Set<string>> {
    if (ids.length === 0) return new Set();
    const rows = await db
        .select({ id: mailPendingShares.itemId })
        .from(mailPendingShares)
        .where(
            and(
                eq(mailPendingShares.userId, userId),
                inArray(mailPendingShares.itemId, [...new Set(ids)]),
            ),
        );
    return new Set(rows.map(({ id }) => id));
}

/** What the speakers named in a proposal are checked against. */
export interface SpeakerCheckContext {
    transcripts: ReadonlyMap<string, OwnTranscript | null>;
    answers: ReadonlyMap<string, SpeakerAnswered>;
    people: readonly Person[];
}

/** Transcripts read at once. */
const READ_TOGETHER = 5;

export async function speakerCheckContext(
    userId: string,
    changes: readonly RecordingChange[],
    own: ReadonlyMap<string, unknown>,
): Promise<SpeakerCheckContext> {
    const ids = [
        ...new Set(
            changes.flatMap((change) =>
                change.op === "name_speaker" && own.has(change.recording)
                    ? change.recording
                    : [],
            ),
        ),
    ];
    const transcripts = new Map<string, OwnTranscript | null>();
    for (let start = 0; start < ids.length; start += READ_TOGETHER) {
        await Promise.all(
            ids.slice(start, start + READ_TOGETHER).map(async (id) => {
                transcripts.set(id, await ownTranscript(userId, id));
            }),
        );
    }
    const [answers, known] = await Promise.all([
        speakerAnswers(
            db,
            userId,
            [...transcripts.values()].flatMap(
                (transcript) => transcript?.id ?? [],
            ),
        ),
        ids.length > 0 ? listPeople(userId) : [],
    ]);
    return { transcripts, answers, people: known };
}

/** What is wrong with a proposed name of a speaker. */
export interface SpeakerProblem {
    reason:
        | "transcript_changed"
        | "speaker_not_found"
        | "already_named"
        | "person_not_found"
        | "private_person"
        | "person_exists"
        | "invalid_name"
        | "quote_not_found";
    message: string;
}

export function speakerProblem(
    change: SpeakerChange,
    { inOrganization }: { inOrganization: boolean },
    { transcripts, answers, people: known }: SpeakerCheckContext,
): SpeakerProblem | null {
    const transcript = transcripts.get(change.recording);
    if (
        transcript?.id !== change.transcript ||
        transcript.revision !== change.revision
    ) {
        return {
            reason: "transcript_changed",
            message:
                "The recording has no transcript, or another one than this; read `list_recording_speakers` and the transcript again",
        };
    }
    if (!transcript.labels.includes(change.label)) {
        return {
            reason: "speaker_not_found",
            message:
                "The transcript has no such speaker; use `speaker` from `list_recording_speakers`",
        };
    }
    const { person } = change;
    if ("id" in person) {
        const found = known.find(({ id }) => id === person.id);
        if (!found) {
            return {
                reason: "person_not_found",
                message: `${person.id} is not a person in the Almanac they see`,
            };
        }
        if (inOrganization && found.scope !== "org") {
            return {
                reason: "private_person",
                message:
                    "The recording is shared with the Organization, so only a person of its Almanac can be named, or a new one",
            };
        }
        const answered = answers.get(answerKey(transcript.id, change.label));
        if (answered?.person === person.id) {
            return {
                reason: "already_named",
                message: "The speaker is named so already",
            };
        }
    } else {
        if (checkPersonName(person.name).status !== "ok") {
            return {
                reason: "invalid_name",
                message:
                    "A new person needs a first name and a surname; the person can add another name in the app",
            };
        }
        const name = normalizeName(person.name);
        const same = known.filter(
            (each) =>
                (!inOrganization || each.scope === "org") &&
                normalizeName(each.displayName) === name,
        );
        if (same.length > 0) {
            return {
                reason: "person_exists",
                message: `The Almanac has a person of that name, use the id: ${same.map(({ id }) => id).join(", ")}`,
            };
        }
    }
    return findQuote(transcript, change.quote)
        ? null
        : {
              reason: "quote_not_found",
              message:
                  "Nobody says these words in the transcript; quote them exactly, from one turn",
          };
}

/** Why a proposed name no longer fits what it was proposed on; null when it does. */
export async function speakerStaleness(
    executor: Executor,
    userId: string,
    {
        change,
        answered,
    }: { change: SpeakerChange } & Pick<StoredChange, "answered">,
): Promise<StaleReason | null> {
    const { person } = change;
    if ("name" in person && !person.name) return "gone";
    const [transcript] = await executor
        .select({ revision: transcriptions.revision })
        .from(transcriptions)
        .where(
            and(
                eq(transcriptions.id, change.transcript),
                eq(transcriptions.userId, userId),
                eq(transcriptions.recordingId, change.recording),
            ),
        )
        .limit(1);
    if (transcript?.revision !== change.revision) return "changed";
    const answers = await speakerAnswers(executor, userId, [change.transcript]);
    const now = answers.get(answerKey(change.transcript, change.label));
    if (
        now?.person !== answered?.person ||
        (now?.unknown ?? false) !== (answered?.unknown ?? false)
    ) {
        return "changed";
    }
    const id = "id" in person ? person.id : person.made;
    if (!id) return null;
    const [known] = await executor
        .select({ id: people.id })
        .from(people)
        .where(
            and(
                eq(people.id, id),
                visibleOwnerCondition(people.userId, userId),
            ),
        )
        .limit(1);
    return known ? null : "gone";
}

/**
 * Who `userId`'s change names in the Almanac `scopeUserId` writes to, under the
 * proposal's lock: a new person is the one an earlier change of the proposal
 * made, or one who has that name by now, and is made only when there is none.
 * Null when several have it.
 */
export async function speakerAnswerInTx(
    tx: Tx,
    userId: string,
    scopeUserId: string,
    { person }: SpeakerChange,
): Promise<SpeakerAnswer | null> {
    if ("id" in person) return { kind: "name", personId: person.id };
    if (person.made) {
        const [made] = await tx
            .select({ id: people.id, mergedIntoId: people.mergedIntoId })
            .from(people)
            .where(
                and(
                    eq(people.id, person.made),
                    visibleOwnerCondition(people.userId, userId),
                ),
            )
            .limit(1);
        const [usable] = await tx
            .select({ id: people.id })
            .from(people)
            .where(
                and(
                    eq(people.id, made?.mergedIntoId ?? person.made),
                    visibleOwnerCondition(people.userId, scopeUserId),
                    isNull(people.mergedIntoId),
                ),
            )
            .limit(1);
        if (usable) return { kind: "name", personId: usable.id };
    }
    const rows = await tx
        .select({ id: people.id, name: people.displayName })
        .from(people)
        .where(
            and(
                visibleOwnerCondition(people.userId, scopeUserId),
                isNull(people.mergedIntoId),
            ),
        );
    const name = normalizeName(person.name);
    const [found, another] = rows.filter(
        (row) => normalizeName(decryptText(row.name)) === name,
    );
    if (another) return null;
    return found
        ? { kind: "name", personId: found.id }
        : { kind: "name", displayName: person.name };
}
