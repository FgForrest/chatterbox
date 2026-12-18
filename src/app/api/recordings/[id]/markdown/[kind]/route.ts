import { requireApiSession } from "@/lib/auth-server";
import { ALL_ITEM_KINDS } from "@/lib/content/item-kinds";
import { env } from "@/lib/env";
import { AppError, apiHandler, ErrorCode } from "@/lib/errors";
import {
    getRecordingMarkdownDocument,
    type SidecarKind,
} from "@/lib/export/document-sidecars";
import { contentDispositionAttachment } from "@/lib/recordings/filename";
import { recordingScreenshotUrl } from "@/lib/recordings/screenshot-metadata";
import {
    recordingReadCondition,
    requestedRecordingView,
    requireRecordingView,
} from "@/lib/sharing/access";

type MarkdownContext = {
    params: Promise<{ id: string; kind: string }>;
};

function sidecarKind(value: string): SidecarKind | null {
    return value === "transcript" || value === "summary" ? value : null;
}

export const GET = apiHandler<MarkdownContext>(async (request, context) => {
    const session = await requireApiSession(request);
    const { id, kind: rawKind } = await (context as MarkdownContext).params;
    const kind = sidecarKind(rawKind);
    const source = new URL(request.url).searchParams.get("source") ?? undefined;
    if (!kind) {
        throw new AppError(
            ErrorCode.NOT_FOUND,
            "Markdown document not found",
            404,
        );
    }

    const view = requestedRecordingView(request);
    const access = await requireRecordingView(session.user.id, id, view, {
        kinds: ALL_ITEM_KINDS,
    });
    const orgPeopleOnly =
        view === "org" ||
        (view === "received" &&
            access.shared &&
            access.receivedViaCuratorOnly === true);
    const appUrl = env.APP_URL?.replace(/\/+$/, "");
    const document = await getRecordingMarkdownDocument(
        access.ownerUserId,
        id,
        kind,
        {
            source,
            orgPeopleOnly,
            sharedAs: access.shared,
            ...(kind === "summary" && {
                screenshotScope: recordingReadCondition(
                    session.user.id,
                    access,
                ),
                ...(appUrl && {
                    screenshotLink: (shot) =>
                        appUrl + recordingScreenshotUrl(id, shot.id, view),
                }),
            }),
        },
    );
    if (!document) {
        throw new AppError(
            ErrorCode.NOT_FOUND,
            "Markdown document not found",
            404,
        );
    }

    return new Response(document.content, {
        headers: {
            "Cache-Control": "private, no-store",
            "Content-Disposition": contentDispositionAttachment(
                document.filename,
            ),
            "Content-Type": "text/markdown; charset=utf-8",
        },
    });
});
