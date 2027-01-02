import { inArray, or, type SQL, sql } from "drizzle-orm";
import type { db } from "@/db";
import {
    agendaPoints,
    agendaSuggestions,
    agendaTasks,
    meetingAgendas,
    recordingTasks,
} from "@/db/schema";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export type AgendaRef = { id: string; userId: string };

export class AgendaTaskSourcesChanged extends Error {
    readonly code = "40001";

    constructor() {
        super("Agenda task sources changed while acquiring locks");
    }
}

/** Find agendas referencing these task IDs through provenance or task links. */
export function agendaTaskReferences(tx: Tx, taskIds: string[]) {
    const sources = sql`${sql.param(taskIds)}::text[]`;
    const points = tx
        .select({ id: agendaPoints.agendaId })
        .from(agendaPoints)
        .where(sql`${agendaPoints.sources}->'taskIds' ?| ${sources}`);
    const suggestions = tx
        .select({ id: agendaSuggestions.agendaId })
        .from(agendaSuggestions)
        .where(sql`${agendaSuggestions.sources}->'taskIds' ?| ${sources}`);
    return or(
        inArray(meetingAgendas.id, points),
        inArray(meetingAgendas.id, suggestions),
        agendaTaskLinkReferences(tx, taskIds),
    );
}

/** Find agendas with a snapshot or manual link to these task IDs. */
export function agendaTaskLinkReferences(tx: Tx, taskIds: string[]) {
    return inArray(
        meetingAgendas.id,
        tx
            .select({ id: agendaTasks.agendaId })
            .from(agendaTasks)
            .where(inArray(agendaTasks.taskId, taskIds)),
    );
}

/** Read the relevant agendas and optionally lock them in ID order. */
export function readTaskSourceAgendas(
    tx: Tx,
    where: SQL | undefined,
    lock: boolean,
) {
    const query = tx
        .select({ id: meetingAgendas.id, userId: meetingAgendas.userId })
        .from(meetingAgendas)
        .where(where)
        .orderBy(meetingAgendas.id);
    return lock ? query.for("update") : query;
}

/** Restart the transaction if a source writer committed to an unlocked agenda. */
export function assertTaskSourceAgendasLocked(
    current: readonly AgendaRef[],
    locked: readonly AgendaRef[],
) {
    const ids = new Set(locked.map(({ id }) => id));
    if (current.some(({ id }) => !ids.has(id)))
        throw new AgendaTaskSourcesChanged();
}

/** Protect provenance read from an authorized agenda or draft until commit. */
export async function lockAgendaSourceTasksInTx(tx: Tx, taskIds: string[]) {
    if (!taskIds.length) return [];
    return tx
        .select({ id: recordingTasks.id, itemId: recordingTasks.itemId })
        .from(recordingTasks)
        .where(inArray(recordingTasks.id, taskIds))
        .orderBy(recordingTasks.id)
        .for("key share");
}

/** Lock every agenda citing or linking these tasks, then the tasks, before deleting them. */
export async function lockTasksForDeletionInTx(tx: Tx, taskIds: string[]) {
    if (!taskIds.length) return;
    for (let attempt = 0; ; attempt++) {
        try {
            await tx.transaction(async (lockedTx) => {
                const citing = agendaTaskReferences(lockedTx, taskIds);
                const locked = await readTaskSourceAgendas(
                    lockedTx,
                    citing,
                    true,
                );
                await lockedTx
                    .select({ id: recordingTasks.id })
                    .from(recordingTasks)
                    .where(inArray(recordingTasks.id, taskIds))
                    .orderBy(recordingTasks.id)
                    .for("update");
                assertTaskSourceAgendasLocked(
                    await readTaskSourceAgendas(lockedTx, citing, false),
                    locked,
                );
            });
            return;
        } catch (error) {
            if (!(error instanceof AgendaTaskSourcesChanged) || attempt >= 7)
                throw error;
        }
    }
}
