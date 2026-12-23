"use client";

import { useExtracted } from "next-intl";
import type { TaskView } from "@/lib/tasks/tasks";

/** Why words read in a mail are worth a second look. */
export function ProvenanceNote({
    provenance,
}: {
    provenance: TaskView["evidenceProvenance"];
}) {
    const i18n = useExtracted();
    if (!provenance) return null;
    const note =
        provenance === "quoted"
            ? i18n("From an earlier message quoted in the mail")
            : provenance === "unverified"
              ? i18n("From a sender nothing verified")
              : i18n("Its words were not found in the mail");
    return (
        <span
            className="text-xs text-amber-700 dark:text-amber-400"
            title={note}
        >
            {note}
        </span>
    );
}
