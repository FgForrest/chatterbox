import type { TreePoint } from "./model";
import { pointSiblings } from "./point-order";

type ArrangePoint = TreePoint & { groupKey?: string | null };

/**
 * Whether a point may go under a block with everything below it: a top-level
 * point that is not a block itself and has at most one level of children.
 */
export function canJoinBlock(
    points: readonly ArrangePoint[],
    point: ArrangePoint,
    blockPointIds: ReadonlySet<string>,
): boolean {
    if (point.parentId !== null || blockPointIds.has(point.id)) return false;
    const children = points.filter((entry) => entry.parentId === point.id);
    return (
        !children.some((child) => child.groupKey) &&
        !points.some((entry) =>
            children.some((child) => child.id === entry.parentId),
        )
    );
}

/** The point and everything below it. */
export function subtreeIds(
    points: readonly TreePoint[],
    id: string,
): Set<string> {
    const ids = new Set([id]);
    for (let depth = 0; depth < 2; depth++)
        for (const point of points)
            if (point.parentId && ids.has(point.parentId)) ids.add(point.id);
    return ids;
}

/**
 * Whether a viewer sees the point at the top level because the block it was
 * moved under is hidden from them. Drafted lines go away with their block.
 */
export function isLifted(
    shownIds: ReadonlySet<string>,
    point: ArrangePoint,
): boolean {
    return (
        point.parentId !== null &&
        !shownIds.has(point.parentId) &&
        !point.groupKey
    );
}

/**
 * Translate a sibling index counted among the points a viewer sees into one
 * among all siblings. Returns -1 when the viewer has no such position.
 */
export function storedSiblingIndex(
    points: readonly (ArrangePoint & { visible: boolean })[],
    id: string | null,
    parentId: string | null,
    index: number,
): number {
    const others = points.filter((point) => point.id !== id);
    const shownIds = new Set(
        points.filter((point) => point.visible).map((point) => point.id),
    );
    const shown = pointSiblings(
        others
            .filter((point) => point.visible)
            .map((point) =>
                isLifted(shownIds, point)
                    ? { ...point, parentId: null }
                    : point,
            ),
        parentId,
    );
    if (index > shown.length) return -1;
    const stored = pointSiblings(others, parentId).map((point) => point.id);
    const next = shown.slice(index).find((point) => stored.includes(point.id));
    if (next) return stored.indexOf(next.id);
    const previous = shown
        .slice(0, index)
        .findLast((point) => stored.includes(point.id));
    return previous ? stored.indexOf(previous.id) + 1 : stored.length;
}

/** One accepted block: the root its lines belong to, and the existing points that join it. */
export type BlockArrangement = {
    rootId: string;
    /** False keeps the root where it is. */
    placeRoot: boolean;
    pointIds: readonly string[];
};

/**
 * Put existing points under their blocks and the placed roots after the other
 * roots, in the given order. Roots not mentioned keep their position. Returns
 * the changed points only.
 */
export function arrangeAgendaPoints<T extends ArrangePoint>(
    points: readonly T[],
    blocks: readonly BlockArrangement[],
): T[] {
    const next = new Map(points.map((point) => [point.id, point]));
    const placed = new Set(
        blocks.flatMap((block) => (block.placeRoot ? [block.rootId] : [])),
    );
    for (const { rootId, pointIds } of blocks) {
        let position =
            (pointSiblings([...next.values()], rootId).at(-1)?.position ?? -1) +
            1;
        for (const id of pointIds) {
            const point = next.get(id);
            if (point)
                next.set(id, {
                    ...point,
                    parentId: rootId,
                    position: position++,
                    groupKey: null,
                });
        }
    }
    let position =
        pointSiblings([...next.values()], null)
            .filter((point) => !placed.has(point.id))
            .reduce((max, point) => Math.max(max, point.position), -1) + 1;
    for (const { rootId, placeRoot } of blocks) {
        const root = next.get(rootId);
        if (placeRoot && root)
            next.set(rootId, { ...root, position: position++ });
    }
    return points.flatMap((point) => {
        const changed = next.get(point.id);
        return changed &&
            (changed.parentId !== point.parentId ||
                changed.position !== point.position)
            ? [changed]
            : [];
    });
}
