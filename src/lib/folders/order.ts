type OrderedFolder = { id: string; sortOrder: number; name: string };

/** Compare stored sibling positions, using the viewer's locale for tied names. */
export function compareFolders(
    left: OrderedFolder,
    right: OrderedFolder,
    collator: Intl.Collator,
): number {
    return (
        left.sortOrder - right.sortOrder ||
        collator.compare(left.name, right.name) ||
        (left.id < right.id ? -1 : Number(left.id > right.id))
    );
}
