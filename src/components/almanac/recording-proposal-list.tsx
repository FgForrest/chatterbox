"use client";

import { ArrowRight, FolderLock, Users } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useExtracted, useFormatter } from "next-intl";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { toast } from "sonner";
import { announceLearnReviewsChanged } from "@/components/learn/review-events";
import { useSpeakerLabel } from "@/components/people/use-speaker-label";
import { Button } from "@/components/ui/button";
import { useShareProblemMessage } from "@/hooks/use-share-problem-message";
import { parseApiError } from "@/lib/api-errors";
import { formatDurationMs } from "@/lib/format-duration";
import { itemDetailHref } from "@/lib/item-detail";
import {
    isFolderChangeView,
    isHarmlessRecordingChange,
    isOrganizationFilingView,
    isSpeakerChangeView,
} from "@/lib/recordings/change-consent";
import type { RecordingChangeOutcome } from "@/lib/recordings/change-proposal-store";
import type {
    FolderChangeView,
    ItemChangeView,
    OrganizationFilingView,
    RecordingChangeView,
    RecordingProposalView,
    SpeakerChangeView,
} from "@/lib/recordings/change-proposals";

/** What a person's agent proposed for their own recordings and private folders, for them to apply or decline change by change. */
export function RecordingProposalList({
    proposals,
    focus,
}: {
    proposals: RecordingProposalView[];
    focus?: string | null;
}) {
    return (
        <div className="space-y-4">
            {proposals.map((proposal) => (
                <ProposalCard
                    key={proposal.id}
                    proposal={proposal}
                    focused={proposal.id === focus}
                />
            ))}
        </div>
    );
}

interface ChangeGroup {
    key: string;
    kind: "into" | "rename" | "speakers" | "folders" | "organization";
    /** Where recordings go. */
    folder: RecordingChangeView["folder"];
    changes: RecordingChangeView[];
}

const GROUP_ORDER = ["into", "rename", "speakers", "folders", "organization"];

function kindOf(change: RecordingChangeView): ChangeGroup["kind"] {
    if (isFolderChangeView(change)) return "folders";
    if (isSpeakerChangeView(change)) return "speakers";
    if (isOrganizationFilingView(change)) return "organization";
    return change.folder ? "into" : "rename";
}

/** Recordings by the folder they go to, then their new titles, who speaks in them, what happens to folders, and last what others get to open. */
function groupsOf(changes: readonly RecordingChangeView[]): ChangeGroup[] {
    const groups = new Map<string, ChangeGroup>();
    for (const change of changes) {
        const folder = isFolderChangeView(change) ? null : change.folder;
        const kind = kindOf(change);
        const key = folder
            ? `${kind} ${folder.id ?? folder.path?.join("/").toLocaleLowerCase()}`
            : kind;
        const group: ChangeGroup = groups.get(key) ?? {
            key,
            kind,
            folder,
            changes: [],
        };
        group.changes.push(change);
        groups.set(key, group);
    }
    return [...groups.values()].sort(
        (a, b) => GROUP_ORDER.indexOf(a.kind) - GROUP_ORDER.indexOf(b.kind),
    );
}

function ProposalCard({
    proposal: initial,
    focused,
}: {
    proposal: RecordingProposalView;
    focused: boolean;
}) {
    const i18n = useExtracted();
    const format = useFormatter();
    const router = useRouter();
    const [proposal, setProposal] = useState(initial);
    const [selected, setSelected] = useState<Set<number>>(
        () =>
            new Set(
                initial.changes
                    .filter(
                        (change) =>
                            change.state === "open" &&
                            isHarmlessRecordingChange(change),
                    )
                    .map((change) => change.index),
            ),
    );
    const shown = useRef(initial);
    useEffect(() => {
        const before = new Map(
            shown.current.changes.map((change) => [change.index, change]),
        );
        shown.current = initial;
        setProposal(initial);
        // Shared or exported since: not to be applied without a fresh look.
        const riskier = initial.changes.filter((change) => {
            const earlier = before.get(change.index);
            return (
                earlier &&
                isHarmlessRecordingChange(earlier) &&
                !isHarmlessRecordingChange(change)
            );
        });
        setSelected((current) => {
            const next = new Set(current);
            for (const { index } of riskier) next.delete(index);
            return next;
        });
    }, [initial]);
    const open = proposal.changes.filter((change) => change.state === "open");
    const [busy, setBusy] = useState(false);
    const card = useRef<HTMLElement>(null);
    useEffect(() => {
        if (focused) card.current?.scrollIntoView({ block: "start" });
    }, [focused]);
    const chosen = open.filter((change) => selected.has(change.index));

    function toggle(indexes: readonly number[], on: boolean) {
        setSelected((current) => {
            const next = new Set(current);
            for (const index of indexes) {
                if (on) next.add(index);
                else next.delete(index);
            }
            return next;
        });
    }

    async function decide(decision: "apply" | "decline") {
        if (chosen.length === 0 || busy) return;
        const failed = i18n(
            "Could not decide these changes. Reload and try again.",
        );
        setBusy(true);
        try {
            const response = await fetch(
                `/api/recordings/change-proposals/${encodeURIComponent(proposal.id)}`,
                {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        decision,
                        changes: chosen.map((change) => change.index),
                    }),
                },
            );
            let decided: { index: number; outcome: RecordingChangeOutcome }[] =
                [];
            if (response.ok) {
                ({ decided } = (await response.json()) as {
                    decided: typeof decided;
                });
            } else {
                const { error, details } = await parseApiError(response);
                // None could be decided right now; they all still wait.
                if (details?.retryable !== true) {
                    throw new Error(error || failed);
                }
            }
            const outcomes = new Map(
                decided.map(({ index, outcome }) => [index, outcome]),
            );
            setProposal((current) => ({
                ...current,
                changes: current.changes.map((change) => {
                    const outcome = outcomes.get(change.index);
                    return outcome
                        ? {
                              ...change,
                              state: outcome.state,
                              staleReason: outcome.reason ?? null,
                              decidedAt: outcome.at,
                          }
                        : change;
                }),
            }));
            const count = (state: RecordingChangeOutcome["state"]) =>
                decided.filter(({ outcome }) => outcome.state === state).length;
            const applied = count("applied");
            const declined = count("declined");
            const stale = count("stale");
            const waiting = chosen.length - decided.length;
            if (applied > 0) {
                toast.success(
                    i18n(
                        "{count, plural, one {# change applied} other {# changes applied}}.",
                        { count: applied },
                    ),
                );
            }
            if (declined > 0) {
                toast.success(
                    i18n(
                        "{count, plural, one {# change declined} other {# changes declined}}.",
                        { count: declined },
                    ),
                );
            }
            if (stale > 0) {
                toast.warning(
                    i18n(
                        "{count, plural, one {# change was out of date and not applied} other {# changes were out of date and not applied}}.",
                        { count: stale },
                    ),
                );
            }
            if (waiting > 0) {
                toast.warning(
                    i18n(
                        "{count, plural, one {# change still waits} other {# changes still wait}}: it could not be applied now, or something else comes first.",
                        { count: waiting },
                    ),
                );
            }
        } catch (error) {
            toast.error(
                error instanceof Error && error.message
                    ? error.message
                    : failed,
            );
        } finally {
            setBusy(false);
            // Changes decided before a failure show as decided.
            announceLearnReviewsChanged();
            router.refresh();
        }
    }

    const date = format.dateTime(new Date(proposal.createdAt), {
        dateStyle: "medium",
        timeStyle: "short",
    });
    return (
        <article
            ref={card}
            id={`proposal-${proposal.id}`}
            className={`space-y-4 rounded-lg border bg-card p-4 ${focused ? "ring-2 ring-primary/40" : ""}`}
        >
            <header className="space-y-1">
                <h3 className="text-sm font-semibold">{proposal.title}</h3>
                <p className="text-xs text-muted-foreground">
                    {proposal.clientId
                        ? i18n("Proposed by your agent ({client}), {date}", {
                              client: proposal.clientId,
                              date,
                          })
                        : i18n("Proposed by your agent, {date}", { date })}
                </p>
            </header>
            {groupsOf(proposal.changes).map((group) => (
                <Group
                    key={group.key}
                    group={group}
                    proposalId={proposal.id}
                    selected={selected}
                    onToggle={toggle}
                />
            ))}
            {open.length > 0 && (
                <footer className="flex flex-wrap gap-2 border-t pt-3">
                    <Button
                        size="sm"
                        disabled={busy || chosen.length === 0}
                        onClick={() => void decide("apply")}
                    >
                        {i18n("Apply selected ({count, number})", {
                            count: chosen.length,
                        })}
                    </Button>
                    <Button
                        size="sm"
                        variant="outline"
                        disabled={busy || chosen.length === 0}
                        onClick={() => void decide("decline")}
                    >
                        {i18n("Decline selected ({count, number})", {
                            count: chosen.length,
                        })}
                    </Button>
                    {chosen.length < open.length && (
                        <Button
                            size="sm"
                            variant="ghost"
                            disabled={busy}
                            onClick={() =>
                                toggle(
                                    open.map((change) => change.index),
                                    true,
                                )
                            }
                        >
                            {i18n("Select all ({count, number})", {
                                count: open.length,
                            })}
                        </Button>
                    )}
                </footer>
            )}
        </article>
    );
}

function Group({
    group: { kind, folder, changes },
    proposalId,
    selected,
    onToggle,
}: {
    group: ChangeGroup;
    proposalId: string;
    selected: ReadonlySet<number>;
    onToggle: (indexes: readonly number[], on: boolean) => void;
}) {
    const i18n = useExtracted();
    const groupId = useId();
    const open = changes.filter((change) => change.state === "open");
    function title(): string {
        if (kind === "folders") return i18n("Your private folders");
        if (kind === "speakers") return i18n("Who is speaking");
        if (!folder) return i18n("Rename");
        if (kind === "organization") {
            return folder.path
                ? i18n("Into the Organization: {folder}", {
                      folder: folder.path.join(" / "),
                  })
                : i18n(
                      "Into a folder of the Organization that no longer exists",
                  );
        }
        return folder.path
            ? i18n("Into {folder}", { folder: folder.path.join(" / ") })
            : i18n("Into a folder that no longer exists");
    }
    const restricted =
        changes.find(isOrganizationFilingView)?.restricted === true;
    const Mark = restricted ? FolderLock : Users;
    const notes = folder
        ? [
              folder.isNew && i18n("The folder will be created."),
              folder.exported &&
                  i18n("Recordings in this folder are exported from the app."),
          ].filter((note) => note !== false)
        : [];
    return (
        <section className="space-y-2">
            <div id={groupId}>
                <h4 className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                    {kind === "organization" && (
                        <Mark
                            aria-hidden
                            className={`size-3.5 shrink-0 ${restricted ? "text-restricted" : "text-organization"}`}
                        />
                    )}
                    {title()}
                </h4>
                {open.length > 0 && notes.length > 0 && (
                    <p className="text-xs">{notes.join(" ")}</p>
                )}
            </div>
            <ul
                className={`divide-y rounded-md border ${kind === "organization" ? "border-organization/40" : ""}`}
            >
                {changes.map((change) => {
                    const row: RowProps = {
                        inputId: `recording-change-${proposalId}-${change.index}`,
                        describedBy: groupId,
                        checked: selected.has(change.index),
                        onToggle: (on) => onToggle([change.index], on),
                    };
                    if (isFolderChangeView(change)) {
                        return (
                            <FolderRow
                                key={change.index}
                                {...row}
                                change={change}
                            />
                        );
                    }
                    if (isSpeakerChangeView(change)) {
                        return (
                            <SpeakerRow
                                key={change.index}
                                {...row}
                                change={change}
                            />
                        );
                    }
                    if (isOrganizationFilingView(change)) {
                        return (
                            <OrganizationRow
                                key={change.index}
                                {...row}
                                change={change}
                            />
                        );
                    }
                    return (
                        <ItemRow key={change.index} {...row} change={change} />
                    );
                })}
            </ul>
        </section>
    );
}

interface RowProps {
    inputId: string;
    /** The heading that says where the change leads. */
    describedBy: string;
    checked: boolean;
    onToggle: (on: boolean) => void;
}

function ItemRow({ change, ...row }: RowProps & { change: ItemChangeView }) {
    const i18n = useExtracted();
    const format = useFormatter();
    const { recording } = change;
    const open = change.state === "open";
    const facts = [
        recording.recordedAt &&
            format.dateTime(new Date(recording.recordedAt), {
                dateStyle: "medium",
                timeStyle: "short",
            }),
        recording.durationMs !== null && formatDurationMs(recording.durationMs),
        change.op === "move" &&
            change.from &&
            (open
                ? i18n("now in {folder}", { folder: change.from.join(" / ") })
                : i18n("from {folder}", { folder: change.from.join(" / ") })),
    ].filter(Boolean);
    const notes = open
        ? [
              change.startsProcessing &&
                  i18n("Filing it may start its processing."),
              change.op === "rename" &&
                  recording.titledByPerson &&
                  i18n("You wrote the present title."),
              change.op === "rename" &&
                  recording.inOrganization &&
                  i18n("The Organization will see the new title."),
              change.op === "rename" &&
                  recording.sharedWithPeople &&
                  i18n("People you share it with will see the new title."),
          ].filter((note) => note !== false)
        : [];
    function staleText(): string {
        switch (change.staleReason) {
            case "conflict":
                return i18n(
                    "Not applied: the folder was deleted or shared, or the recording cannot be changed now.",
                );
            case "gone":
                return i18n(
                    "Not applied: the recording or its transcript was deleted.",
                );
            default:
                return i18n(
                    "Not applied: the recording was moved or renamed since the proposal.",
                );
        }
    }
    return (
        <ChangeRow
            {...row}
            change={change}
            title={recording.title ?? i18n("A deleted recording")}
            newTitle={open ? change.newTitle : null}
            facts={
                <>
                    {facts.join(", ")}
                    {recording.title !== null && (
                        <>
                            {facts.length > 0 && ", "}
                            <Link
                                href={itemDetailHref(recording.id, {
                                    view: "private",
                                })}
                                className="text-primary hover:underline"
                            >
                                {i18n("open")}
                            </Link>
                        </>
                    )}
                </>
            }
            notes={notes}
            staleText={staleText()}
        />
    );
}

function OrganizationRow({
    change,
    ...row
}: RowProps & { change: OrganizationFilingView }) {
    const i18n = useExtracted();
    const format = useFormatter();
    const problemMessage = useShareProblemMessage();
    const { recording, gains, members, problems } = change;
    const open = change.state === "open";
    const facts = [
        recording.recordedAt &&
            format.dateTime(new Date(recording.recordedAt), {
                dateStyle: "medium",
                timeStyle: "short",
            }),
        recording.durationMs !== null && formatDurationMs(recording.durationMs),
        change.from &&
            change.from.length > 0 &&
            (open
                ? i18n("now in {folder}", { folder: change.from.join(" / ") })
                : i18n("from {folder}", { folder: change.from.join(" / ") })),
    ].filter(Boolean);
    function access(): string {
        switch (gains) {
            case "everyone":
                return i18n(
                    "Everyone in the Organization will be able to open it.",
                );
            case "members":
                return members.length > 0
                    ? i18n(
                          "{people} and the Organization's curators will be able to open it.",
                          { people: format.list(members, { type: "unit" }) },
                      )
                    : i18n(
                          "The Organization's curators will be able to open it.",
                      );
            case "nobody_new":
                return i18n(
                    "Everyone in the Organization can open it already.",
                );
            default:
                return i18n(
                    "It cannot be filed there now: the folder changed since the proposal, or you may no longer file into it.",
                );
        }
    }
    function shownNotes(): string[] {
        if (recording.title === null) return [];
        if (!open) {
            return change.waitsToBeShared
                ? [
                      i18n(
                          "It waits to be shared until its processing and your review are done.",
                      ),
                  ]
                : [];
        }
        return [
            gains === "everyone" &&
                i18n(
                    "The people named in it and what was learned from it go into the Organization's Almanac. The people stay there even if you take the recording out later.",
                ),
            change.deletedInTime &&
                i18n(
                    "While it is there, the Organization's retention rules delete what is old.",
                ),
            gains === "members" &&
                i18n(
                    "They can open it at once, also when its speakers are unnamed or its review is unfinished. So will whoever is added to the folder later.",
                ),
            change.startsProcessing &&
                i18n("Filing it may start its processing."),
            problems === null &&
                i18n(
                    "It is shared only once its speakers are named and its review is finished.",
                ),
            gains === "everyone" &&
                problems?.length === 0 &&
                i18n(
                    "If the folder has it processed first, it is shared once that and your review are done.",
                ),
            problems && problems.length > 0 && i18n("It cannot be shared yet."),
            ...(problems ?? []).map(problemMessage),
        ].filter((note) => typeof note === "string");
    }
    function staleText(): string {
        switch (change.staleReason) {
            case "conflict":
                return i18n(
                    "Not applied: the folder was deleted, or you may no longer file into it.",
                );
            case "gone":
                return i18n(
                    "Not applied: the recording or its transcript was deleted.",
                );
            default:
                return i18n(
                    "Not applied: the recording is elsewhere in the Organization by now, or other people can open the folder than when it was proposed.",
                );
        }
    }
    return (
        <ChangeRow
            {...row}
            change={change}
            title={recording.title ?? i18n("A deleted recording")}
            newTitle={null}
            facts={
                <>
                    {facts.join(", ")}
                    {recording.title !== null && (
                        <>
                            {facts.length > 0 && ", "}
                            <Link
                                href={itemDetailHref(recording.id, {
                                    view: "private",
                                })}
                                className="text-primary hover:underline"
                            >
                                {i18n("open")}
                            </Link>
                        </>
                    )}
                </>
            }
            quote={
                open &&
                recording.title !== null && (
                    <p
                        className={`text-xs font-medium ${gains === "members" ? "text-restricted" : "text-organization"}`}
                    >
                        {access()}
                    </p>
                )
            }
            notes={shownNotes()}
            staleText={staleText()}
        />
    );
}

function SpeakerRow({
    change,
    ...row
}: RowProps & { change: SpeakerChangeView }) {
    const i18n = useExtracted();
    const format = useFormatter();
    const speakerLabel = useSpeakerLabel();
    const { recording, speaker, person, quote } = change;
    const open = change.state === "open";
    const recordedAt =
        recording.recordedAt &&
        format.dateTime(new Date(recording.recordedAt), {
            dateStyle: "medium",
            timeStyle: "short",
        });
    function shownNotes(): string[] {
        if (!open) return [];
        const { name } = person;
        if (name === null) {
            return [i18n("The person is no longer in the Almanac.")];
        }
        return [
            speaker.name &&
                i18n("A person already confirmed {name} here.", {
                    name: speaker.name,
                }),
            speaker.markedUnknown &&
                i18n("A person already answered that nobody knows them."),
            person.isNew &&
                (recording.inOrganization
                    ? i18n(
                          "{name} will be added to the Organization's Almanac, unless somebody of that name is there.",
                          { name },
                      )
                    : i18n(
                          "{name} will be added to your Almanac, unless somebody of that name is there.",
                          { name },
                      )),
            recording.inOrganization &&
                i18n("The Organization will see the name in the transcript."),
            recording.sharedWithPeople &&
                i18n(
                    "People you share it with will see the name in the transcript.",
                ),
            change.waitsToBeShared &&
                i18n(
                    "The recording waits to be shared with the Organization until its speakers are named. This may let everyone there open it.",
                ),
        ].filter((note) => typeof note === "string");
    }
    function staleText(): string {
        switch (change.staleReason) {
            case "conflict":
                return i18n(
                    "Not applied: this person cannot be named in the recording now, or several people have that name.",
                );
            case "gone":
                return i18n(
                    "Not applied: the recording, its transcript or the person was deleted.",
                );
            default:
                return i18n(
                    "Not applied: the transcript, or the answer about this speaker, changed since the proposal.",
                );
        }
    }
    return (
        <ChangeRow
            {...row}
            change={change}
            title={speaker.name ?? speakerLabel(speaker.label)}
            newTitle={person.name}
            facts={
                <>
                    {[
                        recording.title ?? i18n("A deleted recording"),
                        recordedAt,
                    ]
                        .filter(Boolean)
                        .join(", ")}
                    {recording.title !== null && (
                        <>
                            {", "}
                            <Link
                                href={itemDetailHref(recording.id, {
                                    view: "private",
                                })}
                                className="text-primary hover:underline"
                            >
                                {i18n("open")}
                            </Link>
                        </>
                    )}
                </>
            }
            quote={
                quote && (
                    <blockquote className="border-l-2 pl-2 text-xs">
                        <p>{quote.text}</p>
                        <footer className="text-muted-foreground">
                            {quote.label ? speakerLabel(quote.label) : null}
                            {quote.startMs !== null && (
                                <>
                                    {quote.label && ", "}
                                    {recording.title === null ? (
                                        formatDurationMs(quote.startMs)
                                    ) : (
                                        <Link
                                            href={itemDetailHref(recording.id, {
                                                view: "private",
                                                playFrom: quote.startMs,
                                            })}
                                            className="text-primary hover:underline"
                                        >
                                            {i18n("play from {time}", {
                                                time: formatDurationMs(
                                                    quote.startMs,
                                                ),
                                            })}
                                        </Link>
                                    )}
                                </>
                            )}
                        </footer>
                    </blockquote>
                )
            }
            notes={shownNotes()}
            staleText={staleText()}
        />
    );
}

function FolderRow({
    change,
    ...row
}: RowProps & { change: FolderChangeView }) {
    const i18n = useExtracted();
    const { op, subject, folder } = change;
    const open = change.state === "open";
    const path = open ? subject.path : null;
    const above = path?.slice(0, -1) ?? [];
    function action(): string {
        if (op === "delete_folder") return i18n("Delete the folder");
        if (op === "rename_folder") {
            return open
                ? i18n("Rename the folder")
                : i18n("Rename the folder to {name}", {
                      name: change.newName ?? "",
                  });
        }
        if (!folder?.path) {
            return i18n("Move into a folder that no longer exists");
        }
        return folder.path.length > 0
            ? i18n("Move into {folder}", { folder: folder.path.join(" / ") })
            : i18n("Move to the top of your private folders");
    }
    function shownNotes(): string[] {
        if (!open) return [];
        if (!subject.path) return [i18n("The folder no longer exists.")];
        return [
            op === "delete_folder" &&
                (subject.inUse
                    ? i18n(
                          "Something is in the folder or uses it now, so it cannot be deleted yet. First apply the changes that move it out.",
                      )
                    : i18n("The folder is empty.")),
            op === "delete_folder" &&
                i18n(
                    "Its e-mail address stops working for good. This cannot be undone.",
                ),
            op === "rename_folder" &&
                subject.sharedWithPeople &&
                i18n("People you share it with may see the new name."),
            op === "rename_folder" &&
                subject.exported &&
                i18n("It is exported: its copies move to the new name."),
            op === "move_folder" &&
                i18n(
                    "Everything in it moves along. Processing settings of the new place apply to what is filed in it later, unless it has its own.",
                ),
            folder?.isNew && i18n("The folder will be created."),
            change.startsExport &&
                i18n(
                    "It goes into an exported folder, so what is in it is copied out of the app.",
                ),
            change.endsExport &&
                i18n(
                    "It leaves an exported folder, so that export stops covering it.",
                ),
            op === "move_folder" &&
                subject.exported &&
                !change.startsExport &&
                !change.endsExport &&
                i18n("It is exported: its copies move along."),
        ].filter((note) => typeof note === "string");
    }
    function staleText(): string {
        switch (change.staleReason) {
            case "conflict":
                return i18n(
                    "Not applied: the folder it goes into was deleted or shared, or has a folder of that name.",
                );
            case "gone":
                return i18n("Not applied: the folder was deleted.");
            case "not_empty":
                return i18n(
                    "Not applied: something was in the folder or used it.",
                );
            default:
                return i18n(
                    "Not applied: the folder was moved or renamed since the proposal.",
                );
        }
    }
    return (
        <ChangeRow
            {...row}
            change={change}
            title={subject.name}
            newTitle={open ? change.newName : null}
            facts={[
                action(),
                above.length > 0 &&
                    i18n("now in {folder}", { folder: above.join(" / ") }),
            ]
                .filter(Boolean)
                .join(", ")}
            notes={shownNotes()}
            staleText={staleText()}
        />
    );
}

function ChangeRow({
    inputId,
    describedBy,
    checked,
    onToggle,
    change,
    title,
    newTitle,
    facts,
    quote,
    notes,
    staleText,
}: RowProps & {
    change: RecordingChangeView;
    title: string;
    /** What it would be called, or was once the change was applied. */
    newTitle: string | null;
    facts: ReactNode;
    /** The words of the recording the change rests on, or who can open it then. */
    quote?: ReactNode;
    notes: string[];
    /** Why it was not applied, when it was not. */
    staleText: string;
}) {
    const i18n = useExtracted();
    const format = useFormatter();
    const open = change.state === "open";

    function decision(): string {
        const date = change.decidedAt
            ? format.dateTime(new Date(change.decidedAt), {
                  dateStyle: "medium",
              })
            : "";
        if (change.state === "applied")
            return i18n("Applied, {date}", { date });
        if (change.state === "declined") {
            return i18n("Declined, {date}", { date });
        }
        return change.staleReason === "restored"
            ? i18n("Not applied: it came back from a backup undecided.")
            : staleText;
    }

    return (
        <li className="flex gap-3 px-3 py-2 text-sm">
            {open ? (
                <input
                    id={inputId}
                    type="checkbox"
                    className="mt-1 size-4 shrink-0 accent-primary"
                    aria-describedby={`${describedBy} ${inputId}-facts`}
                    checked={checked}
                    onChange={(event) => onToggle(event.target.checked)}
                />
            ) : (
                <span className="mt-1 size-4 shrink-0" />
            )}
            <div className="min-w-0 flex-1 space-y-0.5">
                <label
                    htmlFor={open ? inputId : undefined}
                    className="flex flex-wrap items-center gap-x-1.5 break-words"
                >
                    <span className={newTitle ? "" : "font-medium"}>
                        {title}
                    </span>
                    {newTitle && (
                        <>
                            <ArrowRight
                                className="size-3.5 shrink-0 text-muted-foreground"
                                aria-label={i18n("becomes")}
                            />
                            <span className="font-medium">{newTitle}</span>
                        </>
                    )}
                </label>
                <div id={`${inputId}-facts`}>
                    <p className="text-xs text-muted-foreground">{facts}</p>
                    {quote}
                    {notes.length > 0 && (
                        <p className="text-xs">{notes.join(" ")}</p>
                    )}
                    {change.reason && (
                        <p className="text-xs">
                            {i18n("Agent's reason: {reason}", {
                                reason: change.reason,
                            })}
                        </p>
                    )}
                    {!open && (
                        <p className="text-xs text-muted-foreground">
                            {decision()}
                            {change.decidedVia && change.state !== "stale" && (
                                <>
                                    {" "}
                                    {i18n("Through an agent ({client}).", {
                                        client: change.decidedVia,
                                    })}
                                </>
                            )}
                        </p>
                    )}
                </div>
            </div>
        </li>
    );
}
