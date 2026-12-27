import type { RecordingChangeOp } from "@/lib/recordings/change-proposal-store";
import type {
    FolderChangeView,
    ItemChangeView,
    OrganizationFilingView,
    RecordingChangeView,
    SpeakerChangeView,
} from "@/lib/recordings/change-proposals";

/** `details.waitsFor` of the refusal to decide a change that others of its proposal come before; it stays open. */
export const WAITS_FOR_OTHERS = "other_changes";
/** The same of a recording that cannot be shared with the Organization yet: `details.problems` says why. */
export const WAITS_FOR_REVIEW = "share_requirements";

/**
 * Whether a change is decided after the others of its proposal: a folder to
 * delete once they emptied it, and a recording to file into the Organization
 * once its title and speakers are right.
 */
export function isDecidedLast(op: RecordingChangeOp | undefined): boolean {
    return op === "delete_folder" || op === "file_in_organization";
}

type Shown =
    | Pick<ItemChangeView, "op" | "recording" | "folder">
    | Pick<
          SpeakerChangeView,
          "op" | "recording" | "speaker" | "person" | "waitsToBeShared"
      >
    | Pick<FolderChangeView, "op" | "subject" | "folder" | "startsExport">
    | Pick<OrganizationFilingView, "op" | "recording">;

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

export function isOrganizationFilingView(
    change: RecordingChangeView,
): change is OrganizationFilingView {
    return change.op === "file_in_organization";
}

/**
 * Whether a change deletes no folder, leaves every export as it is and
 * replaces neither a person's own title or answer nor a name others see, and
 * lets nobody else open a recording. Any other, as every filing into the
 * Organization, is not selected when a proposal opens, and an agent applies it only with the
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
    if (change.op === "file_in_organization") return false;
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
