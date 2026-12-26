import type { RecordingChangeView } from "@/lib/recordings/change-proposals";

/**
 * Whether a change copies no recording out and replaces neither a person's
 * own title nor one others see. Any other is not selected when a proposal
 * opens, and an agent applies it only with the person's consent to what it
 * does.
 */
export function isHarmlessRecordingChange({
    op,
    recording,
    folder,
}: Pick<RecordingChangeView, "op" | "recording" | "folder">): boolean {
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
