"use client";

import { useExtracted } from "next-intl";
import { MetalButton } from "@/components/metal-button";

/** Shown in place of a page whose rendering failed. */
export default function ErrorBoundary({ reset }: { reset: () => void }) {
    const i18n = useExtracted();

    return (
        <div className="flex min-h-[60vh] flex-col items-center justify-center gap-4 px-4 text-center">
            <h2 className="text-lg font-medium">
                {i18n("Something went wrong")}
            </h2>
            <p className="text-sm text-muted-foreground">
                {i18n("Try again, or reload the page if it keeps happening.")}
            </p>
            <MetalButton onClick={() => reset()}>
                {i18n("Try again")}
            </MetalButton>
        </div>
    );
}
