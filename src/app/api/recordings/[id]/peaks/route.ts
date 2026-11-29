import { and, eq, isNull, type SQL } from "drizzle-orm";
import { NextResponse } from "next/server";
import { db } from "@/db";
import { recordings } from "@/db/schema";
import { generateServerWaveform } from "@/lib/audio/server-waveform";
import { DEFAULT_BUCKETS } from "@/lib/audio/waveform";
import { requireApiSession } from "@/lib/auth-server";
import { demoRecordingPeaks, isDemoRecordingId } from "@/lib/demo/fixtures";
import { AppError, apiHandler, ErrorCode } from "@/lib/errors";
import {
    recordingReadCondition,
    requireRecordingAccess,
} from "@/lib/sharing/access";
import { createUserStorageProvider } from "@/lib/storage/factory";

type IdContext = { params: Promise<{ id: string }> };

const MAX_PEAKS = 2048;
const MIN_PEAKS = 32;

function audioWriteCondition(fileMd5: string, cutAt: Date | null) {
    return and(
        eq(recordings.fileMd5, fileMd5),
        cutAt ? eq(recordings.cutAt, cutAt) : isNull(recordings.cutAt),
        isNull(recordings.audioReapedAt),
    );
}

function audioChanged() {
    return new AppError(ErrorCode.CONFLICT, "Recording audio changed", 409);
}

async function storeMissingPeaks(
    peaks: number[],
    ...conditions: (SQL | undefined)[]
) {
    const [updated] = await db
        .update(recordings)
        .set({ waveformPeaks: peaks, updatedAt: new Date() })
        .where(and(...conditions, isNull(recordings.waveformPeaks)))
        .returning({ id: recordings.id });
    return Boolean(updated);
}

export const GET = apiHandler<IdContext>(async (request, context) => {
    const session = await requireApiSession(request);
    const { id } = await (context as IdContext).params;
    const noStore = { headers: { "Cache-Control": "private, no-store" } };
    if (process.env.NODE_ENV !== "production" && isDemoRecordingId(id)) {
        return NextResponse.json(demoRecordingPeaks(id), noStore);
    }

    const access = await requireRecordingAccess(session.user.id, id);
    const [recording] = await db
        .select({
            waveformPeaks: recordings.waveformPeaks,
            audioMd5: recordings.fileMd5,
            cutAt: recordings.cutAt,
            audioReapedAt: recordings.audioReapedAt,
        })
        .from(recordings)
        .where(recordingReadCondition(session.user.id, access))
        .limit(1);
    if (!recording) {
        throw new AppError(
            ErrorCode.RECORDING_NOT_FOUND,
            "Recording not found",
            404,
        );
    }
    const { waveformPeaks, audioMd5, cutAt, audioReapedAt } = recording;
    const peaks =
        !audioReapedAt && Array.isArray(waveformPeaks) && waveformPeaks.length
            ? waveformPeaks
            : null;
    return NextResponse.json(
        { peaks, audioMd5, cutAt, audioReapedAt },
        noStore,
    );
});

export const POST = apiHandler<IdContext>(async (request, context) => {
    const session = await requireApiSession(request);
    const { id } = await (context as IdContext).params;
    const access = await requireRecordingAccess(session.user.id, id);
    if (access.role !== "owner") {
        throw new AppError(
            ErrorCode.RECORDING_NOT_FOUND,
            "Recording not found",
            404,
        );
    }

    let body: unknown;
    try {
        body = await request.json();
    } catch {
        throw new AppError(ErrorCode.INVALID_INPUT, "Invalid JSON body", 400);
    }

    const payload = body && typeof body === "object" ? body : {};
    const peaks = "peaks" in payload ? payload.peaks : null;

    if (!Array.isArray(peaks)) {
        throw new AppError(
            ErrorCode.INVALID_INPUT,
            "Expected { peaks: number[] }",
            400,
        );
    }

    if (peaks.length < MIN_PEAKS || peaks.length > MAX_PEAKS) {
        throw new AppError(
            ErrorCode.INVALID_INPUT,
            `peaks must contain between ${MIN_PEAKS} and ${MAX_PEAKS} values`,
            400,
        );
    }

    const normalized: number[] = [];
    for (const v of peaks) {
        if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 1) {
            throw new AppError(
                ErrorCode.INVALID_INPUT,
                "peaks must be finite numbers in [0, 1]",
                400,
            );
        }
        normalized.push(Math.round(v * 1000) / 1000);
    }

    const audioCutAt = "audioCutAt" in payload ? payload.audioCutAt : undefined;
    const audioMd5 = "audioMd5" in payload ? payload.audioMd5 : undefined;
    const cutAt = typeof audioCutAt === "string" ? new Date(audioCutAt) : null;
    if (
        typeof audioMd5 !== "string" ||
        !/^[a-f0-9]{32}$/i.test(audioMd5) ||
        (audioCutAt !== null &&
            (!cutAt ||
                !Number.isFinite(cutAt.getTime()) ||
                cutAt.toISOString() !== audioCutAt))
    ) {
        throw new AppError(
            ErrorCode.INVALID_INPUT,
            "Expected the decoded audio identity",
            400,
        );
    }

    const authorized = recordingReadCondition(session.user.id, access);
    const currentAudio = audioWriteCondition(audioMd5, cutAt);
    if (await storeMissingPeaks(normalized, authorized, currentAudio))
        return NextResponse.json({ stored: true });

    const [recording] = await db
        .select({ id: recordings.id })
        .from(recordings)
        .where(and(authorized, currentAudio))
        .limit(1);
    if (!recording) throw audioChanged();
    return NextResponse.json({ stored: false });
});

export const PUT = apiHandler<IdContext>(async (request, context) => {
    const session = await requireApiSession(request);
    const { id } = await (context as IdContext).params;
    const access = await requireRecordingAccess(session.user.id, id);
    const { ownerUserId, role } = access;
    if (role === "receiver")
        throw new AppError(
            ErrorCode.FORBIDDEN,
            "Received items are read-only",
            403,
        );

    const authorized = recordingReadCondition(session.user.id, access);
    const [recording] = await db
        .select({
            id: recordings.id,
            storagePath: recordings.storagePath,
            fileMd5: recordings.fileMd5,
            cutAt: recordings.cutAt,
            waveformPeaks: recordings.waveformPeaks,
            audioReapedAt: recordings.audioReapedAt,
        })
        .from(recordings)
        .where(authorized)
        .limit(1);

    if (!recording) {
        throw new AppError(
            ErrorCode.RECORDING_NOT_FOUND,
            "Recording not found",
            404,
        );
    }
    if (recording.audioReapedAt) {
        throw new AppError(
            ErrorCode.RECORDING_DATA_REAPED,
            "Audio was removed by your retention policy",
            410,
        );
    }

    const expectedCut = request.headers.get("X-Recording-Cut-At");
    const expectedMd5 = request.headers.get("X-Audio-Md5");
    if (
        (expectedCut !== null &&
            expectedCut !== (recording.cutAt?.toISOString() ?? "")) ||
        (expectedMd5 !== null && expectedMd5 !== recording.fileMd5)
    )
        throw audioChanged();
    if (recording.waveformPeaks) {
        return NextResponse.json({ peaks: recording.waveformPeaks });
    }

    const currentAudio = and(
        authorized,
        audioWriteCondition(recording.fileMd5, recording.cutAt),
        eq(recordings.storagePath, recording.storagePath),
    );
    const storage = await createUserStorageProvider(ownerUserId);
    const audio = await storage.downloadFile(recording.storagePath);
    const peaks = await generateServerWaveform(audio, DEFAULT_BUCKETS);

    if (await storeMissingPeaks(peaks, currentAudio))
        return NextResponse.json({ peaks });

    const [current] = await db
        .select({ peaks: recordings.waveformPeaks })
        .from(recordings)
        .where(currentAudio)
        .limit(1);
    if (!current?.peaks) throw audioChanged();
    return NextResponse.json({ peaks: current.peaks });
});
