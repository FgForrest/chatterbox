import {
    and,
    asc,
    desc,
    eq,
    exists,
    inArray,
    isNull,
    max,
    ne,
    not,
    or,
    type SQL,
    sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { db } from "@/db";
import {
    chatterItems,
    type EvidenceProvenance,
    mailContents,
    mailPendingShares,
    people,
    recordingFolderAssignments,
    recordings,
    recordingTasks,
    taskContentVectors,
    taskMentions,
    taskVectors,
    transcriptions,
} from "@/db/schema";
import { audioContentFrom } from "@/lib/content/audio-content";
import { contentKindColumn, hasContentKind } from "@/lib/content/item-kinds";
import { readItemContent } from "@/lib/content/read-item-content";
import type { ItemContent } from "@/lib/content/types";
import { decryptText, encryptText } from "@/lib/encryption/fields";
import { AppError, ErrorCode } from "@/lib/errors";
import { itemScopeFolderIds } from "@/lib/folders/item-scope";
import { getTranscriptSpeakers } from "@/lib/knowledge/attribution";
import {
    type EmbeddingUsage,
    embeddingClient,
} from "@/lib/knowledge/embeddings";
import { vectorGenerationFor } from "@/lib/knowledge/knowledge-embed";
import { findByName, knowledgeView } from "@/lib/knowledge/knowledge-loader";
import { domainLookupHash } from "@/lib/knowledge/lookup-hash";
import {
    inferSummarySpeakerNumberOffset,
    offsetSpeakerLabel,
    projectSummarySpeakerReferencesForExport,
    speakerAnchorId,
} from "@/lib/knowledge/speaker-references";
import { decodeVector, encodeVector } from "@/lib/knowledge/vector-search";
import { heardIsFirstNameOnly } from "@/lib/learn/name-match";
import { secretAddressMasker } from "@/lib/mail/redact";
import type { AgendaReviewedTask } from "@/lib/meetings/pipeline-context";
import { itemScopeFingerprint } from "@/lib/pipeline/scope-fingerprint";
import {
    ANY_TASK_ITEM,
    assignedToViewer,
    type TaskViewer,
    taskClosable,
    taskMergeable,
    taskReceived,
    taskRecordingShared,
    taskVisible,
} from "@/lib/tasks/access";
import {
    buildTasksContext,
    recordingOffsetMinutes,
    type TasksContextTask,
} from "@/lib/tasks/directive";
import {
    linkedTaskMentionCondition,
    taskMentionVisible,
} from "@/lib/tasks/mentions";
import {
    MAX_TASK_TEXT,
    type MergeTaskInput,
    mergeTargetPermission,
    prepareTaskMerge,
    privateProposalMayDisclose,
} from "@/lib/tasks/merge-rules";
import {
    locateQuote,
    locateTextQuote,
    normalizeTaskText,
} from "@/lib/tasks/quote";
import {
    filterTaskSearchCandidates,
    type RankedTaskCandidate,
    rankSimilarTaskCandidates,
    rankTaskCandidates,
    rankTaskSearchCandidates,
    TASK_CANDIDATE_LIMIT,
    type TaskRankingCandidate,
    type TaskSearchGroup,
    taskContentChunks,
} from "@/lib/tasks/ranking";
import type {
    ProposedTask,
    ProposedTaskMatch,
    ProposedTaskUpdate,
    TaskProposals,
} from "@/lib/tasks/store";
import type {
    SummaryTaskItem,
    SummaryTaskUpdate,
} from "@/lib/tasks/summary-items";
import {
    resolveOfferedTaskReference,
    speakerLabelOf,
} from "@/lib/tasks/summary-items";
import { readPreferredTranscript } from "@/lib/transcription/read-source";
import type { TranscriptTurn } from "@/lib/transcription/turns";

/** Already-decided tasks of a recording shown to its summary, at most. */
const MAX_DECIDED_IN_PROMPT = 60;
/** A name match at least this good names the person (exact or every word). */
const NAME_MATCH_FLOOR = 0.9;

export const MERGE_CANDIDATE_SCAN_LIMIT = 2_000;
const MERGE_VECTOR_LIMIT = 5_000;
const TASK_VECTOR_BATCH_SIZE = 500;
const MERGE_PAGE_REF_LIMIT = 60;

const QUERY_EMBEDDING_TIMEOUT_MS = 3_000;
const QUERY_EMBEDDING_MAX_LENGTH = 512;

/** The keyed fingerprint a task proposal is recognised by, rejected or kept. */
export function taskFingerprint(text: string): string {
    return domainLookupHash("recording-task", normalizeTaskText(text));
}

export interface TasksPromptContext {
    /** Appended to the summary's system message. */
    text: string;
    /** The `T<n>` references the prompt used, to the tasks they stand for. */
    refs: Map<string, string>;
    /** Folder scope used for this run's task matching. */
    scopeFingerprint: string;
    agendaTasks?: readonly AgendaReviewedTask[];
}

interface RecordingRow {
    id: string;
    userId: string;
    occurredAt: Date;
    timezone: number | null;
    zonemins: number | null;
}

interface CandidateTask extends TaskRankingCandidate {
    userId: string;
    dueDate: string | null;
    duePhrase: string | null;
    homeItemId: string | null;
    homeItemKind: "audio" | "mail" | null;
    homeItemTitle: string | null;
    assigneeName: string | null;
    shared: boolean;
}

const candidateMentionItem = alias(chatterItems, "candidate_mention_item");
const candidateHomeItem = alias(chatterItems, "candidate_home_item");
const candidateAssignee = alias(people, "candidate_assignee");

function confirmedSpeakerMap(
    rows: Awaited<ReturnType<typeof getTranscriptSpeakers>>,
): Map<string, { label: string; personId: string; name: string }> {
    const byAnchor = new Map<
        string,
        { label: string; personId: string; name: string }
    >();
    for (const row of rows) {
        if (row.status !== "confirmed" || !row.personId || !row.personName) {
            continue;
        }
        byAnchor.set(speakerAnchorId(row.label), {
            label: row.label,
            personId: row.personId,
            name: row.personName,
        });
    }
    return byAnchor;
}

/** Confirmed people on a transcript, by the anchor of their label. */
async function confirmedSpeakers(
    ownerUserId: string,
    transcriptionId: string,
    orgPeopleOnly: boolean,
): Promise<Map<string, { label: string; personId: string; name: string }>> {
    const rows = await getTranscriptSpeakers(ownerUserId, transcriptionId, {
        orgPeopleOnly,
    });
    return confirmedSpeakerMap(rows);
}

async function scopedTaskItemIds(
    reviewer: TaskViewer,
    scopeFolderIds: readonly string[],
): Promise<string[]> {
    if (scopeFolderIds.length === 0) return [];
    const folders = [...scopeFolderIds];
    const visible = and(
        isNull(chatterItems.deletedAt),
        taskVisible(reviewer, ANY_TASK_ITEM),
    );
    const [assigned, pending] = await Promise.all([
        db
            .select({ itemId: recordingFolderAssignments.itemId })
            .from(recordingFolderAssignments)
            .innerJoin(
                chatterItems,
                and(
                    eq(chatterItems.id, recordingFolderAssignments.itemId),
                    eq(chatterItems.userId, recordingFolderAssignments.userId),
                ),
            )
            .where(
                and(
                    sql`${recordingFolderAssignments.folderId} = any(${sql.param(folders)}::text[])`,
                    visible,
                ),
            ),
        db
            .select({ itemId: mailPendingShares.itemId })
            .from(mailPendingShares)
            .innerJoin(
                chatterItems,
                and(
                    eq(chatterItems.id, mailPendingShares.itemId),
                    eq(chatterItems.userId, mailPendingShares.userId),
                ),
            )
            .where(
                and(
                    sql`${mailPendingShares.folderId} = any(${sql.param(folders)}::text[])`,
                    visible,
                ),
            ),
    ]);
    return [...new Set([...assigned, ...pending].map((row) => row.itemId))];
}

async function scopedCandidates(
    recording: Pick<RecordingRow, "id">,
    reviewer: TaskViewer,
    scopeFolderIds: readonly string[],
    excludeCurrentItem = true,
    includeDecided = false,
): Promise<CandidateTask[]> {
    const scopedItemIds = await scopedTaskItemIds(reviewer, scopeFolderIds);
    const rows =
        scopedItemIds.length === 0
            ? []
            : await db
                  .select({
                      id: recordingTasks.id,
                      userId: recordingTasks.userId,
                      text: recordingTasks.text,
                      assigneePersonId: recordingTasks.assigneePersonId,
                      assigneeName: candidateAssignee.displayName,
                      dueDate: recordingTasks.dueDate,
                      duePhrase: recordingTasks.duePhrase,
                      homeItemId: candidateHomeItem.id,
                      homeItemKind: contentKindColumn(candidateHomeItem.kind),
                      homeItemTitle: candidateHomeItem.title,
                      shared: sql<boolean>`${taskRecordingShared(reviewer, {
                          id: candidateHomeItem.id,
                          userId: candidateHomeItem.userId,
                      })}`,
                      statementAt: taskMentions.statementAt,
                  })
                  .from(taskMentions)
                  .innerJoin(
                      recordingTasks,
                      eq(recordingTasks.id, taskMentions.taskId),
                  )
                  .innerJoin(
                      candidateHomeItem,
                      eq(candidateHomeItem.id, recordingTasks.itemId),
                  )
                  .innerJoin(
                      candidateMentionItem,
                      eq(candidateMentionItem.id, taskMentions.itemId),
                  )
                  .leftJoin(
                      candidateAssignee,
                      eq(candidateAssignee.id, recordingTasks.assigneePersonId),
                  )
                  .where(
                      and(
                          includeDecided
                              ? inArray(recordingTasks.status, [
                                    "open",
                                    "done",
                                    "dropped",
                                ])
                              : eq(recordingTasks.status, "open"),
                          ...(excludeCurrentItem
                              ? [ne(recordingTasks.itemId, recording.id)]
                              : []),
                          isNull(candidateHomeItem.deletedAt),
                          inArray(candidateHomeItem.kind, ["audio", "mail"]),
                          taskVisible(reviewer, {
                              id: candidateHomeItem.id,
                              userId: candidateHomeItem.userId,
                          }),
                          linkedTaskMentionCondition(),
                          inArray(taskMentions.itemId, scopedItemIds),
                          taskMentionVisible(
                              reviewer,
                              {
                                  itemId: taskMentions.itemId,
                                  userId: taskMentions.userId,
                                  view: taskMentions.view,
                              },
                              {
                                  id: candidateMentionItem.id,
                                  userId: candidateMentionItem.userId,
                                  deletedAt: candidateMentionItem.deletedAt,
                              },
                          ),
                      ),
                  )
                  .orderBy(
                      desc(taskMentions.statementAt),
                      asc(recordingTasks.id),
                      asc(taskMentions.id),
                  );
    const candidates = new Map<string, CandidateTask>();
    for (const row of rows.filter((row) =>
        hasContentKind(row, "homeItemKind"),
    )) {
        if (candidates.has(row.id)) continue;
        candidates.set(row.id, {
            ...row,
            text: decryptText(row.text),
            duePhrase: row.duePhrase ? decryptText(row.duePhrase) : null,
            assigneeName: row.assigneeName
                ? decryptText(row.assigneeName)
                : null,
            homeItemTitle: decryptText(row.homeItemTitle),
        });
    }
    if (!reviewer.isOrg) {
        const filed = await db
            .select({
                id: recordingTasks.id,
                userId: recordingTasks.userId,
                text: recordingTasks.text,
                assigneePersonId: recordingTasks.assigneePersonId,
                assigneeName: candidateAssignee.displayName,
                dueDate: recordingTasks.dueDate,
                statementAt: recordingTasks.createdAt,
            })
            .from(recordingTasks)
            .leftJoin(
                candidateHomeItem,
                eq(candidateHomeItem.id, recordingTasks.itemId),
            )
            .leftJoin(
                candidateAssignee,
                eq(candidateAssignee.id, recordingTasks.assigneePersonId),
            )
            .where(
                and(
                    inArray(recordingTasks.folderId, [...scopeFolderIds]),
                    isNull(recordingTasks.itemId),
                    includeDecided
                        ? inArray(recordingTasks.status, [
                              "open",
                              "done",
                              "dropped",
                          ])
                        : eq(recordingTasks.status, "open"),
                    taskVisible(reviewer, candidateHomeItem, true),
                ),
            );
        for (const row of filed)
            candidates.set(row.id, {
                ...row,
                text: decryptText(row.text),
                assigneeName: decryptText(row.assigneeName) ?? null,
                duePhrase: null,
                homeItemId: null,
                homeItemKind: null,
                homeItemTitle: null,
                shared: false,
            });
    }
    const values = [...candidates.values()];
    const statements = await visibleStatementTimes(
        reviewer,
        values.map((candidate) => candidate.id),
    );
    return values.map((candidate) => ({
        ...candidate,
        statementAt: statements.get(candidate.id) ?? candidate.statementAt,
    }));
}

async function visibleStatementTimes(
    reviewer: TaskViewer,
    taskIds: readonly string[],
): Promise<Map<string, Date>> {
    const latest = new Map<string, Date>();
    for (let offset = 0; offset < taskIds.length; offset += 5_000) {
        const ids = taskIds.slice(offset, offset + 5_000);
        const rows = await db
            .select({
                taskId: taskMentions.taskId,
                statementAt: max(taskMentions.statementAt),
            })
            .from(taskMentions)
            .innerJoin(
                candidateMentionItem,
                eq(candidateMentionItem.id, taskMentions.itemId),
            )
            .where(
                and(
                    inArray(taskMentions.taskId, ids),
                    linkedTaskMentionCondition(),
                    taskMentionVisible(
                        reviewer,
                        taskMentions,
                        candidateMentionItem,
                    ),
                ),
            )
            .groupBy(taskMentions.taskId);
        for (const row of rows) {
            if (row.statementAt) latest.set(row.taskId, row.statementAt);
        }
    }
    return latest;
}

async function unfiledCandidates(
    recording: RecordingRow,
    reviewer: TaskViewer,
    participantPersonIds: readonly string[],
    includeDecided = false,
): Promise<CandidateTask[]> {
    if (participantPersonIds.length === 0) return [];
    const rows = await db
        .select({
            id: recordingTasks.id,
            userId: recordingTasks.userId,
            text: recordingTasks.text,
            assigneePersonId: recordingTasks.assigneePersonId,
            assigneeName: candidateAssignee.displayName,
            dueDate: recordingTasks.dueDate,
            duePhrase: recordingTasks.duePhrase,
            homeItemId: chatterItems.id,
            homeItemKind: contentKindColumn(chatterItems.kind),
            homeItemTitle: chatterItems.title,
            shared: sql<boolean>`${taskRecordingShared(
                reviewer,
                ANY_TASK_ITEM,
            )}`,
            createdAt: recordingTasks.createdAt,
        })
        .from(recordingTasks)
        .innerJoin(chatterItems, eq(chatterItems.id, recordingTasks.itemId))
        .leftJoin(
            candidateAssignee,
            eq(candidateAssignee.id, recordingTasks.assigneePersonId),
        )
        .where(
            and(
                includeDecided
                    ? inArray(recordingTasks.status, [
                          "open",
                          "done",
                          "dropped",
                      ])
                    : eq(recordingTasks.status, "open"),
                inArray(recordingTasks.assigneePersonId, [
                    ...participantPersonIds,
                ]),
                ne(recordingTasks.itemId, recording.id),
                isNull(chatterItems.deletedAt),
                or(
                    isNull(chatterItems.id),
                    inArray(chatterItems.kind, ["audio", "mail"]),
                ),
                taskClosable(reviewer, ANY_TASK_ITEM),
            ),
        )
        .orderBy(desc(recordingTasks.createdAt), asc(recordingTasks.id));
    const statements = await visibleStatementTimes(
        reviewer,
        rows.map((row) => row.id),
    );
    return rows
        .filter((row) => hasContentKind(row, "homeItemKind"))
        .map((row) => ({
            id: row.id,
            userId: row.userId,
            text: decryptText(row.text),
            assigneePersonId: row.assigneePersonId,
            assigneeName: row.assigneeName
                ? decryptText(row.assigneeName)
                : null,
            dueDate: row.dueDate,
            duePhrase: row.duePhrase ? decryptText(row.duePhrase) : null,
            homeItemId: row.homeItemId,
            homeItemKind: row.homeItemKind,
            homeItemTitle: decryptText(row.homeItemTitle),
            shared: row.shared,
            statementAt: statements.get(row.id) ?? row.createdAt,
        }));
}

async function currentTaskVectors(
    candidates: readonly Pick<CandidateTask, "id" | "text" | "userId">[],
    generation: string,
    signal?: AbortSignal,
): Promise<Map<string, Float32Array>> {
    if (candidates.length === 0) return new Map();
    const vectors = new Map<string, Float32Array>();
    for (
        let offset = 0;
        offset < candidates.length && !signal?.aborted;
        offset += TASK_VECTOR_BATCH_SIZE
    ) {
        const batch = candidates.slice(offset, offset + TASK_VECTOR_BATCH_SIZE);
        const byUser = new Map<string, string[]>();
        for (const candidate of batch) {
            const ids = byUser.get(candidate.userId);
            if (ids) ids.push(candidate.id);
            else byUser.set(candidate.userId, [candidate.id]);
        }
        const rows = await db
            .select({
                taskId: taskVectors.taskId,
                inputHmac: taskVectors.inputHmac,
                vector: taskVectors.vector,
            })
            .from(taskVectors)
            .where(
                and(
                    eq(taskVectors.vectorGeneration, generation),
                    or(
                        ...[...byUser].map(([userId, taskIds]) =>
                            and(
                                eq(taskVectors.userId, userId),
                                inArray(taskVectors.taskId, taskIds),
                            ),
                        ),
                    ),
                ),
            );
        if (signal?.aborted) break;
        const textById = new Map(batch.map(({ id, text }) => [id, text]));
        for (const row of rows) {
            const text = textById.get(row.taskId);
            if (
                text &&
                row.inputHmac === domainLookupHash("vector-input", text)
            ) {
                vectors.set(row.taskId, decodeVector(decryptText(row.vector)));
            }
        }
    }
    return vectors;
}

async function persistTaskVectors(
    candidates: readonly CandidateTask[],
    generation: string,
    vectors: ReadonlyMap<string, Float32Array>,
): Promise<void> {
    const byId = new Map(
        candidates.map((candidate) => [candidate.id, candidate]),
    );
    const rows = [];
    for (const [taskId, vector] of vectors) {
        const candidate = byId.get(taskId);
        if (!candidate) continue;
        rows.push({
            userId: candidate.userId,
            taskId,
            vectorGeneration: generation,
            dim: vector.length,
            vector: encryptText(encodeVector(vector)),
            inputHmac: domainLookupHash("vector-input", candidate.text),
        });
    }
    if (rows.length === 0) return;
    await db
        .insert(taskVectors)
        .values(rows)
        .onConflictDoUpdate({
            target: [taskVectors.taskId, taskVectors.vectorGeneration],
            set: {
                userId: sql`excluded.user_id`,
                dim: sql`excluded.dim`,
                vector: sql`excluded.vector`,
                inputHmac: sql`excluded.input_hmac`,
                createdAt: new Date(),
            },
        });
}

interface ContentVectorKey {
    itemId: string;
    userId: string;
    sourceId: string;
    revision: number;
}

async function currentContentVectors(
    key: ContentVectorKey,
    generation: string,
    text: string,
): Promise<Map<number, Float32Array>> {
    const chunks = taskContentChunks(text);
    const vectors = new Map<number, Float32Array>();
    if (chunks.length === 0) return vectors;
    const rows = await db
        .select({
            chunkIndex: taskContentVectors.chunkIndex,
            inputHmac: taskContentVectors.inputHmac,
            vector: taskContentVectors.vector,
        })
        .from(taskContentVectors)
        .where(
            and(
                eq(taskContentVectors.userId, key.userId),
                eq(taskContentVectors.itemId, key.itemId),
                eq(taskContentVectors.contentSourceId, key.sourceId),
                eq(taskContentVectors.contentRevision, key.revision),
                eq(taskContentVectors.vectorGeneration, generation),
            ),
        )
        .orderBy(asc(taskContentVectors.chunkIndex));
    for (const row of rows) {
        const chunk = chunks[row.chunkIndex];
        if (
            chunk !== undefined &&
            row.inputHmac === domainLookupHash("vector-input", chunk)
        ) {
            vectors.set(row.chunkIndex, decodeVector(decryptText(row.vector)));
        }
    }
    return vectors;
}

/** Persist content vectors without transferring an existing row's ownership. */
export async function persistContentVectors(
    key: ContentVectorKey,
    generation: string,
    chunks: readonly string[],
    vectors: ReadonlyMap<number, Float32Array>,
): Promise<void> {
    await db.transaction(async (tx) => {
        const [item] = await tx
            .select({ kind: chatterItems.kind })
            .from(chatterItems)
            .where(
                and(
                    eq(chatterItems.id, key.itemId),
                    eq(chatterItems.userId, key.userId),
                    isNull(chatterItems.deletedAt),
                ),
            )
            .limit(1);
        if (!item || item.kind === "meeting") return;
        if (item.kind === "audio") {
            const [recording] = await tx
                .select({ deletedAt: recordings.deletedAt })
                .from(recordings)
                .where(
                    and(
                        eq(recordings.id, key.itemId),
                        eq(recordings.userId, key.userId),
                    ),
                )
                .for("update");
            if (!recording || recording.deletedAt) return;
            const [transcript] = await tx
                .select({ revision: transcriptions.revision })
                .from(transcriptions)
                .where(
                    and(
                        eq(transcriptions.id, key.sourceId),
                        eq(transcriptions.recordingId, key.itemId),
                        eq(transcriptions.userId, key.userId),
                    ),
                );
            if (!transcript || transcript.revision !== key.revision) return;
        } else {
            const [liveMail] = await tx
                .select({ id: chatterItems.id })
                .from(chatterItems)
                .where(
                    and(
                        eq(chatterItems.id, key.itemId),
                        eq(chatterItems.userId, key.userId),
                        isNull(chatterItems.deletedAt),
                    ),
                )
                .for("update");
            if (!liveMail) return;
            const [content] = await tx
                .select({ id: mailContents.id })
                .from(mailContents)
                .where(
                    and(
                        eq(mailContents.id, key.sourceId),
                        eq(mailContents.itemId, key.itemId),
                        eq(mailContents.userId, key.userId),
                        eq(mailContents.revision, key.revision),
                    ),
                );
            if (!content) return;
        }
        await tx
            .delete(taskContentVectors)
            .where(
                and(
                    eq(taskContentVectors.userId, key.userId),
                    eq(taskContentVectors.itemId, key.itemId),
                    eq(taskContentVectors.contentSourceId, key.sourceId),
                    or(
                        ne(taskContentVectors.contentRevision, key.revision),
                        ne(taskContentVectors.vectorGeneration, generation),
                    ),
                ),
            );
        const rows = [...vectors].flatMap(([index, vector]) => {
            const chunk = chunks[index];
            if (chunk === undefined) return [];
            return [
                {
                    userId: key.userId,
                    itemId: key.itemId,
                    contentSourceId: key.sourceId,
                    contentRevision: key.revision,
                    vectorGeneration: generation,
                    chunkIndex: index,
                    dim: vector.length,
                    vector: encryptText(encodeVector(vector)),
                    inputHmac: domainLookupHash("vector-input", chunk),
                },
            ];
        });
        if (rows.length === 0) return;
        await tx
            .insert(taskContentVectors)
            .values(rows)
            .onConflictDoUpdate({
                target: [
                    taskContentVectors.itemId,
                    taskContentVectors.contentSourceId,
                    taskContentVectors.contentRevision,
                    taskContentVectors.vectorGeneration,
                    taskContentVectors.chunkIndex,
                ],
                set: {
                    dim: sql`excluded.dim`,
                    vector: sql`excluded.vector`,
                    inputHmac: sql`excluded.input_hmac`,
                    createdAt: new Date(),
                },
                setWhere: sql`${taskContentVectors.userId} = excluded.user_id`,
            });
    });
}

async function rankedCandidateEntries(
    candidates: readonly CandidateTask[],
    itemText: string,
    participantPersonIds: readonly string[],
    usage: EmbeddingUsage,
    contentKey?: ContentVectorKey,
): Promise<RankedTaskCandidate<CandidateTask>[]> {
    const fallback = () =>
        rankTaskCandidates({ itemText, participantPersonIds, candidates });
    const client = embeddingClient();
    if (!client) return fallback();
    try {
        const generation = vectorGenerationFor(client.model);
        const contentChunks = taskContentChunks(itemText);
        if (contentChunks.length === 0) return fallback();
        const [taskVectorMap, contentVectorMap] = await Promise.all([
            currentTaskVectors(candidates, generation),
            contentKey
                ? currentContentVectors(contentKey, generation, itemText)
                : Promise.resolve(new Map<number, Float32Array>()),
        ]);
        type PendingEmbedding =
            | { kind: "content"; index: number; text: string }
            | { kind: "task"; candidate: CandidateTask; text: string };
        const pending: PendingEmbedding[] = [
            ...contentChunks.flatMap((text, index) =>
                contentVectorMap.has(index)
                    ? []
                    : [{ kind: "content" as const, index, text }],
            ),
            ...candidates.flatMap((candidate) =>
                taskVectorMap.has(candidate.id)
                    ? []
                    : [
                          {
                              kind: "task" as const,
                              candidate,
                              text: candidate.text,
                          },
                      ],
            ),
        ];
        const persisted = new Set<number>();
        const acceptBatch = async (
            start: number,
            vectors: readonly Float32Array[],
        ) => {
            const taskVectorsToPersist = new Map<string, Float32Array>();
            const contentVectorsToPersist = new Map<number, Float32Array>();
            for (const [offset, vector] of vectors.entries()) {
                const requestIndex = start + offset;
                if (persisted.has(requestIndex)) continue;
                const request = pending[requestIndex];
                if (!request) {
                    throw new Error(
                        "The embedding response does not match the request",
                    );
                }
                persisted.add(requestIndex);
                if (request.kind === "content") {
                    contentVectorMap.set(request.index, vector);
                    contentVectorsToPersist.set(request.index, vector);
                } else {
                    taskVectorMap.set(request.candidate.id, vector);
                    taskVectorsToPersist.set(request.candidate.id, vector);
                }
            }
            await Promise.all([
                persistTaskVectors(
                    candidates,
                    generation,
                    taskVectorsToPersist,
                ),
                contentKey && contentVectorsToPersist.size > 0
                    ? persistContentVectors(
                          contentKey,
                          generation,
                          contentChunks,
                          contentVectorsToPersist,
                      )
                    : Promise.resolve(),
            ]);
        };
        if (pending.length > 0) {
            const vectors = await client.embed(
                pending.map((request) => request.text),
                {
                    usage,
                    onBatch: (batch) => acceptBatch(batch.start, batch.vectors),
                },
            );
            if (vectors.length !== pending.length) {
                throw new Error(
                    "The embedding response does not match the request",
                );
            }
            await acceptBatch(0, vectors);
        }
        const itemVectors: Float32Array[] = [];
        for (const index of contentChunks.keys()) {
            const vector = contentVectorMap.get(index);
            if (!vector) {
                throw new Error("The embedding response omitted content");
            }
            itemVectors.push(vector);
        }
        const withVectors = candidates.map((candidate) => {
            const vector = taskVectorMap.get(candidate.id);
            if (!vector) {
                throw new Error("The embedding response omitted a task");
            }
            return { ...candidate, vector };
        });
        return rankTaskCandidates({
            itemText,
            participantPersonIds,
            candidates: withVectors,
            itemVectors,
        });
    } catch (error) {
        console.warn(
            "[tasks] task vectors unavailable; using word overlap:",
            error,
        );
        return fallback();
    }
}

async function rankedCandidates(
    candidates: readonly CandidateTask[],
    itemText: string,
    participantPersonIds: readonly string[],
    usage: EmbeddingUsage,
    contentKey?: ContentVectorKey,
): Promise<CandidateTask[]> {
    return (
        await rankedCandidateEntries(
            candidates,
            itemText,
            participantPersonIds,
            usage,
            contentKey,
        )
    )
        .slice(0, TASK_CANDIDATE_LIMIT)
        .map((entry) => entry.candidate);
}

export interface MergeCandidateView {
    id: string;
    text: string;
    dueDate: string | null;
    duePhrase: string | null;
    assignee: { personId: string; name: string } | null;
    homeItem: {
        id: string;
        kind: "audio" | "mail";
        title: string;
    } | null;
    direct?: true;
    version: number;
    group: TaskSearchGroup;
    requiresDisclosureConfirmation?: boolean;
}

export type MergeCandidateRef = Pick<MergeCandidateView, "id" | "group">;

export interface MergeCandidatePage {
    candidates: MergeCandidateView[];
    nextOffset: number | null;
    remaining?: MergeCandidateRef[];
    nextWindowOffset?: number | null;
    hasFolderScope?: boolean;
}

interface MergeSearchQuery {
    text: string;
    offset: number;
    limit: number;
    afterId?: string;
    similar?: boolean;
    pageIds?: readonly string[];
    signal?: AbortSignal;
}

interface MergeSearchItem {
    id: string;
    userId: string;
    kind: "audio" | "mail";
    title: string;
}

async function mergeRankingContent(
    content: ItemContent | null,
    title?: string,
) {
    const text = [
        ...(title === undefined ? [] : [title]),
        ...(content?.segments.flatMap((segment) =>
            segment.knownItemId ? [] : [segment.text],
        ) ?? []),
    ].join("\n");
    return title === undefined
        ? text
        : (await secretAddressMasker([text]))(text);
}

async function readMergeRankingContent(item: MergeSearchItem) {
    if (item.kind === "mail") return readItemContent(item.userId, item.id);
    const transcript = await readPreferredTranscript(item.id, item.userId);
    return transcript ? audioContentFrom(transcript) : null;
}

function contentVectorKey(
    userId: string,
    content: ItemContent,
): ContentVectorKey {
    return {
        itemId: content.itemId,
        userId,
        sourceId: content.sourceId,
        revision: content.revision,
    };
}

async function mergeSearchSource(
    viewer: TaskViewer,
    taskId: string,
    reviewItemId?: string,
) {
    const [row] = await db
        .select({
            id: recordingTasks.id,
            itemId: recordingTasks.itemId,
            source: recordingTasks.source,
            ownerUserId: recordingTasks.userId,
            status: recordingTasks.status,
            text: recordingTasks.text,
            note: recordingTasks.note,
            dueDate: recordingTasks.dueDate,
            version: recordingTasks.version,
            assigned: sql<boolean>`${assignedToViewer(viewer)}`,
            shared: sql<boolean>`${taskRecordingShared(viewer, ANY_TASK_ITEM)}`,
            received: sql<boolean>`${taskReceived(viewer, ANY_TASK_ITEM)}`,
            folderId: recordingTasks.folderId,
            itemUserId: chatterItems.userId,
            kind: contentKindColumn(chatterItems.kind),
            title: chatterItems.title,
        })
        .from(recordingTasks)
        .leftJoin(chatterItems, eq(chatterItems.id, recordingTasks.itemId))
        .where(
            and(
                eq(recordingTasks.id, taskId),
                isNull(chatterItems.deletedAt),
                or(
                    isNull(recordingTasks.itemId),
                    inArray(chatterItems.kind, ["audio", "mail"]),
                ),
                taskVisible(viewer, ANY_TASK_ITEM, true),
                reviewItemId
                    ? and(
                          eq(recordingTasks.itemId, reviewItemId),
                          or(
                              and(
                                  eq(recordingTasks.status, "proposed"),
                                  eq(recordingTasks.userId, viewer.userId),
                              ),
                              and(
                                  eq(recordingTasks.status, "open"),
                                  taskMergeable(viewer, ANY_TASK_ITEM),
                              ),
                          ),
                      )
                    : and(
                          eq(recordingTasks.status, "open"),
                          or(
                              taskMergeable(viewer, ANY_TASK_ITEM),
                              and(
                                  eq(recordingTasks.source, "direct"),
                                  assignedToViewer(viewer),
                              ),
                          ),
                      ),
            ),
        )
        .limit(1);
    if (!row) return null;
    return {
        source: {
            ...row,
            visible: true,
            text: decryptText(row.text),
            note:
                row.status === "open" && row.note
                    ? decryptText(row.note)
                    : null,
        } satisfies MergeTaskInput,
        item:
            row.itemId && row.itemUserId && row.kind && row.title !== null
                ? {
                      id: row.itemId,
                      userId: row.itemUserId,
                      kind: row.kind,
                      title: row.title,
                  }
                : null,
        folderId: row.folderId,
    };
}

function openMergeTargets(
    viewer: TaskViewer,
    source: MergeTaskInput,
    filter?: SQL,
) {
    return db
        .select({
            id: recordingTasks.id,
            userId: recordingTasks.userId,
            itemId: recordingTasks.itemId,
            source: recordingTasks.source,
            folderId: recordingTasks.folderId,
            status: recordingTasks.status,
            text: recordingTasks.text,
            note: recordingTasks.note,
            dueDate: recordingTasks.dueDate,
            duePhrase: recordingTasks.duePhrase,
            version: recordingTasks.version,
            assigneePersonId: recordingTasks.assigneePersonId,
            assigneeName: candidateAssignee.displayName,
            homeItemKind: contentKindColumn(chatterItems.kind),
            homeItemTitle: chatterItems.title,
            createdAt: recordingTasks.createdAt,
            assigned: sql<boolean>`${assignedToViewer(viewer)}`,
            shared: sql<boolean>`${taskRecordingShared(viewer, ANY_TASK_ITEM)}`,
            received: sql<boolean>`${taskReceived(viewer, ANY_TASK_ITEM)}`,
        })
        .from(recordingTasks)
        .leftJoin(chatterItems, eq(chatterItems.id, recordingTasks.itemId))
        .leftJoin(
            candidateAssignee,
            eq(candidateAssignee.id, recordingTasks.assigneePersonId),
        )
        .where(
            and(
                filter,
                ne(recordingTasks.id, source.id),
                eq(recordingTasks.status, "open"),
                isNull(chatterItems.deletedAt),
                or(
                    isNull(recordingTasks.itemId),
                    inArray(chatterItems.kind, ["audio", "mail"]),
                ),
                taskVisible(viewer, ANY_TASK_ITEM, true),
                not(taskReceived(viewer, ANY_TASK_ITEM)),
                source.status === "proposed" && source.shared
                    ? taskRecordingShared(viewer, ANY_TASK_ITEM)
                    : undefined,
            ),
        )
        .orderBy(desc(recordingTasks.updatedAt), asc(recordingTasks.id));
}

function mergeFolderCondition(
    viewer: TaskViewer,
    scopeFolders: readonly string[],
    scopedItems: readonly string[],
): SQL {
    const linked =
        scopedItems.length > 0
            ? exists(
                  db
                      .select({ id: taskMentions.id })
                      .from(taskMentions)
                      .innerJoin(
                          candidateMentionItem,
                          eq(candidateMentionItem.id, taskMentions.itemId),
                      )
                      .where(
                          and(
                              eq(taskMentions.taskId, recordingTasks.id),
                              sql`${taskMentions.itemId} = any(${sql.param(scopedItems)}::text[])`,
                              linkedTaskMentionCondition(),
                              taskMentionVisible(
                                  viewer,
                                  taskMentions,
                                  candidateMentionItem,
                              ),
                          ),
                      ),
              )
            : undefined;
    return (
        or(
            sql`coalesce(${recordingTasks.folderId} = any(${sql.param(scopeFolders)}::text[]), false)`,
            linked,
        ) ?? sql`false`
    );
}

type MergeTarget = Awaited<ReturnType<typeof openMergeTargets>>[number];

function canOfferMergeTarget(
    viewer: TaskViewer,
    source: MergeTaskInput,
    row: MergeTarget,
    reviewItemId?: string,
): boolean {
    // Stored note text is an upper bound on the UTF-16 length of its plaintext.
    const noteFits =
        (row.note?.length ?? 0) +
            (source.note?.length ?? 0) +
            Number(Boolean(row.note && source.note)) <=
        MAX_TASK_TEXT;
    try {
        prepareTaskMerge(
            viewer,
            {
                source,
                target: {
                    ...row,
                    ownerUserId: row.userId,
                    note: !noteFits && row.note ? decryptText(row.note) : null,
                    visible: true,
                    received: row.received,
                },
            },
            { reviewItemId },
        );
        return true;
    } catch (error) {
        if (error instanceof AppError) return false;
        throw error;
    }
}

async function mergeCandidateViews(
    source: MergeTaskInput,
    item: MergeSearchItem | null,
    sourceViewerId: string,
    page: readonly { candidate: MergeTarget; group: TaskSearchGroup }[],
): Promise<MergeCandidateView[]> {
    const disclosure =
        source.status === "proposed" &&
        !source.shared &&
        item &&
        page.some(({ candidate }) => candidate.shared) &&
        (await privateProposalMayDisclose(db, item.id, item.userId));
    return page.map(({ candidate, group }) => ({
        id: candidate.id,
        text: candidate.text,
        dueDate: candidate.dueDate,
        duePhrase:
            candidate.duePhrase &&
            (candidate.itemId || candidate.userId === sourceViewerId)
                ? decryptText(candidate.duePhrase)
                : null,
        assignee:
            candidate.assigneePersonId && candidate.assigneeName
                ? {
                      personId: candidate.assigneePersonId,
                      name: decryptText(candidate.assigneeName),
                  }
                : null,
        homeItem:
            candidate.itemId &&
            candidate.homeItemKind &&
            candidate.homeItemTitle !== null
                ? {
                      id: candidate.itemId,
                      kind: candidate.homeItemKind,
                      title: decryptText(candidate.homeItemTitle),
                  }
                : null,
        ...(candidate.source === "direct" ? { direct: true as const } : {}),
        version: candidate.version,
        group,
        ...(disclosure && candidate.shared
            ? { requiresDisclosureConfirmation: true }
            : {}),
    }));
}

async function queryEmbedding(
    client: NonNullable<ReturnType<typeof embeddingClient>>,
    text: string,
    usage: EmbeddingUsage,
    signal?: AbortSignal,
): Promise<Float32Array | undefined> {
    const timeout = AbortSignal.timeout(QUERY_EMBEDDING_TIMEOUT_MS);
    const cancel = signal ? AbortSignal.any([signal, timeout]) : timeout;
    if (cancel.aborted) return undefined;
    let onAbort: () => void = () => {};
    const aborted = new Promise<undefined>((resolve) => {
        onAbort = () => resolve(undefined);
        cancel.addEventListener("abort", onAbort, { once: true });
    });
    try {
        return await Promise.race([
            client
                .embed([text.slice(0, QUERY_EMBEDDING_MAX_LENGTH)], {
                    signal: cancel,
                    usage,
                })
                .then(([vector]) => vector),
            aborted,
        ]);
    } catch {
        return undefined;
    } finally {
        cancel.removeEventListener("abort", onAbort);
    }
}

/**
 * Budget task-vector reads for one merge search. Both typed and empty searches
 * consider at most 5,000 candidates combined, in folder-first tier order.
 * Empty searches use vectors only for tiers that fit within the budget.
 */
export function mergeSearchVectorTiers<T>(tiers: readonly (readonly T[])[]) {
    let remaining = MERGE_VECTOR_LIMIT;
    return tiers.map((tier) => {
        const candidates = tier.slice(0, remaining);
        remaining -= candidates.length;
        return candidates;
    });
}

async function searchOpenMergeTargets(
    viewer: TaskViewer,
    source: MergeTaskInput,
    item: MergeSearchItem | null,
    folderId: string | null,
    query: MergeSearchQuery,
    reviewItemId?: string,
): Promise<MergeCandidatePage> {
    const text = query.text.trim();
    const empty = { candidates: [], nextOffset: null };
    if (query.signal?.aborted) return empty;
    if (query.pageIds) {
        const ids = [...new Set(query.pageIds)].slice(0, query.limit);
        if (!ids.length) return empty;
        const rows = await openMergeTargets(
            viewer,
            source,
            inArray(recordingTasks.id, ids),
        );
        const byId = new Map(rows.map((row) => [row.id, row]));
        const page = ids.flatMap((id) => {
            const row = byId.get(id);
            if (!row) return [];
            const candidate = { ...row, text: decryptText(row.text) };
            return canOfferMergeTarget(viewer, source, candidate, reviewItemId)
                ? [{ candidate, group: "folder" as const }]
                : [];
        });
        return {
            candidates: await mergeCandidateViews(
                source,
                item,
                viewer.userId,
                page,
            ),
            nextOffset: null,
        };
    }
    const client = !text || query.similar ? embeddingClient() : null;
    if (
        query.similar &&
        (text.length < 2 || query.offset !== 0 || !client?.available)
    )
        return empty;
    const [scopeFolders, content] = await Promise.all([
        item
            ? itemScopeFolderIds(
                  item.id,
                  source.shared ? "org" : "private",
                  item.userId,
              )
            : Promise.resolve(folderId ? [folderId] : []),
        !text && item ? readMergeRankingContent(item) : null,
    ]);
    const hasFolderScope = scopeFolders.length > 0;
    const scopedItems = await scopedTaskItemIds(viewer, scopeFolders);
    const inFolder = hasFolderScope
        ? mergeFolderCondition(viewer, scopeFolders, scopedItems)
        : null;
    const [folder, other] = await Promise.all([
        inFolder ? openMergeTargets(viewer, source, inFolder) : [],
        openMergeTargets(
            viewer,
            source,
            and(
                inFolder ? not(inFolder) : undefined,
                mergeTargetPermission(viewer, source),
            ),
        ).limit(MERGE_CANDIDATE_SCAN_LIMIT),
    ]);
    if (query.signal?.aborted) return empty;
    const groups = [
        { tier: "folder" as const, rows: folder },
        { tier: "other" as const, rows: other },
    ];
    const tiers = groups.map(({ tier, rows }) => {
        const decrypted = rows.map((row) => ({
            ...row,
            tier,
            text: decryptText(row.text),
        }));
        const matches = text
            ? filterTaskSearchCandidates(
                  decrypted,
                  text,
                  query.similar === true,
              )
            : decrypted;
        return matches.filter((row) =>
            canOfferMergeTarget(viewer, source, row, reviewItemId),
        );
    });
    if (tiers.every((tier) => tier.length === 0)) return empty;
    const generation = client ? vectorGenerationFor(client.model) : null;
    const vectorTiers = generation ? mergeSearchVectorTiers(tiers) : [];
    if (query.similar && client && generation) {
        const candidates = vectorTiers.flat().map((candidate) => ({
            ...candidate,
            statementAt: candidate.createdAt,
        }));
        const vectors = await currentTaskVectors(
            candidates,
            generation,
            query.signal,
        );
        if (query.signal?.aborted || !vectors.size) return empty;
        const vector = await queryEmbedding(
            client,
            text,
            {
                userId: source.ownerUserId,
                recordingId: source.itemId,
                actorUserId: viewer.userId,
                credentialUserIds: [viewer.userId],
                query: true,
                payerUserId:
                    (source.shared ? viewer.orgUserId : null) ??
                    source.ownerUserId,
            },
            query.signal,
        );
        const page = rankSimilarTaskCandidates(
            candidates,
            text,
            vectors,
            vector,
        );
        return {
            candidates: await mergeCandidateViews(
                source,
                item,
                viewer.userId,
                page,
            ),
            nextOffset: null,
        };
    }

    const fullVectorTiers = vectorTiers.map((candidates, index) =>
        candidates.length === tiers[index]?.length ? candidates : [],
    );
    const rankingText =
        text ||
        (item
            ? await mergeRankingContent(
                  content,
                  item.kind === "mail" ? decryptText(item.title) : undefined,
              )
            : source.text);
    const [latest, speakers, contentVectors] = await Promise.all([
        visibleStatementTimes(
            viewer,
            tiers.flat().map(({ id }) => id),
        ),
        item && content?.kind === "audio"
            ? confirmedSpeakers(item.userId, content.sourceId, source.shared)
            : null,
        generation &&
        item &&
        content &&
        fullVectorTiers.some((tier) => tier.length > 0)
            ? currentContentVectors(
                  contentVectorKey(item.userId, content),
                  generation,
                  rankingText,
              )
            : new Map<number, Float32Array>(),
    ]);
    const participantPersonIds = [
        ...(content?.participants.flatMap(({ personId }) =>
            personId ? [personId] : [],
        ) ?? []),
        ...[...(speakers?.values() ?? [])].map(({ personId }) => personId),
    ];
    const itemVectors =
        contentVectors.size === taskContentChunks(rankingText).length
            ? [...contentVectors.values()]
            : [];
    const rankedTiers = await Promise.all(
        tiers.map(async (tier, index) => {
            const vectors =
                generation && itemVectors.length
                    ? await currentTaskVectors(
                          fullVectorTiers[index] ?? [],
                          generation,
                          query.signal,
                      )
                    : new Map<string, Float32Array>();
            const useVectors =
                vectors.size === tier.length &&
                itemVectors.length > 0 &&
                [...vectors.values()].every(
                    (vector) =>
                        vector.length > 0 &&
                        itemVectors.every(
                            (chunk) => chunk.length === vector.length,
                        ),
                );
            return rankTaskSearchCandidates(
                rankTaskCandidates({
                    itemText: rankingText,
                    participantPersonIds,
                    candidates: tier
                        .map((candidate) => ({
                            ...candidate,
                            statementAt:
                                latest.get(candidate.id) ?? candidate.createdAt,
                            vector: vectors.get(candidate.id),
                        }))
                        .sort((left, right) => left.id.localeCompare(right.id)),
                    itemVectors: useVectors ? itemVectors : undefined,
                }),
                text,
            );
        }),
    );
    if (query.signal?.aborted) return empty;
    const ranked = rankedTiers.flat();
    let start = query.offset;
    if (query.afterId) {
        const anchor = ranked.findIndex(
            ({ candidate }) => candidate.id === query.afterId,
        );
        start = anchor >= 0 ? anchor + 1 : Math.max(0, start - query.limit);
    }
    const end = start + query.limit;
    const page = ranked.slice(start, end);
    const windowEnd = end + MERGE_PAGE_REF_LIMIT;
    const remaining = ranked
        .slice(end, windowEnd)
        .map(({ candidate, group }) => ({ id: candidate.id, group }));
    return {
        candidates: await mergeCandidateViews(
            source,
            item,
            viewer.userId,
            page,
        ),
        nextOffset: remaining.length ? end : null,
        remaining,
        nextWindowOffset: ranked.length > windowEnd ? windowEnd : null,
        hasFolderScope,
    };
}

/** Search open targets for a proposal reviewed on this item. */
export async function searchMergeCandidates(
    reviewer: TaskViewer,
    itemId: string,
    query: MergeSearchQuery & { sourceTaskId?: string | null },
): Promise<MergeCandidatePage> {
    if (query.sourceTaskId) {
        const found = await mergeSearchSource(
            reviewer,
            query.sourceTaskId,
            itemId,
        );
        if (!found?.item)
            throw new AppError(ErrorCode.NOT_FOUND, "Task not found", 404);
        return searchOpenMergeTargets(
            reviewer,
            found.source,
            found.item,
            found.folderId,
            query,
            itemId,
        );
    }
    const [item] = await db
        .select({
            id: chatterItems.id,
            userId: chatterItems.userId,
            kind: contentKindColumn(chatterItems.kind),
            title: chatterItems.title,
            shared: sql<boolean>`${taskRecordingShared(reviewer, ANY_TASK_ITEM)}`,
        })
        .from(chatterItems)
        .where(
            and(
                eq(chatterItems.id, itemId),
                eq(chatterItems.userId, reviewer.userId),
                isNull(chatterItems.deletedAt),
                inArray(chatterItems.kind, ["audio", "mail"]),
            ),
        )
        .limit(1);
    if (!item || !hasContentKind(item, "kind")) {
        throw new AppError(
            ErrorCode.FORBIDDEN,
            "Merge search is limited to the item's owner",
            403,
        );
    }
    return searchOpenMergeTargets(
        reviewer,
        {
            id: "",
            itemId,
            ownerUserId: item.userId,
            source: "manual",
            status: "proposed",
            version: 0,
            dueDate: null,
            text: "",
            note: null,
            assigned: false,
            visible: true,
            shared: item.shared,
            received: false,
        },
        item,
        null,
        query,
        itemId,
    );
}

/** Search open targets for an accepted task the caller may merge. */
export async function searchAssignedMergeCandidates(
    viewer: TaskViewer,
    taskId: string,
    query: MergeSearchQuery,
): Promise<MergeCandidatePage | null> {
    const found = await mergeSearchSource(viewer, taskId);
    return found
        ? searchOpenMergeTargets(
              viewer,
              found.source,
              found.item,
              found.folderId,
              query,
          )
        : null;
}

/**
 * What a summary of `recording` is told about tasks: its date, tasks already
 * decided on it, and ranked open tasks with linked visible mentions in its
 * folder scope. Before filing, the earlier participant-based set is used.
 */
export async function loadTasksPromptContext({
    recording,
    transcriptionId,
    orgView,
    reviewer,
    noun,
    language = null,
    participants = [],
    itemText = "",
    rankingContent,
    agendaTasks = [],
}: {
    recording: RecordingRow;
    /** The transcript its speakers are confirmed on; null for a mail. */
    transcriptionId: string | null;
    orgView: boolean;
    reviewer: TaskViewer;
    noun?: "recording" | "mail";
    language?: string | null;
    participants?: readonly Pick<
        ItemContent["participants"][number],
        "ref" | "personId"
    >[];
    /** Plain item content used only to rank visible candidate tasks. */
    itemText?: string;
    rankingContent?: { content: ItemContent; title?: string };
    agendaTasks?: readonly AgendaReviewedTask[];
}): Promise<TasksPromptContext> {
    const decidedRows = await db
        .select({ text: recordingTasks.text })
        .from(recordingTasks)
        .where(
            and(
                eq(recordingTasks.itemId, recording.id),
                eq(recordingTasks.userId, recording.userId),
                ne(recordingTasks.status, "proposed"),
            ),
        )
        .orderBy(recordingTasks.position, recordingTasks.createdAt)
        .limit(MAX_DECIDED_IN_PROMPT);

    const transcriptSpeakerRows = transcriptionId
        ? await getTranscriptSpeakers(recording.userId, transcriptionId, {
              orgPeopleOnly: orgView,
          })
        : [];
    const speakers = confirmedSpeakerMap(transcriptSpeakerRows);
    const labelOf = new Map(
        [...speakers.values()].map((speaker) => [
            speaker.personId,
            speaker.label,
        ]),
    );
    for (const participant of participants) {
        if (participant.personId && !labelOf.has(participant.personId)) {
            labelOf.set(participant.personId, participant.ref);
        }
    }
    const participantPersonIds = [
        ...new Set([
            ...transcriptSpeakerRows.flatMap((speaker) =>
                speaker.personId ? [speaker.personId] : [],
            ),
            ...participants.flatMap((participant) =>
                participant.personId ? [participant.personId] : [],
            ),
        ]),
    ];
    const refs = new Map<string, string>();
    const open: TasksContextTask[] = [];
    const scopeFolderIds = await itemScopeFolderIds(
        recording.id,
        orgView ? "org" : "private",
        recording.userId,
    );
    const scopeViewer = orgView
        ? { ...reviewer, isOrg: true, includeReceived: false }
        : reviewer;
    const eligible =
        scopeFolderIds.length > 0
            ? await scopedCandidates(recording, scopeViewer, scopeFolderIds)
            : await unfiledCandidates(recording, scopeViewer, [
                  ...labelOf.keys(),
              ]);
    const agendaEligible = agendaTasks.length
        ? scopeFolderIds.length > 0
            ? await scopedCandidates(
                  recording,
                  scopeViewer,
                  scopeFolderIds,
                  true,
                  true,
              )
            : await unfiledCandidates(
                  recording,
                  scopeViewer,
                  [...labelOf.keys()],
                  true,
              )
        : [];
    const eligibleIds = new Set(agendaEligible.map((task) => task.id));
    const reviewedTasks = agendaTasks.filter((task) =>
        eligibleIds.has(task.id),
    );
    const reviewedIds = new Set(reviewedTasks.map((task) => task.id));
    const ranked = await rankedCandidates(
        eligible.filter((task) => !reviewedIds.has(task.id)),
        rankingContent
            ? await mergeRankingContent(
                  rankingContent.content,
                  rankingContent.title,
              )
            : itemText,
        participantPersonIds,
        {
            userId: recording.userId,
            recordingId: recording.id,
            actorUserId: reviewer.userId,
            credentialUserIds: [reviewer.userId],
            payerUserId:
                (orgView ? reviewer.orgUserId : null) ?? recording.userId,
        },
        rankingContent
            ? contentVectorKey(recording.userId, rankingContent.content)
            : undefined,
    );
    const rows = [
        ...reviewedTasks
            .filter(
                (task) =>
                    !task.changedDuringMeeting &&
                    ["open", "done"].includes(task.status),
            )
            .map((task) => ({ ...task })),
        ...ranked,
    ].slice(0, TASK_CANDIDATE_LIMIT);
    rows.forEach((row, index) => {
        const ref = `T${index + 1}`;
        refs.set(ref, row.id);
        open.push({
            ref,
            text: row.text,
            speaker: row.assigneePersonId
                ? (labelOf.get(row.assigneePersonId) ?? null)
                : null,
            assigneeName: row.assigneeName
                ? decryptText(row.assigneeName)
                : null,
            dueDate: row.dueDate,
            ...("status" in row ? { status: row.status } : {}),
        });
    });

    const text = buildTasksContext({
        noun,
        recordedAt: recording.occurredAt,
        offsetMinutes: recordingOffsetMinutes(
            recording.timezone,
            recording.zonemins,
        ),
        language,
        decided: [
            ...decidedRows.map((row) => decryptText(row.text)),
            ...reviewedTasks
                .filter((task) => task.changedDuringMeeting)
                .map((task) => task.text),
        ],
        open,
    });
    const mask = await secretAddressMasker([text]);
    return {
        text: mask(text),
        refs,
        agendaTasks: reviewedTasks,
        scopeFingerprint: await itemScopeFingerprint(
            recording.id,
            orgView ? "org" : "private",
            recording.userId,
        ),
    };
}

/**
 * Turn a summary's items into proposals: a speaker label becomes the person
 * confirmed on it, a heard name the one person of the Almanac it fully
 * names (marked for a check when only a first name was heard), speaker
 * references in the text become names, and a quote its place in the audio.
 * On a mail a participant reference becomes their name to look up, and a
 * quote its place in the text, with its provenance.
 */
export async function resolveTaskProposals({
    source,
    items,
    updates,
    refs,
    ownerUserId,
    transcriptionId,
    turns,
    language,
    orgView,
    reviewer,
    summaryText,
    mail = null,
}: {
    source: "riffado" | "plaud";
    items: readonly SummaryTaskItem[];
    updates: readonly SummaryTaskUpdate[];
    refs: ReadonlyMap<string, string>;
    ownerUserId: string;
    transcriptionId: string | null;
    turns: readonly TranscriptTurn[] | null;
    language: string | null;
    orgView: boolean;
    reviewer: TaskViewer;
    /** The summary's Markdown, to tell how its speaker numbers count. */
    summaryText: string;
    /** The content of the mail the summary is of. */
    mail?: ItemContent | null;
}): Promise<TaskProposals> {
    const participantOf = (ref: string) =>
        mail?.participants.find((participant) => participant.ref === ref);
    const participantName = (ref: string) =>
        participantOf(ref)?.displayName ?? null;
    const evidence = (quote: string | null) =>
        mail
            ? mailEvidence(mail, quote, language)
            : {
                  evidenceStartMs: locateQuote(turns, quote, language),
                  quotedAt: null,
              };
    const speakers = transcriptionId
        ? await confirmedSpeakers(ownerUserId, transcriptionId, orgView)
        : new Map<string, { label: string; personId: string; name: string }>();
    const nameOf = (label: string) =>
        speakers.get(speakerAnchorId(label))?.name ?? null;
    const offset = inferSummarySpeakerNumberOffset(
        [
            summaryText,
            ...items.map((item) => item.text),
            ...updates.flatMap((update) =>
                update.kind === "assignee" && update.assignee
                    ? [update.assignee]
                    : [],
            ),
        ].join("\n"),
        (turns ?? []).map((turn) => turn.speaker),
    );

    const needsLookup =
        items.some(
            (item) =>
                (!item.speaker && item.assignee) ||
                (mail && item.speaker && participantName(item.speaker)),
        ) ||
        updates.some((update) => {
            if (update.kind !== "assignee" || !update.assignee) return false;
            const ref = speakerLabelOf(update.assignee);
            return !ref || Boolean(mail && participantName(ref));
        });
    const view = needsLookup
        ? await knowledgeView({
              kind: "recording",
              ownerUserId,
              shared: orgView,
          })
        : null;

    const tasks: ProposedTask[] = [];
    const resolveAssignee = (
        speaker: string | null,
        namedAssignee: string | null,
    ): {
        assigneePersonId: string | null;
        assigneeHint: string | null;
        assigneeCheck: boolean;
    } => {
        let assigneePersonId: string | null = null;
        let assigneeHint: string | null = null;
        let assigneeCheck = false;
        const heard = mail
            ? (namedAssignee ?? (speaker ? participantName(speaker) : null))
            : namedAssignee;
        const known = mail && speaker ? participantOf(speaker) : undefined;
        if (known?.personId) {
            assigneePersonId = known.personId;
        } else if (mail) {
            const person =
                heard && view ? matchPerson(view, heard, language) : null;
            if (person) {
                assigneePersonId = person.id;
                assigneeCheck = heardIsFirstNameOnly(heard ?? "", {
                    name: person.name,
                    aliases: person.aliases,
                });
            } else {
                assigneeHint = heard;
            }
        } else if (speaker) {
            const resolvedSpeaker = speakers.get(
                speakerAnchorId(offsetSpeakerLabel(speaker, offset)),
            );
            if (resolvedSpeaker) {
                assigneePersonId = resolvedSpeaker.personId;
                assigneeCheck = offset !== 0;
            }
        } else if (namedAssignee && view) {
            const person = matchPerson(view, namedAssignee, language);
            if (person) {
                assigneePersonId = person.id;
                assigneeCheck = heardIsFirstNameOnly(namedAssignee, {
                    name: person.name,
                    aliases: person.aliases,
                });
            } else {
                assigneeHint = namedAssignee;
            }
        }
        if (assigneeCheck) {
            assigneeHint =
                heard ??
                (speaker ? nameOf(offsetSpeakerLabel(speaker, offset)) : null);
        }
        return { assigneePersonId, assigneeHint, assigneeCheck };
    };
    for (const item of items) {
        const text = projectSummarySpeakerReferencesForExport(
            item.text,
            nameOf,
            offset,
        ).trim();
        if (!text) continue;
        const { assigneePersonId, assigneeHint, assigneeCheck } =
            resolveAssignee(item.speaker, item.assignee);
        const candidateTaskIds = [
            ...new Set(
                (item.candidates ?? []).flatMap((ref) => {
                    const taskId = resolveOfferedTaskReference(ref, refs);
                    if (taskId) return [taskId];
                    return [];
                }),
            ),
        ];
        tasks.push({
            text,
            fingerprint: taskFingerprint(text),
            assigneePersonId,
            assigneeHint,
            assigneeCheck,
            dueDate: item.due?.date ?? null,
            duePhrase: item.due?.phrase ?? null,
            quote: item.quote,
            candidateTaskIds,
            ...evidence(item.quote),
        });
    }

    const matches: ProposedTaskMatch[] = [];
    const proposedUpdates: ProposedTaskUpdate[] = [];
    const matched = new Set<string>();
    for (const update of updates) {
        const taskId = resolveOfferedTaskReference(update.ref, refs);
        if (!taskId) {
            continue;
        }
        const located = evidence(update.quote);
        if (update.kind === "match") {
            if (matched.has(taskId)) continue;
            matched.add(taskId);
            matches.push({
                taskId,
                quote: update.quote,
                ...located,
            });
            continue;
        }
        const assigneeRef =
            update.kind === "assignee" ? speakerLabelOf(update.assignee) : null;
        const proposedAssignee =
            update.kind === "assignee"
                ? resolveAssignee(
                      assigneeRef,
                      assigneeRef ? null : (update.assignee ?? null),
                  )
                : {
                      assigneePersonId: null,
                      assigneeHint: null,
                      assigneeCheck: false,
                  };
        proposedUpdates.push({
            taskId,
            kind: update.kind,
            dueDate: update.due?.date ?? null,
            duePhrase: update.due?.phrase ?? null,
            ...proposedAssignee,
            quote: update.quote,
            ...located,
            ticked: false,
        });
    }

    return {
        source,
        tasks,
        matches,
        updates: proposedUpdates,
        reviewer,
        fingerprintOf: taskFingerprint,
    };
}

/**
 * Where in a mail a quote is, and how far to trust it: a quoted part was
 * written by someone else earlier, and a sender nothing verified may not be
 * who they say. Words not found anywhere may be from either: unless the
 * sender is verified and the mail quotes nothing, they are checked too.
 */
function mailEvidence(
    mail: ItemContent,
    quote: string | null,
    language: string | null,
): Pick<
    ProposedTask,
    "evidenceStartMs" | "evidenceText" | "evidenceProvenance" | "quotedAt"
> {
    const readable = mail.segments.filter(
        (segment) => !segment.knownItemId && segment.role !== "disclaimer",
    );
    const range = locateTextQuote(readable, quote, language);
    const segment = range
        ? mail.segments.find((item) => item.index === range.segmentIndex)
        : undefined;
    const authorOf = (ref: string | null | undefined) =>
        ref
            ? mail.participants.find((participant) => participant.ref === ref)
            : undefined;
    let provenance: EvidenceProvenance | null;
    if (segment) {
        provenance =
            segment.role === "quoted" || segment.role === "quoted_signature"
                ? "quoted"
                : authorOf(segment.participantRef)?.authenticated
                  ? null
                  : "unverified";
    } else {
        const sender = mail.participants.find((participant) =>
            participant.roles.includes("from"),
        );
        provenance = !sender?.authenticated
            ? "unverified"
            : readable.some(
                    (part) =>
                        part.role === "quoted" ||
                        part.role === "quoted_signature",
                )
              ? "unlocated"
              : null;
    }
    return {
        evidenceStartMs: null,
        evidenceText: range,
        evidenceProvenance: provenance,
        quotedAt: provenance === "quoted" ? (segment?.at ?? null) : null,
    };
}

function matchPerson(
    view: Awaited<ReturnType<typeof knowledgeView>>,
    heard: string,
    language: string | null,
): { id: string; name: string; aliases: string[] } | null {
    const people = new Map(
        view.items
            .filter((item) => item.kind === "person")
            .map((item) => [item.id, item]),
    );
    const matches = findByName(view, heard, language).filter(
        (match) => people.has(match.id) && match.score >= NAME_MATCH_FLOOR,
    );
    const [best, second] = matches;
    if (!best || (second && second.score === best.score)) return null;
    const person = people.get(best.id);
    if (!person) return null;
    return {
        id: person.id,
        name: person.name,
        aliases: person.names
            .filter((name) => name.kind === "alias")
            .map((name) => name.text),
    };
}
