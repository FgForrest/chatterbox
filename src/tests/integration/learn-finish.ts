import { eq } from "drizzle-orm";
import { db } from "@/db";
import {
    chatterItems,
    itemProcessing,
    learnRuns,
    processingProfileRevisions,
    processingProfiles,
    recordingFolderAssignments,
    recordingFolders,
    transcriptions,
    users,
} from "@/db/schema";
import { encryptJsonField, encryptText } from "@/lib/encryption/fields";
import { defaultProfileSettings } from "@/lib/profiles/settings";
import { insertRecordings } from "@/tests/integration/items";

export const OWNER = "learn-finish-owner";
export const ITEM = "learn-finish-item";
const PROFILE = "learn-finish-profile";
const REVISION = "learn-finish-revision";

export async function seedLearnFinish(correctAfterLearn = true) {
    await db.delete(users);
    await db.insert(users).values({ id: OWNER, email: "owner@example.test" });
    await insertRecordings(db, {
        id: ITEM,
        userId: OWNER,
        deviceSn: "test",
        plaudFileId: "test",
        filename: encryptText("Test recording"),
        duration: 10000,
        startTime: new Date("2026-10-01T10:00:00Z"),
        endTime: new Date("2026-10-01T10:00:10Z"),
        filesize: 1,
        fileMd5: "0".repeat(32),
        storageType: "local",
        storagePath: "example.mp3",
        plaudVersion: "1",
    });
    const settings = defaultProfileSettings("audio");
    settings.steps.trim.automatic = false;
    settings.steps.learn.automatic = false;
    settings.steps.learn.correctAfterLearn = correctAfterLearn;
    settings.steps.summary.automatic = true;
    await db.insert(processingProfiles).values({
        id: PROFILE,
        ownerUserId: OWNER,
        scope: "personal",
        channel: "audio",
        name: encryptText("Test profile"),
        currentRevisionId: REVISION,
    });
    await db.insert(processingProfileRevisions).values({
        id: REVISION,
        profileId: PROFILE,
        settings: encryptText(JSON.stringify(settings)),
    });
    await db.insert(recordingFolders).values([
        {
            id: "learn-finish-root",
            userId: OWNER,
            name: encryptText("Private"),
            nameHash: "root",
            kind: "private",
        },
        {
            id: "learn-finish-folder",
            userId: OWNER,
            parentId: "learn-finish-root",
            name: encryptText("Meetings"),
            nameHash: "meetings",
            kind: "custom",
        },
    ]);
    await db.insert(recordingFolderAssignments).values({
        itemId: ITEM,
        userId: OWNER,
        folderId: "learn-finish-folder",
    });
    await db.insert(itemProcessing).values({
        itemId: ITEM,
        userId: OWNER,
        view: "private",
        profileId: PROFILE,
        profileRevisionId: REVISION,
        phases: {
            categorize: {
                state: "done",
                reason: "categorized",
                generation: 0,
                at: new Date().toISOString(),
            },
        },
    });
}

export async function readyLearn(source: "plaud" | "riffado", orgId?: string) {
    const [transcript] = await db
        .insert(transcriptions)
        .values({
            recordingId: ITEM,
            userId: OWNER,
            source,
            text: encryptText("A test sentence."),
            turns: encryptJsonField([
                {
                    speaker: "speaker_0",
                    startMs: 0,
                    endMs: 1000,
                    text: "A test sentence.",
                },
            ]),
            provider: "openai",
            model: "test",
            revision: 0,
        })
        .returning();
    const [run] = await db
        .insert(learnRuns)
        .values({
            userId: OWNER,
            scopeUserId: orgId ?? OWNER,
            itemId: ITEM,
            transcriptionId: transcript.id,
            view: orgId ? "org" : "private",
            actorUserId: OWNER,
            trigger: "manual",
            transcriptRevision: 0,
            vocabularyVersion: 0,
            status: "ready",
            profileRevisionId: REVISION,
        })
        .returning();
    return { ...run, transcriptionId: transcript.id };
}

export async function setLearnHold(summaryDueAt: Date) {
    await db
        .update(chatterItems)
        .set({ summaryDueAt })
        .where(eq(chatterItems.id, ITEM));
}
