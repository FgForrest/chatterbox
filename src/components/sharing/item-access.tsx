"use client";

import {
    FolderInput,
    FolderLock,
    FolderOutput,
    type LucideIcon,
    Users,
} from "lucide-react";
import { useExtracted, useLocale } from "next-intl";
import {
    createContext,
    type ReactNode,
    useContext,
    useEffect,
    useState,
} from "react";
import {
    itemSharePeople,
    requestItemSharingDialog,
    useItemSharing,
} from "@/components/sharing/item-sharing-store";
import { usePersonSharing } from "@/components/sharing/person-sharing";
import { RestrictedAudienceDialog } from "@/components/sharing/restricted-audience-dialog";
import { useRestrictedFolders } from "@/components/sharing/restricted-folder-context";
import { subscribeEvents } from "@/lib/events/client";
import type { RecordingView } from "@/lib/sharing/view";
import { cn } from "@/lib/utils";
import type {
    RecordingFolder,
    RecordingFolderAssignment,
} from "@/types/folder";

export interface ItemReaders {
    ownerUserId: string;
    restricted: boolean;
    organization: boolean;
    curatorsCanRead: boolean;
    readers: { userId: string; name: string | null; email: string }[];
}

/** What the access line needs to know about the item besides its folders. */
export interface ItemAccessContext {
    view?: RecordingView;
    ownerName?: string | null;
    /** The viewer owns the item and manages its person sharing. */
    isOwner?: boolean;
    /** The item is filed in a restricted folder. */
    restrictedPlacement?: boolean;
}

const AccessContext = createContext<ItemAccessContext | null>(null);

/** Describe the open item to the folder chips and header inside it. */
export function ItemAccessProvider({
    value,
    children,
}: {
    value: ItemAccessContext;
    children: ReactNode;
}) {
    return (
        <AccessContext.Provider value={value}>
            {children}
        </AccessContext.Provider>
    );
}

/** The open item's access context, or `null` outside an item. */
export function useItemAccessContext() {
    return useContext(AccessContext);
}

const NAMES_SHOWN = 3;

const TONE = {
    organization: "text-organization",
    restricted: "text-restricted",
    people: "text-person-share",
} as const;

function isRestricted(
    folder: Pick<RecordingFolder, "restricted" | "restricting">,
) {
    return Boolean(folder.restricted || folder.restricting);
}

/** Whether the item sits in a restricted folder, which colours its header olive. */
export function hasRestrictedPlacement(
    itemId: string,
    folders: RecordingFolder[],
    assignments: RecordingFolderAssignment[],
) {
    const folderIds = new Set(
        assignments
            .filter((assignment) => assignment.recordingId === itemId)
            .map((assignment) => assignment.folderId),
    );
    return folders.some(
        (folder) => folderIds.has(folder.id) && isRestricted(folder),
    );
}

/** Reader identities come exclusively from the server's authorized item projection. */
function useItemReaders(
    itemId: string,
    userId: string,
    enabled: boolean,
): ItemReaders | null | undefined {
    const [loaded, setLoaded] = useState<{
        itemId: string;
        userId: string;
        readers: ItemReaders | null;
    } | null>(null);
    useEffect(() => {
        if (!enabled) return;
        let abort: AbortController | undefined;
        let generation = 0;
        const load = () => {
            abort?.abort();
            abort = new AbortController();
            const signal = abort.signal;
            const current = ++generation;
            setLoaded(null);
            const settle = (readers: ItemReaders | null) => {
                if (!signal.aborted && current === generation)
                    setLoaded({ itemId, userId, readers });
            };
            void fetch(`/api/items/${encodeURIComponent(itemId)}/readers`, {
                signal,
            })
                .then(async (response) =>
                    settle(
                        response.ok
                            ? ((await response.json()) as ItemReaders)
                            : null,
                    ),
                )
                .catch(() => settle(null));
        };
        load();
        const unsubscribe = subscribeEvents((event) => {
            if (
                event.type === "tree" ||
                event.type === "share" ||
                event.type === "resync"
            )
                load();
        });
        return () => {
            ++generation;
            abort?.abort();
            unsubscribe();
        };
    }, [itemId, userId, enabled]);
    return enabled && loaded?.itemId === itemId && loaded.userId === userId
        ? loaded.readers
        : undefined;
}

interface ListEntry {
    key: string;
    text: string;
    note?: string;
    more?: boolean;
}

function AccessList({ entries }: { entries: ListEntry[] }) {
    const locale = useLocale();
    const parts = new Intl.ListFormat(locale, {
        type: "conjunction",
    }).formatToParts(entries.map((entry) => entry.text));
    let index = 0;
    return parts.map((part) => {
        if (part.type === "literal") return part.value;
        const entry = entries[index++];
        return (
            <span
                key={entry.key}
                className={
                    entry.more
                        ? "underline decoration-dotted underline-offset-2"
                        : undefined
                }
            >
                {part.value}
                {entry.note && " "}
                {entry.note && (
                    <span className="font-normal text-muted-foreground">
                        {entry.note}
                    </span>
                )}
            </span>
        );
    });
}

function AccessGroup({
    tone,
    icon: Icon,
    onOpen,
    children,
}: {
    tone: keyof typeof TONE;
    icon: LucideIcon;
    onOpen?: () => void;
    children: ReactNode;
}) {
    const content = (
        <>
            <Icon aria-hidden className="size-3.5 shrink-0 translate-y-0.5" />
            <span>{children}</span>
        </>
    );
    const className = cn(
        "inline-flex items-baseline gap-1.5 text-left font-medium",
        TONE[tone],
    );
    return onOpen ? (
        <button
            type="button"
            onClick={onOpen}
            className={cn(
                className,
                "rounded-sm hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            )}
        >
            {content}
        </button>
    ) : (
        <span className={className}>{content}</span>
    );
}

/**
 * Who can see the item, in one line under its folder chips: each kind of
 * access (Organization, restricted folder, people) with its icon, colour and
 * full names, never the viewer.
 */
export function ItemAccess({
    itemId,
    folders,
    view = "private",
    ownerName,
    isOwner = false,
}: ItemAccessContext & {
    itemId: string;
    /** The folders the item is filed in, as its chips show them. */
    folders: RecordingFolder[];
}) {
    const i18n = useExtracted();
    const locale = useLocale();
    const personSharing = usePersonSharing();
    const { userId } = useRestrictedFolders();
    const restrictedFolders = folders.filter(isRestricted);
    const readers = useItemReaders(
        itemId,
        userId,
        restrictedFolders.length > 0,
    );
    const { sharing } = useItemSharing(itemId, personSharing && isOwner);
    const [audienceFolder, setAudienceFolder] =
        useState<RecordingFolder | null>(null);
    const collator = new Intl.Collator(locale);
    const named = (person: { name: string | null; email: string }) =>
        person.name ?? person.email;
    const shortList = (people: ListEntry[], curators: boolean) => {
        const shown = people.slice(0, NAMES_SHOWN);
        const hidden = people.length - shown.length;
        return [
            ...shown,
            ...(hidden > 0
                ? [
                      {
                          key: "more",
                          more: true,
                          text: i18n(
                              "{count, plural, one {# more} other {# more}}",
                              { count: hidden },
                          ),
                      },
                  ]
                : []),
            ...(curators ? [{ key: "curators", text: i18n("curators") }] : []),
        ];
    };

    const organization =
        view === "org" ||
        readers?.organization === true ||
        folders.some(
            (folder) => folder.scope === "org" && !isRestricted(folder),
        );
    const groups: ReactNode[] = [];
    const listedIds = new Set<string>();
    let note: string | null = null;

    if (organization) {
        groups.push(
            <AccessGroup key="organization" tone="organization" icon={Users}>
                {i18n("the whole Organization")}
            </AccessGroup>,
        );
        if (view === "org" && !isOwner)
            groups.push(
                <span key="owner" className={TONE.organization}>
                    {i18n("Shared by {owner}", {
                        owner: ownerName ?? i18n("a colleague"),
                    })}
                </span>,
            );
    } else if (restrictedFolders.length > 0) {
        const settled = restrictedFolders.every((folder) => folder.restricted);
        const restricting = (
            <AccessGroup key="restricted" tone="restricted" icon={FolderLock}>
                <span className="font-normal">{i18n("Restricting…")}</span>
            </AccessGroup>
        );
        if (readers === undefined) {
            groups.push(
                settled ? (
                    <AccessGroup
                        key="restricted"
                        tone="restricted"
                        icon={FolderLock}
                    >
                        <span
                            aria-hidden
                            className="inline-block h-3 w-28 animate-pulse rounded bg-muted motion-reduce:animate-none"
                        />
                    </AccessGroup>
                ) : (
                    restricting
                ),
            );
        } else if (readers?.restricted) {
            const ownerFirst = (person: { userId: string }) =>
                person.userId === readers.ownerUserId ? 0 : 1;
            const others = readers.readers
                .filter((person) => person.userId !== userId)
                .sort(
                    (left, right) =>
                        ownerFirst(left) - ownerFirst(right) ||
                        collator.compare(named(left), named(right)),
                );
            for (const person of others) listedIds.add(person.userId);
            const single =
                restrictedFolders.length === 1
                    ? restrictedFolders[0]
                    : undefined;
            const audience =
                single?.restricted && single.access !== false
                    ? single
                    : undefined;
            groups.push(
                <AccessGroup
                    key="restricted"
                    tone="restricted"
                    icon={FolderLock}
                    onOpen={
                        audience ? () => setAudienceFolder(audience) : undefined
                    }
                >
                    {others.length === 0 && readers.ownerUserId === userId ? (
                        <span>
                            {readers.curatorsCanRead
                                ? i18n("the folder's audience and curators")
                                : i18n("the folder's audience")}
                        </span>
                    ) : (
                        <AccessList
                            entries={shortList(
                                others.map((person) => ({
                                    key: person.userId,
                                    text: named(person),
                                })),
                                readers.curatorsCanRead,
                            )}
                        />
                    )}
                </AccessGroup>,
            );
            if (readers.ownerUserId !== userId)
                note = i18n(
                    "The Organization Almanac does not learn from this item while its folder is restricted. Speaker names are the owner's.",
                );
        } else if (!settled) {
            groups.push(restricting);
        }
    }

    if (!organization && personSharing && isOwner) {
        const people = itemSharePeople(sharing)
            .filter((person) => !listedIds.has(person.receiverUserId))
            .sort(
                (left, right) => Number(left.pending) - Number(right.pending),
            );
        if (people.length > 0)
            groups.push(
                <AccessGroup
                    key="people"
                    tone="people"
                    icon={FolderOutput}
                    onOpen={() => requestItemSharingDialog(itemId)}
                >
                    <AccessList
                        entries={shortList(
                            people.map((person) => ({
                                key: person.receiverUserId,
                                text: named(person),
                                note: person.pending
                                    ? i18n("(waiting)")
                                    : undefined,
                            })),
                            false,
                        )}
                    />
                </AccessGroup>,
            );
    }

    const received =
        view === "received" && groups.length === 0 ? (
            <span className="inline-flex items-baseline gap-1.5 font-medium text-person-share">
                <FolderInput
                    aria-hidden
                    className="size-3.5 shrink-0 translate-y-0.5"
                />
                {i18n("Shared with you by {owner}", {
                    owner: ownerName ?? i18n("a colleague"),
                })}
            </span>
        ) : null;

    if (groups.length === 0 && !received) return null;
    return (
        <div data-slot="item-access" className="flex basis-full flex-col gap-1">
            <div className="flex flex-wrap items-baseline gap-x-3.5 gap-y-1 text-sm text-muted-foreground">
                {groups.length > 0 && <span>{i18n("Visible to")}</span>}
                {groups}
                {received}
            </div>
            {note && <p className="text-xs text-muted-foreground">{note}</p>}
            {audienceFolder && (
                <RestrictedAudienceDialog
                    folder={audienceFolder}
                    onOpenChange={(open) => {
                        if (!open) setAudienceFolder(null);
                    }}
                />
            )}
        </div>
    );
}
