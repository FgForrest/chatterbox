import type {
    FolderChangeView,
    ItemChangeView,
    RecordingChangeView,
    SpeakerChangeView,
} from "@/lib/recordings/change-proposals";

/** `details.waitsFor` of the refusal to decide a change that others of its proposal come before; it stays open. */
export const WAITS_FOR_OTHERS = "other_changes";

type Shown =
    | Pick<ItemChangeView, "op" | "recording" | "folder">
    | Pick<
          SpeakerChangeView,
          "op" | "recording" | "speaker" | "person" | "waitsToBeShared"
      >
    | Pick<FolderChangeView, "op" | "subject" | "folder" | "startsExport">;

export function isFolderChangeView(
    change: RecordingChangeView,
): change is FolderChangeView {
    return "subject" in change;
}

export function isSpeakerChangeView(
    change: RecordingChangeView,
): change is SpeakerChangeView {
    return "speaker" in change;
}

/**
 * Whether a change deletes no folder, leaves every export as it is and
 * replaces neither a person's own title or answer nor a name others see, and
 * lets nobody else open a recording. Any other is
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
    const { recording } = change;
    if (recording.title === null) return false;
    if ("speaker" in change) {
        const { speaker, person, waitsToBeShared } = change;
        return (
            person.name !== null &&
            speaker.name === null &&
            !speaker.markedUnknown &&
            !recording.inOrganization &&
            !recording.sharedWithPeople &&
            !waitsToBeShared
        );
    }
    const { op, folder } = change;
    if (op === "rename") {
        return (
            !recording.titledByPerson &&
            !recording.inOrganization &&
            !recording.sharedWithPeople
        );
    }
    return folder?.path != null && !folder.exported;
}
