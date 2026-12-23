import { NextResponse } from "next/server";
import { requireApiSession } from "@/lib/auth-server";
import { AppError, apiHandler, ErrorCode } from "@/lib/errors";
import { readEventOrigin } from "@/lib/events/origin";
import { localeFromAcceptLanguage } from "@/lib/i18n/config";
import { loadMailDetail } from "@/lib/mail/detail";
import { deleteMail } from "@/lib/mail/manage";
import { loadPrivateItemProcessing } from "@/lib/pipeline/presentation";
import {
    requestedRecordingView,
    requireRecordingView,
} from "@/lib/sharing/access";

type IdContext = { params: Promise<{ id: string }> };

const noStore = { headers: { "Cache-Control": "private, no-store" } };

/** Read authorized mail detail, or processing status without decrypting the mail. */
export const GET = apiHandler<IdContext>(async (request, context) => {
    const session = await requireApiSession(request);
    const { id } = await (context as IdContext).params;
    const access = await requireRecordingView(
        session.user.id,
        id,
        requestedRecordingView(request),
        { kinds: ["mail"] },
    );
    const query = new URL(request.url).searchParams;
    const processingOnly = query.get("processing") === "1";
    const includeProcessing = processingOnly || query.get("content") !== "1";
    const processingRequest =
        !includeProcessing || access.view === "received"
            ? Promise.resolve(null)
            : loadPrivateItemProcessing(
                  access.ownerUserId,
                  id,
                  session.user.id,
                  localeFromAcceptLanguage(
                      request.headers.get("accept-language"),
                  ),
                  access.view,
              );
    if (processingOnly)
        return NextResponse.json(
            { processing: await processingRequest },
            noStore,
        );
    const [detail, processing] = await Promise.all([
        access.view === "private"
            ? loadMailDetail(session.user.id, id)
            : loadMailDetail(session.user.id, id, access.view),
        processingRequest,
    ]);
    if (!detail) {
        throw new AppError(ErrorCode.NOT_FOUND, "Mail not found", 404);
    }
    return NextResponse.json(
        includeProcessing ? { ...detail, processing } : detail,
        noStore,
    );
});

/** Deletes the caller's mail for good. */
export const DELETE = apiHandler<IdContext>(async (request, context) => {
    const session = await requireApiSession(request);
    const { id } = await (context as IdContext).params;
    await deleteMail(session.user.id, id, readEventOrigin(request.headers));
    return NextResponse.json({ success: true });
});
