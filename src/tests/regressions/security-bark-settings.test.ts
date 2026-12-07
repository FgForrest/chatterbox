import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GET, PUT } from "@/app/api/settings/user/route";
import {
    decryptText,
    encryptText,
    isEncryptedText,
} from "@/lib/encryption/fields";
import { AppError, ErrorCode } from "@/lib/errors";

const { dnsLookup, env, limit, requireApiSession, set, values, where } =
    vi.hoisted(() => ({
        dnsLookup: vi.fn(),
        env: { ENCRYPTION_KEY: "ab".repeat(32), IS_HOSTED: true },
        limit: vi.fn(),
        requireApiSession: vi.fn(),
        set: vi.fn(),
        values: vi.fn(),
        where: vi.fn(),
    }));

vi.mock("node:dns/promises", () => ({ lookup: dnsLookup }));
vi.mock("@/lib/env", () => ({ env }));
vi.mock("@/db", () => ({
    db: {
        select: () => ({ from: () => ({ where }) }),
        insert: () => ({ values }),
        update: () => ({ set }),
    },
}));
vi.mock("@/lib/auth-server", () => ({
    requireApiSession,
    requireApiSessionActor: async () => ({
        session: await requireApiSession(),
    }),
}));
vi.mock("@/lib/knowledge/availability", () => ({
    isAutoLearnOffered: () => false,
    isLearnDeploymentAvailable: () => false,
}));
vi.mock("@/lib/profiles/legacy-settings", () => ({
    readLegacySettingsFromProfiles: async () => ({}),
    writeLegacySettingsToProfiles: async () => {},
}));
vi.mock("@/lib/settings/organization", () => ({
    organizationSettingsContext: vi.fn(),
}));
vi.mock("@/lib/posthog-server", () => ({ captureServerException: vi.fn() }));

const settingsUrl = "https://app.example.com/api/settings/user";
const pushUrl = "https://bark.example.com/test-device-key/push";

function save(barkPushUrl: unknown) {
    return PUT(
        new Request(settingsUrl, {
            method: "PUT",
            body: JSON.stringify({ barkPushUrl }),
        }),
    );
}

describe("Bark settings", () => {
    beforeEach(() => {
        vi.resetAllMocks();
        env.IS_HOSTED = true;
        limit.mockResolvedValue([]);
        where.mockReturnValue({ limit });
        set.mockReturnValue({ where });
        requireApiSession.mockResolvedValue({ user: { id: "user-a" } });
        dnsLookup.mockResolvedValue([{ address: "93.184.215.14", family: 4 }]);
    });

    it("returns the settings error envelope before writing a refused URL", async () => {
        dnsLookup.mockResolvedValue([{ address: "192.168.10.1", family: 4 }]);
        const response = await save(pushUrl);

        expect(response.status).toBe(400);
        const body = await response.json();
        expect(body).toMatchObject({
            code: "INVALID_INPUT",
            details: { field: "barkPushUrl" },
        });
        expect(body.error).not.toContain("test-device-key");
        expect(set).not.toHaveBeenCalled();
        expect(values).not.toHaveBeenCalled();
    });

    it("encrypts an eligible URL on insert and returns it to the owner", async () => {
        expect((await save(` ${pushUrl} `)).status).toBe(200);
        const stored = values.mock.calls[0][0].barkPushUrl;
        expect(isEncryptedText(stored)).toBe(true);
        expect(decryptText(stored)).toBe(pushUrl);

        where.mockClear();
        limit.mockResolvedValueOnce([{ barkPushUrl: stored }]);
        const response = await GET(new Request(settingsUrl));
        await expect(response.json()).resolves.toMatchObject({
            barkPushUrl: pushUrl,
            barkPushUrlSet: true,
        });
        const query = new PgDialect().sqlToQuery(where.mock.calls[0][0]);
        expect(query.sql).toContain('"user_settings"."user_id"');
        expect(query.params).toEqual(["user-a"]);
    });

    it("returns legacy plaintext and encrypts the URL when the owner saves it again", async () => {
        env.IS_HOSTED = false;
        const privateUrl = "http://bark.internal:8080/test-device-key/push";
        limit.mockResolvedValueOnce([{ barkPushUrl: privateUrl }]);
        const response = await GET(new Request(settingsUrl));
        await expect(response.json()).resolves.toMatchObject({
            barkPushUrl: privateUrl,
        });

        limit.mockResolvedValueOnce([{ barkPushUrl: privateUrl }]);
        expect((await save(privateUrl)).status).toBe(200);
        const stored = set.mock.calls[0][0].barkPushUrl;
        expect(isEncryptedText(stored)).toBe(true);
        expect(decryptText(stored)).toBe(privateUrl);
        expect(dnsLookup).not.toHaveBeenCalled();
    });

    it.each([
        null,
        "",
    ])("clears a stored URL when the owner saves %j", async (value) => {
        limit.mockResolvedValueOnce([{ barkPushUrl: encryptText(pushUrl) }]);
        expect((await save(value)).status).toBe(200);
        expect(set).toHaveBeenCalledWith(
            expect.objectContaining({ barkPushUrl: null }),
        );
        expect(dnsLookup).not.toHaveBeenCalled();
    });

    it("requires a session before reading the setting", async () => {
        requireApiSession.mockRejectedValue(
            new AppError(ErrorCode.AUTH_SESSION_MISSING, "Unauthorized", 401),
        );
        const response = await GET(new Request(settingsUrl));
        expect(response.status).toBe(401);
        expect(where).not.toHaveBeenCalled();
    });
});
