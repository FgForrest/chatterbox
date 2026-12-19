import { describe, expect, it } from "vitest";
import { keycloakClaims } from "@/lib/identity/providers/keycloak/claims";

const AUDIENCE = "riffado-mcp";

function payload(roles: unknown): Record<string, unknown> {
    return {
        resource_access: {
            [AUDIENCE]: { roles },
            other: { roles: ["tasks:write", "knowledge:read"] },
        },
    };
}

/** What a token grants an MCP server whose client is `audience`. */
function granted(token: Record<string, unknown>, audience: string) {
    return keycloakClaims({
        rolesClient: "",
        permissionsSource: "roles",
        mcpAudience: audience,
    }).mcpTokenProfile(token, { serviceClients: [] }).permissions;
}

describe("the MCP permissions of a Keycloak token", () => {
    it("reads the audience client's roles only", () => {
        expect([...granted(payload(["knowledge:read"]), AUDIENCE)]).toEqual([
            "knowledge:read",
        ]);
        expect(
            granted(
                { resource_access: { other: { roles: ["tasks:read"] } } },
                AUDIENCE,
            ).size,
        ).toBe(0);
    });

    it("ignores realm roles", () => {
        expect(
            granted({ realm_access: { roles: ["knowledge:read"] } }, AUDIENCE)
                .size,
        ).toBe(0);
    });

    it("ignores unknown roles and junk", () => {
        expect(
            granted(payload(["admin", 3, null, "transcripts:read"]), AUDIENCE),
        ).toEqual(new Set(["transcripts:read"]));
        expect(granted({}, AUDIENCE).size).toBe(0);
        expect(granted({ resource_access: "x" }, AUDIENCE).size).toBe(0);
        expect(
            granted({ resource_access: { [AUDIENCE]: null } }, AUDIENCE).size,
        ).toBe(0);
        expect(granted(payload("tasks:read"), AUDIENCE).size).toBe(0);
    });

    it("does not read inherited properties as a client", () => {
        expect(granted(payload(["knowledge:read"]), "toString").size).toBe(0);
    });

    it("implies tasks:read from tasks:write", () => {
        expect(granted(payload(["tasks:write"]), AUDIENCE)).toEqual(
            new Set(["tasks:read", "tasks:write"]),
        );
        expect(
            granted(payload(["tasks:write", "tasks:read"]), AUDIENCE),
        ).toEqual(new Set(["tasks:read", "tasks:write"]));
    });

    it("grants every known role", () => {
        expect(
            granted(
                payload([
                    "knowledge:read",
                    "transcripts:read",
                    "summaries:read",
                    "tasks:read",
                    "tasks:write",
                ]),
                AUDIENCE,
            ).size,
        ).toBe(5);
    });
});
