// @vitest-environment jsdom

import {
    cleanup,
    fireEvent,
    render,
    screen,
    waitFor,
    within,
} from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfirmDialogProvider } from "@/components/confirm-dialog";
import { openWidget } from "@/components/pipeline/workflow-widget";
import { PlaybackProvider } from "@/components/playback/playback-context";
import {
    type EarlierTaskAnswer,
    earlierTaskCards,
    suggestedOpenAnswer,
} from "@/components/tasks/earlier-task-cards";
import { RecordingTasks as RecordingTasksList } from "@/components/tasks/recording-tasks";
import { TaskReviewLink } from "@/components/tasks/task-review-dialog";
import type { RecordingTasksState } from "@/components/tasks/use-recording-tasks";
import type { TranscriptPlayback } from "@/hooks/use-transcript-follow";
import type { AppLocale } from "@/lib/i18n/config";
import {
    messagesForLocale,
    translatedSourceMessage,
} from "@/lib/i18n/messages";
import type {
    RecordingTasks,
    TaskMatchView,
    TaskUpdateView,
    TaskView,
} from "@/lib/tasks/tasks";

vi.mock("next/navigation", () => ({
    useRouter: () => ({ prefetch: vi.fn() }),
}));

const { locale } = vi.hoisted(() => ({
    locale: { current: "en" as AppLocale },
}));

vi.mock("next-intl", () => ({
    useLocale: () => locale.current,
    useExtracted:
        () =>
        (
            text: string | { id: string; message: string },
            values?: Record<string, string | number>,
        ) => {
            if (typeof text !== "string") {
                const messages: Record<string, string> = messagesForLocale(
                    locale.current,
                );
                return messages[text.id] ?? text.message;
            }
            if (locale.current === "cs-CZ" && text !== "Open") {
                return translatedSourceMessage(locale.current, text, values);
            }
            if (locale.current === "cs-CZ" && text === "Open") {
                return messagesForLocale(locale.current).JfG49w;
            }
            return text.replace(/\{(\w+)\}/g, (_match, key: string) =>
                String(values?.[key] ?? ""),
            );
        },
    useFormatter: () => ({
        dateTime: (value: Date) => value.toISOString().slice(0, 10),
    }),
}));

function task(overrides: Partial<TaskView> = {}): TaskView {
    return {
        id: "proposal-1",
        recordingId: "source-item",
        evidenceItemId: "source-item",
        evidenceItemKind: "audio",
        evidenceAudioAvailable: true,
        status: "proposed",
        text: "Send the revised contract",
        assignee: { personId: "person-1", name: "Ada" },
        assigneeHasEmail: true,
        assigneeHint: null,
        assigneeCheck: false,
        dueDate: "2026-10-22",
        duePhrase: null,
        quote: "I will send the revised contract",
        evidenceStartMs: 12_500,
        evidenceText: null,
        evidenceProvenance: null,
        source: "riffado",
        ticked: true,
        version: 0,
        createdAt: "2026-10-15T10:00:00.000Z",
        acceptedAt: null,
        statusChangedAt: null,
        canEdit: true,
        canClose: true,
        canUndoMatch: false,
        own: false,
        note: null,
        noteUpdatedAt: null,
        noteBy: null,
        following: false,
        automaticFollow: false,
        canFollow: false,
        canMerge: false,
        ...overrides,
    };
}

function match(overrides: Partial<TaskMatchView> = {}): TaskMatchView {
    return {
        id: "match-1",
        ticked: false,
        version: 3,
        ambiguous: false,
        quote: "I will send the revised contract",
        evidenceStartMs: 12_500,
        evidenceText: null,
        evidenceProvenance: null,
        candidate: {
            shared: false,
            heldUntilShared: false,
            canEdit: true,
            canClose: true,
            id: "existing-1",
            status: "open",
            text: "Send the contract",
            assignee: { personId: "person-1", name: "Ada" },
            dueDate: "2026-10-20",
            duePhrase: null,
            homeItem: {
                id: "earlier-item",
                kind: "audio",
                title: "Contract planning",
                audioAvailable: true,
            },
            quote: "I will send the contract",
            evidenceStartMs: 3_000,
            evidenceText: null,
        },
        ...overrides,
    };
}

function update(overrides: Partial<TaskUpdateView> = {}): TaskUpdateView {
    return {
        id: "update-1",
        kind: "due",
        dueDate: "2026-10-29",
        duePhrase: null,
        proposedAssignee: null,
        proposedAssigneeHint: null,
        proposedAssigneeCheck: false,
        quote: "Move it to next Thursday",
        evidenceStartMs: null,
        evidenceText: { segmentIndex: 2, charStart: 8, charEnd: 31 },
        evidenceProvenance: null,
        earlierMention: false,
        ticked: false,
        version: 3,
        reviewerChoice: false,
        task: {
            shared: false,
            heldUntilShared: false,
            canEdit: true,
            canClose: true,
            id: "existing-1",
            recordingId: "earlier-item",
            recordingTitle: "Contract planning",
            text: "Send the contract",
            dueDate: "2026-10-20",
            duePhrase: null,
            assignee: { personId: "person-1", name: "Ada" },
        },
        ...overrides,
    };
}

function state(data: RecordingTasks): RecordingTasksState {
    return {
        itemId: "source-item",
        data,
        failed: false,
        reviewing: true,
        waiting: 1,
        accepting: false,
        update: vi.fn(),
        add: vi.fn(async () => null),
        merge: vi.fn(async () => true),
        mergeInto: vi.fn(async () => true),
        undoMatch: vi.fn(async () => {}),
        cards: earlierTaskCards(data),
        answer: vi.fn(),
        accept: vi.fn(async () => true),
    };
}

function AddTaskHarness({ frame }: { frame: "inline" | "dialog" }) {
    const [data, setData] = useState<RecordingTasks>({
        canEdit: true,
        reviewed: false,
        tasks: [],
        proposals: [task()],
        updates: [],
        matches: [],
    });
    const current = state(data);
    current.add = async () => {
        const added = task({
            id: "new-proposal",
            text: "New task",
            quote: null,
            evidenceStartMs: null,
        });
        setData((value) => ({
            ...value,
            proposals: [...value.proposals, added],
        }));
        return added;
    };
    return (
        <TaskReviewLink
            state={current}
            speakers={[]}
            organizationOnly={false}
            frame={frame}
            showTrigger={false}
            widgetId={`add-task-${frame}`}
        />
    );
}

function reviewData(data: Partial<RecordingTasks>): RecordingTasks {
    return {
        canEdit: true,
        reviewed: false,
        tasks: [],
        proposals: [],
        updates: [],
        matches: [],
        ...data,
    };
}

function openReview(data: Partial<RecordingTasks>, organizationOnly = false) {
    const current = state(reviewData(data));
    render(
        <TaskReviewLink
            state={current}
            speakers={[]}
            organizationOnly={organizationOnly}
        />,
    );
    fireEvent.click(screen.getByRole("button", { name: /Review tasks/ }));
    return current;
}

/** Shows each answer the way the hook does while it is being stored. */
function ReviewWithAnswers({
    initialData,
    frame,
    onAnswer,
}: {
    initialData: RecordingTasks;
    frame: "inline" | "dialog";
    onAnswer: RecordingTasksState["answer"];
}) {
    const [answers, setAnswers] = useState<Record<string, EarlierTaskAnswer>>(
        {},
    );
    const current = state(initialData);
    current.cards = current.cards.map((card) => ({
        ...card,
        answer: answers[card.key] ?? card.answer,
    }));
    current.answer = (card, chosen, change) => {
        if (change) onAnswer(card, chosen, change);
        else onAnswer(card, chosen);
        setAnswers((value) => ({ ...value, [card.key]: chosen }));
    };
    return (
        <TaskReviewLink
            state={current}
            speakers={[]}
            organizationOnly={false}
            frame={frame}
        />
    );
}

afterEach(async () => {
    cleanup();
    locale.current = "en";
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    vi.unstubAllGlobals();
});

it("renders pipeline task review inline and reopens a person-started review", async () => {
    const current = state({
        canEdit: true,
        reviewed: false,
        tasks: [],
        proposals: [task()],
        updates: [],
        matches: [],
    });
    const view = render(
        <TaskReviewLink
            state={current}
            speakers={[]}
            organizationOnly={false}
            frame="inline"
            showTrigger={false}
        />,
    );
    expect(screen.getByRole("heading", { name: /Task review/ })).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();

    view.rerender(
        <TaskReviewLink
            state={current}
            speakers={[]}
            organizationOnly={false}
            frame="dialog"
            showTrigger={false}
        />,
    );
    const reviewHost = document.getElementById("task-review-source-item");
    expect(reviewHost).toBeTruthy();
    (reviewHost as HTMLElement).scrollIntoView = vi.fn();
    openWidget("task-review-source-item");
    await waitFor(() =>
        expect(
            screen.getByRole("dialog", { name: /Task review/ }),
        ).toBeTruthy(),
    );
});

it("confirms undo while explaining that applied task changes stay", async () => {
    const current = state({
        canEdit: true,
        reviewed: true,
        tasks: [
            task({
                id: "linked-task",
                status: "open",
                canUndoMatch: true,
            }),
        ],
        proposals: [],
        updates: [],
        matches: [],
    });
    render(
        <ConfirmDialogProvider>
            <RecordingTasksList
                state={current}
                speakers={[]}
                organizationOnly={false}
                fallback={null}
            />
        </ConfirmDialogProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Undo match" }));
    expect(screen.getByText("Undo this task match?")).toBeTruthy();
    expect(
        screen.getByText(
            "This removes the link from this item. Changes already applied to the task stay.",
        ),
    ).toBeTruthy();
    const buttons = screen.getAllByRole("button", { name: "Undo match" });
    fireEvent.click(buttons[buttons.length - 1] as HTMLElement);
    await waitFor(() => expect(current.undoMatch).toHaveBeenCalledTimes(1));
});

describe.each([
    "inline",
    "dialog",
] as const)("task review behavior in the %s frame", (frame) => {
    function openCards(data: Partial<RecordingTasks>) {
        const onAnswer = vi.fn<RecordingTasksState["answer"]>();
        render(
            <ReviewWithAnswers
                initialData={reviewData(data)}
                frame={frame}
                onAnswer={onAnswer}
            />,
        );
        if (frame === "dialog")
            fireEvent.click(
                screen.getByRole("button", { name: /Review tasks/ }),
            );
        return onAnswer;
    }

    function choice(name: string | RegExp) {
        return screen.getByRole("radio", { name }) as HTMLInputElement;
    }

    function checkedChoices() {
        return (screen.getAllByRole("radio") as HTMLInputElement[]).filter(
            (radio) => radio.checked,
        );
    }

    async function openFrame(current: RecordingTasksState) {
        render(
            <TaskReviewLink
                state={current}
                speakers={[]}
                organizationOnly={false}
                frame={frame}
                showTrigger={false}
                widgetId={`task-review-${frame}`}
            />,
        );
        if (frame === "dialog") {
            fireEvent.click(
                await screen.findByRole("button", { name: "Review" }),
            );
        }
        await screen.findByRole("heading", { name: "Task review" });
    }

    it("keeps the title icon neutral", async () => {
        await openFrame(
            state({
                canEdit: true,
                reviewed: false,
                tasks: [],
                proposals: [],
                updates: [],
                matches: [
                    match(),
                    match({
                        id: "ambiguous",
                        ambiguous: true,
                        quote: "Another mention",
                    }),
                ],
            }),
        );
        const title = screen.getByRole("heading", { name: "Task review" });
        expect(title.querySelector("svg")?.getAttribute("class")).not.toMatch(
            /text-(tasks|primary)/,
        );
    });

    it("ticks, edits, and applies a proposal", async () => {
        const proposal = task();
        const current = state({
            canEdit: true,
            reviewed: false,
            tasks: [],
            proposals: [proposal],
            updates: [],
            matches: [],
        });
        await openFrame(current);

        fireEvent.click(
            screen.getByRole("checkbox", { name: "Keep this task" }),
        );
        expect(current.update).toHaveBeenCalledWith(
            proposal,
            { ticked: false },
            { ticked: false },
        );

        const text = screen.getByRole("textbox", { name: "Task" });
        fireEvent.change(text, {
            target: { value: "Send the final contract" },
        });
        fireEvent.blur(text);
        expect(current.update).toHaveBeenCalledWith(
            proposal,
            { text: "Send the final contract" },
            { text: "Send the final contract" },
        );

        fireEvent.click(screen.getByRole("button", { name: "Save" }));
        expect(current.accept).toHaveBeenCalledTimes(1);
    });

    it("merges a proposal", async () => {
        const current = state({
            canEdit: true,
            reviewed: false,
            tasks: [],
            proposals: [task()],
            updates: [],
            matches: [],
        });
        await openFrame(current);
        expect(
            screen.getByRole("button", {
                name: "Merge into an earlier task",
            }),
        ).toBeTruthy();
        await current.mergeInto("proposal-1", "target-1");
        expect(current.mergeInto).toHaveBeenCalledWith(
            "proposal-1",
            "target-1",
        );
    });

    it.each([
        [false, false],
        [false, true],
        [true, false],
        [true, true],
    ])("group selection ignores non-editable proposals (editable %s, read-only %s)", async (editableTicked, readOnlyTicked) => {
        const editable = task({ ticked: editableTicked });
        const current = state({
            canEdit: true,
            reviewed: false,
            tasks: [],
            proposals: [
                editable,
                task({
                    id: "read-only",
                    text: "Read-only proposal",
                    canEdit: false,
                    ticked: readOnlyTicked,
                }),
            ],
            updates: [],
            matches: [],
        });
        await openFrame(current);
        const group = screen.getByRole("checkbox", {
            name: `${editableTicked ? "Untick" : "Tick"} all: New tasks`,
        });
        expect(group).toHaveProperty("checked", editableTicked);
        expect(group).toHaveProperty("indeterminate", false);
        expect(
            screen.getByText(`${Number(editableTicked)} of 1 selected`),
        ).toBeTruthy();
        fireEvent.click(group);
        expect(current.update).toHaveBeenCalledExactlyOnceWith(
            editable,
            { ticked: !editableTicked },
            { ticked: !editableTicked },
        );
    });

    it("disables group selection when no proposal is editable", async () => {
        const current = state({
            canEdit: true,
            reviewed: false,
            tasks: [],
            proposals: [task({ canEdit: false })],
            updates: [],
            matches: [],
        });
        await openFrame(current);
        const group = screen.getByRole("checkbox", { name: /all: New tasks/ });
        expect(group).toHaveProperty("disabled", true);
        expect(group).toHaveProperty("checked", false);
        expect(screen.getByText("0 of 0 selected")).toBeTruthy();
        fireEvent.click(group);
        expect(current.update).not.toHaveBeenCalled();
    });

    it("shows indeterminate selection across editable proposals only", async () => {
        const unticked = task({ id: "unticked", ticked: false });
        const current = state({
            canEdit: true,
            reviewed: false,
            tasks: [],
            proposals: [
                task(),
                unticked,
                task({ id: "read-only", canEdit: false }),
            ],
            updates: [],
            matches: [],
        });
        await openFrame(current);
        const group = screen.getByRole("checkbox", {
            name: "Tick all: New tasks",
        });
        expect(group).toHaveProperty("indeterminate", true);
        expect(screen.getByText("1 of 2 selected")).toBeTruthy();
        fireEvent.click(group);
        expect(current.update).toHaveBeenCalledExactlyOnceWith(
            unticked,
            { ticked: true },
            { ticked: true },
        );
    });

    it("keeps the proposal when a merge fails", async () => {
        const current = state({
            canEdit: true,
            reviewed: false,
            tasks: [],
            proposals: [task()],
            updates: [],
            matches: [],
        });
        current.mergeInto = vi.fn(async () => false);
        await openFrame(current);
        expect(await current.mergeInto("proposal-1", "target-1")).toBe(false);
        expect(
            screen.getByDisplayValue("Send the revised contract"),
        ).toBeTruthy();
    });

    it("adds directly below the task list and focuses the new task", async () => {
        const scrollIntoView = vi.fn();
        Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
            configurable: true,
            value: scrollIntoView,
        });
        render(<AddTaskHarness frame={frame} />);
        if (frame === "dialog") {
            fireEvent.click(
                await screen.findByRole("button", { name: "Review" }),
            );
        }

        const add = await screen.findByRole("button", { name: "Add task" });
        const footer = screen
            .getByRole("button", { name: "Save" })
            .closest("footer");
        expect(footer).toBeTruthy();
        expect(
            within(footer as HTMLElement).queryByRole("button", {
                name: "Add task",
            }),
        ).toBeNull();
        expect(add.closest("[data-widget-body]")).toBeTruthy();
        expect(add.className).toContain("hover:bg-accent");
        const list = add.previousElementSibling;
        expect(list?.tagName).toBe("UL");
        expect(
            list?.lastElementChild?.getAttribute("data-task-review-card"),
        ).toBe("proposal-1");

        fireEvent.click(add);
        const input = await screen.findByDisplayValue("New task");
        await waitFor(() => expect(document.activeElement).toBe(input));
        expect(scrollIntoView).toHaveBeenCalled();
        expect(
            add.previousElementSibling?.lastElementChild?.getAttribute(
                "data-task-review-card",
            ),
        ).toBe("new-proposal");
    });

    it("keeps Add task in the New tasks section when the list is empty", async () => {
        await openFrame(
            state({
                canEdit: true,
                reviewed: false,
                tasks: [],
                proposals: [],
                updates: [],
                matches: [match()],
            }),
        );

        const add = screen.getByRole("button", { name: "Add task" });
        const section = add.closest("section");
        expect(
            within(section as HTMLElement).getByRole("heading", {
                name: /^New tasks/,
            }),
        ).toBeTruthy();
        expect(section?.querySelector("ul")).toBeNull();
        expect(add.closest("footer")).toBeNull();
    });

    it("hides Add task while merging", async () => {
        await openFrame(
            state({
                canEdit: true,
                reviewed: false,
                tasks: [],
                proposals: [
                    task(),
                    task({ id: "proposal-2", text: "Book the room" }),
                ],
                updates: [],
                matches: [],
            }),
        );
        expect(screen.getByRole("button", { name: "Add task" })).toBeTruthy();

        fireEvent.click(screen.getByRole("button", { name: "Merge…" }));
        expect(screen.queryByRole("button", { name: "Add task" })).toBeNull();

        fireEvent.click(screen.getByRole("button", { name: "Cancel merging" }));
        expect(screen.getByRole("button", { name: "Add task" })).toBeTruthy();
    });

    it("offers the same five choices for every earlier task and selects no suggested change", () => {
        openCards({
            matches: [match()],
            updates: [
                update({ kind: "done", quote: "The contract has been sent" }),
            ],
        });
        expect(
            screen.getByText("You spoke of tasks you already have"),
        ).toBeTruthy();
        expect(
            screen
                .getAllByRole("radio")
                .map((radio) => radio.closest("label")?.textContent),
        ).toEqual([
            "Keep open",
            "Mark as done (suggested)",
            "Cancel task",
            "Create a new one",
            "Do nothing",
        ]);
        expect(checkedChoices()).toEqual([]);
        expect(
            screen.getByText("Chatterbox suggests marking the task as done."),
        ).toBeTruthy();
        expect(screen.getByText(/The contract has been sent/)).toBeTruthy();
        expect(
            screen.getByText(
                "0 new. 1 without a choice, nothing changes there.",
            ),
        ).toBeTruthy();
        expect(
            screen.getByRole("button", { name: "Finish without tasks" }),
        ).toBeTruthy();
    });

    it("says what each choice does and counts it", () => {
        const onAnswer = openCards({
            matches: [match()],
            updates: [update({ kind: "done" })],
        });
        const outcomes: [string | RegExp, string, string][] = [
            [/Mark as done/, "This task is marked as done.", "1 done, 0 new."],
            [
                "Cancel task",
                "This task is cancelled and leaves the open ones.",
                "1 cancelled, 0 new.",
            ],
            [
                "Do nothing",
                "Nothing is created and nothing changes.",
                "0 new, 1 unchanged.",
            ],
            [
                "Create a new one",
                "A new task is made from the quote. The earlier one does not change.",
                "0 new.",
            ],
        ];
        for (const [name, result, summary] of outcomes) {
            fireEvent.click(choice(name));
            expect(checkedChoices()).toEqual([choice(name)]);
            expect(screen.getByText(result)).toBeTruthy();
            expect(screen.getByText(summary)).toBeTruthy();
        }
        expect(onAnswer.mock.calls.map(([, chosen]) => chosen.answer)).toEqual([
            "done",
            "drop",
            "none",
            "new",
        ]);
        expect(screen.getByRole("button", { name: "Save" })).toBeTruthy();
    });

    it("starts a merely mentioned task as kept open and still finishes without tasks", () => {
        openCards({ matches: [match({ ticked: true })] });
        expect(checkedChoices()).toEqual([choice("Keep open")]);
        expect(screen.getByText("1 kept open, 0 new.")).toBeTruthy();
        expect(
            screen.getByRole("button", { name: "Finish without tasks" }),
        ).toBeTruthy();
    });

    it("puts the suggested due date in when the task stays open, and lets it go", () => {
        const onAnswer = openCards({ matches: [match()], updates: [update()] });
        expect(
            screen.getByText("Chatterbox suggests a new due date: 2026-10-29."),
        ).toBeTruthy();
        fireEvent.click(choice(/Keep open/));
        const due = screen.getByLabelText("Due date") as HTMLInputElement;
        expect(due.value).toBe("2026-10-29");
        expect(screen.getByText("(new)")).toBeTruthy();
        expect(screen.getByRole("button", { name: "Save" })).toBeTruthy();

        fireEvent.change(due, { target: { value: "2026-10-20" } });
        expect(onAnswer).toHaveBeenLastCalledWith(
            expect.anything(),
            expect.objectContaining({ answer: "open", dueChanged: false }),
            { dueDate: "2026-10-20" },
        );
        expect(screen.queryByText("(new)")).toBeNull();
    });

    it("asks which of several similar tasks was meant before it can change", () => {
        const second = match({
            id: "match-b",
            ambiguous: true,
            candidate: {
                ...match().candidate,
                id: "existing-2",
                text: "Send the addendum",
            },
        });
        const onAnswer = openCards({
            proposals: [task({ id: "keep-new", ticked: false })],
            alternatives: ["keep-new"],
            matches: [match({ ambiguous: true }), second],
        });
        // The words of the card stay out of the list until a new task is chosen.
        expect(
            document.querySelector('[data-task-review-card="keep-new"]'),
        ).toBeNull();
        for (const name of ["Keep open", "Mark as done", "Cancel task"])
            expect(choice(name).disabled).toBe(true);
        expect(choice("Create a new one").disabled).toBe(false);
        expect(choice("Do nothing").disabled).toBe(false);

        fireEvent.change(
            screen.getByRole("combobox", { name: "Which task was it about?" }),
            { target: { value: "existing-2" } },
        );
        expect(checkedChoices()).toEqual([]);
        fireEvent.click(choice("Mark as done"));
        expect(onAnswer).toHaveBeenLastCalledWith(
            expect.anything(),
            expect.objectContaining({ taskId: "existing-2", answer: "done" }),
        );
        expect(screen.getByText(/This task is marked as done\./)).toBeTruthy();
    });

    it("shows a card's new task among the new ones, and unticking it answers the card", () => {
        const onAnswer = openCards({
            proposals: [task({ id: "from-card", source: "manual" })],
            alternatives: ["from-card"],
            matches: [match({ ambiguous: true })],
        });
        expect(checkedChoices()).toEqual([choice("Create a new one")]);
        fireEvent.click(
            screen.getByRole("checkbox", { name: "Keep this task" }),
        );
        expect(onAnswer).toHaveBeenLastCalledWith(
            expect.objectContaining({ key: "existing-1" }),
            expect.objectContaining({ answer: "none" }),
        );
    });

    it("asks the same about a task heard again without a new mention", () => {
        openCards({ updates: [update({ kind: "drop" })] });
        expect(screen.getAllByRole("radio")).toHaveLength(5);
        expect(
            screen.getByText("Chatterbox suggests cancelling the task."),
        ).toBeTruthy();
    });

    it("says when a change waits for sharing or for someone else", () => {
        openCards({
            matches: [
                match({
                    candidate: { ...match().candidate, heldUntilShared: true },
                }),
            ],
        });
        fireEvent.click(choice("Mark as done"));
        expect(
            screen.getByText("It is marked as done once you share this item."),
        ).toBeTruthy();
        cleanup();
        openCards({
            matches: [
                match({ candidate: { ...match().candidate, canEdit: false } }),
            ],
        });
        fireEvent.click(choice("Cancel task"));
        expect(
            screen.getByText(
                "Whoever decides about this task gets the proposal.",
            ),
        ).toBeTruthy();
    });

    it("shows a cut quote whole on a press", () => {
        openCards({ matches: [match()] });
        const quote = screen.getByRole("button", {
            name: "“I will send the revised contract”",
        });
        expect(quote.getAttribute("aria-expanded")).toBe("false");
        fireEvent.click(quote);
        expect(quote.getAttribute("aria-expanded")).toBe("true");
        fireEvent.keyDown(quote, { key: "Escape" });
        // Only the text closes, not the dialog around it.
        expect(screen.getAllByRole("radio")).toHaveLength(5);
        expect(quote.getAttribute("aria-expanded")).toBe("false");
    });
});

describe("task review rows", () => {
    it("shows non-curators read-only task controls", () => {
        const current = state({
            canEdit: false,
            reviewed: true,
            tasks: [
                task({
                    status: "open",
                    canEdit: false,
                    canClose: false,
                }),
            ],
            proposals: [],
            updates: [],
            matches: [],
        });
        render(
            <RecordingTasksList
                state={current}
                speakers={[]}
                organizationOnly={true}
                fallback={null}
            />,
        );

        expect(screen.queryByRole("checkbox", { name: "Done" })).toBeNull();
        expect(screen.getByRole("img", { name: "Open" })).toBeTruthy();
        expect(
            screen.getByRole("combobox", { name: "Assigned to Ada" }),
        ).toHaveProperty("disabled", true);
        expect(screen.queryByRole("textbox", { name: "Task" })).toBeNull();
        expect(screen.queryByLabelText("Due date")).toBeNull();
        expect(screen.queryByRole("button", { name: "Drop" })).toBeNull();
        expect(screen.queryByRole("button", { name: "Add task" })).toBeNull();
    });

    it("limits review assignees to Organization people", async () => {
        vi.stubGlobal(
            "fetch",
            vi.fn().mockResolvedValue(
                Response.json({
                    people: [
                        {
                            id: "private-person",
                            displayName: "Private Pat",
                            primaryEmail: "pat@example.test",
                            scope: "private",
                        },
                        {
                            id: "org-person",
                            displayName: "Organization Olivia",
                            primaryEmail: "olivia@example.test",
                            scope: "org",
                        },
                    ],
                }),
            ),
        );
        openReview(
            {
                proposals: [task({ assignee: null })],
            },
            true,
        );

        fireEvent.click(
            screen.getByRole("combobox", { name: "Assigned to Nobody" }),
        );

        expect(await screen.findByText("Organization Olivia")).toBeTruthy();
        expect(screen.queryByText("Private Pat")).toBeNull();
    });

    it("plays the words each card is about, one at a time", async () => {
        const listeners = new Set<
            (state: {
                ms: number;
                playing: boolean;
                owner?: string | null;
            }) => void
        >();
        let currentMs = 0;
        const playback: TranscriptPlayback = {
            play: vi.fn((ms, owner) => {
                currentMs = ms;
                for (const listener of listeners) {
                    listener({ ms, playing: true, owner });
                }
            }),
            pause: vi.fn(() => {
                for (const listener of listeners) {
                    listener({ ms: currentMs, playing: false, owner: null });
                }
            }),
            seek: vi.fn(),
            subscribe: vi.fn((next) => {
                listeners.add(next);
                next({ ms: 0, playing: false });
                return () => {
                    listeners.delete(next);
                };
            }),
        };
        const current = state({
            canEdit: true,
            reviewed: false,
            tasks: [],
            proposals: [],
            updates: [
                update({
                    evidenceStartMs: 25_000,
                    evidenceText: null,
                    task: {
                        id: "existing-1",
                        recordingId: "earlier-item",
                        recordingTitle: "Follow-up planning",
                        text: "Confirm contract delivery",
                        dueDate: "2026-10-18",
                        duePhrase: null,
                        assignee: { personId: "person-2", name: "Dana" },
                        shared: false,
                        heldUntilShared: false,
                        canEdit: true,
                        canClose: true,
                    },
                }),
            ],
            matches: [
                match({
                    evidenceStartMs: 40_000,
                    candidate: { ...match().candidate, id: "existing-2" },
                }),
            ],
        });
        render(
            <PlaybackProvider playback={playback}>
                <TaskReviewLink
                    state={current}
                    speakers={[]}
                    organizationOnly={false}
                />
            </PlaybackProvider>,
        );
        fireEvent.click(screen.getByRole("button", { name: /Review tasks/ }));

        const origin = screen.getByText(/^Ada · 2026-10-20$/);
        expect(origin.getAttribute("title")).toContain(
            "From Contract planning",
        );
        expect(origin.getAttribute("title")).toContain(
            "“I will send the contract”",
        );
        fireEvent.click(
            screen.getByRole("button", { name: "Play from 00:40" }),
        );
        // Review evidence starts 15 seconds before the quote's turn.
        expect(playback.play).toHaveBeenCalledWith(
            25_000,
            expect.any(String),
            undefined,
        );
        await screen.findByRole("button", {
            name: "Pause at 00:40",
        });
        expect(
            screen.getAllByRole("button", { name: /Pause at/ }),
        ).toHaveLength(1);

        fireEvent.click(
            screen.getByRole("button", { name: "Play from 00:25" }),
        );
        expect(playback.play).toHaveBeenLastCalledWith(
            10_000,
            expect.any(String),
            undefined,
        );
        expect(
            screen.getByRole("button", { name: "Play from 00:40" }),
        ).toBeTruthy();
        const pause = await screen.findByRole("button", {
            name: "Pause at 00:25",
        });
        expect(
            screen.getAllByRole("button", { name: /Pause at/ }),
        ).toHaveLength(1);
        expect(pause.getAttribute("aria-pressed")).toBe("true");
        fireEvent.click(pause);
        expect(playback.pause).toHaveBeenCalledTimes(1);
        expect(screen.queryByRole("button", { name: /Pause at/ })).toBeNull();

        fireEvent.click(
            screen.getByRole("button", { name: "Play from 00:40" }),
        );
        playback.play(40_000);
        await waitFor(() =>
            expect(
                screen.queryByRole("button", { name: /Pause at/ }),
            ).toBeNull(),
        );
    });

    it("shows an unplaced quote as text without a dead link", () => {
        openReview({
            matches: [
                match({
                    quote: "A completely paraphrased commitment",
                    evidenceStartMs: null,
                    evidenceText: null,
                }),
            ],
        });

        const card = document.querySelector<HTMLElement>(
            '[data-task-review-card="existing-1"]',
        );
        expect(card).toBeTruthy();
        const shown = within(card as HTMLElement);
        expect(
            shown.getByText(/A completely paraphrased commitment/),
        ).toBeTruthy();
        expect(shown.getByText("not found in the transcript")).toBeTruthy();
        expect(shown.queryByRole("link")).toBeNull();
    });

    it("asks once about a match with a change and only lists an earlier mention", () => {
        openReview({
            matches: [match()],
            updates: [
                update(),
                update({
                    id: "earlier-update",
                    kind: "done",
                    earlierMention: true,
                    quote: "It had already been done",
                }),
            ],
        });
        expect(screen.getAllByRole("radiogroup")).toHaveLength(1);
        expect(screen.getByText("Earlier mention")).toBeTruthy();
        expect(
            screen.getByText("Chatterbox suggests a new due date: 2026-10-29."),
        ).toBeTruthy();
    });

    it("suggests a vague deadline and an unsure assignee without choosing them", () => {
        openReview({
            matches: [
                match({
                    candidate: { ...match().candidate, id: "existing-2" },
                }),
            ],
            updates: [
                update({
                    kind: "due_phrase",
                    dueDate: null,
                    duePhrase: "after the client replies",
                }),
                update({
                    id: "assignee-1",
                    kind: "assignee",
                    dueDate: null,
                    proposedAssigneeHint: "Dana",
                    task: { ...update().task, id: "existing-2" },
                    quote: "Dana took this over",
                    evidenceProvenance: "unverified",
                }),
            ],
        });
        expect(
            screen.getByText(
                "Chatterbox suggests a new due date: after the client replies.",
            ),
        ).toBeTruthy();
        expect(
            screen.getByText("Chatterbox suggests a new assignee: Dana."),
        ).toBeTruthy();
        expect(screen.getByText("From a sender nothing verified")).toBeTruthy();
        for (const radio of screen.getAllByRole("radio"))
            expect(radio).toHaveProperty("checked", false);
    });

    it("leaves an unsure name out of a task kept open", () => {
        const [card] = earlierTaskCards(
            reviewData({
                updates: [
                    update({
                        kind: "assignee",
                        proposedAssigneeHint: "Dana",
                    }),
                ],
            }),
        );
        if (!card?.candidates[0]) throw new Error("missing card");
        expect(suggestedOpenAnswer(card.candidates[0])).toMatchObject({
            assignee: { name: "Ada" },
            assigneeChanged: false,
        });
    });

    it("pairs a card only with the task made for it", () => {
        const [card] = earlierTaskCards(
            reviewData({ proposals: [task()], matches: [match()] }),
        );
        expect(card?.proposal).toBeNull();
        expect(card?.answer.answer).toBeNull();
        const [offered] = earlierTaskCards(
            reviewData({
                proposals: [task()],
                alternatives: ["proposal-1"],
                matches: [match()],
            }),
        );
        expect(offered?.answer.answer).toBe("new");
    });

    it("shows the earlier task's answer over a new task that is also ticked", () => {
        const [card] = earlierTaskCards(
            reviewData({
                proposals: [task()],
                alternatives: ["proposal-1"],
                matches: [match({ ticked: true })],
                updates: [update({ kind: "done", ticked: true })],
            }),
        );
        expect(card?.answer.answer).toBe("done");
    });

    it("asks separately about two tasks finished in one sentence", () => {
        const other = { ...match().candidate, id: "existing-2" };
        const both = {
            matches: [
                match({ ambiguous: true }),
                match({ id: "match-2", ambiguous: true, candidate: other }),
            ],
            updates: [
                update({ kind: "done" }),
                update({
                    id: "update-2",
                    kind: "done",
                    task: { ...update().task, id: "existing-2" },
                }),
            ],
        };
        const cards = earlierTaskCards(
            reviewData({
                ...both,
                proposals: [task()],
                alternatives: ["proposal-1"],
            }),
        );
        expect(cards.map((card) => card.key)).toEqual([
            "existing-1",
            "existing-2",
        ]);
        // Neither may claim the new task said with the words of both.
        for (const card of cards)
            expect(card).toMatchObject({
                words: null,
                proposal: null,
                answer: { answer: null },
            });
        expect(
            earlierTaskCards(
                reviewData({ ...both, updates: both.updates.slice(0, 1) }),
            ),
        ).toHaveLength(1);
    });

    it("shows the words a new task is made from", () => {
        openReview({
            proposals: [task({ source: "manual" })],
            alternatives: ["proposal-1"],
            matches: [match()],
            updates: [update({ kind: "done", quote: "That is done" })],
        });
        expect(screen.queryByText("“That is done”")).toBeNull();
        expect(
            screen.getByRole("button", {
                name: "“I will send the revised contract”",
            }),
        ).toBeTruthy();
    });

    it("keeps an unticked card task listed and ticks it through the card", () => {
        const current = openReview({
            proposals: [task({ source: "manual", ticked: false })],
            alternatives: ["proposal-1"],
            matches: [match()],
        });
        fireEvent.click(
            screen.getByRole("checkbox", { name: "Keep this task" }),
        );
        expect(current.answer).toHaveBeenCalledWith(
            expect.objectContaining({ key: "existing-1" }),
            expect.objectContaining({ answer: "new" }),
        );
    });

    it("says that a new value waits for someone else", () => {
        openReview({
            matches: [
                match({
                    ticked: true,
                    candidate: { ...match().candidate, canEdit: false },
                }),
            ],
            updates: [
                update({
                    ticked: true,
                    task: { ...update().task, canEdit: false },
                }),
            ],
        });
        expect(screen.getByText("(proposal)").getAttribute("title")).toBe(
            "Whoever decides about this task gets the proposal.",
        );
    });

    it("shows an earlier mention without an action", () => {
        openReview({ updates: [update({ earlierMention: true })] });

        expect(screen.getByText("Earlier mention")).toBeTruthy();
        expect(
            screen.getByText(
                "No action is offered because newer information already set this field.",
            ),
        ).toBeTruthy();
        expect(screen.queryByRole("checkbox")).toBeNull();
        expect(screen.queryByRole("radio")).toBeNull();
    });

    it("labels unmatched Plaud tasks", () => {
        openReview({ proposals: [task({ source: "plaud" })] });
        expect(
            screen.getByText("Not matched against earlier tasks"),
        ).toBeTruthy();
    });

    it("links mail evidence to its exact text range", () => {
        openReview({
            proposals: [
                task({
                    evidenceItemKind: "mail",
                    evidenceStartMs: null,
                    evidenceText: {
                        segmentIndex: 2,
                        charStart: 8,
                        charEnd: 31,
                    },
                }),
            ],
        });
        expect(
            screen
                .getByRole("link", { name: "Show evidence in mail" })
                .getAttribute("href"),
        ).toBe(
            "/dashboard?recording=source-item&evidenceSegment=2&evidenceStart=8&evidenceEnd=31",
        );
        fireEvent.click(
            screen.getByRole("link", { name: "Show evidence in mail" }),
        );
        expect(screen.queryByRole("dialog")).toBeNull();
    });

    it("loads merge candidates on open and merges a proposal from the keyboard", async () => {
        const fetchMock = vi.fn().mockResolvedValueOnce(
            Response.json({
                candidates: [
                    {
                        id: "target-1",
                        group: "folder",
                        version: 0,
                        text: "Send the contract",
                        assignee: { personId: "person-1", name: "Ada" },
                        dueDate: "2026-10-20",
                        duePhrase: null,
                        homeItem: {
                            id: "earlier-item",
                            kind: "audio",
                            title: "Contract planning",
                            audioAvailable: true,
                        },
                    },
                ],
                nextOffset: null,
            }),
        );
        vi.stubGlobal("fetch", fetchMock);
        const current = openReview({ proposals: [task()] });

        fireEvent.click(
            screen.getByRole("button", { name: "Merge into an earlier task" }),
        );
        await waitFor(() =>
            expect(fetchMock).toHaveBeenCalledWith(
                "/api/recordings/source-item/tasks/merge?q=&offset=0&limit=20&sourceTaskId=proposal-1",
                expect.objectContaining({ signal: expect.any(AbortSignal) }),
            ),
        );
        await screen.findByRole("option", { name: /Send the contract/u });
        const search = await screen.findByRole("combobox", {
            name: "Search earlier tasks",
        });
        fireEvent.keyDown(search, { key: "ArrowDown" });
        fireEvent.keyDown(search, { key: "Enter" });
        fireEvent.click(screen.getByRole("button", { name: "Merge task" }));
        await waitFor(() =>
            expect(current.mergeInto).toHaveBeenCalledWith(
                "proposal-1",
                "target-1",
                undefined,
            ),
        );
    });

    it("loads every merge-candidate page through a keyboard-reachable row", async () => {
        const first = {
            id: "target-1",
            group: "folder",
            version: 0,
            text: "Routine follow-up 1",
            assignee: null,
            dueDate: null,
            duePhrase: null,
            homeItem: {
                id: "earlier-item",
                kind: "audio" as const,
                title: "Contract planning",
                audioAvailable: true,
            },
        };
        const second = { ...first, id: "target-21", text: "Exact result" };
        const fetchMock = vi
            .fn()
            .mockResolvedValueOnce(
                Response.json({
                    candidates: [first],
                    nextOffset: 20,
                    remaining: [{ id: second.id, group: second.group }],
                }),
            )
            .mockResolvedValueOnce(
                Response.json({ candidates: [second], nextOffset: null }),
            );
        vi.stubGlobal("fetch", fetchMock);
        openReview({ proposals: [task()] });

        fireEvent.click(
            screen.getByRole("button", { name: "Merge into an earlier task" }),
        );
        const more = await screen.findByRole("button", {
            name: "Show more tasks",
        });
        more.focus();
        expect(document.activeElement).toBe(more);
        fireEvent.click(more);

        expect(await screen.findByText("Exact result")).toBeTruthy();
        expect(fetchMock).toHaveBeenLastCalledWith(
            "/api/recordings/source-item/tasks/merge?q=&offset=20&limit=20&sourceTaskId=proposal-1&id=target-21",
            expect.objectContaining({ signal: expect.any(AbortSignal) }),
        );
    });

    it("gives every Stage 4a dialog an accessible description", async () => {
        const consoleError = vi
            .spyOn(console, "error")
            .mockImplementation(() => undefined);
        const fetchMock = vi
            .fn()
            .mockResolvedValue(
                Response.json({ candidates: [], nextOffset: null }),
            );
        vi.stubGlobal("fetch", fetchMock);
        openReview({ proposals: [task()] });
        fireEvent.click(
            screen.getByRole("button", { name: "Merge into an earlier task" }),
        );
        await screen.findByText("Choose the open task that should remain.");

        expect(
            consoleError.mock.calls.some((call) =>
                call.some((part) => String(part).includes("Description")),
            ),
        ).toBe(false);
    });
});
