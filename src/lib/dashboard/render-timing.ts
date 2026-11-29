export type TranscriptScope = "own" | "organization" | "received";

function libraryCounts() {
    return {
        rows: 0,
        variants: 0,
        textChars: 0,
        turnTextChars: 0,
        readTextChars: 0,
    };
}

function addFinite(total: number, value: number): number {
    if (!Number.isFinite(value)) return total;
    const sum = total + value;
    return Number.isFinite(sum) ? sum : total;
}

/** Count only string text in stored transcript turns. */
export function countTurnTextChars(
    turns: readonly { text?: unknown }[] | null,
): number {
    return (
        turns?.reduce(
            (length, turn) =>
                length + (typeof turn.text === "string" ? turn.text.length : 0),
            0,
        ) ?? 0
    );
}

/** Per-render wall times and content-free counts at the dashboard prop boundary. */
export class DashboardRenderTiming {
    private readonly startedAt = performance.now();
    private readonly durations = {
        authActorMs: 0,
        ownQueriesMs: 0,
        reviewIdsMs: 0,
        mailRowsMs: 0,
        ownOverlaysMs: 0,
        ownDecryptionMs: 0,
        organizationLibraryMs: 0,
        organizationQueriesMs: 0,
        organizationOverlaysMs: 0,
        organizationDecryptionMs: 0,
        receivedLibraryMs: 0,
        receivedQueriesMs: 0,
        receivedOverlaysMs: 0,
        receivedDecryptionMs: 0,
        meetingsMs: 0,
        foldersSharesMs: 0,
        settingsPlaudMs: 0,
        curatorMs: 0,
        propAssemblyMs: 0,
    };
    private readonly counts = {
        own: libraryCounts(),
        organization: libraryCounts(),
        received: libraryCounts(),
    };
    private mailRows = 0;

    private start(stage: keyof DashboardRenderTiming["durations"]): () => void {
        const startedAt = performance.now();
        return () => {
            this.durations[stage] = addFinite(
                this.durations[stage],
                performance.now() - startedAt,
            );
        };
    }

    async measure<T>(
        stage: keyof DashboardRenderTiming["durations"],
        run: () => PromiseLike<T> | T,
    ): Promise<T> {
        const finish = this.start(stage);
        try {
            return await run();
        } finally {
            finish();
        }
    }

    measureSync<T>(
        stage: keyof DashboardRenderTiming["durations"],
        run: () => T,
    ): T {
        const finish = this.start(stage);
        try {
            return run();
        } finally {
            finish();
        }
    }

    countRows(scope: TranscriptScope, rows: number): void {
        const counts = this.counts[scope];
        counts.rows = addFinite(counts.rows, rows);
    }

    countMail(rows: number): void {
        this.mailRows = addFinite(this.mailRows, rows);
    }

    countVariant(
        scope: TranscriptScope,
        textChars: number,
        turnTextChars: number,
        readTextChars: number,
    ): void {
        const counts = this.counts[scope];
        counts.variants++;
        counts.textChars = addFinite(counts.textChars, textChars);
        counts.turnTextChars = addFinite(counts.turnTextChars, turnTextChars);
        counts.readTextChars = addFinite(counts.readTextChars, readTextChars);
    }

    log(failed: boolean): void {
        const durations = {
            ...this.durations,
            totalMs: addFinite(0, performance.now() - this.startedAt),
        };
        const fields = Object.entries(durations).map(
            ([key, ms]) => `${key}=${ms.toFixed(1)}`,
        );
        for (const [scope, counts] of Object.entries(this.counts)) {
            for (const [key, value] of Object.entries(counts)) {
                fields.push(`${scope}_${key}=${value}`);
            }
        }
        fields.push(`mailRows=${this.mailRows}`, `failed=${failed ? 1 : 0}`);
        console.info(`[dashboard] render ${fields.join(" ")}`);
    }
}
