// @vitest-environment jsdom

import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { plainAnswer } from "@/components/tasks/earlier-task-cards";
import { useRecordingTasks } from "@/components/tasks/use-recording-tasks";
import type {
    RecordingTasks,
    TaskMatchView,
    TaskUpdateView,
} from "@/lib/tasks/tasks";

vi.mock("next-intl", () => ({ useExtracted: () => (text: string) => text }));
vi.mock("sonner", () => ({
    toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

const rights = {
    shared: false,
    heldUntilShared: false,
    canEdit: true,
    canClose: true,
};

function match(ticked: boolean): TaskMatchView {
    return {
        id: "match",
        ticked,
        version: 1,
        ambiguous: false,
        quote: "the offer",
        evidenceStartMs: 1_000,
        evidenceText: null,
        evidenceProvenance: null,
        candidate: {
            ...rights,
            id: "earlier",
            status: "open",
            text: "Send the offer",
            assignee: null,
            dueDate: null,
            duePhrase: null,
            homeItem: null,
            quote: null,
            evidenceStartMs: null,
            evidenceText: null,
        },
    };
}

const done: TaskUpdateView = {
    id: "made-by-answer",
    kind: "done",
    dueDate: null,
    duePhrase: null,
    proposedAssignee: null,
    proposedAssigneeHint: null,
    proposedAssigneeCheck: false,
    quote: "the offer",
    evidenceStartMs: 1_000,
    evidenceText: null,
    evidenceProvenance: null,
    earlierMention: false,
    reviewerChoice: true,
    ticked: true,
    version: 1,
    task: {
        ...rights,
        id: "earlier",
        recordingId: null,
        recordingTitle: null,
        text: "Send the offer",
        dueDate: null,
        duePhrase: null,
        assignee: null,
    },
};

function review(
    ticked: boolean,
    updates: TaskUpdateView[] = [],
): RecordingTasks {
    return {
        canEdit: true,
        reviewed: false,
        tasks: [],
        proposals: [],
        updates,
        matches: [match(ticked)],
    };
}

async function renderReview(answer: () => Response | Promise<Response>) {
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.method === "PUT") return answer();
        if (url.endsWith("/accept"))
            return Response.json({
                accepted: 0,
                rejected: 0,
                updatesApplied: 1,
                updatesSkipped: 0,
            });
        return Response.json(review(true));
    });
    vi.stubGlobal("fetch", fetch);
    const hook = renderHook(() => useRecordingTasks("recording", 0));
    await waitFor(() => expect(hook.result.current.cards).toHaveLength(1));
    return { hook, fetch };
}

function choose(
    hook: Awaited<ReturnType<typeof renderReview>>["hook"],
    kind: "done" | "none",
) {
    const [card] = hook.result.current.cards;
    if (!card) throw new Error("missing card");
    act(() =>
        hook.result.current.answer(card, plainAnswer(card.candidates[0], kind)),
    );
}

function shownAnswer(hook: Awaited<ReturnType<typeof renderReview>>["hook"]) {
    return hook.result.current.cards[0]?.answer.answer;
}

afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
});

describe("useRecordingTasks answer", () => {
    it("shows an answer at once and finishes with the rows it made", async () => {
        let respond!: (response: Response) => void;
        const { hook, fetch } = await renderReview(
            () =>
                new Promise<Response>((resolve) => {
                    respond = resolve;
                }),
        );
        choose(hook, "done");
        expect(shownAnswer(hook)).toBe("done");
        let accepted!: Promise<boolean>;
        act(() => {
            accepted = hook.result.current.accept();
        });
        await waitFor(() => expect(respond).toBeTypeOf("function"));
        expect(fetch.mock.calls.some(([url]) => url.endsWith("/accept"))).toBe(
            false,
        );
        await act(async () => {
            respond(Response.json(review(true, [done])));
            await accepted;
        });
        const sent = fetch.mock.calls.find(([url]) => url.endsWith("/accept"));
        expect(JSON.parse(String(sent?.[1]?.body))).toEqual({
            proposals: [],
            updates: ["made-by-answer"],
            matches: ["match"],
        });
    });

    it("keeps showing Do nothing, which is stored like no answer", async () => {
        const { hook } = await renderReview(() => Response.json(review(false)));
        choose(hook, "none");
        await waitFor(() =>
            expect(hook.result.current.data?.matches[0]?.ticked).toBe(false),
        );
        expect(shownAnswer(hook)).toBe("none");
    });

    it("does not finish with an answer that was not stored", async () => {
        const { hook, fetch } = await renderReview(() =>
            Response.json({ error: "Broken" }, { status: 500 }),
        );
        choose(hook, "none");
        let finished: boolean | undefined;
        await act(async () => {
            finished = await hook.result.current.accept();
        });
        expect(finished).toBe(false);
        expect(fetch.mock.calls.some(([url]) => url.endsWith("/accept"))).toBe(
            false,
        );
        expect(shownAnswer(hook)).toBe("open");
    });

    it("does not finish when only the later of two writes was stored", async () => {
        let calls = 0;
        const { hook, fetch } = await renderReview(() => {
            calls += 1;
            return calls === 1
                ? Response.json({ error: "Broken" }, { status: 500 })
                : Response.json(review(true, [done]));
        });
        choose(hook, "none");
        choose(hook, "done");
        let finished: boolean | undefined;
        await act(async () => {
            finished = await hook.result.current.accept();
        });
        expect(calls).toBe(2);
        expect(finished).toBe(false);
        expect(fetch.mock.calls.some(([url]) => url.endsWith("/accept"))).toBe(
            false,
        );
    });

    it("shows what another tab stored over Do nothing", async () => {
        const { hook, fetch } = await renderReview(() =>
            Response.json(review(false)),
        );
        choose(hook, "none");
        await waitFor(() =>
            expect(hook.result.current.data?.matches[0]?.ticked).toBe(false),
        );
        fetch.mockImplementation(async () =>
            Response.json(review(true, [done])),
        );
        await act(async () => {
            await hook.result.current.refresh?.();
        });
        expect(shownAnswer(hook)).toBe("done");
    });

    it("keeps another card's answer when one is refused", async () => {
        const other = match(false);
        const two = {
            ...review(false),
            matches: [
                match(true),
                {
                    ...other,
                    id: "match-2",
                    candidate: { ...other.candidate, id: "second" },
                },
            ],
        };
        const fetch = vi.fn(async (_url: string, init?: RequestInit) => {
            if (init?.method !== "PUT") return Response.json(two);
            const { taskIds } = JSON.parse(String(init.body));
            return taskIds[0] === "second"
                ? Response.json(two)
                : Response.json({ error: "Changed" }, { status: 409 });
        });
        vi.stubGlobal("fetch", fetch);
        const hook = renderHook(() => useRecordingTasks("recording", 0));
        await waitFor(() => expect(hook.result.current.cards).toHaveLength(2));
        const [first, second] = hook.result.current.cards;
        if (!first || !second) throw new Error("missing cards");
        await act(async () => {
            hook.result.current.answer(
                second,
                plainAnswer(second.candidates[0], "none"),
            );
        });
        await act(async () => {
            hook.result.current.answer(
                first,
                plainAnswer(first.candidates[0], "done"),
            );
        });
        await waitFor(() =>
            expect(
                hook.result.current.cards.map((card) => card.answer.answer),
            ).toEqual(["open", "none"]),
        );
    });

    it("goes back to the stored answer when the server refuses", async () => {
        const { hook } = await renderReview(() =>
            Response.json({ error: "Changed" }, { status: 409 }),
        );
        choose(hook, "done");
        await waitFor(() => expect(shownAnswer(hook)).toBe("open"));
    });
});
