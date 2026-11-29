import { notFound } from "next/navigation";
import { getNow } from "next-intl/server";
import { Workstation } from "@/components/dashboard/workstation";
import { requireAuth } from "@/lib/auth-server";
import {
    buildDemoRecordings,
    DEMO_INITIAL_SETTINGS,
} from "@/lib/demo/fixtures";
import { env } from "@/lib/env";

/**
 * Dev-only screenshot route.
 *
 * Renders the real `<Workstation>` against hand-curated fixtures from
 * `src/lib/demo/fixtures.ts`. Used to capture marketing screenshots
 * without polluting a real user account with demo data.
 *
 * Two gates, both required:
 *   1. `process.env.NODE_ENV !== "production"` -- production builds
 *      return 404 from this route. Belt: the page literally doesn't
 *      exist server-side in prod.
 *   2. `await requireAuth()` -- must be logged in. Suspenders: a
 *      misconfigured deploy that somehow ships dev artefacts still
 *      can't expose this anonymously.
 *
 * Audio playback is intentionally broken in this view -- the player's
 * `src={/api/recordings/${id}/audio}` will 404 for `demo-` ids. That's
 * fine for static screenshots. Dev-only item reads serve waveform,
 * transcript and summary fixtures for `demo-` ids.
 */
export default async function DemoDashboardPage() {
    if (process.env.NODE_ENV === "production") {
        notFound();
    }

    const session = await requireAuth();

    const recordings = buildDemoRecordings(await getNow());

    return (
        <Workstation
            recordings={recordings}
            userId={session.user.id}
            initialSettings={DEMO_INITIAL_SETTINGS}
            plaudNeedsReconnect={false}
            isHosted={env.IS_HOSTED}
            exportProviders={{
                filesystem: false,
                googleDrive: false,
                mail: false,
            }}
            initialFolderOrganization={{
                folders: [
                    {
                        id: "demo-private",
                        parentId: null,
                        name: "Private",
                        kind: "private",
                        sortOrder: 0,
                        scope: "personal",
                        version: 0,
                    },
                    {
                        id: "demo-public",
                        parentId: null,
                        name: "Organization",
                        kind: "public",
                        sortOrder: 1000,
                        scope: "org",
                        version: 0,
                    },
                ],
                assignments: [],
            }}
        />
    );
}
