import type {
    FolderChangeView,
    ItemChangeView,
    RecordingChangeView,
} from "@/lib/recordings/change-proposals";

/** `details.waitsFor` of the refusal to decide a change that others of its proposal come before; it stays open. */
export const WAITS_FOR_OTHERS = "other_changes";

type Shown =
    | Pick<ItemChangeView, "op" | "recording" | "folder">
    | Pick<FolderChangeView, "op" | "subject" | "folder" | "startsExport">;

export function isFolderChangeView(
    change: RecordingChangeView,
): change is FolderChangeView {
    return "subject" in change;
}

/**
 * Whether a change deletes no folder, leaves every export as it is and
 * replaces neither a person's own title nor a name others see. Any other is
 * not selected when a proposal opens, and an agent applies it only with the
 * person's consent to what it does.
 */
export function isHarmlessRecordingChange(change: Shown): boolean {
    if ("subject" in change) {
        const { op, subject, folder, startsExport } = change;
        if (subject.path === null || subject.exported) return false;
        if (op === "rename_folder") return !subject.sharedWithPeople;
        return op === "move_folder" && folder?.path != null && !startsExport;
    }
    const { op, recording, folder } = change;
    if (recording.title === null) return false;
    if (op === "rename") {
        return (
            !recording.titledByPerson &&
            !recording.inOrganization &&
            !recording.sharedWithPeople
        );
    }
    return folder?.path != null && !folder.exported;
}
