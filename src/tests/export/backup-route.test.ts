import { beforeEach, describe, expect, it, vi } from "vitest";

const { queriesMock } = vi.hoisted(() => ({
    queriesMock: {
        createExportJob: vi.fn(),
        getActiveExportJobForUser: vi.fn(),
        listExportJobsForUser: vi.fn(),
    },
}));

// Every caller here is an ordinary account: its own content.
vi.mock("@/lib/export/resolve-archive-scope", () => ({
    resolveArchiveScope: async (userId: string) => ({
        kind: "personal",
        userId,
    }),
    archiveScopeKind: async () => "personal",
}));
vi.mock("@/db/queries/export-jobs", () => queriesMock);
vi.mock("@/db", () => ({ db: {} }));
vi.mock("@/lib/auth-server", () => ({
    requireApiSession: vi.fn().mockResolvedValue({ user: { id: "user-1" } }),
}));
vi.mock("@/lib/env", () => ({ env: {} }));

import { POST } from "@/app/api/backup/route";

function job(overrides: Partial<Record<string, unknown>> = {}) {
    return {
        id: "job-new",
        userId: "user-1",
        status: "pending",
        storageKey: null,
        fileSize: null,
        recordingCount: null,
        errorMessage: null,
        attempts: 0,
        createdAt: new Date(),
        startedAt: null,
        completedAt: null,
        expiresAt: null,
        ...overrides,
    };
}

async function post() {
    const response = await POST(
        new Request("https://app.example.com/api/backup", { method: "POST" }),
    );
    return { status: response.status, body: await response.json() };
}

describe("POST /api/backup", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        queriesMock.getActiveExportJobForUser.mockResolvedValue(null);
        queriesMock.createExportJob.mockResolvedValue(job());
    });

    it("queues a new archive when none is being built", async () => {
        const { status, body } = await post();

        expect(status).toBe(202);
        expect(body.job.id).toBe("job-new");
        expect(queriesMock.createExportJob).toHaveBeenCalledWith("user-1");
    });

    it("hands back a backup being built", async () => {
        queriesMock.getActiveExportJobForUser.mockResolvedValue(
            job({ id: "job-running", status: "processing" }),
        );

        const { status, body } = await post();

        expect(status).toBe(202);
        expect(body.job.id).toBe("job-running");
        expect(queriesMock.createExportJob).not.toHaveBeenCalled();
    });
});
