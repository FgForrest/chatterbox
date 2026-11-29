import type { FolderOrganization } from "@/types/folder";
import type { Recording } from "@/types/recording";

function propBytes(value: unknown) {
    return Buffer.byteLength(
        JSON.stringify(value, (_key, entry) =>
            entry instanceof Map ? Array.from(entry) : entry,
        ),
        "utf8",
    );
}

function addFinite(total: number, value: number): number {
    const sum = total + value;
    return Number.isFinite(sum) ? sum : total;
}

/** Per-render wall times and content-free counts at the dashboard prop boundary. */
export class DashboardRenderTiming {
    private readonly startedAt = performance.now();
    private readonly durations = {
        authActorMs: 0,
        ownQueriesMs: 0,
        reviewIdsMs: 0,
        mailRowsMs: 0,
        organizationLibraryMs: 0,
        organizationQueriesMs: 0,
        receivedLibraryMs: 0,
        receivedQueriesMs: 0,
        meetingsMs: 0,
        foldersSharesMs: 0,
        settingsPlaudMs: 0,
        curatorMs: 0,
        propAssemblyMs: 0,
        propBytesMs: 0,
    };
    private readonly counts = {
        own_rows: 0,
        organization_rows: 0,
        received_rows: 0,
    };
    private mailRows = 0;
    private propStats: Record<string, number> = {};

    private recordDuration(
        stage: keyof DashboardRenderTiming["durations"],
        startedAt: number,
    ): void {
        this.durations[stage] = addFinite(
            this.durations[stage],
            performance.now() - startedAt,
        );
    }

    async measure<T>(
        stage: keyof DashboardRenderTiming["durations"],
        run: () => PromiseLike<T> | T,
    ): Promise<T> {
        const startedAt = performance.now();
        try {
            return await run();
        } finally {
            this.recordDuration(stage, startedAt);
        }
    }

    measureSync<T>(
        stage: keyof DashboardRenderTiming["durations"],
        run: () => T,
    ): T {
        const startedAt = performance.now();
        try {
            return run();
        } finally {
            this.recordDuration(stage, startedAt);
        }
    }

    countRows(scope: "own" | "organization" | "received", rows: number): void {
        const key = `${scope}_rows` as const;
        this.counts[key] = addFinite(this.counts[key], rows);
    }

    countMail(rows: number): void {
        this.mailRows = addFinite(this.mailRows, rows);
    }

    countProps(props: {
        recordings: readonly Recording[];
        organizationLibrary: { recordings: readonly Recording[] } | null;
        initialMeetings: readonly unknown[];
        initialFolderOrganization: FolderOrganization;
        initialInvitations: readonly unknown[];
        initialSettings: unknown;
    }): void {
        this.propStats = this.measureSync("propBytesMs", () => {
            const {
                recordings,
                organizationLibrary,
                initialMeetings,
                initialFolderOrganization: { folders, assignments },
                initialInvitations,
                initialSettings,
                ...other
            } = props;
            const ownRecordings: Recording[] = [];
            const receivedRecordings: Recording[] = [];
            recordings.forEach((recording) => {
                if (recording.view === "received")
                    receivedRecordings.push(recording);
                else ownRecordings.push(recording);
            });
            return {
                meetings: initialMeetings.length,
                folders: folders.length,
                assignments: assignments.length,
                invitations: initialInvitations.length,
                ownBytes: propBytes(ownRecordings),
                organizationBytes: propBytes(organizationLibrary),
                receivedBytes: propBytes(receivedRecordings),
                meetingsBytes: propBytes(initialMeetings),
                foldersBytes: propBytes(folders),
                assignmentsBytes: propBytes(assignments),
                invitationsBytes: propBytes(initialInvitations),
                settingsBytes: propBytes(initialSettings),
                otherBytes: propBytes(other),
                totalBytes: propBytes(props),
            };
        });
    }

    log(failed: boolean): void {
        const durations = {
            ...this.durations,
            totalMs: addFinite(0, performance.now() - this.startedAt),
        };
        const fields = Object.entries(durations).map(
            ([key, ms]) => `${key}=${ms.toFixed(1)}`,
        );
        for (const [key, value] of Object.entries({
            ...this.counts,
            ...this.propStats,
        })) {
            fields.push(`${key}=${value}`);
        }
        fields.push(`mailRows=${this.mailRows}`, `failed=${failed ? 1 : 0}`);
        console.info(`[dashboard] render ${fields.join(" ")}`);
    }
}
