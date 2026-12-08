// @vitest-environment jsdom

import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import type { ComponentProps } from "react";
import { expect, it, vi } from "vitest";
import type { RecordingList } from "@/components/dashboard/recording-list";
import type { WorkstationDetailPane } from "@/components/dashboard/workstation-detail-pane";
import type { MailDetailPane } from "@/components/mail/mail-detail-pane";
import { processingFixture } from "@/tests/pipeline/processing-fixture";
import {
    assignments,
    folder,
    mock,
    mount,
    openA,
    openB,
    own,
    root,
} from "@/tests/regressions/fixtures/workstation-library";

function pane(): ComponentProps<typeof WorkstationDetailPane> {
    return mock.detail.mock.lastCall?.[0];
}
function list(): ComponentProps<typeof RecordingList> {
    return mock.list.mock.lastCall?.[0];
}
it.each([
    "audio",
    "mail",
] as const)("includes authorized received %s for the local Organization curator, with counts and read-only owner content", async (kind) => {
    const received = {
        ...own,
        kind,
        isOwn: false,
        view: "received" as const,
        filename: `Withheld ${kind}`,
    };
    window.history.replaceState({}, "", "/dashboard?folder=locked");
    mount({
        userId: "org",
        isOrgAccount: true,
        canCurate: true,
        recordings: [received],
    });
    fireEvent.click(
        await screen.findByRole("button", { name: received.filename }),
    );
    expect(list().recordings).toEqual([received]);
    const navigation = mock.tree.mock.lastCall?.[0].navigation;
    expect(navigation.counts.get("locked")).toBe(1);
    expect(navigation.counts.get("org")).toBe(1);
    if (kind === "audio") {
        expect(pane().currentRecording?.view).toBe("received");
        expect(pane()).not.toHaveProperty("currentTranscription");
        expect(pane()).not.toHaveProperty("transcripts");
        expect(pane().transcriptReadOnly).toBe(true);
    } else {
        const mail: ComponentProps<typeof MailDetailPane> =
            mock.mail.mock.lastCall?.[0];
        expect(mail.mail).toEqual(received);
        expect(mail.shared).toBe(false);
    }
    expect(mock.observe).not.toHaveBeenCalled();
});
it("moves open A to B while retaining R, with PATCH and no publication warning", async () => {
    const processing = {
        ...processingFixture({
            itemId: own.id,
            kind: "audio",
            legacy: true,
            manualOnly: false,
            phases: {},
            profile: null,
            placements: [folder, openB].map((entry) => ({
                ...entry,
                path: entry.name,
            })),
            intents: [],
            outputs: { transcript: false, summary: false, learn: false },
            processAgain: false,
            processAgainReason: null,
            learnFindingsWaiting: 0,
            taskReviewWaiting: 0,
            jobs: { transcription: null, summary: null },
            failures: [],
        }),
        access: { role: "owner", shared: true, contentView: "org" },
    };
    vi.stubGlobal(
        "fetch",
        vi.fn(async () => Response.json({ placement: "filed", processing })),
    );
    const initial = [...assignments, { recordingId: own.id, folderId: "a" }];
    mount({
        initialFolderOrganization: {
            folders: [root, { ...folder, access: true }, openA, openB],
            assignments: initial,
        },
    });
    await act(async () => {
        await pane().onMoveBetweenFolders?.(own.id, "a", "b");
    });
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(fetch).toHaveBeenCalledWith(
        "/api/recordings/item/folders",
        expect.objectContaining({
            method: "PATCH",
            body: JSON.stringify({ fromFolderId: "a", toFolderId: "b" }),
        }),
    );
    expect(pane().folderAssignments).toEqual([
        ...assignments,
        { recordingId: own.id, folderId: "b" },
    ]);
});
it.each([
    "filing",
    "move",
])("rolls back a rejected fetch after confirmed %s", async (action) => {
    const fetchMock = vi
        .fn<typeof fetch>()
        .mockRejectedValue(new TypeError("offline"));
    vi.stubGlobal("fetch", fetchMock);
    mount();
    let result!: Promise<unknown>;
    act(() => {
        result = (
            action === "filing"
                ? pane().onAddToFolder(own.id, "b")
                : (pane().onMoveBetweenFolders?.(own.id, folder.id, "b") ??
                  Promise.resolve())
        ).catch((error: unknown) => error);
    });
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.click(
        screen.getByRole("button", { name: "Share with the Organization" }),
    );
    await act(async () => {
        expect(await result).toBeInstanceOf(TypeError);
    });
    expect(fetchMock).toHaveBeenCalledWith(
        "/api/recordings/item/folders",
        expect.objectContaining({
            method: "POST",
            body: JSON.stringify({ folderId: "b" }),
        }),
    );
    expect(pane().folderAssignments).toEqual(assignments);
});
it.each([
    403, 409,
])("refreshes stale filing/move authority after %s without SSE and keeps selection", async (status) => {
    vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
            Response.json(
                {
                    code:
                        status === 403
                            ? "RESTRICTED_FOLDER_NO_ACCESS"
                            : "CONFLICT",
                    error: "refused",
                },
                { status },
            ),
        ),
    );
    const initial = [...assignments, { recordingId: own.id, folderId: "a" }];
    window.history.replaceState({}, "", "/dashboard?recording=item");
    mount({
        initialFolderOrganization: {
            folders: [root, { ...folder, access: true }, openA, openB],
            assignments: initial,
        },
    });
    for (const action of [
        () => pane().onAddToFolder(own.id, "b"),
        () => pane().onMoveBetweenFolders?.(own.id, "a", "b"),
    ]) {
        mock.refresh.mockClear();
        await act(async () => {
            await action()?.catch(() => {});
        });
        await waitFor(() => expect(mock.refresh).toHaveBeenCalledTimes(1));
        expect(pane().folderAssignments).toEqual(initial);
        expect(pane().currentRecording?.id).toBe(own.id);
        expect(
            new URLSearchParams(window.location.search).get("recording"),
        ).toBe(own.id);
    }
});
