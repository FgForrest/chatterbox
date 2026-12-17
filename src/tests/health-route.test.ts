import { expect, it } from "vitest";
import { GET } from "@/app/api/health/route";

it("reports health without the version, because anyone can ask", async () => {
    const response = await GET();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "ok" });
});
