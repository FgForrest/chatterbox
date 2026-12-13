/**
 * Demo data for the user guide's screenshots (`docs/user-guide`).
 *
 * Every person, organization, product and conversation here is invented.
 * `seed.ts` writes it into a throwaway database; `docs/user-guide/demo`
 * explains how to rebuild the stack and retake the screenshots.
 */

import type { AppLocale } from "@/lib/i18n/config";

export type DemoUserKey = "alex" | "priya";

export interface DemoUser {
    key: DemoUserKey;
    name: string;
    email: string;
    password: string;
}

export type DemoPersonKey =
    | "alex"
    | "priya"
    | "marek"
    | "lena"
    | "sam"
    | "jonas";

export interface DemoPerson {
    key: DemoPersonKey;
    name: string;
    email?: string;
    notes?: string;
    nicknames?: string[];
}

export type DemoThingKey =
    | "bluefin"
    | "harbor"
    | "pathfinder"
    | "platform"
    | "eta"
    | "northwind";

export interface DemoThing {
    key: DemoThingKey;
    typeKey: string;
    name: string;
    description?: string;
    nicknames?: string[];
}

export type DemoFactRef =
    | { person: DemoPersonKey }
    | { thing: DemoThingKey }
    | { literal: string };

export interface DemoFact {
    subject: DemoFactRef;
    relationKey: string;
    object: DemoFactRef;
}

export interface DemoProvider {
    key: "elevenlabs" | "speechmatics" | "claude" | "claudeLearn" | "openai";
    provider: string;
    baseUrl: string | null;
    model: string;
    transcription?: boolean;
    summaries?: boolean;
    learn?: boolean;
    inputUsdPerMillion?: number;
    outputUsdPerMillion?: number;
    audioUsdPerHour?: number;
}

export interface DemoCustomTemplate {
    id: string;
    name: string;
    prompt: string;
}

export interface DemoTurn {
    /** A speaker label (`speaker_0`), or "" for a lecture paragraph. */
    speaker: string;
    text: string;
}

export type DemoSpeaker =
    | { person: DemoPersonKey; status: "confirmed" }
    | { person: DemoPersonKey; status: "suggested"; confidence: number }
    | { status: "unknown" }
    | { status: "open" };

export interface DemoTopic {
    title: string;
    /** Index of the turn the topic starts at. */
    atTurn: number;
}

export interface DemoTask {
    key?: string;
    text: string;
    assignee?: DemoPersonKey;
    assigneeHint?: string;
    /** Days from today; negative is overdue. */
    dueInDays?: number;
    duePhrase?: string;
    status: "proposed" | "open" | "done" | "dropped";
    /** Turn the task was heard in; its quote is that turn's first words. */
    atTurn?: number;
    ticked?: boolean;
    /** Earlier open tasks this proposal could continue. */
    candidateTaskKeys?: string[];
}

export interface DemoTaskUpdate {
    taskKey: string;
    kind: "done" | "drop" | "due" | "due_phrase" | "assignee";
    dueInDays?: number;
    duePhrase?: string;
    assignee?: DemoPersonKey;
    assigneeHint?: string;
    assigneeCheck?: boolean;
    atTurn: number;
}

export interface DemoCorrection {
    heard: string;
    target: { thing: DemoThingKey } | { person: DemoPersonKey };
    replacement: string;
}

export type DemoLearnItem =
    | {
          kind: "speaker";
          label: string;
          person: DemoPersonKey;
          reason: string;
          atTurns: number[];
      }
    | {
          kind: "new_record";
          ref: string;
          recordKind: "person" | "entity";
          typeKey: string | null;
          name: string;
          reason: string;
          atTurns: number[];
          maybe?: DemoThingKey;
      }
    | ({ kind: "correction"; preTicked: boolean } & DemoCorrection)
    | {
          kind: "fact";
          subject: { person: DemoPersonKey } | { thing: DemoThingKey };
          relationKey: string;
          object:
              | { person: DemoPersonKey }
              | { thing: DemoThingKey }
              | { newRef: string };
          atTurn: number;
          preTicked: boolean;
      };

export interface DemoCost {
    operation:
        | "transcription"
        | "summary"
        | "topics"
        | "learn"
        | "title"
        | "correction";
    provider: string;
    model: string;
    inputTokens?: number;
    outputTokens?: number;
    audioSeconds?: number;
    costUsd: number;
}

export interface DemoRecording {
    key: string;
    owner: DemoUserKey;
    title: string;
    /** When it was recorded: days before the seed ran, at this hour. */
    daysAgo: number;
    hour: number;
    durationMinutes: number;
    /** `plaud`: synced from a recorder; `upload` and `video`: uploaded. */
    origin: "plaud" | "upload" | "video";
    transcript?: {
        provider: string;
        model: string;
        language: string;
        turns: DemoTurn[];
        speakers: Record<string, DemoSpeaker>;
        topics?: DemoTopic[];
        /** Accepted corrections from an earlier Learn review. */
        corrections?: DemoCorrection[];
    };
    summary?: {
        provider: string;
        model: string;
        markdown: string;
        keyPoints: string[];
        actionItems: string[];
        multiPass?: { rounds: number; used: number; merged: boolean };
        remarks?: string[];
    };
    tasks?: DemoTask[];
    taskUpdates?: DemoTaskUpdate[];
    /** A Learn run waiting for review. */
    learn?: DemoLearnItem[];
    privateFolders?: DemoFolderPath[];
    /** Filed into the Organization tree, which shares it. */
    orgFolders?: DemoFolderPath[];
    costs?: DemoCost[];
}

export interface DemoMail {
    key: string;
    owner: DemoUserKey;
    title: string;
    daysAgo: number;
    hour: number;
    fromName: string;
    fromAddress: string;
    text: string;
    summary: {
        provider: string;
        model: string;
        markdown: string;
        keyPoints: string[];
    };
    privateFolders?: DemoFolderPath[];
    orgFolders?: DemoFolderPath[];
}

export interface DemoMeeting {
    calendarEventId: string;
    owner: DemoUserKey;
    title: string;
    folder: DemoFolderPath;
    taskSource: string;
    hour: number;
    durationMinutes: number;
    invitees: DemoPersonKey[];
    points: { text: string; children?: string[] }[];
}

export const DEMO_PRIVATE_FOLDERS = [
    "Clients",
    "Clients/Bluefin Logistics",
    "Research",
    "Internal",
    "Internal/Team syncs",
] as const;

export const DEMO_ORG_FOLDERS = [
    "Clients",
    "Clients/Bluefin Logistics",
    "Usability studies",
] as const;

export type DemoFolderPath =
    | (typeof DEMO_PRIVATE_FOLDERS)[number]
    | (typeof DEMO_ORG_FOLDERS)[number];

/** Alex's AI providers. The keys are fake; nothing calls them. */
export const DEMO_PROVIDERS: readonly DemoProvider[] = [
    {
        key: "elevenlabs",
        provider: "ElevenLabs",
        baseUrl: null,
        model: "scribe_v2+diarize",
        transcription: true,
    },
    {
        key: "speechmatics",
        provider: "Speechmatics",
        baseUrl: "https://eu2.asr.api.speechmatics.com",
        model: "enhanced+diarize",
        audioUsdPerHour: 0.3,
    },
    {
        key: "claude",
        provider: "Claude Code",
        baseUrl: "http://agent-bridge:8787/v1",
        model: "claude-sonnet-5",
        summaries: true,
        inputUsdPerMillion: 3,
        outputUsdPerMillion: 15,
    },
    {
        key: "claudeLearn",
        provider: "Claude Code",
        baseUrl: "http://agent-bridge:8787/v1",
        model: "claude-opus-5",
        learn: true,
        inputUsdPerMillion: 15,
        outputUsdPerMillion: 75,
    },
    {
        key: "openai",
        provider: "OpenAI",
        baseUrl: null,
        model: "gpt-4o-mini",
    },
];

type DemoText = (en: string, cs: string) => string;
export type DemoLanguage = "en" | "cs";
export type DemoFixtures = ReturnType<typeof demoFixtures>;

/** Select the text for the same demo scenario in either locale. */
export function demoFixtures(locale: AppLocale) {
    const czech = locale === "cs-CZ";
    const text: DemoText = (en, cs) => (czech ? cs : en);
    const language: DemoLanguage = czech ? "cs" : "en";
    const alexName = text("Alex Morgan", "Jitka Dvořáková");
    const priyaName = text("Priya Raman", "Tereza Šimková");
    const lenaName = text("Lena Fischer", "Lenka Křížová");
    const companyName = text("Northwind Studio", "Studio Větrovrat");
    const clientName = text("Bluefin Logistics", "Parma Rozvoz");

    const users: readonly DemoUser[] = [
        {
            key: "alex",
            name: alexName,
            email: "alex@example.com",
            password: "demo-password-123",
        },
        {
            key: "priya",
            name: priyaName,
            email: "priya@example.com",
            password: "demo-password-123",
        },
    ];

    const people: readonly DemoPerson[] = [
        {
            key: "alex",
            name: alexName,
            email: "alex@example.com",
            notes: text(
                "Product lead at Northwind Studio.",
                "Vede produkt ve studiu Větrovrat.",
            ),
        },
        {
            key: "priya",
            name: priyaName,
            email: "priya@example.com",
            notes: text(
                "Product designer. Runs the usability sessions.",
                "Produktová designérka. Vede testy použitelnosti.",
            ),
        },
        {
            key: "marek",
            name: text("Marek Dvořák", "Marek Řehák"),
            notes: text(
                "Backend engineer on the Pathfinder team.",
                "Vývojář backendu v týmu Trasníku.",
            ),
            nicknames: [text("Mark", "Mára")],
        },
        {
            key: "lena",
            name: lenaName,
            notes: text(
                "Operations director at Bluefin Logistics. Main client contact for Harbor.",
                "Provozní ředitelka ve firmě Parma Rozvoz. Hlavní kontakt pro projekt Přístav.",
            ),
        },
        {
            key: "sam",
            name: text("Sam Okafor", "Šimon Vrbata"),
            notes: text(
                "Guest lecturer on field research methods.",
                "Hostující lektor metod terénního výzkumu.",
            ),
        },
        {
            key: "jonas",
            name: text("Jonas Weber", "Jonáš Pokorný"),
            notes: text(
                "Dispatcher at the Bluefin Rotterdam depot.",
                "Dispečer v rotterdamském depu firmy Parma.",
            ),
        },
    ];

    const things: readonly DemoThing[] = [
        {
            key: "northwind",
            typeKey: "organization",
            name: companyName,
            description: text("Our product studio.", "Naše produktové studio."),
        },
        {
            key: "bluefin",
            typeKey: "organization",
            name: clientName,
            description: text(
                "Freight and last-mile delivery client.",
                "Klient, který zajišťuje přepravu zásilek a jejich doručení zákazníkům.",
            ),
            nicknames: [text("Bluefin", "Parma")],
        },
        {
            key: "harbor",
            typeKey: "project",
            name: text("Harbor", "Přístav"),
            description: text(
                "Customer portal redesign for Bluefin Logistics.",
                "Nový zákaznický portál pro firmu Parma Rozvoz.",
            ),
        },
        {
            key: "pathfinder",
            typeKey: "product",
            name: text("Pathfinder", "Trasník"),
            description: text(
                "Route planning app for drivers.",
                "Aplikace pro řidiče na plánování tras.",
            ),
        },
        {
            key: "platform",
            typeKey: "team",
            name: text("Platform team", "Tým platformy"),
        },
        {
            key: "eta",
            typeKey: "term",
            name: text("ETA board", "Přehled příjezdů"),
            description: text(
                "The live arrival board dispatchers watch.",
                "Přehled odhadovaných příjezdů, který dispečeři sledují v reálném čase.",
            ),
        },
    ];

    const facts: readonly DemoFact[] = [
        {
            subject: { person: "lena" },
            relationKey: "works_for",
            object: { thing: "bluefin" },
        },
        {
            subject: { person: "alex" },
            relationKey: "leads",
            object: { thing: "harbor" },
        },
        {
            subject: { thing: "harbor" },
            relationKey: "project_for",
            object: { thing: "bluefin" },
        },
        {
            subject: { person: "priya" },
            relationKey: "works_on",
            object: { thing: "harbor" },
        },
        {
            subject: { person: "jonas" },
            relationKey: "works_for",
            object: { thing: "bluefin" },
        },
        {
            subject: { person: "lena" },
            relationKey: "has_role",
            object: {
                literal: text("Operations director", "Provozní ředitelka"),
            },
        },
    ];

    const summaryTemplates: readonly DemoCustomTemplate[] = [
        {
            id: "client-meeting",
            name: text("Client meeting notes", "Zápis z jednání s klientem"),
            prompt: text(
                "Summarize this client meeting for the delivery team. Start with the decisions, then open questions, then risks the client raised. Name who owns each follow-up.\n\n{transcription}",
                "Shrň jednání s klientem pro realizační tým. Začni rozhodnutími, pak uveď otevřené otázky a rizika, která klient zmínil. U každého navazujícího úkolu napiš, kdo ho má na starosti.\n\n{transcription}",
            ),
        },
    ];

    const folderNames = {
        Clients: text("Clients", "Klienti"),
        "Clients/Bluefin Logistics": clientName,
        Research: text("Research", "Výzkum"),
        Internal: text("Internal", "Interní"),
        "Internal/Team syncs": text("Team syncs", "Týmové porady"),
        "Usability studies": text("Usability studies", "Testy použitelnosti"),
    } satisfies Record<DemoFolderPath, string>;

    const proposalReady = text(
        "The revised Harbor proposal is ready to send.",
        "Upravená nabídka k Přístavu je připravená k odeslání.",
    );
    const testComplete = text(
        "The next tracking-page test can be marked complete.",
        "Další test stránky pro sledování zásilek můžete označit za hotový.",
    );

    const mail: DemoMail = {
        key: "harbor-follow-up-mail",
        owner: "alex",
        title: text(
            "Harbor proposal follow-up",
            "Přístav – doplnění k nabídce",
        ),
        daysAgo: 1,
        hour: 16,
        fromName: lenaName,
        fromAddress: "lena@example.com",
        text: `${proposalReady} ${text("Please move the final delivery to Friday so Priya can add the last prototype note.", "Prosím, posuňte odeslání na pátek, ať Tereza stihne přidat poslední poznámku k prototypu.")} ${testComplete}`,
        summary: {
            provider: "Claude Code",
            model: "claude-sonnet-5",
            markdown: text(
                "Lena tells Alex the revised Harbor proposal is ready. She asks to send it on **Friday** so Priya can add one last note about the prototype. The next tracking-page test can be marked complete.",
                "Lenka píše Jitce, že upravená nabídka k Přístavu je připravená. Prosí o posunutí odeslání na **pátek**, aby Tereza stihla doplnit poslední poznámku k prototypu. Další test stránky pro sledování zásilek lze označit za hotový.",
            ),
            keyPoints: [
                text("Send the proposal on Friday", "Odeslat nabídku v pátek"),
                text(
                    "Close the tracking-page test",
                    "Uzavřít test stránky pro sledování zásilek",
                ),
            ],
        },
        privateFolders: ["Clients/Bluefin Logistics"],
        orgFolders: ["Clients/Bluefin Logistics"],
    };

    const meeting: DemoMeeting = {
        calendarEventId: "demo-weekly-sync-event",
        owner: "alex",
        title: text("Weekly sync", "Týdenní porada"),
        folder: "Internal/Team syncs",
        taskSource: "product-sync",
        hour: 15,
        durationMinutes: 30,
        invitees: ["alex", "priya"],
        points: [
            {
                text: text(
                    "Confirm the Pathfinder release checklist for Thursday",
                    "Potvrdit seznam kroků ke čtvrtečnímu vydání Trasníku",
                ),
            },
            {
                text: text(
                    "Plan the Harbor prototype usability sessions",
                    "Naplánovat testy použitelnosti prototypu Přístavu",
                ),
                children: [
                    text(
                        "Agree how to explain the arrival window to customers",
                        "Domluvit se, jak zákazníkům vysvětlit časové okno doručení",
                    ),
                ],
            },
            {
                text: text(
                    "Resolve the Dispatch API write permission for rescheduling",
                    "Vyřešit oprávnění k zápisu do dispečerského API pro změny termínu doručení",
                ),
            },
        ],
    };

    return {
        companyName,
        users,
        people,
        things,
        facts,
        summaryTemplates,
        folderNames,
        mail,
        mailQuotes: { proposalReady, testComplete },
        meeting,
        recordings: demoRecordings(text, language),
        language,
        uiLocale: czech ? locale : null,
        restricted: {
            parentName: text(
                "Restricted folder demo",
                "Ukázka složky s omezeným přístupem",
            ),
            folderName: text("Pilot audience", "Přístup k pilotu"),
            outsiderName: text("Robin Fields", "Radim Hložek"),
        },
    };
}

function demoRecordings(
    text: DemoText,
    language: DemoLanguage,
): readonly DemoRecording[] {
    const kickoff: DemoTurn[] = [
        {
            speaker: "speaker_0",
            text: text(
                "Thanks for making the time, everyone. The goal today is simple: agree what Harbor has to do for the pilot in March, and what can wait. Lena, do you want to start with what your dispatchers are struggling with?",
                "Díky, že jste si udělali čas. Dneska si řekneme, co musí Přístav umět pro březnový pilot a co počká. Lenko, začneš tím, co teď vašim dispečerům nejvíc komplikuje práci?",
            ),
        },
        {
            speaker: "speaker_1",
            text: text(
                "Sure. Right now our customers call the depot to ask where their shipment is. Every call takes a dispatcher away from the ETA board. On a bad day that is two hundred calls in Rotterdam alone.",
                "Jasně. Zákazníci teď volají do depa a ptají se, kde mají zásilku. Při každém takovém hovoru musí dispečer přestat hlídat příjezdy. Když je špatný den, jen v Rotterdamu je těch hovorů dvě stě.",
            ),
        },
        {
            speaker: "speaker_0",
            text: text(
                "So the first win is self-service tracking. A customer opens the portal, sees the shipment, sees a realistic arrival window, and does not need to call.",
                "Takže nejvíc pomůže, když si zásilku najdou sami. Otevřou portál, uvidí, kde zásilka je a kdy zhruba dorazí, a nemusí nám volat.",
            ),
        },
        {
            speaker: "speaker_1",
            text: text(
                "Exactly. And the arrival window has to be honest. If the portal says ten to twelve and the truck arrives at two, they will call anyway, and they will be angrier.",
                "Přesně. A ten odhad musí sedět. Když na portálu bude mezi desátou a dvanáctou a auto přijede ve dvě, stejně zavolají, jen budou víc naštvaní.",
            ),
        },
        {
            speaker: "speaker_2",
            text: text(
                "That is where Pathfinder helps. The route planner already recalculates every few minutes from the driver's position. We can expose the same estimate through an API instead of building a second one.",
                "S tím nám pomůže Trasník. Plánovač už teď každých pár minut přepočítává příjezd podle polohy řidiče. Můžeme ten odhad dávat přes API a nepočítat ho podruhé.",
            ),
        },
        {
            speaker: "speaker_1",
            text: text(
                "How fresh would that be? Our current board lags about fifteen minutes behind reality.",
                "A jak čerstvé to bude? Náš přehled má teď proti skutečnosti tak čtvrt hodiny zpoždění.",
            ),
        },
        {
            speaker: "speaker_2",
            text: text(
                "Under two minutes for trucks with the app running. For subcontractors without the app we only have the depot scans, so those stay coarse. I would show them differently in the portal.",
                "U aut se zapnutou aplikací do dvou minut. U dopravců bez aplikace máme jen skeny z depa, tam to tak přesné nebude. Na portálu bych to ukázal jinak.",
            ),
        },
        {
            speaker: "speaker_3",
            text: text(
                "From the design side I would make that difference visible but calm. A precise window for live trucks, and for the others a plain message: arriving today, we will update you when it leaves the depot.",
                "Ukázala bych ten rozdíl jednoduše. U aut, která sledujeme živě, dáme časové okno. U ostatních stačí: Doručíme dnes. Až zásilka vyjede z depa, dáme vám vědět.",
            ),
        },
        {
            speaker: "speaker_1",
            text: text(
                "I like that. Customers can live with less detail. What they cannot live with is detail that turns out to be wrong.",
                "To se mi líbí. Míň podrobností zákazníkům nevadí. Vadí jim, když se podle nich zařídí a pak je všechno jinak.",
            ),
        },
        {
            speaker: "speaker_0",
            text: text(
                "Let us talk about scope. I propose three things for the pilot: tracking with the arrival window, delivery notifications by email, and a simple way to change the delivery slot. Invoicing and returns wait for phase two.",
                "Tak co do pilotu? Navrhuju tři věci: sledování zásilky s časem příjezdu, upozornění e-mailem a jednoduchou změnu termínu doručení. Faktury a vratky nechme na druhou fázi.",
            ),
        },
        {
            speaker: "speaker_1",
            text: text(
                "Changing the slot is the one my team would love most. Half of the calls that are not about tracking are about rescheduling.",
                "Tu změnu termínu by u nás uvítali nejvíc. Když někdo nevolá kvůli poloze zásilky, tak v půlce případů chce právě jiný čas.",
            ),
        },
        {
            speaker: "speaker_2",
            text: text(
                "Rescheduling touches the dispatch system, so it is the riskiest part. I need read and write access to your dispatch API in a test environment before I can estimate it.",
                "Změna termínu zasahuje do dispečerského systému, takže je to největší riziko. Než řeknu, jak dlouho to zabere, potřebuju na vašem testovacím API číst i zapisovat.",
            ),
        },
        {
            speaker: "speaker_1",
            text: text(
                "I can get you that. Our IT team needs a written request, but it usually takes a week. I will send you the contact today.",
                "To zařídím. Naše IT chce písemnou žádost, většinou to trvá týden. Kontakt ti pošlu ještě dneska.",
            ),
        },
        {
            speaker: "speaker_3",
            text: text(
                "For the portal itself I want to test the tracking page with real customers early. Lena, could we recruit five or six of your business customers for a short session next month?",
                "Stránku se zásilkou bych chtěla co nejdřív zkusit s opravdovými zákazníky. Lenko, seženeme na příští měsíc pět nebo šest firemních zákazníků na krátké testování?",
            ),
        },
        {
            speaker: "speaker_1",
            text: text(
                "Yes, I have a few in mind who complain loudly, which is perfect for this. I will ask them this week.",
                "Jo, pár jich mám v hlavě. Když jim něco nesedí, hned to řeknou, takže budou ideální. Ozvu se jim tenhle týden.",
            ),
        },
        {
            speaker: "speaker_0",
            text: text(
                "Timeline. If we have API access by mid-month, Marek thinks a working tracking page is four weeks away. Notifications are another two. Rescheduling we estimate after we see the API.",
                "A teď termíny. Jestli dostaneme přístup k API do poloviny měsíce, Marek počítá se čtyřmi týdny na funkční sledování zásilek. Na upozornění další dva. Změnu termínu odhadneme, až uvidíme API.",
            ),
        },
        {
            speaker: "speaker_1",
            text: text(
                "That works for us. The pilot depot is Rotterdam, and I would like the drivers there to know about it before customers do.",
                "To nám sedí. Pilot pojedeme v Rotterdamu a byla bych ráda, kdyby o něm tamní řidiči věděli dřív než zákazníci.",
            ),
        },
        {
            speaker: "speaker_0",
            text: text(
                "Good point. I will put together the written proposal with scope, timeline and the pilot plan by Friday, and include a short briefing for the drivers.",
                "Dobrá připomínka. Do pátku sepíšu nabídku s rozsahem, termíny a plánem pilotu. Přidám k tomu krátké pokyny pro řidiče.",
            ),
        },
        {
            speaker: "speaker_1",
            text: text(
                "Perfect. Send it to me and I will take it to our board meeting on the twentieth.",
                "Super. Pošli mi to a já to dám na jednání vedení dvacátého.",
            ),
        },
        {
            speaker: "speaker_0",
            text: text(
                "To recap: pilot scope is tracking, notifications and rescheduling. Marek gets API access, Priya runs the customer sessions, and I send the proposal by Friday. Thanks, everyone.",
                "Takže pilot bude mít sledování, upozornění a změnu termínu. Marek si vezme přístup k API, Tereza povede testy se zákazníky a já pošlu návrh do pátku. Díky všem.",
            ),
        },
    ];

    const productSync: DemoTurn[] = [
        {
            speaker: "speaker_0",
            text: text(
                "Morning. Short one today. Path finder release first, then the Harbor prototype, then anything blocking.",
                "Dobré ráno. Dneska jen krátce. Začneme tím, jak je na tom Trávník před vydáním, pak prototyp Přístavu a nakonec co nás brzdí.",
            ),
        },
        {
            speaker: "speaker_2",
            text: text(
                "The Path finder release is on track for Thursday. The offline maps fix is merged, and the crash on older Android phones is gone in the beta.",
                "Vydání aplikace Trávník pořád stíháme na čtvrtek. Oprava offline map je začleněná a na starších telefonech s Androidem už beta nepadá.",
            ),
        },
        {
            speaker: "speaker_0",
            text: text(
                "Great. Marek, can you write the release notes this time? Support keeps asking what changed.",
                "Super. Marku, sepíšeš tentokrát poznámky k vydání? Podpora se pořád ptá, co se změnilo.",
            ),
        },
        {
            speaker: "speaker_2",
            text: text(
                "Yes, I will have them ready by Wednesday so support can read them before the release.",
                "Jo, do středy to bude, ať si to podpora stihne přečíst před vydáním.",
            ),
        },
        {
            speaker: "speaker_1",
            text: text(
                "Harbor prototype: the tracking page is clickable now. I tested it with two people from Blue Fin's customer service, and both understood the arrival window without explanation.",
                "K Přístavu: sledování zásilek už se dá proklikat. Zkusila jsem to se dvěma lidmi ze zákaznické podpory firmy Palma a oba hned pochopili, kdy má zásilka dorazit.",
            ),
        },
        {
            speaker: "speaker_1",
            text: text(
                "One thing came up twice: people want to see the driver's name. I am not sure we want that, for privacy reasons.",
                "Dvakrát ale padlo, že by chtěli vidět jméno řidiče. Kvůli soukromí bych s tím byla opatrná.",
            ),
        },
        {
            speaker: "speaker_0",
            text: text(
                "Let us not show the name. A first name and a photo is something drivers would have to agree to. Put it on the list for Lena.",
                "Jméno tam nedávejme. I kdybychom ukázali jen křestní jméno a fotku, řidiči by s tím museli souhlasit. Připiš to mezi otázky pro Lenku.",
            ),
        },
        {
            speaker: "speaker_2",
            text: text(
                "On the API side, I got test access to the Blue Fin dispatch system yesterday. Reading shipments works. Writing a new slot fails with a permission error, so I have asked their IT team.",
                "Včera mi dali testovací přístup do dispečerského systému firmy Palma. Zásilky načtu, ale změnu termínu to odmítne kvůli oprávnění. Už jsem napsal jejich IT.",
            ),
        },
        {
            speaker: "speaker_0",
            text: text(
                "Is that blocking the estimate?",
                "Brání ti to udělat odhad?",
            ),
        },
        {
            speaker: "speaker_2",
            text: text(
                "Partly. I can estimate the reading side now. For rescheduling I need the write access, so maybe end of next week.",
                "Zčásti. Čtení už odhadnu. U změny termínu potřebuju povolit zápis, takže snad koncem příštího týdne.",
            ),
        },
        {
            speaker: "speaker_1",
            text: text(
                "Also, the Rotterdam depot sent us their shift plan. The busiest window is between seven and nine in the morning, which is when the notifications should be most careful.",
                "Ještě nám z Rotterdamu poslali rozpis směn. Největší nápor mají ráno mezi sedmou a devátou, tak v tu dobu musíme s upozorněními zacházet opatrně.",
            ),
        },
        {
            speaker: "speaker_0",
            text: text(
                "Good. Priya, can you send the revised Harbor proposal to Lena before Friday, after you add the last prototype note?",
                "Dobře. Terezo, pošleš Lence upravenou nabídku k Přístavu ještě před pátkem? Až do ní doplníš tu poslední poznámku k prototypu.",
            ),
        },
        {
            speaker: "speaker_1",
            text: text(
                "Will do. I will add a short note on what is real and what is mocked.",
                "Jasně. Připíšu, co už doopravdy funguje a co prototyp jen napodobuje.",
            ),
        },
        {
            speaker: "speaker_0",
            text: text(
                "Last thing: I want us to book the usability sessions for the week of the twelfth. That is it, thanks.",
                "A poslední věc: zamluvme termíny testů použitelnosti na týden od dvanáctého. To je všechno, díky.",
            ),
        },
    ];

    const designReview: DemoTurn[] = [
        {
            speaker: "speaker_0",
            text: text(
                "Let us walk through the driver onboarding flow for Path finder. I changed the order since last week: permissions come after the welcome screen now, not before.",
                "Projdeme si první spuštění aplikace Trávník očima řidiče. Od minula jsem přehodila pořadí. O oprávnění žádáme až po uvítání.",
            ),
        },
        {
            speaker: "speaker_1",
            text: text(
                "That already feels better. Asking for location before saying why was the main complaint in the Path finder reviews.",
                "To je hned lepší. V recenzích aplikace Trávník lidem nejvíc vadilo, že chtěla znát polohu dřív, než řekla proč.",
            ),
        },
        {
            speaker: "speaker_0",
            text: text(
                "Right. The welcome screen explains in one sentence why we need the location, then the system prompt comes. In the test, nobody declined it.",
                "Přesně. Na uvítací obrazovce je jedna věta o tom, proč polohu potřebujeme, a až pak se zeptá systém. Při testování to nikdo nezamítl.",
            ),
        },
        {
            speaker: "speaker_1",
            text: text(
                "How many screens is the whole flow now?",
                "A kolika obrazovkami teď řidič projde?",
            ),
        },
        {
            speaker: "speaker_0",
            text: text(
                "Four. Welcome, permissions, vehicle details, and a practice route. The practice route is optional, but drivers who did it made fewer mistakes on their first day.",
                "Čtyři obrazovky. Uvítání, oprávnění, údaje o autě a zkušební trasa. Ta je dobrovolná, ale kdo si ji projel, dělal první den míň chyb.",
            ),
        },
        {
            speaker: "speaker_1",
            text: text(
                "Can the depot pre-fill the vehicle details? The drivers often do not know the plate number by heart.",
                "Nemohli by údaje o autě vyplnit rovnou v depu? Řidiči často neznají espézetku zpaměti.",
            ),
        },
        {
            speaker: "speaker_0",
            text: text(
                "Good idea. If the dispatcher assigns the vehicle first, the app can just ask the driver to confirm it.",
                "Dobrý nápad. Když dispečer přiřadí auto předem, řidič ho v aplikaci jen potvrdí.",
            ),
        },
        {
            speaker: "speaker_1",
            text: text(
                "Then I am happy with this. Let us ship it in the next Pathfinder release and watch the completion rate.",
                "Tak za mě dobrý. Dejme to do příští verze Trasníku a sledujme, kolik řidičů projde až do konce.",
            ),
        },
    ];

    const lecture: DemoTurn[] = [
        {
            speaker: "",
            text: text(
                "Good afternoon. Today is about field research: what it means to study people where they actually work, rather than in a meeting room or a lab. I will cover why it matters, how to plan a visit, how to observe without disturbing, and how to turn notes into findings.",
                "Dobré odpoledne. Dneska se podíváme na terénní výzkum. Co se dozvíte, když za lidmi vyrazíte přímo do práce místo toho, abyste si je pozvali do zasedačky nebo do laboratoře? Probereme, proč se to vyplatí, jak návštěvu naplánovat, jak pozorovat a nepřekážet a co pak udělat s poznámkami.",
            ),
        },
        {
            speaker: "",
            text: text(
                "Let us start with why. People are poor reporters of their own routines. Ask a dispatcher how they handle a late truck and they will describe the official process. Watch them for an hour and you will see sticky notes, a second phone, and a colleague they shout to across the room. Those workarounds are where the real requirements hide.",
                "Začněme tím, proč má smysl jít na místo. Lidé často nedovedou popsat vlastní každodenní práci. Zeptejte se dispečera, co dělá, když má auto zpoždění, a řekne vám oficiální postup. Vydržte tam hodinu a uvidíte lístečky, druhý telefon i kolegu, na kterého volá přes místnost. Právě z těchhle zkratek poznáte, co lidé opravdu potřebují.",
            ),
        },
        {
            speaker: "",
            text: text(
                "Planning a visit starts with a question, not a script. Write down the two or three decisions your team needs to make, and what you would have to see to make them with confidence. Then pick sites that differ: a busy depot and a quiet one, an experienced team and a new one.",
                "Při plánování návštěvy začněte otázkou. Sepište si dvě nebo tři rozhodnutí, která tým čekají, a co potřebujete vidět, abyste je mohli udělat s klidem. Pak vyberte různá místa. Třeba rušné a klidné depo nebo zkušenou a novou směnu.",
            ),
        },
        {
            speaker: "",
            text: text(
                "Permission matters more than people expect. Ask the site manager, explain what you will record and what you will not, and tell everyone on the floor who you are. If someone does not want to be observed, you thank them and move on. Never record a person who has not agreed to it.",
                "Souhlas je důležitější, než se zdá. Domluvte se s vedoucím, vysvětlete, co budete zaznamenávat, a na místě se všem představte. Když někdo nechce, abyste ho při práci pozorovali, poděkujte a nechte ho pracovat. Bez souhlasu nikoho nenahrávejte.",
            ),
        },
        {
            speaker: "",
            text: text(
                "Now, observing. Your first job is to be boring. Sit where you can see the work but are not in the way. For the first half hour, just watch and write down what happens, with times. Resist the urge to ask why. You will ask later.",
                "Teď k pozorování. První úkol je splynout s pozadím. Sedněte si tak, abyste viděli na práci a nepřekáželi. První půlhodinu jen sledujte dění a zapisujte si, co se kdy stalo. S otázkami počkejte.",
            ),
        },
        {
            speaker: "",
            text: text(
                "When you do ask, ask about the last time, not about usually. Tell me about the last truck that was late is a much better question than what do you usually do when trucks are late. The last time gives you a story with details; usually gives you the manual.",
                "Až se budete ptát, ptejte se na poslední konkrétní případ. „Co se dělo, když mělo naposledy auto zpoždění?“ vám dá víc než „Co obvykle děláte při zpoždění?“ V prvním případě uslyšíte příběh s detaily, ve druhém spíš výtah z příručky.",
            ),
        },
        {
            speaker: "",
            text: text(
                "Write two kinds of notes and keep them apart: what you saw, and what you think it means. Mixing them is the most common mistake I see. On the page, an observation is something a camera could have recorded. Everything else is interpretation, and it belongs in a separate column.",
                "V poznámkách si oddělte dvě věci: co jste viděli a co si myslíte, že to znamená. Lidi to často smíchají dohromady. Pozorování je to, co by zachytila kamera. Výklad si zapisujte do vedlejšího sloupce.",
            ),
        },
        {
            speaker: "",
            text: text(
                "After the visit, do the debrief the same day. Memory fades fast, and the small things go first: the sticky note, the sigh, the shortcut. Spend thirty minutes with your team going through the notes and marking surprises.",
                "Poznámky si společně projděte ještě v den návštěvy. Detaily mizí z paměti nejrychleji: lísteček, povzdech, zkratka v postupu. Dejte tomu s týmem půl hodiny a vyznačte si, co vás překvapilo.",
            ),
        },
        {
            speaker: "",
            text: text(
                "Turning notes into findings is a sorting exercise. Put every observation on its own card, group cards that seem to belong together, and name each group with a sentence, not a word. Dispatchers keep a private list of unreliable drivers is a finding. Trust is a label.",
                "Pak pozorování roztřiďte. Na každou kartičku napište jedno, podobné dejte k sobě a každou hromádku pojmenujte celou větou. „Dispečeři si vedou vlastní seznam nespolehlivých řidičů“ je zjištění. „Důvěra“ je jen štítek.",
            ),
        },
        {
            speaker: "",
            text: text(
                "Finally, connect findings back to the decisions you wrote down before the visit. For each decision, say what you saw that supports it, what contradicts it, and what you still do not know. That last part is the start of your next visit.",
                "Nakonec se vraťte k rozhodnutím ze začátku. U každého si řekněte, co jste viděli v jeho prospěch, co mu odporuje a co pořád nevíte. Právě od toho se odvine příští návštěva.",
            ),
        },
        {
            speaker: "",
            text: text(
                "For next week, read the two case studies in the course folder and plan a one-hour observation at a workplace you have access to. Bring your question and your site choice to the seminar. Thank you.",
                "Na příští týden si přečtěte dvě případové studie ve složce kurzu a naplánujte hodinu pozorování na pracovišti, kam se dostanete. Na seminář přineste svoji otázku a řekněte nám, kde budete pozorovat. Děkuju.",
            ),
        },
    ];

    const pilotCall: DemoTurn[] = [
        {
            speaker: "speaker_1",
            text: text(
                "Hi Lena, thanks for picking up. I wanted to check the pilot scope with you before I send the proposal.",
                "Ahoj Lenko, díky, že to bereš. Než pošlu nabídku, chci s tebou ještě ověřit, co všechno má být v pilotu.",
            ),
        },
        {
            speaker: "speaker_2",
            text: text(
                "Of course. I talked to our board chair yesterday, and the main question was cost. They want to see what the pilot costs before they agree to anything after it.",
                "Jasně. Včera jsem mluvila s předsedou představenstva a zajímala ho hlavně cena. Než kývnou na pokračování, chtějí vědět, kolik vyjde pilot.",
            ),
        },
        {
            speaker: "speaker_1",
            text: text(
                "That is fair. The proposal has a fixed price for the pilot and a separate estimate for the rollout, so they can decide one at a time.",
                "To dává smysl. V nabídce je pevná cena za pilot a zvlášť odhad pro další depa. Můžou se rozhodnout postupně.",
            ),
        },
        {
            speaker: "speaker_2",
            text: text(
                "Good. And the pilot is only Rotterdam, right? Antwerp is in the middle of a system migration and would not cope.",
                "Dobře. A pilot je jen v Rotterdamu, že? V Antverpách právě mění systémy a nezvládli by to.",
            ),
        },
        {
            speaker: "speaker_1",
            text: text(
                "Only Rotterdam. Antwerp would be the first site after the pilot, at the earliest in the summer.",
                "Jen v Rotterdamu. Antverpy by přišly na řadu jako první po pilotu, nejdřív v létě.",
            ),
        },
        {
            speaker: "speaker_2",
            text: text(
                "Then I think we are aligned. Send it over and I will put it on the agenda.",
                "Tak jsme domluvené. Pošli mi to a přidám to na program jednání.",
            ),
        },
    ];

    const dispatcherInterview: DemoTurn[] = [
        {
            speaker: "speaker_0",
            text: text(
                "Thanks for letting us sit with you this morning. Could you tell me about the last time a customer called about a late delivery?",
                "Díky, že tu s vámi dneska můžeme chvíli být. Vzpomenete si, kdy naposledy volal zákazník kvůli zpožděné zásilce?",
            ),
        },
        {
            speaker: "speaker_1",
            text: text(
                "About twenty minutes ago, actually. A pharmacy. Their delivery was supposed to arrive at nine and the truck was still stuck at the ring road.",
                "Tak před dvaceti minutami. Volali z lékárny. Zásilka měla dorazit v devět a auto ještě stálo v koloně na okruhu.",
            ),
        },
        {
            speaker: "speaker_0",
            text: text("What did you do?", "Co jste udělal?"),
        },
        {
            speaker: "speaker_1",
            text: text(
                "First I looked at the board, but the board said on time, because it only updates when the driver scans. So I called the driver, he told me thirty minutes, and I called the pharmacy back.",
                "Nejdřív jsem koukl na přehled. Podle něj to bylo včas, jenže se mění až při dalším skenu. Zavolal jsem řidiči, řekl mi půl hodiny a pak jsem volal zpátky do lékárny.",
            ),
        },
        {
            speaker: "speaker_0",
            text: text(
                "How often do you call drivers like that?",
                "Jak často takhle voláte řidičům?",
            ),
        },
        {
            speaker: "speaker_1",
            text: text(
                "Thirty, forty times a day. I keep a list of drivers who always answer and who never do. The ones who never answer, I just add half an hour.",
                "Třicetkrát, čtyřicetkrát denně. Mám seznam, kdo to bere vždycky a kdo nikdy. U těch, co to neberou, prostě přičtu půl hodiny.",
            ),
        },
        {
            speaker: "speaker_0",
            text: text(
                "If customers could see the live position themselves, what would change for you?",
                "Co by se pro vás změnilo, kdyby zákazníci sami viděli, kde auto právě je?",
            ),
        },
        {
            speaker: "speaker_1",
            text: text(
                "Honestly, I would have my mornings back. But only if it is right. If it is wrong, they will call me anyway, and then I have to explain why the website lies.",
                "Upřímně? Měl bych dopoledne na práci. Ale jen pokud by to ukazovalo správně. Jinak zavolají stejně a já jim ještě budu vysvětlovat, proč jim web lže.",
            ),
        },
    ];

    // Newest first as the list shows them.
    return [
        {
            key: "product-sync",
            owner: "alex",
            title: text(
                "Weekly product sync",
                "Týdenní porada produktového týmu",
            ),
            daysAgo: 0,
            hour: 9,
            durationMinutes: 27,
            origin: "plaud",
            transcript: {
                provider: "ElevenLabs",
                model: "scribe_v2+diarize",
                language,
                turns: productSync,
                speakers: {
                    speaker_0: { person: "alex", status: "confirmed" },
                    speaker_1: {
                        person: "priya",
                        status: "suggested",
                        confidence: 0.82,
                    },
                    speaker_2: { status: "open" },
                },
                topics: [
                    {
                        title: text(
                            "Pathfinder release on Thursday",
                            "Trasník vyjde ve čtvrtek",
                        ),
                        atTurn: 0,
                    },
                    {
                        title: text(
                            "Harbor prototype feedback",
                            "Zpětná vazba k prototypu Přístavu",
                        ),
                        atTurn: 4,
                    },
                    {
                        title: text(
                            "Dispatch API access",
                            "Přístup k dispečerskému API",
                        ),
                        atTurn: 7,
                    },
                    {
                        title: text(
                            "Rotterdam shift plan and next steps",
                            "Směny v Rotterdamu a další kroky",
                        ),
                        atTurn: 10,
                    },
                ],
            },
            summary: {
                provider: "Claude Code",
                model: "claude-sonnet-5",
                markdown: text(
                    "## Overview\n\nA short weekly sync covering the Pathfinder release, the Harbor prototype and the Bluefin dispatch API.\n\n## Pathfinder\n\n- Release is on track for **Thursday**; the offline maps fix is merged and the Android crash is fixed in the beta.\n- Marek writes the release notes for support.\n\n## Harbor prototype\n\n- The tracking page is clickable. Two Bluefin customer service testers understood the arrival window without help.\n- Testers asked for the driver's name. The team decided **not** to show it without the drivers' consent.\n\n## Dispatch API\n\n| Area | Status |\n| --- | --- |\n| Reading shipments | Works in test |\n| Writing a new slot | Permission error, asked Bluefin IT |\n\n## Next steps\n\nUsability sessions are planned for the week of the twelfth.",
                    "## Přehled\n\nKrátká porada k vydání Trasníku, prototypu Přístavu a přístupu k dispečerskému API firmy Parma.\n\n## Trasník\n\n- Vydání je naplánované na **čtvrtek**. Oprava offline map je začleněná a beta na starších telefonech s Androidem už nepadá.\n- Marek sepíše poznámky k vydání pro zákaznickou podporu.\n\n## Prototyp Přístavu\n\n- Stránka pro sledování zásilek už má funkční ovládání. Dva lidé ze zákaznické podpory firmy Parma pochopili časové okno doručení bez vysvětlení.\n- Při testu padla otázka na jméno řidiče. Tým ho **bez souhlasu řidičů nezveřejní**.\n\n## Dispečerské API\n\n| Oblast | Stav |\n| --- | --- |\n| Čtení údajů o zásilkách | V testu funguje |\n| Změna termínu doručení | Chybí oprávnění, žádost je u IT firmy Parma |\n\n## Další kroky\n\nTesty použitelnosti jsou v plánu na týden od dvanáctého.",
                ),
                keyPoints: [
                    text(
                        "Pathfinder release on Thursday",
                        "Trasník vyjde ve čtvrtek",
                    ),
                    text(
                        "Driver names stay hidden in the portal",
                        "Jména řidičů se v portálu nezobrazí",
                    ),
                    text(
                        "Rescheduling estimate waits for write access",
                        "Odhad práce na změně termínu čeká na povolení zápisu",
                    ),
                ],
                actionItems: [
                    text(
                        "Marek: release notes by Wednesday",
                        "Marek: sepsat poznámky k vydání do středy",
                    ),
                    text(
                        "Priya: send the revised Harbor proposal to Lena before Friday",
                        "Tereza: poslat Lence upravenou nabídku k Přístavu před pátkem",
                    ),
                    text(
                        "Alex: book usability sessions for the week of the twelfth",
                        "Jitka: zamluvit testy použitelnosti na týden od dvanáctého",
                    ),
                ],
            },
            tasks: [
                {
                    text: text(
                        "Check the Pathfinder offline maps fix in beta",
                        "Ověřit opravu offline map v betě Trasníku",
                    ),
                    assignee: "alex",
                    status: "done",
                    atTurn: 1,
                },
                {
                    text: text(
                        "Explain the Harbor prototype to the usability participants",
                        "Představit prototyp Přístavu účastníkům testů použitelnosti",
                    ),
                    assignee: "priya",
                    dueInDays: 5,
                    status: "open",
                    atTurn: 4,
                },
                {
                    text: text(
                        "Follow up on the Dispatch API write permission",
                        "Zjistit stav žádosti o oprávnění k zápisu v dispečerském API",
                    ),
                    assignee: "marek",
                    dueInDays: 1,
                    status: "open",
                    atTurn: 7,
                },
                {
                    text: text(
                        "Write the Pathfinder release notes for support",
                        "Sepsat poznámky k vydání Trasníku pro zákaznickou podporu",
                    ),
                    assigneeHint: text("Marek", "Marek"),
                    dueInDays: 1,
                    duePhrase: text("by Wednesday", "do středy"),
                    status: "proposed",
                    atTurn: 3,
                },
                {
                    text: text(
                        "Send the revised Harbor proposal to Lena before Friday",
                        "Poslat Lence upravenou nabídku k Přístavu před pátkem",
                    ),
                    assignee: "priya",
                    dueInDays: 3,
                    duePhrase: text("before Friday", "před pátkem"),
                    status: "proposed",
                    atTurn: 11,
                    candidateTaskKeys: ["harbor-proposal", "pilot-budget"],
                },
                {
                    text: text(
                        "Book the usability sessions for the week of the twelfth",
                        "Zamluvit testy použitelnosti na týden od dvanáctého",
                    ),
                    assignee: "alex",
                    dueInDays: 5,
                    duePhrase: text(
                        "the week of the twelfth",
                        "týden od dvanáctého",
                    ),
                    status: "proposed",
                    atTurn: 13,
                },
            ],
            taskUpdates: [
                {
                    taskKey: "harbor-proposal",
                    kind: "due",
                    dueInDays: 3,
                    duePhrase: text("before Friday", "před pátkem"),
                    atTurn: 11,
                },
                {
                    taskKey: "dispatch-api",
                    kind: "done",
                    atTurn: 7,
                },
                {
                    taskKey: "pilot-budget",
                    kind: "drop",
                    atTurn: 6,
                },
                {
                    taskKey: "recruit-customers",
                    kind: "assignee",
                    assignee: "priya",
                    atTurn: 13,
                },
                {
                    taskKey: "interview-notes",
                    kind: "due_phrase",
                    duePhrase: text(
                        "after the next field visit",
                        "po příští návštěvě v terénu",
                    ),
                    atTurn: 0,
                },
            ],
            learn: [
                {
                    kind: "speaker",
                    label: "speaker_2",
                    person: "marek",
                    reason: text(
                        'Alex asks "Marek, can you write the release notes" and this speaker answers.',
                        "Jitka se ptá „Marku, sepíšeš tentokrát poznámky k vydání?“ a tento mluvčí odpovídá.",
                    ),
                    atTurns: [1, 3],
                },
                {
                    kind: "correction",
                    heard: text("Path finder", "Trávník"),
                    target: { thing: "pathfinder" },
                    replacement: text("Pathfinder", "Trasník"),
                    preTicked: true,
                },
                {
                    kind: "correction",
                    heard: text("Blue Fin", "Palma"),
                    target: { thing: "bluefin" },
                    replacement: text("Bluefin", "Parma"),
                    preTicked: true,
                },
                {
                    kind: "new_record",
                    ref: "n1",
                    recordKind: "entity",
                    typeKey: "location",
                    name: text("Rotterdam depot", "Depo v Rotterdamu"),
                    reason: text(
                        "The depot whose shift plan the team received.",
                        "Depo, které týmu poslalo rozpis směn.",
                    ),
                    atTurns: [10],
                },
                {
                    kind: "fact",
                    subject: { person: "marek" },
                    relationKey: "works_on",
                    object: { thing: "pathfinder" },
                    atTurn: 1,
                    preTicked: false,
                },
            ],
            privateFolders: [
                "Internal/Team syncs",
                "Clients/Bluefin Logistics",
            ],
            costs: [
                {
                    operation: "transcription",
                    provider: "ElevenLabs",
                    model: "scribe_v2+diarize",
                    audioSeconds: 27 * 60,
                    costUsd: 0.099,
                },
                {
                    operation: "summary",
                    provider: "Claude Code",
                    model: "claude-sonnet-5",
                    inputTokens: 9800,
                    outputTokens: 820,
                    costUsd: 0.0417,
                },
                {
                    operation: "topics",
                    provider: "Claude Code",
                    model: "claude-sonnet-5",
                    inputTokens: 9100,
                    outputTokens: 140,
                    costUsd: 0.0294,
                },
                {
                    operation: "learn",
                    provider: "Claude Code",
                    model: "claude-opus-5",
                    inputTokens: 14200,
                    outputTokens: 1300,
                    costUsd: 0.3105,
                },
                {
                    operation: "title",
                    provider: "Claude Code",
                    model: "claude-sonnet-5",
                    inputTokens: 2100,
                    outputTokens: 12,
                    costUsd: 0.0065,
                },
            ],
        },
        {
            key: "voice-memo",
            owner: "alex",
            title: text(
                "Ideas for the Q1 roadmap",
                "Nápady do plánu na první čtvrtletí",
            ),
            daysAgo: 0,
            hour: 7,
            durationMinutes: 3,
            origin: "plaud",
        },
        {
            key: "kickoff",
            owner: "alex",
            title: text(
                "Harbor kickoff with Bluefin Logistics",
                "Zahájení projektu Přístav s firmou Parma Rozvoz",
            ),
            daysAgo: 2,
            hour: 14,
            durationMinutes: 34,
            origin: "plaud",
            transcript: {
                provider: "ElevenLabs",
                model: "scribe_v2+diarize",
                language,
                turns: kickoff,
                speakers: {
                    speaker_0: { person: "alex", status: "confirmed" },
                    speaker_1: { person: "lena", status: "confirmed" },
                    speaker_2: { person: "marek", status: "confirmed" },
                    speaker_3: { person: "priya", status: "confirmed" },
                },
                topics: [
                    {
                        title: text(
                            "Why dispatchers need self-service tracking",
                            "Proč má smysl zpřístupnit sledování zásilek zákazníkům",
                        ),
                        atTurn: 0,
                    },
                    {
                        title: text(
                            "Honest arrival windows from Pathfinder",
                            "Spolehlivé odhady příjezdu z Trasníku",
                        ),
                        atTurn: 3,
                    },
                    { title: text("Pilot scope", "Rozsah pilotu"), atTurn: 9 },
                    {
                        title: text(
                            "Dispatch API and customer sessions",
                            "Dispečerské API a testy se zákazníky",
                        ),
                        atTurn: 11,
                    },
                    {
                        title: text(
                            "Timeline and the written proposal",
                            "Harmonogram a písemná nabídka",
                        ),
                        atTurn: 15,
                    },
                ],
            },
            summary: {
                provider: "Claude Code",
                model: "claude-sonnet-5",
                markdown: text(
                    '## Overview\n\nKickoff of **Harbor**, the customer portal for Bluefin Logistics. The team agreed the scope of the March pilot at the Rotterdam depot.\n\n## Problem\n\nCustomers call the depot to ask where their shipment is, up to two hundred calls a day in Rotterdam. Each call takes a dispatcher away from the ETA board.\n\n## Decisions\n\n- Pilot scope: **tracking with an arrival window**, **email notifications**, and **changing the delivery slot**.\n- Invoicing and returns wait for phase two.\n- Arrival windows come from Pathfinder\'s route planner. Trucks without the app get a plain "arriving today" message instead of a precise window.\n\n## Timeline\n\n| Milestone | Estimate |\n| --- | --- |\n| Tracking page | 4 weeks after API access |\n| Notifications | 2 more weeks |\n| Rescheduling | Estimated once the API is available |\n\n## Open questions\n\n- Write access to the dispatch API needs a request to Bluefin IT (about a week).\n- Drivers in Rotterdam should hear about the pilot before customers do.',
                    "## Přehled\n\nZahájení projektu **Přístav**, zákaznického portálu pro firmu Parma Rozvoz. Tým se dohodl na rozsahu březnového pilotu v rotterdamském depu.\n\n## Problém\n\nZákazníci volají do depa kvůli poloze zásilky. Jen v Rotterdamu přijde až dvě stě dotazů za den. Každý hovor odvádí dispečera od práce s přehledem příjezdů.\n\n## Rozhodnutí\n\n- Rozsah pilotu zahrnuje **sledování s časovým oknem**, **e-mailová upozornění** a **změnu termínu doručení**.\n- Faktury a vratky přijdou na řadu ve druhé fázi.\n- Čas příjezdu dodá plánovač Trasníku. U aut bez aplikace zákazník uvidí jen zprávu „Doručíme dnes“.\n\n## Harmonogram\n\n| Milník | Odhad |\n| --- | --- |\n| Stránka sledování zásilky | Čtyři týdny od zpřístupnění API |\n| Upozornění | Další dva týdny |\n| Změna termínu doručení | Odhad po zpřístupnění API |\n\n## Otevřené otázky\n\n- O zápis do dispečerského API je nutné požádat IT firmy Parma. Vyřízení obvykle trvá týden.\n- Řidiči v Rotterdamu se mají o pilotu dozvědět dřív než zákazníci.",
                ),
                keyPoints: [
                    text(
                        "Pilot at the Rotterdam depot in March",
                        "Březnový pilot v depu v Rotterdamu",
                    ),
                    text(
                        "Scope: tracking, notifications, rescheduling",
                        "Sledování, upozornění a změna termínu doručení",
                    ),
                    text(
                        "Arrival windows must be honest, even if less precise",
                        "U příjezdu zobrazit jen tak přesný čas, jaký umíme spolehlivě odhadnout",
                    ),
                ],
                actionItems: [
                    text(
                        "Alex: written proposal with scope, timeline and pilot plan by Friday",
                        "Jitka: sepsat rozsah, harmonogram a plán pilotu do pátku",
                    ),
                    text(
                        "Lena: send the IT contact for API access today",
                        "Lenka: ještě dnes poslat kontakt na IT kvůli přístupu k API",
                    ),
                    text(
                        "Lena: recruit five or six business customers for usability sessions",
                        "Lenka: oslovit pět nebo šest firemních zákazníků pro testy použitelnosti",
                    ),
                ],
                multiPass: { rounds: 3, used: 3, merged: true },
            },
            tasks: [
                {
                    key: "harbor-proposal",
                    text: text(
                        "Send the written Harbor proposal with scope, timeline and pilot plan",
                        "Poslat písemnou nabídku k Přístavu s rozsahem, harmonogramem a plánem pilotu",
                    ),
                    assignee: "alex",
                    dueInDays: 1,
                    duePhrase: text("by Friday", "do pátku"),
                    status: "open",
                    atTurn: 17,
                },
                {
                    key: "dispatch-api",
                    text: text(
                        "Request read and write access to the Bluefin dispatch API",
                        "Požádat o přístup pro čtení i zápis v dispečerském API firmy Parma",
                    ),
                    assignee: "marek",
                    dueInDays: -1,
                    duePhrase: text("mid-month", "do poloviny měsíce"),
                    status: "open",
                    atTurn: 11,
                },
                {
                    key: "recruit-customers",
                    text: text(
                        "Recruit five or six business customers for the tracking page sessions",
                        "Sehnat pět nebo šest firemních zákazníků na test stránky sledování zásilek",
                    ),
                    assignee: "lena",
                    dueInDays: 6,
                    duePhrase: text("this week", "tento týden"),
                    status: "open",
                    atTurn: 14,
                },
                {
                    key: "driver-brief",
                    text: text(
                        "Brief the Rotterdam drivers before customers hear about the pilot",
                        "Informovat řidiče v Rotterdamu dřív, než se o pilotu dozvědí zákazníci",
                    ),
                    assignee: "alex",
                    status: "done",
                    atTurn: 16,
                },
            ],
            privateFolders: ["Clients/Bluefin Logistics"],
            orgFolders: ["Clients/Bluefin Logistics"],
            costs: [
                {
                    operation: "transcription",
                    provider: "ElevenLabs",
                    model: "scribe_v2+diarize",
                    audioSeconds: 34 * 60,
                    costUsd: 0.1247,
                },
                {
                    operation: "summary",
                    provider: "Claude Code",
                    model: "claude-sonnet-5",
                    inputTokens: 38400,
                    outputTokens: 3100,
                    costUsd: 0.1617,
                },
                {
                    operation: "topics",
                    provider: "Claude Code",
                    model: "claude-sonnet-5",
                    inputTokens: 12600,
                    outputTokens: 190,
                    costUsd: 0.0407,
                },
                {
                    operation: "learn",
                    provider: "Claude Code",
                    model: "claude-opus-5",
                    inputTokens: 18800,
                    outputTokens: 1700,
                    costUsd: 0.4095,
                },
            ],
        },
        {
            key: "dispatcher-interview",
            owner: "alex",
            title: text(
                "Customer interview: depot dispatcher",
                "Rozhovor s dispečerem z depa",
            ),
            daysAgo: 4,
            hour: 8,
            durationMinutes: 22,
            origin: "video",
            transcript: {
                provider: "ElevenLabs",
                model: "scribe_v2+diarize",
                language,
                turns: dispatcherInterview,
                speakers: {
                    speaker_0: { person: "alex", status: "confirmed" },
                    speaker_1: { person: "jonas", status: "confirmed" },
                },
            },
            tasks: [
                {
                    key: "interview-notes",
                    text: text(
                        "Share the dispatcher interview notes with Priya",
                        "Poslat Tereze poznámky z rozhovoru s dispečerem",
                    ),
                    assignee: "alex",
                    dueInDays: -2,
                    duePhrase: text("this week", "tento týden"),
                    status: "open",
                    atTurn: 7,
                },
            ],
            privateFolders: ["Research"],
            costs: [
                {
                    operation: "transcription",
                    provider: "ElevenLabs",
                    model: "scribe_v2+diarize",
                    audioSeconds: 22 * 60,
                    costUsd: 0.0807,
                },
            ],
        },
        {
            key: "design-review",
            owner: "alex",
            title: text(
                "Design review: driver onboarding",
                "Revize návrhu prvního spuštění pro řidiče",
            ),
            daysAgo: 6,
            hour: 11,
            durationMinutes: 18,
            origin: "plaud",
            transcript: {
                provider: "ElevenLabs",
                model: "scribe_v2+diarize",
                language,
                turns: designReview,
                speakers: {
                    speaker_0: { person: "priya", status: "confirmed" },
                    speaker_1: { person: "alex", status: "confirmed" },
                },
                corrections: [
                    {
                        heard: text("Path finder", "Trávník"),
                        target: { thing: "pathfinder" },
                        replacement: text("Pathfinder", "Trasník"),
                    },
                ],
            },
            summary: {
                provider: "Claude Code",
                model: "claude-sonnet-5",
                markdown: text(
                    "## Overview\n\nReview of the new driver onboarding flow for Pathfinder.\n\n## Changes since last week\n\n- Location permission is requested **after** the welcome screen, which explains why it is needed.\n- In testing, no driver declined the permission.\n\n## The flow\n\n1. Welcome\n2. Permissions\n3. Vehicle details\n4. Optional practice route\n\n## Decisions\n\n- The dispatcher assigns the vehicle first; the driver only confirms it.\n- Ship in the next Pathfinder release and watch the completion rate.",
                    "## Přehled\n\nRevize návrhu prvního spuštění Trasníku pro nové řidiče.\n\n## Změny od minulého týdne\n\n- Aplikace požádá o přístup k poloze **až po uvítání**, kde vysvětlí, proč ho potřebuje.\n- Při testování přístup k poloze povolili všichni řidiči.\n\n## Průchod aplikací\n\n1. Uvítání\n2. Oprávnění\n3. Údaje o vozidle\n4. Volitelná zkušební trasa\n\n## Rozhodnutí\n\n- Dispečer přiřadí vozidlo předem a řidič ho jen potvrdí.\n- Změna půjde do příštího vydání Trasníku. Tým bude sledovat, kolik řidičů průchod dokončí.",
                ),
                keyPoints: [
                    text(
                        "Permissions after the welcome screen",
                        "Žádost o oprávnění až po uvítání",
                    ),
                    text(
                        "Four screens, practice route optional",
                        "Čtyři obrazovky včetně volitelné zkušební trasy",
                    ),
                    text(
                        "Vehicle details pre-filled by the depot",
                        "Údaje o vozidle předem vyplní depo",
                    ),
                ],
                actionItems: [],
                multiPass: { rounds: 3, used: 2, merged: true },
            },
            privateFolders: ["Internal"],
            costs: [
                {
                    operation: "transcription",
                    provider: "ElevenLabs",
                    model: "scribe_v2+diarize",
                    audioSeconds: 18 * 60,
                    costUsd: 0.066,
                },
                {
                    operation: "summary",
                    provider: "Claude Code",
                    model: "claude-sonnet-5",
                    inputTokens: 14400,
                    outputTokens: 1500,
                    costUsd: 0.0657,
                },
            ],
        },
        {
            key: "pilot-call",
            owner: "alex",
            title: text(
                "Call with Lena about pilot scope",
                "Telefonát s Lenkou o rozsahu pilotu",
            ),
            daysAgo: 8,
            hour: 16,
            durationMinutes: 9,
            origin: "upload",
            transcript: {
                provider: "Speechmatics",
                model: "enhanced+diarize",
                language,
                turns: pilotCall,
                speakers: {
                    speaker_1: { person: "alex", status: "confirmed" },
                    speaker_2: { person: "lena", status: "confirmed" },
                },
            },
            summary: {
                provider: "Claude Code",
                model: "claude-sonnet-5",
                markdown: text(
                    "## Overview\n\n[Speaker 1](#speaker-1) and [Speaker 2](#speaker-2) checked the Harbor pilot scope before the proposal goes out.\n\n## Points\n\n- Bluefin's board wants to see the **pilot cost** before agreeing to a rollout. The proposal prices the pilot and the rollout separately.\n- The pilot runs **only in Rotterdam**. Antwerp is migrating systems and comes after the pilot, in the summer at the earliest.",
                    "## Přehled\n\n[Mluvčí 1](#speaker-1) a [mluvčí 2](#speaker-2) si před odesláním nabídky ujasnily rozsah pilotu Přístavu.\n\n## Hlavní body\n\n- Vedení firmy Parma chce znát **cenu pilotu**, než schválí rozšíření. Nabídka uvádí obě ceny zvlášť.\n- Pilot poběží **pouze v Rotterdamu**. V Antverpách právě mění systémy a přijdou na řadu nejdříve v létě po skončení pilotu.",
                ),
                keyPoints: [
                    text(
                        "Pilot priced separately from rollout",
                        "Cena pilotu oddělená od ceny rozšíření",
                    ),
                    text("Rotterdam only", "Pilot pouze v Rotterdamu"),
                ],
                actionItems: [
                    text(
                        "Alex: send the proposal to Lena",
                        "Jitka: poslat nabídku Lence",
                    ),
                ],
                remarks: [
                    text(
                        "Keep the pilot and rollout costs separate. Rotterdam is the only pilot site; Antwerp comes after the pilot, in the summer at the earliest.",
                        "Uveď cenu pilotu a rozšíření zvlášť. Pilot poběží jen v Rotterdamu. Antverpy přijdou na řadu po pilotu, nejdřív v létě.",
                    ),
                ],
            },
            tasks: [
                {
                    key: "pilot-budget",
                    text: text(
                        "Put the pilot and rollout prices in separate sections of the proposal",
                        "Uvést cenu pilotu a cenu rozšíření v samostatných částech nabídky",
                    ),
                    assignee: "alex",
                    status: "open",
                    atTurn: 2,
                },
            ],
            privateFolders: ["Clients/Bluefin Logistics"],
            costs: [
                {
                    operation: "transcription",
                    provider: "Speechmatics",
                    model: "enhanced+diarize",
                    audioSeconds: 9 * 60,
                    costUsd: 0.045,
                },
                {
                    operation: "summary",
                    provider: "Claude Code",
                    model: "claude-sonnet-5",
                    inputTokens: 3200,
                    outputTokens: 420,
                    costUsd: 0.0159,
                },
            ],
        },
        {
            key: "lecture",
            owner: "alex",
            title: text(
                "Lecture: field research methods",
                "Přednáška o metodách terénního výzkumu",
            ),
            daysAgo: 12,
            hour: 15,
            durationMinutes: 48,
            origin: "plaud",
            transcript: {
                provider: "OpenAI",
                model: "whisper-1",
                language,
                turns: lecture,
                speakers: {},
                topics: [
                    {
                        title: text(
                            "Why study people where they work",
                            "Proč pozorovat lidi přímo na pracovišti",
                        ),
                        atTurn: 0,
                    },
                    {
                        title: text(
                            "Planning a visit and asking permission",
                            "Plánování návštěvy a souhlas účastníků",
                        ),
                        atTurn: 2,
                    },
                    {
                        title: text(
                            "Observing and asking about the last time",
                            "Pozorování a otázky na poslední konkrétní případ",
                        ),
                        atTurn: 4,
                    },
                    {
                        title: text(
                            "Notes: what you saw versus what it means",
                            "Zápis pozorování a jeho výkladu",
                        ),
                        atTurn: 6,
                    },
                    {
                        title: text(
                            "From notes to findings",
                            "Od poznámek ke zjištěním",
                        ),
                        atTurn: 8,
                    },
                    {
                        title: text(
                            "Assignment for next week",
                            "Zadání na příští týden",
                        ),
                        atTurn: 10,
                    },
                ],
            },
            summary: {
                provider: "Claude Code",
                model: "claude-sonnet-5",
                markdown: text(
                    '## Overview\n\nA lecture on field research: studying people where they actually work.\n\n## Key ideas\n\n- People describe the official process; observation reveals the **workarounds**, where real requirements hide.\n- Plan visits around **decisions** you need to make, and pick sites that differ.\n- Always ask permission. Never record anyone who has not agreed.\n- Ask about **the last time**, not about "usually".\n- Keep observations and interpretations in separate columns.\n- Debrief the same day, then sort observations into findings named with full sentences.\n\n## Assignment\n\nRead the two case studies and plan a one-hour observation for the seminar.',
                    "## Přehled\n\nPřednáška o terénním výzkumu a pozorování lidí přímo na pracovišti.\n\n## Hlavní myšlenky\n\n- Lidé popisují oficiální postup. Pozorování odhalí **pracovní zkratky**, podle kterých poznáme jejich skutečné potřeby.\n- Plánujte návštěvy podle toho, jaká **rozhodnutí** vás čekají, a vybírejte různá pracoviště.\n- Vždy požádejte o souhlas. Nahrávejte pouze lidi, kteří souhlasili.\n- Ptejte se na **poslední konkrétní případ**.\n- Pozorování a jeho výklad zapisujte do samostatných sloupců.\n- Poznámky projděte ještě v den návštěvy. Podobná pozorování pak seskupte a zjištění formulujte celými větami.\n\n## Zadání\n\nPřečtěte si dvě případové studie a na seminář si připravte plán hodinového pozorování.",
                ),
                keyPoints: [
                    text(
                        "Observe workarounds, not the official process",
                        "Všímat si, jak lidé v praxi obcházejí oficiální postup",
                    ),
                    text(
                        "Ask about the last time",
                        "Ptát se na poslední konkrétní případ",
                    ),
                    text(
                        "Separate observation from interpretation",
                        "Oddělovat pozorování od výkladu",
                    ),
                ],
                actionItems: [
                    text(
                        "Plan a one-hour observation for next week's seminar",
                        "Naplánovat hodinové pozorování na příští seminář",
                    ),
                ],
            },
            tasks: [
                {
                    key: "field-observation",
                    text: text(
                        "Plan a one-hour observation for next week's seminar",
                        "Naplánovat hodinové pozorování na příští seminář",
                    ),
                    assignee: "alex",
                    dueInDays: 5,
                    duePhrase: text("for next week", "na příští týden"),
                    status: "open",
                    atTurn: 10,
                },
            ],
            privateFolders: ["Research"],
            costs: [
                {
                    operation: "transcription",
                    provider: "OpenAI",
                    model: "whisper-1",
                    audioSeconds: 48 * 60,
                    costUsd: 0.288,
                },
                {
                    operation: "summary",
                    provider: "Claude Code",
                    model: "claude-sonnet-5",
                    inputTokens: 21000,
                    outputTokens: 900,
                    costUsd: 0.0765,
                },
            ],
        },
        {
            key: "usability-test",
            owner: "priya",
            title: text(
                "Usability test: tracking page",
                "Test použitelnosti stránky pro sledování zásilek",
            ),
            daysAgo: 1,
            hour: 13,
            durationMinutes: 31,
            origin: "plaud",
            transcript: {
                provider: "ElevenLabs",
                model: "scribe_v2+diarize",
                language,
                turns: [
                    {
                        speaker: "speaker_0",
                        text: text(
                            "Thanks for joining. Please think aloud while you look at this page. Where is your shipment right now?",
                            "Díky, že jste přišel. Dívejte se na stránku a říkejte nahlas, co vás napadá. Kde je teď vaše zásilka?",
                        ),
                    },
                    {
                        speaker: "speaker_1",
                        text: text(
                            "It says out for delivery, arriving between ten and twelve. And there is a little map. So it is on the way.",
                            "Píšou, že ji vezou a dorazí mezi desátou a dvanáctou. Je tu i malá mapa. Takže je na cestě.",
                        ),
                    },
                    {
                        speaker: "speaker_0",
                        text: text(
                            "Suppose you will not be there at eleven. What would you do?",
                            "Představte si, že v jedenáct nebudete na místě. Co byste udělal?",
                        ),
                    },
                    {
                        speaker: "speaker_1",
                        text: text(
                            "I would look for a button to change it. Here, change delivery slot. Yes, that is clear.",
                            "Hledal bych tlačítko na změnu. Tady, Změnit termín doručení. Jo, to je jasné.",
                        ),
                    },
                ],
                speakers: {
                    speaker_0: { person: "priya", status: "confirmed" },
                    speaker_1: { status: "unknown" },
                },
            },
            summary: {
                provider: "Claude Code",
                model: "claude-sonnet-5",
                markdown: text(
                    "## Overview\n\nThink-aloud test of the Harbor tracking page with one Bluefin business customer.\n\n## Findings\n\n- The participant read the arrival window and the map without help.\n- **Change delivery slot** was found immediately.",
                    "## Přehled\n\nTest stránky pro sledování zásilek v Přístavu. Jeden firemní zákazník firmy Parma při procházení stránky nahlas popisoval, co dělá.\n\n## Zjištění\n\n- Účastník se zorientoval v časovém okně i v mapě bez pomoci.\n- Tlačítko **Změnit termín doručení** našel hned.",
                ),
                keyPoints: [
                    text(
                        "Arrival window understood",
                        "Časové okno bylo srozumitelné",
                    ),
                    text(
                        "Rescheduling found at once",
                        "Změnu termínu našel účastník okamžitě",
                    ),
                ],
                actionItems: [],
            },
            tasks: [
                {
                    key: "next-prototype-test",
                    text: text(
                        "Prepare the next tracking-page test",
                        "Připravit další test stránky pro sledování zásilek",
                    ),
                    assignee: "priya",
                    dueInDays: 7,
                    duePhrase: text("next week", "příští týden"),
                    status: "open",
                    atTurn: 3,
                },
            ],
            orgFolders: ["Usability studies"],
        },
    ];
}
