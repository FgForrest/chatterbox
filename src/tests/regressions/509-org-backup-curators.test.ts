import { Readable } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
    createExportJob: vi.fn(),
    getActiveExportJobForUser: vi.fn(),
    getExportJobForUser: vi.fn(),
    getRecentCompletedExportJobForUser: vi.fn(),
    listExportJobsForUser: vi.fn(),
    getOrgUserId: vi.fn(),
    isOrgAccount: vi.fn(),
    isOrgScopeEnabled: vi.fn(),
    isOrgScopeVisible: vi.fn(),
    requireApiSessionActor: vi.fn(),
    isIdpAuthorization: vi.fn(),
    holderAccess: vi.fn(),
    backupStorageType: vi.fn(),
    downloadStream: vi.fn(),
    getSignedUrl: vi.fn(),
    env: { IS_HOSTED: false },
}));

vi.mock("@/lib/auth-server", () => ({
    requireApiSession: async () =>
        (await mocks.requireApiSessionActor()).session,
    requireApiSessionActor: mocks.requireApiSessionActor,
}));
vi.mock("@/db/queries/export-jobs", () => ({
    EXPORT_COOLDOWN_MS: 86_400_000,
    createExportJob: mocks.createExportJob,
    getActiveExportJobForUser: mocks.getActiveExportJobForUser,
    getExportJobForUser: mocks.getExportJobForUser,
    getRecentCompletedExportJobForUser:
        mocks.getRecentCompletedExportJobForUser,
    listExportJobsForUser: mocks.listExportJobsForUser,
}));
vi.mock("@/lib/org/config", () => ({
    getOrgUserId: mocks.getOrgUserId,
    isOrgAccount: mocks.isOrgAccount,
    isOrgScopeEnabled: mocks.isOrgScopeEnabled,
    isOrgScopeVisible: mocks.isOrgScopeVisible,
}));
vi.mock("@/lib/identity/factory", () => ({
    isIdpAuthorization: mocks.isIdpAuthorization,
}));
vi.mock("@/lib/authz/access-state", () => ({
    holderAccess: mocks.holderAccess,
}));
vi.mock("@/lib/storage/factory", () => ({
    backupStorageType: mocks.backupStorageType,
    createBackupStorageProvider: () => ({
        downloadStream: mocks.downloadStream,
        getSignedUrl: mocks.getSignedUrl,
    }),
}));
vi.mock("@/lib/env", () => ({ env: mocks.env }));
vi.mock("@/lib/posthog-server", () => ({
    captureServerEvent: vi.fn(),
    captureServerException: vi.fn(),
}));

import { GET as download } from "@/app/api/backup/[jobId]/download/route";
import { GET as poll } from "@/app/api/backup/[jobId]/route";
import { GET, POST } from "@/app/api/backup/route";
import { PUBLISHED_BACKUP_CLAIM_PREFIX } from "@/lib/export/job-policy";

const ORG_URL = "https://app.example.test/api/backup?view=org";
const PERSONAL_URL = "https://app.example.test/api/backup";
const COMPLETED_ID = "completed";
const COMPLETED_URL = `${PERSONAL_URL}/${COMPLETED_ID}`;
const CONTEXT = { params: Promise.resolve({ jobId: COMPLETED_ID }) };

function completedJob(claimToken = `${PUBLISHED_BACKUP_CLAIM_PREFIX}token`) {
    return {
        id: COMPLETED_ID,
        userId: "org",
        requestedByUserId: "first-curator",
        claimToken,
        storageKey: `exports/org/${COMPLETED_ID}-${claimToken}.zip`,
        status: "completed",
        completedAt: new Date(),
        createdAt: new Date(),
        expiresAt: null,
    };
}

function signIn(id: string, capabilities: string[]) {
    mocks.requireApiSessionActor.mockResolvedValue({
        session: { user: { id } },
        actor: {
            kind: "user",
            actorId: id,
            capabilities: new Set(capabilities),
        },
    });
}

describe("Organization backups", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.env.IS_HOSTED = false;
        mocks.isOrgScopeEnabled.mockReturnValue(true);
        mocks.isOrgScopeVisible.mockReturnValue(true);
        mocks.getOrgUserId.mockResolvedValue("org");
        mocks.isOrgAccount.mockImplementation(
            async (id: string) => id === "org",
        );
        mocks.isIdpAuthorization.mockReturnValue(true);
        mocks.holderAccess.mockResolvedValue({
            ok: true,
            capabilities: new Set(["use", "org.curate"]),
        });
        mocks.getActiveExportJobForUser.mockResolvedValue(null);
        mocks.getExportJobForUser.mockImplementation(
            async (_id: string, owner: string, publishedOnly?: boolean) =>
                owner === "org" && publishedOnly ? completedJob() : null,
        );
        mocks.backupStorageType.mockReturnValue("local");
        mocks.listExportJobsForUser.mockResolvedValue([]);
        mocks.createExportJob.mockImplementation(
            async (
                _owner: string,
                options?: { requestedByUserId?: string },
            ) => ({
                id: "job",
                status: "pending",
                createdAt: new Date(),
                requestedByUserId: options?.requestedByUserId ?? null,
            }),
        );
        signIn("curator", ["use", "org.curate"]);
    });

    it("queues under the Organization and retains the requesting curator", async () => {
        const response = await POST(new Request(ORG_URL, { method: "POST" }));

        expect(response.status).toBe(202);
        expect(mocks.getActiveExportJobForUser).toHaveBeenCalledWith("org");
        expect(mocks.createExportJob).toHaveBeenCalledWith("org", {
            requestedByUserId: "curator",
        });
    });

    it("lists Organization jobs in the Organization view", async () => {
        const response = await GET(new Request(ORG_URL));

        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ scope: "organization" });
        expect(mocks.listExportJobsForUser).toHaveBeenCalledWith(
            "org",
            10,
            true,
        );
    });

    it("refuses a session whose holder has lost curation before create or list", async () => {
        mocks.holderAccess.mockResolvedValue({
            ok: true,
            capabilities: new Set(["use"]),
        });
        const created = await POST(new Request(ORG_URL, { method: "POST" }));
        const listed = await GET(new Request(ORG_URL));
        expect.soft(created.status).toBe(403);
        expect.soft(listed.status).toBe(403);
        expect.soft(mocks.createExportJob).not.toHaveBeenCalled();
        expect(mocks.listExportJobsForUser).not.toHaveBeenCalled();
    });

    it.each([
        "use",
        "org.curate",
    ])("checks session and holder rights when polling or downloading without %s", async (capability) => {
        const remaining = capability === "use" ? "org.curate" : "use";
        const check = async () => {
            expect(
                (await poll(new Request(COMPLETED_URL), CONTEXT)).status,
            ).toBe(404);
            expect(
                (
                    await download(
                        new Request(`${COMPLETED_URL}/download`),
                        CONTEXT,
                    )
                ).status,
            ).toBe(404);
            expect(mocks.downloadStream).not.toHaveBeenCalled();
            expect(mocks.getSignedUrl).not.toHaveBeenCalled();
        };
        signIn("curator", [remaining]);
        await check();

        signIn("curator", ["use", "org.curate"]);
        mocks.holderAccess.mockResolvedValue(
            capability === "use"
                ? { ok: false, reason: "no_use" }
                : { ok: true, capabilities: new Set([remaining]) },
        );
        await check();
    });

    it("streams a current archive locally and refuses a completed archive from the previous policy", async () => {
        mocks.downloadStream.mockResolvedValue(
            Readable.from([Buffer.from("zip")]),
        );
        const response = await download(
            new Request(`${COMPLETED_URL}/download`),
            CONTEXT,
        );
        expect(response.status).toBe(200);
        expect(await response.text()).toBe("zip");

        mocks.downloadStream.mockClear();
        mocks.getExportJobForUser
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce(completedJob("published-old"));
        expect(
            (await download(new Request(`${COMPLETED_URL}/download`), CONTEXT))
                .status,
        ).toBe(404);
        expect(mocks.downloadStream).not.toHaveBeenCalled();
    });

    it.each([
        "active lookup",
        "insert race",
    ])("refuses a full backup against a delegated job after %s", async (source) => {
        mocks.isIdpAuthorization.mockReturnValue(false);
        signIn("org", ["use"]);
        const active = {
            id: "delegated",
            requestedByUserId: "curator",
            status: "pending",
            createdAt: new Date(),
        };
        if (source === "active lookup") {
            mocks.getActiveExportJobForUser.mockResolvedValueOnce(active);
        } else {
            mocks.createExportJob.mockResolvedValueOnce(active);
        }
        const response = await POST(
            new Request(PERSONAL_URL, { method: "POST" }),
        );
        expect(response.status).toBe(409);
        const conflict = await response.json();
        expect(conflict).toMatchObject({
            error: expect.stringContaining(
                "curator-requested Organization backup",
            ),
            details: { backupScopeConflict: true },
        });
        expect(conflict).not.toHaveProperty("job");
        expect(mocks.createExportJob).toHaveBeenCalledTimes(
            source === "active lookup" ? 0 : 1,
        );
    });

    it.each([
        ["use"],
        ["org.curate"],
    ])("refuses an Organization backup with only %s", async (capability) => {
        signIn("member", [capability]);

        const response = await POST(new Request(ORG_URL, { method: "POST" }));

        expect(response.status).toBe(403);
        expect(mocks.createExportJob).not.toHaveBeenCalled();
    });

    it("retains a curator's personal backup outside the Organization view", async () => {
        const response = await POST(
            new Request(PERSONAL_URL, { method: "POST" }),
        );

        expect(response.status).toBe(202);
        expect(mocks.createExportJob).toHaveBeenCalledWith("curator");
    });

    it("retains the Organization account's backup in local authorization mode", async () => {
        mocks.isIdpAuthorization.mockReturnValue(false);
        signIn("org", ["use"]);

        const response = await POST(
            new Request(PERSONAL_URL, { method: "POST" }),
        );

        expect(response.status).toBe(202);
        expect(mocks.createExportJob).toHaveBeenCalledWith("org");
    });

    it("refuses a member trying to use the Organization view in local authorization mode", async () => {
        mocks.isIdpAuthorization.mockReturnValue(false);

        const response = await POST(new Request(ORG_URL, { method: "POST" }));

        expect(response.status).toBe(403);
        expect(mocks.createExportJob).not.toHaveBeenCalled();
    });

    it.each([
        "active lookup",
        "insert race",
    ])("refuses a delegated backup against a full job after %s", async (source) => {
        const active = {
            id: "account-only",
            status: "pending",
            createdAt: new Date(),
            requestedByUserId: null,
        };
        if (source === "active lookup") {
            mocks.getActiveExportJobForUser.mockResolvedValueOnce(active);
        } else {
            mocks.createExportJob.mockResolvedValueOnce(active);
        }

        const response = await POST(new Request(ORG_URL, { method: "POST" }));

        expect(response.status).toBe(409);
        const conflict = await response.json();
        expect(conflict).toMatchObject({
            error: expect.stringContaining("full Organization backup"),
            details: { backupScopeConflict: true },
        });
        expect(conflict).not.toHaveProperty("job");
        expect(mocks.createExportJob).toHaveBeenCalledTimes(
            source === "active lookup" ? 0 : 1,
        );
    });

    it("looks up the hosted cooldown under the Organization even when a different curator requests a backup", async () => {
        mocks.env.IS_HOSTED = true;
        mocks.getRecentCompletedExportJobForUser.mockResolvedValueOnce(
            completedJob(),
        );
        signIn("second-curator", ["use", "org.curate"]);

        const response = await POST(new Request(ORG_URL, { method: "POST" }));

        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({
            job: { id: "completed", status: "completed" },
        });
        expect(mocks.getRecentCompletedExportJobForUser).toHaveBeenCalledWith(
            "org",
        );
        expect(mocks.createExportJob).not.toHaveBeenCalled();
    });

    it("retains the 409 when the Organization is hidden", async () => {
        mocks.isOrgScopeVisible.mockReturnValue(false);
        mocks.isOrgScopeEnabled.mockReturnValue(false);
        signIn("org", ["use"]);

        const response = await POST(
            new Request(PERSONAL_URL, { method: "POST" }),
        );

        expect(response.status).toBe(409);
        expect(mocks.createExportJob).not.toHaveBeenCalled();
    });
});
