import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { finished } from "node:stream/promises";
import { ZipArchive } from "archiver";
import unzipper from "unzipper";
import { afterEach, describe, expect, it, vi } from "vitest";
import { measureSpeakerCandidates } from "@/lib/learn/speaker-measurement";
import {
    readSpeakerMeasurementArchive,
    type SpeakerMeasurementArchive,
} from "@/lib/learn/speaker-measurement-archive";
import { runSpeakerMeasurement } from "@/lib/learn/speaker-measurement-cli";

type Run = SpeakerMeasurementArchive["runs"][number];
type Item = SpeakerMeasurementArchive["items"][number];
type NewRecord = SpeakerMeasurementArchive["newRecords"][number];
type Attribution = SpeakerMeasurementArchive["attributions"][number];
const start = "2026-12-08T00:00:00.000Z";
const later = "2026-12-09T00:00:00.000Z";
const runId = "fixture-run-private";
const transcriptId = "fixture-transcript-private";
const recordingId = "fixture-recording-private";
const jitka = "fixture-person-jitka";
const ondrej = "fixture-person-ondrej";
const oldJitka = "fixture-person-original";
const mergedJitka = "fixture-person-merged";
const missing = "fixture-person-missing";
const personName = "Jitka Dvořáková";
const secondName = "Ondřej Kubíček";
const archiveLabel = "fixture-speaker-alpha";
const people = [
    {
        id: jitka,
        displayName: personName,
        mergedIntoId: null,
        organization: false,
        createdAt: start,
    },
    {
        id: ondrej,
        displayName: secondName,
        mergedIntoId: null,
        organization: true,
    },
    {
        id: oldJitka,
        displayName: "Jitka Koubová",
        mergedIntoId: mergedJitka,
        organization: false,
    },
    {
        id: mergedJitka,
        displayName: "Jitka Lišková",
        mergedIntoId: jitka,
        organization: false,
    },
];

function run(overrides: Partial<Run> = {}): Run {
    return {
        id: runId,
        recordingId,
        transcriptionId: transcriptId,
        transcriptRevision: 4,
        view: "private",
        status: "finished",
        createdAt: start,
        startedAt: null,
        ...overrides,
    };
}

function item(
    label: string,
    payload: Partial<Item["payload"]> = {},
    overrides: Partial<Omit<Item, "payload">> = {},
): Item {
    return {
        kind: "speaker",
        runId,
        preTicked: false,
        decision: null,
        choice: null,
        outcome: "applied",
        ...overrides,
        payload: { label, personId: null, ...payload },
    };
}

function recorder(
    label: string,
    overrides: Partial<Omit<Item, "payload">> = {},
) {
    return item(
        label,
        {
            recorder: true,
            personId: oldJitka,
            candidates: [{ personId: jitka }],
        },
        { preTicked: true, ...overrides },
    );
}

function attribution(
    label: string,
    personId: string | null,
    overrides: Partial<Attribution> = {},
): Attribution {
    return {
        transcriptionId: transcriptId,
        label,
        personId,
        status: "confirmed",
        source: "user",
        markedUnknown: false,
        ...overrides,
    };
}

function newRecord(ref: string, overrides: Partial<NewRecord> = {}): NewRecord {
    return {
        kind: "new_record",
        runId,
        outcome: "applied",
        choice: null,
        payload: { ref, kind: "person" },
        ...overrides,
    };
}

function archive(
    overrides: Partial<SpeakerMeasurementArchive> = {},
): SpeakerMeasurementArchive {
    return {
        version: "2.5",
        scope: "personal",
        userId: "fixture-member",
        createdAt: later,
        publishedOnly: false,
        runs: [run()],
        items: [],
        newRecords: [],
        people,
        attributions: [],
        aliases: [],
        transcripts: [],
        ...overrides,
    };
}

describe("Learn speaker measurement", () => {
    it("classifies defaults from decisions, outcomes and current attributions", () => {
        const skipCodes = [
            "rejected",
            "not_now",
            "nobody_chosen",
            "speaker_not_named",
            "known_elsewhere",
            "already_exists",
            "changed",
            "no_longer_fits",
            "rejected_by_curator",
            "rejected_here",
            "record_not_added",
        ] as const;
        const inactive = [
            "queued",
            "running",
            "failed",
            "superseded",
            "cancelled",
        ] as const;
        const data = archive({
            runs: [
                run(),
                run({ id: "open-run", status: "ready" }),
                ...inactive.map((status) => run({ id: status, status })),
            ],
            items: [
                recorder("kept"),
                recorder("explicit", {
                    decision: "accepted",
                    choice: { personId: jitka },
                }),
                recorder("different", {
                    decision: "accepted",
                    choice: { personId: ondrej },
                    outcome: "answered_since",
                }),
                recorder("new", {
                    decision: "accepted",
                    choice: { displayName: "Anna Strakatá" },
                }),
                recorder("quick", { decision: "rejected", outcome: "not_now" }),
                recorder("unknown", {
                    choice: { unknown: true },
                    outcome: "answered_since",
                }),
                recorder("same elsewhere", { outcome: "answered_since" }),
                recorder("different elsewhere", { outcome: "answered_since" }),
                recorder("unknown elsewhere", { outcome: "answered_since" }),
                item(
                    "placed elsewhere",
                    { recorder: true, personId: ondrej },
                    {
                        preTicked: true,
                        outcome: "answered_since",
                    },
                ),
                item(
                    "missing elsewhere",
                    { recorder: true, personId: missing },
                    {
                        preTicked: true,
                        outcome: "answered_since",
                    },
                ),
                recorder("open", {
                    runId: "open-run",
                    outcome: null,
                    decision: "rejected",
                }),
                recorder("finished without outcome", {
                    outcome: null,
                    decision: "rejected",
                }),
                ...inactive.map((status) =>
                    recorder(status, { runId: status, outcome: null }),
                ),
                ...skipCodes.map((outcome) =>
                    recorder(`skipped ${outcome}`, { outcome }),
                ),
                item("unrelated", { personId: ondrej }, { preTicked: true }),
            ],
            attributions: [
                attribution(" kept ", jitka, { source: "meet" }),
                attribution("explicit", null, { markedUnknown: true }),
                attribution("same elsewhere", mergedJitka),
                attribution("different elsewhere", ondrej, {
                    source: "calendar",
                }),
                attribution("unknown elsewhere", null, { markedUnknown: true }),
                attribution("missing elsewhere", missing, { source: "llm" }),
            ],
        });
        const report = measureSpeakerCandidates([data]);
        expect(report.personal.recorder).toEqual({
            kept: 3,
            changed: 4,
            cleared: 3,
            unresolved: 1,
            open: 2,
            appliedUntouched: 1,
            appliedExplicit: 1,
            answeredSince: { kept: 1, changed: 2, cleared: 1, unresolved: 1 },
            skipped: Object.fromEntries(skipCodes.map((code) => [code, 1])),
            changedAfterReview: 1,
            precision: 0.3,
        });
        expect(report.combined.recorder).toEqual(report.personal.recorder);
        expect(report.organization.recorder.precision).toBeNull();
    });

    it("finds another label's legacy recorder confirmation alongside a canonical unknown", () => {
        const legacy = attribution(" A ", jitka);
        const { personal } = measureSpeakerCandidates([
            archive({
                items: [
                    recorder("B", { outcome: "answered_since" }),
                    item("A", {}, { outcome: "not_now" }),
                ],
                attributions: [
                    legacy,
                    attribution("A", null, { markedUnknown: true }),
                ],
            }),
        ]);
        expect(personal.recorder).toMatchObject({
            changed: 1,
            unresolved: 0,
            answeredSince: { changed: 1 },
        });
        expect(personal.finalAttribution.rank.optional.unknown).toBe(1);

        const sameLabel = measureSpeakerCandidates([
            archive({
                items: [recorder("A", { outcome: "answered_since" })],
                attributions: [legacy, attribution("A", null)],
            }),
        ]);
        expect(sameLabel.personal.recorder).toMatchObject({
            changed: 0,
            unresolved: 1,
            answeredSince: { changed: 0, unresolved: 1 },
        });
    });

    it("counts rank buckets in stored order, with normalized labels and both answers", () => {
        const fillers = Array.from({ length: 7 }, (_, index) => ({
            personId: `fixture-filler-${index}`,
        }));
        const atRank = (rank: number) => [
            ...fillers.slice(0, rank - 1),
            { personId: jitka },
        ];
        const data = archive({
            newRecords: [newRecord("fixture-new-ref")],
            items: [
                recorder("top 1", { outcome: "not_now" }),
                item(
                    " top 1 ",
                    { candidates: atRank(1) },
                    { choice: { personId: oldJitka } },
                ),
                item(
                    "top 3",
                    { candidates: atRank(3) },
                    { choice: { personId: mergedJitka } },
                ),
                item(
                    "top 8",
                    { candidates: atRank(8) },
                    { choice: { personId: jitka } },
                ),
                item("no list", { personId: jitka, recorder: true }),
                item(
                    "empty list",
                    { candidates: [] },
                    { choice: { personId: jitka } },
                ),
                item(
                    "replaced",
                    { personId: ondrej, candidates: [{ personId: ondrej }] },
                    { outcome: "not_now" },
                ),
                item(
                    " replaced ",
                    { candidates: [{ personId: ondrej }] },
                    { choice: { personId: jitka } },
                ),
                item("new ref", { newRef: "fixture-new-ref" }),
                item(
                    "new name",
                    {},
                    { choice: { displayName: "Anna Strakatá" } },
                ),
                item("unknown", {}, { choice: { unknown: true } }),
                item("no answer", {}, { outcome: "not_now" }),
                item("missing person", {}, { choice: { personId: missing } }),
            ],
            attributions: [
                attribution("top 1", oldJitka),
                attribution("top 3", jitka, { source: "calendar" }),
                attribution("top 8", jitka, { source: "meet" }),
                attribution("no list", jitka),
                attribution("empty list", jitka),
                attribution("replaced", ondrej),
                attribution("new ref", jitka),
                attribution("new name", jitka, { status: "suggested" }),
                attribution("unknown", null, { markedUnknown: true }),
                attribution("no answer", jitka, { status: "rejected" }),
                attribution("missing person", missing),
            ],
        });
        const { reviewAnswer, finalAttribution } = measureSpeakerCandidates([
            data,
        ]).personal;
        expect(reviewAnswer.rank).toEqual({
            recorder: {
                eligible: 1,
                top1: 1,
                top3: 1,
                top8: 1,
                absent: 0,
                newPerson: 0,
                unknown: 0,
                noAnswer: 0,
                missingPerson: 0,
                unresolvedRef: 0,
            },
            proposed: {
                eligible: 2,
                top1: 0,
                top3: 0,
                top8: 0,
                absent: 2,
                newPerson: 1,
                unknown: 0,
                noAnswer: 0,
                missingPerson: 0,
                unresolvedRef: 0,
            },
            optional: {
                eligible: 3,
                top1: 0,
                top3: 1,
                top8: 2,
                absent: 1,
                newPerson: 1,
                unknown: 1,
                noAnswer: 1,
                missingPerson: 1,
                unresolvedRef: 0,
            },
        });
        expect(finalAttribution.rank).toEqual({
            recorder: {
                eligible: 1,
                top1: 1,
                top3: 1,
                top8: 1,
                absent: 0,
                newPerson: 0,
                unknown: 0,
                noAnswer: 0,
                missingPerson: 0,
                unresolvedRef: 0,
            },
            proposed: {
                eligible: 3,
                top1: 1,
                top3: 1,
                top8: 1,
                absent: 2,
                newPerson: 0,
                unknown: 0,
                noAnswer: 0,
                missingPerson: 0,
                unresolvedRef: 0,
            },
            optional: {
                eligible: 3,
                top1: 0,
                top3: 1,
                top8: 2,
                absent: 1,
                newPerson: 0,
                unknown: 1,
                noAnswer: 2,
                missingPerson: 1,
                unresolvedRef: 0,
            },
        });
    });

    it("uses the first stored array, deduplicates runs and measures final truth once per view", () => {
        const before = "2026-12-07T23:59:59.999Z";
        const until = "2026-12-10";
        const orgId = "fixture-run-organization";
        const statuses = [
            "queued",
            "running",
            "ready",
            "failed",
            "superseded",
            "cancelled",
        ] as const;
        const personal = archive({
            runs: [
                run({ id: "old-run", createdAt: before }),
                run(),
                ...statuses.map((status) =>
                    run({ id: status, status, createdAt: later }),
                ),
                run({ id: "outside-run", createdAt: `${until}T00:00:00.000Z` }),
            ],
            items: [
                item(archiveLabel, {}, { runId: "old-run" }),
                item(
                    archiveLabel,
                    { candidates: [] },
                    { choice: { personId: jitka } },
                ),
                item(archiveLabel, {}, { runId: "ready" }),
            ],
            attributions: [attribution(archiveLabel, ondrej)],
        });
        const organization = archive({
            scope: "organization",
            userId: "fixture-organization",
            runs: [
                run({
                    id: orgId,
                    view: "org",
                    createdAt: later,
                }),
            ],
            items: [
                item(
                    ` ${archiveLabel} `,
                    { personId: ondrej, candidates: [{ personId: ondrej }] },
                    { runId: orgId },
                ),
            ],
            attributions: [attribution(archiveLabel, ondrej)],
        });
        const duplicate = archive({
            userId: "fixture-other-member",
            createdAt: before,
            runs: [run({ status: "ready" })],
        });
        const report = measureSpeakerCandidates(
            [duplicate, personal, organization, personal],
            { until },
        );
        expect(report.window).toEqual({
            since: start,
            until: `${until}T00:00:00.000Z`,
            sinceSource: "firstStoredShortlist",
        });
        expect(report.organizationArchiveSupplied).toBe(true);
        expect(report.archives).toMatchObject({
            duplicateRunsIgnored: 1,
            olderSnapshotsIgnored: 1,
        });
        expect(report.personal.runs).toEqual({
            queued: 1,
            running: 1,
            ready: 1,
            finished: 1,
            failed: 1,
            superseded: 1,
            cancelled: 1,
        });
        expect(report.organization.runs.finished).toBe(1);
        expect(report.combined.runs.finished).toBe(2);
        expect(report.personal.reviewAnswer.rank.optional.absent).toBe(1);
        expect(report.organization.reviewAnswer.rank.proposed.top1).toBe(1);
        expect(report.personal.finalAttribution.rank.optional).toMatchObject({
            eligible: 1,
            absent: 1,
        });
        expect(report.organization.finalAttribution.rank.proposed.top1).toBe(1);
        expect(report.combined.finalAttribution.rank).toMatchObject({
            optional: { eligible: 1, absent: 1 },
            proposed: { eligible: 1, top1: 1 },
        });
        expect(
            measureSpeakerCandidates([personal], { since: "2026-12-07", until })
                .personal.runs.finished,
        ).toBe(2);
        const noShortlists = measureSpeakerCandidates([archive()]);
        expect(noShortlists.window).toEqual({
            since: null,
            until: null,
            sinceSource: "noStoredShortlists",
        });
        expect(noShortlists.organizationArchiveSupplied).toBe(false);
    });

    it("uses the latest full snapshot even when it omits an earlier attribution", () => {
        const latest = archive({ items: [recorder(archiveLabel)] });
        const older = archive({
            createdAt: start,
            items: [recorder(archiveLabel)],
            attributions: [attribution(archiveLabel, jitka)],
        });
        const report = measureSpeakerCandidates([older, latest]);
        expect(report.archives.olderSnapshotsIgnored).toBe(1);
        expect(report.archives.duplicateRunsIgnored).toBe(0);
        expect(report.personal.recorder.changedAfterReview).toBe(1);
        expect(report.personal.finalAttribution.rank.recorder).toMatchObject({
            noAnswer: 1,
            top1: 0,
        });
    });

    it("keeps personal aliases and people within their member's backup", () => {
        const orgRun = run({
            id: "fixture-org-run",
            transcriptionId: "fixture-org-transcript",
            view: "org",
        });
        const transcript = {
            id: transcriptId,
            revision: 4,
            detectedLanguage: "cs",
            confirmedLanguage: null,
            turns: [{ speaker: "nickname", text: "Kubo, můžeš začít?" }],
        };
        const member = archive({
            people: [],
            items: [
                item("nickname", { personId: ondrej }),
                item("org alias", { personId: ondrej }),
            ],
            aliases: [{ personId: ondrej, kind: "alias", text: "Kuba" }],
            attributions: [
                attribution("nickname", ondrej),
                attribution("org alias", ondrej),
            ],
            transcripts: [
                {
                    ...transcript,
                    turns: [
                        ...transcript.turns,
                        { speaker: "org alias", text: "Ondro, můžeš začít?" },
                    ],
                },
            ],
        });
        const organization = archive({
            scope: "organization",
            userId: "fixture-organization",
            runs: [orgRun],
            people: people.filter(({ organization }) => organization),
            items: [
                item("nickname", { personId: ondrej }, { runId: orgRun.id }),
            ],
            aliases: [{ personId: ondrej, kind: "alias", text: "Ondra" }],
            attributions: [
                attribution("nickname", ondrej, {
                    transcriptionId: orgRun.transcriptionId ?? "",
                }),
            ],
            transcripts: [{ ...transcript, id: orgRun.transcriptionId ?? "" }],
        });
        const otherMember = archive({
            userId: "fixture-other-member",
            runs: [],
            people: [
                {
                    id: "fixture-other-person",
                    displayName: "Kuba Rataj",
                    organization: false,
                    mergedIntoId: null,
                },
            ],
        });
        const together = measureSpeakerCandidates(
            [member, organization, otherMember],
            { since: start },
        );
        expect(together.personal.reviewAnswer.exclusions).toMatchObject({
            evaluated: 2,
            addressFired: 2,
            addressRemovedTruth: 2,
        });
        expect(together.organization.reviewAnswer.exclusions).toMatchObject({
            evaluated: 1,
            addressFired: 0,
            addressRemovedTruth: 0,
        });
        expect(
            measureSpeakerCandidates([member, organization], { since: start })
                .organization,
        ).toEqual(together.organization);
    });

    it("uses applied person references and the frame start for both truth sources", () => {
        const startedAt = "2026-12-08T12:00:00.000Z";
        const eva = "fixture-person-eva";
        const alena = "fixture-person-alena";
        const data = archive({
            runs: [run({ startedAt })],
            items: [
                item("linked", {
                    newRef: "linked",
                    candidates: [{ personId: jitka }],
                }),
                item("created", { newRef: "created" }),
                item("missing ref", { newRef: "missing" }),
                item("skipped ref", { newRef: "skipped" }),
                item("between queue and start", { personId: eva }),
                item("after start", {
                    personId: alena,
                    candidates: [{ personId: alena }],
                }),
                item("archived shortlist only", {
                    personId: missing,
                    candidates: [{ personId: missing }],
                }),
            ],
            newRecords: [
                newRecord("linked", { choice: { personId: oldJitka } }),
                newRecord("created", { choice: { name: "Anna Strakatá" } }),
                newRecord("skipped", { outcome: "already_exists" }),
            ],
            attributions: [
                attribution("linked", jitka),
                attribution("between queue and start", eva),
                attribution("after start", alena),
                attribution("archived shortlist only", missing),
            ],
            people: [
                ...people,
                {
                    id: eva,
                    displayName: "Eva Skořepová",
                    organization: false,
                    mergedIntoId: null,
                    createdAt: "2026-12-08T06:00:00.000Z",
                },
                {
                    id: alena,
                    displayName: "Alena Větvová",
                    organization: false,
                    mergedIntoId: null,
                    createdAt: later,
                },
            ],
            transcripts: [
                {
                    id: transcriptId,
                    revision: 4,
                    detectedLanguage: "cs",
                    confirmedLanguage: null,
                    turns: [
                        {
                            speaker: "between queue and start",
                            text: "Evo, můžeš začít?",
                        },
                    ],
                },
            ],
        });
        const { reviewAnswer, finalAttribution } = measureSpeakerCandidates([
            data,
        ]).personal;
        expect(reviewAnswer.rank.proposed).toMatchObject({
            eligible: 4,
            top1: 3,
            absent: 1,
            newPerson: 1,
            unresolvedRef: 2,
        });
        expect(finalAttribution.rank.proposed).toMatchObject({
            eligible: 4,
            top1: 3,
            absent: 1,
            newPerson: 0,
            noAnswer: 3,
        });
        for (const truth of [reviewAnswer, finalAttribution])
            expect(truth.exclusions).toMatchObject({
                evaluated: 1,
                addressRemovedTruth: 1,
            });
    });

    it("replays Czech exclusions with current turns, live aliases and scope-specific people", () => {
        const labels = ["both clues", "personal alias", "no clues"];
        const turns = [
            {
                speaker: " both clues ",
                text: "Ondřeji, můžeš začít? Byla jsem doma a chtěla jsem odejít.",
            },
            {
                speaker: "personal alias",
                text: "Dášo, můžeš se na to podívat?",
            },
            {
                speaker: "no clues",
                text: "Dobrý den, tak to je tedy všechno, co jsme dnes chtěli probrat.",
            },
        ];
        const sources = [
            {
                id: "inferred-transcript",
                revision: 5,
                confirmedLanguage: null,
                detectedLanguage: null,
                turns,
            },
            {
                id: "detected-transcript",
                revision: 4,
                confirmedLanguage: null,
                detectedLanguage: "cs",
                turns,
            },
            {
                id: "confirmed-transcript",
                revision: 4,
                confirmedLanguage: "cs-CZ",
                detectedLanguage: "en",
                turns,
            },
            {
                id: "english-transcript",
                revision: 4,
                confirmedLanguage: "en",
                detectedLanguage: "cs",
                turns,
            },
        ];
        const results = sources.map(({ id }, index) =>
            run({
                id: `fixture-run-${index}`,
                view: index === 1 ? "org" : "private",
                transcriptionId: id,
            }),
        );
        const data = archive({
            runs: results,
            items: results.flatMap(({ id }) =>
                labels.map((label) =>
                    item(
                        label,
                        {},
                        {
                            runId: id,
                            choice: {
                                personId:
                                    label === "both clues" ? ondrej : jitka,
                            },
                        },
                    ),
                ),
            ),
            people: [
                ...people,
                {
                    id: "merged-alias",
                    displayName: "Dáša Lišková",
                    mergedIntoId: jitka,
                    organization: false,
                },
            ],
            aliases: [
                { personId: jitka, kind: "alias", text: "Dáša" },
                { personId: ondrej, kind: "heard_as", text: "Dáša" },
            ],
            attributions: sources.flatMap(({ id }) => [
                attribution("both clues", jitka, { transcriptionId: id }),
                attribution("personal alias", jitka, { transcriptionId: id }),
                attribution("no clues", null, {
                    transcriptionId: id,
                    markedUnknown: true,
                }),
            ]),
            transcripts: sources,
        });
        const orgRuns = results.filter(({ view }) => view === "org");
        const orgItemIds = new Set(orgRuns.map(({ id }) => id));
        const orgTranscriptIds = new Set(
            orgRuns.map(({ transcriptionId }) => transcriptionId),
        );
        const orgArchive = archive({
            scope: "organization",
            userId: "fixture-organization",
            runs: orgRuns,
            items: data.items.filter(({ runId }) => orgItemIds.has(runId)),
            people: people.filter(({ organization }) => organization),
            attributions: sources
                .filter(({ id }) => orgTranscriptIds.has(id))
                .map(({ id }) =>
                    attribution("both clues", ondrej, { transcriptionId: id }),
                ),
            transcripts: sources.filter(({ id }) => orgTranscriptIds.has(id)),
        });
        const personalArchive = {
            ...data,
            runs: results.filter(({ view }) => view === "private"),
            items: data.items.filter(({ runId }) => !orgItemIds.has(runId)),
            attributions: data.attributions.filter(
                ({ transcriptionId }) => !orgTranscriptIds.has(transcriptionId),
            ),
            transcripts: sources.filter(({ id }) => !orgTranscriptIds.has(id)),
        };
        const { personal, organization, combined } = measureSpeakerCandidates(
            [personalArchive, orgArchive],
            { since: start },
        );
        expect(personal.reviewAnswer.exclusions).toEqual({
            revisionMismatchRuns: 1,
            evaluated: 3,
            addressFired: 2,
            addressRemovedTruth: 2,
            genderFired: 1,
            genderRemovedTruth: 1,
        });
        expect(personal.finalAttribution.exclusions).toEqual({
            revisionMismatchRuns: 1,
            evaluated: 2,
            addressFired: 2,
            addressRemovedTruth: 1,
            genderFired: 1,
            genderRemovedTruth: 0,
        });
        expect(organization.reviewAnswer.exclusions).toEqual({
            revisionMismatchRuns: 0,
            evaluated: 1,
            addressFired: 1,
            addressRemovedTruth: 1,
            genderFired: 1,
            genderRemovedTruth: 1,
        });
        expect(combined.finalAttribution.exclusions).toEqual({
            revisionMismatchRuns: 1,
            evaluated: 3,
            addressFired: 3,
            addressRemovedTruth: 2,
            genderFired: 2,
            genderRemovedTruth: 1,
        });
        expect(combined.transcriptRevisionMismatches).toBe(1);
    });

    it("uses run-time people for rank and counts exclusions only for eligible truths", () => {
        const laterEva = {
            id: "fixture-new-eva",
            displayName: "Eva Brázdová",
            organization: true,
            mergedIntoId: null,
            createdAt: later,
        };
        const marek = {
            id: "fixture-person-marek",
            displayName: "Marek Skalka",
            organization: false,
            mergedIntoId: null,
            createdAt: start,
        };
        const choose = (label: string, personId: string) =>
            item(label, {}, { choice: { personId } });
        const addressWithGender =
            "Ondřeji, můžeš začít? Byla jsem doma a chtěla jsem odejít.";
        const data = archive({
            items: [
                item(
                    "new name",
                    {},
                    { choice: { displayName: laterEva.displayName } },
                ),
                choose("new id", laterEva.id),
                choose("existing addressee", ondrej),
                choose("later bystander", marek.id),
                choose("missing", missing),
                item("unknown", {}, { choice: { unknown: true } }),
                item("no answer", {}, { outcome: "not_now" }),
            ],
            people: [
                {
                    id: ondrej,
                    displayName: secondName,
                    organization: true,
                    mergedIntoId: null,
                },
                marek,
                laterEva,
                {
                    id: "fixture-new-ondrej",
                    displayName: "Ondřej Křížek",
                    organization: true,
                    mergedIntoId: null,
                    createdAt: later,
                },
            ],
            attributions: [
                attribution("new name", laterEva.id),
                attribution("new id", ondrej),
                attribution("existing addressee", ondrej),
                attribution("later bystander", marek.id),
                attribution("missing", missing),
                attribution("unknown", null, { markedUnknown: true }),
            ],
            transcripts: [
                {
                    id: transcriptId,
                    revision: 4,
                    detectedLanguage: "cs",
                    confirmedLanguage: null,
                    turns: [
                        ...[
                            "new name",
                            "new id",
                            "missing",
                            "unknown",
                            "no answer",
                        ].map((speaker) => ({
                            speaker,
                            text: addressWithGender,
                        })),
                        {
                            speaker: "existing addressee",
                            text: "Ondřeji, můžeš začít?",
                        },
                        {
                            speaker: "later bystander",
                            text: "Evo, můžeš začít? Byl jsem doma a chtěl jsem odejít.",
                        },
                    ],
                },
            ],
        });
        const { createdAt: _, ...reference } = laterEva;
        const laterReferences = archive({
            scope: "organization",
            userId: "fixture-organization",
            createdAt: "2026-12-10T00:00:00.000Z",
            runs: [],
            people: [reference],
        });
        const { reviewAnswer, finalAttribution } = measureSpeakerCandidates(
            [data, laterReferences],
            { since: start },
        ).personal;
        expect(reviewAnswer.rank.optional).toMatchObject({
            eligible: 2,
            absent: 2,
            newPerson: 2,
        });
        expect(finalAttribution.rank.optional).toMatchObject({
            eligible: 3,
            absent: 3,
            newPerson: 1,
        });
        expect(reviewAnswer.exclusions).toEqual({
            revisionMismatchRuns: 0,
            evaluated: 2,
            addressFired: 1,
            addressRemovedTruth: 1,
            genderFired: 0,
            genderRemovedTruth: 0,
        });
        expect(finalAttribution.exclusions).toEqual({
            revisionMismatchRuns: 0,
            evaluated: 3,
            addressFired: 2,
            addressRemovedTruth: 2,
            genderFired: 1,
            genderRemovedTruth: 1,
        });
    });
});

describe("speaker measurement archive and CLI", () => {
    afterEach(() => vi.restoreAllMocks());

    it("reads only selected JSON and prints no archive content in the report", async () => {
        const directory = await mkdtemp(join(tmpdir(), "speaker-measurement-"));
        try {
            const zipPath = join(directory, "fixture.zip");
            const zip = new ZipArchive();
            const output = createWriteStream(zipPath);
            zip.pipe(output);
            const outputDone = finished(output);
            const fixtureFolder = "fixture-recording-folder";
            const transcriptPath = `${fixtureFolder}/transcripts.json`;
            const audioPath = `${fixtureFolder}/fixture-audio.mp3`;
            const entries = {
                "manifest.json": JSON.stringify({
                    version: "2.5",
                    scope: "personal",
                    userId: "fixture-member",
                    createdAt: later,
                    recordings: [
                        {
                            id: recordingId,
                            confirmedLanguage: "cs",
                            transcripts: { path: transcriptPath },
                        },
                        {
                            id: "unused",
                            confirmedLanguage: null,
                            transcripts: { path: "unused/transcripts.json" },
                        },
                    ],
                    learn: { runs: 1 },
                    knowledge: { people: 1, attributions: 1 },
                    entities: { aliases: 1 },
                }),
                "knowledge/learn.json": JSON.stringify({
                    runs: [run()],
                    items: [
                        recorder(archiveLabel),
                        newRecord("fixture-linked-record", {
                            choice: { personId: jitka },
                        }),
                    ],
                }),
                "knowledge/people.json": JSON.stringify({
                    people,
                    attributions: [attribution(archiveLabel, jitka)],
                }),
                "knowledge/entities.json": JSON.stringify({
                    aliases: [{ personId: jitka, kind: "alias", text: "Jíťa" }],
                }),
                [transcriptPath]: JSON.stringify([
                    {
                        id: transcriptId,
                        revision: 4,
                        detectedLanguage: null,
                        turns: [
                            {
                                speaker: archiveLabel,
                                text: "Tajný záznam schůzky.",
                            },
                        ],
                    },
                ]),
                [audioPath]: "fixture audio bytes",
                "unused/transcripts.json": "fixture unrelated transcript",
            };
            for (const [path, content] of Object.entries(entries)) {
                const target = join(directory, path);
                await mkdir(dirname(target), { recursive: true });
                await writeFile(target, content);
                zip.append(content, { name: path });
            }
            await zip.finalize();
            await outputDone;

            const open = unzipper.Open.file.bind(unzipper.Open);
            const readEntries: string[] = [];
            vi.spyOn(unzipper.Open, "file").mockImplementation(async (path) => {
                const opened = await open(path);
                for (const entry of opened.files) {
                    const buffer = entry.buffer.bind(entry);
                    vi.spyOn(entry, "buffer").mockImplementation(() => {
                        readEntries.push(entry.path);
                        return buffer();
                    });
                }
                return opened;
            });
            const parsed = await readSpeakerMeasurementArchive(zipPath);
            expect(parsed).toEqual(
                await readSpeakerMeasurementArchive(directory),
            );
            expect(parsed.newRecords).toEqual([
                newRecord("fixture-linked-record", {
                    choice: { personId: jitka },
                }),
            ]);
            expect(readEntries.sort()).toEqual(
                [
                    transcriptPath,
                    "knowledge/entities.json",
                    "knowledge/learn.json",
                    "knowledge/people.json",
                    "manifest.json",
                ].sort(),
            );

            const log = vi.spyOn(console, "log").mockImplementation(() => {});
            await runSpeakerMeasurement([zipPath, directory]);
            const report = await runSpeakerMeasurement([
                "--json",
                "--since",
                "2026-12-08",
                zipPath,
                directory,
            ]);
            const [plain, json] = log.mock.calls.map(([message]) =>
                String(message),
            );
            expect(plain).toContain("Recorder precision 100.0%");
            expect(plain).toContain("recorder: eligible 1, top 1/3/8 1/1/1");
            expect(plain).toContain("proposed: eligible 0");
            expect(plain).toContain("optional: eligible 0");
            expect(JSON.parse(json ?? "")).toEqual(report);
            expect(report?.combined.runs.finished).toBe(1);
            for (const sensitive of [
                personName,
                secondName,
                "Jíťa",
                jitka,
                ondrej,
                oldJitka,
                mergedJitka,
                archiveLabel,
                runId,
                transcriptId,
                recordingId,
                "Tajný záznam schůzky.",
                directory,
            ]) {
                expect(plain).not.toContain(sensitive);
                expect(json).not.toContain(sensitive);
            }
            await runSpeakerMeasurement(["--help"]);
            expect(log.mock.lastCall?.[0]).toContain(
                "Settings → Export/Backup",
            );
            expect(log.mock.lastCall?.[0]).toContain(
                "pnpm --silent learn:measure-speakers",
            );

            await writeFile(
                join(directory, transcriptPath),
                JSON.stringify([{ turns: personName }]),
            );
            await expect(
                readSpeakerMeasurementArchive(directory, 2),
            ).rejects.toThrow(
                "Could not read valid transcripts.json in archive 2 (personal).",
            );
            await expect(
                readSpeakerMeasurementArchive(directory),
            ).rejects.not.toThrow(directory);
        } finally {
            await rm(directory, { recursive: true, force: true });
        }
    });

    it("reports published-only Organization backups and rejects older formats", async () => {
        const directory = await mkdtemp(join(tmpdir(), "speaker-measurement-"));
        try {
            const path = join(directory, "manifest.json");
            const manifest = {
                version: "2.5",
                scope: "organization",
                userId: "fixture-organization",
                createdAt: later,
                recordings: [],
                limitations: ["fixture published only"],
            };
            await writeFile(path, JSON.stringify(manifest));
            const published = await readSpeakerMeasurementArchive(directory);
            const log = vi.spyOn(console, "log").mockImplementation(() => {});
            const report = await runSpeakerMeasurement([directory]);
            expect(report).toMatchObject({
                organizationArchiveSupplied: false,
                archives: {
                    publishedOnlyOrganizationArchivesIgnored: 1,
                    fullOrganizationArchives: 0,
                },
            });
            expect(log.mock.lastCall?.[0]).toContain(
                "A full Organization account backup is needed for Organization numbers.",
            );
            const full = archive({
                scope: "organization",
                userId: manifest.userId,
                createdAt: start,
                runs: [],
            });
            expect(measureSpeakerCandidates([published, full])).toMatchObject({
                organizationArchiveSupplied: true,
                archives: {
                    publishedOnlyOrganizationArchivesIgnored: 1,
                    fullOrganizationArchives: 1,
                },
            });

            await writeFile(
                path,
                JSON.stringify({ ...manifest, version: "2.4" }),
            );
            await expect(
                readSpeakerMeasurementArchive(directory, 2),
            ).rejects.toThrow(
                "The backup in archive 2 (organization) predates the required measurement format (manifest.json version 2.5). Create a new backup.",
            );
            await writeFile(
                path,
                JSON.stringify({ version: "2.0", createdAt: later }),
            );
            await expect(
                readSpeakerMeasurementArchive(directory),
            ).rejects.toThrow(
                "The backup in archive 1 (unknown scope) predates the required measurement format (manifest.json version 2.5). Create a new backup.",
            );
        } finally {
            await rm(directory, { recursive: true, force: true });
        }
    });

    it("asks for a fresh backup when early 2.5 speaker rows lack review outcomes", async () => {
        const directory = await mkdtemp(join(tmpdir(), "speaker-measurement-"));
        try {
            await writeFile(
                join(directory, "manifest.json"),
                JSON.stringify({
                    version: "2.5",
                    scope: "personal",
                    userId: "fixture-member",
                    createdAt: later,
                    recordings: [],
                    learn: { runs: 1 },
                }),
            );
            const knowledge = join(directory, "knowledge");
            await mkdir(knowledge);
            const path = join(knowledge, "learn.json");
            const {
                outcome: _outcome,
                choice: _choice,
                ...legacy
            } = recorder(archiveLabel);
            await writeFile(
                path,
                JSON.stringify({ runs: [run()], items: [legacy] }),
            );
            await expect(
                readSpeakerMeasurementArchive(directory, 2),
            ).rejects.toThrow(
                "The backup in archive 2 (personal) predates the required measurement format (knowledge/learn.json). Create a new backup.",
            );
            const current = recorder(archiveLabel, { outcome: null });
            await writeFile(
                path,
                JSON.stringify({ runs: [run()], items: [current] }),
            );
            await expect(
                readSpeakerMeasurementArchive(directory),
            ).resolves.toMatchObject({
                items: [current],
            });
        } finally {
            await rm(directory, { recursive: true, force: true });
        }
    });

    it("keeps supplied paths and option text out of CLI errors", async () => {
        const directory = await mkdtemp(join(tmpdir(), "speaker-measurement-"));
        try {
            const path = join(directory, "fixture-secret-member.zip");
            const badPath = runSpeakerMeasurement([path]);
            await expect(badPath).rejects.toThrow(
                "Could not open ZIP or directory for archive 1 (unknown scope).",
            );
            await expect(badPath).rejects.not.toThrow("fixture-secret-member");
            const badOption = runSpeakerMeasurement([
                "--fixture-secret-option",
                path,
            ]);
            await expect(badOption).rejects.toThrow(
                "Invalid arguments. See --help.",
            );
            await expect(badOption).rejects.not.toThrow(
                "fixture-secret-option",
            );
            await expect(badOption).rejects.not.toThrow(
                "fixture-secret-member",
            );
        } finally {
            await rm(directory, { recursive: true, force: true });
        }
    });
});
