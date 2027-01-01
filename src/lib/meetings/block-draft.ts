import { z } from "zod";

const id = z.string().min(1).max(255);
const instant = z.iso.datetime({ offset: true });

export const agendaPointGroupSchema = z.enum(["delivered", "discuss"]);
export const blockDraftTextSchema = z
    .string()
    .trim()
    .min(1)
    .max(2000)
    .refine((value) => !/[\r\n\u2028\u2029]/u.test(value));

/** Most existing points one block may take in. */
export const MAX_BLOCK_POINTS = 50;

const blockDraftLineSchema = z.discriminatedUnion("kind", [
    z.object({
        key: id,
        kind: z.literal("point"),
        group: agendaPointGroupSchema,
        text: blockDraftTextSchema,
        sources: z.object({ itemIds: z.array(id), taskIds: z.array(id) }),
    }),
    z.object({ key: id, kind: z.literal("task"), taskId: id }),
]);

export const blockDraftPayloadSchema = z.object({
    v: z.literal(1),
    order: z.number().int().nonnegative(),
    /** The existing top-level point this block adds to, instead of a new one. */
    rootPointId: id.optional(),
    /** Existing top-level points that belong under this block. */
    pointIds: z.array(id).max(MAX_BLOCK_POINTS).optional(),
    lines: z.array(blockDraftLineSchema).superRefine((lines, ctx) => {
        const keys = new Set<string>();
        const tasks = new Set<string>();
        for (const [index, line] of lines.entries()) {
            if (keys.has(line.key))
                ctx.addIssue({
                    code: "custom",
                    path: [index, "key"],
                    message: "Duplicate draft line key",
                });
            keys.add(line.key);
            if (line.kind === "task") {
                if (tasks.has(line.taskId))
                    ctx.addIssue({
                        code: "custom",
                        path: [index, "taskId"],
                        message: "Duplicate draft task",
                    });
                tasks.add(line.taskId);
            }
        }
    }),
    window: z
        .object({
            since: instant,
            until: instant,
            predecessorItemId: id.nullable(),
            sinceItemId: id.optional(),
            omitted: z
                .object({
                    folderItems: z.number().int().nonnegative(),
                    tasks: z.number().int().nonnegative(),
                })
                .optional(),
        })
        .optional(),
});

export type BlockDraftLine = z.infer<typeof blockDraftLineSchema>;
export type BlockDraftPayload = z.infer<typeof blockDraftPayloadSchema>;
export type BlockDraftSuggestion = {
    /** Null when the block adds to an existing point, whose text is its title. */
    title: string | null;
    /** Sources of the existing points the title may have been written from. */
    titleSources?: { itemIds: string[]; taskIds: string[] };
    payload: BlockDraftPayload;
};

/** Collect the provenance required to show or accept the selected lines. */
export function blockDraftSources(lines: readonly BlockDraftLine[]) {
    const itemIds = new Set<string>();
    const taskIds = new Set<string>();
    for (const line of lines) {
        if (line.kind === "task") taskIds.add(line.taskId);
        else {
            for (const id of line.sources.itemIds) itemIds.add(id);
            for (const id of line.sources.taskIds) taskIds.add(id);
        }
    }
    return { itemIds: [...itemIds], taskIds: [...taskIds] };
}
