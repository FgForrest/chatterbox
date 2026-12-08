import { describe, expect, it, vi } from "vitest";
import type { ContentParticipant } from "@/lib/content/types";
import { translatedSourceMessage } from "@/lib/i18n/messages";
import {
    combineMailParticipantProposals,
    mailParticipantDismissal,
    participantProposals,
} from "@/lib/learn/mail-candidates";
import { newRecordFingerprint } from "@/lib/learn/validate-new-records";

vi.mock("@/lib/env", () => ({ env: { MAIL_DOMAIN: undefined } }));

describe("new people from mail headers", () => {
    it("honors a name dismissal in body order for the inverted header", () => {
        const fingerprint = newRecordFingerprint("person", null, "Rina Velor");
        const dismissed = mailParticipantDismissal(
            [
                {
                    ref: "p1",
                    displayName: "Velor, Rina",
                    address: "header@example.com",
                    roles: ["from"],
                },
            ],
            (address) => address,
            (key) => key === fingerprint,
        );
        expect(dismissed("Velor, Rina", "p1")).toBe(true);
    });
    it("uses the labeled participant's address decision when names match", () => {
        const dismissed = mailParticipantDismissal(
            [
                {
                    ref: "p1",
                    displayName: "Mira Tavel",
                    address: "first@example.com",
                    roles: ["from"],
                },
                {
                    ref: "p2",
                    displayName: "Mira Tavel",
                    address: "second@example.com",
                    roles: ["to"],
                },
            ],
            (address) => address,
            (fingerprint) => fingerprint === "first@example.com",
        );
        expect(dismissed("Mira Tavel", "p1")).toBe(true);
        expect(dismissed("Mira Tavel", "p2")).toBe(false);
    });
    it("applies the person-name rules to participant display names", () => {
        const proposals = participantProposals(
            [
                ["AI Assistant", "bot@example.com"],
                ["Graphic Designer", "design@example.com"],
                ["senior graphic designer", "lead@example.com"],
                ["vedoucí grafik", "graphics@example.com"],
                ["Mira-Lena", "mira@example.com"],
                [
                    Array<string>(175).fill("Velran").join(" "),
                    "long@example.com",
                ],
                ["IT 2", "it@example.com"],
                ["M. Verin", "verin@example.com"],
                ["Jitka Dvořáková (Acme)", "jitka@example.com"],
                ["Lívia van Dalen", "livia@example.com"],
            ].map(([displayName, address], index) => ({
                ref: `p${index + 1}`,
                displayName: displayName ?? null,
                address: address ?? null,
                roles: ["from"],
            })),
            new Map(),
            (address) => address,
            {
                knownPerson: "Another address of a known person",
                newPerson: "A participant of the mail",
            },
        );
        expect(proposals.map(({ payload }) => payload)).toMatchObject([
            { name: "Jitka Dvořáková", address: "jitka@example.com" },
            { name: "Lívia van Dalen", address: "livia@example.com" },
        ]);
    });

    it.each([
        "Head of Sales",
        "Head of IT",
        "Vedoucí IT",
        "Vedoucí obchodní oddělení",
        "अर्जुनदेव",
    ])("does not offer a person for %s", (displayName) => {
        expect(
            participantProposals(
                [
                    {
                        ref: "p1",
                        displayName,
                        address: "header@example.com",
                        roles: ["from"],
                    },
                ],
                new Map(),
                (address) => address,
                { knownPerson: "Known person", newPerson: "New person" },
            ),
        ).toEqual([]);
    });

    it("keeps a full unfamiliar name in comma order", () => {
        expect(
            participantProposals(
                [
                    {
                        ref: "p1",
                        displayName: "Velor, Mira",
                        address: "header@example.com",
                        roles: ["from"],
                    },
                ],
                new Map(),
                (address) => address,
                { knownPerson: "Known person", newPerson: "New person" },
            ),
        ).toMatchObject([{ payload: { name: "Velor, Mira" } }]);
    });

    it("keeps a full header proposal when the labeled body name differs", () => {
        const participants: ContentParticipant[] = [
            {
                ref: "p1",
                displayName: "Jitka Dvořáková",
                address: "jitka@example.com",
                roles: ["from"],
            },
        ];
        const headers = participantProposals(
            participants,
            new Map(),
            (address) => address,
            { knownPerson: "Known person", newPerson: "Mail participant" },
        );
        const body = {
            ref: "n1",
            kind: "person" as const,
            typeKey: null,
            name: "Jitka",
            speakerLabel: "p1",
            reason: "Signed the mail",
        };
        expect(
            combineMailParticipantProposals(
                [
                    {
                        kind: "new_record",
                        fingerprint: "body",
                        preTicked: false,
                        payload: {
                            ...body,
                            evidence: [
                                { segmentIndex: 0, charStart: 0, charEnd: 5 },
                            ],
                        },
                    },
                ],
                headers,
                [{ ...body, evidence: ["00:00"] }],
                participants,
            ),
        ).toMatchObject({
            body: [{ payload: { ref: "n1", name: "Jitka" } }],
            headers: [
                {
                    payload: {
                        name: "Jitka Dvořáková",
                        address: "jitka@example.com",
                    },
                },
            ],
        });
    });
});

describe.each([
    "cs-CZ",
    "en",
] as const)("mail participant reasons in %s", (locale) => {
    it.each([
        false,
        true,
    ])("localizes a header proposal (known: %s)", (known) => {
        const proposals = participantProposals(
            [
                {
                    ref: "p1",
                    displayName: "Luma Veln",
                    address: "luma@example.test",
                    roles: ["from"],
                },
            ],
            new Map(known ? [["luma veln", "person-1"]] : []),
            (address) => address,
            {
                knownPerson: translatedSourceMessage(
                    locale,
                    "Another address of a known person",
                ),
                newPerson: translatedSourceMessage(
                    locale,
                    "A participant of the mail",
                ),
            },
        );
        expect(proposals).toHaveLength(1);
        expect(proposals[0]?.payload).toMatchObject({
            name: "Luma Veln",
            speakerLabel: "p1",
            address: "luma@example.test",
            reason:
                locale === "cs-CZ"
                    ? known
                        ? "Další adresa známé osoby"
                        : "Účastník zprávy"
                    : known
                      ? "Another address of a known person"
                      : "A participant of the mail",
            ...(known ? { maybe: { personId: "person-1" } } : {}),
        });
    });
});
