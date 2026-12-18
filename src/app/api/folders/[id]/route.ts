import { NextResponse } from "next/server";
import { requireApiSessionActor } from "@/lib/auth-server";
import { actsForOrganization } from "@/lib/authz/curator";
import { AppError, apiHandler, ErrorCode } from "@/lib/errors";
import { readEventOrigin } from "@/lib/events/origin";
import {
    deleteFolder,
    listRecordingFolderTrees,
    moveFolder,
    renameFolder,
} from "@/lib/folders/folders";
import { resolveLocale } from "@/lib/i18n/config";

type IdContext = { params: Promise<{ id: string }> };

export const GET = apiHandler<IdContext>(async (request, context) => {
    const { session, actor } = await requireApiSessionActor(request);
    const { id } = await (context as IdContext).params;
    const folders = await listRecordingFolderTrees(session.user.id);
    const folder =
        actor.kind === "service"
            ? undefined
            : folders.find((folder) => folder.id === id);
    if (!folder)
        throw new AppError(ErrorCode.NOT_FOUND, ErrorCode.NOT_FOUND, 404);
    return NextResponse.json({ folder });
});

export const PATCH = apiHandler<IdContext>(async (request, context) => {
    const { actor, session } = await requireApiSessionActor(request);
    const canCurate = await actsForOrganization(actor);
    const { id } = await (context as IdContext).params;
    const body = (await request.json().catch(() => null)) as {
        name?: unknown;
        parentId?: unknown;
        beforeId?: unknown;
        version?: unknown;
    } | null;
    if (!body) {
        throw new AppError(ErrorCode.INVALID_INPUT, "Invalid request", 400);
    }
    if (
        body.version !== undefined &&
        (typeof body.version !== "number" || !Number.isInteger(body.version))
    ) {
        throw new AppError(
            ErrorCode.INVALID_INPUT,
            "Folder version must be an integer",
            400,
            { field: "version" },
        );
    }
    const version = body.version as number | undefined;

    if (body.name !== undefined) {
        if (typeof body.name !== "string") {
            throw new AppError(
                ErrorCode.INVALID_INPUT,
                "Folder name must be text",
                400,
                { field: "name" },
            );
        }
        const folder = await renameFolder({
            userId: session.user.id,
            folderId: id,
            name: body.name,
            version,
            canCurate,
            origin: readEventOrigin(request.headers),
        });
        return NextResponse.json({ folder });
    }

    if (typeof body.parentId === "string") {
        if (
            body.beforeId !== undefined &&
            body.beforeId !== null &&
            typeof body.beforeId !== "string"
        ) {
            throw new AppError(
                ErrorCode.INVALID_INPUT,
                "Folder position must be a folder id or null",
                400,
                { field: "beforeId" },
            );
        }
        const folder = await moveFolder({
            userId: session.user.id,
            folderId: id,
            parentId: body.parentId,
            beforeId: body.beforeId as string | null | undefined,
            locale: resolveLocale(
                session.user.uiLocale,
                request.headers.get("accept-language"),
            ),
            version,
            canCurate,
            origin: readEventOrigin(request.headers),
        });
        return NextResponse.json({ folder });
    }

    throw new AppError(
        ErrorCode.INVALID_INPUT,
        "A new name or parent is required",
        400,
    );
});

export const DELETE = apiHandler<IdContext>(async (request, context) => {
    const { actor, session } = await requireApiSessionActor(request);
    const { id } = await (context as IdContext).params;
    await deleteFolder(session.user.id, id, {
        canCurate: await actsForOrganization(actor),
        origin: readEventOrigin(request.headers),
    });
    return NextResponse.json({ deleted: true });
});
