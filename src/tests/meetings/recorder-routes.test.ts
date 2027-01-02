import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
    gate: vi.fn(),
    list: vi.fn(),
    get: vi.fn(),
    point: vi.fn(),
    match: vi.fn(),
    presence: vi.fn(),
    consumeLimit: vi.fn(),
    clientIp: vi.fn(),
}));
vi.mock("@/lib/auth-server", () => ({ requireApiSession: vi.fn() }));
vi.mock("@/db", () => ({ db: {} }));
vi.mock("@/db/queries/recorder-credentials", () => ({
    claimInstallation: vi.fn(async () => {}),
}));
vi.mock("@/db/queries/recorder-rooms", () => ({
    removeRecorderPresence: vi.fn(),
}));
vi.mock("@/lib/recording-sessions/offline-key", () => ({
    getOrCreateRecorderOfflineKey: async () => ({
        kid: "test-kid",
        alg: "ECDH-P256-HKDF-SHA256-A256GCM",
        publicKey: "test-public-key",
    }),
}));
vi.mock("@/lib/org/config", () => ({ isOrgScopeVisible: () => true }));
vi.mock("@/lib/recording-sessions/route-gate", () => ({
    gateRecordingSessionRequest: mocks.gate,
}));
vi.mock("@/lib/meetings/service", () => ({
    listMeetings: mocks.list,
    reminderMeetings: mocks.list,
    getMeeting: mocks.get,
    addPoint: mocks.point,
    changePoint: mocks.point,
    meetingFolderPaths: async () => () => "Private / Acme",
}));
vi.mock("@/lib/meetings/rooms", () => ({
    matchRecorderRoom: mocks.match,
    recorderPanelPresence: mocks.presence,
}));
vi.mock("@/lib/env", () => ({
    env: { BETTER_AUTH_SECRET: "recorder-routes-test-secret" },
}));
vi.mock("@/db/queries/rate-limit", () => ({ upsertRateLimitBucket: vi.fn() }));
vi.mock("@/lib/rate-limit", async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    consumeRateLimitBucket: mocks.consumeLimit,
    getClientIp: mocks.clientIp,
}));
vi.mock("@/lib/recorder/config", () => ({
    getRecorderServerConfig: () => ({}),
    serializeRecorderServerConfig: () => ({ noticeText: "Recording notice" }),
}));

import { PATCH as patchPoint } from "@/app/api/v1/recorder/agendas/[id]/points/[pointId]/route";
import { POST as add } from "@/app/api/v1/recorder/agendas/[id]/points/route";
import { GET as detail } from "@/app/api/v1/recorder/agendas/[id]/route";
import { GET as match } from "@/app/api/v1/recorder/agendas/match/route";
import {
    DELETE as leave,
    POST as presence,
} from "@/app/api/v1/recorder/agendas/presence/route";
import { GET as agendas } from "@/app/api/v1/recorder/agendas/route";
import { GET as config } from "@/app/api/v1/recorder/config/route";
import { parseCompleteRecordingSessionBody } from "@/lib/recording-sessions/metadata";

const context = { params: Promise.resolve({ id: "agenda" }) };
beforeEach(() => {
    vi.clearAllMocks();
    mocks.gate.mockResolvedValue({
        authn: { user: { id: "owner" }, apiKeyId: "key" },
    });
    mocks.list.mockResolvedValue([
        { id: "agenda", timeSet: true, folders: [] },
    ]);
    mocks.get.mockResolvedValue({
        id: "agenda",
        points: [],
        tasks: [],
        taskGroups: [],
        suggestions: [],
    });
    mocks.point.mockResolvedValue({ id: "point" });
    mocks.match.mockResolvedValue({
        data: [],
        restricted: false,
        invitations: [],
    });
    mocks.clientIp.mockReturnValue("unknown");
    mocks.consumeLimit.mockResolvedValue({ allowed: true });
});

describe("dedicated agenda room buckets", () => {
    const routes = [
        ["match", "GET", match, 120],
        ["presence", "POST", presence, 64],
        ["presence", "DELETE", leave, 64],
    ] as const;
    const roomRequest = (scope: string, method: string) =>
        new Request(
            `https://example.com/api/v1/recorder/agendas/${scope === "match" ? "match?room=zoom:123" : scope}`,
            {
                method,
                body:
                    method === "GET"
                        ? undefined
                        : JSON.stringify({ room: "meet:abc-defg-hij" }),
            },
        );
    const spent = (limit: number) => ({
        allowed: false,
        resetAt: new Date(Date.now() + 60000),
        limit,
    });
    const bucket = (scope: string, owner: string, limit: number) => [
        `recorder-agendas:${scope}:${owner}`,
        { limit, windowMs: 60000 },
    ];

    it.each(
        routes,
    )("consumes only the %s account bucket for an unknown client IP (%s)", async (scope, method, handler, limit) => {
        const response = await handler(roomRequest(scope, method), context);

        expect(response.status).toBe(200);
        expect(mocks.consumeLimit.mock.calls).toEqual([
            bucket(scope, "user:owner", limit),
        ]);
    });
    it.each(
        routes,
    )("refuses a canonical %s request once the account bucket is spent (%s)", async (scope, method, handler, limit) => {
        mocks.consumeLimit.mockResolvedValueOnce(spent(limit));

        const response = await handler(roomRequest(scope, method), context);

        expect(response.status).toBe(429);
    });
    it.each(
        routes,
    )("adds a tenfold %s bucket for a known client IP (%s)", async (scope, method, handler, limit) => {
        mocks.clientIp.mockReturnValue("192.0.2.1");
        mocks.consumeLimit
            .mockResolvedValueOnce({ allowed: true })
            .mockResolvedValueOnce(spent(limit * 10));

        const response = await handler(roomRequest(scope, method), context);

        expect(response.status).toBe(429);
        expect(mocks.consumeLimit.mock.calls).toEqual([
            bucket(scope, "user:owner", limit),
            bucket(scope, "ip:192.0.2.1", limit * 10),
        ]);
    });
});

it.each([
    ["match with a legacy meetCode", match, "GET", "?meetCode=abc-defg-hij"],
    ["time-only match", match, "GET", ""],
    ["legacy presence", presence, "POST", { meetCode: "abc-defg-hij" }],
    ["legacy leave", leave, "DELETE", { meetCode: "abc-defg-hij" }],
] as const)("keeps a released client's %s out of the dedicated room buckets", async (_name, handler, method, input) => {
    mocks.consumeLimit.mockResolvedValue({
        allowed: false,
        resetAt: new Date(Date.now() + 60000),
        limit: 1,
    });
    const path = method === "GET" ? `match${input}` : "presence";
    const response = await handler(
        new Request(`https://example.com/api/v1/recorder/agendas/${path}`, {
            method,
            body: method === "GET" ? undefined : JSON.stringify(input),
        }),
        context,
    );

    expect(response.status).toBe(200);
    expect(mocks.consumeLimit).not.toHaveBeenCalled();
});

describe("recorder agenda API", () => {
    it("returns an uncached acknowledgement tied to the requested room", async () => {
        const room = "zoom:123";
        const response = await match(
            new Request(
                `https://example.com/api/v1/recorder/agendas/match?room=${room}`,
            ),
            context,
        );
        expect(await response.json()).toMatchObject({
            matchedBy: "room",
            room,
        });
        expect(response.headers.get("Cache-Control")).toBe("no-store");
    });

    it("returns uncached config and legacy matches", async () => {
        expect(
            (
                await config(
                    new Request("https://example.com/api/v1/recorder/config"),
                )
            ).headers.get("Cache-Control"),
        ).toBe("no-store");
        const legacy = await match(
            new Request(
                "https://example.com/api/v1/recorder/agendas/match?meetCode=abc-defg-hij",
            ),
            context,
        );
        expect(legacy.headers.get("Cache-Control")).toBe("no-store");
        expect(await legacy.json()).toEqual({
            data: [],
            restricted: false,
            invitations: [],
        });
    });

    it("adds the capability without changing existing config fields", async () => {
        expect(
            await (
                await config(
                    new Request("https://example.com/api/v1/recorder/config"),
                )
            ).json(),
        ).toEqual({
            noticeText: "Recording notice",
            account: { id: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) },
            offlineKey: {
                kid: "test-kid",
                alg: "ECDH-P256-HKDF-SHA256-A256GCM",
                publicKey: "test-public-key",
            },
            limits: {
                max_screenshots: 100,
                max_screenshot_bytes: 3 * 1024 * 1024,
                max_session_screenshot_bytes: 64 * 1024 * 1024,
            },
            features: {
                screenshots: 1,
                agendas: true,
                nextMeeting: true,
                agendaLive: true,
                agendaText: 1,
                sessionAgenda: true,
                agendaRooms: 1,
                agendaRoomIds: 1,
                roomRecorders: 1,
                offlineRecording: 1,
            },
        });
    });
    it.each([
        agendas,
        detail,
        match,
    ])("returns the recorder auth refusal before touching agendas", async (handler) => {
        mocks.gate.mockResolvedValue({
            response: Response.json({ error: "Unauthorized" }, { status: 401 }),
        });
        expect(
            (
                await handler(
                    new Request("https://example.com/api/v1/recorder/agendas"),
                    context,
                )
            ).status,
        ).toBe(401);
        expect(mocks.list).not.toHaveBeenCalled();
        expect(mocks.get).not.toHaveBeenCalled();
        expect(mocks.match).not.toHaveBeenCalled();
    });
    it("uses only the recorder principal and bounds reminder windows", async () => {
        const response = await agendas(
            new Request(
                "https://example.com/api/v1/recorder/agendas?from=2026-11-03T10:00:00Z&to=2026-11-04T10:00:00Z",
            ),
            context,
        );
        expect(response.status).toBe(200);
        expect(mocks.list).toHaveBeenCalledWith(
            "owner",
            expect.objectContaining({ includePast: true }),
        );
        expect((await response.json()).data[0].folderPath).toBe(
            "Private / Acme",
        );
        expect(
            (
                await agendas(
                    new Request(
                        "https://example.com/api/v1/recorder/agendas?from=2026-01-01T00:00:00Z&to=2026-12-01T00:00:00Z",
                    ),
                    context,
                )
            ).status,
        ).toBe(400);
    });
    it("marks quick points as live and leaves authorization to the shared service", async () => {
        const response = await add(
            new Request(
                "https://example.com/api/v1/recorder/agendas/agenda/points",
                {
                    method: "POST",
                    body: JSON.stringify({ text: "Discussion" }),
                },
            ),
            context,
        );
        expect(response.status).toBe(200);
        expect(mocks.point).toHaveBeenCalledWith("owner", "agenda", {
            text: "Discussion",
            origin: "live",
        });
    });
    it("keeps agendaId optional and refuses malformed values on complete", () => {
        const base = { chunkCount: 1, endedAt: "2026-11-03T11:00:00Z" };
        expect(
            parseCompleteRecordingSessionBody(base).agendaId,
        ).toBeUndefined();
        expect(
            parseCompleteRecordingSessionBody({ ...base, agendaId: "agenda" })
                .agendaId,
        ).toBe("agenda");
        expect(
            parseCompleteRecordingSessionBody({ ...base, agendaId: null }),
        ).toHaveProperty("agendaId", null);
        for (const agendaId of ["", 4, "x".repeat(256)])
            expect(() =>
                parseCompleteRecordingSessionBody({ ...base, agendaId }),
            ).toThrow();
    });
});

it.each([
    "text",
    "parentId",
    "position",
    "siblingIndex",
    "mergeUp",
    "groupKey",
])("recorder PATCH refuses structural field %s", async (field) => {
    const response = await patchPoint(
        new Request(
            "https://example.com/api/v1/recorder/agendas/agenda/points/point",
            {
                method: "PATCH",
                body: JSON.stringify({
                    version: 0,
                    [field]:
                        field === "position" || field === "siblingIndex"
                            ? 1
                            : field === "mergeUp"
                              ? true
                              : "value",
                }),
            },
        ),
        { params: Promise.resolve({ id: "agenda", pointId: "point" }) },
    );
    expect(response.status).toBe(400);
    expect(mocks.point).not.toHaveBeenCalled();
});
it("passes the recorder polling cursor to the shared detail service", async () => {
    await detail(
        new Request(
            "https://example.com/api/v1/recorder/agendas/agenda?since=4:hidden:idle",
        ),
        context,
    );
    expect(mocks.get).toHaveBeenCalledWith("owner", "agenda", "4:hidden:idle");
});

it.each([
    true,
    false,
])("withholds summary-derived fields regardless of recording visibility %s", async (visible) => {
    mocks.get.mockResolvedValue({
        unchanged: false,
        id: "agenda",
        title: "Acme meeting",
        version: 3,
        cursor: "3:visible:idle",
        permissions: { edit: false },
        recordingItemId: "recording",
        attachedRecording: { visible },
        points: [{ id: "point", text: "Plan", summaryOutcome: "covered" }],
        pointTree: [{ id: "point", summaryOutcome: "covered", children: [] }],
        outcomeUnplanned: ["Transcript topic"],
        outcomeSummaryId: "summary",
        taskSourceItemId: "source",
        noTaskSource: true,
        taskGroupOrder: ["acme"],
        snapshotSourceItemId: "source",
        taskSource: { id: "source", title: "Previous summary title" },
        redirectTo: "/dashboard?recording=recording",
        tasks: [],
        suggestions: [],
        taskGroups: [{ name: "Acme", tasks: [{ id: "task" }] }],
    });
    const response = await detail(
        new Request("https://example.com/api/v1/recorder/agendas/agenda"),
        context,
    );
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toEqual({
        unchanged: false,
        id: "agenda",
        title: "Acme meeting",
        version: 3,
        cursor: "3:visible:idle",
        permissions: { edit: false },
        recordingItemId: "recording",
        attachedRecording: { visible },
        own: false,
        points: [{ id: "point", text: "Plan", canEditText: false }],
        tasks: [],
        suggestions: [],
        taskGroups: [{ name: "Acme", tasks: [{ id: "task" }] }],
    });
});
it("preserves unchanged recorder polls", async () => {
    mocks.get.mockResolvedValue({
        unchanged: true,
        version: 3,
        cursor: "3:visible:idle",
    });
    const response = await detail(
        new Request("https://example.com/api/v1/recorder/agendas/agenda"),
        context,
    );
    expect(await response.json()).toEqual({
        unchanged: true,
        version: 3,
        cursor: "3:visible:idle",
    });
});

it.each([
    "add",
    "patch",
])("strips summary outcome and group from the recorder point %s response", async (operation) => {
    mocks.point.mockResolvedValue({
        id: "point",
        text: "Plan",
        version: 1,
        summaryOutcome: "covered",
        groupKey: "delivered",
    });
    const response =
        operation === "add"
            ? await add(
                  new Request(
                      "https://example.com/api/v1/recorder/agendas/agenda/points",
                      {
                          method: "POST",
                          body: JSON.stringify({ text: "Plan" }),
                      },
                  ),
                  context,
              )
            : await patchPoint(
                  new Request(
                      "https://example.com/api/v1/recorder/agendas/agenda/points/point",
                      {
                          method: "PATCH",
                          body: JSON.stringify({ version: 0, discussed: true }),
                      },
                  ),
                  {
                      params: Promise.resolve({
                          id: "agenda",
                          pointId: "point",
                      }),
                  },
              );
    expect(await response.json()).toEqual({
        id: "point",
        text: "Plan",
        version: 1,
    });
});

it.each([
    ["owner", "owner", true, false, true, true],
    ["other", "owner", true, false, false, true],
    ["other", "other", true, false, false, false],
    ["other", "other", true, true, false, true],
    ["owner", "owner", false, true, true, false],
])("reports agenda ownership and text rights without granting structural access", async (userId, authorUserId, edit, manage, own, canEditText) => {
    mocks.get.mockResolvedValue({
        id: "agenda",
        userId,
        permissions: { edit, manage },
        points: [{ id: "point", authorUserId }],
        tasks: [],
        taskGroups: [],
        suggestions: [],
    });
    const response = await detail(
        new Request("https://example.com/api/v1/recorder/agendas/agenda"),
        context,
    );
    expect(await response.json()).toMatchObject({
        own,
        points: [{ id: "point", canEditText }],
    });
});
