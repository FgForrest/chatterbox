import { nanoid } from "nanoid";
import { z } from "zod";
import type { AgendaDraftInput } from "@/lib/meetings/agenda-draft-input";
import {
    type BlockDraftLine,
    type BlockDraftPayload,
    type BlockDraftSuggestion,
    blockDraftTextSchema,
} from "@/lib/meetings/block-draft";

const outputLine = z.strictObject({
    text: blockDraftTextSchema,
    itemIds: z.array(z.string()),
    taskIds: z.array(z.string()),
});

export const agendaDraftOutput = z.strictObject({
    blocks: z.array(
        z.strictObject({
            title: blockDraftTextSchema,
            delivered: z.array(outputLine),
            taskIds: z.array(z.string()),
            discuss: z.array(outputLine),
        }),
    ),
});

function suggestionKey(text: string) {
    return text
        .normalize("NFKC")
        .replace(/\s+/gu, " ")
        .trim()
        .toLocaleLowerCase();
}

/** Keep grounded, non-duplicate blocks and assign keys for the acceptance API. */
export function normalizeAgendaDraft(
    output: z.infer<typeof agendaDraftOutput>,
    input: AgendaDraftInput,
    currentTitles: string[],
    window: NonNullable<BlockDraftPayload["window"]>,
    previousAgendaItemId: string | null,
    predecessorLineage: { itemIds: string[]; taskIds: string[] },
) {
    const predecessorIds = new Set(input.previousMeeting?.itemIds ?? []);
    const suppliedItems = new Set([
        ...predecessorIds,
        ...input.folderItems.map((row) => row.itemId),
        ...input.tasks.map((task) => task.sourceItemId),
    ]);
    const suppliedTasks = new Set(input.tasks.map((task) => task.id));
    const usedTasks = new Set<string>();
    const titles = new Set(currentTitles.map(suggestionKey));
    const blocks: BlockDraftSuggestion[] = [];

    function pointLines(
        rows: z.infer<typeof outputLine>[],
        group: "delivered" | "discuss",
        blockTaskIds: readonly string[],
    ): BlockDraftLine[] {
        return rows
            .filter(
                (line) =>
                    line.itemIds.every((id) => suppliedItems.has(id)) &&
                    line.taskIds.every((id) => suppliedTasks.has(id)),
            )
            .map(({ text, itemIds, taskIds }) => {
                const citesPredecessor = itemIds.some((id) =>
                    predecessorIds.has(id),
                );
                return {
                    key: nanoid(),
                    kind: "point" as const,
                    group,
                    text,
                    sources: {
                        itemIds: [
                            ...new Set([
                                ...itemIds.map((id) =>
                                    id === previousAgendaItemId
                                        ? (window.predecessorItemId ?? id)
                                        : id,
                                ),
                                ...(citesPredecessor
                                    ? predecessorLineage.itemIds
                                    : []),
                            ]),
                        ],
                        taskIds: [
                            ...new Set([
                                ...taskIds.filter((id) => !usedTasks.has(id)),
                                ...(citesPredecessor
                                    ? predecessorLineage.taskIds
                                    : []),
                            ]),
                        ],
                    },
                };
            })
            .filter(({ sources }) => {
                if (sources.itemIds.length) return true;
                return sources.taskIds.some(
                    (id) => group === "discuss" || !blockTaskIds.includes(id),
                );
            })
            .slice(0, 6);
    }

    for (const block of output.blocks) {
        const title = suggestionKey(block.title);
        if (titles.has(title)) continue;
        const taskIds = [...new Set(block.taskIds)]
            .filter((id) => suppliedTasks.has(id) && !usedTasks.has(id))
            .slice(0, 8);
        const lines: BlockDraftLine[] = [
            ...pointLines(block.delivered, "delivered", taskIds),
            ...taskIds.map((taskId) => ({
                kind: "task" as const,
                key: nanoid(),
                taskId,
            })),
            ...pointLines(block.discuss, "discuss", taskIds),
        ];
        if (!lines.length) continue;
        for (const line of lines) {
            if (line.kind === "task") usedTasks.add(line.taskId);
            else for (const id of line.sources.taskIds) usedTasks.add(id);
        }
        titles.add(title);
        blocks.push({
            title: block.title,
            payload: { v: 1, order: blocks.length, lines, window },
        });
        if (blocks.length === 6) break;
    }
    return blocks;
}
