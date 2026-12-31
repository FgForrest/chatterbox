import {
    and,
    eq,
    inArray,
    isNotNull,
    isNull,
    ne,
    notExists,
    or,
    sql,
} from "drizzle-orm";
import type { db } from "@/db";
import { lockTasksForDeletionInTx } from "@/db/queries/agenda-source-locks";
import { withholdDeletedTaskPointsInTx } from "@/db/queries/agenda-task-sources";
import { queryItemScopeFolderIds } from "@/db/queries/folder-scope";
import { learnSeenOrganizationScopeInTx } from "@/db/queries/learn-seen-sources";
import { ANY_TASK_ITEM, taskVisible } from "@/db/queries/task-visibility";
import {
    aiEnhancements,
    chatterItems,
    type EvidenceProvenance,
    people,
    recordingTaskRejections,
    recordingTasks,
    taskMentions,
    taskUpdateProposals,
} from "@/db/schema";
import { decryptText, encryptText } from "@/lib/encryption/fields";
import {
    orgOwnedCondition,
    visibleOwnerCondition,
} from "@/lib/knowledge/org-people";
import { isRecordingShared } from "@/lib/sharing/shared";
import type { TaskViewer } from "@/lib/tasks/access";
import {
    fieldProposalIsLater,
    plausibleQuotedStatementTime,
} from "@/lib/tasks/chronology";
import {
    evidenceKey,
    hasEvidence,
    storedEvidenceKey,
} from "@/lib/tasks/evidence-key";
import { logTaskStatusInTx } from "@/lib/tasks/status-transitions";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export interface ProposedTask {
    text: string;
    /** `fingerprintOf(text)`. */
    fingerprint: string;
    assigneePersonId: string | null;
    assigneeHint: string | null;
    assigneeCheck: boolean;
    dueDate: string | null;
    duePhrase: string | null;
    quote: string | null;
    evidenceStartMs: number | null;
    /** Where in a mail the quote is: a range of one segment's text. */
    evidenceText?: TextEvidence | null;
    /**
     * The quote is in a quoted part of a mail, by a sender nothing
     * verified, or not found in a mail with quoted parts: the proposal then
     * starts unticked.
     */
    evidenceProvenance?: EvidenceProvenance | null;
    /** A quoted mail header's claimed time, bounded when it is stored. */
    quotedAt?: Date | null;
    /** Existing tasks this ambiguous commitment may be, if any. */
    candidateTaskIds?: string[];
}

/** A range of one segment of a mail's content. */
export interface TextEvidence {
    segmentIndex: number;
    charStart: number;
    charEnd: number;
}

export interface ProposedTaskUpdate {
    taskId: string;
    kind: "done" | "drop" | "due" | "due_phrase" | "assignee";
    dueDate: string | null;
    duePhrase: string | null;
    assigneePersonId?: string | null;
    assigneeHint?: string | null;
    assigneeCheck?: boolean;
    quote: string | null;
    evidenceStartMs: number | null;
    evidenceText?: TextEvidence | null;
    evidenceProvenance?: EvidenceProvenance | null;
    quotedAt?: Date | null;
    /** Field changes never start selected. */
    ticked?: false;
}

export interface ProposedTaskMatch {
    taskId: string;
    quote: string | null;
    evidenceStartMs: number | null;
    evidenceText?: TextEvidence | null;
    evidenceProvenance?: EvidenceProvenance | null;
    quotedAt?: Date | null;
}

/** What one summary proposes, ready to store. */
export interface TaskProposals {
    /** Plaud proposals show in review as "not matched against earlier tasks". */
    source: "riffado" | "plaud";
    tasks: ProposedTask[];
    matches?: ProposedTaskMatch[];
    updates: ProposedTaskUpdate[];
    /** Reviewer whose candidate visibility is rechecked when output commits. */
    reviewer: TaskViewer;
    /**
     * The keyed fingerprint of a task text (`taskFingerprint`), passed in so
     * this module needs no secret of its own: the write compares the
     * recording's tasks under its lock.
     */
    fingerprintOf: (text: string) => string;
}

type ProposedEvidence = Pick<
    ProposedTaskMatch,
    | "quote"
    | "evidenceStartMs"
    | "evidenceText"
    | "evidenceProvenance"
    | "quotedAt"
>;

function statementAt(itemOccurredAt: Date, evidence: ProposedEvidence): Date {
    return evidence.evidenceProvenance === "quoted"
        ? plausibleQuotedStatementTime(itemOccurredAt, evidence.quotedAt)
        : itemOccurredAt;
}

/** Select insertable tasks in import order, taking the first of each fingerprint. */
export function newTaskProposals(
    tasks: readonly ProposedTask[],
    known: ReadonlySet<string>,
    rejected: ReadonlySet<string>,
): ProposedTask[] {
    const selected = new Set<string>();
    return tasks.filter(({ fingerprint }) => {
        if (
            known.has(fingerprint) ||
            rejected.has(fingerprint) ||
            selected.has(fingerprint)
        )
            return false;
        selected.add(fingerprint);
        return true;
    });
}

/**
 * Store a summary's proposals in its transaction. Untouched proposals are
 * replaced; reviewed tasks and remembered rejections survive.
 */
export async function writeTaskProposalsInTx(
    tx: Tx,
    {
        recordingId,
        ownerUserId,
        actorUserId,
        view = "private",
        contentSourceId = null,
        contentRevision = null,
        proposals,
    }: {
        recordingId: string;
        ownerUserId: string;
        actorUserId: string;
        view?: "private" | "org";
        contentSourceId?: string | null;
        contentRevision?: number | null;
        proposals: TaskProposals;
    },
): Promise<void> {
    const [item] = await tx
        .select({ occurredAt: chatterItems.occurredAt })
        .from(chatterItems)
        .where(
            and(
                eq(chatterItems.id, recordingId),
                eq(chatterItems.userId, ownerUserId),
            ),
        )
        .limit(1)
        .for("no key update");
    if (!item) return;
    const ambiguousMatches = proposals.tasks.flatMap((task) => {
        const candidateTaskIds = [...new Set(task.candidateTaskIds ?? [])];
        return candidateTaskIds.map(
            (taskId): ProposedTaskMatch => ({
                taskId,
                quote: task.quote,
                evidenceStartMs: task.evidenceStartMs,
                evidenceText: task.evidenceText,
                evidenceProvenance: task.evidenceProvenance,
                quotedAt: task.quotedAt,
            }),
        );
    });
    const proposedMatches = [...(proposals.matches ?? []), ...ambiguousMatches];
    const targets = [
        ...new Set([
            ...proposedMatches.map((match) => match.taskId),
            ...proposals.updates.map((update) => update.taskId),
        ]),
    ].sort();
    if (targets.length > 0) {
        await tx
            .select({ id: recordingTasks.id })
            .from(recordingTasks)
            .where(inArray(recordingTasks.id, targets))
            .orderBy(recordingTasks.id)
            .for("key share");
    }
    if (proposals.source === "riffado") {
        await tx
            .delete(taskMentions)
            .where(
                and(
                    eq(taskMentions.itemId, recordingId),
                    eq(taskMentions.userId, ownerUserId),
                    eq(taskMentions.view, view),
                    eq(taskMentions.matchDecision, "suggested"),
                    sql`${taskMentions.updatedAt} = ${taskMentions.createdAt}`,
                ),
            );
    }
    await tx
        .delete(recordingTasks)
        .where(
            and(
                eq(recordingTasks.itemId, recordingId),
                eq(recordingTasks.userId, ownerUserId),
                eq(recordingTasks.status, "proposed"),
                proposals.source === "riffado"
                    ? inArray(recordingTasks.source, ["riffado", "plaud"])
                    : eq(recordingTasks.source, "plaud"),
                eq(recordingTasks.version, 0),
            ),
        );
    if (proposals.source === "riffado") {
        await tx
            .delete(taskUpdateProposals)
            .where(
                and(
                    eq(taskUpdateProposals.itemId, recordingId),
                    eq(taskUpdateProposals.userId, ownerUserId),
                    eq(taskUpdateProposals.state, "awaiting_source_review"),
                    sql`${taskUpdateProposals.updatedAt} = ${taskUpdateProposals.createdAt}`,
                ),
            );
        await tx
            .delete(taskUpdateProposals)
            .where(
                and(
                    eq(taskUpdateProposals.itemId, recordingId),
                    eq(taskUpdateProposals.userId, ownerUserId),
                    eq(taskUpdateProposals.state, "obsolete"),
                    eq(taskUpdateProposals.obsoleteReason, "earlier_statement"),
                    isNull(taskUpdateProposals.decidedByUserId),
                ),
            );
    }

    const rejected = new Set(
        (
            await tx
                .select({
                    fingerprint: recordingTaskRejections.fingerprintHmac,
                })
                .from(recordingTaskRejections)
                .where(
                    and(
                        eq(recordingTaskRejections.itemId, recordingId),
                        eq(recordingTaskRejections.userId, ownerUserId),
                    ),
                )
        ).map((row) => row.fingerprint),
    );
    const kept = await tx
        .select({
            text: recordingTasks.text,
            position: recordingTasks.position,
        })
        .from(recordingTasks)
        .where(
            and(
                eq(recordingTasks.itemId, recordingId),
                eq(recordingTasks.userId, ownerUserId),
            ),
        );
    let position = kept.reduce((max, row) => Math.max(max, row.position), -1);
    const known = new Set(
        kept.map((row) => proposals.fingerprintOf(decryptText(row.text))),
    );

    const assignees = [
        ...new Set([
            ...proposals.tasks.flatMap((task) =>
                task.assigneePersonId ? [task.assigneePersonId] : [],
            ),
            ...proposals.updates.flatMap((update) =>
                update.assigneePersonId ? [update.assigneePersonId] : [],
            ),
        ]),
    ];
    const livePeople = new Map(
        assignees.length > 0
            ? (
                  await tx
                      .select({ id: people.id, userId: people.userId })
                      .from(people)
                      .where(
                          and(
                              inArray(people.id, assignees),
                              view === "org"
                                  ? orgOwnedCondition(people.userId)
                                  : visibleOwnerCondition(
                                        people.userId,
                                        ownerUserId,
                                    ),
                              isNull(people.mergedIntoId),
                          ),
                      )
              ).map((row) => [row.id, row.userId] as const)
            : [],
    );
    const matchSharedTasksOnly = view === "org" || proposals.reviewer.isOrg;
    const candidateScopeViewer = {
        ...proposals.reviewer,
        isOrg: matchSharedTasksOnly,
        includeReceived:
            !matchSharedTasksOnly && proposals.reviewer.includeReceived,
    };
    const itemlessFolderIds =
        !matchSharedTasksOnly && targets.length
            ? await queryItemScopeFolderIds(
                  {
                      itemId: recordingId,
                      view:
                          candidateScopeViewer.orgUserId &&
                          (await isRecordingShared(
                              recordingId,
                              candidateScopeViewer.orgUserId,
                              tx,
                          ))
                              ? "org"
                              : "private",
                      ownerUserId,
                      orgUserId: candidateScopeViewer.orgUserId,
                  },
                  tx,
              )
            : [];
    const openTasks = new Map(
        targets.length > 0
            ? (
                  await tx
                      .select({
                          id: recordingTasks.id,
                          itemId: recordingTasks.itemId,
                          version: recordingTasks.version,
                          status: recordingTasks.status,
                          statusEffectiveAt: recordingTasks.statusEffectiveAt,
                          dueEffectiveAt: recordingTasks.dueEffectiveAt,
                          assigneeEffectiveAt:
                              recordingTasks.assigneeEffectiveAt,
                      })
                      .from(recordingTasks)
                      .leftJoin(
                          chatterItems,
                          eq(chatterItems.id, recordingTasks.itemId),
                      )
                      .where(
                          and(
                              inArray(recordingTasks.id, targets),
                              inArray(recordingTasks.status, [
                                  "open",
                                  "dropped",
                              ]),
                              isNull(chatterItems.deletedAt),
                              taskVisible(
                                  candidateScopeViewer,
                                  ANY_TASK_ITEM,
                                  !matchSharedTasksOnly,
                              ),
                              or(
                                  isNotNull(recordingTasks.itemId),
                                  inArray(
                                      recordingTasks.folderId,
                                      itemlessFolderIds,
                                  ),
                              ),
                          ),
                      )
              ).map((row) => [row.id, row] as const)
            : [],
    );
    for (const taskId of targets) {
        if (!openTasks.has(taskId)) {
            console.warn(
                `[tasks] ignored task candidate ${taskId}: it is no longer available`,
            );
        }
    }
    const existingMentions = new Set(
        targets.length > 0
            ? (
                  await tx
                      .select({ taskId: taskMentions.taskId })
                      .from(taskMentions)
                      .where(
                          and(
                              inArray(taskMentions.taskId, targets),
                              eq(taskMentions.itemId, recordingId),
                              eq(taskMentions.userId, ownerUserId),
                              eq(taskMentions.view, view),
                          ),
                      )
              ).map((row) => row.taskId)
            : [],
    );

    // Mentions a reviewer already answered stay beside what is stored now.
    const answeredKeys = (
        await tx
            .select({
                quote: taskMentions.quote,
                evidenceStartMs: taskMentions.evidenceStartMs,
                segmentIndex: taskMentions.evidenceSegmentIndex,
                charStart: taskMentions.evidenceCharStart,
                charEnd: taskMentions.evidenceCharEnd,
            })
            .from(taskMentions)
            .where(
                and(
                    eq(taskMentions.itemId, recordingId),
                    eq(taskMentions.userId, ownerUserId),
                    eq(taskMentions.matchDecision, "suggested"),
                ),
            )
    ).map((row) =>
        storedEvidenceKey({
            quote: row.quote ? decryptText(row.quote) : null,
            evidenceStartMs: row.evidenceStartMs,
            evidenceSegmentIndex: row.segmentIndex,
            evidenceCharStart: row.charStart,
            evidenceCharEnd: row.charEnd,
        }),
    );

    const rows: (typeof recordingTasks.$inferInsert)[] = [];
    const rowStatements: Date[] = [];
    const alternatives = new Set<number>();
    for (const task of newTaskProposals(proposals.tasks, known, rejected)) {
        position += 1;
        rowStatements.push(statementAt(item.occurredAt, task));
        if (task.candidateTaskIds?.length) alternatives.add(rows.length);
        rows.push({
            itemId: recordingId,
            userId: ownerUserId,
            status: "proposed" as const,
            text: encryptText(task.text),
            assigneePersonId:
                task.assigneePersonId && livePeople.has(task.assigneePersonId)
                    ? task.assigneePersonId
                    : null,
            assigneeHint: encryptText(task.assigneeHint),
            assigneeCheck: task.assigneeCheck,
            dueDate: task.dueDate,
            duePhrase: encryptText(task.duePhrase),
            quote: encryptText(task.quote),
            evidenceStartMs: task.evidenceStartMs,
            evidenceSegmentIndex: task.evidenceText?.segmentIndex ?? null,
            evidenceCharStart: task.evidenceText?.charStart ?? null,
            evidenceCharEnd: task.evidenceText?.charEnd ?? null,
            evidenceProvenance: task.evidenceProvenance ?? null,
            source: proposals.source,
            ticked:
                !task.assigneeCheck &&
                !task.evidenceProvenance &&
                (task.candidateTaskIds?.length ?? 0) === 0,
            position,
            createdByUserId: actorUserId,
            originItemId: recordingId,
        });
    }
    const insertedTasks =
        rows.length > 0
            ? await tx
                  .insert(recordingTasks)
                  .values(rows)
                  .returning({ id: recordingTasks.id })
            : [];
    if (insertedTasks.length > 0) {
        for (const row of insertedTasks)
            await logTaskStatusInTx(tx, row.id, actorUserId, null, "proposed");
        await tx.insert(taskMentions).values(
            insertedTasks.map((row, index) => {
                const stored = rows[index];
                return {
                    taskId: row.id,
                    itemId: recordingId,
                    userId: ownerUserId,
                    view,
                    evidenceStartMs: stored?.evidenceStartMs ?? null,
                    evidenceSegmentIndex: stored?.evidenceSegmentIndex ?? null,
                    evidenceCharStart: stored?.evidenceCharStart ?? null,
                    evidenceCharEnd: stored?.evidenceCharEnd ?? null,
                    quote: stored?.quote ?? null,
                    provenance: stored?.evidenceProvenance ?? null,
                    contentSourceId,
                    contentRevision,
                    statementAt: rowStatements[index] ?? item.occurredAt,
                    matchDecision: "home" as const,
                    // On a home mention: the alternative to suggested matches.
                    ticked: alternatives.has(index),
                };
            }),
        );
    }

    const mentionByTask = new Map<string, ProposedEvidence>();
    for (const match of proposedMatches) {
        if (
            openTasks.get(match.taskId)?.status !== "open" ||
            existingMentions.has(match.taskId) ||
            mentionByTask.has(match.taskId)
        ) {
            continue;
        }
        mentionByTask.set(match.taskId, match);
    }
    for (const update of proposals.updates) {
        const target = openTasks.get(update.taskId);
        const statement = statementAt(item.occurredAt, update);
        const available =
            target?.status === "open" ||
            (update.kind === "drop" &&
                target?.status === "dropped" &&
                !fieldProposalIsLater(statement, target.statusEffectiveAt));
        if (
            !available ||
            existingMentions.has(update.taskId) ||
            mentionByTask.has(update.taskId)
        ) {
            continue;
        }
        mentionByTask.set(update.taskId, update);
    }
    const keyOf = (evidence: ProposedEvidence) =>
        evidenceKey({
            quote: evidence.quote,
            evidenceStartMs: evidence.evidenceStartMs,
            evidenceText: evidence.evidenceText ?? null,
        });
    const updatedTasks = new Set(
        proposals.updates.map((update) => update.taskId),
    );
    const heardFor = new Map<string, number>();
    for (const key of [
        ...[...mentionByTask.values(), ...proposals.tasks].map(keyOf),
        ...answeredKeys,
    ]) {
        heardFor.set(key, (heardFor.get(key) ?? 0) + 1);
    }
    /** Only mentioned, clearly this task, in words nothing casts doubt on. */
    const merelyMentioned = (taskId: string, evidence: ProposedEvidence) => {
        const key = keyOf(evidence);
        return (
            !updatedTasks.has(taskId) &&
            !evidence.evidenceProvenance &&
            hasEvidence(key) &&
            heardFor.get(key) === 1
        );
    };
    if (mentionByTask.size > 0) {
        await tx.insert(taskMentions).values(
            [...mentionByTask].map(([taskId, evidence]) => ({
                taskId,
                itemId: recordingId,
                userId: ownerUserId,
                view,
                evidenceStartMs: evidence.evidenceStartMs,
                evidenceSegmentIndex:
                    evidence.evidenceText?.segmentIndex ?? null,
                evidenceCharStart: evidence.evidenceText?.charStart ?? null,
                evidenceCharEnd: evidence.evidenceText?.charEnd ?? null,
                quote: encryptText(evidence.quote),
                provenance: evidence.evidenceProvenance ?? null,
                contentSourceId,
                contentRevision,
                statementAt: statementAt(item.occurredAt, evidence),
                matchDecision: "suggested" as const,
                ticked: merelyMentioned(taskId, evidence),
            })),
        );
    }

    const updates = proposals.updates.filter((update) => {
        const target = openTasks.get(update.taskId);
        if (
            target?.itemId === null &&
            update.kind === "assignee" &&
            update.assigneePersonId &&
            livePeople.get(update.assigneePersonId) !==
                candidateScopeViewer.orgUserId
        )
            return false;
        const statement = statementAt(item.occurredAt, update);
        return (
            (target?.status === "open" ||
                (update.kind === "drop" &&
                    target?.status === "dropped" &&
                    !fieldProposalIsLater(
                        statement,
                        target.statusEffectiveAt,
                    ))) &&
            !existingMentions.has(update.taskId)
        );
    });
    if (updates.length > 0) {
        const now = new Date();
        await tx
            .insert(taskUpdateProposals)
            .values(
                updates.map((update) => {
                    const statement = statementAt(item.occurredAt, update);
                    const target = openTasks.get(update.taskId);
                    const effectiveAt =
                        update.kind === "done" || update.kind === "drop"
                            ? target?.statusEffectiveAt
                            : update.kind === "assignee"
                              ? target?.assigneeEffectiveAt
                              : target?.dueEffectiveAt;
                    const earlier = !fieldProposalIsLater(
                        statement,
                        effectiveAt,
                    );
                    const assigneeOwner = update.assigneePersonId
                        ? livePeople.get(update.assigneePersonId)
                        : undefined;
                    return {
                        taskId: update.taskId,
                        itemId: recordingId,
                        userId: ownerUserId,
                        kind: update.kind,
                        dueDate: update.dueDate,
                        duePhrase: encryptText(update.duePhrase),
                        proposedAssigneePersonId:
                            update.assigneePersonId &&
                            assigneeOwner &&
                            (target?.itemId ||
                                assigneeOwner ===
                                    candidateScopeViewer.orgUserId)
                                ? update.assigneePersonId
                                : null,
                        proposedAssigneeHint: encryptText(update.assigneeHint),
                        proposedAssigneeCheck: update.assigneeCheck ?? false,
                        quote: encryptText(update.quote),
                        evidenceStartMs: update.evidenceStartMs,
                        evidenceSegmentIndex:
                            update.evidenceText?.segmentIndex ?? null,
                        evidenceCharStart:
                            update.evidenceText?.charStart ?? null,
                        evidenceCharEnd: update.evidenceText?.charEnd ?? null,
                        evidenceProvenance: update.evidenceProvenance ?? null,
                        statementAt: statement,
                        state: earlier
                            ? ("obsolete" as const)
                            : ("awaiting_source_review" as const),
                        decidedAt: earlier ? now : null,
                        decidedByUserId: null,
                        obsoleteReason: earlier ? "earlier_statement" : null,
                        ticked: false,
                        version: target?.version ?? 0,
                    };
                }),
            )
            .onConflictDoNothing();
    }
}

/** Removes only untouched AI review rows before replacing a transcript summary. */
export async function dropReplaceableTaskReviewInTx(
    tx: Tx,
    { recordingId, ownerUserId }: { recordingId: string; ownerUserId: string },
): Promise<void> {
    await tx
        .delete(recordingTasks)
        .where(
            and(
                eq(recordingTasks.itemId, recordingId),
                eq(recordingTasks.userId, ownerUserId),
                eq(recordingTasks.status, "proposed"),
                eq(recordingTasks.version, 0),
                ne(recordingTasks.source, "manual"),
            ),
        );
    await tx
        .delete(taskUpdateProposals)
        .where(
            and(
                eq(taskUpdateProposals.itemId, recordingId),
                eq(taskUpdateProposals.userId, ownerUserId),
                eq(taskUpdateProposals.state, "awaiting_source_review"),
                sql`${taskUpdateProposals.updatedAt} = ${taskUpdateProposals.createdAt}`,
            ),
        );
    await tx
        .delete(taskMentions)
        .where(
            and(
                eq(taskMentions.itemId, recordingId),
                eq(taskMentions.userId, ownerUserId),
                eq(taskMentions.matchDecision, "suggested"),
                sql`${taskMentions.updatedAt} = ${taskMentions.createdAt}`,
            ),
        );
}

/**
 * Removes one item's task artifacts after its last summary is intentionally
 * removed. A task survives while another accepted or home mention survives.
 */
export async function dropTasksWithoutSummaryInTx(
    tx: Tx,
    { recordingId, ownerUserId }: { recordingId: string; ownerUserId: string },
): Promise<void> {
    const [left] = await tx
        .select({ id: aiEnhancements.id })
        .from(aiEnhancements)
        .where(
            and(
                eq(aiEnhancements.itemId, recordingId),
                eq(aiEnhancements.userId, ownerUserId),
            ),
        )
        .limit(1);
    if (!left) {
        const affected = new Set(
            (
                await tx
                    .select({ id: taskMentions.taskId })
                    .from(taskMentions)
                    .where(
                        and(
                            eq(taskMentions.itemId, recordingId),
                            eq(taskMentions.userId, ownerUserId),
                        ),
                    )
            ).map((row) => row.id),
        );
        const homeTasks = await tx
            .select({ id: recordingTasks.id, userId: recordingTasks.userId })
            .from(recordingTasks)
            .where(
                and(
                    eq(recordingTasks.itemId, recordingId),
                    eq(recordingTasks.userId, ownerUserId),
                ),
            );
        for (const row of homeTasks) affected.add(row.id);
        const affectedIds = [...affected];
        await lockTasksForDeletionInTx(tx, affectedIds);
        await tx
            .delete(taskUpdateProposals)
            .where(
                and(
                    eq(taskUpdateProposals.itemId, recordingId),
                    eq(taskUpdateProposals.userId, ownerUserId),
                ),
            );
        await tx
            .delete(taskMentions)
            .where(
                and(
                    eq(taskMentions.itemId, recordingId),
                    eq(taskMentions.userId, ownerUserId),
                ),
            );
        const deleted = await tx
            .delete(recordingTasks)
            .where(
                and(
                    inArray(recordingTasks.id, affectedIds),
                    isNotNull(recordingTasks.itemId),
                    notExists(
                        tx
                            .select({ id: taskMentions.id })
                            .from(taskMentions)
                            .where(
                                and(
                                    eq(taskMentions.taskId, recordingTasks.id),
                                    inArray(taskMentions.matchDecision, [
                                        "home",
                                        "accepted",
                                    ]),
                                ),
                            ),
                    ),
                ),
            )
            .returning({
                id: recordingTasks.id,
                userId: recordingTasks.userId,
                itemId: recordingTasks.itemId,
            });
        if (deleted.length)
            await withholdDeletedTaskPointsInTx(
                tx,
                await learnSeenOrganizationScopeInTx(tx),
                deleted,
            );
        await tx
            .delete(recordingTaskRejections)
            .where(
                and(
                    eq(recordingTaskRejections.itemId, recordingId),
                    eq(recordingTaskRejections.userId, ownerUserId),
                ),
            );
    }
}
