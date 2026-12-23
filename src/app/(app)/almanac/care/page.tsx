import { notFound } from "next/navigation";
import { getExtracted } from "next-intl/server";
import { CareQueue } from "@/components/almanac/care-queue";
import { requireAuth } from "@/lib/auth-server";
import { canOpenCare } from "@/lib/knowledge/care-access";
import { listChangeProposals } from "@/lib/knowledge/change-proposals";
import { listDuplicateCandidates } from "@/lib/knowledge/duplicates";
import { listRejectedThings } from "@/lib/knowledge/rejected-things";

export const dynamic = "force-dynamic";

export default async function CarePage({
    searchParams,
}: {
    searchParams: Promise<{ proposal?: string | string[] }>;
}) {
    const session = await requireAuth();
    if (!(await canOpenCare(session.user.id))) notFound();
    const [initial, proposals, rejected, i18n, { proposal }] =
        await Promise.all([
            listDuplicateCandidates(session.user.id, { kind: "person" }),
            listChangeProposals(session.user.id),
            listRejectedThings(session.user.id),
            getExtracted(),
            searchParams,
        ]);
    return (
        <section className="space-y-4">
            <div>
                <h1 className="text-xl font-semibold">{i18n("Care")}</h1>
                <p className="text-sm text-muted-foreground">
                    {i18n(
                        "Keep the Organization Almanac in order. Every suggestion shows why it is here.",
                    )}
                </p>
            </div>
            <CareQueue
                initial={initial}
                sessionKey={session.user.id}
                proposals={proposals}
                rejected={rejected}
                focusProposal={typeof proposal === "string" ? proposal : null}
            />
        </section>
    );
}
