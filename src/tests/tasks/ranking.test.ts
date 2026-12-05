import { describe, expect, it } from "vitest";
import {
    rankSimilarTaskCandidates,
    rankTaskCandidates,
    rankTaskSearchCandidates,
    TASK_CANDIDATE_LIMIT,
    type TaskSearchTier,
    topTaskCandidates,
} from "@/lib/tasks/ranking";

function candidate(
    id: string,
    text: string,
    options: {
        assigneePersonId?: string | null;
        statementAt?: Date;
        vector?: Float32Array | null;
        tier?: TaskSearchTier;
    } = {},
) {
    return {
        id,
        text,
        assigneePersonId: options.assigneePersonId ?? null,
        statementAt:
            options.statementAt ?? new Date("2026-10-01T00:00:00.000Z"),
        vector: options.vector,
        tier: options.tier ?? "folder",
    };
}

describe("task candidate ranking", () => {
    it("orders lexicographically by similarity, shared participant, then recency", () => {
        const ranked = rankTaskCandidates({
            itemText: "Prepare the launch pricing page",
            participantPersonIds: ["person-shared"],
            candidates: [
                candidate("recent", "Unrelated work", {
                    statementAt: new Date("2026-10-04T00:00:00.000Z"),
                }),
                candidate("shared", "Unrelated work", {
                    assigneePersonId: "person-shared",
                    statementAt: new Date("2026-10-02T00:00:00.000Z"),
                }),
                candidate("similar", "Prepare the pricing page", {
                    statementAt: new Date("2026-10-01T00:00:00.000Z"),
                }),
                candidate("older-tie", "Completely different", {
                    statementAt: new Date("2026-10-02T00:00:00.000Z"),
                }),
            ],
        });

        expect(ranked.map((entry) => entry.candidate.id)).toEqual([
            "similar",
            "shared",
            "recent",
            "older-tie",
        ]);
        expect(ranked[0]?.similarity).toBeGreaterThan(0);
        expect(ranked[1]).toMatchObject({
            sharedParticipants: 1,
        });
        expect(ranked[2]?.recency).toBeGreaterThan(ranked[3]?.recency ?? 0);
    });

    it("normalizes Czech and English words and ignores their stop words", () => {
        const ranked = rankTaskCandidates({
            itemText: "Připravit návrh pro klienta and send it to the team",
            participantPersonIds: [],
            candidates: [
                candidate("match", "pripravit navrh klienta send team"),
                candidate("other", "objednat oběd"),
            ],
        });

        expect(ranked[0]?.candidate.id).toBe("match");
        expect(ranked[0]?.similarity).toBe(1);
    });

    it("groups complete and partial prefix matches by tier in ranking order", () => {
        const ranked = rankTaskCandidates({
            itemText: "unrelated",
            participantPersonIds: [],
            candidates: [
                candidate("partial", "Mólo crane"),
                candidate("complete", "Inspect the mólo crane"),
                candidate("complete-second", "Inspect mólo rope"),
                candidate("other-partial", "Mólo mooring", { tier: "other" }),
                candidate("other-complete", "Inspect the mólo pole", {
                    tier: "other",
                }),
                candidate("inflected", "Secure the lana"),
                candidate("none", "Book catering"),
            ],
        });

        expect(
            rankTaskSearchCandidates(ranked, "inspect mol").map(
                ({ candidate, group }) => [candidate.id, group],
            ),
        ).toEqual([
            ["complete", "folder"],
            ["complete-second", "folder"],
            ["partial", "folder"],
            ["other-complete", "other"],
            ["other-partial", "other"],
        ]);
        expect(
            rankTaskSearchCandidates(ranked, "lano").map(
                ({ candidate }) => candidate.id,
            ),
        ).toEqual(["inflected"]);
        expect(rankTaskSearchCandidates(ranked, "m")).toEqual([]);
        expect(
            rankTaskSearchCandidates(ranked, "").map(({ group }) => group),
        ).toEqual([
            "folder",
            "folder",
            "folder",
            "folder",
            "folder",
            "other",
            "other",
        ]);
    });

    it("selects the ten closest semantic matches, then shows the folder matches first", () => {
        const candidates = [
            candidate("matching", "Inspect mólo"),
            candidate("partial", "Inspect warehouse"),
            candidate("folder-weak", "Jetty", { tier: "folder" }),
            candidate("folder-strong", "Dock", { tier: "folder" }),
            candidate("distant", "Book catering"),
            candidate("missing", "Shipyard"),
            ...Array.from({ length: 10 }, (_, index) =>
                candidate(`other-${index}`, "Check mooring hardware", {
                    tier: "other",
                }),
            ),
        ];
        const query = "inspect mol";
        const queryVector = Float32Array.of(1, 0);
        const vectors = new Map(
            candidates
                .filter(({ id }) => id !== "missing")
                .map(({ id }) => [id, queryVector]),
        );
        vectors.set("folder-weak", Float32Array.of(0.6, 0.8));
        vectors.set("distant", Float32Array.of(0, 1));
        expect(rankSimilarTaskCandidates(candidates, query, vectors)).toEqual(
            [],
        );
        const results = rankSimilarTaskCandidates(
            candidates,
            query,
            vectors,
            queryVector,
        );
        expect(
            results.map(({ candidate, group }) => [candidate.id, group]),
        ).toEqual([
            ["folder-strong", "similar"],
            ...Array.from({ length: 9 }, (_, index) => [
                `other-${index}`,
                "similar",
            ]),
        ]);
    });

    it("keeps stable ties and caps the prompt list at the exported limit", () => {
        const candidates = Array.from(
            { length: TASK_CANDIDATE_LIMIT + 2 },
            (_, index) => candidate(`task-${index}`, "same words"),
        );
        const input = {
            itemText: "different words",
            participantPersonIds: [] as string[],
            candidates,
        };

        expect(
            rankTaskCandidates(input).map((entry) => entry.candidate.id),
        ).toEqual(candidates.map((entry) => entry.id));
        expect(topTaskCandidates(input)).toHaveLength(TASK_CANDIDATE_LIMIT);
        expect(
            topTaskCandidates(input).map((entry) => entry.candidate.id),
        ).toEqual(
            candidates.slice(0, TASK_CANDIDATE_LIMIT).map((entry) => entry.id),
        );
    });
});
