"use client";

import { postStatusLabel } from "../lib/postApproval";
import { useEffect, useState } from "react";
import type { z } from "zod";
import type { SocialCalendarPost } from "@/app/schemas/socialCampaigns";
import { copySocialPostDetails, getSocialCopyTargets } from "@/actions/socialCampaigns";
import { COPY_FIELDS, COPY_TARGET_LIMIT, COPY_TARGET_STATUSES, selectCopyDetails, type CopyField, type CopyDetailsZod, type CopyTarget } from "../lib/copyPostDetails";
import { CHANNEL_LABEL } from "./SocialPostsCalendar";
import { formatPostTime } from "../scheduling/slots";
import { useAccessibleOverlay } from "@/features/navigation/useAccessibleOverlay";

function copyFieldLabel(field: CopyField, label: string, channel: SocialCalendarPost["channel"], fromDefaults: boolean) {
  if (fromDefaults) return field === "media_items" ? "Poster" : "Message";
  if (field === "media_items" && channel !== "instagram_feed") return "Media";
  if (field === "caption" && channel === "whatsapp") return "Message";
  return label;
}

export default function CopyPostDetailsModal({ source, details, platform, canPublish, onClose, onCopied }: Readonly<{
  source: Pick<SocialCalendarPost, "campaign_id" | "post_title" | "channel"> & {id?: string};
  platform?: "instagram" | "whatsapp" | "tiktok";
  details: z.infer<typeof CopyDetailsZod>;
  canPublish: boolean;
  onClose: () => void;
  onCopied: (posts: SocialCalendarPost[]) => void;
}>) {
  const [fields, setFields] = useState<CopyField[]>([]);
  const [posts, setPosts] = useState<CopyTarget[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [working, setWorking] = useState(false);
  const overlayRef = useAccessibleOverlay(() => { if (!working) onClose(); });
  const [error, setError] = useState("");
  const [page, setPage] = useState(1);
  const [hasMore, setHasMore] = useState(false);
  const [reload, setReload] = useState(0);
  const [status, setStatus] = useState<"all" | "draft" | "proposed" | "scheduled" | "failed">("all");
  useEffect(() => {
    let cancelled = false;
    getSocialCopyTargets({ campaignId: source.campaign_id, sourceId: source.id, platform, status, page }).then((result) => {
      if (cancelled) return;
      if (!result?.data?.data) {
        setError(result?.data?.error || result?.serverError || "Could not load posts.");
      } else {
        const { targets, hasMore } = result.data.data;
        setPosts(current => page === 1 ? targets : [
          ...current, ...targets.filter(target => !current.some(existing => existing.id === target.id)),
        ]);
        setHasMore(hasMore);
      }
      setLoading(false);
    }).catch(() => { if (!cancelled) { setError("Could not load posts."); setLoading(false); } });
    return () => { cancelled = true; };
  }, [source.campaign_id, source.id, canPublish, page, status, platform, reload]);

  const resetTargets = () => {
    setPosts([]);
    setSelected([]);
    setPage(1);
    setHasMore(false);
    setLoading(true);
    setError("");
  };
  const togglePost = (id: string, checked: boolean) => {
    setSelected(current => {
      if (!checked) return current.filter(item => item !== id);
      return current.length < COPY_TARGET_LIMIT ? [...current, id] : current;
    });
  };
  const apply = async () => {
    if (working || loading || !fields.length || !selected.length) return;
    setWorking(true);
    setError("");
    try {
      const result = await copySocialPostDetails({
        source_id: source.id, platform, campaign_id: source.campaign_id, fields,
        details: selectCopyDetails(details, fields),
        targets: posts.filter(post => selected.includes(post.id)).map(({id,version}) => ({id,version})),
      });
      if (!result?.data || result.data.error) {
        setError(result?.data?.error || result?.serverError || "Could not copy details. Reload targets if posts changed.");
        return;
      }
      onCopied(result.data.data ?? []);
    } catch {
      setError("Unable to complete the request. Refresh the campaign before retrying if the connection was interrupted.");
    } finally { setWorking(false); }
  };
  return (
    <div className="fixed inset-0 z-[60] grid place-items-center bg-black/50 p-4">
      <section ref={overlayRef} role="dialog" aria-modal="true" aria-labelledby="copy-details-title" tabIndex={-1} className="max-h-[85dvh] w-full max-w-3xl overflow-auto rounded-2xl bg-surface p-6 shadow-xl outline-none">
        <h2 id="copy-details-title" className="text-xl font-semibold text-ink">Copy post details</h2>
        <p className="mt-2 text-sm text-muted">Copy the current editor values from “{source.post_title}”. Only selected fields will replace values on the selected posts. Dates, times, platforms, and titles stay unchanged. Selected posts return to draft and require explicit approval.</p>
        <fieldset disabled={working} className="mt-4">
          <legend className="font-semibold">Filter target status</legend>
          <label className="flex flex-col gap-1 text-sm">Status
            <select value={status} onChange={event => { setStatus(event.target.value as typeof status); resetTargets(); }} className="rounded-lg border border-line p-2">
              <option value="all">All eligible statuses</option>
              {COPY_TARGET_STATUSES.map(value => <option key={value} value={value}>{postStatusLabel(value)}</option>)}
            </select>
          </label>
          <p className="mt-1 text-xs text-muted">Only future posts matching this filter are shown.</p>
        </fieldset>
        {error && <p role="alert" className="mt-3 text-sm text-red-700">{error} <button type="button" disabled={working} onClick={() => { resetTargets(); setReload(value => value + 1); }} className="underline">Reload targets</button></p>}
        <div className="mt-4 grid gap-5 md:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
          <fieldset disabled={working} className="min-w-0 space-y-3">
            <legend className="mb-2 font-semibold text-ink">Choose fields to copy</legend>
            {(Object.entries(COPY_FIELDS) as [CopyField, string][])
              .filter(([field]) => field !== "hashtags" || (!platform && !["instagram_story", "whatsapp"].includes(source.channel)))
              .filter(([field]) => source.channel !== "instagram_story" || field !== "caption")
              .map(([field, label]) => (
                <label key={field} className="flex items-center gap-3 text-sm text-ink">
                  <input type="checkbox" checked={fields.includes(field)} onChange={event => setFields(current => event.target.checked ? [...current, field] : current.filter(item => item !== field))} />
                  {copyFieldLabel(field, label, source.channel, Boolean(platform))}
                </label>
              ))}
          </fieldset>
          <fieldset disabled={working} className="min-w-0 space-y-3">
            <legend className="mb-2 font-semibold text-ink">Choose future posts</legend>
            {posts.length > 0 && <>
              <label className="flex items-center gap-3 border-b border-line pb-3 text-sm font-semibold">
                <input type="checkbox" disabled={posts.length > COPY_TARGET_LIMIT}
                  checked={selected.length === posts.length} onChange={event => setSelected(event.target.checked ? posts.map(post => post.id) : [])} />
                Select all shown ({posts.length})
              </label>
              <div className="max-h-64 space-y-2 overflow-y-auto">
                {posts.map(post => <label key={post.id} className="flex items-start gap-3 rounded-xl border border-line p-3 text-sm">
                  <input type="checkbox" className="mt-1" checked={selected.includes(post.id)}
                    disabled={selected.length >= COPY_TARGET_LIMIT && !selected.includes(post.id)}
                    onChange={event => togglePost(post.id, event.target.checked)} />
                  <span><span className="block font-semibold text-ink">{post.title}</span><span className="text-xs text-muted">{CHANNEL_LABEL[post.channel]} · {formatPostTime({ planned_at: post.display_at })} · {postStatusLabel(post.status)}</span></span>
                </label>)}
              </div>
            </>}
            {loading && <p role="status">Loading posts…</p>}
            {!loading && !error && !posts.length && <p className="text-sm text-muted">No eligible future posts match this filter.</p>}
            {hasMore && !error && <button type="button" disabled={loading || working} className="rounded-lg border border-line bg-surface px-3 py-2 font-semibold text-teal transition hover:border-teal text-sm disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:border-line"
              onClick={() => { setLoading(true); setPage(value => value + 1); }}>Load more posts</button>}
            {posts.length > COPY_TARGET_LIMIT && <p className="text-xs text-muted">Select up to {COPY_TARGET_LIMIT} posts per copy.</p>}
          </fieldset>
        </div>
        <div className="mt-5 flex flex-wrap justify-end gap-2">
          <button type="button" disabled={working} onClick={onClose} className="rounded-xl border border-line px-4 py-2 text-sm">Cancel</button>
          <button type="button" disabled={working || loading || !fields.length || !selected.length} onClick={apply} className="rounded-xl bg-teal px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">
            {working ? "Applying…" : `Apply ${fields.length} field${fields.length === 1 ? "" : "s"} to ${selected.length} post${selected.length === 1 ? "" : "s"}`}
          </button>
        </div>
      </section>
    </div>
  );
}
