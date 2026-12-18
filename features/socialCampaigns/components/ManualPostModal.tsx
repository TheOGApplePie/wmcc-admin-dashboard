"use client";

import { postStatusLabel } from "../lib/postApproval";
import { useEffect, useRef, useState } from "react";
import Image from "next/image";
import toast from "react-hot-toast";
import { createExactSocialPost, deleteSocialPost, saveExactSocialPost, reconcileSocialPost, resumeWhatsAppPost, submitPostForApproval, requestPostRevisions } from "@/actions/socialCampaigns";
import type { SocialCalendarPost, SocialCampaign, SocialPostChannel } from "@/app/schemas/socialCampaigns";
import { scheduledAtFor } from "@/features/socialCampaigns/scheduling/slots";
import CopyPostDetailsModal from "./CopyPostDetailsModal";
import StorageMediaPicker from "@/app/components/ui/StorageMediaPicker";
import { Temporal } from "temporal-polyfill";
import { formatInTimeZone } from "date-fns-tz";
import type { z } from "zod";
import type { CampaignPlanPostZod } from "@/app/schemas/socialCampaigns";
import { useNavigationGuard } from "@/features/navigation/UnsavedChangesProvider";
import { useAccessibleOverlay } from "@/features/navigation/useAccessibleOverlay";
import { WHATSAPP_RELINK_MESSAGE, WHATSAPP_RELINK_REQUIRED } from "../lib/whatsappDelivery";

export type PlanningPost = z.infer<typeof CampaignPlanPostZod> & { key: string };

type PostDraft = { channel: SocialPostChannel;
  hashtags: string;
};
const EMPTY = (channel: SocialPostChannel): PostDraft => ({
  channel,
  hashtags: "",
});
const isVideoUrl = (url: string) => /\.(?:mp4|mov|m4v|webm)(?:\?|$)/i.test(url);
const mediaKindFor = (channel: SocialPostChannel) => channel === "instagram_reel" || channel === "tiktok_reel" ? "video" : channel === "whatsapp" ? "image" : "instagram_image";

function providerError(post: SocialCalendarPost) {
  return post.channel === "whatsapp" && post.provider_error === WHATSAPP_RELINK_REQUIRED
    ? WHATSAPP_RELINK_MESSAGE
    : post.provider_error;
}

export default function ManualPostModal({
  campaigns = [],
  initialCampaignId,
  initialDate,
  delivery = null,
  canEdit = true,
  canPublish = false,
  canDelete = false,
  onClose,
  onCreated,
  onUpdated,
  onDeleted,
  onCopied,
  planningPost: providedPlanningPost,
  onSavePlanningPost,
  cancellationRequestId,
  cancellationTitle,
  cancellationAction,
}: Readonly<{
  campaigns?: Pick<SocialCampaign, "id" | "name" | "status">[]; initialCampaignId: string | null; initialDate: string | null;
  delivery?: SocialCalendarPost | null;
  canEdit?: boolean; canPublish?: boolean;
  canDelete?: boolean;
  onClose: () => void; onCreated?: (deliveries: SocialCalendarPost[]) => void;
  onCopied?: (posts: SocialCalendarPost[]) => void;
  onUpdated?: (delivery: SocialCalendarPost) => void; onDeleted?: (id: string) => void;
  planningPost?: PlanningPost;
  onSavePlanningPost?: (post: PlanningPost) => void;
  cancellationRequestId?: string;
  cancellationTitle?: string;
  cancellationAction?: "schedule" | "now";
}>) {
  const plannedInstant = providedPlanningPost?.planned_at ?? delivery?.planned_at ?? delivery?.scheduled_at ??
    (delivery?.scheduled_date && delivery.time_slot ? scheduledAtFor(delivery.scheduled_date, delivery.time_slot) : null);
  const planningPost = providedPlanningPost;
  const request = useRef<{ payload: string; id: string } | null>(null);
  const [campaignId, setCampaignId] = useState(delivery?.campaign_id ?? initialCampaignId ?? "");
  const [title, setTitle] = useState(planningPost?.title ?? delivery?.post_title ?? cancellationTitle ?? "");
  const [sharedCaption, setSharedCaption] = useState(planningPost?.caption ?? delivery?.caption ?? "");
  const [mediaItems, setMediaItems] = useState<SocialCalendarPost["media_items"]>(planningPost?.media_items ?? delivery?.media_items ?? [],
  );
  const [date, setDate] = useState(plannedInstant ? formatInTimeZone(plannedInstant, "America/Toronto", "yyyy-MM-dd") : delivery?.scheduled_date ?? initialDate ?? "");
  const [exactTime, setExactTime] = useState(plannedInstant ? formatInTimeZone(plannedInstant, "America/Toronto", "HH:mm") : "");
  const [postDraft, setPostDraft] = useState<PostDraft | null>(planningPost ? { ...EMPTY(planningPost.channel), hashtags: planningPost.hashtags.join(", ") } : delivery ? { ...EMPTY(delivery.channel), hashtags: delivery.hashtags.join(", ") } : null);
  const [copying, setCopying] = useState(false);
  const [saving, setSaving] = useState(false);
  const [requestingRevisions, setRequestingRevisions] = useState(false);
  const [revisionMessage, setRevisionMessage] = useState("");
  const [dirty, setDirty] = useState(false);
  const guard = useNavigationGuard();
  const register = guard?.register;
  useEffect(() => {
    register?.("social-post-editor", { dirty, busy: saving, discard: () => {} });
    return () => register?.("social-post-editor", null);
  }, [register, dirty, saving]);
  const closeEditor = () => { if (guard) guard.request(onClose, ["social-post-editor"]); else if (!dirty || window.confirm("Discard this unsaved post?")) onClose(); };
  const overlayRef = useAccessibleOverlay(closeEditor);
  const handoff = async (revision: boolean) => {
    if (!delivery) return;
    setSaving(true);
    try {
      if (revision) {
        const result = await requestPostRevisions({ id: delivery.id, version: delivery.version, message: revisionMessage });
        if (!result?.data || result.data.error || !result.data.data) throw new Error(result?.data?.error || result?.serverError || "Could not request revisions.");
        onUpdated?.(result.data.data); toast.success("Revisions requested.");
      } else {
        const result = await submitPostForApproval({ id: delivery.id, version: delivery.version });
        if (!result?.data || result.data.error || !result.data.data) throw new Error(result?.data?.error || result?.serverError || "Could not submit the post.");
        onUpdated?.(result.data.data.post); toast.success(result.data.data.adjusted ? "Submitted; the time moved to avoid a conflict." : "Post submitted for approval.");
      }
      onClose();
    } catch (error) { toast.error(error instanceof Error ? error.message : "Could not update the approval request."); }
    finally { setSaving(false); }
  };
  const [evidence, setEvidence] = useState("");
  const [mediaPickerOpen, setMediaPickerOpen] = useState(false);
  const activeCampaigns = campaigns.filter((campaign) => campaign.status !== "archived" && campaign.status !== "completed");
  const selectedCampaignStatus = delivery?.campaign_status ?? campaigns.find((campaign) => campaign.id === campaignId)?.status;
  const campaignCanSchedule = selectedCampaignStatus === "active" || Boolean(cancellationRequestId || delivery?.post_kind === "cancellation");
  const selectedChannel = postDraft?.channel ?? "";
  const selectChannel = (channel: SocialPostChannel | "") => {
    const previousChannel = postDraft?.channel;
    if (channel && previousChannel) {
      const previousKind = mediaKindFor(previousChannel);
      const nextKind = mediaKindFor(channel);
      if (previousKind !== nextKind) {
        setMediaItems([]);
      }
    }
    setPostDraft((current) => channel ? { ...(current ?? EMPTY(channel)), channel } : null);
  };
  const updatePostDraft = (changes: Partial<PostDraft>) => setPostDraft((current) => current ? { ...current, ...changes } : null);
  const effective = postDraft ? {
    ...postDraft, caption: selectedChannel === "instagram_story" ? "" : sharedCaption,
    hashtags: selectedChannel === "instagram_story" || selectedChannel === "whatsapp" ? "" : postDraft.hashtags,
    media_items: mediaItems,
  } : null;
  const hashtagText = effective?.hashtags.split(",").map(tag => tag.trim().replace(/^#/, "")).filter(Boolean).map(tag => `#${tag}`).join(" ") ?? "";
  const publishedTextLength = [effective?.caption.trim() ?? "", hashtagText].filter(Boolean).join("\n\n").length;
  const selectedMediaUrls = mediaItems.map(item => item.url);
  const setSelectedMediaUrls = (urls: string[]) => {
    setDirty(true);
    setMediaItems(current => {
      const altByUrl = new Map(current.map(item => [item.url, item.alt_text]));
      return urls.map(url => ({ url, alt_text: altByUrl.get(url) ?? "" }));
    });
  };
  const moveMedia = (index: number, direction: -1 | 1) => {
    const destination = index + direction;
    if (destination < 0 || destination >= selectedMediaUrls.length) return;
    const urls = [...selectedMediaUrls];
    [urls[index], urls[destination]] = [urls[destination], urls[index]];
    setSelectedMediaUrls(urls);
  };

  const submit = async (mode: "draft" | "scheduled" | "now") => {
    if (!title.trim() || !effective || (mode !== "now" && (!date || !exactTime))) return toast.error("Enter a title, platform, date and time.");
    if (!planningPost && !campaignId) return toast.error("Select a campaign.");
    setSaving(true);
    try {
      let plannedAt = "2099-01-01T00:00:00.000Z";
      if (mode !== "now") {
        const plain = Temporal.PlainDateTime.from(`${date}T${exactTime}`);
        const zoned = plain.toZonedDateTime("America/Toronto", { disambiguation: "compatible" });
        if (!zoned.toPlainDateTime().equals(plain)) throw new RangeError("Nonexistent local time.");
        const instant = zoned.toInstant();
        if (instant.epochMilliseconds <= Date.now()) return toast.error("Choose a future time.");
        plannedAt = new Date(instant.epochMilliseconds).toISOString();
      }
      const post = { title: title.trim(), channel: effective.channel, caption: effective.caption, media_items: effective.media_items,
        hashtags: effective.hashtags.split(",").map(item => item.trim().replace(/^#/, "")).filter(Boolean),
        planned_at: plannedAt, origin: planningPost?.source ? "customized" as const : "manual" as const,
        source: planningPost?.source ?? null };
      if (planningPost && onSavePlanningPost) {
        onSavePlanningPost({ ...planningPost, ...post });
      } else if (delivery) {
        const payload = { ...post, id: delivery.id, version: delivery.version, approve: mode !== "draft", post_now: mode === "now" };
        const serialized = JSON.stringify(payload);
        if (request.current?.payload !== serialized) request.current = { payload: serialized, id: crypto.randomUUID() };
        const result = await saveExactSocialPost({ ...payload, request_id: request.current.id });
        if (!result?.data?.data || result.data.error) throw new Error(result?.data?.error || result?.serverError || "Unable to save the post.");
        onUpdated?.(result.data.data.post);
        if (mode === "now") {
          const saved = result.data.data.post;
          if (saved.status === "sent") toast.success("Post published.");
          else if (saved.status === "failed") toast.error(providerError(saved) || "The provider could not publish the post; review its status.");
          else toast.success(result.data.data.adjusted ? `Post scheduled at ${formatInTimeZone(saved.scheduled_at!, "America/Toronto", "MMM d, h:mm a")} due to a conflict.` : result.data.data.attempted ? "Post submitted to the provider." : "Post queued; delivery is unavailable or the channel is busy.");
        } else toast.success(result.data.data.adjusted ? `Post moved to ${formatInTimeZone((result.data.data.post.scheduled_at ?? result.data.data.post.planned_at)!, "America/Toronto", "MMM d, h:mm a")} due to a conflict.` : mode === "scheduled" ? "Post approved and scheduled." : result.data.data.post.status === "proposed" ? "Changes saved for approval." : "Draft saved; approval removed.");
      } else {
        const payload = { ...post, campaign_id: campaignId, approve: mode !== "draft", post_now: mode === "now", cancellation_request_id: cancellationRequestId ?? null };
        const serialized = JSON.stringify(payload);
        if (request.current?.payload !== serialized) request.current = { payload: serialized, id: crypto.randomUUID() };
        const result = await createExactSocialPost({ ...payload, request_id: request.current.id });
        if (!result?.data?.data || result.data.error) throw new Error(result?.data?.error || result?.serverError || "Unable to create the post.");
        onCreated?.([result.data.data.post]);
        if (mode === "now") {
          const saved = result.data.data.post;
          if (saved.status === "sent") toast.success("Post published.");
          else if (saved.status === "failed") toast.error(providerError(saved) || "The provider could not publish the post; review its status.");
          else toast.success(result.data.data.adjusted ? `Post scheduled at ${formatInTimeZone(saved.scheduled_at!, "America/Toronto", "MMM d, h:mm a")} due to a conflict.` : result.data.data.attempted ? "Post submitted to the provider." : "Post queued; delivery is unavailable or the channel is busy.");
        } else toast.success(result.data.data.adjusted ? `Post scheduled at ${formatInTimeZone(result.data.data.post.scheduled_at!, "America/Toronto", "MMM d, h:mm a")} due to a conflict.` : mode === "scheduled" ? "Post approved and scheduled." : "Draft saved.");
      }
      onClose();
    } catch (error) {
      toast.error(error instanceof RangeError ? "That local time does not exist in Toronto. Choose another time." : error instanceof Error ? error.message : "Unable to save the post.");
    } finally { setSaving(false); }
  };
  const remove = async () => {
    if (!delivery) return;
    if (!window.confirm("Remove this post from the campaign calendar?")) return;
    setSaving(true);
    const result = await deleteSocialPost({ id: delivery.id });
    setSaving(false);
    if (!result?.data || result.data.error) return toast.error(result?.data?.error || result?.serverError || "Unable to save post.");
    onDeleted?.(delivery.id); onClose(); toast.success("Post removed from the calendar.");
  };
  const reconcile = async (outcome: "sent" | "draft") => {
    if (!delivery) return;
    if (evidence.trim().length < 5) return toast.error("Describe how you confirmed the provider outcome.");
    if (!confirm(outcome === "sent" ? "Mark this post as already sent? Check the provider first." : "Confirm this post was not sent? You can then choose a new schedule.")) return;
    setSaving(true);
    try {
      const result = await reconcileSocialPost({ id: delivery.id, version: delivery.version, outcome, evidence });
      if (!result?.data || result.data.error) throw new Error(result?.data?.error || result?.serverError || "Unable to reconcile the post.");
      if (result.data.data) onUpdated?.(result.data.data);
      toast.success(!result.data.data ? "Outcome recorded. Reload the calendar to see the result." : outcome === "sent" ? "Post marked as sent." : "Post returned to draft. Choose a new time and approve it.");
      onClose();
    } catch (error) { toast.error(error instanceof Error ? error.message : "Unable to reconcile the post."); }
    finally { setSaving(false); }
  };
  const pendingEditorLock = Boolean(delivery && !canPublish && (delivery.approval_handoff?.status === "pending" || (delivery.status === "proposed" && delivery.campaign_status === "draft")));
  const relinkRequired = delivery?.status === "failed" && !delivery.reconciliation_required &&
    delivery.channel === "whatsapp" && delivery.provider_error === WHATSAPP_RELINK_REQUIRED;
  const locked = Boolean(delivery && (relinkRequired || pendingEditorLock || delivery.reconciliation_required || ["due", "processing", "provider_processing", "sent", "skipped", "cancelled"].includes(delivery.status) || delivery.provider_processing_started_at || (delivery.status === "failed" && (delivery.retryable || delivery.next_attempt_at || delivery.external_id))));
  const resumeAfterRelink = async () => {
    if (!delivery || !window.confirm("Has the recorded publisher relinked WhatsApp and confirmed it is connected? This post will be queued for delivery.")) return;
    setSaving(true);
    try {
      const result = await resumeWhatsAppPost({ id: delivery.id, version: delivery.version });
      if (!result?.data || result.data.error) throw new Error(result?.data?.error || result?.serverError || "Unable to resume this post.");
      if (result.data.data) onUpdated?.(result.data.data);
      toast.success(result.data.statusText);
      onClose();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Unable to resume this post.");
    } finally {
      setSaving(false);
    }
  };

  return ( <div className="fixed inset-0 z-50 grid place-items-center bg-black/45 p-4" role="presentation" onMouseDown={(event) => event.target === event.currentTarget && closeEditor()}>
      <section ref={overlayRef} role="dialog" aria-modal="true" aria-labelledby="manual-post-title" tabIndex={-1} className="max-h-[92dvh] w-full max-w-3xl overflow-y-auto rounded-2xl bg-surface p-6 shadow-xl outline-none">
        <div className="mb-5 flex items-center justify-between"><div><h2 id="manual-post-title" className="text-xl font-semibold text-ink">{cancellationRequestId ? "Cancellation post" : delivery ? "Edit campaign post" : "New campaign post"}</h2><p className="text-sm text-muted">Required fields depend on the selected platform.</p></div><button type="button" onClick={closeEditor} className="px-3 py-2 text-sm text-muted">Close</button></div>
        {locked && !relinkRequired && <p role="status" className="mb-3 text-sm text-amber-700">{pendingEditorLock ? "This post is awaiting approval. A publisher can request revisions to return it to draft." : "This post cannot be edited while publication, retry, or provider reconciliation is pending, or after completion."}</p>}
        {!canEdit && !locked && <p role="status" className="mb-3 text-sm text-muted">You have read-only access to this post.</p>}
        {delivery?.needs_review && <p className="mb-4 rounded-xl border border-amber-300 bg-amber-50 p-3 text-sm text-amber-800">{delivery.review_reason ?? "Review this post's content and date before publishing."}</p>}
        {delivery && <p className="mb-3 text-sm font-semibold">Status: {postStatusLabel(delivery.status)}</p>}
        {delivery?.approval_handoff?.status === "pending" && <p className="mb-3 text-sm text-amber-800">Awaiting approval · the proposed time is reserved.</p>}
        {requestingRevisions && <div className="mb-4 rounded-xl border border-amber-300 p-3"><label className="block text-sm font-semibold">What needs to change?<textarea value={revisionMessage} onChange={event => setRevisionMessage(event.target.value)} maxLength={2000} className="mt-1 min-h-24 w-full rounded-xl border border-line p-2 font-normal" /></label><div className="mt-2 flex gap-3"><button type="button" onClick={() => setRequestingRevisions(false)}>Cancel</button><button type="button" disabled={saving || !revisionMessage.trim()} onClick={() => handoff(true)} className="rounded-lg bg-teal px-3 py-2 text-sm text-white disabled:opacity-50">Send request</button></div></div>}
        {delivery?.reconciliation_required && canPublish && <div className="mb-4 space-y-2 rounded-xl border border-amber-300 bg-amber-50 p-3 text-sm">
          <p>Check {delivery.channel === "whatsapp" ? "WhatsApp" : "the provider"} before deciding whether the post was sent. The record will not retry automatically. Do not include personal information in the evidence note.</p>
          <label className="block font-semibold">Evidence checked<textarea value={evidence} onChange={(event) => setEvidence(event.target.value)} maxLength={500} className="mt-1 block w-full rounded-lg border border-line bg-white p-2 font-normal" /></label>
          <div className="flex flex-wrap gap-2"><button type="button" disabled={saving} onClick={() => reconcile("sent")} className="rounded-lg border border-teal px-3 py-2 font-semibold">Mark as sent</button><button type="button" disabled={saving} onClick={() => reconcile("draft")} className="rounded-lg border border-teal px-3 py-2 font-semibold">Confirmed not sent: reschedule</button></div>
        </div>}
        {relinkRequired && <div className="mb-4 space-y-2 rounded-xl border border-amber-300 bg-amber-50 p-3 text-sm">
          <p className="font-semibold">{WHATSAPP_RELINK_MESSAGE}</p>
          <p className="break-all text-xs">Recorded publisher ID {delivery.publisher_user_id}</p>
          {canPublish && <button type="button" disabled={saving} onClick={resumeAfterRelink} className="rounded-lg border border-teal px-3 py-2 font-semibold">Resume after relinking</button>}
        </div>}
        {delivery?.status === "failed" && !relinkRequired && <div className="mb-4 rounded-xl border border-red-200 bg-red-50 p-3 text-sm text-red-800"><p className="font-semibold">{delivery.retryable ? delivery.attempt_count === 0 ? "Queued for delivery" : `Retry pending after attempt ${delivery.attempt_count} of 3` : "Manual intervention required"}</p>{delivery.provider_error && <p className="mt-1 text-xs">{delivery.provider_error}</p>}{!delivery.retryable && !delivery.reconciliation_required && canPublish && <p className="mt-1 text-xs">Correct the content or configuration, then schedule the post again to start a fresh attempt cycle.</p>}</div>}
        <fieldset disabled={locked || saving || !canEdit} onChange={() => setDirty(true)} className="grid gap-4 disabled:opacity-75 md:grid-cols-2">
          {!planningPost && <label className="flex flex-col gap-1 text-sm font-medium text-ink">Campaign<select value={campaignId} disabled={Boolean(delivery)} onChange={(event) => setCampaignId(event.target.value)} className="rounded-xl border border-line bg-white px-3 py-2 font-normal">{delivery && <option value={delivery.campaign_id}>{delivery.campaign_name}</option>}<option value="">Select campaign</option>{activeCampaigns.map((campaign) => <option key={campaign.id} value={campaign.id}>{campaign.name}</option>)}</select></label>}
          <label className="flex flex-col gap-1 text-sm font-medium text-ink">Internal title<input value={title} onChange={(event) => setTitle(event.target.value)} className="rounded-xl border border-line bg-white px-3 py-2 font-normal" /></label>
           <label className="flex flex-col gap-1 text-sm font-medium text-ink md:col-span-2">Platform and format<select value={selectedChannel} onChange={(event) => selectChannel(event.target.value as SocialPostChannel | "")} className="rounded-xl border border-line bg-white px-3 py-2 font-normal"><option value="">Select one platform</option><option value="instagram_feed">Instagram Feed</option><option value="instagram_story">Instagram Story</option><option value="instagram_reel">Instagram Reel</option><option value="whatsapp">WhatsApp</option><option value="tiktok_reel">TikTok Reel</option></select></label>
          {selectedChannel !== "instagram_story" && <label className="flex flex-col gap-1 text-sm font-medium text-ink md:col-span-2">
            {selectedChannel === "whatsapp" ? "Message" : "Caption"}{" "}
            <span className="font-normal text-red-600">Required to schedule</span>
            <textarea value={sharedCaption} onChange={(event) => setSharedCaption(event.target.value)} rows={3} maxLength={2200} className="rounded-xl border border-line bg-white px-3 py-2 font-normal" />
            <span className="text-xs font-normal text-muted">{publishedTextLength} / 2,200 characters{selectedChannel === "instagram_feed" || selectedChannel === "instagram_reel" ? " including hashtags" : ""}</span>
          </label>}
          <div className="flex flex-col gap-2 text-sm font-medium text-ink md:col-span-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                Media{" "}
                <span className="font-normal text-muted">{selectedChannel === "instagram_feed" ? "Up to 10 finished 4:5 JPEGs (1080 × 1350); the first is the carousel cover." : selectedChannel === "instagram_story" ? "One 9:16 JPEG (1080 × 1920). You can create one from a 4:5 poster in the media picker." : selectedChannel === "instagram_reel" ? "One MP4 video. 3 seconds–15 minutes; 9:16 recommended." : selectedChannel === "whatsapp" ? "Optional: one JPEG poster. No aspect ratio requirement. Put links directly in your message." : "Required to schedule except WhatsApp"}</span>
              </div>
              {canEdit && <button type="button" disabled={!selectedChannel} onClick={() => setMediaPickerOpen(true)} className="rounded-lg border border-teal px-3 py-2 text-xs font-semibold text-teal disabled:opacity-40">Choose from Storage</button>}
            </div>
            {selectedMediaUrls.length ? <div className="space-y-2">{selectedMediaUrls.map((url, index) => <div key={`${url}-${index}`} className="flex items-center gap-3 rounded-xl border border-line bg-canvas p-2"><div className="relative h-14 w-14 shrink-0 overflow-hidden rounded-lg">{isVideoUrl(url) ? <video src={url} muted preload="metadata" className="h-full w-full object-cover" /> : <Image src={url} alt="" fill sizes="56px" className="object-cover" />}</div><p className="min-w-0 flex-1 truncate text-xs font-normal text-muted">{url.split("/").at(-1)}</p>{selectedChannel === "instagram_feed" && <div className="flex gap-1"><button type="button" disabled={index === 0} onClick={() => moveMedia(index, -1)} className="rounded border border-line px-2 py-1 disabled:opacity-30" aria-label="Move image earlier">↑</button><button type="button" disabled={index === selectedMediaUrls.length - 1} onClick={() => moveMedia(index, 1)} className="rounded border border-line px-2 py-1 disabled:opacity-30" aria-label="Move image later">↓</button></div>}<button type="button" onClick={() => setSelectedMediaUrls(selectedMediaUrls.filter((_, itemIndex) => itemIndex !== index))} className="rounded border border-red-200 px-2 py-1 text-xs text-red-700">Remove</button></div>)}</div> : <p className="rounded-xl border border-dashed border-line p-4 text-center text-xs font-normal text-muted">No media selected.</p>}
          </div>
          {selectedChannel === "instagram_feed" && (<label className="flex flex-col gap-1 text-sm font-medium text-ink md:col-span-2">
                Image alt text{" "}
                <span className="font-normal text-red-600">Required to schedule; one line per image</span>
                <textarea
                  value={mediaItems.map(item => item.alt_text).join("\n")}
                  onChange={(event) => {
                    const lines = event.target.value.split(/\r?\n/);
                    setMediaItems(current => current.map((item, index) => ({ ...item, alt_text: lines[index] ?? "" })));
                  }} rows={4} className="rounded-xl border border-line bg-white px-3 py-2 font-normal" placeholder="Description for image 1\nDescription for image 2"
                />
              </label>
            )}

          <label className="flex flex-col gap-1 text-sm font-medium text-ink">Date<input type="date" value={date} onChange={(event) => setDate(event.target.value)} className="rounded-xl border border-line bg-white px-3 py-2 font-normal" /></label>
          <label className="flex flex-col gap-1 text-sm font-medium text-ink">
            Time (Toronto){" "}
            <input type="time" value={exactTime} onChange={event => setExactTime(event.target.value)} className="rounded-xl border border-line bg-white px-3 py-2 font-normal" />
          </label>
        </fieldset>
        {postDraft && postDraft.channel !== "whatsapp" && postDraft.channel !== "instagram_story" && <fieldset disabled={locked || saving || !canEdit} onChange={() => setDirty(true)} className="mt-5 grid gap-3 rounded-xl border border-line p-4 disabled:opacity-75 md:grid-cols-2"><legend className="px-1 text-sm font-semibold text-ink">Optional platform details</legend><label className="flex flex-col gap-1 text-xs font-semibold text-muted">Hashtags<input value={postDraft.hashtags} onChange={(event) => updatePostDraft( { hashtags: event.target.value })} placeholder="community, event" className="rounded-lg border border-line px-3 py-2 font-normal text-ink" /></label></fieldset>}
        {delivery &&
          canEdit &&
          onCopied &&
          !["archived", "completed"].includes(delivery.campaign_status) && (
            <div className="mt-5 rounded-xl border border-line p-4">
              <button
                type="button"
                disabled={saving || !effective}
                onClick={() => setCopying(true)}
                className="rounded-xl border border-teal px-4 py-2 text-sm font-semibold text-teal-dark disabled:opacity-50"
              >
                Copy post details
              </button>
              <p className="mt-2 text-xs text-muted">
                Choose fields and other posts in this campaign. Copying uses the
                current form values and does not save changes to this source
                post.
              </p>
            </div>
          )}
        {delivery?.status === "scheduled" && <p className="mt-4 text-xs text-amber-700">Saving as a draft stops scheduled publication until a publisher approves it again.</p>}
        {!campaignCanSchedule && campaignId && <p className="mt-4 text-xs text-amber-700">Activate this campaign before scheduling its posts.</p>}
        {canPublish && selectedChannel === "whatsapp" && (
          <p className="mt-4 text-xs text-muted">
            Approving records you as the publisher and sends from your paired WhatsApp account.
          </p>
        )}
        <div className="mt-6 flex flex-wrap justify-between gap-2">
          <div>{delivery && canDelete && !locked && <button type="button" disabled={saving} onClick={remove} className="rounded-xl border border-red-300 px-4 py-2 text-sm font-semibold text-red-700">Delete post</button>}</div>
          <div className="flex gap-2">
            {delivery?.approval_handoff?.status === "pending" && canPublish && !locked && <button type="button" disabled={saving || dirty} title={dirty ? "Save your changes before requesting revisions." : undefined} onClick={() => setRequestingRevisions(true)} className="rounded-xl border border-line px-4 py-2 text-sm font-semibold disabled:opacity-50">Request revisions</button>}
            {canEdit && !locked && (
              <>
                {delivery && delivery.status === "draft" && delivery.campaign_status === "active" && <button type="button" disabled={saving || dirty} onClick={() => handoff(false)} title={dirty ? "Save your changes before submitting." : undefined} className="rounded-xl border border-teal px-4 py-2 text-sm font-semibold text-teal disabled:opacity-50">Submit for approval</button>}
                {!cancellationAction && <button type="button" disabled={saving} onClick={() => submit("draft")} className="rounded-xl border border-line px-4 py-2 text-sm font-semibold text-ink disabled:opacity-50">{planningPost ? "Save post" : "Save as Draft"}</button>}
                {!planningPost && canPublish && cancellationAction !== "now" && ( <button type="button" disabled={saving || !campaignCanSchedule} onClick={() => submit("scheduled")} className="rounded-xl bg-teal px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">
                    { selectedChannel === "whatsapp" ? "Save & Approve as me" : "Save & Approve"}
                  </button>
                )}
                {!planningPost && canPublish && cancellationAction !== "schedule" && <button type="button" disabled={saving || !campaignCanSchedule} onClick={() => submit("now")} className="rounded-xl border border-teal px-4 py-2 text-sm font-semibold text-teal disabled:opacity-50">Approve and post now</button>}
              </>
            )}
          </div>
        </div>
      </section>
      {copying && delivery && effective && onCopied && (
        <CopyPostDetailsModal
          source={delivery}
          details={{
            caption: effective.caption,
            media_items: effective.media_items,
            hashtags: effective.hashtags
              .split(",")
              .map((item) => item.trim().replace(/^#/, ""))
              .filter(Boolean),
          }}
          canPublish={canPublish}
          onClose={() => setCopying(false)}
          onCopied={(posts) => {
            setCopying(false);
            onCopied(posts);
            toast.success("Details applied to selected posts.");
          }}
        />
      )}
      {mediaPickerOpen && (
        <StorageMediaPicker
          context="social" selectedUrls={selectedMediaUrls} maximum={selectedChannel === "instagram_feed" ? 10 : 1} mediaKind={mediaKindFor(selectedChannel as SocialPostChannel)}
          whatsappPoster={selectedChannel === "whatsapp"} instagramPortrait={selectedChannel === "instagram_feed"} instagramStory={selectedChannel === "instagram_story"} onChange={urls => { setDirty(true); setSelectedMediaUrls(urls); }} onClose={() => setMediaPickerOpen(false)}
        />
      )}
    </div>
  );
}
