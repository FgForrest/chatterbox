import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
    cookie: undefined as string | undefined,
    pathname: "/admin/users",
    requestCache: new Map<() => Promise<unknown>, Promise<unknown>>(),
}));
vi.mock("react", () => ({
    cache: (callback: () => Promise<unknown>) => () => {
        const cached = state.requestCache.get(callback);
        if (cached) return cached;
        const result = callback();
        state.requestCache.set(callback, result);
        return result;
    },
}));
vi.mock("next/headers", () => ({
    headers: async () => new Headers({ "x-pathname": state.pathname }),
    cookies: async () => ({
        get: () => (state.cookie ? { value: state.cookie } : undefined),
    }),
}));
vi.mock("next/navigation", () => ({
    notFound: () => {
        throw new Error("NEXT_NOT_FOUND");
    },
    redirect: (location: string) => {
        throw new Error(`NEXT_REDIRECT ${location}`);
    },
}));
vi.mock("@/lib/env", () => ({
    env: {
        IS_HOSTED: false,
        ADMIN_EMAILS: [],
        ADMIN_IP_ALLOWLIST: [],
        ADMIN_REAUTH_TTL_MINUTES: 30,
        ADMIN_MUTATION_TTL_MINUTES: 10,
        BETTER_AUTH_SECRET: "better-auth-secret-with-32-chars",
    },
}));

vi.mock("@/db", () => ({
    db: {
        insert: vi.fn(),
    },
}));

vi.mock("@/lib/auth", () => ({
    auth: {
        api: {
            getSession: vi.fn(),
        },
    },
}));

import { db } from "@/db";
import { auth } from "@/lib/auth";
import { env } from "@/lib/env";
import { ErrorCode } from "@/lib/errors";
import { signElevatedCookie } from "@/lib/hosted/admin/elevated-cookie";
import {
    requireAdminApi,
    requireAdminMutation,
    requireAdminPage,
} from "@/lib/hosted/admin/guard";

function adminSession(emailVerified = true) {
    return {
        user: { id: "admin-user", email: "admin@example.com", emailVerified },
        session: { id: "session-current" },
    } as Awaited<ReturnType<typeof auth.api.getSession>>;
}

const auditValues = vi.fn().mockResolvedValue(undefined);

beforeEach(() => {
    vi.clearAllMocks();
    state.requestCache.clear();
    state.cookie = undefined;
    state.pathname = "/admin/users";
    env.ADMIN_EMAILS = ["admin@example.com"];
    vi.mocked(auth.api.getSession).mockResolvedValue(adminSession());
    vi.mocked(db.insert).mockReturnValue({
        values: auditValues,
    } as unknown as ReturnType<typeof db.insert>);
});

describe("admin API guard", () => {
    beforeEach(() => {
        env.IS_HOSTED = false;
    });

    it("throws a JSON-mappable 404 AppError for failed API reads", async () => {
        await expect(
            requireAdminApi({
                route: "/api/admin/example",
                method: "GET",
            }),
        ).rejects.toMatchObject({
            code: ErrorCode.NOT_FOUND,
            statusCode: 404,
        });
    });

    it("throws a JSON-mappable 404 AppError for failed mutations", async () => {
        await expect(
            requireAdminMutation({
                route: "/api/admin/actions/example",
                method: "POST",
            }),
        ).rejects.toMatchObject({
            code: ErrorCode.NOT_FOUND,
            statusCode: 404,
        });
    });
});

describe("session-bound admin elevation", () => {
    beforeEach(() => {
        env.IS_HOSTED = true;
    });

    it("shares one page gate and audit row across concurrent consumers", async () => {
        state.cookie = signElevatedCookie("admin-user", "session-current");
        const page = requireAdminPage();
        const layout = requireAdminPage();
        expect(layout).toBe(page);
        await expect(page).resolves.toMatchObject({ mode: "ok" });
        expect(auth.api.getSession).toHaveBeenCalledTimes(1);
        expect(auditValues).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ route: "/admin/users", method: "GET" }),
        );
    });

    it("accepts API reads and mutations in the elevated session", async () => {
        state.cookie = signElevatedCookie("admin-user", "session-current");
        await expect(
            requireAdminApi({ route: "/api/admin/example", method: "GET" }),
        ).resolves.toMatchObject({ mode: "ok" });
        await expect(
            requireAdminMutation({
                route: "/api/admin/actions/example",
                method: "POST",
            }),
        ).resolves.toMatchObject({ mode: "ok" });
    });

    it.each([
        "other-session",
        "tampered-session",
        "revoked-session",
        "missing-cookie",
        "expired-cookie",
    ])("requires reauth and refuses API calls for %s", async (scenario) => {
        state.cookie =
            scenario === "missing-cookie"
                ? undefined
                : signElevatedCookie("admin-user", "session-other");
        if (scenario === "tampered-session")
            state.cookie = state.cookie?.replace(
                "session-other",
                "session-current",
            );
        if (scenario === "revoked-session")
            vi.mocked(auth.api.getSession).mockResolvedValue(null);
        if (scenario === "expired-cookie") {
            state.cookie = signElevatedCookie(
                "admin-user",
                "session-current",
                Date.now() - 31 * 60 * 1000,
            );
        }
        await expect(requireAdminPage()).rejects.toThrow(
            scenario === "revoked-session"
                ? "NEXT_NOT_FOUND"
                : "NEXT_REDIRECT /admin/reauth?next=%2Fadmin%2Fusers",
        );
        await expect(
            requireAdminApi({ route: "/api/admin/example", method: "GET" }),
        ).rejects.toMatchObject({ statusCode: 404 });
        await expect(
            requireAdminMutation({
                route: "/api/admin/actions/example",
                method: "POST",
            }),
        ).rejects.toMatchObject({ statusCode: 404 });
        expect(db.insert).not.toHaveBeenCalled();
    });

    it("rejects an unverified allowlisted user even with an elevated cookie", async () => {
        vi.mocked(auth.api.getSession).mockResolvedValue(adminSession(false));
        state.cookie = signElevatedCookie("admin-user", "session-current");
        await expect(requireAdminPage()).rejects.toThrow("NEXT_NOT_FOUND");
        await expect(
            requireAdminApi({ route: "/api/admin/example", method: "GET" }),
        ).rejects.toMatchObject({ statusCode: 404 });
        await expect(
            requireAdminMutation({
                route: "/api/admin/actions/example",
                method: "POST",
            }),
        ).rejects.toMatchObject({ statusCode: 404 });
        expect(db.insert).not.toHaveBeenCalled();
    });

    it("uses the admin root when the request pathname is outside admin", async () => {
        state.pathname = "/dashboard";
        await expect(requireAdminPage()).rejects.toThrow(
            "NEXT_REDIRECT /admin/reauth?next=%2Fadmin",
        );
        expect(db.insert).not.toHaveBeenCalled();
    });
});
