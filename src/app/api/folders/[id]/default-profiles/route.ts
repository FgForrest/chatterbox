import { NextResponse } from "next/server";
import { z } from "zod";
import { requireApiSessionActor } from "@/lib/auth-server";
import { AppError, apiHandler, ErrorCode } from "@/lib/errors";
import {
    readFolderProfiles,
    writeFolderProfile,
} from "@/lib/profiles/folder-defaults";
import { profileChannelSchema } from "@/lib/profiles/settings";

type IdContext = { params: Promise<{ id: string }> };

const updateSchema = z
    .object({
        channel: profileChannelSchema,
        profileId: z.string().min(1).nullable(),
        manualOnly: z.boolean().optional().default(false),
    })
    .strict()
    .refine(({ profileId, manualOnly }) => !(profileId && manualOnly), {
        message: "profileId and manualOnly are mutually exclusive",
    });

export const GET = apiHandler<IdContext>(async (request, context) => {
    const { actor } = await requireApiSessionActor(request);
    const { id } = await (context as IdContext).params;
    return NextResponse.json(await readFolderProfiles(id, actor));
});

export const PUT = apiHandler<IdContext>(async (request, context) => {
    const { actor } = await requireApiSessionActor(request);
    const { id } = await (context as IdContext).params;
    const { folder } = await writeFolderProfile(id, actor, async () => {
        const parsed = updateSchema.safeParse(
            await request.json().catch(() => null),
        );
        if (!parsed.success) {
            throw new AppError(
                ErrorCode.INVALID_INPUT,
                "Invalid request body",
                400,
                {
                    issues: parsed.error.issues,
                },
            );
        }
        return parsed.data;
    });
    return NextResponse.json(folder);
});
