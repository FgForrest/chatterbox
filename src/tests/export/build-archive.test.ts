import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { ZipArchive } from "archiver";
import unzipper from "unzipper";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as Schema from "@/db/schema";
import {
    encryptSegmentedBuffer,
    SEGMENT_SIZE,
    SEGMENTED_HEADER_LENGTH,
} from "@/lib/encryption/segmented";
import { MediaStorage } from "@/lib/storage/media-storage";
import type { StorageProvider } from "@/lib/storage/types";
import type { ArchivedTaskReview } from "@/lib/tasks/archive";
import { readTranscriptTurns } from "@/lib/transcription/read-turns";
import { readsFrom } from "@/tests/storage/memory-reads";

const { dbMock, archivedTasks, archivedMeetings, archivedReviews } = vi.hoisted(
    () => ({
        dbMock: { select: vi.fn(), transaction: vi.fn() },
        archivedTasks: new Map<string, unknown[]>(),
        archivedMeetings: [] as Record<string, unknown>[],
        archivedReviews: [] as ArchivedTaskReview[],
    }),
);

vi.mock("@/db", () => ({ db: dbMock }));
vi.mock("@/lib/env", () => ({ env: {} }));
vi.mock("@/lib/export/meet-identities", () => ({
    collectMeetIdentityArchive: vi.fn().mockResolvedValue(null),
}));
vi.mock("@/lib/pipeline/trigger", () => ({ requestAdvanceInTx: vi.fn() }));
vi.mock("@/lib/export/processing-projection", () => ({
    createArchiveProcessingProjection: vi.fn(),
}));
vi.mock("@/lib/knowledge/vocabulary", () => ({
    readVocabularyProposalInbox: vi.fn(),
}));
vi.mock("@/lib/tasks/archive", () => ({
    tasksForArchive: vi.fn(async () => archivedTasks),
    personalTasksForArchive: vi.fn(async () => []),
    followsForArchive: vi.fn(async () => []),
    taskUpdatesForArchive: vi.fn(async () => new Map()),
    taskReviewsForArchive: vi.fn(async () => archivedReviews),
    taskMentionsForArchive: vi.fn(async () => []),
    taskHomeMovesForArchive: vi.fn(async () => []),
    archivedAssigneeIds: vi.fn(() => []),
}));
vi.mock("@/lib/export/restricted-folders", () => ({
    collectRestrictedFolderArchive: async () => ({
        folders: [],
        placements: [],
    }),
}));
vi.mock("@/lib/export/trim-proposal", () => ({
    collectTrimProposals: vi.fn(async () => []),
}));
vi.mock("@/lib/export/meetings", () => ({
    collectArchivedMeetings: vi.fn(async () => archivedMeetings),
}));
vi.mock("@/lib/export/learn-seen-names", () => ({
    collectSeenNameArchive: vi.fn().mockResolvedValue(null),
}));
vi.mock("@/lib/knowledge/care-archive", () => ({
    collectCareArchive: vi.fn().mockResolvedValue(null),
}));
vi.mock("@/lib/mail/archive", () => ({
    collectArchivedMail: vi.fn().mockResolvedValue([]),
}));
vi.mock("@/lib/org/config", () => ({
    getOrgUserId: vi.fn().mockResolvedValue(null),
}));
vi.mock("@/lib/encryption", () => ({
    decryptBuffer: (value: Buffer) => value,
}));
vi.mock("@/db/schema", async (importOriginal) => ({
    // The recording reads select `audioItemColumns`, which is derived from
    // the real recording and item tables.
    recordings: (await importOriginal<typeof Schema>()).recordings,
    recordingScreenshots: (await importOriginal<typeof Schema>())
        .recordingScreenshots,
    chatterItems: (await importOriginal<typeof Schema>()).chatterItems,
    meetingAgendas: (await importOriginal<typeof Schema>()).meetingAgendas,
    users: { id: "users.id", role: "users.role", email: "users.email" },
    folderShares: {
        __table: "folderShares",
        id: "folderShares.id",
        userId: "folderShares.userId",
        receiverUserId: "folderShares.receiverUserId",
        folderId: "folderShares.folderId",
        state: "folderShares.state",
        invitedAt: "folderShares.invitedAt",
        respondedAt: "folderShares.respondedAt",
        removedAt: "folderShares.removedAt",
    },
    itemShares: {
        __table: "itemShares",
        id: "itemShares.id",
        itemId: "itemShares.itemId",
        userId: "itemShares.userId",
        receiverUserId: "itemShares.receiverUserId",
        folderShareId: "itemShares.folderShareId",
        state: "itemShares.state",
        invitedAt: "itemShares.invitedAt",
        respondedAt: "itemShares.respondedAt",
        removedAt: "itemShares.removedAt",
    },
    learnRuns: {
        id: "learnRuns.id",
        scopeUserId: "learnRuns.scopeUserId",
        itemId: "learnRuns.itemId",
        transcriptionId: "learnRuns.transcriptionId",
        view: "learnRuns.view",
        actorUserId: "learnRuns.actorUserId",
        payerUserId: "learnRuns.payerUserId",
        trigger: "learnRuns.trigger",
        status: "learnRuns.status",
        path: "learnRuns.path",
        provider: "learnRuns.provider",
        model: "learnRuns.model",
        transcriptRevision: "learnRuns.transcriptRevision",
        profileRevisionId: "learnRuns.profileRevisionId",
        builtinPromptsVersion: "learnRuns.builtinPromptsVersion",
        inputs: "learnRuns.inputs",
        stats: "learnRuns.stats",
        errorCode: "learnRuns.errorCode",
        createdAt: "learnRuns.createdAt",
        startedAt: "learnRuns.startedAt",
        finishedAt: "learnRuns.finishedAt",
        updatedAt: "learnRuns.updatedAt",
    },
    learnReviewItems: {
        runId: "learnReviewItems.runId",
        kind: "learnReviewItems.kind",
        preTicked: "learnReviewItems.preTicked",
        decision: "learnReviewItems.decision",
        dependsOnLabel: "learnReviewItems.dependsOnLabel",
        payload: "learnReviewItems.payload",
    },
    transcriptions: "transcriptions",
    aiEnhancements: "aiEnhancements",
    summaryRemarks: {
        __table: "summaryRemarks",
        userId: "summaryRemarks.userId",
        itemId: "summaryRemarks.itemId",
        createdAt: "summaryRemarks.createdAt",
    },
    processingProfiles: {
        id: "processingProfiles.id",
        ownerUserId: "processingProfiles.ownerUserId",
        scope: "processingProfiles.scope",
        channel: "processingProfiles.channel",
        name: "processingProfiles.name",
        description: "processingProfiles.description",
        isDefault: "processingProfiles.isDefault",
        currentRevisionId: "processingProfiles.currentRevisionId",
        version: "processingProfiles.version",
        createdBy: "processingProfiles.createdBy",
        updatedBy: "processingProfiles.updatedBy",
        createdAt: "processingProfiles.createdAt",
        updatedAt: "processingProfiles.updatedAt",
        archivedAt: "processingProfiles.archivedAt",
    },
    processingProfileRevisions: {
        id: "processingProfileRevisions.id",
        profileId: "processingProfileRevisions.profileId",
        settings: "processingProfileRevisions.settings",
        createdBy: "processingProfileRevisions.createdBy",
        createdAt: "processingProfileRevisions.createdAt",
    },
    folderDefaultProfiles: {
        __table: "folderDefaultProfiles",
        folderId: "folderDefaultProfiles.folderId",
        channel: "folderDefaultProfiles.channel",
        profileId: "folderDefaultProfiles.profileId",
        manualOnly: "folderDefaultProfiles.manualOnly",
    },
    itemProcessing: {
        __table: "itemProcessing",
        itemId: "itemProcessing.itemId",
        userId: "itemProcessing.userId",
        view: "itemProcessing.view",
        profileId: "itemProcessing.profileId",
        profileRevisionId: "itemProcessing.profileRevisionId",
        manualOnly: "itemProcessing.manualOnly",
    },
    mailPendingShares: {
        __table: "mailPendingShares",
        itemId: "mailPendingShares.itemId",
        userId: "mailPendingShares.userId",
        folderId: "mailPendingShares.folderId",
        createdAt: "mailPendingShares.createdAt",
    },
    almanacDuplicateDismissals: { userId: "almanacDuplicateDismissals.userId" },
    aiUsageEvents: {
        __table: "aiUsageEvents",
        payerUserId: "aiUsageEvents.payerUserId",
    },
    apiCredentials: {
        __table: "apiCredentials",
        userId: "apiCredentials.userId",
        inputUsdPerMillion: "apiCredentials.inputUsdPerMillion",
        audioUsdPerHour: "apiCredentials.audioUsdPerHour",
    },
    // The knowledge-base reads project individual columns, so these
    // need a shape rather than a placeholder string.
    people: {
        id: "people.id",
        userId: "people.userId",
        displayName: "people.displayName",
        primaryEmail: "people.primaryEmail",
        notes: "people.notes",
        mergedIntoId: "people.mergedIntoId",
        createdAt: "people.createdAt",
    },
    transcriptSpeakers: {
        userId: "transcriptSpeakers.userId",
        transcriptionId: "transcriptSpeakers.transcriptionId",
        label: "transcriptSpeakers.label",
        personId: "transcriptSpeakers.personId",
        source: "transcriptSpeakers.source",
        status: "transcriptSpeakers.status",
        confidence: "transcriptSpeakers.confidence",
        evidenceStartMs: "transcriptSpeakers.evidenceStartMs",
        markedUnknown: "transcriptSpeakers.markedUnknown",
        confirmedByUserId: "transcriptSpeakers.confirmedByUserId",
    },
    transcriptSpeakerRejections: {
        userId: "transcriptSpeakerRejections.userId",
        transcriptionId: "transcriptSpeakerRejections.transcriptionId",
        label: "transcriptSpeakerRejections.label",
        personId: "transcriptSpeakerRejections.personId",
        createdAt: "transcriptSpeakerRejections.createdAt",
    },
    recordingFolders: {
        id: "recordingFolders.id",
        userId: "recordingFolders.userId",
        parentId: "recordingFolders.parentId",
        name: "recordingFolders.name",
        kind: "recordingFolders.kind",
        sortOrder: "recordingFolders.sortOrder",
        createdAt: "recordingFolders.createdAt",
    },
    recordingFolderAssignments: {
        userId: "recordingFolderAssignments.userId",
        itemId: "recordingFolderAssignments.itemId",
        folderId: "recordingFolderAssignments.folderId",
        withheld: "recordingFolderAssignments.withheld",
        releasedAt: "recordingFolderAssignments.releasedAt",
    },
    personNotes: {
        personId: "personNotes.personId",
        userId: "personNotes.userId",
        notes: "personNotes.notes",
    },
    personEmails: {
        __table: "personEmails",
        personId: "personEmails.personId",
        email: "personEmails.email",
    },
    transcriptCorrections: {
        userId: "transcriptCorrections.userId",
        transcriptionId: "transcriptCorrections.transcriptionId",
        transcriptRevision: "transcriptCorrections.transcriptRevision",
        turnIndex: "transcriptCorrections.turnIndex",
        charStart: "transcriptCorrections.charStart",
        charEnd: "transcriptCorrections.charEnd",
        heard: "transcriptCorrections.heard",
        kind: "transcriptCorrections.kind",
        targetPersonId: "transcriptCorrections.targetPersonId",
        targetEntityId: "transcriptCorrections.targetEntityId",
        replacement: "transcriptCorrections.replacement",
        preTicked: "transcriptCorrections.preTicked",
        createdAt: "transcriptCorrections.createdAt",
    },
    knowledgeEntities: {
        id: "knowledgeEntities.id",
        userId: "knowledgeEntities.userId",
        typeKey: "knowledgeEntities.typeKey",
        name: "knowledgeEntities.name",
        description: "knowledgeEntities.description",
        mergedIntoId: "knowledgeEntities.mergedIntoId",
        createdAt: "knowledgeEntities.createdAt",
    },
    knowledgeAliases: {
        userId: "knowledgeAliases.userId",
        personId: "knowledgeAliases.personId",
        entityId: "knowledgeAliases.entityId",
        kind: "knowledgeAliases.kind",
        text: "knowledgeAliases.text",
        language: "knowledgeAliases.language",
        provider: "knowledgeAliases.provider",
        createdAt: "knowledgeAliases.createdAt",
    },
    knowledgeFacts: {
        id: "knowledgeFacts.id",
        userId: "knowledgeFacts.userId",
        subjectPersonId: "knowledgeFacts.subjectPersonId",
        subjectEntityId: "knowledgeFacts.subjectEntityId",
        relationKey: "knowledgeFacts.relationKey",
        objectPersonId: "knowledgeFacts.objectPersonId",
        objectEntityId: "knowledgeFacts.objectEntityId",
        objectLiteral: "knowledgeFacts.objectLiteral",
        origin: "knowledgeFacts.origin",
        replacedByFactId: "knowledgeFacts.replacedByFactId",
        createdAt: "knowledgeFacts.createdAt",
    },
    knowledgeFactEvidence: {
        userId: "knowledgeFactEvidence.userId",
        factId: "knowledgeFactEvidence.factId",
        transcriptionId: "knowledgeFactEvidence.transcriptionId",
        itemId: "knowledgeFactEvidence.itemId",
        transcriptRevision: "knowledgeFactEvidence.transcriptRevision",
        startMs: "knowledgeFactEvidence.startMs",
        endMs: "knowledgeFactEvidence.endMs",
        speakerLabel: "knowledgeFactEvidence.speakerLabel",
        dependsOnSpeaker: "knowledgeFactEvidence.dependsOnSpeaker",
        quote: "knowledgeFactEvidence.quote",
        status: "knowledgeFactEvidence.status",
        confirmedAt: "knowledgeFactEvidence.confirmedAt",
    },
    knowledgeEntityNotes: {
        entityId: "knowledgeEntityNotes.entityId",
        userId: "knowledgeEntityNotes.userId",
        notes: "knowledgeEntityNotes.notes",
    },
    knowledgeEntityTypes: {
        userId: "knowledgeEntityTypes.userId",
        key: "knowledgeEntityTypes.key",
        label: "knowledgeEntityTypes.label",
        adoptedAsKey: "knowledgeEntityTypes.adoptedAsKey",
        createdAt: "knowledgeEntityTypes.createdAt",
    },
    knowledgeRelationTypes: {
        userId: "knowledgeRelationTypes.userId",
        key: "knowledgeRelationTypes.key",
        label: "knowledgeRelationTypes.label",
        subjectTypes: "knowledgeRelationTypes.subjectTypes",
        objectTypes: "knowledgeRelationTypes.objectTypes",
        objectKind: "knowledgeRelationTypes.objectKind",
        cardinality: "knowledgeRelationTypes.cardinality",
        adoptedAsKey: "knowledgeRelationTypes.adoptedAsKey",
        createdAt: "knowledgeRelationTypes.createdAt",
    },
    knowledgeVocabularyProposals: {
        id: "knowledgeVocabularyProposals.id",
        phrase: "knowledgeVocabularyProposals.phrase",
        status: "knowledgeVocabularyProposals.status",
    },
    knowledgeVocabularyProposalVotes: {
        proposalId: "knowledgeVocabularyProposalVotes.proposalId",
        userId: "knowledgeVocabularyProposalVotes.userId",
    },
}));
vi.mock("@/lib/encryption/fields", () => ({
    decryptText: (v: string | null) => (v == null ? v : `decrypted:${v}`),
    decryptJsonField: (v: unknown) => {
        if (Array.isArray(v)) return v.map((x) => `decrypted:${x}`);
        if (v && typeof v === "object" && "c" in v) {
            return JSON.parse((v as { c: string }).c);
        }
        return v;
    },
}));

type Row = Record<string, unknown>;

function mockSelectSequence(
    results: Row[][],
    extras: {
        usage?: Row[];
        shares?: Row[];
        folderShares?: Row[];
        rates?: Row[];
        folderDefaults?: Row[];
        itemChoices?: Row[];
        pendingOrganizationPlacements?: Row[];
    } = {},
) {
    let call = 0;
    dbMock.select.mockImplementation(() => ({
        from: (table: { __table?: string }) => {
            if (table?.__table === "summaryRemarks") {
                return { where: () => Promise.resolve([]) };
            }
            if (table?.__table === "aiUsageEvents") {
                return { where: () => Promise.resolve(extras.usage ?? []) };
            }
            if (table?.__table === "apiCredentials") {
                return { where: () => Promise.resolve(extras.rates ?? []) };
            }
            // Nobody here has an address beside their primary email.
            if (table?.__table === "personEmails") {
                return { where: () => Promise.resolve([]) };
            }
            const processingRows = {
                itemShares: extras.shares ?? [],
                folderShares: extras.folderShares ?? [],
                folderDefaultProfiles: extras.folderDefaults ?? [],
                itemProcessing: extras.itemChoices ?? [],
                mailPendingShares: extras.pendingOrganizationPlacements ?? [],
            }[table?.__table ?? ""];
            if (processingRows) {
                const query = {
                    innerJoin: () => query,
                    where: () => Promise.resolve(processingRows),
                };
                return query;
            }
            // The folder assignment read joins its folder; the join itself
            // adds nothing a canned result needs to reproduce.
            const query = {
                innerJoin: () => query,
                where: () => Promise.resolve(results[call++] ?? []),
            };
            return query;
        },
    }));
}

import { buildAndUploadExportArchive } from "@/lib/export/build-archive";
import { type ArchivedMail, collectArchivedMail } from "@/lib/mail/archive";

/** In-memory StorageProvider that captures the uploaded archive bytes. */
class FakeStorage implements StorageProvider {
    uploaded: Buffer | null = null;
    files = new Map<string, Buffer>();
    /** Paths that `exists()` reports present but `downloadStream()` returns a `StuckReadable` for. */
    stuckPaths = new Set<string>();

    async uploadFile(key: string, buffer: Buffer): Promise<string> {
        this.files.set(key, buffer);
        return key;
    }
    async downloadFile(key: string): Promise<Buffer> {
        const buf = this.files.get(key);
        if (!buf) throw new Error("not found");
        return buf;
    }
    openRead = vi.fn<StorageProvider["openRead"]>(async (key, requested) =>
        this.stuckPaths.has(key)
            ? { body: new ReadableStream(), totalSize: null, range: null }
            : readsFrom((name) => this.files.get(name))(key, requested),
    );
    async getObjectSize(key: string): Promise<number> {
        return (await this.downloadFile(key)).length;
    }
    async downloadStream(key: string): Promise<Readable> {
        if (this.stuckPaths.has(key)) return new StuckReadable();
        const buf = this.files.get(key);
        if (!buf) throw new Error(`not found: ${key}`);
        return Readable.from(buf);
    }
    async uploadStream(
        key: string,
        stream: Readable,
        _contentType: string,
    ): Promise<string> {
        const chunks: Buffer[] = [];
        for await (const chunk of stream) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        this.uploaded = Buffer.concat(chunks);
        return key;
    }
    async exists(key: string): Promise<boolean> {
        return this.files.has(key) || this.stuckPaths.has(key);
    }
    async getSignedUrl(): Promise<string> {
        return "https://example.com/signed";
    }
    async deleteFile(key: string): Promise<void> {
        this.files.delete(key);
    }
    async testConnection(): Promise<boolean> {
        return true;
    }
}

/** Starts reading the archive only after a delay, as LocalStorage does after its directory checks. */
class LateStorage extends FakeStorage {
    override async uploadStream(
        key: string,
        stream: Readable,
        contentType: string,
    ): Promise<string> {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return super.uploadStream(key, stream, contentType);
    }
}

/**
 * A stream that never produces data and, crucially, never finishes
 * being destroyed -- `_destroy` deliberately never calls its callback.
 * Simulates archiver having stopped draining a source stream without
 * formally ending it: nothing about this stream will ever emit
 * `end`/`close`/`error` on its own. Used to prove that aborting
 * `buildAndUploadExportArchive` rejects via the abort-signal race
 * itself, not as a side effect of stream teardown completing.
 */
class StuckReadable extends Readable {
    _read(): void {
        // Never pushes data, never calls this.push(null).
    }
    _destroy(
        _err: Error | null,
        _callback: (error?: Error | null) => void,
    ): void {
        // Deliberately never calls `_callback`.
    }
}

interface ZipEntry {
    buffer: Buffer;
    /** 0 = stored (no compression), 8 = deflate. */
    compressionMethod: number;
}

async function readZipEntries(buffer: Buffer): Promise<Map<string, ZipEntry>> {
    const entries = new Map<string, ZipEntry>();
    const directory = await unzipper.Open.buffer(buffer);
    for (const file of directory.files) {
        entries.set(file.path, {
            buffer: await file.buffer(),
            compressionMethod: file.compressionMethod,
        });
    }
    return entries;
}

describe("buildAndUploadExportArchive", () => {
    let storage: FakeStorage;

    beforeEach(() => {
        dbMock.transaction.mockImplementation((collect) => collect(dbMock));
        vi.clearAllMocks();
        storage = new FakeStorage();
        archivedMeetings.length = 0;
        archivedReviews.length = 0;
    });

    it("bundles agenda content and its manifest path even without recordings", async () => {
        const agenda = {
            id: "agenda",
            meetingItemId: "meeting-item",
            recordingItemId: null,
            title: "Acme",
            points: [{ id: "point", text: "Discussion" }],
            tasks: [],
        };
        archivedMeetings.push(agenda);
        mockSelectSequence([]);
        await buildAndUploadExportArchive({
            scope: { kind: "personal", userId: "user-1" },
            sourceStorage: storage,
            mailStorage: storage,
            destinationStorage: storage,
            storageKey: "exports/user-1/meetings.zip",
        });
        const entries = await readZipEntries(storage.uploaded as Buffer);
        expect(
            JSON.parse(
                entries
                    .get("meetings/agendas.json")
                    ?.buffer.toString("utf-8") ?? "[]",
            ),
        ).toEqual([agenda]);
        expect(
            JSON.parse(
                entries.get("manifest.json")?.buffer.toString("utf-8") ?? "{}",
            ),
        ).toMatchObject({
            meetings: { count: 1, path: "meetings/agendas.json" },
        });
    });

    it.each([
        "personal",
        "organization",
    ] as const)("exports null-item usage in the %s payer ledger even without recordings", async (kind) => {
        const event = {
            id: "deleted-usage",
            itemId: null,
            itemKind: "mail",
            outcome: "failed",
            payerUserId: "user-1",
            operation: "embedding",
            costUsd: "0.01",
            createdAt: new Date("2026-10-26T10:00:00Z"),
        };
        mockSelectSequence([], { usage: [event] });
        await buildAndUploadExportArchive({
            scope:
                kind === "personal"
                    ? { kind, userId: "user-1" }
                    : { kind, orgUserId: "user-1" },
            sourceStorage: storage,
            mailStorage: storage,
            destinationStorage: storage,
            storageKey: "exports/ledger.zip",
        });
        const entries = await readZipEntries(storage.uploaded as Buffer);
        expect(
            JSON.parse(
                entries.get("ai/usage.json")?.buffer.toString("utf8") ?? "[]",
            ),
        ).toEqual([{ ...event, createdAt: event.createdAt.toISOString() }]);
        const manifest = JSON.parse(
            entries.get("manifest.json")?.buffer.toString("utf8") ?? "{}",
        );
        expect(manifest.aiUsage).toEqual({ count: 1, path: "ai/usage.json" });
        expect(
            [...entries.keys()].some((name) => name.endsWith("/ai-usage.json")),
        ).toBe(false);
    });

    it("exports the payer's usage and rate snapshots", async () => {
        const date = new Date("2026-01-01T00:00:00Z");
        mockSelectSequence(
            [
                [
                    {
                        id: "rec-1",
                        userId: "user-1",
                        title: "enc-recording",
                        occurredAt: date,
                        endTime: date,
                        duration: 1000,
                        filesize: 0,
                        deviceSn: "SN1",
                        storagePath: "audio/missing.mp3",
                    },
                ],
                [],
                [],
            ],
            {
                usage: [
                    {
                        id: "usage-1",
                        itemId: "rec-1",
                        payerUserId: "user-1",
                        operation: "transcription",
                        costUsd: "0.006000000",
                        createdAt: date,
                    },
                ],
                rates: [
                    {
                        provider: "Custom",
                        model: "model-1",
                        baseUrl: "https://stt.example.com/v1",
                        inputUsdPerMillion: null,
                        outputUsdPerMillion: null,
                        audioUsdPerHour: "1.000000",
                    },
                ],
            },
        );

        await buildAndUploadExportArchive({
            scope: { kind: "personal", userId: "user-1" },
            sourceStorage: storage,
            mailStorage: storage,
            destinationStorage: storage,
            storageKey: "exports/user-1/usage.zip",
        });

        const entries = await readZipEntries(storage.uploaded as Buffer);
        const usage = [...entries.entries()].find(([name]) =>
            name.endsWith("/ai-usage.json"),
        );
        expect(JSON.parse(usage?.[1].buffer.toString("utf-8") ?? "[]")).toEqual(
            [
                expect.objectContaining({
                    id: "usage-1",
                    costUsd: "0.006000000",
                    createdAt: date.toISOString(),
                }),
            ],
        );
        const rates = JSON.parse(
            entries.get("ai/provider-rates.json")?.buffer.toString("utf-8") ??
                "[]",
        );
        expect(rates).toEqual([
            expect.objectContaining({
                provider: "Custom",
                model: "model-1",
                audioUsdPerHour: "1.000000",
            }),
        ]);
    });

    it("carries the owner's direct share list without the receiver's filing", async () => {
        const date = new Date("2026-10-22T10:00:00Z");
        mockSelectSequence(
            [
                [
                    {
                        id: "rec-1",
                        userId: "user-1",
                        title: "enc-interview",
                        occurredAt: date,
                        endTime: date,
                        duration: 1000,
                        filesize: 0,
                        deviceSn: "local",
                        storagePath: "audio/missing.mp3",
                    },
                ],
                [],
                [],
            ],
            {
                shares: [
                    {
                        itemId: "rec-1",
                        receiverEmail: "lena@example.com",
                        state: "accepted",
                        invitedAt: date,
                        respondedAt: date,
                        removedAt: null,
                    },
                ],
            },
        );
        await buildAndUploadExportArchive({
            scope: { kind: "personal", userId: "user-1" },
            sourceStorage: storage,
            mailStorage: storage,
            destinationStorage: storage,
            storageKey: "exports/user-1/shares.zip",
        });
        const entries = await readZipEntries(storage.uploaded as Buffer);
        expect(
            JSON.parse(
                entries.get("sharing/people.json")?.buffer.toString("utf-8") ??
                    "[]",
            ),
        ).toEqual([
            {
                itemId: "rec-1",
                receiverEmail: "lena@example.com",
                state: "accepted",
                invitedAt: date.toISOString(),
                respondedAt: date.toISOString(),
                removedAt: null,
            },
        ]);
        expect(
            JSON.parse(
                entries.get("manifest.json")?.buffer.toString("utf-8") ?? "{}",
            ).personShares,
        ).toEqual({ count: 1, path: "sharing/people.json" });
    });

    it("carries folder invitations even when the shared folder has no items", async () => {
        const date = new Date("2026-10-22T10:00:00Z");
        mockSelectSequence([], {
            folderShares: [
                {
                    folderId: "folder-1",
                    receiverEmail: "lena@example.com",
                    state: "accepted",
                    invitedAt: date,
                    respondedAt: date,
                    removedAt: null,
                },
            ],
        });
        await buildAndUploadExportArchive({
            scope: { kind: "personal", userId: "user-1" },
            sourceStorage: storage,
            mailStorage: storage,
            destinationStorage: storage,
            storageKey: "exports/user-1/folders.zip",
        });
        const entries = await readZipEntries(storage.uploaded as Buffer);
        expect(
            JSON.parse(
                entries.get("sharing/folders.json")?.buffer.toString("utf-8") ??
                    "[]",
            ),
        ).toEqual([
            {
                folderId: "folder-1",
                receiverEmail: "lena@example.com",
                state: "accepted",
                invitedAt: date.toISOString(),
                respondedAt: date.toISOString(),
                removedAt: null,
            },
        ]);
        expect(
            JSON.parse(
                entries.get("manifest.json")?.buffer.toString("utf-8") ?? "{}",
            ).folderShares,
        ).toEqual({ count: 1, path: "sharing/folders.json" });
        expect(
            [...entries.keys()].some((path) => path.includes("attachments")),
        ).toBe(false);
    });

    it("carries the knowledge base so a restore keeps who was speaking", async () => {
        // With no recordings, the transcript and enhancement reads are
        // skipped entirely, so the knowledge reads follow immediately.
        mockSelectSequence([
            // recordings
            [],
            // people
            [
                {
                    id: "p-1",
                    displayName: "enc-Jan",
                    primaryEmail: "enc-jan@example.test",
                    notes: null,
                    mergedIntoId: null,
                    createdAt: new Date("2026-01-01T00:00:00Z"),
                },
            ],
            // transcript speakers
            [
                {
                    transcriptionId: "tr-1",
                    label: "speaker_0",
                    personId: "p-1",
                    source: "user",
                    status: "confirmed",
                    confidence: null,
                    evidenceStartMs: 14_320,
                    markedUnknown: false,
                    confirmedByUserId: "user-1",
                },
                {
                    transcriptionId: "tr-1",
                    label: "speaker_1",
                    personId: null,
                    source: "user",
                    status: "confirmed",
                    confidence: null,
                    evidenceStartMs: null,
                    markedUnknown: true,
                    confirmedByUserId: "user-1",
                },
            ],
            // rejected suggestions
            [
                {
                    transcriptionId: "tr-1",
                    label: "speaker_1",
                    personId: "p-1",
                    createdAt: new Date("2026-01-02T00:00:00Z"),
                },
            ],
        ]);

        await buildAndUploadExportArchive({
            scope: { kind: "personal", userId: "user-1" },
            sourceStorage: storage,
            mailStorage: storage,
            destinationStorage: storage,
            storageKey: "exports/user-1/job-1.zip",
        });

        const entries = await readZipEntries(storage.uploaded as Buffer);
        const knowledge = JSON.parse(
            entries.get("knowledge/people.json")?.buffer.toString("utf-8") ??
                "{}",
        );

        expect(knowledge.people).toHaveLength(1);
        expect(knowledge.people[0].displayName).toBe("decrypted:enc-Jan");
        expect(knowledge.people[0].primaryEmail).toBe(
            "decrypted:enc-jan@example.test",
        );
        // The email hash is derived from a server secret, so it is recomputed
        // on restore rather than pinning the archive to one instance.
        expect(knowledge.people[0].primaryEmailHash).toBeUndefined();
        expect(knowledge.attributions).toEqual([
            {
                transcriptionId: "tr-1",
                label: "speaker_0",
                personId: "p-1",
                source: "user",
                status: "confirmed",
                confidence: null,
                evidenceStartMs: 14_320,
                markedUnknown: false,
                confirmedByUserId: "user-1",
            },
            {
                transcriptionId: "tr-1",
                label: "speaker_1",
                personId: null,
                source: "user",
                status: "confirmed",
                confidence: null,
                evidenceStartMs: null,
                markedUnknown: true,
                confirmedByUserId: "user-1",
            },
        ]);
        expect(knowledge.rejections).toEqual([
            {
                transcriptionId: "tr-1",
                label: "speaker_1",
                personId: "p-1",
                createdAt: "2026-01-02T00:00:00.000Z",
            },
        ]);

        const manifest = JSON.parse(
            entries.get("manifest.json")?.buffer.toString("utf-8") ?? "{}",
        );
        expect(manifest.knowledge).toEqual({
            people: 1,
            attributions: 2,
            rejections: 1,
            corrections: 0,
        });
    });

    it("carries corrections, and the Organization people they target", async () => {
        mockSelectSequence([
            // recordings, people, speakers, rejected suggestions
            [],
            [],
            [],
            [],
            // corrections
            [
                {
                    transcriptionId: "tr-1",
                    transcriptRevision: 3,
                    turnIndex: 0,
                    charStart: 16,
                    charEnd: 21,
                    heard: "enc-Novák",
                    kind: "correct",
                    personId: "p-org",
                    targetEntityId: null,
                    replacement: "enc-Novotný",
                    preTicked: false,
                    createdAt: new Date("2026-01-03T00:00:00Z"),
                },
            ],
            // the Organization people referenced
            [
                {
                    id: "p-org",
                    displayName: "enc-Jan Novotný",
                    primaryEmail: null,
                    notes: null,
                    mergedIntoId: null,
                    createdAt: new Date("2026-01-01T00:00:00Z"),
                },
            ],
            // the user's own notes on them
            [],
        ]);

        await buildAndUploadExportArchive({
            scope: { kind: "personal", userId: "user-1" },
            sourceStorage: storage,
            mailStorage: storage,
            destinationStorage: storage,
            storageKey: "exports/user-1/corrections.zip",
        });

        const entries = await readZipEntries(storage.uploaded as Buffer);
        const knowledge = JSON.parse(
            entries.get("knowledge/people.json")?.buffer.toString("utf-8") ??
                "{}",
        );
        expect(knowledge.corrections).toEqual([
            {
                transcriptionId: "tr-1",
                transcriptRevision: 3,
                turnIndex: 0,
                charStart: 16,
                charEnd: 21,
                heard: "decrypted:enc-Novák",
                kind: "correct",
                targetPersonId: "p-org",
                targetEntityId: null,
                replacement: "decrypted:enc-Novotný",
                preTicked: false,
                createdAt: "2026-01-03T00:00:00.000Z",
            },
        ]);
        expect(knowledge.people).toEqual([
            expect.objectContaining({
                id: "p-org",
                displayName: "decrypted:enc-Jan Novotný",
            }),
        ]);
        const manifest = JSON.parse(
            entries.get("manifest.json")?.buffer.toString("utf-8") ?? "{}",
        );
        expect(manifest.knowledge).toMatchObject({ corrections: 1, people: 1 });
    });

    it("carries folder organization and recording assignments", async () => {
        mockSelectSequence([
            [
                {
                    id: "rec-1",
                    userId: "user-1",
                    title: "enc-recording",
                    occurredAt: new Date("2026-01-03T00:00:00Z"),
                    endTime: new Date("2026-01-03T00:01:00Z"),
                    duration: 60_000,
                    filesize: 0,
                    deviceSn: "SN1",
                    storagePath: "audio/missing.mp3",
                },
            ],
            [],
            [],
            [],
            [],
            // rejected suggestions
            [],
            // corrections
            [],
            [
                {
                    id: "folder-private",
                    parentId: null,
                    name: "enc-Private",
                    kind: "private",
                    sortOrder: 0,
                    createdAt: new Date("2026-01-01T00:00:00Z"),
                },
                {
                    id: "folder-meetings",
                    parentId: "folder-private",
                    name: "enc-Meetings",
                    kind: "custom",
                    sortOrder: 2000,
                    createdAt: new Date("2026-01-02T00:00:00Z"),
                },
            ],
            [
                {
                    recordingId: "rec-1",
                    folderId: "folder-meetings",
                    withheld: false,
                    releasedAt: null,
                },
            ],
        ]);

        await buildAndUploadExportArchive({
            scope: { kind: "personal", userId: "user-1" },
            sourceStorage: storage,
            mailStorage: storage,
            destinationStorage: storage,
            storageKey: "exports/user-1/folders.zip",
        });

        const entries = await readZipEntries(storage.uploaded as Buffer);
        const organization = JSON.parse(
            entries
                .get("organization/folders.json")
                ?.buffer.toString("utf-8") ?? "{}",
        );
        expect(organization.folders).toHaveLength(2);
        expect(organization.folders[1].name).toBe("decrypted:enc-Meetings");
        expect(organization.folders[1].sortOrder).toBe(2000);
        expect(organization.assignments).toEqual([
            {
                recordingId: "rec-1",
                folderId: "folder-meetings",
                withheld: false,
                releasedAt: null,
            },
        ]);

        const manifest = JSON.parse(
            entries.get("manifest.json")?.buffer.toString("utf-8") ?? "{}",
        );
        expect(manifest.organization).toEqual({ folders: 2, assignments: 1 });
    });

    it("carries authored processing choices and their manifest counts", async () => {
        const requestedAt = new Date("2026-09-03T10:00:00Z");
        mockSelectSequence([], {
            folderDefaults: [
                {
                    folderId: "folder-1",
                    channel: "audio",
                    profileId: "profile-1",
                    manualOnly: false,
                },
            ],
            itemChoices: [
                {
                    itemId: "item-1",
                    view: "private",
                    profileId: "profile-1",
                    profileRevisionId: "revision-1",
                    manualOnly: false,
                },
            ],
            pendingOrganizationPlacements: [
                {
                    itemId: "item-1",
                    folderId: "folder-org",
                    createdAt: requestedAt,
                },
            ],
        });

        await buildAndUploadExportArchive({
            scope: { kind: "personal", userId: "user-1" },
            sourceStorage: storage,
            mailStorage: storage,
            destinationStorage: storage,
            storageKey: "exports/user-1/processing.zip",
        });

        const entries = await readZipEntries(storage.uploaded as Buffer);
        expect(
            JSON.parse(
                entries
                    .get("processing/choices.json")
                    ?.buffer.toString("utf-8") ?? "{}",
            ),
        ).toEqual({
            folderDefaults: [
                {
                    folderId: "folder-1",
                    channel: "audio",
                    profileId: "profile-1",
                    manualOnly: false,
                },
            ],
            itemChoices: [
                {
                    itemId: "item-1",
                    view: "private",
                    profileId: "profile-1",
                    profileRevisionId: "revision-1",
                    manualOnly: false,
                },
            ],
            pendingOrganizationPlacements: [
                {
                    itemId: "item-1",
                    folderId: "folder-org",
                    requestedAt: requestedAt.toISOString(),
                    confirmedAt: null,
                },
            ],
        });
        expect(
            JSON.parse(
                entries.get("manifest.json")?.buffer.toString("utf-8") ?? "{}",
            ).processing,
        ).toEqual({
            folderDefaults: 1,
            itemChoices: 1,
            pendingOrganizationPlacements: 1,
            path: "processing/choices.json",
        });
        expect(
            JSON.parse(
                entries
                    .get("profiles/profiles.json")
                    ?.buffer.toString("utf-8") ?? "{}",
            ),
        ).toMatchObject({
            externalProfileIds: ["profile-1"],
            externalRevisionIds: ["revision-1"],
        });
    });

    it("carries the user's own vocabulary and the phrases they suggested", async () => {
        mockSelectSequence([
            // recordings, people, attributions, rejected suggestions,
            // corrections, folders, assignments
            [],
            [],
            [],
            [],
            [],
            [],
            [],
            [
                {
                    key: "u_type1",
                    label: "enc-Supplier",
                    adoptedAsKey: null,
                    createdAt: new Date("2026-01-04T00:00:00Z"),
                },
            ],
            [
                {
                    key: "u_rel1",
                    label: "enc-mentors",
                    subjectTypes: ["person"],
                    objectTypes: ["person"],
                    objectKind: "entity",
                    cardinality: "many",
                    adoptedAsKey: "o_rel1",
                    createdAt: new Date("2026-01-05T00:00:00Z"),
                },
            ],
            [{ phrase: "enc-mentors", status: "adopted" }],
        ]);

        await buildAndUploadExportArchive({
            scope: { kind: "personal", userId: "user-1" },
            sourceStorage: storage,
            mailStorage: storage,
            destinationStorage: storage,
            storageKey: "exports/user-1/vocabulary.zip",
        });

        const entries = await readZipEntries(storage.uploaded as Buffer);
        const vocabulary = JSON.parse(
            entries
                .get("knowledge/vocabulary.json")
                ?.buffer.toString("utf-8") ?? "{}",
        );
        expect(vocabulary.entityTypes).toEqual([
            {
                key: "u_type1",
                label: "decrypted:enc-Supplier",
                adoptedAsKey: null,
                createdAt: "2026-01-04T00:00:00.000Z",
            },
        ]);
        expect(vocabulary.relationTypes[0]).toMatchObject({
            key: "u_rel1",
            label: "decrypted:enc-mentors",
            objectTypes: ["person"],
            adoptedAsKey: "o_rel1",
        });
        expect(vocabulary.suggestedPhrases).toEqual([
            { phrase: "decrypted:enc-mentors", status: "adopted" },
        ]);
        const manifest = JSON.parse(
            entries.get("manifest.json")?.buffer.toString("utf-8") ?? "{}",
        );
        expect(manifest.vocabulary).toEqual({
            entityTypes: 1,
            relationTypes: 1,
            suggestedPhrases: 1,
        });
    });

    it("carries entities, the names given them, and the Organization's they point at", async () => {
        mockSelectSequence([
            // recordings, people, speakers, rejected suggestions,
            // corrections, folders, assignments, entity types, relation
            // types, suggested phrases
            [],
            [],
            [],
            [],
            [],
            [],
            [],
            [],
            [],
            [],
            // own entities
            [
                {
                    id: "e-own",
                    typeKey: "project",
                    name: "enc-Orion",
                    description: "enc-CRM migration",
                    mergedIntoId: null,
                    createdAt: new Date("2026-01-01T00:00:00Z"),
                },
            ],
            // aliases
            [
                {
                    personId: null,
                    entityId: "e-org",
                    kind: "heard_as",
                    text: "enc-Senezi",
                    language: "cs",
                    provider: "openai",
                    createdAt: new Date("2026-01-02T00:00:00Z"),
                },
                {
                    personId: "p-org",
                    entityId: null,
                    kind: "alias",
                    text: "enc-Honza",
                    language: null,
                    provider: null,
                    createdAt: new Date("2026-01-03T00:00:00Z"),
                },
            ],
            // notes on Organization entities
            [{ entityId: "e-org", notes: "enc-our biggest client" }],
            // entities the corrections target
            [],
            // the Organization entities referenced
            [
                {
                    id: "e-org",
                    typeKey: "organization",
                    name: "enc-Tavesi",
                    description: null,
                    mergedIntoId: null,
                    createdAt: new Date("2026-01-01T00:00:00Z"),
                },
            ],
            // the Organization people the aliases name
            [
                {
                    id: "p-org",
                    displayName: "enc-Jan Novotný",
                    mergedIntoId: null,
                },
            ],
        ]);

        await buildAndUploadExportArchive({
            scope: { kind: "personal", userId: "user-1" },
            sourceStorage: storage,
            mailStorage: storage,
            destinationStorage: storage,
            storageKey: "exports/user-1/entities.zip",
        });

        const entries = await readZipEntries(storage.uploaded as Buffer);
        const archived = JSON.parse(
            entries.get("knowledge/entities.json")?.buffer.toString("utf-8") ??
                "{}",
        );
        expect(archived.entities).toEqual([
            expect.objectContaining({
                id: "e-own",
                name: "decrypted:enc-Orion",
                description: "decrypted:enc-CRM migration",
                organization: false,
            }),
            expect.objectContaining({
                id: "e-org",
                name: "decrypted:enc-Tavesi",
                organization: true,
            }),
        ]);
        expect(archived.aliases.map((a: { text: string }) => a.text)).toEqual([
            "decrypted:enc-Senezi",
            "decrypted:enc-Honza",
        ]);
        expect(archived.notes).toEqual([
            { entityId: "e-org", notes: "decrypted:enc-our biggest client" },
        ]);
        expect(archived.people).toEqual([
            {
                id: "p-org",
                displayName: "decrypted:enc-Jan Novotný",
                mergedIntoId: null,
            },
        ]);
        const manifest = JSON.parse(
            entries.get("manifest.json")?.buffer.toString("utf-8") ?? "{}",
        );
        expect(manifest.entities).toEqual({
            entities: 2,
            aliases: 2,
            notes: 1,
        });
    });

    it("carries facts, where they were said, and the Organization's people they name", async () => {
        mockSelectSequence([
            // recordings, people, speakers, rejected suggestions,
            // corrections, folders, assignments, entity types, relation
            // types, suggested phrases, entities, aliases, entity notes,
            // correction targets
            ...Array.from({ length: 14 }, () => []),
            // facts
            [
                {
                    id: "f-1",
                    subjectPersonId: "p-org",
                    subjectEntityId: null,
                    relationKey: "has_role",
                    objectPersonId: null,
                    objectEntityId: null,
                    objectLiteral: "enc-CTO",
                    earlierWordings: ["enc-works as"],
                    origin: "recording",
                    replacedByFactId: null,
                    createdAt: new Date("2026-03-03T00:00:00Z"),
                },
            ],
            // evidence
            [
                {
                    factId: "f-1",
                    transcriptionId: "tr-1",
                    recordingId: "rec-1",
                    transcriptRevision: 2,
                    startMs: 724_000,
                    endMs: 739_000,
                    speakerLabel: "speaker_1",
                    dependsOnSpeaker: true,
                    quote: "enc-I am the CTO",
                    status: "supported",
                    confirmedAt: new Date("2026-03-04T00:00:00Z"),
                },
            ],
            // the Organization people named
            [{ id: "p-org", displayName: "enc-Jan", mergedIntoId: null }],
        ]);

        await buildAndUploadExportArchive({
            scope: { kind: "personal", userId: "user-1" },
            sourceStorage: storage,
            mailStorage: storage,
            destinationStorage: storage,
            storageKey: "exports/user-1/facts.zip",
        });

        const entries = await readZipEntries(storage.uploaded as Buffer);
        const archived = JSON.parse(
            entries.get("knowledge/facts.json")?.buffer.toString("utf-8") ??
                "{}",
        );
        expect(archived.facts).toEqual([
            expect.objectContaining({
                id: "f-1",
                relationKey: "has_role",
                objectLiteral: "decrypted:enc-CTO",
                earlierWordings: ["decrypted:enc-works as"],
            }),
        ]);
        expect(archived.evidence).toEqual([
            expect.objectContaining({
                factId: "f-1",
                quote: "decrypted:enc-I am the CTO",
                dependsOnSpeaker: true,
            }),
        ]);
        expect(archived.people).toEqual([
            {
                id: "p-org",
                displayName: "decrypted:enc-Jan",
                mergedIntoId: null,
            },
        ]);
        const manifest = JSON.parse(
            entries.get("manifest.json")?.buffer.toString("utf-8") ?? "{}",
        );
        expect(manifest.facts).toEqual({ facts: 1, evidence: 1 });
    });

    it("carries the transcription ids the attributions are keyed on", async () => {
        storage.files.set("audio/rec-1.mp3", Buffer.from("audio"));
        mockSelectSequence([
            [
                {
                    id: "rec-1",
                    userId: "user-1",
                    title: "enc-filename",
                    occurredAt: new Date("2026-01-01T00:00:00Z"),
                    endTime: new Date("2026-01-01T00:01:00Z"),
                    duration: 60000,
                    filesize: 5,
                    deviceSn: "SN123",
                    storagePath: "audio/rec-1.mp3",
                },
            ],
            [
                {
                    id: "tr-1",
                    recordingId: "rec-1",
                    source: "riffado",
                    text: "enc-transcript",
                    turns: {
                        c: JSON.stringify([
                            {
                                speaker: "speaker_0",
                                startMs: 0,
                                endMs: 1000,
                                text: "Ahoj.",
                            },
                        ]),
                    },
                    createdAt: new Date("2026-01-01T00:02:00Z"),
                },
            ],
            [],
            [
                {
                    id: "p-1",
                    displayName: "enc-Jan",
                    primaryEmail: null,
                    notes: null,
                    mergedIntoId: null,
                    createdAt: new Date("2026-01-01T00:00:00Z"),
                },
            ],
            [
                {
                    transcriptionId: "tr-1",
                    label: "speaker_0",
                    personId: "p-1",
                    source: "user",
                    status: "confirmed",
                    confidence: null,
                    evidenceStartMs: null,
                },
            ],
        ]);

        await buildAndUploadExportArchive({
            scope: { kind: "personal", userId: "user-1" },
            sourceStorage: storage,
            mailStorage: storage,
            destinationStorage: storage,
            storageKey: "exports/user-1/job-1.zip",
        });

        const entries = await readZipEntries(storage.uploaded as Buffer);
        const outsideKnowledge = [...entries.entries()]
            .filter(([name]) => name !== "knowledge/people.json")
            .map(([, entry]) => entry.buffer.toString("utf-8"))
            .join("\n");

        expect(outsideKnowledge.includes("tr-1")).toBe(true);
    });

    it("carries the turns an attribution is projected onto", async () => {
        storage.files.set("audio/rec-1.mp3", Buffer.from("audio"));
        mockSelectSequence([
            [
                {
                    id: "rec-1",
                    userId: "user-1",
                    title: "enc-filename",
                    occurredAt: new Date("2026-01-01T00:00:00Z"),
                    endTime: new Date("2026-01-01T00:01:00Z"),
                    duration: 60000,
                    filesize: 5,
                    deviceSn: "SN123",
                    storagePath: "audio/rec-1.mp3",
                },
            ],
            [
                {
                    id: "tr-1",
                    recordingId: "rec-1",
                    source: "riffado",
                    text: "enc-transcript",
                    turns: {
                        c: JSON.stringify([
                            {
                                speaker: "speaker_0",
                                startMs: 0,
                                endMs: 1000,
                                text: "Ahoj. Again.",
                                sentenceStartsMs: [0, 800],
                            },
                        ]),
                    },
                    createdAt: new Date("2026-01-01T00:02:00Z"),
                },
            ],
            [],
            [],
            [],
        ]);

        await buildAndUploadExportArchive({
            scope: { kind: "personal", userId: "user-1" },
            sourceStorage: storage,
            mailStorage: storage,
            destinationStorage: storage,
            storageKey: "exports/user-1/job-1.zip",
        });

        const entries = await readZipEntries(storage.uploaded as Buffer);
        const transcripts = [...entries.entries()].find(([name]) =>
            name.endsWith("/transcripts.json"),
        );

        expect(transcripts).toBeDefined();
        const record = JSON.parse(
            (transcripts as [string, { buffer: Buffer }])[1].buffer.toString(
                "utf-8",
            ),
        );
        expect(record[0].id).toBe("tr-1");
        expect(record[0].turns).toEqual([
            {
                speaker: "speaker_0",
                startMs: 0,
                endMs: 1000,
                text: "Ahoj. Again.",
                sentenceStartsMs: [0, 800],
            },
        ]);
        const restored = readTranscriptTurns({
            turns: { c: JSON.stringify(record[0].turns) },
        });
        expect(restored).toEqual(record[0].turns);
    });

    it("keeps both transcripts when a recording has two", async () => {
        storage.files.set("audio/rec-1.mp3", Buffer.from("audio"));
        mockSelectSequence([
            [
                {
                    id: "rec-1",
                    userId: "user-1",
                    title: "enc-filename",
                    occurredAt: new Date("2026-01-01T00:00:00Z"),
                    endTime: new Date("2026-01-01T00:01:00Z"),
                    duration: 60000,
                    filesize: 5,
                    deviceSn: "SN123",
                    storagePath: "audio/rec-1.mp3",
                },
            ],
            [
                {
                    id: "tr-plaud",
                    recordingId: "rec-1",
                    source: "plaud",
                    text: "enc-plaud",
                    createdAt: new Date("2026-01-01T00:02:00Z"),
                },
                {
                    id: "tr-riffado",
                    recordingId: "rec-1",
                    source: "riffado",
                    text: "enc-riffado",
                    createdAt: new Date("2026-01-01T00:03:00Z"),
                },
            ],
            [],
            [],
            [],
        ]);

        await buildAndUploadExportArchive({
            scope: { kind: "personal", userId: "user-1" },
            sourceStorage: storage,
            mailStorage: storage,
            destinationStorage: storage,
            storageKey: "exports/user-1/job-1.zip",
        });

        const entries = await readZipEntries(storage.uploaded as Buffer);
        const transcripts = [...entries.entries()].find(([name]) =>
            name.endsWith("/transcripts.json"),
        );
        const record = JSON.parse(
            (transcripts as [string, { buffer: Buffer }])[1].buffer.toString(
                "utf-8",
            ),
        );

        expect(record).toHaveLength(2);
        expect(record.map((t: { id: string }) => t.id)).toEqual([
            "tr-plaud",
            "tr-riffado",
        ]);
    });

    it("keeps the raw speaker labels in the archived transcript", async () => {
        storage.files.set("audio/rec-1.mp3", Buffer.from("audio"));
        mockSelectSequence([
            [
                {
                    id: "rec-1",
                    userId: "user-1",
                    title: "enc-filename",
                    occurredAt: new Date("2026-01-01T00:00:00Z"),
                    endTime: new Date("2026-01-01T00:01:00Z"),
                    duration: 60000,
                    filesize: 5,
                    deviceSn: "SN123",
                    storagePath: "audio/rec-1.mp3",
                },
            ],
            [
                {
                    id: "tr-1",
                    recordingId: "rec-1",
                    source: "riffado",
                    text: "speaker_0: Ahoj.",
                    createdAt: new Date("2026-01-01T00:02:00Z"),
                },
            ],
            [],
            [],
            [],
        ]);

        await buildAndUploadExportArchive({
            scope: { kind: "personal", userId: "user-1" },
            sourceStorage: storage,
            mailStorage: storage,
            destinationStorage: storage,
            storageKey: "exports/user-1/job-1.zip",
        });

        const entries = await readZipEntries(storage.uploaded as Buffer);
        const transcript = [...entries.entries()].find(([name]) =>
            name.endsWith("/transcript.txt"),
        );

        // The archive is the restorable copy, so it stores what the database
        // stores and leaves the overlay to `knowledge/people.json`. The JSON
        // export and the document sidecars project names instead; the three
        // must not silently converge on different answers.
        expect(transcript?.[1].buffer.toString("utf-8")).toBe(
            "decrypted:speaker_0: Ahoj.",
        );
    });

    it("keeps every tombstone's winner inside the same archive", async () => {
        mockSelectSequence([
            [],
            [
                {
                    id: "p-loser",
                    displayName: "enc-Alice",
                    primaryEmail: null,
                    notes: null,
                    mergedIntoId: "p-keep",
                    createdAt: new Date("2026-01-01T00:00:00Z"),
                },
                {
                    id: "p-keep",
                    displayName: "enc-Bob",
                    primaryEmail: null,
                    notes: null,
                    mergedIntoId: null,
                    createdAt: new Date("2026-01-01T00:00:00Z"),
                },
            ],
            [],
        ]);

        await buildAndUploadExportArchive({
            scope: { kind: "personal", userId: "user-1" },
            sourceStorage: storage,
            mailStorage: storage,
            destinationStorage: storage,
            storageKey: "exports/user-1/job-1.zip",
        });

        const entries = await readZipEntries(storage.uploaded as Buffer);
        const knowledge = JSON.parse(
            entries.get("knowledge/people.json")?.buffer.toString("utf-8") ??
                "{}",
        );
        const ids = new Set(
            (knowledge.people as { id: string }[]).map((person) => person.id),
        );
        for (const person of knowledge.people as {
            mergedIntoId: string | null;
        }[]) {
            if (person.mergedIntoId) {
                expect(ids.has(person.mergedIntoId)).toBe(true);
            }
        }
    });

    it("omits the knowledge section entirely when there is none", async () => {
        mockSelectSequence([[], [], []]);

        await buildAndUploadExportArchive({
            scope: { kind: "personal", userId: "user-1" },
            sourceStorage: storage,
            mailStorage: storage,
            destinationStorage: storage,
            storageKey: "exports/user-1/job-1.zip",
        });

        const entries = await readZipEntries(storage.uploaded as Buffer);
        expect([...entries.keys()]).not.toContain("knowledge/people.json");
        expect([...entries.keys()]).not.toContain("knowledge/vocabulary.json");
        expect([...entries.keys()]).not.toContain("knowledge/entities.json");
        expect([...entries.keys()]).not.toContain("knowledge/facts.json");
        const manifest = JSON.parse(
            entries.get("manifest.json")?.buffer.toString("utf-8") ?? "{}",
        );
        expect(manifest.knowledge).toBeUndefined();
    });

    it("bundles audio, transcript, and summary per recording plus a manifest", async () => {
        storage.files.set("audio/rec-1.mp3", Buffer.from("fake-audio-bytes-1"));

        mockSelectSequence([
            [
                {
                    id: "rec-1",
                    userId: "user-1",
                    title: "enc-filename",
                    occurredAt: new Date("2026-01-01T00:00:00Z"),
                    endTime: new Date("2026-01-01T00:01:00Z"),
                    duration: 60000,
                    filesize: 18,
                    deviceSn: "SN123",
                    storagePath: "audio/rec-1.mp3",
                },
            ],
            [
                {
                    id: "tr-1",
                    recordingId: "rec-1",
                    source: "riffado",
                    text: "enc-transcript",
                    createdAt: new Date("2026-01-01T00:02:00Z"),
                },
            ],
            [
                {
                    itemId: "rec-1",
                    summary: "A concise summary",
                    actionItems: ["do a thing"],
                    keyPoints: ["key point"],
                    provider: "openai",
                    model: "gpt-4o",
                    createdAt: new Date("2026-01-01T00:02:00Z"),
                },
            ],
        ]);

        const result = await buildAndUploadExportArchive({
            scope: { kind: "personal", userId: "user-1" },
            sourceStorage: storage,
            mailStorage: storage,
            destinationStorage: storage,
            storageKey: "exports/user-1/job-1.zip",
        });

        expect(result.recordingCount).toBe(1);
        expect(result.fileSize).toBeGreaterThan(0);
        expect(storage.uploaded).not.toBeNull();

        const entries = await readZipEntries(storage.uploaded as Buffer);
        const names = [...entries.keys()];
        expect(names).toContain("manifest.json");
        expect(names.some((n) => n.endsWith("/audio.mp3"))).toBe(true);
        expect(names.some((n) => n.endsWith("/transcript.txt"))).toBe(true);
        expect(names.some((n) => n.endsWith("/summary.json"))).toBe(true);

        const manifest = JSON.parse(
            entries.get("manifest.json")?.buffer.toString("utf-8") ?? "{}",
        );
        expect(manifest.recordings).toHaveLength(1);
        expect(manifest.recordings[0].audio.included).toBe(true);
        expect(manifest.recordings[0].transcript.included).toBe(true);
        expect(manifest.recordings[0].summary.included).toBe(true);
        expect(manifest.recordings[0].filename).toBe("decrypted:enc-filename");

        const transcriptEntry = [...entries.entries()].find(([n]) =>
            n.endsWith("/transcript.txt"),
        );
        expect(transcriptEntry?.[1].buffer.toString("utf-8")).toBe(
            "decrypted:enc-transcript",
        );

        // Regression: the summary must go through decryptText/
        // decryptJsonField before landing in the archive, same as the
        // transcript -- otherwise the "summary.json" entry would contain
        // ciphertext instead of the user's readable summary.
        const summaryEntry = [...entries.entries()].find(([n]) =>
            n.endsWith("/summary.json"),
        );
        const summaryJson = JSON.parse(
            summaryEntry?.[1].buffer.toString("utf-8") ?? "{}",
        );
        expect(summaryJson.summary).toBe("decrypted:A concise summary");
        expect(summaryJson.actionItems).toEqual(["decrypted:do a thing"]);
        expect(summaryJson.keyPoints).toEqual(["decrypted:key point"]);

        // Audio is already-compressed media -- deflating it again wastes
        // CPU for no size benefit, so it should be stored (method 0), not
        // deflated (method 8). The small text entries are worth deflating.
        const audioEntry = [...entries.entries()].find(([n]) =>
            n.endsWith("/audio.mp3"),
        );
        expect(audioEntry?.[1].compressionMethod).toBe(0);
        expect(entries.get("manifest.json")?.compressionMethod).toBe(8);
    });

    it("bundles skipped review state before its summary produces any tasks", async () => {
        archivedReviews.push({
            itemId: "rec-1",
            view: "private",
            taskReviewSkipped: true,
            taskReviewChanged: true,
        });
        mockSelectSequence([
            [
                {
                    id: "rec-1",
                    userId: "user-1",
                    title: "enc-recording",
                    occurredAt: new Date("2026-01-01T00:00:00Z"),
                    endTime: new Date("2026-01-01T00:01:00Z"),
                    duration: 60000,
                    filesize: 0,
                    deviceSn: "SN-1",
                    storagePath: "audio/missing.mp3",
                },
            ],
            [],
            [],
        ]);
        await buildAndUploadExportArchive({
            scope: { kind: "personal", userId: "user-1" },
            sourceStorage: storage,
            mailStorage: storage,
            destinationStorage: storage,
            storageKey: "exports/reviews.zip",
        });
        const entries = await readZipEntries(storage.uploaded as Buffer);
        expect(
            JSON.parse(
                entries.get("tasks/reviews.json")?.buffer.toString("utf8") ??
                    "[]",
            ),
        ).toEqual(archivedReviews);
        expect(
            JSON.parse(
                entries.get("manifest.json")?.buffer.toString("utf8") ?? "{}",
            ).taskReviews,
        ).toEqual({ count: 1, path: "tasks/reviews.json" });
    });

    it("carries a recording's accepted tasks", async () => {
        archivedTasks.set("rec-1", [
            { id: "task-1", status: "done", text: "Draft the pricing page" },
        ]);
        mockSelectSequence([
            [
                {
                    id: "rec-1",
                    userId: "user-1",
                    title: "enc-filename",
                    occurredAt: new Date("2026-01-01T00:00:00Z"),
                    endTime: new Date("2026-01-01T00:01:00Z"),
                    duration: 60000,
                    filesize: 18,
                    deviceSn: "SN123",
                    storagePath: "audio/missing.mp3",
                },
            ],
            [],
            [],
        ]);
        try {
            await buildAndUploadExportArchive({
                scope: { kind: "personal", userId: "user-1" },
                sourceStorage: storage,
                mailStorage: storage,
                destinationStorage: storage,
                storageKey: "exports/user-1/job-tasks.zip",
            });
        } finally {
            archivedTasks.clear();
        }
        const entries = await readZipEntries(storage.uploaded as Buffer);
        const tasksEntry = [...entries.entries()].find(([name]) =>
            name.endsWith("/tasks.json"),
        );
        expect(
            JSON.parse(tasksEntry?.[1].buffer.toString("utf-8") ?? "[]"),
        ).toEqual([
            { id: "task-1", status: "done", text: "Draft the pricing page" },
        ]);
        const manifest = JSON.parse(
            entries.get("manifest.json")?.buffer.toString("utf-8") ?? "{}",
        );
        expect(manifest.recordings[0].tasks).toMatchObject({
            included: true,
            count: 1,
        });
    });

    it("records the size of what was stored when the storage starts reading late", async () => {
        // LocalStorage checks its directory before it pipes the archive to
        // disk: whatever flowed before that was counted but never written,
        // so the download's Content-Length promised bytes the file lacked.
        const late = new LateStorage();
        late.files.set("audio/rec-1.mp3", Buffer.alloc(256 * 1024, 7));
        mockSelectSequence([
            [
                {
                    id: "rec-1",
                    userId: "user-1",
                    title: "enc-filename",
                    occurredAt: new Date("2026-01-01T00:00:00Z"),
                    endTime: new Date("2026-01-01T00:01:00Z"),
                    duration: 60000,
                    filesize: 256 * 1024,
                    deviceSn: "SN123",
                    storagePath: "audio/rec-1.mp3",
                },
            ],
            [],
            [],
        ]);

        const result = await buildAndUploadExportArchive({
            scope: { kind: "personal", userId: "user-1" },
            sourceStorage: late,
            mailStorage: late,
            destinationStorage: late,
            storageKey: "exports/user-1/job-late.zip",
        });

        expect(late.uploaded?.length).toBe(result.fileSize);
        const entries = await readZipEntries(late.uploaded as Buffer);
        const audio = [...entries.entries()].find(([n]) =>
            n.endsWith("/audio.mp3"),
        );
        expect(audio?.[1].buffer.length).toBe(256 * 1024);
    });

    describe("an encrypted recording", () => {
        const masterKey = Buffer.alloc(32, 8);
        const plaintext = Buffer.alloc(3 * SEGMENT_SIZE + 77);
        for (let i = 0; i < plaintext.length; i++)
            plaintext[i] = (i * 31) % 251;

        function recordingRow() {
            return {
                id: "rec-enc",
                userId: "user-1",
                title: "enc-filename",
                occurredAt: new Date("2026-01-01T00:00:00Z"),
                endTime: new Date("2026-01-01T00:01:00Z"),
                duration: 60000,
                filesize: plaintext.length,
                deviceSn: "SN1",
                storagePath: "audio/rec-enc.ogg",
            };
        }

        async function archive() {
            mockSelectSequence([[recordingRow()], [], []]);
            await buildAndUploadExportArchive({
                scope: { kind: "personal", userId: "user-1" },
                sourceStorage: new MediaStorage(storage, {
                    encryptWrites: false,
                    masterKey: () => masterKey,
                }),
                mailStorage: storage,
                destinationStorage: storage,
                storageKey: "exports/user-1/encrypted.zip",
            });
            const entries = await readZipEntries(storage.uploaded as Buffer);
            const manifest = JSON.parse(
                entries.get("manifest.json")?.buffer.toString("utf-8") ?? "{}",
            );
            const audio = [...entries.entries()].find(([name]) =>
                name.endsWith("/audio.ogg"),
            );
            return { manifest, audio: audio?.[1].buffer };
        }

        it("stores the decrypted audio, so its MD5 is the plaintext's", async () => {
            storage.files.set(
                "audio/rec-enc.ogg",
                encryptSegmentedBuffer(plaintext, masterKey),
            );
            const { manifest, audio } = await archive();
            expect(manifest.recordings[0].audio.included).toBe(true);
            expect(audio?.length).toBe(plaintext.length);
            expect(
                createHash("md5")
                    .update(audio ?? "")
                    .digest("hex"),
            ).toBe(createHash("md5").update(plaintext).digest("hex"));
        });

        it("reads raw mail from the mail store and audio through the media store", async () => {
            storage.files.set(
                "audio/rec-enc.ogg",
                encryptSegmentedBuffer(plaintext, masterKey),
            );
            const mailStore = new FakeStorage();
            const raw = Buffer.from(
                "From: Jitka Dvořáková <jitka@example.com>\r\n\r\nHello",
            );
            mailStore.files.set("mail/user-1/mail-1.eml.enc", raw);
            vi.mocked(collectArchivedMail).mockResolvedValueOnce([
                {
                    id: "mail-1",
                    ownerUserId: "user-1",
                    subject: "Hello",
                    occurredAt: "2026-01-02T00:00:00.000Z",
                    rawStoragePath: "mail/user-1/mail-1.eml.enc",
                    segments: [],
                    summaries: [],
                } as unknown as ArchivedMail,
            ]);
            const media = new MediaStorage(storage, {
                encryptWrites: false,
                masterKey: () => masterKey,
            });
            const mediaFile = vi.spyOn(media, "downloadFile");
            mockSelectSequence([[recordingRow()], [], []]);
            await buildAndUploadExportArchive({
                scope: { kind: "personal", userId: "user-1" },
                sourceStorage: media,
                mailStorage: mailStore,
                destinationStorage: storage,
                storageKey: "exports/user-1/mixed.zip",
            });
            const entries = await readZipEntries(storage.uploaded as Buffer);
            const manifest = JSON.parse(
                entries.get("manifest.json")?.buffer.toString("utf-8") ?? "{}",
            );
            expect(manifest.recordings[0].audio.included).toBe(true);
            const audio = [...entries.entries()].find(([name]) =>
                name.endsWith("/audio.ogg"),
            );
            expect(audio?.[1].buffer.equals(plaintext)).toBe(true);
            expect(manifest.mail[0].raw).toEqual({ included: true });
            const eml = [...entries.entries()].find(([name]) =>
                name.endsWith("/message.eml"),
            );
            expect(eml?.[1].buffer.equals(raw)).toBe(true);
            expect(mediaFile).not.toHaveBeenCalled();
        });

        it("marks the entry interrupted when a segment fails authentication and finishes the archive", async () => {
            const object = encryptSegmentedBuffer(plaintext, masterKey);
            object[SEGMENTED_HEADER_LENGTH + 2 * (SEGMENT_SIZE + 16) + 9] ^= 1;
            storage.files.set("audio/rec-enc.ogg", object);
            const { manifest, audio } = await archive();
            expect(manifest.recordings[0].audio).toMatchObject({
                included: false,
                reason: expect.stringContaining("Audio stream interrupted"),
            });
            expect(audio?.equals(plaintext.subarray(0, audio.length))).toBe(
                true,
            );
            expect(audio?.length).toBeLessThan(plaintext.length);
        });
    });

    it("skips missing audio without failing the whole export, and notes why in the manifest", async () => {
        // No file registered at this storagePath -- exists() returns false.
        mockSelectSequence([
            [
                {
                    id: "rec-missing",
                    userId: "user-1",
                    title: "enc-filename",
                    occurredAt: new Date("2026-01-01T00:00:00Z"),
                    endTime: new Date("2026-01-01T00:01:00Z"),
                    duration: 1000,
                    filesize: 0,
                    deviceSn: "SN1",
                    storagePath: "audio/does-not-exist.mp3",
                },
            ],
            [],
            [],
        ]);

        const result = await buildAndUploadExportArchive({
            scope: { kind: "personal", userId: "user-1" },
            sourceStorage: storage,
            mailStorage: storage,
            destinationStorage: storage,
            storageKey: "exports/user-1/job-2.zip",
        });

        expect(result.recordingCount).toBe(1);
        const entries = await readZipEntries(storage.uploaded as Buffer);
        const manifest = JSON.parse(
            entries.get("manifest.json")?.buffer.toString("utf-8") ?? "{}",
        );
        expect(manifest.recordings[0].audio.included).toBe(false);
        expect(manifest.recordings[0].audio.reason).toBeTruthy();
        // No audio entry should have been written for this recording.
        expect([...entries.keys()].some((n) => n.includes("audio"))).toBe(
            false,
        );
    });

    it("aborts and rejects immediately when the signal is already aborted", async () => {
        mockSelectSequence([[], [], []]);
        const controller = new AbortController();
        controller.abort();

        await expect(
            buildAndUploadExportArchive({
                scope: { kind: "personal", userId: "user-1" },
                sourceStorage: storage,
                mailStorage: storage,
                destinationStorage: storage,
                storageKey: "exports/user-1/job-3.zip",
                signal: controller.signal,
            }),
        ).rejects.toThrow();
    });

    it("leaves an archive without authored processing choices unchanged", async () => {
        mockSelectSequence([[], [], []]);

        const result = await buildAndUploadExportArchive({
            scope: { kind: "personal", userId: "user-1" },
            sourceStorage: storage,
            mailStorage: storage,
            destinationStorage: storage,
            storageKey: "exports/user-1/job-4.zip",
        });

        expect(result.recordingCount).toBe(0);
        const entries = await readZipEntries(storage.uploaded as Buffer);
        expect([...entries.keys()]).toEqual(["manifest.json"]);
    });

    it.each([
        ["the backend", false],
        ["the media store", true],
    ])(
        "rejects (rather than hanging forever) when aborted while waiting for a stuck audio stream from %s to settle",
        async (_source, media) => {
            // Regression: the pre-manifest `await` on every audio entry
            // settling was not raced against `signal`, so an abort while an
            // entry was still draining (or stuck) would hang the whole
            // function instead of rejecting -- silently defeating the
            // worker's stall/max-duration guard, which needs this promise to
            // actually settle to stop the job.
            storage.stuckPaths.add("audio/stuck.mp3");
            mockSelectSequence([
                [
                    {
                        id: "rec-stuck",
                        userId: "user-1",
                        title: "enc-filename",
                        occurredAt: new Date("2026-01-01T00:00:00Z"),
                        endTime: new Date("2026-01-01T00:01:00Z"),
                        duration: 1000,
                        filesize: 100,
                        deviceSn: "SN1",
                        storagePath: "audio/stuck.mp3",
                    },
                ],
                [],
                [],
            ]);

            const controller = new AbortController();
            const promise = buildAndUploadExportArchive({
                scope: { kind: "personal", userId: "user-1" },
                sourceStorage: media
                    ? new MediaStorage(storage, {
                          encryptWrites: false,
                          masterKey: () => Buffer.alloc(32),
                      })
                    : storage,
                mailStorage: storage,
                destinationStorage: storage,
                storageKey: "exports/user-1/job-5.zip",
                signal: controller.signal,
            });
            // Let the build start and reach the audio-settled wait, then abort.
            setTimeout(() => controller.abort(), 20);

            await expect(promise).rejects.toThrow(/abort/i);
        },
        5000,
    );

    it("stops a stuck audio source when the archive destination fails", async () => {
        const path = "audio/stuck.mp3";
        const started = Promise.withResolvers<void>();
        const destination = Promise.withResolvers<string>();
        const source = new StuckReadable();
        vi.spyOn(source, "_read").mockImplementation(() => started.resolve());
        vi.spyOn(storage, "downloadStream").mockResolvedValue(source);
        vi.spyOn(storage, "uploadStream").mockReturnValue(destination.promise);
        storage.stuckPaths.add(path);
        mockSelectSequence([
            [
                {
                    id: "rec-stuck",
                    userId: "user-1",
                    title: "enc-filename",
                    occurredAt: new Date("2026-01-01T00:00:00Z"),
                    endTime: new Date("2026-01-01T00:01:00Z"),
                    duration: 1000,
                    filesize: 100,
                    deviceSn: "SN1",
                    storagePath: path,
                },
            ],
            [],
            [],
        ]);
        const request = new AbortController();
        const build = buildAndUploadExportArchive({
            scope: { kind: "personal", userId: "user-1" },
            sourceStorage: storage,
            mailStorage: storage,
            destinationStorage: storage,
            storageKey: "archive.zip",
            signal: request.signal,
        });
        const watchdog = setTimeout(() => request.abort(), 300);
        try {
            await Promise.race([started.promise, build]);
            destination.reject(new Error("destination stalled"));
            await expect(build).rejects.toThrow("destination stalled");
            expect(source.destroyed).toBe(true);
        } finally {
            clearTimeout(watchdog);
        }
    });

    it.each([
        "destination failure",
        "archiver failure",
        "request abort",
    ] as const)("rejects on %s even when ZIP finalization never settles", async (cause) => {
        mockSelectSequence([[], [], []]);
        const destination = Promise.withResolvers<string>();
        const finalizing = Promise.withResolvers<ZipArchive>();
        const request = new AbortController();
        const failure = new Error(cause);
        const finalize = vi
            .spyOn(ZipArchive.prototype, "finalize")
            .mockImplementationOnce(function (this: ZipArchive) {
                finalizing.resolve(this);
                return new Promise<void>(() => {});
            });
        vi.spyOn(storage, "uploadStream").mockReturnValue(destination.promise);
        const build = buildAndUploadExportArchive({
            scope: { kind: "personal", userId: "user-1" },
            sourceStorage: storage,
            mailStorage: storage,
            destinationStorage: storage,
            storageKey: "archive.zip",
            signal: request.signal,
        });
        try {
            const writer = await finalizing.promise;
            if (cause === "destination failure") destination.reject(failure);
            else if (cause === "archiver failure")
                writer.emit("error", failure);
            else request.abort();
            await expect(build).rejects.toThrow(
                cause === "request abort" ? "Export aborted" : cause,
            );
        } finally {
            finalize.mockRestore();
        }
    }, 1000);
});
