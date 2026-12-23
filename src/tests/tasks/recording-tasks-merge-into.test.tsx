// @vitest-environment jsdom

import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TaskRequestError } from "@/components/tasks/task-api";
import { useRecordingTasks } from "@/components/tasks/use-recording-tasks";
import type {
    RecordingTasks,
    TaskMatchView,
    TaskView,
} from "@/lib/tasks/tasks";

vi.mock("next-intl", () => ({ useExtracted: () => (text: string) => text }));
vi.mock("sonner", () => ({
    toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

const proposal: TaskView = {
    id: "proposal-merge",
    recordingId: "recording-merge",
    evidenceItemId: "recording-merge",
    evidenceItemKind: "audio",
    status: "proposed",
    text: "Send the signed offer to Acme",
    assignee: null,
    assigneeHasEmail: false,
    assigneeHint: null,
    assigneeCheck: false,
    dueDate: null,
    duePhrase: null,
    quote: null,
    evidenceStartMs: null,
    evidenceAudioAvailable: true,
    evidenceText: null,
    evidenceProvenance: null,
    source: "riffado",
    ticked: true,
    version: 1,
    createdAt: "2026-10-01T10:00:00Z",
    acceptedAt: null,
    statusChangedAt: null,
    canEdit: true,
    canClose: true,
    canUndoMatch: false,
    own: true,
    note: null,
    noteUpdatedAt: null,
    noteBy: null,
    following: false,
    automaticFollow: false,
    canFollow: false,
    canMerge: true,
};

const match: TaskMatchView = {
    id: "match-merge",
    ticked: true,
    version: 1,
    ambiguous: false,
    quote: null,
    evidenceStartMs: null,
    evidenceText: null,
    evidenceProvenance: null,
    candidate: {
        shared: false,
        heldUntilShared: false,
        canEdit: true,
        canClose: true,
        id: "target-merge",
        status: "open",
        text: "Send the offer to Acme",
        assignee: null,
        dueDate: null,
        duePhrase: null,
        homeItem: {
            id: "recording-earlier",
            kind: "audio",
            title: "Weekly call",
            audioAvailable: true,
        },
        quote: null,
        evidenceStartMs: null,
        evidenceText: null,
    },
};

const loaded: RecordingTasks = {
    canEdit: true,
    reviewed: false,
    tasks: [],
    proposals: [proposal],
    updates: [],
    matches: [match],
};

function stubFetch(merge: () => Response) {
    const fetch = vi.fn(async (_url: string, init?: RequestInit) =>
        init?.method === "POST" ? merge() : Response.json(loaded),
    );
    vi.stubGlobal("fetch", fetch);
    return fetch;
}

function reads(fetch: ReturnType<typeof stubFetch>) {
    return fetch.mock.calls.filter(([, init]) => !init?.method).length;
}

async function renderLoaded() {
    const hook = renderHook(() => useRecordingTasks("recording-merge", 0));
    await waitFor(() =>
        expect(hook.result.current.data?.proposals).toHaveLength(1),
    );
    return hook;
}

afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
});

describe("useRecordingTasks mergeInto", () => {
    it("removes the merged proposal and its target's match once the server confirms", async () => {
        const fetch = stubFetch(() =>
            Response.json({ ...match.candidate, version: 2 }),
        );
        const { result } = await renderLoaded();

        let merged: boolean | undefined;
        await act(async () => {
            merged = await result.current.mergeInto(
                proposal.id,
                match.candidate.id,
            );
        });

        expect(merged).toBe(true);
        expect(result.current.data?.proposals).toEqual([]);
        expect(result.current.data?.matches).toEqual([]);
        const post = fetch.mock.calls.find(
            ([, init]) => init?.method === "POST",
        );
        expect(post?.[0]).toBe("/api/recordings/recording-merge/tasks/merge");
        expect(JSON.parse(String(post?.[1]?.body))).toEqual({
            sourceTaskId: proposal.id,
            targetTaskId: match.candidate.id,
        });
        expect(toast.error).not.toHaveBeenCalled();
    });

    it("keeps the proposal and rethrows when the server asks for a disclosure confirmation", async () => {
        const fetch = stubFetch(() =>
            Response.json(
                {
                    error: "Confirm the disclosure",
                    code: "FORBIDDEN",
                    details: { field: "confirmProposalDisclosure" },
                },
                { status: 403 },
            ),
        );
        const { result } = await renderLoaded();
        const readsBefore = reads(fetch);

        let refusal: unknown;
        await act(async () => {
            refusal = await result.current
                .mergeInto(proposal.id, match.candidate.id)
                .catch((error: unknown) => error);
        });

        expect(refusal).toBeInstanceOf(TaskRequestError);
        expect((refusal as TaskRequestError).requiredMergeConfirmation).toBe(
            "confirmProposalDisclosure",
        );
        expect(result.current.data?.proposals).toEqual([proposal]);
        expect(result.current.data?.matches).toEqual([match]);
        expect(toast.error).not.toHaveBeenCalled();
        expect(reads(fetch)).toBe(readsBefore);
    });

    it("keeps the proposal, reports the failure and reloads on any other refusal", async () => {
        const fetch = stubFetch(() =>
            Response.json(
                { error: "The target task was closed", code: "CONFLICT" },
                { status: 409 },
            ),
        );
        const { result } = await renderLoaded();
        const readsBefore = reads(fetch);

        let merged: boolean | undefined;
        await act(async () => {
            merged = await result.current.mergeInto(
                proposal.id,
                match.candidate.id,
            );
        });

        expect(merged).toBe(false);
        expect(result.current.data?.proposals).toEqual([proposal]);
        expect(toast.error).toHaveBeenCalledWith(
            "Someone changed this meanwhile. Reloaded.",
        );
        expect(reads(fetch)).toBe(readsBefore + 1);
    });
});
