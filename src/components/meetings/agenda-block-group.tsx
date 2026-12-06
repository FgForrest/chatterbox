"use client";

import { useExtracted } from "next-intl";
import { type ReactNode, useId } from "react";

/** Labelled group of a block's children: Delivered, Missing or To discuss. */
export function AgendaBlockGroup({
    group,
    children,
}: {
    group: "delivered" | "missing" | "discuss";
    children: ReactNode;
}) {
    const i18n = useExtracted();
    const label = useId();
    return (
        // biome-ignore lint/a11y/useSemanticElements: Agenda sections group points and tasks in editable and read-only views.
        <div role="group" aria-labelledby={label} className="space-y-1">
            <p id={label} className="text-xs font-medium text-muted-foreground">
                {group === "delivered"
                    ? i18n("Delivered")
                    : group === "missing"
                      ? i18n("Missing")
                      : i18n("To discuss")}
            </p>
            {children}
        </div>
    );
}
