import {
    type AnyColumn,
    and,
    asc,
    eq,
    inArray,
    isNull,
    or,
    sql,
} from "drizzle-orm";
import { db } from "@/db";
import { reviewableTaskTargetCondition } from "@/db/queries/tasks";
import {
    chatterItems,
    recordingTasks,
    taskMentions,
    taskUpdateProposals,
} from "@/db/schema";
import { retryOnDeadlock } from "@/lib/deadlock-retry";
import { decryptText, encryptText } from "@/lib/encryption/fields";
import { AppError, ErrorCode } from "@/lib/errors";
import {
    ANY_TASK_ITEM,
    type TaskViewer,
    taskRecordingShared,
} from "@/lib/tasks/access";
import { fieldProposalIsLater } from "@/lib/tasks/chronology";
import {
    isCardProposal,
    newTaskWords,
    storedEvidenceKey,
} from "@/lib/tasks/evidence-key";
import { markTaskReviewInTx } from "@/lib/tasks/review-state";
import { logTaskStatusInTx } from "@/lib/tasks/status-transitions";
import {
    assignablePerson,
    cleanDue,
    listRecordingTasks,
    lockRecordingForEdit,
    type RecordingTasks,
    versionConflict,
} from "@/lib/tasks/tasks";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type UpdateRow = typeof taskUpdateProposals.$inferSelect;
type MentionRow = typeof taskMentions.$inferSelect;

/** What a reviewer can answer about an earlier task heard on an item. */
export const EARLIER_TASK_ANSWERS = [
    "open",
    "done",
    "drop",
    "new",
    "none",
] as const;
export type EarlierTaskAnswerKind = (typeof EARLIER_TASK_ANSWERS)[number];

/** One card's answer; it replaces whatever the card held before. */
export interface EarlierTaskAnswerInput {
    /** Every earlier task the card offers. */
    taskIds: readonly string[];
    /** The one that was meant; required for `open`, `done` and `drop`. */
    taskId: string | null;
    answer: EarlierTaskAnswerKind;
    /**
     * With `open`: one field set by hand. Without either, the values the
     * summary suggested are selected.
     */
    dueDate?: string | null;
    assigneePersonId?: string | null;
}

interface Target {
    id: string;
    itemId: string | null;
    userId: string;
    version: number;
    dueDate: string | null;
    assigneePersonId: string | null;
    statusEffectiveAt: Date | null;
    dueEffectiveAt: Date | null;
    assigneeEffectiveAt: Date | null;
    shared: boolean;
}

interface Evidence {
    quote: string | null;
    evidenceStartMs: number | null;
    evidenceSegmentIndex: number | null;
    evidenceCharStart: number | null;
    evidenceCharEnd: number | null;
    evidenceProvenance: UpdateRow["evidenceProvenance"];
    statementAt: Date;
}

type ProposedValue = Partial<
    Pick<UpdateRow, "dueDate" | "proposedAssigneePersonId">
>;

interface AnswerContext {
    tx: Tx;
    viewer: TaskViewer;
    recordingId: string;
    ownerUserId: string;
    now: Date;
}

/** Whether a reviewer made this waiting row themselves, or changed its value. */
function madeByReviewer(row: UpdateRow): boolean {
    return row.decidedByUserId !== null;
}

function effectiveAt(kind: UpdateRow["kind"], target: Target): Date | null {
    switch (kind) {
        case "done":
        case "drop":
            return target.statusEffectiveAt;
        case "assignee":
            return target.assigneeEffectiveAt;
        default:
            return target.dueEffectiveAt;
    }
}

function rowEvidence(row: UpdateRow | MentionRow): Evidence {
    return {
        quote: row.quote,
        evidenceStartMs: row.evidenceStartMs,
        evidenceSegmentIndex: row.evidenceSegmentIndex,
        evidenceCharStart: row.evidenceCharStart,
        evidenceCharEnd: row.evidenceCharEnd,
        evidenceProvenance:
            "provenance" in row ? row.provenance : row.evidenceProvenance,
        statementAt: row.statementAt,
    };
}

function keyOf(evidence: Omit<Evidence, "statementAt" | "evidenceProvenance">) {
    return storedEvidenceKey({
        ...evidence,
        quote: evidence.quote ? decryptText(evidence.quote) : null,
    });
}

/** Take a field change back: a suggestion stays to be chosen again. */
async function clearUpdate(
    { tx, now }: AnswerContext,
    row: UpdateRow,
): Promise<void> {
    if (madeByReviewer(row)) {
        await tx
            .delete(taskUpdateProposals)
            .where(eq(taskUpdateProposals.id, row.id));
        return;
    }
    await tx
        .update(taskUpdateProposals)
        .set({ ticked: false, updatedAt: now })
        .where(eq(taskUpdateProposals.id, row.id));
}

function suggests(row: UpdateRow, value: ProposedValue): boolean {
    if (madeByReviewer(row)) return false;
    if (row.kind === "due") return row.dueDate === value.dueDate;
    if (row.kind === "due_phrase") return false;
    if (row.kind === "assignee")
        return (
            row.proposedAssigneePersonId ===
                (value.proposedAssigneePersonId ?? null) &&
            row.proposedAssigneeHint === null &&
            !row.proposedAssigneeCheck
        );
    return true;
}

/**
 * Select a change of one field. A suggestion with this value keeps its own
 * statement time; anything else is the reviewer's decision, made now, so a
 * later edit of the task than the recording does not make it stale.
 */
async function selectUpdate(
    context: AnswerContext,
    target: Target,
    rows: readonly UpdateRow[],
    evidence: Evidence,
    kind: UpdateRow["kind"],
    value: ProposedValue = {},
): Promise<void> {
    const { tx, viewer, recordingId, ownerUserId, now } = context;
    const row = rows.find((candidate) => candidate.kind === kind);
    if (
        row &&
        suggests(row, value) &&
        fieldProposalIsLater(row.statementAt, effectiveAt(kind, target))
    ) {
        await tx
            .update(taskUpdateProposals)
            .set({ ticked: true, version: target.version, updatedAt: now })
            .where(eq(taskUpdateProposals.id, row.id));
        return;
    }
    const decision = {
        dueDate: value.dueDate ?? null,
        duePhrase: null,
        proposedAssigneePersonId: value.proposedAssigneePersonId ?? null,
        proposedAssigneeHint: null,
        proposedAssigneeCheck: false,
        statementAt: now,
        decidedByUserId: viewer.userId,
        ticked: true,
        version: target.version,
    };
    if (row) {
        await tx
            .update(taskUpdateProposals)
            .set({ ...decision, updatedAt: now })
            .where(eq(taskUpdateProposals.id, row.id));
        return;
    }
    const inserted = await tx
        .insert(taskUpdateProposals)
        .values({
            ...evidence,
            ...decision,
            taskId: target.id,
            itemId: recordingId,
            userId: ownerUserId,
            kind,
            createdAt: now,
            // Equal times mark an untouched row, which the next summary replaces.
            updatedAt: new Date(now.getTime() + 1),
        })
        .onConflictDoNothing()
        .returning({ id: taskUpdateProposals.id });
    if (inserted.length === 0) throw versionConflict();
}

async function keepOpen(
    context: AnswerContext,
    target: Target,
    rows: readonly UpdateRow[],
    evidence: Evidence,
    input: EarlierTaskAnswerInput,
): Promise<void> {
    const { tx, viewer, ownerUserId } = context;
    const due = rows.filter(
        (row) => row.kind === "due" || row.kind === "due_phrase",
    );
    const assignee = rows.filter((row) => row.kind === "assignee");
    for (const row of rows)
        if (row.kind === "done" || row.kind === "drop")
            await clearUpdate(context, row);

    if (input.dueDate === undefined && input.assigneePersonId === undefined) {
        for (const row of [...due, ...assignee]) {
            const unresolved =
                row.proposedAssigneeCheck || row.proposedAssigneeHint !== null;
            if (
                unresolved ||
                !fieldProposalIsLater(
                    row.statementAt,
                    effectiveAt(row.kind, target),
                )
            )
                continue;
            await tx
                .update(taskUpdateProposals)
                .set({
                    ticked: true,
                    version: target.version,
                    updatedAt: context.now,
                })
                .where(eq(taskUpdateProposals.id, row.id));
        }
    }
    if (input.dueDate !== undefined) {
        const dueDate = cleanDue(input.dueDate);
        // A due change needs a date; a phrase without words clears it.
        const kind = dueDate === null ? "due_phrase" : "due";
        const unchanged = dueDate === target.dueDate;
        for (const row of due)
            if (unchanged || row.kind !== kind) await clearUpdate(context, row);
        if (!unchanged)
            await selectUpdate(context, target, rows, evidence, kind, {
                dueDate,
            });
    }
    if (input.assigneePersonId !== undefined) {
        const personId = input.assigneePersonId
            ? await assignablePerson(
                  tx,
                  input.assigneePersonId,
                  target.itemId
                      ? { ownerUserId: target.userId, shared: target.shared }
                      : { ownerUserId, shared: true },
                  viewer.orgUserId,
              )
            : null;
        if (personId === target.assigneePersonId)
            for (const row of assignee) await clearUpdate(context, row);
        else
            await selectUpdate(context, target, rows, evidence, "assignee", {
                proposedAssigneePersonId: personId,
            });
    }
}

/**
 * What a card's new task is made from. Null without a quote, and when another
 * card is about the same words, as nothing says whose the task would be.
 */
function cardWords(
    taskIds: readonly string[],
    mentions: readonly MentionRow[],
    updates: readonly UpdateRow[],
): Evidence | null {
    const wordsOf = (ids: readonly string[]) =>
        newTaskWords(
            mentions.filter((row) => ids.includes(row.taskId)).map(rowEvidence),
            updates.filter((row) => ids.includes(row.taskId)).map(rowEvidence),
        );
    const words = wordsOf(taskIds);
    if (!words) return null;
    const key = keyOf(words);
    const others = new Set(
        [...mentions, ...updates]
            .map((row) => row.taskId)
            .filter((taskId) => !taskIds.includes(taskId)),
    );
    for (const taskId of others) {
        const other = wordsOf([taskId]);
        if (other && keyOf(other) === key) return null;
    }
    return words;
}

/** The proposed task that is the card's "new task" answer, if there is one. */
async function pairedProposal(context: AnswerContext, words: Evidence | null) {
    if (!words) return null;
    const wordsKey = keyOf(words);
    const proposals = await context.tx
        .select({
            id: recordingTasks.id,
            source: recordingTasks.source,
            ticked: recordingTasks.ticked,
            text: recordingTasks.text,
            assigneePersonId: recordingTasks.assigneePersonId,
            dueDate: recordingTasks.dueDate,
            quote: recordingTasks.quote,
            evidenceStartMs: recordingTasks.evidenceStartMs,
            evidenceSegmentIndex: recordingTasks.evidenceSegmentIndex,
            evidenceCharStart: recordingTasks.evidenceCharStart,
            evidenceCharEnd: recordingTasks.evidenceCharEnd,
            alternative: taskMentions.ticked,
        })
        .from(recordingTasks)
        .leftJoin(
            taskMentions,
            and(
                eq(taskMentions.taskId, recordingTasks.id),
                eq(taskMentions.itemId, recordingTasks.itemId),
                eq(taskMentions.matchDecision, "home"),
            ),
        )
        .where(
            and(
                eq(recordingTasks.itemId, context.recordingId),
                eq(recordingTasks.userId, context.ownerUserId),
                eq(recordingTasks.status, "proposed"),
            ),
        )
        .orderBy(asc(recordingTasks.position), asc(recordingTasks.createdAt));
    return (
        proposals.find((proposal) =>
            isCardProposal(
                {
                    key: keyOf(proposal),
                    alternative: proposal.alternative === true,
                },
                wordsKey,
            ),
        ) ?? null
    );
}

/** The text a new task starts with. */
function textFromQuote(quote: string): string {
    return decryptText(quote).slice(0, 2000);
}

/** Made by a card and as it was made: nobody wrote or merged into it. */
function untouchedCardTask(
    proposal: NonNullable<Awaited<ReturnType<typeof pairedProposal>>>,
): boolean {
    return (
        proposal.source === "manual" &&
        proposal.quote !== null &&
        proposal.assigneePersonId === null &&
        proposal.dueDate === null &&
        decryptText(proposal.text) === textFromQuote(proposal.quote)
    );
}

async function tickProposal(
    { tx, viewer, now }: AnswerContext,
    id: string,
    ticked: boolean,
): Promise<void> {
    await tx
        .update(recordingTasks)
        .set({
            ticked,
            version: sql`${recordingTasks.version} + 1`,
            updatedAt: now,
            updatedByUserId: viewer.userId,
        })
        .where(eq(recordingTasks.id, id));
}

async function proposeFromQuote(
    { tx, viewer, recordingId, ownerUserId, now }: AnswerContext,
    evidence: Evidence | null,
    view: "private" | "org",
): Promise<void> {
    if (!evidence?.quote)
        throw new AppError(
            ErrorCode.INVALID_INPUT,
            "There are no words to make a task from",
            400,
            { field: "answer" },
        );
    const { statementAt, evidenceProvenance, ...place } = evidence;
    const [last] = await tx
        .select({
            position: sql<number | null>`max(${recordingTasks.position})`,
        })
        .from(recordingTasks)
        .where(eq(recordingTasks.itemId, recordingId));
    const [row] = await tx
        .insert(recordingTasks)
        .values({
            ...place,
            evidenceProvenance,
            itemId: recordingId,
            userId: ownerUserId,
            status: "proposed",
            text: encryptText(textFromQuote(evidence.quote)),
            source: "manual",
            ticked: true,
            position: (last?.position ?? -1) + 1,
            createdByUserId: viewer.userId,
            updatedByUserId: viewer.userId,
            originItemId: recordingId,
        })
        .returning({ id: recordingTasks.id });
    if (!row) throw versionConflict();
    await logTaskStatusInTx(tx, row.id, viewer.userId, null, "proposed", now);
    await tx.insert(taskMentions).values({
        ...place,
        provenance: evidenceProvenance,
        taskId: row.id,
        itemId: recordingId,
        userId: ownerUserId,
        view,
        statementAt,
        matchDecision: "home",
        ticked: true,
    });
}

/**
 * Store the reviewer's answer about an earlier task heard on their item, and
 * return the review as it now stands. Nothing reaches the task before the
 * review is finished; until then the next answer replaces this one.
 */
export async function answerEarlierTask(
    viewer: TaskViewer,
    recordingId: string,
    input: EarlierTaskAnswerInput,
): Promise<RecordingTasks> {
    const taskIds = [...new Set(input.taskIds)];
    const aboutEarlierTask = input.answer !== "new" && input.answer !== "none";
    if (
        taskIds.length === 0 ||
        (aboutEarlierTask &&
            (!input.taskId || !taskIds.includes(input.taskId))) ||
        (input.answer !== "open" &&
            (input.dueDate !== undefined ||
                input.assigneePersonId !== undefined))
    )
        throw new AppError(
            ErrorCode.INVALID_INPUT,
            "The answer does not name an offered task",
            400,
            { field: "taskId" },
        );
    await retryOnDeadlock(() =>
        db.transaction(async (tx) => {
            const recording = await lockRecordingForEdit(
                tx,
                viewer,
                recordingId,
                "review",
            );
            const view = recording.shared ? "org" : "private";
            const { ownerUserId } = recording;
            const context: AnswerContext = {
                tx,
                viewer,
                recordingId,
                ownerUserId,
                now: new Date(),
            };
            await markTaskReviewInTx(
                tx,
                { itemId: recordingId, userId: ownerUserId, view },
                "changed",
            );
            const targets: Target[] = await tx
                .select({
                    id: recordingTasks.id,
                    itemId: recordingTasks.itemId,
                    userId: recordingTasks.userId,
                    version: recordingTasks.version,
                    dueDate: recordingTasks.dueDate,
                    assigneePersonId: recordingTasks.assigneePersonId,
                    statusEffectiveAt: recordingTasks.statusEffectiveAt,
                    dueEffectiveAt: recordingTasks.dueEffectiveAt,
                    assigneeEffectiveAt: recordingTasks.assigneeEffectiveAt,
                    shared: sql<boolean>`coalesce(${taskRecordingShared(viewer, ANY_TASK_ITEM)}, false)`,
                })
                .from(recordingTasks)
                .leftJoin(
                    chatterItems,
                    eq(chatterItems.id, recordingTasks.itemId),
                )
                .where(
                    and(
                        inArray(recordingTasks.id, taskIds),
                        reviewableTaskTargetCondition(
                            recordingTasks.id,
                            viewer.userId,
                            viewer.isOrg,
                            viewer,
                        ),
                    ),
                );
            // The review shows no card for a task closed or withdrawn meanwhile.
            const onSomeCard = (taskId: AnyColumn) =>
                reviewableTaskTargetCondition(
                    taskId,
                    viewer.userId,
                    viewer.isOrg,
                    viewer,
                );
            const heardMentions = (
                await tx
                    .select({ mention: taskMentions })
                    .from(taskMentions)
                    .innerJoin(
                        recordingTasks,
                        eq(recordingTasks.id, taskMentions.taskId),
                    )
                    .where(
                        and(
                            eq(taskMentions.itemId, recordingId),
                            eq(taskMentions.userId, ownerUserId),
                            or(
                                eq(taskMentions.view, view),
                                isNull(recordingTasks.itemId),
                            ),
                            eq(taskMentions.matchDecision, "suggested"),
                            onSomeCard(taskMentions.taskId),
                        ),
                    )
            ).map((row) => row.mention);
            const heardUpdates = await tx
                .select()
                .from(taskUpdateProposals)
                .where(
                    and(
                        eq(taskUpdateProposals.itemId, recordingId),
                        eq(taskUpdateProposals.userId, ownerUserId),
                        eq(taskUpdateProposals.state, "awaiting_source_review"),
                        onSomeCard(taskUpdateProposals.taskId),
                    ),
                )
                .orderBy(taskUpdateProposals.createdAt);
            const onCard = (row: { taskId: string }) =>
                taskIds.includes(row.taskId);
            const mentions = heardMentions.filter(onCard);
            const updates = heardUpdates.filter(onCard);
            // A summary made meanwhile, or a closed task: the card is stale.
            if (
                targets.length !== taskIds.length ||
                taskIds.some(
                    (taskId) =>
                        !mentions.some((row) => row.taskId === taskId) &&
                        !updates.some((row) => row.taskId === taskId),
                )
            )
                throw versionConflict();

            const chosenId = aboutEarlierTask ? input.taskId : null;
            for (const mention of mentions)
                await tx
                    .update(taskMentions)
                    .set({
                        ticked: mention.taskId === chosenId,
                        updatedAt: context.now,
                    })
                    .where(eq(taskMentions.id, mention.id));
            for (const row of updates)
                if (row.taskId !== chosenId) await clearUpdate(context, row);

            const evidenceRow =
                mentions.find(
                    (row) => row.taskId === (chosenId ?? taskIds[0]),
                ) ?? updates[0];
            if (!evidenceRow) throw versionConflict();
            const evidence = rowEvidence(evidenceRow);
            const target = targets.find((row) => row.id === chosenId);
            if (target) {
                const rows = updates.filter((row) => row.taskId === target.id);
                if (input.answer === "done" || input.answer === "drop") {
                    for (const row of rows)
                        if (row.kind !== input.answer)
                            await clearUpdate(context, row);
                    await selectUpdate(
                        context,
                        target,
                        rows,
                        evidence,
                        input.answer,
                    );
                } else {
                    await keepOpen(context, target, rows, evidence, input);
                }
            }

            const words = cardWords(taskIds, heardMentions, heardUpdates);
            const proposal = await pairedProposal(context, words);
            if (input.answer === "new") {
                if (proposal) await tickProposal(context, proposal.id, true);
                else await proposeFromQuote(context, words, view);
            } else if (proposal && untouchedCardTask(proposal)) {
                // Unticked, it would be remembered as a "no".
                await tx
                    .delete(recordingTasks)
                    .where(eq(recordingTasks.id, proposal.id));
            } else if (proposal?.ticked) {
                await tickProposal(context, proposal.id, false);
            }
        }),
    );
    const review = await listRecordingTasks(viewer, recordingId);
    if (!review) throw versionConflict();
    return review;
}
