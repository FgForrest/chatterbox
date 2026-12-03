import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/**
 * The frame of every page under the app header (Chatter, Almanac, Tasks,
 * Statistics), so the header keeps one width and position when the viewer
 * switches between them.
 */
export function AppPage({
    children,
    className,
}: {
    children: ReactNode;
    className?: string;
}) {
    return (
        <div
            className={cn(
                "container mx-auto max-w-7xl px-4 py-6 xl:max-w-[100rem]",
                className,
            )}
        >
            {children}
        </div>
    );
}

/**
 * Content at the measure the Almanac, Tasks and Statistics pages are designed
 * for: the width they had inside a 1280 px frame, centred in the wider one.
 */
export function AppPageContent({ children }: { children: ReactNode }) {
    return <div className="mx-auto w-full max-w-[78rem]">{children}</div>;
}
