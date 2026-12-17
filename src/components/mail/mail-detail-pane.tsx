"use client";

import {
    ArrowLeft,
    BadgeCheck,
    FileCode2,
    FileDown,
    FileText,
    Loader2,
    Paperclip,
    ShieldAlert,
} from "lucide-react";
import { useSearchParams } from "next/navigation";
import { useExtracted, useLocale } from "next-intl";
import { useCallback, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { KnowledgePanel } from "@/components/dashboard/folder-knowledge-panel";
import { MarkdownActions } from "@/components/dashboard/markdown-actions";
import {
    ItemDetailProvider,
    useItemContentView,
    useItemDetail,
} from "@/components/items/item-detail-store";
import { ItemHeader } from "@/components/items/item-header";
import type { ItemOperationQueue } from "@/components/items/item-operation-queue";
import { MailLearnCard } from "@/components/mail/mail-learn-card";
import { MailSummaryCard } from "@/components/mail/mail-summary-card";
import { ItemWorkflow } from "@/components/pipeline/item-workflow";
import type { CreatedFolder } from "@/components/pipeline/new-folder-form";
import {
    openWidget,
    WorkflowWidget,
} from "@/components/pipeline/workflow-widget";
import { ItemEraseMenu } from "@/components/recordings/erase-recording-menu";
import { RecordingFolderTags } from "@/components/recordings/recording-folder-tags";
import {
    hasRestrictedPlacement,
    ItemAccessProvider,
} from "@/components/sharing/item-access";
import { ReceivedItemBanner } from "@/components/sharing/person-sharing";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { ActionTooltip } from "@/components/ui/tooltip";
import { useDateTimeFormatter } from "@/hooks/use-date-time-formatter";
import { useWorkflowSection } from "@/hooks/use-workflow-section";
import { formatBytes } from "@/lib/format-bytes";
import type { MailDetail, MailParticipantView } from "@/lib/mail/detail";
import { mailHtmlDocument } from "@/lib/mail/mail-html-document";
import { deriveWorkflowWidgets } from "@/lib/pipeline/workflow-widgets";
import { canChangeItem } from "@/lib/sharing/change-permission";
import { withRecordingView } from "@/lib/sharing/view";
import { cn } from "@/lib/utils";
import type { DateTimeFormat } from "@/types/common";
import type {
    RecordingFolder,
    RecordingFolderAssignment,
} from "@/types/folder";
import type { Recording } from "@/types/recording";

interface Props {
    operationQueue?: ItemOperationQueue;
    mail: Recording;
    itemLinkQuery?: string;
    /** The private item has been shared into the Organization. */
    shared?: boolean;
    dateTimeFormat: DateTimeFormat;
    onBackToList: () => void;
    backLabel?: string;
    hiddenOnMobile: boolean;
    detailVisible?: boolean;
    /** The mail was deleted or shared: reload the pile. */
    onChanged: () => void;
    onFolderCreated?: (folder: CreatedFolder) => void;
    folders: RecordingFolder[];
    folderAssignments: RecordingFolderAssignment[];
    onSelectFolder: (folder: RecordingFolder) => void;
    onAddToFolder: (itemId: string, folderId: string) => Promise<void>;
    onRemoveFromFolder: (
        itemId: string,
        folderId: string,
        withdraw?: boolean,
    ) => Promise<void>;
    onMoveBetweenFolders: (
        itemId: string,
        fromFolderId: string,
        toFolderId: string,
    ) => Promise<void>;
    /** The organization account, which may take shared mail out. */
    isOrgAccount?: boolean;
    /** The viewer changes the Organization's content (a curator). */
    canCurate?: boolean;
}

function person(participant: MailParticipantView): string {
    if (participant.name && participant.address) {
        return `${participant.name} <${participant.address}>`;
    }
    return participant.name ?? participant.address ?? "";
}

function withRole(
    participants: readonly MailParticipantView[],
    role: string,
): MailParticipantView[] {
    return participants.filter((participant) =>
        participant.roles.includes(role),
    );
}

function evidenceRange(params: URLSearchParams) {
    const segmentIndex = Number(params.get("evidenceSegment"));
    const charStart = Number(params.get("evidenceStart"));
    const charEnd = Number(params.get("evidenceEnd"));
    if (
        !Number.isInteger(segmentIndex) ||
        !Number.isInteger(charStart) ||
        !Number.isInteger(charEnd) ||
        charStart < 0 ||
        charEnd <= charStart
    ) {
        return null;
    }
    return { segmentIndex, charStart, charEnd };
}

/**
 * A mail in the Chatter pile: who it is from and to, its own text, its
 * signature, the quoted and forwarded messages (folded), attachments as
 * downloads only, and, on request, its formatted HTML in a sandboxed frame
 * that can run nothing and fetch nothing. A mail shared into the
 * Organization reads the same for everyone, who cannot delete it.
 */
export function MailDetailPane(props: Props) {
    const { mail } = props;
    const isOwn = mail.isOwn !== false;
    return (
        <ItemDetailProvider
            operationQueue={props.operationQueue}
            key={mail.id}
            itemId={mail.id}
            kind="mail"
            view={mail.view}
            isOwn={isOwn}
            enabled={isOwn || mail.view === "org"}
            initialShared={props.shared}
            detailVisible={props.detailVisible ?? !props.hiddenOnMobile}
        >
            <MailDetailContent {...props} />
        </ItemDetailProvider>
    );
}

function MailDetailContent({
    mail,
    itemLinkQuery,
    shared: sharedOnOpen = false,
    dateTimeFormat,
    onBackToList,
    backLabel,
    hiddenOnMobile,
    onChanged,
    onFolderCreated,
    folders,
    folderAssignments,
    onSelectFolder,
    onAddToFolder,
    onRemoveFromFolder,
    onMoveBetweenFolders,
    isOrgAccount = false,
    canCurate = false,
}: Props) {
    const i18n = useExtracted();
    const searchParams = useSearchParams();
    const locale = useLocale();
    const formatDateTime = useDateTimeFormatter();
    const [knowledgeItem, setKnowledgeItem] = useState<string | null>(null);
    const [detail, setDetail] = useState<MailDetail | null>(null);
    const itemDetail = useItemDetail();
    const processing = itemDetail?.data ?? null;
    const shared = itemDetail?.shared ?? sharedOnOpen;
    const contentView = useItemContentView(mail.view, sharedOnOpen);
    const [failed, setFailed] = useState(false);
    const [formatted, setFormatted] = useState<string | null>(null);
    const [showFormatted, setShowFormatted] = useState(false);
    const [messageCollapsed, setMessageCollapsed] = useState(false);
    const [title, setTitle] = useState(mail.filename);
    const highlightQuery = itemLinkQuery ?? searchParams.toString();
    const highlight = useMemo(() => {
        const params = new URLSearchParams(highlightQuery);
        return params.get("recording") === mail.id
            ? evidenceRange(params)
            : null;
    }, [highlightQuery, mail.id]);

    useEffect(() => {
        setTitle(mail.filename);
    }, [mail.filename]);

    useEffect(() => {
        if (!highlight) return;
        setKnowledgeItem(null);
        setMessageCollapsed(false);
        setShowFormatted(false);
    }, [highlight]);

    useEffect(() => {
        if (!detail || !highlight || messageCollapsed || showFormatted) return;
        document
            .getElementById("mail-evidence-highlight")
            ?.scrollIntoView({ behavior: "smooth", block: "center" });
    }, [detail, highlight, messageCollapsed, showFormatted]);

    useEffect(() => {
        const controller = new AbortController();
        setFailed(false);
        fetch(
            withRecordingView(
                `/api/mail/${encodeURIComponent(mail.id)}?content=1`,
                mail.view,
            ),
            { signal: controller.signal },
        )
            .then(async (response) => {
                if (!response.ok) throw new Error(String(response.status));
                const body = (await response.json()) as MailDetail;
                if (!controller.signal.aborted) setDetail(body);
            })
            .catch((error: unknown) => {
                if (!controller.signal.aborted) {
                    console.error("[mail] could not load the mail:", error);
                    setFailed(true);
                }
            });
        return () => controller.abort();
    }, [mail.id, mail.view]);

    const toggleFormatted = useCallback(async () => {
        if (showFormatted) {
            setShowFormatted(false);
            return;
        }
        if (formatted === null) {
            const response = await fetch(
                `/api/mail/${encodeURIComponent(mail.id)}/html`,
            );
            const body = (await response.json().catch(() => ({}))) as {
                html?: string | null;
            };
            if (!response.ok || !body.html) {
                toast.error(i18n("This mail has no formatted version."));
                return;
            }
            const framed = mailHtmlDocument(body.html);
            if (framed === null) {
                toast.error(
                    i18n("This browser cannot show the mail formatted."),
                );
                return;
            }
            setFormatted(framed);
        }
        setShowFormatted(true);
    }, [formatted, i18n, mail.id, showFormatted]);

    const remove = useCallback(async () => {
        const response = await fetch(
            `/api/mail/${encodeURIComponent(mail.id)}`,
            { method: "DELETE" },
        );
        if (!response.ok) {
            throw new Error(i18n("The mail could not be deleted."));
        }
    }, [i18n, mail.id]);

    const isOwn = mail.isOwn !== false;
    const from = detail ? withRole(detail.participants, "from")[0] : undefined;
    const sender = detail
        ? withRole(detail.participants, "sender")[0]
        : undefined;
    const to = detail ? withRole(detail.participants, "to") : [];
    const cc = detail ? withRole(detail.participants, "cc") : [];
    const byRef = new Map(
        (detail?.participants ?? []).map((participant) => [
            participant.ref,
            participant,
        ]),
    );
    const widgets = processing ? deriveWorkflowWidgets(processing) : null;
    const summarySection = useWorkflowSection(mail.id, widgets?.summary);
    const canChange = canChangeItem({
        view: mail.view ?? "private",
        isOwn,
        isOrgAccount,
        canCurate,
    });
    const contentMail = { ...mail, view: contentView };
    const metadata = [
        mail.mail?.from ?? i18n("Unknown sender"),
        formatDateTime(
            detail?.sentAt ?? detail?.receivedAt ?? mail.startTime,
            dateTimeFormat,
            locale,
        ),
        formatBytes(detail?.sizeBytes ?? mail.filesize),
    ];
    const retentionNotes = detail
        ? [
              detail.rawReapedAt
                  ? i18n(
                        "The message as it arrived and its attachments were removed on {date}.",
                        {
                            date: formatDateTime(
                                detail.rawReapedAt,
                                "absolute",
                                locale,
                            ),
                        },
                    )
                  : null,
              detail.contentReapedAt
                  ? i18n("Its text was removed on {date}.", {
                        date: formatDateTime(
                            detail.contentReapedAt,
                            "absolute",
                            locale,
                        ),
                    })
                  : null,
              detail.summaryReapedAt
                  ? i18n("Its summary was removed on {date}.", {
                        date: formatDateTime(
                            detail.summaryReapedAt,
                            "absolute",
                            locale,
                        ),
                    })
                  : null,
          ].filter((note): note is string => note !== null)
        : [];

    return (
        <ItemAccessProvider
            value={{
                view: mail.view,
                ownerName: mail.ownerName,
                isOwner: isOwn,
                restrictedPlacement: hasRestrictedPlacement(
                    mail.id,
                    folders,
                    folderAssignments,
                ),
            }}
        >
            <div
                className={cn(
                    "flex min-w-0 flex-col gap-6 lg:flex lg:self-start",
                    hiddenOnMobile && "hidden",
                )}
            >
                <Button
                    variant="ghost"
                    size="sm"
                    onClick={onBackToList}
                    className="-ml-2 h-9 gap-1 px-2 lg:hidden"
                >
                    <ArrowLeft className="size-4" />{" "}
                    {backLabel ?? i18n("Recent")}
                </Button>
                <ItemHeader
                    itemId={mail.id}
                    kind="mail"
                    title={title || i18n("(no subject)")}
                    metadata={metadata}
                    view={mail.view}
                    shared={shared}
                    isOwn={isOwn}
                    ownerName={mail.ownerName}
                    readOnly={!canChange}
                    onRenamed={(renamed) => {
                        setTitle(renamed);
                        onChanged();
                    }}
                    action={
                        isOwn && mail.view !== "org" ? (
                            <ItemEraseMenu
                                recording={{ ...mail, filename: title }}
                                shared={shared}
                                onDeleteMail={remove}
                                onChanged={onChanged}
                            />
                        ) : undefined
                    }
                    onKnowledge={() =>
                        setKnowledgeItem((open) =>
                            open === mail.id ? null : mail.id,
                        )
                    }
                    knowledgeOpen={knowledgeItem === mail.id}
                    pendingLearnCount={
                        canChange ? (processing?.learnFindingsWaiting ?? 0) : 0
                    }
                    retentionNotes={retentionNotes}
                />
                {knowledgeItem === mail.id && (
                    <KnowledgePanel
                        key={`${mail.id}:${mail.view}`}
                        scope={{
                            kind: "item",
                            itemId: mail.id,
                            itemKind: "mail",
                            title,
                            view: mail.view,
                        }}
                        onBack={() => setKnowledgeItem(null)}
                        onReview={() => {
                            setKnowledgeItem(null);
                            window.requestAnimationFrame(() =>
                                openWidget(`mail-learn-${mail.id}`),
                            );
                        }}
                    />
                )}
                <div
                    hidden={knowledgeItem === mail.id}
                    className={
                        knowledgeItem === mail.id
                            ? "hidden"
                            : "flex flex-col gap-6"
                    }
                >
                    {mail.view === "received" ? (
                        <>
                            <ReceivedItemBanner
                                recording={mail}
                                folders={folders}
                                onFolderCreated={onFolderCreated}
                                shared={shared}
                            />
                            <RecordingFolderTags
                                recordingId={mail.id}
                                kind="mail"
                                folders={folders.filter(
                                    (folder) =>
                                        (folder.scope === "personal" &&
                                            !folder.receivedFolder) ||
                                        (folder.scope === "org" &&
                                            folder.access !== false),
                                )}
                                assignments={folderAssignments}
                                isOwn={false}
                                canUnfilePersonal
                                onSelectFolder={onSelectFolder}
                                onAdd={onAddToFolder}
                                onRemove={onRemoveFromFolder}
                            />
                        </>
                    ) : (
                        <ItemWorkflow
                            itemId={mail.id}
                            kind="mail"
                            canCurate={canCurate}
                            folders={folders}
                            folderAssignments={folderAssignments}
                            onSelectFolder={onSelectFolder}
                            onAddToFolder={onAddToFolder}
                            onRemoveFromFolder={onRemoveFromFolder}
                            onMoveBetweenFolders={onMoveBetweenFolders}
                            isOwn={isOwn}
                            canWithdraw={
                                isOwn || (mail.view === "org" && isOrgAccount)
                            }
                            view={mail.view === "org" ? "org" : "private"}
                            onLearn={() => openWidget(`mail-learn-${mail.id}`)}
                            onSummary={() =>
                                openWidget(`mail-summary-${mail.id}`)
                            }
                            onReviewLearn={() =>
                                openWidget(`mail-learn-${mail.id}`)
                            }
                            onReviewTasks={() =>
                                openWidget(`mail-task-review-${mail.id}`)
                            }
                            onChanged={onChanged}
                            onFolderCreated={onFolderCreated}
                        />
                    )}
                    <div className="flex flex-col gap-3 border-y px-4 py-3 sm:px-6">
                        {failed && (
                            <p className="text-sm text-destructive">
                                {i18n("The mail could not be loaded.")}
                            </p>
                        )}
                        {!detail && !failed && (
                            <div className="flex items-center gap-2 text-sm text-muted-foreground">
                                <Loader2 className="size-4 animate-spin" />
                                {i18n("Loading…")}
                            </div>
                        )}
                        {detail && (
                            <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
                                <dt className="text-muted-foreground">
                                    {i18n("From")}
                                </dt>
                                <dd className="flex flex-wrap items-center gap-1.5 break-all">
                                    {from ? person(from) : "—"}
                                    {detail.senderVerified ? (
                                        <span className="inline-flex items-center gap-1 text-xs text-emerald-700 dark:text-emerald-400">
                                            <BadgeCheck className="size-3.5" />
                                            {i18n("Verified")}
                                        </span>
                                    ) : (
                                        <span className="inline-flex items-center gap-1 text-xs text-amber-700 dark:text-amber-400">
                                            <ShieldAlert className="size-3.5" />
                                            {i18n("Sender not verified")}
                                        </span>
                                    )}
                                </dd>
                                {sender && (
                                    <>
                                        <dt className="text-muted-foreground">
                                            {i18n("Sent by")}
                                        </dt>
                                        <dd className="break-all">
                                            {person(sender)}
                                        </dd>
                                    </>
                                )}
                                {to.length > 0 && (
                                    <>
                                        <dt className="text-muted-foreground">
                                            {i18n("To")}
                                        </dt>
                                        <dd className="break-all">
                                            {to.map(person).join(", ")}
                                        </dd>
                                    </>
                                )}
                                {cc.length > 0 && (
                                    <>
                                        <dt className="text-muted-foreground">
                                            {i18n("Cc")}
                                        </dt>
                                        <dd className="break-all">
                                            {cc.map(person).join(", ")}
                                        </dd>
                                    </>
                                )}
                                <dt className="text-muted-foreground">
                                    {i18n("Date")}
                                </dt>
                                <dd>
                                    {formatDateTime(
                                        detail.sentAt ?? detail.receivedAt,
                                        dateTimeFormat,
                                        locale,
                                    )}
                                </dd>
                            </dl>
                        )}
                        {detail?.autoGenerated && (
                            <p className="text-xs text-muted-foreground">
                                {i18n(
                                    "Sent by a machine (an auto-reply, a list, a notice): kept, never summarized.",
                                )}
                            </p>
                        )}
                        {detail?.unreadable && !detail.rawReapedAt && (
                            <p className="text-sm text-muted-foreground">
                                {i18n(
                                    "This mail's content is not readable here (encrypted or packed). Download the original message to open it.",
                                )}
                            </p>
                        )}
                    </div>

                    {detail &&
                        detail.segments.length > 0 &&
                        (!widgets || widgets.message.visible) && (
                            <WorkflowWidget
                                id={`mail-message-${mail.id}`}
                                frame="inline"
                                tone={
                                    widgets?.message.active ? "next" : "quiet"
                                }
                                title={i18n("Message")}
                                collapsed={messageCollapsed}
                                onOpenChange={(open) => {
                                    if (!open) return;
                                    setKnowledgeItem(null);
                                    setMessageCollapsed(false);
                                }}
                                onCollapse={() =>
                                    setMessageCollapsed((value) => !value)
                                }
                                collapseLabel={i18n("Collapse message")}
                                expandLabel={i18n("Expand message")}
                                headerAction={
                                    <div className="flex items-center gap-1">
                                        {isOwn && detail.hasRaw && (
                                            <ActionTooltip
                                                label={i18n(
                                                    "Download the original message",
                                                )}
                                            >
                                                <Button
                                                    variant="ghost"
                                                    size="icon-sm"
                                                    asChild
                                                >
                                                    <a
                                                        href={`/api/mail/${encodeURIComponent(mail.id)}/raw`}
                                                        download
                                                        rel="nofollow noreferrer"
                                                        aria-label={i18n(
                                                            "Download the original message",
                                                        )}
                                                    >
                                                        <FileDown className="size-4" />
                                                    </a>
                                                </Button>
                                            </ActionTooltip>
                                        )}
                                        {!detail.rawReapedAt && (
                                            <ActionTooltip
                                                label={
                                                    showFormatted
                                                        ? i18n("Show text")
                                                        : i18n("Show formatted")
                                                }
                                            >
                                                <Button
                                                    variant="ghost"
                                                    size="icon-sm"
                                                    className={cn(
                                                        showFormatted &&
                                                            "bg-accent",
                                                    )}
                                                    aria-pressed={showFormatted}
                                                    aria-label={
                                                        showFormatted
                                                            ? i18n("Show text")
                                                            : i18n(
                                                                  "Show formatted",
                                                              )
                                                    }
                                                    onClick={() =>
                                                        void toggleFormatted()
                                                    }
                                                >
                                                    {showFormatted ? (
                                                        <FileText className="size-4" />
                                                    ) : (
                                                        <FileCode2 className="size-4" />
                                                    )}
                                                </Button>
                                            </ActionTooltip>
                                        )}
                                        <MarkdownActions
                                            kind="mail"
                                            recordingId={mail.id}
                                            source="mail"
                                            endpoint={withRecordingView(
                                                `/api/mail/${encodeURIComponent(mail.id)}/markdown`,
                                                mail.view,
                                            )}
                                            collapseAtNarrowWidth
                                        />
                                    </div>
                                }
                            >
                                <div className="flex flex-col gap-3">
                                    {showFormatted && formatted ? (
                                        <iframe
                                            title={i18n("Formatted mail")}
                                            sandbox=""
                                            srcDoc={formatted}
                                            referrerPolicy="no-referrer"
                                            className="h-[70vh] w-full rounded border bg-white"
                                        />
                                    ) : (
                                        detail.segments.map((segment) => {
                                            const author =
                                                segment.participantRef
                                                    ? byRef.get(
                                                          segment.participantRef,
                                                      )
                                                    : undefined;
                                            const range =
                                                highlight?.segmentIndex ===
                                                    segment.index &&
                                                highlight.charEnd <=
                                                    segment.text.length
                                                    ? highlight
                                                    : null;
                                            const text = (
                                                <p className="whitespace-pre-wrap break-words text-sm">
                                                    {range ? (
                                                        <>
                                                            {segment.text.slice(
                                                                0,
                                                                range.charStart,
                                                            )}
                                                            <mark
                                                                id="mail-evidence-highlight"
                                                                className="rounded bg-amber-200 px-0.5 text-inherit dark:bg-amber-700"
                                                            >
                                                                {segment.text.slice(
                                                                    range.charStart,
                                                                    range.charEnd,
                                                                )}
                                                            </mark>
                                                            {segment.text.slice(
                                                                range.charEnd,
                                                            )}
                                                        </>
                                                    ) : (
                                                        segment.text
                                                    )}
                                                </p>
                                            );
                                            if (segment.role === "body") {
                                                return (
                                                    <div key={segment.index}>
                                                        {text}
                                                    </div>
                                                );
                                            }
                                            if (segment.role === "signature") {
                                                return (
                                                    <div
                                                        key={segment.index}
                                                        className="border-l-2 pl-3 text-muted-foreground [&_p]:text-xs"
                                                    >
                                                        {text}
                                                    </div>
                                                );
                                            }
                                            const label =
                                                segment.role === "disclaimer"
                                                    ? i18n("Disclaimer")
                                                    : segment.role ===
                                                        "quoted_signature"
                                                      ? i18n(
                                                            "Signature of {name}",
                                                            {
                                                                name: author
                                                                    ? person(
                                                                          author,
                                                                      )
                                                                    : i18n(
                                                                          "the quoted sender",
                                                                      ),
                                                            },
                                                        )
                                                      : i18n(
                                                            "Quoted from {name}",
                                                            {
                                                                name: author
                                                                    ? person(
                                                                          author,
                                                                      )
                                                                    : i18n(
                                                                          "an earlier message",
                                                                      ),
                                                            },
                                                        );
                                            return (
                                                <details
                                                    key={segment.index}
                                                    className="rounded border bg-muted/30 px-3 py-2"
                                                    style={{
                                                        marginLeft: `${Math.max(0, segment.depth - 1) * 12}px`,
                                                    }}
                                                    open={
                                                        range ? true : undefined
                                                    }
                                                >
                                                    <summary className="cursor-pointer text-xs text-muted-foreground">
                                                        {label}
                                                        {segment.at &&
                                                            ` · ${formatDateTime(segment.at, dateTimeFormat, locale)}`}
                                                    </summary>
                                                    <div className="mt-2">
                                                        {text}
                                                    </div>
                                                </details>
                                            );
                                        })
                                    )}
                                </div>
                            </WorkflowWidget>
                        )}

                    {detail &&
                        mail.view !== "received" &&
                        (!widgets || widgets.learn.visible) && (
                            <MailLearnCard
                                mail={contentMail}
                                detail={detail}
                                canChange={canChange}
                                widget={widgets?.learn}
                                widgetId={`mail-learn-${mail.id}`}
                            />
                        )}
                    {detail &&
                        !detail.unreadable &&
                        (!widgets || widgets.summary.visible) && (
                            <MailSummaryCard
                                mail={contentMail}
                                detail={detail}
                                processing={processing}
                                canChange={canChange}
                                widget={widgets?.summary}
                                section={summarySection}
                                taskWidget={widgets?.taskReview}
                                workflowVisible={
                                    widgets?.workflowVisible ?? false
                                }
                                profileName={processing?.profile?.name}
                                widgetId={`mail-summary-${mail.id}`}
                                taskWidgetId={`mail-task-review-${mail.id}`}
                            />
                        )}

                    {detail && detail.attachments.length > 0 && (
                        <Card className="py-0">
                            <CardContent className="space-y-2 p-4 sm:p-6">
                                <h3 className="flex items-center gap-1.5 text-sm font-medium">
                                    <Paperclip className="size-4" />
                                    {i18n("Attachments")}
                                </h3>
                                <ul className="space-y-1 text-sm">
                                    {detail.attachments.map((attachment) => {
                                        const name =
                                            attachment.filename ??
                                            i18n("Attachment {n}", {
                                                n: String(attachment.index + 1),
                                            });
                                        return (
                                            <li key={attachment.index}>
                                                {detail.rawReapedAt ? (
                                                    <span>{name}</span>
                                                ) : (
                                                    <a
                                                        href={`/api/mail/${encodeURIComponent(mail.id)}/attachments/${attachment.index}`}
                                                        download
                                                        className="text-primary hover:underline"
                                                    >
                                                        {name}
                                                    </a>
                                                )}{" "}
                                                <span className="text-xs text-muted-foreground">
                                                    {formatBytes(
                                                        attachment.size,
                                                    )}
                                                </span>
                                            </li>
                                        );
                                    })}
                                </ul>
                            </CardContent>
                        </Card>
                    )}
                </div>
            </div>
        </ItemAccessProvider>
    );
}
