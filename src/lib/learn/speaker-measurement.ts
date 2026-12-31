import { z } from "zod";
import { speakerKey } from "@/lib/knowledge/speaker-label-rules";
import { stemmingLanguage } from "@/lib/knowledge/stemming";
import { detectLanguage } from "@/lib/knowledge/stemming/detect-language";
import { speakerExclusions } from "@/lib/learn/speaker-candidates";
import type { SpeakerMeasurementArchive } from "@/lib/learn/speaker-measurement-archive";
import { SpeakerMeasurementInputError } from "@/lib/learn/speaker-measurement-errors";

type Run = SpeakerMeasurementArchive["runs"][number];
type Item = SpeakerMeasurementArchive["items"][number];
type NewRecord = SpeakerMeasurementArchive["newRecords"][number];
type Person = SpeakerMeasurementArchive["people"][number];
type Attribution = SpeakerMeasurementArchive["attributions"][number];
type Skipped = Exclude<
    NonNullable<Item["outcome"]>,
    "applied" | "answered_since"
>;
type Truth =
    | { kind: "person"; id: string }
    | { kind: "newPerson" | "unknown" | "noAnswer" | "unresolvedRef" };
type RankBucket = keyof ReturnType<typeof truthCounts>["rank"];
type Group = {
    label: string;
    items: Item[];
    recorder: Item | undefined;
    rankBucket: RankBucket;
};
type Exclusions = ReturnType<typeof speakerExclusions>;
type RankingPerson = { name: string; aliases: string[] };

const definitions = {
    window: "Run creation time, inclusive since and exclusive until. The default start is the first run with a stored candidates array. With no array and no explicit start, the window has no lower bound.",
    archives:
        "Each scope and account uses its newest full backup. Published-only Organization backups are excluded. The report counts older snapshots and copies of duplicate run IDs ignored across accounts or scopes. The newest archive wins a cross-archive run collision. Tied snapshots use the first supplied copy.",
    archiveFormat:
        "Measurement requires a scoped backup in format 2.5 or later with speaker review outcomes. Diagnostics identify a backup by argument position and known scope.",
    runs: "Decided metrics use finished runs. Defaults with no outcome count as open in ready and finished runs.",
    recorder:
        "Precision is kept / (kept + changed + cleared), or null when the denominator is zero. Explicit rejection or unknown clears a default. Selecting a different person after resolving merges or entering a new name changes it. Applied defaults are split into untouched and explicit. Other outcomes are skips by code.",
    answeredSince:
        "An answered-since default uses human attributions from its home backup. The recorder on that label keeps it. Another person changes it. Explicit unknown clears it. With no answer on that label, the recorder on another label of the same transcript changes it. The remaining cases are unresolved and outside precision.",
    changedAfterReview:
        "A kept default counts as changed after the review if the current human attribution gives another person, unknown, or no answer.",
    reviewAnswer:
        "One answer per speaker label per finished review, taken from the applied item. A chosen display name counts as new. A new-record reference takes its answer from the matching applied person proposal. A link to an existing person uses that identity, and a created record counts as new. References without either result count as unresolved.",
    finalAttribution:
        "One current human answer per view, transcript and speaker label, using the home backup and shortlist of that view's latest in-window finished review for that label. A label reviewed in both views counts once in each; combined adds both. Confirmed user, calendar and Meet attributions qualify. An explicit unknown counts as unknown.",
    rank: "Top 1, top 3 and top 8 are cumulative positions in stored order. Absent includes missing and empty lists. Exports drop people who are no longer live, which can raise ranks. Merge chains are resolved. A shortlist hit establishes eligibility. Otherwise a truth person's record created after the run started counts as new, using run creation time when the start is missing. New people, unknown, no answer, missing people and unresolved references are outside the eligible count.",
    rankBuckets:
        "Recorder groups contain a pre-ticked recorder proposal. Of the remaining groups, proposed groups contain a person or new-record proposal. All other groups are optional.",
    exclusions:
        "Evaluated groups have an eligible truth person and a label in the archived Czech transcript at the revision the run ranked. Among those groups, an exclusion fired if it removed at least one live person in scope for the label. Each exclusion block counts finished runs skipped for a revision mismatch once.",
    exclusionInputs:
        "Language comes from the recording's confirmed language, then the transcript's detected language, then detection on the turns. Replay uses archived turns, names and aliases. The live set includes unmerged people with records created by the run start or with unknown creation times. The run creation time is the cutoff when the start is missing. The run-level mismatch count covers all in-window statuses.",
    organizationArchive:
        "Organization runs use only their home Organization backup for people, aliases and attributions. Private runs use only their home personal backup for attributions and supplement home people and aliases when a full backup from one Organization account is available. The full backup supplies the record when both backups name the same Organization person. Without that supplement, private runs see only referenced Organization people, so first names can look more unique and exclusions can fire more often. A full Organization account backup is needed for Organization numbers.",
};

function rankCounts() {
    return {
        eligible: 0,
        top1: 0,
        top3: 0,
        top8: 0,
        absent: 0,
        newPerson: 0,
        unknown: 0,
        noAnswer: 0,
        missingPerson: 0,
        unresolvedRef: 0,
    };
}

function truthCounts() {
    return {
        rank: {
            recorder: rankCounts(),
            proposed: rankCounts(),
            optional: rankCounts(),
        },
        exclusions: {
            revisionMismatchRuns: 0,
            evaluated: 0,
            addressFired: 0,
            addressRemovedTruth: 0,
            genderFired: 0,
            genderRemovedTruth: 0,
        },
    };
}

function scopeCounts() {
    return {
        runs: {
            queued: 0,
            running: 0,
            ready: 0,
            finished: 0,
            failed: 0,
            superseded: 0,
            cancelled: 0,
        } satisfies Record<Run["status"], number>,
        transcriptRevisionMismatches: 0,
        missingTranscripts: 0,
        recorder: {
            kept: 0,
            changed: 0,
            cleared: 0,
            unresolved: 0,
            open: 0,
            appliedUntouched: 0,
            appliedExplicit: 0,
            answeredSince: { kept: 0, changed: 0, cleared: 0, unresolved: 0 },
            skipped: {
                rejected: 0,
                not_now: 0,
                nobody_chosen: 0,
                speaker_not_named: 0,
                known_elsewhere: 0,
                already_exists: 0,
                changed: 0,
                no_longer_fits: 0,
                rejected_by_curator: 0,
                rejected_here: 0,
                record_not_added: 0,
            } satisfies Record<Skipped, number>,
            changedAfterReview: 0,
            precision: null as number | null,
        },
        reviewAnswer: truthCounts(),
        finalAttribution: truthCounts(),
    };
}

function groupItems(items: readonly Item[]): Group[] {
    const groups = new Map<string, Item[]>();
    for (const item of items) {
        const label = speakerKey(item.payload.label);
        const group = groups.get(label) ?? [];
        group.push(item);
        groups.set(label, group);
    }
    return [...groups].map(([label, items]) => {
        const recorder = items.find(
            ({ preTicked, payload }) => preTicked && payload.recorder,
        );
        return {
            label,
            items,
            recorder,
            rankBucket: rankBucketOf(items, recorder),
        };
    });
}

function rankBucketOf(
    items: readonly Item[],
    recorder: Item | undefined,
): RankBucket {
    if (recorder) return "recorder";
    if (items.some(({ payload }) => payload.personId || payload.newRef))
        return "proposed";
    return "optional";
}

function resolvePerson(people: ReadonlyMap<string, Person>, id: string) {
    const seen = new Set<string>();
    let current = id;
    for (;;) {
        if (seen.has(current)) return undefined;
        const next = people.get(current)?.mergedIntoId;
        if (!next) return current;
        seen.add(current);
        current = next;
    }
}

function humanAttribution(row: Attribution) {
    return (
        row.status === "confirmed" &&
        (row.source === "user" ||
            row.source === "calendar" ||
            row.source === "meet")
    );
}

function finalAnswer(row: Attribution | undefined): Truth {
    if (!row || !humanAttribution(row)) return { kind: "noAnswer" };
    if (row.markedUnknown) return { kind: "unknown" };
    return row.personId
        ? { kind: "person", id: row.personId }
        : { kind: "noAnswer" };
}

function reviewAnswer(
    group: Group,
    refs: ReadonlyMap<string, Truth> | undefined,
): Truth {
    const item = group.items.find(({ outcome }) => outcome === "applied");
    if (!item) return { kind: "noAnswer" };
    const { choice, payload } = item;
    if (choice && "unknown" in choice) return { kind: "unknown" };
    if (choice && "personId" in choice)
        return { kind: "person", id: choice.personId };
    if (choice && "displayName" in choice) return { kind: "newPerson" };
    if (payload.personId) return { kind: "person", id: payload.personId };
    if (payload.newRef)
        return refs?.get(payload.newRef) ?? { kind: "unresolvedRef" };
    return { kind: "noAnswer" };
}

function recordAnswer(record: NewRecord): Truth | undefined {
    if (record.outcome !== "applied" || record.payload.kind !== "person")
        return undefined;
    const { choice } = record;
    if (choice && "personId" in choice)
        return { kind: "person", id: choice.personId };
    if (!choice || "name" in choice) return { kind: "newPerson" };
}

function countRecorder(
    counts: ReturnType<typeof scopeCounts>["recorder"],
    item: Item,
    status: Run["status"],
    final: Truth,
    confirmedLabels: ReadonlyMap<string, ReadonlySet<string>> | undefined,
    identity: (id: string) => string,
) {
    const { choice, decision, outcome, payload } = item;
    if (outcome === null && (status === "ready" || status === "finished"))
        counts.open++;
    if (status !== "finished" || outcome === null) return;
    const proposal =
        payload.personId === null ? null : identity(payload.personId);
    const samePerson =
        final.kind === "person" && identity(final.id) === proposal;

    if (decision === "rejected" || (choice && "unknown" in choice)) {
        counts.cleared++;
    } else if (
        choice &&
        ("displayName" in choice ||
            ("personId" in choice && identity(choice.personId) !== proposal))
    ) {
        counts.changed++;
    } else if (outcome === "applied") {
        counts.kept++;
        if (decision === null) counts.appliedUntouched++;
        else counts.appliedExplicit++;
        if (!samePerson) counts.changedAfterReview++;
    } else if (outcome === "answered_since") {
        const labels =
            proposal === null ? undefined : confirmedLabels?.get(proposal);
        const placedElsewhere =
            final.kind === "noAnswer" &&
            labels !== undefined &&
            (labels.size > 1 || !labels.has(speakerKey(payload.label)));
        const resolution = answeredSinceResolution(
            samePerson,
            final,
            placedElsewhere,
        );
        counts[resolution]++;
        counts.answeredSince[resolution]++;
    } else {
        counts.skipped[outcome]++;
    }
}

function answeredSinceResolution(
    samePerson: boolean,
    final: Truth,
    placedElsewhere: boolean,
): "kept" | "changed" | "cleared" | "unresolved" {
    if (samePerson) return "kept";
    if (final.kind === "person" || placedElsewhere) return "changed";
    if (final.kind === "unknown") return "cleared";
    return "unresolved";
}

function countTruth(
    counts: ReturnType<typeof truthCounts>,
    group: Group,
    truth: Truth,
    people: ReadonlyMap<string, Person>,
    resolve: (id: string) => string | undefined,
    exclusion: ReturnType<Exclusions["get"]>,
    frameTime: number,
) {
    const rank = counts.rank[group.rankBucket];
    if (truth.kind !== "person") {
        rank[truth.kind]++;
        return;
    }
    const truthId = resolve(truth.id);
    if (truthId === undefined) {
        rank.missingPerson++;
        return;
    }
    const candidates =
        group.items.find(({ payload }) => payload.candidates !== undefined)
            ?.payload.candidates ?? [];
    const index = candidates.findIndex(
        ({ personId }) => resolve(personId) === truthId,
    );
    if (index < 0) {
        const person = people.get(truthId);
        if (!person) {
            rank.missingPerson++;
            return;
        }
        if (!existedAt(person.createdAt, frameTime)) {
            rank.newPerson++;
            return;
        }
        rank.absent++;
    } else {
        if (index === 0) rank.top1++;
        if (index < 3) rank.top3++;
        if (index < 8) rank.top8++;
    }
    rank.eligible++;
    if (!exclusion) return;
    counts.exclusions.evaluated++;
    if (exclusion.address.size > 0) counts.exclusions.addressFired++;
    if (exclusion.gender.size > 0) counts.exclusions.genderFired++;
    if (exclusion.address.has(truthId)) counts.exclusions.addressRemovedTruth++;
    if (exclusion.gender.has(truthId)) counts.exclusions.genderRemovedTruth++;
}

const date = z.union([z.iso.date(), z.iso.datetime({ offset: true })]);
function windowBound(value: string | undefined, flag: string) {
    if (value === undefined) return null;
    if (!date.safeParse(value).success)
        throw new SpeakerMeasurementInputError(
            `${flag} requires an ISO date or timestamp.`,
        );
    return new Date(value).toISOString();
}

function time(value: string) {
    return Date.parse(value);
}

function existedAt(createdAt: string | undefined, frameTime: number) {
    return createdAt === undefined || time(createdAt) <= frameTime;
}

function prepareArchive(
    home: SpeakerMeasurementArchive,
    organization: SpeakerMeasurementArchive | undefined,
) {
    const people = new Map<string, Person>();
    const aliases = new Map<string, Set<string>>();
    for (const archive of organization ? [home, organization] : [home]) {
        for (const person of archive.people) {
            if (archive.scope === "organization" && !person.organization)
                continue;
            const createdAt =
                person.createdAt ?? people.get(person.id)?.createdAt;
            people.set(person.id, { ...person, createdAt });
        }
        for (const alias of archive.aliases) {
            if (alias.kind !== "alias" || !alias.personId) continue;
            const names = aliases.get(alias.personId) ?? new Set<string>();
            names.add(alias.text);
            aliases.set(alias.personId, names);
        }
    }
    const rankingPeople = new Map<string, RankingPerson>();
    for (const person of people.values()) {
        if (!person.mergedIntoId)
            rankingPeople.set(person.id, {
                name: person.displayName,
                aliases: [...(aliases.get(person.id) ?? [])],
            });
    }
    const resolve = (id: string) => resolvePerson(people, id);
    const identity = (id: string) => resolve(id) ?? id;
    const attributions = new Map<string, Map<string, Attribution>>();
    const confirmedLabels = new Map<string, Map<string, Set<string>>>();
    for (const row of home.attributions) {
        const label = speakerKey(row.label);
        const human = humanAttribution(row);
        if (human && row.personId && !row.markedUnknown) {
            const person = identity(row.personId);
            const byPerson =
                confirmedLabels.get(row.transcriptionId) ??
                new Map<string, Set<string>>();
            const labels = byPerson.get(person) ?? new Set<string>();
            labels.add(label);
            byPerson.set(person, labels);
            confirmedLabels.set(row.transcriptionId, byPerson);
        }
        const byLabel =
            attributions.get(row.transcriptionId) ??
            new Map<string, Attribution>();
        const previous = byLabel.get(label);
        if (
            !previous ||
            Number(human) > Number(humanAttribution(previous)) ||
            (human === humanAttribution(previous) && row.label === label)
        ) {
            byLabel.set(label, row);
        }
        attributions.set(row.transcriptionId, byLabel);
    }
    const transcripts = new Map(
        home.transcripts.map((transcript) => [transcript.id, transcript]),
    );
    const itemsByRun = new Map<string, Item[]>();
    for (const item of home.items) {
        const items = itemsByRun.get(item.runId) ?? [];
        items.push(item);
        itemsByRun.set(item.runId, items);
    }
    const refsByRun = new Map<string, Map<string, Truth>>();
    for (const item of home.newRecords) {
        const answer = recordAnswer(item);
        if (!answer) continue;
        const refs = refsByRun.get(item.runId) ?? new Map<string, Truth>();
        refs.set(item.payload.ref, answer);
        refsByRun.set(item.runId, refs);
    }
    return {
        people,
        rankingPeople,
        attributions,
        confirmedLabels,
        transcripts,
        itemsByRun,
        refsByRun,
        resolve,
        identity,
    };
}

function collectArchives(archives: readonly SpeakerMeasurementArchive[]) {
    const snapshots = new Map<string, SpeakerMeasurementArchive>();
    const counts = {
        olderSnapshotsIgnored: 0,
        duplicateRunsIgnored: 0,
        publishedOnlyOrganizationArchivesIgnored: 0,
        fullOrganizationArchives: 0,
    };
    for (const archive of [...archives].sort(
        (a, b) => time(b.createdAt) - time(a.createdAt),
    )) {
        if (archive.publishedOnly) {
            counts.publishedOnlyOrganizationArchivesIgnored++;
            continue;
        }
        const key = JSON.stringify([archive.scope, archive.userId]);
        if (snapshots.has(key)) {
            counts.olderSnapshotsIgnored++;
            continue;
        }
        snapshots.set(key, archive);
    }
    const organizations = [...snapshots.values()].filter(
        ({ scope }) => scope === "organization",
    );
    counts.fullOrganizationArchives = organizations.length;
    const organization =
        organizations.length === 1 ? organizations[0] : undefined;
    const runs = new Map<
        string,
        { run: Run; groups: Group[]; home: ReturnType<typeof prepareArchive> }
    >();
    for (const archive of snapshots.values()) {
        if (archive.runs.length === 0) continue;
        const home = prepareArchive(
            archive,
            archive.scope === "personal" ? organization : undefined,
        );
        for (const run of archive.runs) {
            if (runs.has(run.id)) {
                counts.duplicateRunsIgnored++;
                continue;
            }
            runs.set(run.id, {
                run,
                home,
                groups: groupItems(home.itemsByRun.get(run.id) ?? []),
            });
        }
    }
    return { runs, counts };
}

/** Measure Learn from archive snapshots. The result contains only aggregate values and definitions. */
export function measureSpeakerCandidates(
    archives: readonly SpeakerMeasurementArchive[],
    options: { since?: string; until?: string } = {},
) {
    const explicitSince = windowBound(options.since, "--since");
    const until = windowBound(options.until, "--until");
    const { runs, counts: archiveCounts } = collectArchives(archives);
    const ordered = [...runs.values()].sort(
        (a, b) =>
            time(a.run.createdAt) - time(b.run.createdAt) ||
            a.run.id.localeCompare(b.run.id),
    );
    const firstShortlist = ordered.find(({ groups }) =>
        groups.some(({ items }) =>
            items.some(({ payload }) => payload.candidates !== undefined),
        ),
    );
    const since =
        explicitSince ??
        (firstShortlist
            ? new Date(firstShortlist.run.createdAt).toISOString()
            : null);
    const selected = ordered.filter(({ run }) => {
        const created = new Date(run.createdAt).toISOString();
        return (!since || created >= since) && (!until || created < until);
    });
    const latestFinished = new Map<string, Group>();
    const finalKey = (run: Run, label: string) =>
        JSON.stringify([run.view, run.transcriptionId, label]);
    for (const { run, groups } of selected) {
        if (run.status !== "finished") continue;
        for (const group of groups)
            latestFinished.set(finalKey(run, group.label), group);
    }

    const scopes = {
        personal: scopeCounts(),
        organization: scopeCounts(),
        combined: scopeCounts(),
    };

    for (const { run, groups, home } of selected) {
        const personal = run.view === "private";
        const frameTime = time(run.startedAt ?? run.createdAt);
        const totals = [
            personal ? scopes.personal : scopes.organization,
            scopes.combined,
        ];
        const transcript = run.transcriptionId
            ? home.transcripts.get(run.transcriptionId)
            : undefined;
        const mismatch =
            transcript !== undefined &&
            transcript.revision !== run.transcriptRevision;
        for (const counts of totals) {
            counts.runs[run.status]++;
            if (mismatch) {
                counts.transcriptRevisionMismatches++;
                if (run.status === "finished") {
                    counts.reviewAnswer.exclusions.revisionMismatchRuns++;
                    counts.finalAttribution.exclusions.revisionMismatchRuns++;
                }
            }
            if (run.transcriptionId && !transcript) counts.missingTranscripts++;
        }
        const turns =
            run.status === "finished" && groups.length > 0 && !mismatch
                ? transcript?.turns
                : null;
        const language = turns
            ? stemmingLanguage(
                  transcript?.confirmedLanguage ??
                      transcript?.detectedLanguage ??
                      detectLanguage(turns.map(({ text }) => text).join("\n")),
              )
            : null;
        let exclusions: Exclusions | undefined;
        if (turns && language === "cs") {
            const live = new Set<string>();
            for (const id of home.rankingPeople.keys())
                if (existedAt(home.people.get(id)?.createdAt, frameTime))
                    live.add(id);
            exclusions = speakerExclusions(
                { language, turns, people: home.rankingPeople },
                live,
            );
        }
        const byLabel = run.transcriptionId
            ? home.attributions.get(run.transcriptionId)
            : undefined;
        const confirmedLabels = run.transcriptionId
            ? home.confirmedLabels.get(run.transcriptionId)
            : undefined;
        for (const group of groups) {
            const key = finalKey(run, group.label);
            const final = finalAnswer(byLabel?.get(group.label));
            const { recorder } = group;
            const review = reviewAnswer(group, home.refsByRun.get(run.id));
            const exclusion = exclusions?.get(group.label);
            for (const counts of totals) {
                if (recorder)
                    countRecorder(
                        counts.recorder,
                        recorder,
                        run.status,
                        final,
                        confirmedLabels,
                        home.identity,
                    );
                if (run.status !== "finished") continue;
                countTruth(
                    counts.reviewAnswer,
                    group,
                    review,
                    home.people,
                    home.resolve,
                    exclusion,
                    frameTime,
                );
                if (latestFinished.get(key) === group)
                    countTruth(
                        counts.finalAttribution,
                        group,
                        final,
                        home.people,
                        home.resolve,
                        exclusion,
                        frameTime,
                    );
            }
        }
    }
    for (const { recorder } of Object.values(scopes)) {
        const decided = recorder.kept + recorder.changed + recorder.cleared;
        recorder.precision = decided ? recorder.kept / decided : null;
    }
    let sinceSource: "explicit" | "firstStoredShortlist" | "noStoredShortlists";
    if (explicitSince) sinceSource = "explicit";
    else if (firstShortlist) sinceSource = "firstStoredShortlist";
    else sinceSource = "noStoredShortlists";
    return {
        window: { since, until, sinceSource },
        organizationArchiveSupplied: archiveCounts.fullOrganizationArchives > 0,
        archives: archiveCounts,
        ...scopes,
        definitions: { ...definitions },
    };
}
