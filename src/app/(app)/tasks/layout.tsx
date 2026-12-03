import type { ReactNode } from "react";
import { AppHeader } from "@/components/app-header";
import { AppPage, AppPageContent } from "@/components/app-page";

/** The viewer's tasks, under the app's header. */
export default function TasksLayout({ children }: { children: ReactNode }) {
    return (
        <AppPage>
            <AppHeader />
            <AppPageContent>{children}</AppPageContent>
        </AppPage>
    );
}
