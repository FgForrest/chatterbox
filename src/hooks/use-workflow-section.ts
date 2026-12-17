"use client";

import { useCallback, useState } from "react";
import { useItemDetail } from "@/components/items/item-detail-store";
import type { WorkflowWidgetState } from "@/lib/pipeline/workflow-widgets";

interface SectionState {
    itemId: string;
    visible: boolean;
    /** Set once per visit, from the first answer read for the item. */
    folded?: boolean;
    /** The person's own choice, which wins for the rest of the visit. */
    chosen?: boolean;
}

export interface WorkflowSection {
    open: boolean;
    setOpen: (open: boolean) => void;
}

/**
 * Whether one workflow section of an item is open. Entering an item folds its finished sections.
 * After that only the person, or a folded section's own step becoming active, changes it: steps
 * that start or finish never fold or unfold what is on screen. Call it where the whole item is
 * rendered, so that a section that first appears during the visit is not taken for an old one.
 */
export function useWorkflowSection(
    itemId: string,
    widget: WorkflowWidgetState | undefined,
): WorkflowSection {
    const detail = useItemDetail();
    const visible = detail?.visible ?? true;
    const entered =
        visible &&
        (detail?.projection ? detail.confirmed : widget !== undefined);
    const collapsed = widget?.collapsed ?? false;
    const [state, setState] = useState<SectionState>({ itemId, visible });
    let current = state;
    if (state.itemId !== itemId || (state.visible && !visible))
        current = { itemId, visible };
    // A link can open a section before the detail is shown, so that choice is kept.
    else if (visible && !state.visible) current = { ...state, visible };
    let folded = current.folded ?? (entered ? collapsed : undefined);
    if (folded && widget?.active) folded = false;
    if (current !== state || folded !== current.folded)
        setState({ ...current, folded });
    const setOpen = useCallback(
        (next: boolean) =>
            setState((previous) => ({ ...previous, chosen: next })),
        [],
    );
    return { open: current.chosen ?? !(folded ?? collapsed), setOpen };
}
