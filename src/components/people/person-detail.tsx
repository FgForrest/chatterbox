"use client";

import {
    ArrowLeft,
    AudioLines,
    ChevronRight,
    Mail,
    Trash2,
} from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useExtracted, useLocale } from "next-intl";
import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import {
    type FactEditing,
    KnownFacts,
    type OtherName,
    OtherNames,
} from "@/components/people/known-facts";
import { PersonActions } from "@/components/people/person-actions";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { HeadingCount } from "@/components/ui/heading-count";
import type { PersonUsage } from "@/db/queries/person-usage";
import { useDateTimeFormatter } from "@/hooks/use-date-time-formatter";
import { itemDetailHref } from "@/lib/item-detail";
import type { PageRelation } from "@/lib/knowledge/fact-page";
import { formatSpeakerLabel } from "@/lib/transcription/diarization";
import { initials } from "@/lib/utils";

export interface PersonAppearance {
    recordingId: string;
    title: string;
    /** ISO 8601 timestamp. */
    recordedAt: string;
    /** The raw provider label being named, e.g. `speaker_0`. */
    label: string;
    status: string;
    source: string;
    /** Where the name was given: the owner's transcript or the Organization view. */
    view?: "private" | "org";
}

type MeetAccountStatus = {
    linked: boolean;
    undos: { id: string; at: string }[];
};

export interface PersonDetailProps {
    person: {
        id: string;
        displayName: string;
        primaryEmail: string | null;
        notes: string | null;
        scope?: "personal" | "org";
    };
    appearances: PersonAppearance[];
    /** Whether the viewer may rename, merge or erase this person. */
    canManage?: boolean;
    meetAccount?: MeetAccountStatus | null;
    /** What is known about them that the viewer may read (`factsForPage`). */
    facts?: PageRelation[];
    /** Their other names the viewer may see. */
    otherNames?: OtherName[];
    /** What the viewer may add and change among their facts and names. */
    editing?: FactEditing;
    /**
     * The viewer's account email: the person carrying it is the viewer,
     * whom Learn names as the one who made their recordings.
     */
    accountEmail?: string;
}

export function PersonDetail({
    person,
    appearances,
    canManage = true,
    meetAccount,
    facts,
    otherNames = [],
    editing,
    accountEmail,
}: PersonDetailProps) {
    const i18n = useExtracted();
    const locale = useLocale();
    const formatDateTime = useDateTimeFormatter();
    const router = useRouter();
    const [usage, setUsage] = useState<
        PersonUsage | "loading" | "error" | null
    >(null);
    const confirmingDelete = canManage && usage !== null;
    const usageCounts = typeof usage === "object" ? usage : null;
    const isMe =
        Boolean(accountEmail) &&
        person.primaryEmail?.trim().toLowerCase() ===
            accountEmail?.trim().toLowerCase();

    // One recording can hold two transcripts -- the user's own and a Plaud
    // import -- and the same person can be attributed in both, so the overlay
    // answers twice for one appearance. This page lists recordings, so each
    // is shown, keyed and counted once, which is also how `/almanac` counts.
    const heard = useMemo(() => {
        const byRecording = new Map<string, PersonAppearance>();
        for (const appearance of appearances) {
            if (!byRecording.has(appearance.recordingId)) {
                byRecording.set(appearance.recordingId, appearance);
            }
        }
        return [...byRecording.values()];
    }, [appearances]);

    useEffect(() => {
        if (!canManage || usage !== "loading") return;
        const controller = new AbortController();
        async function loadUsage() {
            try {
                const response = await fetch(
                    `/api/people/${encodeURIComponent(person.id)}/usage`,
                    { signal: controller.signal },
                );
                if (!response.ok)
                    throw new Error("Could not load person usage");
                const body: { usage: PersonUsage } = await response.json();
                if (!controller.signal.aborted) setUsage(body.usage);
            } catch {
                if (!controller.signal.aborted) setUsage("error");
            }
        }
        void loadUsage();
        return () => controller.abort();
    }, [canManage, person.id, usage]);

    async function erase() {
        const response = await fetch(`/api/people/${person.id}`, {
            method: "DELETE",
        });
        if (response.ok) {
            router.push("/almanac");
            router.refresh();
        }
    }

    return (
        <div className="space-y-8 pb-12">
            <Link
                href="/almanac"
                className="inline-flex items-center gap-1 text-sm text-muted-foreground transition-colors hover:text-foreground"
            >
                <ArrowLeft className="size-4" /> {i18n("People")}
            </Link>

            <header className="flex items-start gap-4">
                <span className="flex size-12 shrink-0 items-center justify-center rounded-full bg-muted text-sm font-medium">
                    {initials(person.displayName)}
                </span>
                <div className="min-w-0 flex-1">
                    <h1 className="flex min-w-0 items-center gap-2 text-2xl font-semibold">
                        <span className="truncate">{person.displayName}</span>
                        {isMe && (
                            <span
                                className="shrink-0 rounded-full bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary"
                                title={i18n(
                                    "Learn names you as the one who made your recordings.",
                                )}
                            >
                                {i18n("You")}
                            </span>
                        )}
                    </h1>
                    {person.primaryEmail && (
                        <p className="mt-1 flex items-center gap-1.5 text-sm text-muted-foreground">
                            <Mail className="size-3.5" />
                            {person.primaryEmail}
                        </p>
                    )}
                    <p className="mt-1 text-sm text-muted-foreground">
                        {i18n(
                            "Heard in {count, plural, one {# recording} other {# recordings}}",
                            { count: heard.length },
                        )}
                        {person.scope === "org" && ` · ${i18n("Organization")}`}
                    </p>
                </div>
                {canManage && !confirmingDelete && (
                    <div className="flex flex-wrap justify-end gap-2">
                        <PersonActions
                            person={person}
                            canCurateOrganization={
                                editing?.canCurateOrganization
                            }
                            accountEmail={isMe ? undefined : accountEmail}
                        />
                    </div>
                )}
                {!canManage ? null : confirmingDelete ? (
                    <div className="flex shrink-0 items-center gap-2">
                        <Button
                            size="sm"
                            variant="destructive"
                            disabled={!usageCounts}
                            onClick={() => void erase()}
                        >
                            {i18n("Erase")}
                        </Button>
                        <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => setUsage(null)}
                        >
                            {i18n("Cancel")}
                        </Button>
                    </div>
                ) : (
                    <Button
                        size="sm"
                        variant="outline"
                        className="shrink-0"
                        onClick={() => setUsage("loading")}
                    >
                        <Trash2 className="mr-2 size-4" /> {i18n("Erase")}
                    </Button>
                )}
            </header>

            {confirmingDelete && (
                <div className="space-y-2 rounded-lg border border-destructive/40 bg-destructive/5 p-3 text-sm">
                    <p>
                        {i18n(
                            "Erasing removes this person and every attribution pointing at them. The recordings and transcripts stay; their turns go back to showing the raw speaker label.",
                        )}
                    </p>
                    <div aria-live="polite">
                        {usage === "loading" && (
                            <p>
                                {i18n(
                                    "Checking what erasing this person affects…",
                                )}
                            </p>
                        )}
                        {usage === "error" && (
                            <div className="flex flex-wrap items-center gap-2">
                                <p>
                                    {i18n(
                                        "Could not load what erasing this person affects.",
                                    )}
                                </p>
                                <Button
                                    size="sm"
                                    variant="outline"
                                    onClick={() => setUsage("loading")}
                                >
                                    {i18n("Retry")}
                                </Button>
                            </div>
                        )}
                        {usageCounts && (
                            <ErasureConsequences usage={usageCounts} />
                        )}
                    </div>
                </div>
            )}

            {canManage && meetAccount && (
                <MeetAccountControl
                    personId={person.id}
                    initial={meetAccount}
                />
            )}

            <OtherNames
                names={otherNames}
                editing={
                    editing && {
                        target: { personId: person.id },
                        canCurateOrganization: editing.canCurateOrganization,
                    }
                }
            />

            {person.notes && (
                <section className="space-y-2">
                    <h2 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                        {i18n("Notes")}
                    </h2>
                    <p className="whitespace-pre-wrap text-sm">
                        {person.notes}
                    </p>
                </section>
            )}

            {facts && (
                <section className="space-y-3">
                    <h2 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                        {i18n("What is known")}
                    </h2>
                    <KnownFacts
                        name={person.displayName}
                        relations={facts}
                        editing={editing}
                    />
                </section>
            )}

            <Card>
                <CardHeader className="border-b">
                    <div className="flex items-center gap-2">
                        <CardTitle className="flex items-center gap-2">
                            <AudioLines className="size-5 text-primary" />{" "}
                            {i18n("Recordings")}
                        </CardTitle>
                        <HeadingCount>{heard.length}</HeadingCount>
                    </div>
                    <p className="text-sm text-muted-foreground">
                        {i18n(
                            "Recordings where this person has been identified as a speaker.",
                        )}
                    </p>
                </CardHeader>
                {heard.length === 0 ? (
                    <CardContent className="py-10 text-center text-sm text-muted-foreground">
                        {i18n(
                            "Not attributed to any recording yet. Open a diarized transcript and name one of its speakers.",
                        )}
                    </CardContent>
                ) : (
                    <CardContent className="p-0">
                        <ul className="divide-y">
                            {heard.map((appearance) => (
                                <li key={appearance.recordingId}>
                                    <Link
                                        href={itemDetailHref(
                                            appearance.recordingId,
                                            { view: appearance.view },
                                        )}
                                        className="group flex items-center gap-3 px-5 py-4 transition-colors hover:bg-muted/40"
                                    >
                                        <span className="flex size-9 shrink-0 items-center justify-center rounded-lg border bg-muted/30 text-muted-foreground transition-colors group-hover:text-primary">
                                            <AudioLines className="size-4" />
                                        </span>
                                        <span className="min-w-0 flex-1">
                                            <span className="block truncate text-sm font-medium">
                                                {appearance.title}
                                            </span>
                                            <span className="mt-0.5 block text-xs text-muted-foreground">
                                                {formatSpeakerLabel(
                                                    appearance.label,
                                                )}
                                                {appearance.status !==
                                                    "confirmed" &&
                                                    i18n(" · suggested")}
                                                {" · "}
                                                {formatDateTime(
                                                    appearance.recordedAt,
                                                    "relative",
                                                    locale,
                                                )}
                                            </span>
                                        </span>
                                        <ChevronRight className="size-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5 group-hover:text-foreground" />
                                    </Link>
                                </li>
                            ))}
                        </ul>
                    </CardContent>
                )}
            </Card>
        </div>
    );
}

function MeetAccountControl({
    personId,
    initial,
}: {
    personId: string;
    initial: MeetAccountStatus;
}) {
    const i18n = useExtracted();
    const formatDateTime = useDateTimeFormatter();
    const locale = useLocale();
    const [pending, setPending] = useState(false);
    const [status, setStatus] = useState(initial);
    useEffect(() => setStatus(initial), [initial]);

    async function change(
        action: { action: "unlink" } | { action: "undo"; id: string },
    ) {
        setPending(true);
        try {
            const response = await fetch(
                `/api/people/${encodeURIComponent(personId)}/meet-account`,
                {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify(action),
                },
            );
            if (!response.ok) throw new Error();
            setStatus(await response.json());
        } catch {
            toast.error(i18n("Could not update the Google Meet account link."));
        } finally {
            setPending(false);
        }
    }

    if (!status.linked && !status.undos.length) return null;
    return (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
            <span aria-live="polite">
                {status.linked
                    ? i18n("Google Meet account linked")
                    : i18n("Google Meet account unlinked")}
            </span>
            {status.linked && (
                <Button
                    size="sm"
                    variant="outline"
                    disabled={pending}
                    onClick={() => void change({ action: "unlink" })}
                >
                    {i18n("Unlink")}
                </Button>
            )}
            {status.undos.map(({ id, at }) => (
                <Button
                    key={id}
                    size="sm"
                    variant="ghost"
                    disabled={pending}
                    onClick={() => void change({ action: "undo", id })}
                >
                    {status.undos.length === 1
                        ? i18n("Undo Meet unlink")
                        : i18n("Undo Meet unlink from {date}", {
                              date: formatDateTime(at, "absolute", locale),
                          })}
                </Button>
            ))}
        </div>
    );
}

function ErasureConsequences({ usage }: { usage: PersonUsage }) {
    const i18n = useExtracted();
    const {
        openTasks,
        otherTasks,
        pendingTaskUpdates,
        recordings,
        currentFacts,
    } = usage;
    if (
        !openTasks &&
        !otherTasks &&
        !pendingTaskUpdates &&
        !recordings &&
        !currentFacts
    ) {
        return (
            <p>
                {i18n(
                    "No task assignments, pending task updates, confirmed speaker names or current facts link to this person.",
                )}
            </p>
        );
    }

    return (
        <ul className="list-disc space-y-1 pl-5">
            {openTasks > 0 && (
                <li>
                    {i18n(
                        "Erasing unassigns {count, plural, one {# open task} other {# open tasks}}.",
                        { count: openTasks },
                    )}
                </li>
            )}
            {otherTasks > 0 && (
                <li>
                    {i18n(
                        "Erasing unassigns {count, plural, one {# finished or dropped task} other {# finished or dropped tasks}}.",
                        { count: otherTasks },
                    )}
                </li>
            )}
            {pendingTaskUpdates > 0 && (
                <li>
                    {i18n(
                        "Erasing clears the proposed assignee from {count, plural, one {# pending task update} other {# pending task updates}}.",
                        { count: pendingTaskUpdates },
                    )}
                </li>
            )}
            {recordings > 0 && (
                <li>
                    {i18n(
                        "Erasing removes the speaker name from {count, plural, one {# recording} other {# recordings}}.",
                        { count: recordings },
                    )}
                </li>
            )}
            {currentFacts > 0 && (
                <li>
                    {i18n(
                        "Erasing deletes {count, plural, one {# current fact that names} other {# current facts that name}} this person.",
                        { count: currentFacts },
                    )}
                </li>
            )}
        </ul>
    );
}
