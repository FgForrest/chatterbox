import Link from "next/link";
import { useExtracted, useFormatter, useLocale, useNow } from "next-intl";
import { Suspense } from "react";
import { Github } from "@/components/icons/icons";
import { WaveformLogo } from "@/components/icons/waveform-logo";
import { IntentLink } from "@/components/intent-link";
import { ReportBugButton } from "@/components/report-bug-dialog";
import { UpdateBadge } from "@/components/update-badge";
import { productName } from "@/lib/brand";
import { APP_RELEASE_URL, APP_REPOSITORY, APP_VERSION } from "@/lib/version";

/**
 * In-app footer rendered on every signed-in screen via
 * `src/app/(app)/layout.tsx`. Kept deliberately minimal -- this is
 * chrome that ships under every workstation, dashboard, and settings
 * pane, so weight here is paid for on every view.
 */
export function Footer() {
    const i18n = useExtracted();
    const locale = useLocale();
    const name = productName(locale);
    const currentYear = useFormatter().dateTime(useNow(), { year: "numeric" });

    return (
        <footer className="border-t border-border/40 bg-background/95 backdrop-blur supports-[backdrop-filter]:bg-background/60">
            <div className="container mx-auto px-4 py-3 max-w-7xl">
                <div className="flex flex-col sm:flex-row items-center justify-between gap-2 text-xs text-muted-foreground font-mono">
                    <div className="flex items-center gap-2">
                        <WaveformLogo className="size-4" />
                        <span>
                            © {currentYear} {name} ·{" "}
                            {locale === "cs-CZ" ? "Licence" : "Licensed under"}{" "}
                            <Link
                                href="https://www.gnu.org/licenses/agpl-3.0.html"
                                target="_blank"
                                rel="noopener noreferrer"
                                className="hover:text-foreground transition-colors underline decoration-dotted underline-offset-2"
                            >
                                {i18n("AGPL-3.0")}
                            </Link>
                        </span>
                    </div>

                    <div className="flex flex-wrap items-center justify-center gap-3">
                        {/* Update notice. Suspended with a null fallback
                            so a cold GitHub-API cache doesn't block the
                            rest of the footer from streaming. */}
                        <Suspense fallback={null}>
                            <UpdateBadge />
                        </Suspense>
                        <Link
                            href={APP_RELEASE_URL}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="hover:text-foreground transition-colors"
                            aria-label={i18n(
                                "Release notes for {name} {version}",
                                { name, version: APP_VERSION },
                            )}
                        >
                            {APP_VERSION}
                        </Link>
                        <IntentLink
                            href="/statistics"
                            className="hover:text-foreground transition-colors"
                        >
                            {i18n("Statistics")}
                        </IntentLink>
                        <IntentLink
                            href="/docs"
                            className="hover:text-foreground transition-colors"
                        >
                            {i18n("Docs")}
                        </IntentLink>
                        <ReportBugButton className="hover:text-foreground transition-colors" />
                        <Link
                            href={`https://github.com/${APP_REPOSITORY}`}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="hover:text-foreground transition-colors"
                            aria-label={i18n("View source code on GitHub")}
                        >
                            <Github className="size-4" />
                        </Link>
                    </div>
                </div>
            </div>
        </footer>
    );
}
