"use client";

import {
    Camera,
    ChevronLeft,
    ChevronRight,
    Download,
    Images,
    Play,
    Trash2,
} from "lucide-react";
import { useExtracted } from "next-intl";
import {
    type RefObject,
    useCallback,
    useMemo,
    useRef,
    useState,
    useSyncExternalStore,
} from "react";
import { toast } from "sonner";
import {
    queueScreenshotDelete,
    SCREENSHOT_UNDO_MS,
    screenshotDeletionRevision,
    screenshotIsPending,
    subscribeScreenshotDeletions,
} from "@/components/dashboard/screenshot-deletions";
import { Button, buttonVariants } from "@/components/ui/button";
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogTitle,
} from "@/components/ui/dialog";
import {
    type RecordingScreenshot,
    recordingScreenshotUrl,
} from "@/lib/recordings/screenshot-metadata";
import type { RecordingView } from "@/lib/sharing/view";
import { formatClock } from "@/lib/topics/timeline";

const EMPTY: readonly RecordingScreenshot[] = [];

/** Present one recording's verified screenshot set in its selected view. */
export function useRecordingScreenshotGallery({
    recordingId,
    view,
    screenshots = EMPTY,
    version,
    canDelete,
    onInvalidated,
    play,
    speakerAt,
    focusFallback,
}: {
    recordingId: string;
    view?: RecordingView;
    screenshots?: readonly RecordingScreenshot[];
    version?: string;
    canDelete?: boolean;
    onInvalidated?: () => void;
    play?: (ms: number) => void;
    speakerAt: (ms: number) => string | undefined;
    focusFallback?: RefObject<HTMLElement | null>;
}) {
    const i18n = useExtracted();
    const deletionRevision = useSyncExternalStore(
        subscribeScreenshotDeletions,
        screenshotDeletionRevision,
        () => 0,
    );
    const display = JSON.stringify([recordingId, view ?? "private", version]);
    const [selection, setSelection] = useState<{
        display: string;
        id: string;
    }>();
    const [unavailable, setUnavailable] = useState<{
        display: string;
        ids: string[];
    }>();
    const failed =
        unavailable?.display === display ? unavailable.ids : undefined;
    // biome-ignore lint/correctness/useExhaustiveDependencies: revision tracks the external pending set
    const shots = useMemo(
        () =>
            screenshots.filter(
                ({ id }) =>
                    !screenshotIsPending(recordingId, id) &&
                    !failed?.includes(id),
            ),
        [deletionRevision, failed, recordingId, screenshots],
    );
    const index =
        selection?.display === display
            ? shots.findIndex(({ id }) => id === selection.id)
            : -1;
    const selected = shots[index];
    if (selection && !selected) setSelection(undefined);
    const origin = useRef<HTMLButtonElement>(null);
    // The card and its compact line can both hold the count at once.
    const countButtons = useRef(new Set<HTMLButtonElement>());
    const trackCountButton = useCallback((button: HTMLButtonElement) => {
        countButtons.current.add(button);
        return () => {
            countButtons.current.delete(button);
        };
    }, []);
    const open = (id: string, button: HTMLButtonElement) => {
        origin.current = button;
        setSelection({ display, id });
    };
    const step = (direction: number) => {
        const next = shots[index + direction];
        if (next) setSelection({ display, id: next.id });
    };
    const imageError = useCallback(
        (id: string) => {
            if (failed?.includes(id)) return;
            setUnavailable((previous) => ({
                display,
                ids: [
                    ...(previous?.display === display ? previous.ids : []),
                    id,
                ],
            }));
            onInvalidated?.();
        },
        [display, failed, onInvalidated],
    );
    const remove = (id: string) => {
        let notification: ReturnType<typeof toast> | undefined;
        const undo = queueScreenshotDelete(recordingId, id, {
            onDeadline: () => {
                if (notification !== undefined) toast.dismiss(notification);
            },
            onDeleted: () => toast.success(i18n("Screenshot deleted")),
            onFailure: () =>
                toast.error(i18n("Could not delete the screenshot")),
        });
        if (!undo) return;
        setSelection(undefined);
        notification = toast(i18n("Deleting…"), {
            duration: SCREENSHOT_UNDO_MS,
            action: { label: i18n("Undo"), onClick: undo },
        });
    };
    const renderShots = (group: readonly RecordingScreenshot[]) =>
        group.length > 0 && (
            <div
                className="flex flex-wrap gap-2 py-2"
                data-recording-screenshots
            >
                {group.map((shot) => (
                    <button
                        key={shot.id}
                        type="button"
                        aria-label={i18n("Open screenshot at {time}", {
                            time: formatClock(shot.offsetMs),
                        })}
                        onClick={(event) => open(shot.id, event.currentTarget)}
                        className="w-full max-w-[320px] space-y-1 rounded-md text-left focus-visible:ring-2"
                    >
                        <span
                            aria-hidden="true"
                            className="flex items-center gap-1 font-mono text-xs text-muted-foreground tabular-nums"
                        >
                            <Camera className="size-3.5" />
                            {formatClock(shot.offsetMs)}
                        </span>
                        <span className="relative block aspect-video overflow-hidden rounded-md border bg-muted">
                            {/* biome-ignore lint/performance/noImgElement: authenticated originals use the recording route */}
                            <img
                                src={recordingScreenshotUrl(
                                    recordingId,
                                    shot.id,
                                    view,
                                )}
                                alt=""
                                width={shot.width}
                                height={shot.height}
                                loading="lazy"
                                className="absolute inset-0 size-full object-contain"
                                onError={() => imageError(shot.id)}
                            />
                        </span>
                    </button>
                ))}
            </div>
        );
    const countLabel = i18n(
        "{count, plural, one {# screenshot} other {# screenshots}}",
        { count: shots.length },
    );
    const renderCount = (compact = false) =>
        shots.length > 0 && (
            <Button
                ref={trackCountButton}
                variant="ghost"
                size="sm"
                aria-label={countLabel}
                onClick={(event) => open(shots[0].id, event.currentTarget)}
            >
                <Images aria-hidden="true" />
                {compact ? (
                    <>
                        <span className="hidden @min-[560px]/transcription:inline">
                            {countLabel}
                        </span>
                        <span className="@min-[560px]/transcription:hidden">
                            {shots.length}
                        </span>
                    </>
                ) : (
                    countLabel
                )}
            </Button>
        );
    const lightbox = (
        <Dialog
            open={Boolean(selected)}
            onOpenChange={(next) => {
                if (!next) setSelection(undefined);
            }}
        >
            <DialogContent
                className="max-h-[90vh] overflow-y-auto sm:max-w-5xl"
                onCloseAutoFocus={(event) => {
                    const target = [
                        origin.current,
                        ...countButtons.current,
                        focusFallback?.current,
                    ].find(
                        (element) =>
                            element?.isConnected &&
                            !element.closest("[hidden]"),
                    );
                    if (!target) return;
                    event.preventDefault();
                    target.focus();
                }}
                onKeyDown={(event) => {
                    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight")
                        return;
                    event.preventDefault();
                    step(event.key === "ArrowLeft" ? -1 : 1);
                }}
            >
                {selected && (
                    <>
                        <DialogTitle className="pr-8">
                            {i18n("Screenshots")}
                        </DialogTitle>
                        <DialogDescription>
                            {[
                                i18n("{position} of {total}", {
                                    position: String(index + 1),
                                    total: String(shots.length),
                                }),
                                formatClock(selected.offsetMs),
                                speakerAt(selected.offsetMs),
                            ]
                                .filter(Boolean)
                                .join(" · ")}
                        </DialogDescription>
                        {/* biome-ignore lint/performance/noImgElement: authenticated originals use the recording route */}
                        <img
                            key={selected.id}
                            src={recordingScreenshotUrl(
                                recordingId,
                                selected.id,
                                view,
                            )}
                            alt={i18n("Screenshot at {time}", {
                                time: formatClock(selected.offsetMs),
                            })}
                            width={selected.width}
                            height={selected.height}
                            className="max-h-[62vh] w-full rounded-md bg-muted object-contain"
                            onError={() => imageError(selected.id)}
                        />
                        <div className="flex flex-wrap items-center gap-2">
                            <Button
                                variant="outline"
                                size="icon-sm"
                                aria-label={i18n("Previous screenshot")}
                                disabled={index === 0}
                                onClick={() => step(-1)}
                            >
                                <ChevronLeft />
                            </Button>
                            <Button
                                variant="outline"
                                size="icon-sm"
                                aria-label={i18n("Next screenshot")}
                                disabled={index === shots.length - 1}
                                onClick={() => step(1)}
                            >
                                <ChevronRight />
                            </Button>
                            <a
                                className={buttonVariants({
                                    variant: "outline",
                                    size: "sm",
                                })}
                                href={recordingScreenshotUrl(
                                    recordingId,
                                    selected.id,
                                    view,
                                    true,
                                )}
                                download
                            >
                                <Download />
                                {i18n("Download")}
                            </a>
                            {play && (
                                <Button
                                    variant="outline"
                                    size="sm"
                                    onClick={() => {
                                        play(selected.offsetMs);
                                        setSelection(undefined);
                                    }}
                                >
                                    <Play />
                                    {i18n("Play from here")}
                                </Button>
                            )}
                            {canDelete && (
                                <Button
                                    variant="ghost"
                                    size="sm"
                                    onClick={() => remove(selected.id)}
                                >
                                    <Trash2 />
                                    {i18n("Delete screenshot")}
                                </Button>
                            )}
                        </div>
                    </>
                )}
            </DialogContent>
        </Dialog>
    );
    return {
        shots,
        renderCount,
        renderShots,
        lightbox,
        imageError,
        unavailable: failed?.length ? i18n("Screenshot unavailable") : null,
    };
}
