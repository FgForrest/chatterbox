import { AppChromeProvider } from "@/components/app-chrome-provider";
import { SessionWatcher } from "@/components/auth/session-watcher";
import { BuildWatcher } from "@/components/build-watcher";
import { Footer } from "@/components/footer";
import { HelpProvider } from "@/components/help/help-provider";
import { RebrandBanner } from "@/components/rebrand-banner";
import { RestrictedFolderProvider } from "@/components/sharing/restricted-folder-context";
import { getSession } from "@/lib/auth-server";
import { env } from "@/lib/env";
import { buildFingerprint } from "@/lib/events/build-fingerprint";
import { isOrgScopeEnabled } from "@/lib/org/config";
import { appChromeConfig } from "@/lib/settings/app-chrome";

export default async function AppLayout({
    children,
}: {
    children: React.ReactNode;
}) {
    const [config, session] = await Promise.all([
        appChromeConfig(),
        getSession(),
    ]);
    return (
        <HelpProvider>
            <AppChromeProvider {...config}>
                {session ? (
                    <>
                        <SessionWatcher
                            expiresAt={session.session.expiresAt.toISOString()}
                        />
                        <BuildWatcher build={buildFingerprint()} />
                    </>
                ) : null}
                <div className="flex flex-col min-h-[100vh]">
                    {/* In-app rebrand banner. Hosted-only: existing OpenPlaud
                    users land here directly (auth redirect from `/`) and
                    would otherwise miss the announcement entirely. The
                    component itself self-expires; the layout gate keeps
                    self-host operators (who already know via GitHub) from
                    seeing chrome that doesn't apply to them. */}
                    {env.IS_HOSTED ? <RebrandBanner /> : null}
                    <main className="flex-1 flex flex-col">
                        <RestrictedFolderProvider
                            writable={isOrgScopeEnabled()}
                            userId={session?.user.id ?? ""}
                        >
                            {children}
                        </RestrictedFolderProvider>
                    </main>
                    <Footer />
                </div>
            </AppChromeProvider>
        </HelpProvider>
    );
}
