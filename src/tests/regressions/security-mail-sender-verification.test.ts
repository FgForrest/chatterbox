import { dkimVerify } from "mailauth";
import { afterEach, describe, expect, it, vi } from "vitest";
import { authenticateMessage, bindDkimToAuthor } from "@/lib/mail/dkim";
import * as mailParsing from "@/lib/mail/parse";
import {
    evaluateRecipient,
    type MessageFacts,
    type RecipientTarget,
} from "@/lib/mail/policy";
import { segmentMail } from "@/lib/mail/segment";

vi.mock("mailauth", () => ({ dkimVerify: vi.fn() }));
vi.mock("@/lib/mail/parse", async (importOriginal) => {
    const original = await importOriginal<typeof mailParsing>();
    return {
        ...original,
        parseMessageAuthor: vi.fn(original.parseMessageAuthor),
    };
});

const now = new Date("2026-01-01T00:00:00Z");
const owner = { userId: "owner", email: "author@example.com", active: true };
const fromLine = "FrOm: Example Author <AUTHOR@example.com>";
const toLine = "To: inbox@example.org";
const options = { maxSignatureAgeHours: 72 };

function message({
    from = [fromLine],
    signingDomain = "example.com",
    resultFrom = [owner.email],
    signedLines = [fromLine, toLine],
    tags = "; h=FrOm:To",
    limited = false,
    result = "pass",
}: {
    from?: readonly string[];
    signingDomain?: string;
    resultFrom?: readonly string[];
    signedLines?: readonly string[];
    tags?: string;
    limited?: boolean;
    result?: "pass" | "fail";
} = {}) {
    const signature = {
        signingDomain,
        selector: "mail",
        signature: "dGVzdA==",
        signTime: now.toISOString(),
        status: { result },
        info: "",
        signingHeaders: { headers: [...signedLines] },
        canonBodyLengthLimited: limited,
    };
    const signatureLine = `DKIM-Signature: v=1; d=${signingDomain}; s=mail; b=dGVzdA==${tags}`;
    vi.mocked(dkimVerify).mockResolvedValue({
        headerFrom: [...resultFrom],
        envelopeFrom: false,
        headers: {
            parsed: [
                { key: "dkim-signature", line: signatureLine },
                ...from.map((line) => ({ key: "from", line })),
            ],
        },
        results: [signature],
    });
    return Buffer.from(
        [
            signatureLine,
            ...from,
            toLine,
            "Sender: Delegate <delegate@example.com>",
            "Reply-To: reply@example.net",
            "",
            "Message text.",
        ].join("\r\n"),
    );
}

function verdict(facts: MessageFacts, kind: "personal" | "secret") {
    const address = "inbox@example.org";
    const target: RecipientTarget =
        kind === "secret"
            ? { kind, address, owner }
            : { kind, address, owner, addressKind: "mailbox" };
    return evaluateRecipient({
        message: facts,
        target,
        senderUser: owner,
        options,
    });
}

afterEach(() => vi.clearAllMocks());

describe("inbound mail sender verification", () => {
    it("verifies the fully covered From and leaves other participants unverified", async () => {
        const raw = message();
        const facts = await authenticateMessage(raw, { now });
        const parsed = await mailParsing.parseMessage(raw);
        const storedFacts = bindDkimToAuthor(facts, parsed.from);
        expect(verdict(facts, "personal")).toMatchObject({
            accept: true,
            senderVerified: true,
        });
        expect(verdict(storedFacts, "personal")).toEqual(
            verdict(facts, "personal"),
        );
        const segmented = segmentMail({
            ...parsed,
            from: parsed.from[0] ?? null,
            fromAuthenticated: true,
        });
        expect(segmented.participants).toMatchObject([
            { address: owner.email, roles: ["from"], authenticated: true },
            {
                address: "delegate@example.com",
                roles: ["sender"],
                authenticated: false,
            },
            {
                address: "inbox@example.org",
                roles: ["to"],
                authenticated: false,
            },
            {
                address: "reply@example.net",
                roles: ["reply_to"],
                authenticated: false,
            },
        ]);
    });

    it.each([
        ["missing h=", { tags: "" }],
        ["an h= inside a comment", { tags: "; z=example (note; h=From;)" }],
        ["From omitted from h=", { tags: "; h=To" }],
        ["From missing from the signed lines", { signedLines: [toLine] }],
        [
            "a different signed From",
            { signedLines: ["From: other@example.com", toLine] },
        ],
        ["a length limit of zero", { tags: "; h=From:To; l=0", limited: true }],
        [
            "a length limit equal to the full body",
            { tags: "; h=From:To; l=13", limited: true },
        ],
        ["a length limit reported only by mailauth", { limited: true }],
        ["a raw length tag", { tags: "; h=From:To; l=0" }],
        [
            "a different address reported by mailauth",
            { resultFrom: ["other@example.com"] },
        ],
        [
            "multiple mailboxes reported by mailauth",
            { resultFrom: [owner.email, "other@example.com"] },
        ],
        ["a different signing domain", { signingDomain: "sub.example.com" }],
        ["a failed signature", { result: "fail" }],
        ["a malformed extra entry", { from: [`${fromLine}, invalid`] }],
    ] as const)("keeps secret-address delivery unverified with %s", async (_case, input) => {
        const facts = await authenticateMessage(message(input), { now });
        expect(verdict(facts, "personal")).toMatchObject({ accept: false });
        expect(verdict(facts, "secret")).toMatchObject({
            accept: true,
            senderVerified: false,
        });
    });

    it.each([
        { from: [] },
        { from: [fromLine, "From: invalid"] },
        { from: [`${fromLine}, other@example.com`] },
        { from: ["From: invalid"] },
    ])("preserves the From requirement for all delivery paths ($from)", async ({
        from,
    }) => {
        const facts = await authenticateMessage(message({ from }), { now });
        for (const kind of ["personal", "secret"] as const) {
            expect(verdict(facts, kind)).toEqual({
                accept: false,
                reason: "from_header",
            });
        }
    });

    it("downgrades a disagreement with the author parser before precheck", async () => {
        vi.mocked(mailParsing.parseMessageAuthor).mockResolvedValueOnce([
            { address: "other@example.com", name: "" },
        ]);
        const facts = await authenticateMessage(message(), { now });
        expect(verdict(facts, "personal")).toEqual({
            accept: false,
            reason: "not_signed",
        });
        expect(verdict(facts, "secret")).toMatchObject({
            accept: true,
            senderVerified: false,
        });
    });

    it("checks the fully parsed author again before storing", async () => {
        const facts = await authenticateMessage(message(), { now });
        const storedFacts = bindDkimToAuthor(facts, [
            { address: "other@example.com", name: "" },
        ]);
        expect(verdict(storedFacts, "personal")).toEqual({
            accept: false,
            reason: "not_signed",
        });
        expect(verdict(storedFacts, "secret")).toMatchObject({
            accept: true,
            senderVerified: false,
        });
    });
});
