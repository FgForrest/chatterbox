import { requireAdminPage } from "@/lib/hosted/admin/guard";
import { AdminNav } from "./_components/admin-nav";

export default async function AdminLayout({
    children,
}: {
    children: React.ReactNode;
}) {
    const result = await requireAdminPage();

    return (
        <div className="min-h-screen flex flex-col">
            <header className="border-b bg-background">
                <div className="max-w-7xl mx-auto px-6 py-3 flex items-center justify-between gap-4">
                    <div className="flex items-center gap-3">
                        <span className="font-semibold tracking-tight">
                            Riffado Admin
                        </span>
                        <span className="text-xs px-2 py-0.5 rounded bg-amber-500/10 text-amber-700 dark:text-amber-400 border border-amber-500/30">
                            hosted ops
                        </span>
                    </div>
                    <div className="text-xs text-muted-foreground">
                        {result.user.email}
                    </div>
                </div>
                <AdminNav />
            </header>
            <main className="flex-1 max-w-7xl w-full mx-auto p-6">
                {children}
            </main>
        </div>
    );
}
