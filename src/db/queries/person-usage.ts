import { sql } from "drizzle-orm";
import { db } from "@/db";
import {
    knowledgeFacts,
    people,
    recordingTasks,
    taskUpdateProposals,
    transcriptions,
    transcriptSpeakers,
} from "@/db/schema";

export type PersonUsage = {
    openTasks: number;
    otherTasks: number;
    pendingTaskUpdates: number;
    recordings: number;
    currentFacts: number;
};

/** Count erasure dependencies of a person whose owner has already been authorized. */
export async function countPersonUsage(
    personId: string,
    authorizedOwnerId: string,
): Promise<PersonUsage | null> {
    const [usage] = await db.execute<PersonUsage>(sql`
        select
            tasks."openTasks",
            tasks."otherTasks",
            (
                select count(*)::int
                from ${taskUpdateProposals}
                where ${taskUpdateProposals.proposedAssigneePersonId} = ${people.id}
                    and ${taskUpdateProposals.state} in (
                        'awaiting_source_review', 'awaiting_share', 'awaiting_target_review'
                    )
            ) as "pendingTaskUpdates",
            (
                select count(distinct ${transcriptions.recordingId})::int
                from ${transcriptSpeakers}
                inner join ${transcriptions}
                    on ${transcriptions.id} = ${transcriptSpeakers.transcriptionId}
                where ${transcriptSpeakers.personId} = ${people.id}
                    and ${transcriptSpeakers.status} = 'confirmed'
            ) as recordings,
            (
                select count(*)::int
                from ${knowledgeFacts}
                where (
                    ${knowledgeFacts.subjectPersonId} = ${people.id}
                    or ${knowledgeFacts.objectPersonId} = ${people.id}
                ) and ${knowledgeFacts.replacedByFactId} is null
            ) as "currentFacts"
        from ${people}
        cross join lateral (
            select
                count(*) filter (where ${recordingTasks.status} in ('proposed', 'open'))::int as "openTasks",
                count(*) filter (where ${recordingTasks.status} in ('done', 'dropped'))::int as "otherTasks"
            from ${recordingTasks}
            where ${recordingTasks.assigneePersonId} = ${people.id}
        ) tasks
        where ${people.id} = ${personId}
            and ${people.userId} = ${authorizedOwnerId}
            and ${people.mergedIntoId} is null
    `);
    return usage ?? null;
}
