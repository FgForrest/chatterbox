import { parseArgs } from "node:util";
import { measureSpeakerCandidates } from "@/lib/learn/speaker-measurement";
import { readSpeakerMeasurementArchive } from "@/lib/learn/speaker-measurement-archive";
import { SpeakerMeasurementInputError } from "@/lib/learn/speaker-measurement-errors";

const help = `Usage: pnpm --silent learn:measure-speakers [--since DATE] [--until DATE] [--json] ARCHIVE...
       bun scripts/measure-speaker-candidates.ts [--since DATE] [--until DATE] [--json] ARCHIVE...

Download a personal backup and a full Organization account backup in Settings → Export/Backup.
Published-only Organization backups omit Learn history.
Pass the ZIP paths or the paths to their extracted directories.
Dates are ISO dates (UTC) or timestamps. Since is inclusive and until is exclusive.
The output contains aggregate counts and is safe to paste into a public issue.`;

type Report = ReturnType<typeof measureSpeakerCandidates>;

function formatReport(report: Report) {
    const { window, archives } = report;
    const lines = [
        "Learn speaker measurement",
        `Run window [${window.since ?? "unbounded"}, ${window.until ?? "unbounded"})`,
        ...(window.sinceSource === "noStoredShortlists"
            ? ["No stored shortlist arrays found for the default start."]
            : []),
        `Organization archive supplied ${report.organizationArchiveSupplied ? "yes" : "no"}`,
        `Ignored older snapshots ${archives.olderSnapshotsIgnored}, duplicate runs ${archives.duplicateRunsIgnored}, published-only Organization backups ${archives.publishedOnlyOrganizationArchivesIgnored}`,
        ...(archives.publishedOnlyOrganizationArchivesIgnored > 0
            ? [
                  "A full Organization account backup is needed for Organization numbers.",
              ]
            : []),
        ...(archives.fullOrganizationArchives > 1
            ? [
                  "Multiple full Organization accounts supplied. Private runs use the Organization people referenced in their home backup.",
              ]
            : []),
    ];
    for (const scope of ["personal", "organization", "combined"] as const) {
        const counts = report[scope];
        const { recorder } = counts;
        const precision =
            recorder.precision === null
                ? "n/a"
                : `${(recorder.precision * 100).toFixed(1)}%`;
        const skipped = Object.entries(recorder.skipped)
            .filter(([, count]) => count > 0)
            .map(([code, count]) => `${code} ${count}`)
            .join(", ");
        lines.push(
            "",
            scope,
            `  Runs ${Object.entries(counts.runs)
                .map(([status, count]) => `${status} ${count}`)
                .join(", ")}`,
            `  Transcripts with revision mismatch ${counts.transcriptRevisionMismatches}, missing ${counts.missingTranscripts}`,
            `  Recorder precision ${precision}, kept ${recorder.kept}, changed ${recorder.changed}, cleared ${recorder.cleared}, unresolved ${recorder.unresolved}, open ${recorder.open}`,
            `    Applied untouched ${recorder.appliedUntouched}, explicitly ${recorder.appliedExplicit}, changed after review ${recorder.changedAfterReview}`,
            `    Answered since, kept ${recorder.answeredSince.kept}, changed ${recorder.answeredSince.changed}, cleared ${recorder.answeredSince.cleared}, unresolved ${recorder.answeredSince.unresolved}`,
            `    Skipped ${skipped || "0"}`,
        );
        for (const [label, truth] of [
            ["Review answer", counts.reviewAnswer],
            ["Final attribution", counts.finalAttribution],
        ] as const) {
            lines.push(`  ${label}`);
            for (const bucket of [
                "recorder",
                "proposed",
                "optional",
            ] as const) {
                const rank = truth.rank[bucket];
                lines.push(
                    `    ${bucket}: eligible ${rank.eligible}, top 1/3/8 ${rank.top1}/${rank.top3}/${rank.top8}, absent ${rank.absent}, new ${rank.newPerson}, unknown ${rank.unknown}, no answer ${rank.noAnswer}, missing person ${rank.missingPerson}, unresolved reference ${rank.unresolvedRef}`,
                );
            }
            const { exclusions } = truth;
            lines.push(
                `    Czech exclusions evaluated ${exclusions.evaluated}, address fired ${exclusions.addressFired} and removed truth ${exclusions.addressRemovedTruth}, gender fired ${exclusions.genderFired} and removed truth ${exclusions.genderRemovedTruth}`,
                `    Finished runs skipped for a revision mismatch ${exclusions.revisionMismatchRuns}`,
            );
        }
    }
    lines.push("", "Definitions", ...Object.values(report.definitions));
    return lines.join("\n");
}

function parseMeasurementArgs(args: string[]) {
    try {
        return parseArgs({
            args,
            options: {
                since: { type: "string" },
                until: { type: "string" },
                json: { type: "boolean" },
                help: { type: "boolean" },
            },
            allowPositionals: true,
        });
    } catch {
        throw new SpeakerMeasurementInputError(
            "Invalid arguments. See --help.",
        );
    }
}

/** Read the requested backups and print a public-safe measurement report. */
export async function runSpeakerMeasurement(args: string[]) {
    const { values, positionals } = parseMeasurementArgs(args);
    if (values.help) {
        console.log(help);
        return;
    }
    if (!positionals.length)
        throw new SpeakerMeasurementInputError(
            "Provide an archive path or use --help.",
        );
    const archives = [];
    for (const [index, path] of positionals.entries())
        archives.push(await readSpeakerMeasurementArchive(path, index + 1));
    const report = measureSpeakerCandidates(archives, values);
    console.log(
        values.json ? JSON.stringify(report, null, 2) : formatReport(report),
    );
    return report;
}
