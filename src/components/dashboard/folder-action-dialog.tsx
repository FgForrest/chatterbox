"use client";

import { useExtracted } from "next-intl";
import { useState } from "react";
import { useLocale } from "use-intl/react";
import { FolderCombobox } from "@/components/recordings/folder-combobox";
import {
    type AudiencePerson,
    RestrictedCreationFields,
} from "@/components/sharing/restricted-audience-picker";
import { useRestrictedFolders } from "@/components/sharing/restricted-folder-context";
import { Button } from "@/components/ui/button";
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useFolderLabel } from "@/hooks/use-folder-label";
import { canManageOrganization } from "@/lib/folders/drag";
import { descendantFolderIds } from "@/lib/folders/hierarchy";
import { matchFolders } from "@/lib/folders/navigation";
import { canCreateSubfolder } from "@/lib/folders/permissions";
import type { RecordingFolder } from "@/types/folder";

/** Dedicated create and move dialogs for the header and folder tree entry points. */
export function FolderActionDialog({
    folder,
    folders,
    action,
    open,
    onOpenChange,
    onCreate,
    onMove,
    returnFocusElement,
    canCurate = false,
    isOrgAccount = false,
}: {
    folder: RecordingFolder;
    folders: RecordingFolder[];
    action: "create" | "move";
    open: boolean;
    onOpenChange: (open: boolean) => void;
    onCreate: (
        parentId: string,
        name: string,
        restriction?: { restricted: true; audienceUserIds: string[] },
    ) => Promise<void>;
    onMove: (id: string, parentId: string) => Promise<void>;
    returnFocusElement?: HTMLElement | null;
    canCurate?: boolean;
    isOrgAccount?: boolean;
}) {
    const i18n = useExtracted();
    const locale = useLocale();
    const label = useFolderLabel();
    const { writable } = useRestrictedFolders();
    const [restricted, setRestricted] = useState(false);
    const [audience, setAudience] = useState<AudiencePerson[]>([]);
    const [name, setName] = useState("");
    const [parentId, setParentId] = useState(folder.parentId ?? "");
    const [saving, setSaving] = useState(false);
    const subtree = descendantFolderIds(folders, folder.id);
    const entries = matchFolders(folders, "", label, locale).filter(
        (entry) =>
            !entry.folder.receivedFolder &&
            !entry.folder.sharedWithPeople &&
            !entry.folder.restricted &&
            !entry.folder.restricting &&
            entry.folder.access !== false &&
            entry.folder.scope === folder.scope &&
            !subtree.has(entry.folder.id),
    );
    const allowed =
        !folder.receivedFolder &&
        (action === "create"
            ? canCreateSubfolder(folder, canCurate, isOrgAccount)
            : folder.kind === "custom" &&
              (folder.scope !== "org" ||
                  canManageOrganization(canCurate, isOrgAccount)));
    if (!allowed) return null;
    const title =
        action === "create" ? i18n("New subfolder") : i18n("Move to…");
    return (
        <Dialog
            open={open}
            onOpenChange={(value) => {
                if (!saving) onOpenChange(value);
            }}
        >
            <DialogContent
                className="max-h-[85dvh] overflow-y-auto sm:max-w-lg"
                onCloseAutoFocus={(event) => {
                    if (returnFocusElement?.isConnected) {
                        event.preventDefault();
                        returnFocusElement.focus();
                    }
                }}
            >
                <DialogHeader>
                    <DialogTitle>{title}</DialogTitle>
                    <DialogDescription>{label(folder)}</DialogDescription>
                </DialogHeader>
                <form
                    className="flex flex-col gap-4"
                    onSubmit={(event) => {
                        event.preventDefault();
                        if (
                            saving ||
                            (action === "create"
                                ? !name.trim()
                                : !entries.some(
                                      (entry) => entry.folder.id === parentId,
                                  ) || parentId === folder.parentId)
                        )
                            return;
                        setSaving(true);
                        void (
                            action === "create"
                                ? restricted && writable
                                    ? onCreate(folder.id, name.trim(), {
                                          restricted: true,
                                          audienceUserIds: audience.map(
                                              (person) => person.id,
                                          ),
                                      })
                                    : onCreate(folder.id, name.trim())
                                : onMove(folder.id, parentId)
                        )
                            .then(() => onOpenChange(false))
                            .catch(() => {})
                            .finally(() => setSaving(false));
                    }}
                >
                    {action === "create" ? (
                        <Input
                            aria-label={i18n("New subfolder name")}
                            placeholder={i18n("Folder name")}
                            maxLength={100}
                            value={name}
                            onChange={(event) => setName(event.target.value)}
                            disabled={saving}
                        />
                    ) : (
                        <FolderCombobox
                            aria-label={i18n("Destination folder")}
                            entries={entries}
                            value={parentId}
                            onValueChange={setParentId}
                            disabled={saving}
                        />
                    )}
                    {action === "create" && folder.scope === "org" && (
                        <RestrictedCreationFields
                            restricted={restricted}
                            onRestrictedChange={setRestricted}
                            audience={audience}
                            onAudienceChange={setAudience}
                            disabled={saving}
                        />
                    )}
                    <DialogFooter>
                        <Button
                            variant="outline"
                            type="button"
                            disabled={saving}
                            onClick={() => onOpenChange(false)}
                        >
                            {i18n("Cancel")}
                        </Button>
                        <Button
                            type="submit"
                            disabled={
                                saving ||
                                (action === "create"
                                    ? !name.trim()
                                    : !parentId || parentId === folder.parentId)
                            }
                        >
                            {title}
                        </Button>
                    </DialogFooter>
                </form>
            </DialogContent>
        </Dialog>
    );
}
