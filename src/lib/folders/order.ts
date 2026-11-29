type FolderPosition = { sortOrder: number; name: string };
type OrderedFolder = FolderPosition & { id: string };

/** Compare stored sibling positions, using the viewer's locale for tied names. */
export function compareFolderPositions(
    left: FolderPosition,
    right: FolderPosition,
    collator: Intl.Collator,
): number {
    return (
        left.sortOrder - right.sortOrder ||
        collator.compare(left.name, right.name)
    );
}

/** Compare sibling positions with a deterministic tie-breaker for equal names. */
export function compareFolders(
    left: OrderedFolder,
    right: OrderedFolder,
    collator: Intl.Collator,
): number {
    const position = compareFolderPositions(left, right, collator);
    if (position) return position;
    if (left.id < right.id) return -1;
    if (left.id > right.id) return 1;
    return 0;
}
