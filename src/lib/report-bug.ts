import { APP_REPOSITORY, APP_VERSION } from "@/lib/version";

const GITHUB_NEW_ISSUE_URL = `https://github.com/${APP_REPOSITORY}/issues/new`;

export interface ReportBugOptions {
    errorId?: string;
    errorContext?: string;
    page?: string;
    /** Product name in the interface language, for the subject line. */
    name: string;
}

/** A blank GitHub issue with the report as title and body; no issue template. */
export function buildReportBugUrl(opts: ReportBugOptions): string {
    const params = new URLSearchParams({
        title: buildSubject(opts),
        body: buildBody(opts),
    });
    return `${GITHUB_NEW_ISSUE_URL}?${params.toString()}`;
}

export function buildReportBugBodyPreview(opts: ReportBugOptions): string {
    const parts = [buildDescription(opts), "", buildAdditional(opts)].filter(
        Boolean,
    );
    return parts.join("\n");
}

function buildSubject(opts: ReportBugOptions): string {
    return opts.errorId
        ? `${opts.name} bug report (${opts.errorId})`
        : `${opts.name} bug report`;
}

function buildBody(opts: ReportBugOptions): string {
    return [buildDescription(opts), "", "---", buildAdditional(opts)]
        .filter(Boolean)
        .join("\n");
}

function buildDescription(opts: ReportBugOptions): string {
    const lines: string[] = [];
    if (opts.errorContext) {
        lines.push(`While trying to: ${opts.errorContext}`);
    }
    if (opts.errorId) {
        if (lines.length > 0) lines.push("");
        lines.push(`Error id: \`${opts.errorId}\``);
    }
    return lines.join("\n");
}

function buildAdditional(opts: ReportBugOptions): string {
    const lines: string[] = [];
    if (opts.page) {
        lines.push(`Page: \`${opts.page}\``);
    }
    lines.push(`Version: ${APP_VERSION}`);
    return lines.join("\n");
}
