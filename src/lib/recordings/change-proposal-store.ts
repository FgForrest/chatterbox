/**
 * How changes proposed for a person's recordings are stored
 * (`change-proposals.ts` proposes and applies them), and how what they say of
 * a recording is taken out when it is erased.
 */
import { and, arrayContains, asc, eq } from "drizzle-orm";
import { z } from "zod";
import type { db } from "@/db";
import { recordingChangeProposals } from "@/db/schema";
import {
    decryptJsonField,
    encryptJsonField,
    encryptText,
} from "@/lib/encryption/fields";
import { MAX_SPEAKER_LABEL_LENGTH } from "@/lib/knowledge/speaker-label-rules";
import { MAX_RECORDING_TITLE_LENGTH } from "@/lib/recordings/filename";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Changes one proposal carries at most. */
export const MAX_RECORDING_CHANGES = 50;
export const MAX_RECORDING_PROPOSAL_TITLE = 120;
export const MAX_RECORDING_CHANGE_REASON = 500;

/** What a person's agent may propose for their recordings and private folders. */
export const RECORDING_CHANGE_OPS = [
    "file",
    "move",
    "rename",
    "name_speaker",
    "rename_folder",
    "move_folder",
    "delete_folder",
    "file_in_organization",
] as const;
export type RecordingChangeOp = (typeof RECORDING_CHANGE_OPS)[number];

/** What a proposal is called once what it says of a recording had to go. */
export const FORGOTTEN = "…";
const FORMAT_VERSION = 1;
/** Longest quote a name of a speaker rests on; shorter ones than the least say too little. */
export const MAX_SPEAKER_QUOTE = 300;
export const MIN_SPEAKER_QUOTE = 8;
/** Longer than any name of a person the app takes. */
const MAX_PERSON_NAME = 500;
/** Longer than any folder name the app takes. */
const MAX_FOLDER_NAME = 200;

const idSchema = z.string().min(1).max(200);
const targetSchema = z.union([
    z.object({ id: idSchema }),
    // Found or made in `parent` once the change is applied; "" when forgotten.
    z.object({
        parent: idSchema,
        name: z.string().max(MAX_FOLDER_NAME),
    }),
]);
const reasonSchema = z.string().max(MAX_RECORDING_CHANGE_REASON).nullable();
const changeSchema = z.discriminatedUnion("op", [
    z.object({
        op: z.literal("file"),
        recording: idSchema,
        folder: targetSchema,
        reason: reasonSchema,
    }),
    z.object({
        op: z.literal("move"),
        recording: idSchema,
        from: idSchema,
        folder: targetSchema,
        reason: reasonSchema,
    }),
    z.object({
        op: z.literal("rename"),
        recording: idSchema,
        // "" when forgotten.
        title: z.string().max(MAX_RECORDING_TITLE_LENGTH),
        reason: reasonSchema,
    }),
    z.object({
        op: z.literal("name_speaker"),
        recording: idSchema,
        // The version of the transcript the label belongs to.
        transcript: idSchema,
        revision: z.number().int().min(0),
        label: z.string().max(MAX_SPEAKER_LABEL_LENGTH),
        person: z.union([
            z.object({ id: idSchema }),
            // Found or made once the change is applied, then `made`; "" when forgotten.
            z.object({
                name: z.string().max(MAX_PERSON_NAME),
                made: idSchema.optional(),
            }),
        ]),
        // What is said that tells who it is; "" when forgotten.
        quote: z.string().max(MAX_SPEAKER_QUOTE),
        reason: reasonSchema,
    }),
    z.object({
        op: z.literal("rename_folder"),
        subject: idSchema,
        name: z.string().max(MAX_FOLDER_NAME),
        reason: reasonSchema,
    }),
    z.object({
        op: z.literal("move_folder"),
        subject: idSchema,
        // The folder it goes into; the root is one.
        folder: targetSchema,
        reason: reasonSchema,
    }),
    z.object({
        op: z.literal("delete_folder"),
        subject: idSchema,
        reason: reasonSchema,
    }),
    z.object({
        op: z.literal("file_in_organization"),
        recording: idSchema,
        // Folders of the Organization; it leaves `from`, when there is one.
        folder: idSchema,
        from: idSchema.nullable(),
        reason: reasonSchema,
    }),
]);

/** Where a recording or a folder goes: a folder, or one of a name in a folder. */
export type FilingTarget = z.infer<typeof targetSchema>;
/** One change a proposal asks for. */
export type RecordingChange = z.infer<typeof changeSchema>;
/** One about a folder; the others are about a recording. */
export type FolderChange = Extract<RecordingChange, { subject: string }>;

export function isFolderChange(
    change: RecordingChange,
): change is FolderChange {
    return "subject" in change;
}

const storedChangeSchema = z.object({
    change: changeSchema,
    /** Of a rename: the hash of the title it was proposed for. */
    titleHash: z.string().max(64).optional(),
    /** Of a named speaker: what a person had answered about them; absent when nothing. */
    answered: z
        .object({ person: idSchema.nullable(), unknown: z.boolean() })
        .optional(),
    /** Of a named speaker: who says the quote, and about when. */
    quoted: z
        .object({
            label: z.string().max(MAX_SPEAKER_LABEL_LENGTH),
            ms: z.number().int().min(0).nullable(),
        })
        .optional(),
    /** Of a change to a folder: what it was called and where it was then. */
    was: z
        .object({ name: z.string().max(MAX_FOLDER_NAME), parent: idSchema })
        .optional(),
    /** Of one filed into the Organization: whether only some people could read the folder then. */
    organization: z.object({ restricted: z.boolean() }).optional(),
});
export type StoredChange = z.infer<typeof storedChangeSchema>;

/** Longest client id kept, as much as a restore takes. */
export const MAX_CLIENT_ID = 200;

/** Why a change was not applied. */
export const STALE_REASONS = [
    "changed",
    "conflict",
    "gone",
    "not_empty",
    "restored",
] as const;

const outcomeSchema = z.object({
    state: z.enum(["applied", "declined", "stale"]),
    at: z.string().max(40),
    /** Why a stale one was not applied. */
    reason: z.enum(STALE_REASONS).optional(),
    /** The client through which the person's agent passed on their decision; absent when they decided in the app. */
    via: z.string().max(MAX_CLIENT_ID).optional(),
});
/**
 * What became of a change. A `stale` one was not applied: `changed`, the
 * recording or folder is not where or what it was; `conflict`, the app
 * refuses it now; `gone`, the recording or what the change said of it was
 * erased, or the folder deleted; `not_empty`, the folder to delete is in use;
 * `restored`, it came undecided from a backup.
 */
export type RecordingChangeOutcome = z.infer<typeof outcomeSchema>;
export type StaleReason = NonNullable<RecordingChangeOutcome["reason"]>;

export const storedChangesSchema = z.object({
    version: z.literal(FORMAT_VERSION),
    changes: z.array(storedChangeSchema).min(1).max(MAX_RECORDING_CHANGES),
});
export const storedOutcomesSchema = z.object({
    version: z.literal(FORMAT_VERSION),
    outcomes: z.array(outcomeSchema.nullable()).max(MAX_RECORDING_CHANGES),
});

export function readChanges(value: unknown): StoredChange[] {
    return storedChangesSchema.parse(decryptJsonField(value)).changes;
}

export function readOutcomes(
    value: unknown,
    length: number,
): (RecordingChangeOutcome | null)[] {
    const outcomes =
        value === null
            ? []
            : storedOutcomesSchema.parse(decryptJsonField(value)).outcomes;
    return Array.from({ length }, (_, index) => outcomes[index] ?? null);
}

export function storedChanges(changes: readonly StoredChange[]) {
    return encryptJsonField(
        storedChangesSchema.parse({ version: FORMAT_VERSION, changes }),
    );
}

export function storedOutcomes(
    outcomes: readonly (RecordingChangeOutcome | null)[],
) {
    return {
        outcomes: encryptJsonField(
            storedOutcomesSchema.parse({ version: FORMAT_VERSION, outcomes }),
        ),
        openChanges: outcomes.filter((outcome) => !outcome).length,
    };
}

export function recordingIdsOf(changes: readonly StoredChange[]): string[] {
    const ids = changes.flatMap(({ change }) =>
        isFolderChange(change) ? [] : change.recording,
    );
    return [...new Set(ids)].sort();
}

export function outcomeNow(
    state: RecordingChangeOutcome["state"],
    reason?: StaleReason,
): RecordingChangeOutcome {
    return {
        state,
        at: new Date().toISOString(),
        ...(reason ? { reason } : {}),
    };
}

/**
 * Take what the owner's proposals say of a recording out of them, decided
 * ones included: the proposed title, the hash of its present one, the
 * name of a folder to be made for it, who its speakers are said to be and the
 * words that tell it, the reason, and the proposal's own title and the reasons
 * of its changes to folders, which may speak of it. An open change that then
 * says nothing, or whose recording is gone, is stale.
 *
 * Under the recording's lock, which proposing and applying take before a
 * proposal's row.
 */
export async function forgetRecordingInProposalsInTx(
    tx: Tx,
    userId: string,
    recordingId: string,
    { deleted }: { deleted: boolean },
): Promise<void> {
    const rows = await tx
        .select()
        .from(recordingChangeProposals)
        .where(
            and(
                eq(recordingChangeProposals.userId, userId),
                arrayContains(recordingChangeProposals.recordingIds, [
                    recordingId,
                ]),
            ),
        )
        .orderBy(asc(recordingChangeProposals.id))
        .for("update");
    for (const row of rows) {
        const changes = readChanges(row.changes);
        const outcomes = readOutcomes(row.outcomes, changes.length);
        for (const [index, stored] of changes.entries()) {
            const { change } = stored;
            if (isFolderChange(change)) {
                change.reason = null;
                continue;
            }
            if (change.recording !== recordingId) continue;
            delete stored.titleHash;
            let says = true;
            change.reason = null;
            if (change.op === "rename") {
                change.title = "";
                says = false;
            } else if (change.op === "name_speaker") {
                change.person = { name: "" };
                change.quote = "";
                delete stored.answered;
                delete stored.quoted;
                says = false;
            } else if (
                change.op !== "file_in_organization" &&
                !("id" in change.folder)
            ) {
                change.folder.name = "";
                says = false;
            }
            if (deleted || !says) {
                outcomes[index] ??= outcomeNow("stale", "gone");
            }
        }
        await tx
            .update(recordingChangeProposals)
            .set({
                title: encryptText(FORGOTTEN),
                changes: storedChanges(changes),
                ...storedOutcomes(outcomes),
            })
            .where(
                and(
                    eq(recordingChangeProposals.id, row.id),
                    eq(recordingChangeProposals.userId, userId),
                ),
            );
    }
}
