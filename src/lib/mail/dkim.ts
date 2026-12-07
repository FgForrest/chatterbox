import { promises as dnsPromises } from "node:dns";
import { type DNSResolver, dkimVerify } from "mailauth";
import parseDkimHeaders from "mailauth/lib/parse-dkim-headers";
import {
    headerValues,
    type ParsedMailbox,
    parseAddressList,
    parseFromMailbox,
} from "@/lib/mail/address-list";
import {
    dkimTags,
    headerValuesOf,
    readRawHeaders,
    withDkimSignatures,
} from "@/lib/mail/headers";
import { parseMessageAuthor } from "@/lib/mail/parse";
import type {
    DkimSignature,
    MessageFacts,
    RefusalReason,
} from "@/lib/mail/policy";

/** Signatures verified per message: aligned ones first. */
export const MAX_DKIM_SIGNATURES = 3;

/** Longest DKIM selector kept from a signature, the length of a DNS name. */
export const MAX_DKIM_SELECTOR_LENGTH = 253;

/** Longest verifier diagnostic kept from a signature. */
export const MAX_DKIM_COMMENT_LENGTH = 256;

/** What the authentication of a message found, stored (encrypted) with it. */
export interface MailAuth {
    dkim: { domain: string; result: string }[];
    /** The receiver's SPF result: shown, never used to authorize. */
    spf: string | null;
    /** Verification applies to the From address. */
    senderVerified: boolean;
}

/** One verified signature as mailauth reports it at runtime. */
interface VerifierResult {
    signingDomain?: string;
    selector?: string;
    signature?: string;
    status?: { result?: string; comment?: string };
    signTime?: string | Date;
    signingHeaders?: { headers?: string[] };
    canonBodyLengthLimited?: boolean;
}

const dkimRefusalReasons = new Set<RefusalReason>([
    "not_signed",
    "signature_untimed",
    "signature_stale",
]);

/**
 * Resolves mail-authentication DNS. A DKIM selector has exactly one key
 * record, so all TXT answer strings are returned as that record under both
 * Node and Bun; other answers and DNS errors pass through unchanged.
 */
export async function resolveDkimDns(
    name: string,
    type: string,
): Promise<string[][] | string[]> {
    const answer = await (dnsPromises.resolve as DNSResolver)(name, type);
    if (type === "TXT" && name.toLowerCase().includes("._domainkey.")) {
        return [answer.flat()];
    }
    return answer;
}

/** Logs per-signature diagnostics for a DKIM-based mail refusal. */
export function logDkimRefusal(
    reason: RefusalReason,
    signatures: readonly DkimSignature[],
    log: (message: string) => void = console.warn,
): void {
    if (!dkimRefusalReasons.has(reason)) return;
    for (const signature of signatures) {
        log(
            `[mail] refused ${reason}: dkim ${signature.domain}/${signature.selector} ${signature.result} ${signature.comment}`,
        );
    }
}

function domainOf(address: string): string {
    return address.slice(address.lastIndexOf("@") + 1).toLowerCase();
}

/** The addresses in a signature's signed To and Cc lines. */
function signedRecipients(lines: readonly string[]): string[] {
    const addresses: string[] = [];
    for (const line of lines) {
        const colon = line.indexOf(":");
        if (colon <= 0) continue;
        const name = line.slice(0, colon).trim().toLowerCase();
        if (name !== "to" && name !== "cc") continue;
        for (const mailbox of parseAddressList(line.slice(colon + 1))) {
            addresses.push(mailbox.address);
        }
    }
    return addresses;
}

function coversFromAndBody(
    result: VerifierResult,
    signatures: readonly ReturnType<typeof parseDkimHeaders>["parsed"][],
    from: string,
): boolean {
    if (result.canonBodyLengthLimited !== false || !result.signature) {
        return false;
    }
    const matches = signatures.filter(
        (tags) =>
            tags.b?.value === result.signature &&
            tags.s?.value === result.selector &&
            tags.d?.value.toLowerCase() === result.signingDomain?.toLowerCase(),
    );
    if (
        matches.length === 0 ||
        matches.some(
            (tags) =>
                tags.l !== undefined ||
                !tags.h?.value.toLowerCase().split(":").includes("from"),
        )
    ) {
        return false;
    }
    const signedFrom = headerValues(
        result.signingHeaders?.headers ?? [],
        "from",
    );
    return (
        signedFrom.length === 1 &&
        parseFromMailbox(signedFrom[0] ?? "")?.address === from
    );
}

/** Sender verification applies only to the sole mailbox used as the author. */
export function bindDkimToAuthor(
    facts: MessageFacts,
    author: readonly ParsedMailbox[],
): MessageFacts {
    if (
        facts.fromHeaders === 1 &&
        facts.fromAddresses.length === 1 &&
        author.length === 1 &&
        author[0]?.address === facts.fromAddresses[0]
    ) {
        return facts;
    }
    return {
        ...facts,
        dkim: facts.dkim.map((signature) =>
            signature.result === "pass"
                ? {
                      ...signature,
                      result: "neutral",
                      comment: "stored author differs from DKIM From",
                  }
                : signature,
        ),
    };
}

/**
 * Verifies a raw message's DKIM signatures (at most `MAX_DKIM_SIGNATURES`,
 * those of the From domain first) and reads its From header, as the policy
 * needs them. `resolver` replaces DNS in tests; `now` is when it arrived.
 */
export async function authenticateMessage(
    raw: Buffer,
    options: { resolver?: DNSResolver; now: Date },
): Promise<MessageFacts> {
    const headers = readRawHeaders(raw);
    const fromValues = headerValuesOf(headers, "from");
    const fromAddresses =
        fromValues.length === 1
            ? parseAddressList(fromValues[0] ?? "").map((m) => m.address)
            : fromValues.flatMap((value) =>
                  parseAddressList(value).map((m) => m.address),
              );
    const fromDomain =
        fromAddresses.length === 1 ? domainOf(fromAddresses[0] ?? "") : null;

    const signatures = headerValuesOf(headers, "dkim-signature");
    const ranked = signatures
        .map((value, index) => ({
            index,
            aligned:
                fromDomain !== null &&
                dkimTags(value).get("d")?.toLowerCase() === fromDomain,
        }))
        .sort(
            (a, b) =>
                Number(b.aligned) - Number(a.aligned) || a.index - b.index,
        )
        .slice(0, MAX_DKIM_SIGNATURES);
    const keep = new Set(ranked.map((entry) => entry.index));
    const verification =
        signatures.length === 0
            ? null
            : await dkimVerify(
                  withDkimSignatures(raw, (_header, index) => keep.has(index)),
                  {
                      resolver: options.resolver ?? resolveDkimDns,
                      curTime: options.now,
                      minBitLength: 1024,
                  },
              );
    const from =
        fromValues.length === 1
            ? parseFromMailbox(fromValues[0] ?? "")?.address
            : undefined;
    const verifierAgrees =
        from &&
        verification?.headerFrom.length === 1 &&
        verification.headerFrom[0]?.trim().toLowerCase() === from &&
        verification.headers?.parsed.filter(({ key }) => key === "from")
            .length === 1;
    const verified: VerifierResult[] = verification?.results ?? [];
    // mailauth falls back to default signed headers when h= is missing.
    const retainedTags =
        verification?.headers?.parsed
            .filter(({ key }) => key === "dkim-signature")
            .map(({ line }) => parseDkimHeaders(line).parsed) ?? [];
    const dkim: DkimSignature[] = verified
        .filter((result) => result.signingDomain)
        .map((result) => {
            const signTime = result.signTime ? new Date(result.signTime) : null;
            const domain = (result.signingDomain ?? "").toLowerCase();
            const status = result.status?.result ?? "none";
            const insufficientCoverage =
                status === "pass" &&
                domain === fromDomain &&
                (!verifierAgrees ||
                    !coversFromAndBody(result, retainedTags, from));
            return {
                domain,
                selector: (result.selector ?? "").slice(
                    0,
                    MAX_DKIM_SELECTOR_LENGTH,
                ),
                result: insufficientCoverage ? "neutral" : status,
                comment: insufficientCoverage
                    ? "DKIM does not cover the sole From and full body"
                    : (result.status?.comment ?? "").slice(
                          0,
                          MAX_DKIM_COMMENT_LENGTH,
                      ),
                signedRecipients: signedRecipients(
                    result.signingHeaders?.headers ?? [],
                ),
                signedAt:
                    signTime && !Number.isNaN(signTime.getTime())
                        ? signTime
                        : null,
            };
        });
    const facts = {
        fromHeaders: fromValues.length,
        fromAddresses,
        dkim,
        receivedAt: options.now,
    };
    return dkim.some(
        ({ result, domain }) => result === "pass" && domain === fromDomain,
    )
        ? bindDkimToAuthor(facts, await parseMessageAuthor(raw))
        : facts;
}

/** What is kept of an authentication: no addresses, only domains and results. */
export function summarizeAuth(
    facts: MessageFacts,
    spf: string | null,
    senderVerified: boolean,
): MailAuth {
    return {
        dkim: facts.dkim.map((signature) => ({
            domain: signature.domain,
            result: signature.result,
        })),
        spf,
        senderVerified,
    };
}
