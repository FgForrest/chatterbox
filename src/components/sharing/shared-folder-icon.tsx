import { Folder, FolderInput, FolderLock, FolderOutput } from "lucide-react";
import type { LabelledFolder } from "@/lib/folders/labels";
import { cn } from "@/lib/utils";

/** Who sees a folder's items, as its marks show it everywhere. */
export type FolderMarkKind =
    | "private"
    | "shared"
    | "received"
    | "organization"
    | "restricted";

/** The kind a folder's icon and colour stand for, in tree rows, chips and the access line. */
export function folderMarkKind(
    folder: Pick<
        LabelledFolder,
        | "restricted"
        | "restricting"
        | "receivedFolder"
        | "sharedWithPeople"
        | "scope"
    >,
): FolderMarkKind {
    if (folder.restricted || folder.restricting) return "restricted";
    if (folder.receivedFolder) return "received";
    if (folder.sharedWithPeople) return "shared";
    if (folder.scope === "org") return "organization";
    return "private";
}

const MARK_ICON = {
    private: Folder,
    shared: FolderOutput,
    received: FolderInput,
    organization: Folder,
    restricted: FolderLock,
} as const;

const MARK_TEXT = {
    private: "text-primary",
    shared: "text-person-share",
    received: "text-person-share",
    organization: "text-organization",
    restricted: "text-restricted",
} as const;

/** Shared folder marks for tree rows, navigation results and filing pickers. */
export function SharedFolderIcon({
    folder,
    className,
}: {
    folder: LabelledFolder;
    className?: string;
}) {
    const kind = folderMarkKind(folder);
    const Icon = MARK_ICON[kind];
    return (
        <Icon
            aria-hidden
            className={cn("size-4 shrink-0", MARK_TEXT[kind], className)}
        />
    );
}
