// @vitest-environment jsdom

import { cleanup, render, screen, within } from "@testing-library/react";
import { createTranslator } from "use-intl/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { messagesForLocale } from "@/lib/i18n/messages";

vi.mock("next-intl/server", () => ({
    getExtracted: vi.fn(async () => (message: string) => message),
    getTranslations: vi.fn(async () =>
        createTranslator({ locale: "en", messages: messagesForLocale("en") }),
    ),
}));
vi.mock("@/components/almanac/changed-facts", () => ({
    ChangedFacts: ({ facts, more }: ChangedFacts) => (
        <p>{`${facts.map((fact) => fact.evidenceId).join()} +${more}`}</p>
    ),
}));
vi.mock("@/lib/knowledge/evidence-review", () => ({
    ownChangedFacts: vi.fn(),
}));
vi.mock("@/components/almanac/organization-twins", () => ({
    OrganizationTwins: ({ twins, more }: Twins) => (
        <p>{`${twins.map((twin) => twin.own.id).join()} +${more}`}</p>
    ),
}));
vi.mock("@/lib/knowledge/organization-twins", () => ({
    organizationTwins: vi.fn(),
}));
vi.mock("@/lib/auth-server", () => ({
    requireAuth: vi.fn(async () => ({
        user: { id: "user-1", email: "person@example.test" },
    })),
}));
vi.mock("@/lib/learn/pending", () => ({ reviewQueue: vi.fn() }));
vi.mock("@/lib/org/config", () => ({
    getOrgUserId: vi.fn(async () => "org"),
    isOrgAccount: vi.fn(async () => false),
}));
vi.mock("@/lib/knowledge/change-proposals", () => ({
    listChangeProposals: vi.fn(async () => []),
}));
vi.mock("@/lib/recordings/change-proposals", () => ({
    listRecordingProposals: vi.fn(async () => []),
}));
vi.mock("@/components/almanac/recording-proposal-list", () => ({
    RecordingProposalList: ({ proposals }: { proposals: { id: string }[] }) => (
        <p>{`recordings ${proposals.map(({ id }) => id).join()}`}</p>
    ),
}));
vi.mock("@/components/almanac/change-proposal-list", () => ({
    ChangeProposalList: ({
        proposals,
        personal,
        focus,
    }: {
        proposals: { id: string }[];
        personal?: boolean;
        focus?: string | null;
    }) => (
        <p>{`proposals ${proposals.map(({ id }) => id).join()} ${personal ? "own" : "org"} ${focus}`}</p>
    ),
}));
vi.mock("@/db", () => ({
    db: {
        select: () => ({
            from: () => ({ where: async () => [{ id: "rec-1" }] }),
        }),
    },
}));
vi.mock("@/lib/tasks/access", () => ({
    taskViewer: vi.fn(async () => ({ kind: "user", userId: "user-1" })),
}));
vi.mock("@/lib/tasks/tasks", () => ({
    recordingsAwaitingTaskReview: vi.fn(),
}));

import ReviewQueuePage from "@/app/(app)/almanac/review/page";
import {
    listChangeProposals,
    type ProposalView,
} from "@/lib/knowledge/change-proposals";
import {
    type ChangedFact,
    type ChangedFacts,
    ownChangedFacts,
} from "@/lib/knowledge/evidence-review";
import {
    type OrganizationTwin,
    organizationTwins,
} from "@/lib/knowledge/organization-twins";
import { reviewQueue } from "@/lib/learn/pending";
import { isOrgAccount } from "@/lib/org/config";
import {
    listRecordingProposals,
    type RecordingProposalView,
} from "@/lib/recordings/change-proposals";
import { recordingsAwaitingTaskReview } from "@/lib/tasks/tasks";

const reviewPage = (search: { proposal?: string } = {}) =>
    ReviewQueuePage({ searchParams: Promise.resolve(search) });

type Twins = Awaited<ReturnType<typeof organizationTwins>>;
const NONE: ChangedFacts = { facts: [], more: 0 };
const changed = (evidenceId: string, more = 0): ChangedFacts => ({
    facts: [{ evidenceId } as ChangedFact],
    more,
});

describe("Waiting for review links", () => {
    beforeEach(() => {
        vi.mocked(ownChangedFacts).mockResolvedValue(NONE);
        vi.mocked(organizationTwins).mockResolvedValue({ twins: [], more: 0 });
        vi.mocked(reviewQueue).mockResolvedValue([]);
        vi.mocked(recordingsAwaitingTaskReview).mockResolvedValue([]);
    });

    afterEach(() => {
        cleanup();
        vi.clearAllMocks();
    });

    it("offers the viewer's own records that may be the Organization's", async () => {
        vi.mocked(organizationTwins).mockResolvedValue({
            twins: [{ own: { id: "e-own" } } as OrganizationTwin],
            more: 2,
        });

        render(await reviewPage());

        expect(
            screen.getByRole("heading", {
                name: "Perhaps the same in the Organization",
            }),
        ).toBeTruthy();
        expect(screen.getByText("e-own +2")).toBeTruthy();
        expect(screen.queryByText("Nothing waits for your review.")).toBeNull();
    });

    it("shows the person their agent's proposals to their own Almanac, decided ones apart", async () => {
        vi.mocked(listChangeProposals).mockResolvedValueOnce([
            { id: "p-open", openChanges: 2 } as ProposalView,
            { id: "p-done", openChanges: 0 } as ProposalView,
        ]);

        render(await reviewPage({ proposal: "p-open" }));

        expect(listChangeProposals).toHaveBeenCalledWith("user-1", "personal");
        expect(screen.getByText("proposals p-open own p-open")).toBeTruthy();
        expect(screen.getByText("proposals p-done own p-open")).toBeTruthy();
        expect(screen.queryByText("Nothing waits for your review.")).toBeNull();
    });

    it("shows what the agent proposed for the person's recordings, decided ones apart", async () => {
        vi.mocked(listRecordingProposals).mockResolvedValueOnce([
            { id: "r-open", openChanges: 1 } as RecordingProposalView,
            { id: "r-done", openChanges: 0 } as RecordingProposalView,
        ]);

        render(await reviewPage());

        expect(listRecordingProposals).toHaveBeenCalledWith("user-1");
        expect(screen.getByText("recordings r-open")).toBeTruthy();
        expect(screen.getByText("recordings r-done")).toBeTruthy();
        expect(screen.queryByText("Nothing waits for your review.")).toBeNull();
    });

    it("asks for no proposals of the Organization account, which has no own Almanac", async () => {
        vi.mocked(isOrgAccount).mockResolvedValueOnce(true);

        render(await reviewPage());

        expect(listChangeProposals).not.toHaveBeenCalled();
        expect(screen.getByText("Nothing waits for your review.")).toBeTruthy();
    });

    it("opens a mail Learn review in the dashboard pane", async () => {
        vi.mocked(reviewQueue).mockResolvedValue([
            {
                id: "mail / 1",
                filename: "Budget reply",
                startTime: new Date(),
                view: "private",
            },
        ]);

        render(await reviewPage());

        expect(
            screen.getByRole("link", { name: "Review" }).getAttribute("href"),
        ).toBe("/dashboard?recording=mail+%2F+1");
    });

    it("deep-links both Organization review sections to their items", async () => {
        vi.mocked(reviewQueue).mockResolvedValue([
            {
                id: "mail-1",
                filename: "Shared mail",
                startTime: new Date(),
                view: "org",
            },
        ]);
        vi.mocked(recordingsAwaitingTaskReview).mockResolvedValue([
            {
                recordingId: "rec-1",
                title: "Shared recording",
                proposals: 1,
                kind: "audio",
            },
        ]);

        render(await reviewPage());

        expect(
            screen
                .getAllByRole("link", {
                    name: "Open the Organization library",
                })
                .map((link) => link.getAttribute("href")),
        ).toEqual([
            "/dashboard?recording=mail-1&view=org",
            "/dashboard?recording=rec-1&view=org",
        ]);
    });
    it("keeps a curator's private reviews and task links alongside shared ones", async () => {
        vi.mocked(reviewQueue).mockResolvedValue([
            {
                id: "shared",
                filename: "Shared review",
                startTime: new Date(),
                view: "org",
            },
            {
                id: "private",
                filename: "Private review",
                startTime: new Date(),
                view: "private",
            },
        ]);
        vi.mocked(recordingsAwaitingTaskReview).mockResolvedValue([
            {
                recordingId: "private-task",
                title: "Private tasks",
                proposals: 1,
                kind: "audio",
            },
        ]);
        render(await reviewPage());
        expect(
            screen
                .getByRole("link", { name: "Open the Organization library" })
                .getAttribute("href"),
        ).toBe("/dashboard?recording=shared&view=org");
        expect(
            screen
                .getAllByRole("link", { name: "Review" })
                .map((link) => link.getAttribute("href")),
        ).toEqual([
            "/dashboard?recording=private",
            "/dashboard?recording=private-task",
        ]);
        expect(reviewQueue).toHaveBeenCalledExactlyOnceWith("user-1");
    });

    it("lists changed facts on the viewer's own recordings, and nothing of the Organization's care", async () => {
        vi.mocked(ownChangedFacts).mockResolvedValue(changed("mine", 3));
        render(await reviewPage());
        const section = (name: string) =>
            within(
                screen
                    .getByRole("heading", { name })
                    .closest("section") as HTMLElement,
            );
        expect(section("Facts to check").getByText("mine +3")).toBeTruthy();
        expect(
            screen.getByText(
                "What waits for you: your own recordings, mail and Almanac.",
            ),
        ).toBeTruthy();
        expect(screen.queryByText("Organization facts to check")).toBeNull();
        expect(screen.queryByText("Relations members suggested")).toBeNull();
        expect(ownChangedFacts).toHaveBeenCalledExactlyOnceWith("user-1");
    });

    it("says nothing waits only when nothing of the viewer's own does", async () => {
        const nothing = "Nothing waits for your review.";
        render(await reviewPage());
        expect(screen.getByText(nothing)).toBeTruthy();
        expect(screen.queryByText(/to check/)).toBeNull();
        cleanup();

        vi.mocked(ownChangedFacts).mockResolvedValue(changed("mine"));
        render(await reviewPage());
        expect(screen.queryByText(nothing)).toBeNull();
        cleanup();

        vi.mocked(ownChangedFacts).mockResolvedValue(NONE);
        vi.mocked(recordingsAwaitingTaskReview).mockResolvedValue([
            {
                recordingId: "rec-1",
                title: "Weekly",
                proposals: 1,
                kind: "audio",
            },
        ]);
        render(await reviewPage());
        expect(screen.queryByText(nothing)).toBeNull();
    });
});
