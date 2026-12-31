import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import unzipper from "unzipper";
import { z } from "zod";
import type { ItemOutcome } from "@/lib/learn/review";
import { SpeakerMeasurementInputError } from "@/lib/learn/speaker-measurement-errors";

const timestamp = z.iso.datetime({ offset: true });
const scope = z.enum(["personal", "organization"]);
const version = z.string().regex(/^\d+\.\d+$/u);
const minimumVersion = [2, 5] as const;
const manifestSchema = z.object({
    version,
    scope,
    userId: z.string().min(1),
    createdAt: timestamp,
    limitations: z.array(z.string()).optional(),
    recordings: z.array(
        z.object({
            id: z.string(),
            confirmedLanguage: z.string().nullish(),
            transcripts: z
                .object({
                    path: z
                        .string()
                        .regex(/^(?!\.{1,2}\/)[^/\\]+\/transcripts\.json$/u)
                        .nullable(),
                })
                .optional(),
        }),
    ),
    learn: z.object({ runs: z.number() }).optional(),
    knowledge: z
        .object({ people: z.number(), attributions: z.number() })
        .optional(),
    entities: z.object({ aliases: z.number() }).optional(),
});

const runSchema = z.object({
    id: z.string(),
    recordingId: z.string(),
    transcriptionId: z.string().nullable(),
    transcriptRevision: z.int(),
    view: z.enum(["private", "org"]),
    status: z.enum([
        "queued",
        "running",
        "ready",
        "finished",
        "failed",
        "superseded",
        "cancelled",
    ]),
    createdAt: timestamp,
    startedAt: timestamp.nullable(),
});

const outcomes = [
    "applied",
    "rejected",
    "not_now",
    "nobody_chosen",
    "answered_since",
    "speaker_not_named",
    "known_elsewhere",
    "already_exists",
    "changed",
    "no_longer_fits",
    "rejected_by_curator",
    "rejected_here",
    "record_not_added",
] as const satisfies readonly ItemOutcome[];

const itemSchema = z.object({
    runId: z.string(),
    kind: z.literal("speaker"),
    preTicked: z.boolean(),
    decision: z.enum(["accepted", "rejected"]).nullable(),
    outcome: z.enum(outcomes).nullable(),
    choice: z
        .union([
            z.object({ personId: z.string() }),
            z.object({ displayName: z.string() }),
            z.object({ unknown: z.literal(true) }),
        ])
        .nullable(),
    payload: z.object({
        label: z.string(),
        personId: z.string().nullable(),
        newRef: z.string().optional(),
        recorder: z.boolean().optional(),
        candidates: z
            .array(z.object({ personId: z.string() }))
            .max(8)
            .optional(),
    }),
});

const newRecordSchema = z.object({
    kind: z.literal("new_record"),
    runId: z.string(),
    outcome: z.enum(outcomes).nullable(),
    choice: z
        .union([
            z.object({ personId: z.string() }),
            z.object({ entityId: z.string() }),
            z.object({ name: z.string() }),
        ])
        .nullable(),
    payload: z.object({ ref: z.string(), kind: z.enum(["person", "entity"]) }),
});

const learnEnvelopeSchema = z.looseObject({
    items: z.array(z.looseObject({ kind: z.string() })),
});

const learnSchema = z.object({
    runs: z.array(runSchema),
    items: z.array(z.discriminatedUnion("kind", [itemSchema, newRecordSchema])),
});

const personSchema = z.object({
    id: z.string(),
    displayName: z.string(),
    mergedIntoId: z.string().nullable(),
});

const peopleSchema = z.object({
    people: z.array(
        personSchema.extend({
            organization: z.boolean(),
            createdAt: timestamp.optional(),
        }),
    ),
    attributions: z.array(
        z.object({
            transcriptionId: z.string(),
            label: z.string(),
            personId: z.string().nullable(),
            status: z.enum(["confirmed", "suggested", "rejected"]),
            source: z.enum(["user", "calendar", "meet", "llm", "heuristic"]),
            markedUnknown: z.boolean(),
        }),
    ),
});

const entitiesSchema = z.object({
    people: z.array(personSchema).default([]),
    aliases: z.array(
        z.object({
            personId: z.string().nullable(),
            kind: z.string(),
            text: z.string(),
        }),
    ),
});

const transcriptsSchema = z.array(
    z.object({
        id: z.string(),
        revision: z.int(),
        detectedLanguage: z.string().nullable(),
        turns: z
            .array(z.object({ speaker: z.string(), text: z.string() }))
            .nullable(),
    }),
);

/** The archive fields used for offline speaker measurement. */
export interface SpeakerMeasurementArchive {
    version: string;
    scope: z.infer<typeof scope>;
    userId: string;
    createdAt: string;
    publishedOnly: boolean;
    runs: z.infer<typeof runSchema>[];
    items: z.infer<typeof itemSchema>[];
    newRecords: z.infer<typeof newRecordSchema>[];
    people: z.infer<typeof peopleSchema>["people"];
    attributions: z.infer<typeof peopleSchema>["attributions"];
    aliases: z.infer<typeof entitiesSchema>["aliases"];
    transcripts: (z.infer<typeof transcriptsSchema>[number] & {
        confirmedLanguage: string | null;
    })[];
}

type ReadEntry = (path: string) => Promise<Buffer | undefined>;

async function openArchive(path: string): Promise<ReadEntry> {
    if ((await stat(path)).isDirectory()) {
        const root = await realpath(path);
        return async (entry) => {
            try {
                const target = await realpath(resolve(root, entry));
                const rel = relative(root, target);
                if (
                    isAbsolute(rel) ||
                    rel === ".." ||
                    rel.startsWith(`..${sep}`)
                )
                    throw new Error("Entry is outside the archive directory");
                return await readFile(target);
            } catch (error) {
                if (
                    error instanceof Error &&
                    "code" in error &&
                    error.code === "ENOENT"
                )
                    return undefined;
                throw error;
            }
        };
    }
    const { files } = await unzipper.Open.file(path);
    const entries = new Map(files.map((file) => [file.path, file]));
    return async (entry) => entries.get(entry)?.buffer();
}

/** Read the JSON needed for measurement from a ZIP or extracted archive directory. */
export async function readSpeakerMeasurementArchive(
    path: string,
    position = 1,
): Promise<SpeakerMeasurementArchive> {
    let archiveLabel = `archive ${position} (unknown scope)`;
    const readEntry = await openArchive(path).catch(() => {
        throw new SpeakerMeasurementInputError(
            `Could not open ZIP or directory for ${archiveLabel}.`,
        );
    });
    const predatesFormat = (section: string) =>
        new SpeakerMeasurementInputError(
            `The backup in ${archiveLabel} predates the required measurement format (${section}). Create a new backup.`,
        );
    async function readJson<T>(
        entry: string,
        schema: z.ZodType<T>,
        required: true,
    ): Promise<T>;
    async function readJson<T>(
        entry: string,
        schema: z.ZodType<T>,
        required: boolean,
    ): Promise<T | undefined>;
    async function readJson<T>(
        entry: string,
        schema: z.ZodType<T>,
        required: boolean,
    ) {
        const section = entry.endsWith("/transcripts.json")
            ? "transcripts.json"
            : entry;
        try {
            const data = await readEntry(entry);
            if (data) return schema.parse(JSON.parse(data.toString("utf8")));
            if (!required) return undefined;
        } catch {
            throw new SpeakerMeasurementInputError(
                `Could not read valid ${section} in ${archiveLabel}.`,
            );
        }
        throw new SpeakerMeasurementInputError(
            `Missing ${section} in ${archiveLabel}.`,
        );
    }

    const raw = await readJson("manifest.json", z.looseObject({}), true);
    const archiveScope = scope.safeParse(raw.scope);
    if (archiveScope.success)
        archiveLabel = `archive ${position} (${archiveScope.data})`;
    const format = version.safeParse(raw.version);
    const [major, minor] = format.success
        ? format.data.split(".").map(Number)
        : [];
    const [minimumMajor, minimumMinor] = minimumVersion;
    if (
        raw.scope === undefined ||
        (major !== undefined &&
            (major < minimumMajor ||
                (major === minimumMajor && (minor ?? 0) < minimumMinor)))
    )
        throw predatesFormat(
            `manifest.json version ${minimumVersion.join(".")}`,
        );
    const parsedManifest = manifestSchema.safeParse(raw);
    if (!parsedManifest.success)
        throw new SpeakerMeasurementInputError(
            `Could not read valid manifest.json in ${archiveLabel}.`,
        );
    const manifest = parsedManifest.data;
    const identity = {
        version: manifest.version,
        scope: manifest.scope,
        userId: manifest.userId,
        createdAt: manifest.createdAt,
        publishedOnly:
            manifest.scope === "organization" &&
            manifest.limitations !== undefined,
    };
    if (identity.publishedOnly)
        return {
            ...identity,
            runs: [],
            items: [],
            newRecords: [],
            people: [],
            attributions: [],
            aliases: [],
            transcripts: [],
        };

    const [learnEnvelope, knowledge, entities] = await Promise.all([
        readJson(
            "knowledge/learn.json",
            learnEnvelopeSchema,
            Boolean(manifest.learn?.runs),
        ),
        readJson(
            "knowledge/people.json",
            peopleSchema,
            Boolean(manifest.knowledge),
        ),
        readJson(
            "knowledge/entities.json",
            entitiesSchema,
            Boolean(manifest.entities),
        ),
    ]);
    const reviewItems = learnEnvelope?.items.filter(
        ({ kind }) => kind === "speaker" || kind === "new_record",
    );
    if (
        major === minimumMajor &&
        minor === minimumMinor &&
        reviewItems?.some(
            (item) =>
                item.kind === "speaker" && !Object.hasOwn(item, "outcome"),
        )
    )
        throw predatesFormat("knowledge/learn.json");
    const parsedLearn =
        learnEnvelope &&
        learnSchema.safeParse({
            runs: learnEnvelope.runs,
            items: reviewItems,
        });
    if (parsedLearn && !parsedLearn.success)
        throw new SpeakerMeasurementInputError(
            `Could not read valid knowledge/learn.json in ${archiveLabel}.`,
        );
    const learn = parsedLearn?.data;
    const runs = learn?.runs ?? [];
    const wanted = new Map<string, Set<string>>();
    for (const { recordingId, transcriptionId } of runs) {
        if (!transcriptionId) continue;
        const ids = wanted.get(recordingId) ?? new Set<string>();
        ids.add(transcriptionId);
        wanted.set(recordingId, ids);
    }
    const transcripts: SpeakerMeasurementArchive["transcripts"] = [];
    for (const recording of manifest.recordings) {
        const ids = wanted.get(recording.id);
        const entry = recording.transcripts?.path;
        if (!ids || !entry) continue;
        for (const transcript of await readJson(
            entry,
            transcriptsSchema,
            true,
        )) {
            if (ids.has(transcript.id))
                transcripts.push({
                    ...transcript,
                    confirmedLanguage: recording.confirmedLanguage ?? null,
                });
        }
    }
    const people = knowledge?.people ?? [];
    const known = new Set(people.map(({ id }) => id));
    const items: SpeakerMeasurementArchive["items"] = [];
    const newRecords: SpeakerMeasurementArchive["newRecords"] = [];
    for (const item of learn?.items ?? []) {
        if (item.kind === "speaker") items.push(item);
        else newRecords.push(item);
    }
    return {
        ...identity,
        runs,
        items,
        newRecords,
        people: [
            ...people,
            ...(entities?.people ?? [])
                .filter(({ id }) => !known.has(id))
                .map((person) => ({ ...person, organization: true })),
        ],
        attributions: knowledge?.attributions ?? [],
        aliases: entities?.aliases ?? [],
        transcripts,
    };
}
