import Link from "next/link";
import { useExtracted, useLocale } from "next-intl";
import type { ReactNode } from "react";
import { BrandWordmark } from "@/components/icons/brand-wordmark";
import { Panel } from "@/components/panel";
import { deploymentProductName } from "@/lib/deployment-brand";

interface AuthChromeProps {
    /** Headline above the form. e.g. "Sign in" / "Create account". */
    title: string;
    /** Optional sub-headline. e.g. "Welcome back to Chatterbox." */
    subtitle?: string;
    /** The form body (fields + submit + internal nav links). */
    children: ReactNode;
}

// The people on these pages know what they are signing in to: no marketing copy.
//
// Never show here, before sign-in, what helps someone scanning the internet for
// instances: the version, the host name or region, user counts, the state of
// SMTP, storage or AI providers, or anything read from the database.
export function AuthChrome({ title, subtitle, children }: AuthChromeProps) {
    const name = deploymentProductName(useLocale());
    return (
        <div className="relative flex min-h-screen items-center justify-center px-4 py-12">
            <div className="relative z-10 w-full max-w-md space-y-6">
                <div className="flex justify-center">
                    <Link href="/" aria-label={name}>
                        <BrandWordmark className="h-7 text-foreground" />
                    </Link>
                </div>
                <Panel className="space-y-6">
                    <div className="space-y-1.5">
                        <h1 className="text-xl font-semibold tracking-tight">
                            {title}
                        </h1>
                        {subtitle ? (
                            <p className="text-sm text-muted-foreground">
                                {subtitle}
                            </p>
                        ) : null}
                    </div>
                    {children}
                </Panel>
                <InstanceFooter />
            </div>
        </div>
    );
}

function InstanceFooter() {
    const i18n = useExtracted();
    return (
        <div className="flex justify-center text-xs text-muted-foreground font-mono">
            <div className="flex items-center gap-4">
                <Link href="/docs" className="hover:text-foreground">
                    {i18n("Docs")}
                </Link>
                <span aria-hidden className="text-muted-foreground/40">
                    ·
                </span>
                <Link
                    href="https://github.com/FgForrest/chatterbox"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="hover:text-foreground"
                >
                    {i18n("GitHub")}
                </Link>
                <span aria-hidden className="text-muted-foreground/40">
                    ·
                </span>
                <Link href="/discord" className="hover:text-foreground">
                    {i18n("Discord")}
                </Link>
            </div>
        </div>
    );
}
