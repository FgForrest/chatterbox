"use client";

import { useExtracted } from "next-intl";
import { useLocale } from "use-intl/react";
import { FolderCombobox } from "@/components/recordings/folder-combobox";
import { useRestrictedFolders } from "@/components/sharing/restricted-folder-context";
import { useFolderLabel } from "@/hooks/use-folder-label";
import { folderDisplayPath } from "@/lib/folders/labels";
import { matchFolders } from "@/lib/folders/navigation";
import { taskFilingFolders } from "@/lib/folders/private-tree";
import type { TaskFolder } from "@/lib/tasks/folders";
import type { RecordingFolder } from "@/types/folder";

/** Task filing uses the shared folder search across the writable trees. */
export function TaskFolderPicker({
    folders,
    value,
    onChange,
    row = false,
    disabled = false,
    fallbackName,
}: {
    folders: RecordingFolder[];
    value: string | null;
    onChange: (folder: TaskFolder | null) => void;
    row?: boolean;
    disabled?: boolean;
    fallbackName?: string;
}) {
    const i18n = useExtracted();
    const locale = useLocale();
    const label = useFolderLabel();
    const { userId, writable } = useRestrictedFolders();
    const filingFolders = taskFilingFolders(folders, !userId || writable);
    const byId = new Map(filingFolders.map((folder) => [folder.id, folder]));
    const emptyLabel = row ? i18n("File in a folder") : i18n("No folder");
    return (
        <FolderCombobox
            entries={matchFolders(
                filingFolders.filter(
                    (folder) =>
                        folder.kind !== "private" && !folder.receivedFolder,
                ),
                "",
                label,
                locale,
            )}
            value={value ?? ""}
            variant="pill"
            disabled={disabled}
            aria-label={i18n("Task folder")}
            placeholder={value && fallbackName ? fallbackName : emptyLabel}
            emptyChoiceLabel={i18n("No folder")}
            className={
                row
                    ? `border-0 px-0 py-0 ${value ? "" : "task-row-folder-action"}`
                    : undefined
            }
            onValueChange={(id) => {
                const folder = byId.get(id);
                onChange(
                    folder
                        ? {
                              id,
                              name: folder.name,
                              scope: folder.scope,
                              restricted:
                                  folder.restricted || folder.restricting,
                              path: folderDisplayPath(
                                  folder,
                                  byId,
                                  (entry) => entry.name,
                              ),
                          }
                        : null,
                );
            }}
        />
    );
}
