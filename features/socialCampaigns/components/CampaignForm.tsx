"use client";

import PlatformDefaultFields from "./PlatformDefaultFields";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import toast from "react-hot-toast";
import { createApprovedCampaignPlan, createCampaignAndPostNow, createCampaignDraftPlan, createSubmittedCampaignPlan, getSocialEventRevision, previewCampaignBoundary, previewNewCampaignPlan } from "@/actions/socialCampaigns";
import { CreateCampaignPlanZod, UpdateSocialPostZod } from "@/app/schemas/socialCampaigns";
import type {
  AdminUserOption,
  CampaignEventOption,
  SocialCampaign,
  SocialPostChannel,
  PlatformDefaults,
} from "@/app/schemas/socialCampaigns";
import { CHANNELS } from "../lib/channels";
import ManualPostModal, { type PlanningPost } from "./ManualPostModal";
import { defaultForChannel } from "../lib/platformDefaults";
import { useNavigationGuard } from "@/features/navigation/UnsavedChangesProvider";

export function CampaignForm({
  events,
  adminUsers,
  onCreated,
  onCancel,
  canPublish,
}: Readonly<{
  events: CampaignEventOption[];
  adminUsers: AdminUserOption[];
  onCreated: (campaign: SocialCampaign) => void;
  onCancel: () => void;
  canPublish: boolean;
}>) {
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [eventId, setEventId] = useState("");
  const [startsOn, setStartsOn] = useState("");
  const [endsOn, setEndsOn] = useState("");
  const [assignee, setAssignee] = useState("");
  const [channels, setChannels] = useState<SocialPostChannel[]>([]);
  const [defaults, setDefaults] = useState<PlatformDefaults>();
  const defaultsCustomized = useRef(false);
  const changeDefaults = useCallback((value: PlatformDefaults, initialized?: boolean) => {
    if (!initialized) defaultsCustomized.current = true;
    setDefaults(value);
  }, []);
  const [defaultsReady, setDefaultsReady] = useState(false);
  const [saving, setSaving] = useState(false);
  const guard = useNavigationGuard();
  const register = guard?.register;
  type Preview = NonNullable<NonNullable<Awaited<ReturnType<typeof previewNewCampaignPlan>>>["data"]>["data"];
  const [preview, setPreview] = useState<Preview | null>(null);
  const [previewFor, setPreviewFor] = useState("");
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState("");
  const [eventRefresh, setEventRefresh] = useState(0);
  const [boundary, setBoundary] = useState<{ eventId: string; endsAt: string | null; hasEligibleOccurrences: boolean } | null>(null);
  const [boundaryError, setBoundaryError] = useState("");
  const [manualPosts, setManualPosts] = useState<PlanningPost[]>([]);
  const [overrides, setOverrides] = useState<Record<string, PlanningPost>>({});
  const [removed, setRemoved] = useState<Record<string, NonNullable<PlanningPost["source"]> & { channel: SocialPostChannel }>>({});
  const [editingPost, setEditingPost] = useState<PlanningPost | null>(null);
  const [showPosts, setShowPosts] = useState(false);
  const [suppressedLimit, setSuppressedLimit] = useState(50);
  const request = useRef<{ payload: string; id: string } | null>(null);
  const nowRequest = useRef<{ payload: string; ids: Record<string, string> } | null>(null);
  const channelKey = [...channels].sort().join(",");
  const dirty = Boolean(name || description || eventId || startsOn || endsOn || assignee || channels.length || manualPosts.length || Object.keys(overrides).length || Object.keys(removed).length);
  useEffect(() => {
    register?.("social-campaign-plan", { dirty, busy: saving, discard: () => {} });
    return () => register?.("social-campaign-plan", null);
  }, [register, dirty, saving]);
  useEffect(() => {
    if (!eventId) return;
    let cancelled = false;
    previewCampaignBoundary({ event_id: Number(eventId) }).then(result => {
      if (cancelled) return;
      if (result?.data?.data) { setBoundary({ eventId, ...result.data.data }); setBoundaryError(""); }
      else { setBoundary(null); setBoundaryError(result?.data?.error || result?.serverError || "Unable to calculate the event boundary."); }
    }).catch(() => { if (!cancelled) { setBoundary(null); setBoundaryError("Unable to calculate the event boundary."); } });
    return () => { cancelled = true; };
  }, [eventId, eventRefresh]);
  useEffect(() => {
    let cancelled = false;
    const timer = setTimeout(() => {
      setPreview(null);
      setPreviewError("");
      if (!eventId || !channelKey) { setPreviewLoading(false); return; }
      setPreviewLoading(true);
      previewNewCampaignPlan({ event_id: Number(eventId), channels: channelKey.split(",") as SocialPostChannel[], horizon_days: 28 })
        .then(result => {
          if (cancelled) return;
          if (result?.data?.data) { setPreview(result.data.data); setPreviewFor(`${eventId}:${channelKey}`); }
          else setPreviewError(result?.data?.error || result?.serverError || "Unable to calculate the preview.");
        })
        .catch(() => { if (!cancelled) setPreviewError("Unable to calculate the preview."); })
        .finally(() => { if (!cancelled) setPreviewLoading(false); });
    }, 250);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [eventId, channelKey, eventRefresh]);
  useEffect(() => {
    if (!eventId || !preview || previewFor !== `${eventId}:${channelKey}`) return;
    let cancelled = false;
    let pending = false;
    const check = async () => {
      if (pending || document.visibilityState !== "visible") return;
      pending = true;
      try {
        const result = await getSocialEventRevision({ event_id: Number(eventId) });
        if (!cancelled && result?.data?.data && (result.data.data.version !== preview.event.version || result.data.data.today !== preview.startsOn)) { setBoundary(null); setEventRefresh(value => value + 1); }
        else if (!cancelled && (!result?.data?.data || result.data.error)) setPreviewError("Unable to check for event changes. Saving will recheck the event.");
      } catch {
        if (!cancelled) setPreviewError("Unable to check for event changes. Saving will recheck the event.");
      } finally { pending = false; }
    };
    const timer = setInterval(() => { void check(); }, 30000);
    window.addEventListener("focus", check);
    return () => { cancelled = true; clearInterval(timer); window.removeEventListener("focus", check); };
  }, [eventId, channelKey, preview, previewFor]);
  const availableEvents = events;
  const selectedEvent = availableEvents.find(
    (event) => String(event.id) === eventId,
  );
  const automaticPosts = useMemo<PlanningPost[]>(() => {
    if (!preview || previewFor !== `${eventId}:${channelKey}`) return [];
    return [...preview.posts, ...preview.unresolved].flatMap(post => {
      const source = preview.sources.find(item => item.id === post.occurrenceId);
      if (!source) return [];
      const key = `${source.scheduleId}:${source.sourceDate}:${post.days}:${post.channel}`;
      if (removed[key]) return [];
      if (overrides[key]) return [overrides[key]];
      const content = defaultForChannel(defaults ?? {}, post.channel);
      const poster = content?.poster;
      return [{ key, title: `${post.days}-day reminder: ${preview.event.title}`.slice(0, 120), channel: post.channel,
        caption: post.channel === "instagram_story" ? "" : content?.message ?? "", media_items: poster ? [poster] : [], hashtags: [],
        planned_at: post.scheduledAt, origin: "automatic", source: { schedule_id: source.scheduleId, source_date: source.sourceDate, occurrence_at: post.occurrenceAt,
          milestone: post.days as NonNullable<PlanningPost["source"]>["milestone"] } }];
    });
  }, [preview, previewFor, eventId, channelKey, defaults, removed, overrides]);
  const posts = [...automaticPosts, ...Object.values(overrides).filter(post => !automaticPosts.some(item => item.key === post.key) && !removed[post.key]), ...manualPosts];
  const unresolvedKeys = new Set((preview?.unresolved ?? []).flatMap(post => {
    const source = preview?.sources.find(item => item.id === post.occurrenceId);
    return source ? [`${source.scheduleId}:${source.sourceDate}:${post.days}:${post.channel}`] : [];
  }));
  const unresolvedCount = [...unresolvedKeys].filter(key => !removed[key] && !overrides[key]).length;
  const validScheduleIds = new Set(preview?.scheduleVersions.map(item => item[0]) ?? []);
  const validSources = new Map(preview?.sources.map(item => [`${item.scheduleId}:${item.sourceDate}`, item.startAt]) ?? []);
  const invalidSource = (post: PlanningPost) => Boolean(post.source && (!eventId || !validScheduleIds.has(post.source.schedule_id)
    || Date.parse(validSources.get(`${post.source.schedule_id}:${post.source.source_date}`) ?? "") !== Date.parse(post.source.occurrence_at)));
  const invalidOverrides = posts.some(invalidSource);

  const toggleChannel = (channel: SocialPostChannel) =>
    setChannels((current) =>
      current.includes(channel)
        ? current.filter((item) => item !== channel)
        : [...current, channel],
    );

  const submit = async (mode: "draft" | "request" | "schedule" | "now") => {
    setSaving(true);
    try {
      const input = {
        name,
        description,
        event_id: eventId ? Number(eventId) : null,
        starts_on: eventId ? null : startsOn || null,
        ends_on: eventId ? null : endsOn || null,
        default_channels: channels,
        platform_defaults: defaults,
        default_assigned_to: assignee || null,
        launch_occurrence_at: null,
      };
      const payload = { campaign: input, posts: posts.map(post => ({ title: post.title, channel: post.channel, caption: post.caption, media_items: post.media_items, hashtags: post.hashtags, planned_at: post.planned_at, origin: post.origin, source: post.source })),
        event_version: eventId ? preview?.event.version ?? null : null,
        schedule_versions: eventId ? preview?.scheduleVersions ?? [] : [],
        suppressed: [...Object.values(removed), ...Object.values(overrides).flatMap(post => {
          if (!post.source) return [];
          const originalChannel = post.key.split(":").at(-1) as SocialPostChannel;
          return originalChannel === post.channel ? [] : [{ ...post.source, channel: originalChannel }];
        })].filter(item => validScheduleIds.has(item.schedule_id)).map(item => ({ schedule_id: item.schedule_id, source_date: item.source_date, milestone: item.milestone, channel: item.channel })) };
      const serialized = JSON.stringify(payload);
      if (request.current?.payload !== serialized) request.current = { payload: serialized, id: crypto.randomUUID() };
      const validation = CreateCampaignPlanZod.safeParse({ ...payload, request_id: request.current.id });
      if (!validation.success) return toast.error(validation.error.issues[0].message);
      if (mode === "now") {
        const nowPosts = CHANNELS.filter(channel => channels.includes(channel.value)).map(channel => {
          const content = defaultForChannel(defaults ?? {}, channel.value);
          return { title: `${name.trim()} update`.slice(0, 120), channel: channel.value,
            caption: channel.value === "instagram_story" ? "" : content?.message ?? "", media_items: content?.poster ? [content.poster] : [],
            hashtags: [], planned_at: "2099-01-01T00:00:00.000Z", origin: "manual" as const, source: null };
        });
        const nowKey = JSON.stringify(nowPosts);
        if (nowRequest.current?.payload !== nowKey) nowRequest.current = { payload: nowKey, ids: Object.fromEntries(nowPosts.map(post => [post.channel, crypto.randomUUID()])) };
        const result = await createCampaignAndPostNow({ ...validation.data, now_posts: nowPosts.map(post => ({ ...post, request_id: nowRequest.current!.ids[post.channel] })) });
        if (result?.data?.error) return toast.error(result.data.error);
        if (!result?.data?.data) return toast.error(result?.serverError || "Could not approve and post now.");
        const { campaign, queued, failed, adjusted } = result.data.data;
        if (failed) toast.error(`${failed} immediate post${failed === 1 ? " needs" : "s need"} attention. Check the campaign.`);
        else if (queued || adjusted) toast.success(`Campaign approved. ${queued} immediate post${queued === 1 ? " is" : "s are"} queued; check the final times.`);
        else toast.success("Campaign approved and immediate posts submitted.");
        onCreated(campaign);
      } else if (mode === "schedule") {
        const result = await createApprovedCampaignPlan(validation.data);
        if (result?.data?.error) return toast.error(result.data.error);
        if (!result?.data?.data) return toast.error(result?.serverError || "Could not approve campaign.");
        const adjusted = result.data.data.adjusted;
        toast.success(adjusted ? `Campaign approved; ${adjusted} post${adjusted === 1 ? " was" : "s were"} moved to an available time.` : "Campaign approved and scheduled.");
        onCreated(result.data.data.campaign);
      } else if (mode === "request") {
        const result = await createSubmittedCampaignPlan(validation.data);
        if (result?.data?.error) return toast.error(result.data.error);
        if (!result?.data?.data) return toast.error(result?.serverError || "Could not request approval.");
        const { campaign, adjusted } = result.data.data;
        toast.success(adjusted ? `Approval requested; ${adjusted} post time(s) moved to avoid conflicts.` : "Campaign saved and sent for approval.");
        onCreated(campaign);
      } else {
        const result = await createCampaignDraftPlan(validation.data);
        if (result?.data?.error) return toast.error(result.data.error);
        if (!result?.data?.data) return toast.error(result?.serverError || "Could not save campaign.");
        toast.success("Campaign draft saved.");
        onCreated(result.data.data);
      }
    } catch {
      toast.error("Could not create campaign. Your edits are retained.");
    } finally {
      setSaving(false);
    }
  };

  const commonBlockReason = saving ? "Saving your campaign…" : !name.trim() ? "Add a campaign name." : !posts.length ? "Add at least one post." :
    invalidOverrides ? "Resolve the changed occurrence before saving." : eventId && !channelKey ? "Select at least one platform to preview the event." :
    eventId && (previewLoading || !preview || previewFor !== `${eventId}:${channelKey}`) ? "Wait for the event preview or retry it above." :
    !defaultsReady ? "Wait for the platform defaults to load." : "";
  const approvalBlockReason = commonBlockReason || (unresolvedCount ? "Edit or remove posts with unresolved time conflicts." : "");

  return (
    <section className="rounded-2xl border border-line bg-surface p-5 shadow-sm">
      <div className="mb-5 flex items-center justify-between">
        <div>
          <h2 id="campaign-creation-title" className="text-lg font-semibold text-ink">New campaign</h2>
          <p className="text-sm text-muted">
            Link an event or leave it standalone.
          </p>
        </div>
        <button
          type="button"
          onClick={() => { if (guard) guard.request(onCancel, ["social-campaign-plan"]); else if (!dirty || window.confirm("Discard this unsaved campaign?")) onCancel(); }}
          className="text-sm font-medium text-muted"
        >
          Cancel
        </button>
      </div>
      <div className="grid gap-4 md:grid-cols-2">
        <label className="flex flex-col gap-1 text-sm font-medium text-ink md:col-span-2">
          Campaign name
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={120}
            className="rounded-xl border border-line bg-white px-3 py-2 font-normal"
          />
        </label>
        <label className="flex flex-col gap-1 text-sm font-medium text-ink md:col-span-2">
          Objective or description
          <textarea
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            rows={3}
            maxLength={2000}
            className="rounded-xl border border-line bg-white px-3 py-2 font-normal"
          />
        </label>
        <label className="flex flex-col gap-1 text-sm font-medium text-ink md:col-span-2">
          Linked event{" "}
          <span className="font-normal text-muted">(optional)</span>
          <select
            value={eventId}
            onChange={(e) => { setEventId(e.target.value); if (!defaultsCustomized.current) { setDefaults(undefined); setDefaultsReady(false); } }}
            className="rounded-xl border border-line bg-white px-3 py-2 font-normal"
          >
            <option value="">Standalone campaign</option>
            {availableEvents.map((event) => (
              <option key={event.id} value={event.id}>
                {event.title}
                {event.publication_status !== "published"
                  ? ` · ${event.publication_status}`
                  : ""}
                {event.is_recurring ? " · recurring" : ""}
              </option>
            ))}
          </select>
          {selectedEvent?.is_recurring && <span className="text-xs font-normal text-muted">Suggestions cover recurring occurrences within the planning window.</span>}
        </label>
        <label className="flex flex-col gap-1 text-sm font-medium text-ink">
          Starts
          <input
            type="date"
            value={eventId ? preview?.startsOn ?? "" : startsOn}
            disabled={Boolean(eventId)}
            onChange={(e) => setStartsOn(e.target.value)}
            className="rounded-xl border border-line bg-white px-3 py-2 font-normal"
          />
        </label>
        {eventId ? <div className="flex flex-col gap-1 text-sm font-medium text-ink">Ends
          <output className="rounded-xl border border-line bg-canvas px-3 py-2 font-normal">{boundary?.eventId !== eventId ? boundaryError || "Calculating…" : !boundary.hasEligibleOccurrences ? "No eligible occurrences; review required" : boundary.endsAt ? new Intl.DateTimeFormat("en-CA", { timeZone: "America/Toronto", dateStyle: "medium", timeStyle: "short" }).format(new Date(boundary.endsAt)) : "Open-ended"}</output>
          {boundaryError && <button type="button" className="text-left text-xs underline" onClick={() => { setBoundaryError(""); setEventRefresh(value => value + 1); }}>Retry calculating event boundary</button>}
        </div> : <label className="flex flex-col gap-1 text-sm font-medium text-ink">Ends <span className="font-normal text-muted">(optional)</span>
          <input type="date" value={endsOn} onChange={(e) => setEndsOn(e.target.value)} className="rounded-xl border border-line bg-white px-3 py-2 font-normal" />
        </label>}
        <label className="flex flex-col gap-1 text-sm font-medium text-ink md:col-span-2">
          Default assignee
          <select
            value={assignee}
            onChange={(e) => setAssignee(e.target.value)}
            className="rounded-xl border border-line bg-white px-3 py-2 font-normal"
          >
            <option value="">Unassigned</option>
            {adminUsers.map((user) => (
              <option key={user.id} value={user.id}>
                {user.email}
              </option>
            ))}
          </select>
        </label>
        <fieldset className="md:col-span-2">
          <legend className="mb-2 text-sm font-medium text-ink">
            Default platforms
          </legend>
          <div className="flex flex-wrap gap-2">
            {CHANNELS.map((channel) => (
              <button
                key={channel.value}
                type="button"
                onClick={() => toggleChannel(channel.value)}
                className={`rounded-full border px-3 py-1.5 text-xs font-semibold ${channels.includes(channel.value) ? "border-teal bg-teal-soft text-teal-dark" : "border-line text-muted"}`}
              >
                {channel.label}
              </button>
            ))}
          </div>
        </fieldset>
        <PlatformDefaultFields value={defaults} eventId={eventId ? Number(eventId) : null} channels={channels} onChange={changeDefaults} onReady={setDefaultsReady} />
      </div>
      <section className="mt-5 rounded-xl border border-line p-4" aria-label="Posting schedule preview">
        <h3 className="font-semibold text-ink">Posting schedule preview</h3>
        <p className="mt-1 text-sm text-muted">Times use Toronto time. Edit a post or add your own before saving the draft.</p>
        {eventId && !channelKey && <p className="mt-2 text-sm text-muted">Select at least one platform to calculate suggestions.</p>}
        {previewLoading && <p className="mt-2 text-sm" role="status">Calculating suggestions…</p>}
        {previewError && <p className="mt-2 text-sm text-red-700" role="alert">{previewError} <button type="button" className="font-semibold underline" onClick={() => setEventRefresh(value => value + 1)}>Retry preview</button></p>}
        {invalidOverrides && <p className="mt-2 text-sm text-red-700" role="alert">A customized suggestion has a changed or unavailable occurrence. Convert it to a manual post or remove it before saving.</p>}
        {channelKey && preview && previewFor === `${eventId}:${channelKey}` && <>
          <p className="mt-2 text-xs text-muted">Toronto time · through {preview.through}. {preview.suppressedCount} overlapping reminders suppressed; {unresolvedCount} time conflicts require review.</p>
          {preview.suppressed.length > 0 && <details className="mt-2 text-xs text-muted"><summary className="cursor-pointer">See suppressed recurring reminders</summary>
            <ul className="mt-2 space-y-1">{preview.suppressed.slice(0, suppressedLimit).map(post => <li key={`${post.occurrenceId}:${post.days}:${post.channel}`}>{CHANNELS.find(channel => channel.value === post.channel)?.label} · {post.date} · T−{post.days} for {new Intl.DateTimeFormat("en-CA", { timeZone: "America/Toronto", dateStyle: "medium" }).format(new Date(post.occurrenceAt))}</li>)}</ul>
            {suppressedLimit < preview.suppressed.length && <button type="button" className="mt-2 underline" onClick={() => setSuppressedLimit(limit => limit + 50)}>Show more</button>}{preview.suppressedCount > preview.suppressed.length && <p className="mt-2">Showing the first {preview.suppressed.length} suppressed reminders.</p>}</details>}
        </>}
        {posts.length ? <details open={showPosts} onToggle={event => setShowPosts(event.currentTarget.open)} className="mt-3"><summary className="cursor-pointer text-sm font-semibold">Review planned posts ({posts.length})</summary><ul className="mt-2 space-y-1 text-sm">{posts.map(post => {
          const validation = UpdateSocialPostZod.safeParse({ ...post, id: "00000000-0000-4000-8000-000000000000", version: 1, status: "scheduled", scheduled_date: "2099-01-01", time_slot: "morning" });
          return <li key={post.key} className="flex flex-wrap items-center gap-3 border-b border-line py-2">
          <span className="mr-auto">{CHANNELS.find(channel => channel.value === post.channel)?.label} · {post.source ? `T−${post.source.milestone}${overrides[post.key] ? " · customized" : ""}` : "manual"}{unresolvedKeys.has(post.key) && !overrides[post.key] && <span className="block text-xs text-red-700">Time conflict: edit this post.</span>}{!validation.success && <span className="block text-xs text-red-700">{validation.error.issues[0].message}</span>}</span>
          <time dateTime={post.planned_at}>{new Intl.DateTimeFormat("en-CA", { timeZone: "America/Toronto", dateStyle: "medium", timeStyle: "short" }).format(new Date(post.planned_at))}</time>
          <button type="button" className="underline" onClick={() => setEditingPost(post)}>Edit</button>
          {invalidSource(post) && <button type="button" className="underline" onClick={() => { if (post.source && validScheduleIds.has(post.source.schedule_id)) setRemoved(current => ({ ...current, [post.key]: { ...post.source!, channel: (post.key.split(":").at(-1) ?? post.channel) as SocialPostChannel } })); setOverrides(current => { const next = { ...current }; delete next[post.key]; return next; }); setManualPosts(current => [...current, { ...post, key: `manual:${crypto.randomUUID()}`, source: null, origin: "manual" }]); }}>Convert to manual</button>}
          <button type="button" className="text-red-700 underline" onClick={() => { if (post.source) { if (validScheduleIds.has(post.source.schedule_id)) setRemoved(current => ({ ...current, [post.key]: { ...post.source!, channel: (post.key.split(":").at(-1) ?? post.channel) as SocialPostChannel } })); setOverrides(current => { const next = { ...current }; delete next[post.key]; return next; }); } else setManualPosts(current => current.filter(item => item.key !== post.key)); }}>Remove</button>
        </li>; })}</ul></details> : <p className="mt-3 text-sm text-muted">No posts in the plan yet.</p>}
        <button type="button" className="mt-3 rounded-lg border border-teal px-3 py-2 text-sm font-semibold text-teal" onClick={() => setEditingPost({ key: `manual:${crypto.randomUUID()}`, title: "New post", channel: channels[0] ?? "whatsapp", caption: "", media_items: [], hashtags: [], planned_at: new Date(Date.now() + 3600000).toISOString(), origin: "manual", source: null })}>Add post</button>
      </section>
      {(commonBlockReason || approvalBlockReason) && <p role="status" className="mt-4 text-sm text-muted">{commonBlockReason || approvalBlockReason}</p>}
      <div className="mt-5 flex flex-wrap justify-end gap-2">
        <button
          type="button"
          disabled={Boolean(commonBlockReason)}
          onClick={() => submit("draft")}
          className="rounded-xl border border-teal px-4 py-2 text-sm font-semibold text-teal disabled:opacity-50"
        >
          {saving ? "Saving…" : "Save as draft"}
        </button>
        {!canPublish && <button type="button" onClick={() => submit("request")} disabled={Boolean(approvalBlockReason)} className="rounded-xl bg-teal px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">{saving ? "Saving…" : "Save and request approval"}</button>}
        {canPublish && <button type="button" onClick={() => submit("schedule")} disabled={Boolean(approvalBlockReason)}
          className="rounded-xl bg-teal px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">{saving ? "Saving…" : "Save and publish"}</button>}
      </div>
      {canPublish && <p className="mt-2 text-right text-xs text-muted">Save and publish approves posts for their scheduled times.</p>}
      {canPublish && <details className="mt-4 text-sm"><summary className="cursor-pointer font-semibold text-teal">Need to post an update now?</summary><p className="mt-2 text-muted">Create a separate immediate post for each selected channel. Milestone posts remain scheduled for their own times.</p><button type="button" onClick={() => submit("now")} disabled={Boolean(approvalBlockReason) || !channels.length} className="mt-2 rounded-xl border border-teal px-4 py-2 text-sm font-semibold text-teal disabled:opacity-50">Save and post now</button>{!channels.length && <p className="mt-1 text-xs text-muted">Select at least one channel to post now.</p>}</details>}
      {editingPost && <ManualPostModal initialCampaignId={null} initialDate={null} planningPost={editingPost} onSavePlanningPost={post => { if (post.source) setOverrides(current => ({ ...current, [post.key]: post })); else setManualPosts(current => [...current.filter(item => item.key !== post.key), post]); setShowPosts(true); }} onClose={() => setEditingPost(null)} />}
    </section>
  );
}
