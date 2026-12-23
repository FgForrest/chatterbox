import { AppChromeProvider } from "@/components/app-chrome-provider";
import { SessionWatcher } from "@/components/auth/session-watcher";
import { BuildWatcher } from "@/components/build-watcher";
import { Footer } from "@/components/footer";
import { HelpProvider } from "@/components/help/help-provider";
import { RestrictedFolderProvider } from "@/components/sharing/restricted-folder-context";
import { getSession } from "@/lib/auth-server";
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
