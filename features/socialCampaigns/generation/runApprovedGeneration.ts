import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { DATABASE_PAGE_SIZE } from "@/features/events/constants";
import { UpdateSocialPostZod, type PlatformDefaults, type SocialPostChannel } from "@/app/schemas/socialCampaigns";
import { assertSocialMediaSelection } from "../lib/validateSocialMedia";
import { previewCampaignPlan } from "./previewCampaignPlan";
import { selectCandidates, type GenerationCandidate, type ExistingGenerationPost } from "./selectCandidates";
import { readEventCampaignBoundary } from "./eventBoundaries";
import { defaultForChannel } from "../lib/platformDefaults";

async function readExisting(supabase: SupabaseClient, campaignId: string, sourceDates: string[]) {
  const rows: ExistingGenerationPost[] = [];
  if (!sourceDates.length) return rows;
  for (let offset = 0; ; offset += DATABASE_PAGE_SIZE) {
    const { data, error } = await supabase.from("social_posts")
      .select("source_schedule_id,source_date,reminder_milestone,channel,status,scheduled_date,schedule_platform,source_occurrence_at,needs_review,plan_origin")
      .eq("campaign_id", campaignId).in("source_date", sourceDates).order("id").range(offset, offset + DATABASE_PAGE_SIZE - 1);
    if (error) throw new Error(error.message);
    rows.push(...(data ?? []));
    if (!data || data.length < DATABASE_PAGE_SIZE) return rows;
  }
}

async function readSuppressions(supabase: SupabaseClient, campaignId: string, sourceDates: string[], recoverable: boolean) {
  const rows: { source_schedule_id: string; source_date: string; milestone: number; channel: SocialPostChannel }[] = [];
  if (!sourceDates.length) return rows;
  for (let offset = 0; ; offset += DATABASE_PAGE_SIZE) {
    let query = supabase.from(recoverable ? "social_generation_suppressions" : "social_campaign_suppressions")
      .select("source_schedule_id,source_date,milestone,channel").eq("campaign_id", campaignId).in("source_date", sourceDates);
    if (recoverable) query = query.eq("reason", "superseded by nearer occurrence").is("resolved_at", null);
    const { data, error } = await query.order("source_schedule_id").order("source_date").order("milestone").order("channel")
      .range(offset, offset + DATABASE_PAGE_SIZE - 1);
    if (error) throw new Error(error.message);
    rows.push(...(data ?? []));
    if (!data || data.length < DATABASE_PAGE_SIZE) return rows;
  }
}

export async function validateGenerationDefault(channel: SocialPostChannel, defaults: PlatformDefaults): Promise<string | null> {
  const content = defaultForChannel(defaults, channel);
  const poster = content?.poster;
  const media = poster ? [poster] : [];
  const validation = UpdateSocialPostZod.safeParse({ id: "00000000-0000-4000-8000-000000000000", version: 1,
    title: "Generated reminder", channel, caption: channel === "instagram_story" ? "" : content?.message ?? "", media_items: media,
    hashtags: [], scheduled_date: "2099-01-01", time_slot: "morning", status: "scheduled" });
  if (!validation.success) return validation.error.issues[0].message;
  try { await assertSocialMediaSelection(channel, media); return null; }
  catch (error) { return error instanceof Error ? error.message : "Media validation failed."; }
}

async function synchronizeBoundary(supabase: SupabaseClient, campaignId: string, eventId: number, preview: Awaited<ReturnType<typeof previewCampaignPlan>>) {
  const boundary = await readEventCampaignBoundary(supabase, eventId);
  const [eventRevision, scheduleRevisions] = await Promise.all([
    supabase.from("events").select("version").eq("id", eventId).single(),
    supabase.from("event_schedules").select("id,version,cancelled").eq("event_id", eventId).order("id"),
  ]);
  if (eventRevision.error || scheduleRevisions.error) throw new Error(eventRevision.error?.message ?? scheduleRevisions.error?.message);
  const versions = (scheduleRevisions.data ?? []).map(row => [row.id, row.version, row.cancelled]);
  if (eventRevision.data.version !== preview.event.version || JSON.stringify(versions) !== JSON.stringify(preview.scheduleVersions)) throw new Error("Event changed while calculating its boundary.");
  const synchronized = await supabase.rpc("sync_social_event_boundary", { p_campaign_id: campaignId, p_event_version: preview.event.version,
    p_schedules: preview.scheduleVersions, p_ends_at: boundary.endsAt, p_has_occurrences: boundary.hasEligibleOccurrences });
  if (synchronized.error) throw new Error(synchronized.error.message);
  return Boolean(synchronized.data);
}

export async function runApprovedGeneration(supabase: SupabaseClient, campaignId: string) {
  const [campaignResult, policyResult] = await Promise.all([
    supabase.from("social_campaigns").select("id,event_id,status,generation_enabled,needs_review,generation_horizon_days").eq("id", campaignId).single(),
    supabase.from("social_generation_policies").select("event_id,revision,channels,platform_defaults,authorized").eq("campaign_id", campaignId).maybeSingle(),
  ]);
  if (campaignResult.error || policyResult.error) throw new Error(campaignResult.error?.message ?? policyResult.error?.message);
  const campaign = campaignResult.data;
  const policy = policyResult.data;
  if (!campaign?.event_id || campaign.status !== "active" || !campaign.generation_enabled || campaign.needs_review || !policy?.authorized)
    return { inserted: 0, skipped: "No active approved generation policy." };
  const preview = await previewCampaignPlan(supabase, { eventId: campaign.event_id, channels: policy.channels, horizonDays: campaign.generation_horizon_days });
  if (preview.event.publication_status !== "published") return { inserted: 0, skipped: "The linked event is not published." };
  if (!await synchronizeBoundary(supabase, campaignId, campaign.event_id, preview)) return { inserted: 0, skipped: "Event has no eligible campaign occurrences; review is required." };
  const sourceById = new Map(preview.sources.map(source => [source.id, source]));
  const candidates: (GenerationCandidate & { unresolved: boolean })[] = [...preview.posts.map(post => ({ ...post, unresolved: false })),
    ...preview.unresolved.map(post => ({ ...post, unresolved: true }))].flatMap(post => {
    const source = sourceById.get(post.occurrenceId);
    return source ? [{ source: { scheduleId: source.scheduleId, sourceDate: source.sourceDate, occurrenceAt: post.occurrenceAt },
      days: post.days, channel: post.channel, date: post.date, scheduledAt: post.scheduledAt, unresolved: post.unresolved }] : [];
  });
  const sourceDates = [...new Set(candidates.map(item => item.source.sourceDate))];
  const [existing, suppressed, pendingReviews, recoverable] = await Promise.all([
    readExisting(supabase, campaignId, sourceDates),
    readSuppressions(supabase, campaignId, sourceDates, false),
    supabase.from("social_event_schedule_reviews").select("schedule_id").eq("campaign_id", campaignId),
    readSuppressions(supabase, campaignId, sourceDates, true),
  ]);
  if (pendingReviews.error) throw new Error(pendingReviews.error.message);
  const pendingScheduleIds = new Set((pendingReviews.data ?? []).map(item => item.schedule_id));
  const selected = selectCandidates(candidates.filter(item => !pendingScheduleIds.has(item.source.scheduleId)), existing,
    suppressed.map(item => ({ ...item, schedule_id: item.source_schedule_id })),
    recoverable.map(item => ({ ...item, schedule_id: item.source_schedule_id })));
  const channels = [...new Set(selected.map(item => item.channel))];
  const validations = new Map(await Promise.all(channels.map(async channel => [channel, await validateGenerationDefault(channel, policy.platform_defaults)] as const)));
  const payload = selected.map(item => ({ schedule_id: item.source.scheduleId, source_date: item.source.sourceDate,
    occurrence_at: item.source.occurrenceAt, milestone: item.days, channel: item.channel, scheduled_at: item.scheduledAt,
    title: `${item.days}-day reminder: ${preview.event.title}`.slice(0, 120),
    valid: !item.unresolved && !validations.get(item.channel),
    error: item.unresolved ? "No valid publication time is available within the event boundary." : validations.get(item.channel) }));
  const suppressions = preview.suppressed.flatMap(item => {
      const source = sourceById.get(item.occurrenceId);
      const retained = item.suppressedBy ? sourceById.get(item.suppressedBy.occurrenceId) : undefined;
      return source ? [{ schedule_id: source.scheduleId, source_date: source.sourceDate, milestone: item.days, channel: item.channel,
        retained_schedule_id: retained?.scheduleId ?? null, retained_source_date: retained?.sourceDate ?? null,
        retained_milestone: item.suppressedBy?.days ?? null, retained_channel: item.suppressedBy?.channel ?? null }] : [];
    });
  let inserted = 0;
  let held = 0;
  const batches = Math.max(1, Math.ceil(payload.length / 500), Math.ceil(suppressions.length / 5000));
  for (let index = 0; index < batches; index++) {
    const { data, error } = await supabase.rpc("persist_authorized_social_generation", {
      p_campaign_id: campaignId, p_policy_revision: policy.revision, p_event_version: preview.event.version,
      p_schedules: preview.scheduleVersions, p_candidates: payload.slice(index * 500, (index + 1) * 500), p_through: preview.through,
      p_auto_suppressed: suppressions.slice(index * 5000, (index + 1) * 5000),
    });
    if (error) {
      // Earlier batches are idempotent; make the remainder eligible for the next worker run.
      const retry = await supabase.from("social_campaigns").update({ next_generation_at: new Date().toISOString() }).eq("id", campaignId).eq("status", "active");
      throw new Error(retry.error ? `${error.message}; could not mark generation for retry: ${retry.error.message}` : error.message);
    }
    inserted += Number(data.inserted ?? 0);
    const batchHeld = Number(data.held ?? 0);
    held += batchHeld;
  }
  return { inserted, held, skipped: undefined };
}
