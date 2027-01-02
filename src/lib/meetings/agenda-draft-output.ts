import { nanoid } from "nanoid";
import { z } from "zod";
import { canJoinBlock, subtreeIds } from "@/lib/meetings/agenda-arrange";
import type { AgendaDraftInput } from "@/lib/meetings/agenda-draft-input";
import {
    type BlockDraftLine,
    type BlockDraftPayload,
    type BlockDraftSuggestion,
    blockDraftTextSchema,
    MAX_BLOCK_POINTS,
} from "@/lib/meetings/block-draft";
import type { TreePoint } from "@/lib/meetings/model";

const outputLine = z.strictObject({
    text: blockDraftTextSchema,
    itemIds: z.array(z.string()),
    taskIds: z.array(z.string()),
});

export const agendaDraftOutput = z.strictObject({
    blocks: z.array(
        z.strictObject({
            title: blockDraftTextSchema,
            pointId: z.string().nullish(),
            pointIds: z.array(z.string()).nullish(),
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
    current: {
        points: readonly (TreePoint & {
            text: string;
            groupKey?: string | null;
            /** Set for the points the model could read. */
            sources?: { itemIds: string[]; taskIds: string[] } | null;
        })[];
        /** Points that hold tasks of the review. */
        blockPointIds: ReadonlySet<string>;
        dismissed: readonly string[];
    },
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
    const titles = new Set(
        [
            ...current.points.map((point) => point.text),
            ...current.dismissed,
        ].map(suggestionKey),
    );
    // The model saw only these, and a point may have moved since.
    const suppliedRoots = new Set(input.currentPoints.map((point) => point.id));
    const roots = new Map(
        current.points
            .filter(
                (point) =>
                    point.parentId === null && suppliedRoots.has(point.id),
            )
            .map((point) => [point.id, point]),
    );
    const rootByTitle = new Map(
        [...roots.values()].map((point) => [
            suggestionKey(point.text),
            point.id,
        ]),
    );
    const usedPoints = new Set<string>();
    const anchors = output.blocks.map((block) => {
        const id =
            block.pointId && roots.has(block.pointId)
                ? block.pointId
                : rootByTitle.get(suggestionKey(block.title));
        if (!id || usedPoints.has(id)) return null;
        usedPoints.add(id);
        return id;
    });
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

    function sourcesBelow(pointIds: readonly string[]) {
        const ids = new Set(
            pointIds.flatMap((id) => [...subtreeIds(current.points, id)]),
        );
        const sources = current.points.flatMap((point) =>
            ids.has(point.id) && point.sources ? [point.sources] : [],
        );
        return {
            itemIds: sources.flatMap((source) => source.itemIds),
            taskIds: sources.flatMap((source) => source.taskIds),
        };
    }

    for (const [index, block] of output.blocks.entries()) {
        const rootPointId = anchors[index];
        const title = suggestionKey(block.title);
        if (!rootPointId && titles.has(title)) continue;
        const pointIds: string[] = [];
        for (const id of block.pointIds ?? []) {
            const point = roots.get(id);
            if (
                !point ||
                usedPoints.has(id) ||
                pointIds.length === MAX_BLOCK_POINTS ||
                !canJoinBlock(current.points, point, current.blockPointIds)
            )
                continue;
            usedPoints.add(id);
            pointIds.push(id);
        }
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
        // An existing point that gains nothing keeps its place.
        if (!lines.length && !pointIds.length) continue;
        for (const line of lines) {
            if (line.kind === "task") usedTasks.add(line.taskId);
            else for (const id of line.sources.taskIds) usedTasks.add(id);
        }
        titles.add(title);
        blocks.push({
            title: rootPointId ? null : block.title,
            ...(rootPointId || !pointIds.length
                ? {}
                : { titleSources: sourcesBelow(pointIds) }),
            payload: {
                v: 1,
                order: blocks.length,
                ...(rootPointId ? { rootPointId } : {}),
                ...(pointIds.length ? { pointIds } : {}),
                lines,
                window,
            },
        });
        if (blocks.length === 6) break;
    }
    return blocks;
}
