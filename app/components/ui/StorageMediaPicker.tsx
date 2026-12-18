"use client";

import { useEffect, useId, useRef, useState } from "react";
import Image from "next/image";
import StorageUploadButton from "./StorageUploadButton";
import toast from "react-hot-toast";
import { checkImageUrlRatio, type InstagramImageRatio } from "@/features/socialCampaigns/lib/imageDimensions";
import { listStorageMedia, prepareInstagramStory } from "@/actions/storageMedia";

type Bucket = "event-posters" | "videos";
type MediaKind = "image" | "instagram_image" | "video" | "image_or_video";
type StorageEntry = {
  name: string;
  path: string;
  isFolder: boolean;
  mimeType: string | null;
  size: number | null;
  url: string | null;
};

function inferredMime(name: string) {
  const extension = name.split(".").pop()?.toLowerCase() ?? "";
  const types: Record<string, string> = {
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    mp4: "video/mp4",
    mov: "video/quicktime",
    webm: "video/webm",
  };
  return types[extension] ?? "";
}

function selectionHint(kind: MediaKind, maximum: number) {
  if (maximum > 1) return `Select up to ${maximum} JPG/JPEG images in order.`;
  if (kind === "video") return "Select one video.";
  if (kind === "instagram_image") return "Select one JPEG image.";
  if (kind === "image") return "Select one JPG/JPEG image.";
  return "Select one JPG/JPEG image or video.";
}

function parentFolder(prefix: string) {
  return prefix.split("/").slice(0, -1).join("/");
}

function StorageMediaEntry({
  entry,
  selected,
  onOpenFolder,
  onSelect,
}: Readonly<{
  entry: StorageEntry;
  selected: string[];
  onOpenFolder: (path: string) => void;
  onSelect: (url: string) => void;
}>) {
  if (entry.isFolder)
    return (
      <button
        type="button"
        onClick={() => onOpenFolder(entry.path)}
        className="flex min-h-32 flex-col items-center justify-center rounded-xl border border-line bg-canvas p-3 text-center text-sm font-medium text-ink"
      >
        <span className="text-3xl" aria-hidden="true">
          📁
        </span>
        <span className="mt-2 break-all">{entry.name}</span>
      </button>
    );
  const url = entry.url;
  if (!url) return null;
  const selectionIndex = selected.indexOf(url);
  const isVideo = (entry.mimeType || inferredMime(entry.name)).startsWith(
    "video/",
  );
  return (
    <button
      type="button"
      onClick={() => onSelect(url)}
      aria-pressed={selectionIndex >= 0}
      className={`overflow-hidden rounded-xl border bg-canvas text-left ${selectionIndex >= 0 ? "border-teal ring-2 ring-teal" : "border-line"}`}
    >
      <div className="relative aspect-square bg-white">
        {isVideo ? (
          <video
            src={url}
            muted
            preload="metadata"
            className="h-full w-full object-cover"
          />
        ) : (
          <Image
            src={url}
            alt=""
            fill
            sizes="(max-width: 640px) 50vw, 200px"
            className="object-cover"
          />
        )}
      </div>
      <div className="p-2">
        <p className="truncate text-xs font-medium text-ink">{entry.name}</p>
        {selectionIndex >= 0 && (
          <p className="mt-1 text-[10px] font-semibold text-teal">
            Selected {selectionIndex + 1}
          </p>
        )}
      </div>
    </button>
  );
}

function StorageResults({
  loading,
  error,
  entries,
  selected,
  searching,
  hasMore,
  onClearSearch,
  onOpenFolder,
  onSelect,
  onRetry,
}: Readonly<{
  loading: boolean;
  error: string | null;
  entries: StorageEntry[];
  selected: string[];
  searching: boolean;
  hasMore: boolean;
  onClearSearch: () => void;
  onOpenFolder: (path: string) => void;
  onSelect: (url: string) => void;
  onRetry: () => void;
}>) {
  if (loading)
    return (
      <p role="status" className="py-12 text-center text-sm text-muted">
        Loading media…
      </p>
    );
  if (error)
    return (
      <div role="alert" className="py-12 text-center text-sm">
        <p className="text-coral">{error}</p>
        <button
          type="button"
          onClick={onRetry}
          className="mt-3 rounded-lg border border-line px-4 py-2"
        >
          Retry loading
        </button>
      </div>
    );
  if (!entries.length)
    return (
      <div role="status" className="py-12 text-center text-sm text-muted">
        <p>
          {searching
            ? "No matching media."
            : "No compatible media on this page."}
        </p>
        <p className="mt-2">
          {hasMore
            ? "Load more to check the remaining items."
            : "Upload media or choose another folder."}
        </p>
        {searching && (
          <button
            type="button"
            onClick={onClearSearch}
            className="mt-3 rounded-lg border border-line px-4 py-2"
          >
            Clear filter
          </button>
        )}
      </div>
    );
  return (
    <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5">
      {entries.map((entry) => (
        <StorageMediaEntry
          key={entry.path}
          entry={entry}
          selected={selected}
          onOpenFolder={onOpenFolder}
          onSelect={onSelect}
        />
      ))}
    </div>
  );
}

export default function StorageMediaPicker({
  context,
  selectedUrls,
  maximum,
  mediaKind,
  instagramPortrait = false,
  instagramStory = false,
  whatsappPoster = false,
  onChange,
  onClose,
}: Readonly<{
  context: "social" | "announcements" | "events";
  selectedUrls: string[];
  maximum: number;
  mediaKind: MediaKind;
  instagramPortrait?: boolean;
  instagramStory?: boolean;
  whatsappPoster?: boolean;
  onChange: (urls: string[]) => void;
  onClose: () => void;
}>) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    dialogRef.current?.showModal();
  }, []);
  const [bucket, setBucket] = useState<Bucket>(
    mediaKind === "video" ? "videos" : "event-posters",
  );
  const [prefix, setPrefix] = useState("public");
  const [entries, setEntries] = useState<StorageEntry[]>([]);
  const [selected, setSelected] = useState(selectedUrls);
  const [optionalRatio, setOptionalRatio] = useState<InstagramImageRatio>();
  const [choosingStorySource, setChoosingStorySource] = useState(false);
  const [storySource, setStorySource] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [offset, setOffset] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [preparingStory, setPreparingStory] = useState(false);
  const [refreshVersion, setRefreshVersion] = useState(0);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const busy = uploading || preparingStory;
  const requiredRatio = instagramStory ? "9:16" : instagramPortrait ? "4:5" : undefined;
  const aspectRatio = bucket === "videos" ? undefined : choosingStorySource ? "4:5" : requiredRatio ?? optionalRatio;
  const visibleSelection = choosingStorySource ? (storySource ? [storySource] : []) : selected;

  useEffect(() => {
    let active = true;
    listStorageMedia({ context, bucket, prefix, offset, search, mediaKind, aspectRatio })
      .then((result) => {
        if (!active) return;
        setLoading(false);
        setLoadingMore(false);
        if (
          result?.data?.error ||
          result?.serverError ||
          result?.validationErrors
        ) {
          setLoadError(
            result?.data?.error || "Unable to browse media. Please try again.",
          );
          return;
        }
        const page = result?.data?.data;
        if (!page) {
          setLoadError("Unable to browse media. Please try again.");
          return;
        }
        setLoadError(null);
        const nextEntries = (page?.entries ?? []) as StorageEntry[];
        setEntries((current) =>
          offset === 0 ? nextEntries : [...current, ...nextEntries],
        );
        setHasMore(Boolean(page?.hasMore));
      })
      .catch(() => {
        if (!active) return;
        setLoading(false);
        setLoadingMore(false);
        setLoadError("Unable to browse media. Please try again.");
      });
    return () => {
      active = false;
    };
  }, [context, bucket, offset, prefix, refreshVersion, search, mediaKind, aspectRatio]);

  const resetPage = () => {
    setLoadError(null);
    setLoading(true);
    setLoadingMore(false);
    setHasMore(false);
    setOffset(0);
  };

  const openFolder = (nextPrefix: string) => {
    if (busy) return;
    setLoadError(null);
    setLoading(true);
    setSearch("");
    setOffset(0);
    setPrefix(nextPrefix);
  };

  const visible = entries;

  const toggle = (url: string) => {
    if (selected.includes(url)) {
      setSelected(selected.filter((item) => item !== url));
      return;
    }
    if (maximum === 1) {
      setSelected([url]);
      return;
    }
    if (selected.length >= maximum) {
      toast.error(`Select at most ${maximum} items.`);
      return;
    }
    setSelected([...selected, url]);
  };

  const createStory = async () => {
    if (busy || !storySource) return;
    setPreparingStory(true);
    try {
      const result = await prepareInstagramStory({ sourceUrl: storySource });
      if (!result?.data?.data) throw new Error(result?.data?.error || result?.serverError || "Unable to create the Story image.");
      setSelected([result.data.data.url]);
      setChoosingStorySource(false);
      setStorySource(undefined);
      resetPage();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Unable to create the Story image.");
    } finally {
      setPreparingStory(false);
    }
  };

  const confirmSelection = async () => {
    if (busy || choosingStorySource || !selected[0]) return;
    if (aspectRatio) {
      setPreparingStory(true);
      try {
        await Promise.all(selected.map(url => checkImageUrlRatio(url, aspectRatio)));
      } catch (error) {
        toast.error(error instanceof Error ? error.message : "Unable to verify the selected images.");
        return;
      } finally {
        setPreparingStory(false);
      }
    }
    onChange(selected);
    onClose();
  };

  return (
    <dialog
      ref={dialogRef}
      onCancel={(event) => {
        if (busy) event.preventDefault();
        else onClose();
      }}
      aria-labelledby={titleId}
      className="fixed inset-0 m-auto w-[calc(100%_-_2rem)] max-w-5xl rounded-2xl bg-surface p-0 shadow-xl backdrop:bg-black/55"
    >
      <div className="flex max-h-[90dvh] flex-col overflow-hidden">
        <header className="flex flex-wrap items-center gap-3 border-b border-line p-4">
          <div className="mr-auto">
            <h2 id={titleId} className="text-lg font-semibold text-ink">
              Choose from Supabase Storage
            </h2>
            <p className="text-xs text-muted">
              {choosingStorySource
                ? "Choose a 4:5 JPEG to center on a 9:16 Story canvas."
                : instagramStory
                  ? "Choose a 9:16 JPEG or create one from a 4:5 JPEG. Include all text in the image."
                : instagramPortrait
                  ? "JPG/JPEG only · 4:5 aspect ratio, such as 1080 × 1350. Applies to every carousel image."
                  : selectionHint(mediaKind, maximum)}
            </p>
          </div>
          <select
            aria-label="Media bucket"
            disabled={busy || mediaKind !== "image_or_video"}
            value={bucket}
            onChange={(event) => {
              setLoadError(null);
              setSearch("");
              setLoading(true);
              setOffset(0);
              setBucket(event.target.value as Bucket);
              setPrefix("public");
              setSelected([]);
            }}
            className="rounded-lg border border-line bg-white px-3 py-2 text-sm"
          >
            <option value="event-posters">Event posters</option>
            <option value="videos">Videos</option>
          </select>
          <input
            aria-label="Filter this folder"
            type="search"
            value={search}
            onChange={(event) => {
              setSearch(event.target.value);
              setOffset(0);
              setLoading(true);
            }}
            placeholder="Filter this folder"
            className="rounded-lg border border-line bg-white px-3 py-2 text-sm"
          />
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            className="rounded-lg border border-line px-3 py-2 text-sm"
          >
            Close
          </button>
        </header>
        {bucket === "event-posters" && (
          <div className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-2 text-sm" role="group" aria-label="Image aspect ratio">
            <span className="text-muted">Aspect ratio</span>
            {requiredRatio ? (
              <span className="rounded-md border border-teal px-2 py-1 font-semibold text-teal-dark">
                {aspectRatio} required {choosingStorySource ? "for the source" : "for this format"}
              </span>
            ) : (["4:5", "9:16"] as const).map(ratio => (
              <button key={ratio} type="button" aria-pressed={aspectRatio === ratio} disabled={busy}
                className={`rounded-md border px-2 py-1 ${aspectRatio === ratio ? "border-teal font-semibold text-teal-dark" : "border-line"}`}
                onClick={() => {
                  setOptionalRatio(current => current === ratio ? undefined : ratio);
                  setSelected([]);
                  resetPage();
                }}>
                {ratio}
              </button>
            ))}
            {instagramStory && (
              <button type="button" disabled={busy} className="ml-auto rounded-md border border-line px-2 py-1"
                onClick={() => {
                  setChoosingStorySource(current => !current);
                  setStorySource(undefined);
                  resetPage();
                }}>
                {choosingStorySource ? "Back to 9:16 Stories" : "Create from a 4:5 image"}
              </button>
            )}
          </div>
        )}
        <div className="flex items-center gap-2 border-b border-line px-4 py-2 text-xs text-muted">
          <button
            type="button"
            disabled={
              busy || !prefix || (whatsappPoster && prefix === "public")
            }
            onClick={() => openFolder(parentFolder(prefix))}
            className="rounded-md border border-line px-2 py-1 disabled:opacity-40"
          >
            Up
          </button>
          <span className="truncate">/{prefix}</span>
        </div>
        <fieldset disabled={preparingStory} className="border-b border-line px-4 py-3">
          <StorageUploadButton
            context={context}
            bucket={bucket}
            prefix={prefix}
            mediaKind={mediaKind}
            aspectRatio={aspectRatio}
            uploading={uploading}
            onUploading={setUploading}
            onUploaded={(url) => {
              setLoadError(null);
              setSearch("");
              setOffset(0);
              setLoading(true);
              setRefreshVersion((version) => version + 1);
              if (choosingStorySource) {
                setStorySource(url);
                return;
              }
              setSelected((current) => {
                if (maximum === 1) return [url];
                if (current.length < maximum) return [...current, url];
                return current;
              });
            }}
          />
          <p className="mt-1 text-xs text-muted">
            Uploads are saved to {bucket}/{prefix} immediately, even if you
            cancel this picker.
          </p>
        </fieldset>
        <div
          className="min-h-64 flex-1 overflow-y-auto p-4"
          aria-busy={loading || loadingMore}
        >
          <StorageResults
            loading={loading}
            error={loadError}
            entries={visible}
            selected={visibleSelection}
            searching={Boolean(search.trim())}
            hasMore={hasMore}
            onClearSearch={() => {
              setSearch("");
              setOffset(0);
              setLoading(true);
            }}
            onOpenFolder={openFolder}
            onSelect={(url) => {
              if (busy) return;
              if (choosingStorySource) setStorySource(current => current === url ? undefined : url);
              else toggle(url);
            }}
            onRetry={() => {
              setLoadError(null);
              setLoading(true);
              setRefreshVersion((version) => version + 1);
            }}
          />
          {!loading && !loadError && hasMore && (
            <div className="mt-4 text-center">
              <button
                type="button"
                disabled={busy || loadingMore}
                onClick={() => {
                  setLoadingMore(true);
                  setOffset((value) => value + 60);
                }}
                className="rounded-lg border border-line px-4 py-2 text-sm font-semibold text-ink disabled:opacity-50"
              >
                {loadingMore ? "Loading…" : "Load more"}
              </button>
            </div>
          )}
          {loadingMore && (
            <p role="status" className="text-center text-sm text-muted">
              Loading more media…
            </p>
          )}
        </div>
        <footer className="flex flex-wrap items-center justify-between gap-3 border-t border-line p-4">
          {instagramStory && visibleSelection[0] ? (
            <div className="flex items-center gap-3">
              <div className="relative h-24 w-[54px] overflow-hidden rounded bg-canvas">
                <Image src={visibleSelection[0]} alt="Selected Story image preview" fill sizes="54px" className="object-contain" />
              </div>
              {preparingStory && <p role="status" className="text-xs text-muted">Preparing Story image…</p>}
            </div>
          ) : <p role="status" className="text-sm text-muted">{visibleSelection.length} of {maximum} selected</p>}
          <button
            type="button"
            disabled={
              busy ||
              loading ||
              loadingMore ||
              Boolean(loadError) ||
              visibleSelection.length === 0
            }
            onClick={() => void (choosingStorySource ? createStory() : confirmSelection())}
            className="rounded-xl bg-teal px-4 py-2 text-sm font-semibold text-white disabled:cursor-not-allowed disabled:opacity-50"
          >
            {choosingStorySource ? "Create 9:16 Story" : "Use selected media"}
          </button>
        </footer>
      </div>
    </dialog>
  );
}
