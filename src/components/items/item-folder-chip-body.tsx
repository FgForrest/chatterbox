"use client";

import {
    Folder,
    FolderInput,
    FolderLock,
    FolderOutput,
    Users,
    X,
} from "lucide-react";
import type { AriaAttributes, ReactNode, RefObject } from "react";
import type { FolderMarkKind } from "@/components/sharing/shared-folder-icon";
import { cn } from "@/lib/utils";

const CHIP_ICON = {
    private: Folder,
    shared: FolderOutput,
    received: FolderInput,
    // Without a tree around the chip, a folder icon would tell it from a private one by colour alone.
    organization: Users,
    restricted: FolderLock,
} as const;

const PERSON_SHARE_TONE = {
    chip: "border-person-share/20 bg-person-share/5",
    select: "hover:bg-person-share/10",
    icon: "text-person-share",
    divider: "border-person-share/15",
} as const;

const CHIP_TONE = {
    private: {
        chip: "border-primary/20 bg-primary/5",
        select: "hover:bg-primary/10",
        icon: "text-primary",
        divider: "border-primary/15",
    },
    shared: PERSON_SHARE_TONE,
    received: PERSON_SHARE_TONE,
    organization: {
        chip: "border-organization/20 bg-organization/5",
        select: "hover:bg-organization/10",
        icon: "text-organization",
        divider: "border-organization/15",
    },
    restricted: {
        chip: "border-restricted/20 bg-restricted/5",
        select: "hover:bg-restricted/10",
        icon: "text-restricted",
        divider: "border-restricted/15",
    },
} as const;

/** Shared folder chip and optional unfiling action for item headers. */
export function ItemFolderChipBody({
    name,
    mark,
    onSelect,
    onRemove,
    disabled = false,
    removeLabel,
    selectRef,
    title,
    selectDisabled,
    saving,
    ...ariaProps
}: {
    name: string;
    mark: FolderMarkKind;
    onSelect: () => void;
    onRemove?: () => void;
    disabled?: boolean;
    removeLabel: string;
    selectRef?: RefObject<HTMLButtonElement | null>;
    title?: string;
    selectDisabled?: boolean;
    saving?: ReactNode;
} & Pick<
    AriaAttributes,
    "aria-label" | "aria-expanded" | "aria-controls" | "aria-haspopup"
>) {
    const Icon = CHIP_ICON[mark];
    const tone = CHIP_TONE[mark];
    return (
        <span
            className={cn(
                "inline-flex h-7 items-center overflow-hidden rounded-full border text-xs",
                saving && "opacity-60",
                tone.chip,
            )}
        >
            <button
                type="button"
                ref={selectRef}
                title={title}
                disabled={selectDisabled}
                {...ariaProps}
                onClick={onSelect}
                className={cn(
                    "inline-flex h-full items-center gap-1.5 px-2.5 text-foreground",
                    tone.select,
                )}
            >
                <Icon className={cn("size-3.5", tone.icon)} />
                {name}
            </button>
            {saving}
            {onRemove && (
                <button
                    type="button"
                    onClick={onRemove}
                    disabled={disabled}
                    className={cn(
                        "inline-flex h-full items-center border-l px-1.5 text-muted-foreground hover:bg-destructive/10 hover:text-destructive disabled:opacity-50",
                        tone.divider,
                    )}
                    aria-label={removeLabel}
                >
                    <X className="size-3.5" />
                </button>
            )}
        </span>
    );
}
