"use server";
import { changedDefaultImages, defaultForChannel, initializePlatformDefaults } from "@/features/socialCampaigns/lib/platformDefaults";
import { planMilestones } from "@/features/socialCampaigns/scheduling/exactPlanning";
import type { SupabaseClient } from "@supabase/supabase-js";
import { formatInTimeZone } from "date-fns-tz";
import { addCalendarDays } from "@/features/socialCampaigns/scheduling/dates";
import { NextRequest } from "next/server";
import { runDeliveryCron } from "@/app/api/cron/_cronHandler";

import { z } from "zod";
import {
  CALENDAR_POST_FIELDS,
  CALENDAR_SUMMARY_FIELDS,
  calendarSummary,
  calendarPost,
  readCalendarPost,
  readCalendarPosts,
} from "@/features/socialCampaigns/calendarPosts";
import { readCampaign, readCampaigns, SELECT } from "@/features/socialCampaigns/readCampaigns";
import { SocialPostQuery } from "@/features/socialCampaigns/lib/query";
import { createSafeActionClient } from "next-safe-action";
import { revalidatePath } from "next/cache";
import {
  CampaignIdZod,
  CampaignLifecycleZod,
  ApproveCampaignPlanZod,
  CreateCampaignZod,
  CreateCampaignPlanZod,
  CreateCampaignNowZod,
  CampaignPlanPostZod,
  CreateManualSocialPostZod,
  DeleteSocialPostZod,
  GenerateCampaignProposalZod,
  PreviewCampaignPlanZod,
  ReviewVerdictZod,
  UpdateSocialPostZod,
  UpdatePlannedPostZod,
  SaveExactPostZod,
  CreateExactPostZod,
  UpdateCampaignZod,
  type CampaignEventOption,
  type AdminUserOption,
  type SocialCampaign,
  type PlatformDefaults,
  type SocialPostChannel,
} from "@/app/schemas/socialCampaigns";
import { assertSocialMediaSelection } from "@/features/socialCampaigns/lib/validateSocialMedia";
import { previewCampaignPlan } from "@/features/socialCampaigns/generation/previewCampaignPlan";
import { readEventCampaignBoundary } from "@/features/socialCampaigns/generation/eventBoundaries";
import { runApprovedGeneration, validateGenerationDefault } from "@/features/socialCampaigns/generation/runApprovedGeneration";
import { clientFail, fail, ok } from "@/utils/actionResponse";
import { logAudit } from "@/utils/audit";
import { requirePermission } from "@/utils/permissions";
import { createServiceClient } from "@/utils/supabase/serviceRole";
import {
  schedulePlatformFor,
  scheduledAtFor,
} from "@/features/socialCampaigns/scheduling";

import {
  ApproveSocialPostsZod,
  BulkSocialPostActionZod,
} from "@/features/socialCampaigns/lib/postApproval";

import { COPY_TARGET_STATUSES, CopyPostDetailsZod, CopyTargetQuery, type CopyTarget } from "@/features/socialCampaigns/lib/copyPostDetails";

const actionClient = createSafeActionClient();
const REVALIDATE = "/dashboard/posts";

export const submitCampaignForApproval = actionClient
  .inputSchema(z.object({ id: z.uuid(), version: z.number().int().positive() }))
  .action(async ({ parsedInput }) => {
    try {
      const { user } = await requirePermission("social", "edit");
      const { data, error } = await createServiceClient().rpc("submit_social_campaign_for_approval", { p_actor: user.id, p_id: parsedInput.id, p_version: parsedInput.version });
      if (error) throw new Error(error.message);
      revalidatePath(REVALIDATE); revalidatePath(`${REVALIDATE}/${parsedInput.id}`);
      return ok({ adjusted: Number(data.adjusted ?? 0) });
    } catch (error) { return fail(error instanceof Error ? error.message : String(error)); }
  });

export const requestCampaignRevisions = actionClient
  .inputSchema(z.object({ id: z.uuid(), version: z.number().int().positive(), message: z.string().trim().min(1).max(2000) }))
  .action(async ({ parsedInput }) => {
    try {
      const { user } = await requirePermission("social", "publish");
      const { error } = await createServiceClient().rpc("request_social_campaign_revisions", { p_actor: user.id, p_id: parsedInput.id, p_version: parsedInput.version, p_message: parsedInput.message });
      if (error) throw new Error(error.message);
      revalidatePath(REVALIDATE); revalidatePath(`${REVALIDATE}/${parsedInput.id}`);
      return ok(null);
    } catch (error) { return fail(error instanceof Error ? error.message : String(error)); }
  });

export const submitPostForApproval = actionClient
  .inputSchema(z.object({ id: z.uuid(), version: z.number().int().positive() }))
  .action(async ({ parsedInput }) => {
    try {
      const { user, supabase } = await requirePermission("social", "edit");
      const { data, error } = await createServiceClient().rpc("submit_social_post_for_approval", { p_actor: user.id, p_id: parsedInput.id, p_version: parsedInput.version });
      if (error) throw new Error(error.message);
      revalidatePath(REVALIDATE); return ok({ adjusted: Boolean(data.adjusted), post: await readCalendarPost(supabase, parsedInput.id) });
    } catch (error) { return fail(error instanceof Error ? error.message : String(error)); }
  });

export const requestPostRevisions = actionClient
  .inputSchema(z.object({ id: z.uuid(), version: z.number().int().positive(), message: z.string().trim().min(1).max(2000) }))
  .action(async ({ parsedInput }) => {
    try {
      const { user, supabase } = await requirePermission("social", "publish");
      const { error } = await createServiceClient().rpc("request_social_post_revisions", { p_actor: user.id, p_id: parsedInput.id, p_version: parsedInput.version, p_message: parsedInput.message });
      if (error) throw new Error(error.message);
      revalidatePath(REVALIDATE); return ok(await readCalendarPost(supabase, parsedInput.id));
    } catch (error) { return fail(error instanceof Error ? error.message : String(error)); }
  });

export const previewNewCampaignPlan = actionClient
  .inputSchema(PreviewCampaignPlanZod)
  .action(async ({ parsedInput }) => {
    try {
      const { supabase } = await requirePermission("social", "edit");
      const preview = await previewCampaignPlan(supabase, {
        eventId: parsedInput.event_id,
        channels: parsedInput.channels,
        horizonDays: parsedInput.horizon_days,
      });
      return ok({ ...preview, suppressedCount: preview.suppressed.length, suppressed: preview.suppressed.slice(0, 100) }, "Preview calculated.");
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error), "Failed to preview campaign.");
    }
  });

export const previewCampaignBoundary = actionClient
  .inputSchema(z.object({ event_id: z.number().int().positive() }))
  .action(async ({ parsedInput }) => {
    try {
      const { supabase } = await requirePermission("social", "edit");
      return ok(await readEventCampaignBoundary(supabase, parsedInput.event_id));
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error), "Failed to calculate the event boundary.");
    }
  });

export const getSocialEventRevision = actionClient
  .inputSchema(z.object({ event_id: z.number().int().positive() }))
  .action(async ({ parsedInput }) => {
    try {
      const { supabase } = await requirePermission("social", "edit");
      const { data, error } = await supabase.from("events").select("version").eq("id", parsedInput.event_id).single();
      if (error) throw new Error(error.message);
      return ok({ version: data.version as number, today: formatInTimeZone(new Date(), "America/Toronto", "yyyy-MM-dd") });
    } catch (error) { return fail(error instanceof Error ? error.message : String(error)); }
  });


async function getEventSnapshot(
  supabase: Awaited<ReturnType<typeof requirePermission>>["supabase"],
  eventId: number | null | undefined,
) {
  if (!eventId) return {};
  const { data, error } = await supabase
    .from("events")
    .select(
      "id,title,publication_status,version,event_schedules(*,recurrence_rule(*))",
    )
    .eq("id", eventId)
    .single();
  if (error) throw new Error(error.message);
  return data;
}

async function canonicalEventSnapshot(eventId: number | null | undefined) {
  if (!eventId) return {};
  const { data, error } = await createServiceClient().rpc("social_event_snapshot", { p_event_id: eventId });
  if (error) throw new Error(error.message);
  return data ?? {};
}

function stableValue(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableValue).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${JSON.stringify(key)}:${stableValue(item)}`).join(",")}}`;
  return JSON.stringify(value);
}

async function validateAutomaticPlan(supabase: SupabaseClient, input: z.infer<typeof CreateCampaignPlanZod>, approving: boolean) {
  const eventId = input.campaign.event_id;
  const automatic = input.posts.filter(post => post.origin === "automatic");
  if (!eventId) {
    if (input.event_version !== null || input.schedule_versions.length || input.suppressed.length || input.posts.some(post => post.source)) throw new Error("A standalone campaign cannot have event-generated posts.");
    return;
  }
  if (input.event_version === null) throw new Error("Refresh the event preview before saving.");
  const preview = await previewCampaignPlan(supabase, { eventId, channels: input.campaign.default_channels, horizonDays: 28 });
  if (preview.event.version !== input.event_version || stableValue(preview.scheduleVersions) !== stableValue(input.schedule_versions)) throw new Error("Event schedules changed. Refresh the preview before saving.");
  const baseline = planMilestones({ occurrences: preview.sources.map(source => ({ id: source.id, startAt: source.startAt })),
    channels: input.campaign.default_channels, startsOn: preview.startsOn, from: preview.startsOn, through: preview.through,
    now: new Date().toISOString(), occupied: [] });
  const sources = new Map(preview.sources.map(source => [source.id, source]));
  const candidates = new Map<string, (typeof baseline.posts)[number]>(baseline.posts.flatMap(post => {
    const source = sources.get(post.occurrenceId);
    return source ? [[`${source.scheduleId}:${source.sourceDate}:${post.days}:${post.channel}`, post] as const] : [];
  }));
  const unresolved = new Map<string, (typeof preview.unresolved)[number]>(preview.unresolved.flatMap(post => {
    const source = sources.get(post.occurrenceId);
    return source ? [[`${source.scheduleId}:${source.sourceDate}:${post.days}:${post.channel}`, post] as const] : [];
  }));
  for (const post of automatic) {
    const source = post.source!;
    const key = `${source.schedule_id}:${source.source_date}:${source.milestone}:${post.channel}`;
    const conflict = unresolved.get(key);
    if (approving && conflict) throw new Error(`"${post.title}" has an unresolved scheduling conflict.`);
    const candidate = conflict ?? candidates.get(key);
    const content = defaultForChannel(input.campaign.platform_defaults ?? {}, post.channel);
    const expectedMedia = content?.poster ? [content.poster] : [];
    const delta = candidate ? Date.parse(post.planned_at) - Date.parse(candidate.scheduledAt) : -1;
    if (!candidate || Date.parse(source.occurrence_at) !== Date.parse(candidate.occurrenceAt) || delta < 0 || delta % 600000 !== 0
      || post.caption !== (post.channel === "instagram_story" ? "" : content?.message ?? "")
      || stableValue(post.media_items) !== stableValue(expectedMedia) || post.hashtags.length) {
      throw new Error(`"${post.title}" no longer matches the automatic policy. Refresh it or mark it as customized.`);
    }
  }
}

async function findSavedPlan(actorId: string, input: z.infer<typeof CreateCampaignPlanZod>) {
  const { data, error } = await createServiceClient().rpc("lookup_social_campaign_plan_request", {
    p_actor: actorId, p_request_id: input.request_id, p_campaign: input.campaign, p_posts: input.posts,
    p_event_version: input.event_version, p_schedules: input.schedule_versions, p_suppressed: input.suppressed,
  });
  if (error) throw new Error(error.message);
  return data as { id: string; status: string } | null;
}

async function assertAssignableUser(userId: string | null | undefined) {
  if (!userId) return;
  const service = createServiceClient();
  const { data, error } = await service
    .from("profiles")
    .select("id, status")
    .eq("id", userId)
    .single();
  if (error || !data || data.status !== "active") {
    throw new Error("The selected assignee is not an active team member.");
  }
}

export const getSocialCampaigns = actionClient
  .inputSchema(
    z.object({
      status: z
        .enum([
          "all",
          "current",
          "draft",
          "active",
          "paused",
          "completed",
          "archived",
        ])
        .default("current"),
      page: z.number().int().min(1).max(100000).default(1),
    }),
  )
  .action(async ({ parsedInput }) => {
    try {
      const { supabase } = await requirePermission("social", "view");
      const { campaigns, total } = await readCampaigns(supabase, parsedInput.status, parsedInput.page);
      return { ...ok(campaigns), total };
    } catch (error) {
      return fail(
        error instanceof Error ? error.message : String(error),
        "Failed to load campaigns.",
      );
    }
  });

export const getSocialCalendarRange = actionClient
  .inputSchema(SocialPostQuery)
  .action(async ({ parsedInput: input }) => {
    try {
      if (!input.from || !input.through) throw new Error("A calendar range is required.");
      const { supabase } = await requirePermission("social", "view");
      let query = supabase.from("social_posts").select(CALENDAR_SUMMARY_FIELDS)
        .gte("scheduled_date", input.from).lt("scheduled_date", input.through);
      if (input.campaignId) query = query.eq("campaign_id", input.campaignId);
      if (input.excludeCampaignId)
        query = query.neq("campaign_id", input.excludeCampaignId);
      if (input.campaignStatus === "current")
        query = query.neq("social_campaigns.status", "archived");
      else if (input.campaignStatus !== "all")
        query = query.eq("social_campaigns.status", input.campaignStatus);
      if (input.platform !== "all")
        query = query.eq("schedule_platform", input.platform);
      if (input.status !== "all") query = query.eq("status", input.status);
      const offset = (input.page - 1) * input.pageSize;
      const { data, error } = await query.order("scheduled_date").order("display_at", { nullsFirst: false }).order("id")
        .range(offset, offset + input.pageSize);
      if (error) throw new Error(error.message);
      const rows = data ?? [];
      return { ...ok(rows.slice(0, input.pageSize).map(row => calendarSummary(
        row as unknown as Parameters<typeof calendarSummary>[0],
      ))), hasMore: rows.length > input.pageSize };
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error), "Failed to load the social calendar.");
    }
  });

export const getSocialCalendarPost = actionClient
  .inputSchema(z.uuid())
  .action(async ({ parsedInput: id }) => {
    try {
      const { supabase } = await requirePermission("social", "view");
      return ok(await readCalendarPost(supabase, id));
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error), "Failed to load the post.");
    }
  });

export const getSocialCalendarPosts = actionClient
  .inputSchema(SocialPostQuery.optional())
  .action(async ({ parsedInput }) => {
    try {
      const input = SocialPostQuery.parse(parsedInput ?? {});
      const { supabase } = await requirePermission("social", "view");
      const { posts, total, hasMore } = await readCalendarPosts(supabase, input);
      return { ...ok(posts), total, hasMore };
    } catch (error) {
      return fail(
        error instanceof Error ? error.message : String(error),
        "Failed to load the social calendar.",
      );
    }
  });

export const getSocialCopyTargets = actionClient
  .inputSchema(CopyTargetQuery)
  .action(async ({ parsedInput: input }) => {
    try {
      const { supabase } = await requirePermission("social", "edit");
      const { data: canPublish, error: permissionError } = await supabase.rpc("has_perm", {
        p_module: "social", p_action: "publish",
      });
      if (permissionError) throw new Error(permissionError.message);
      const eligible = [
        "status.in.(draft,proposed)",
        "and(status.eq.failed,retryable.eq.false,next_attempt_at.is.null,external_id.is.null)",
      ];
      if (canPublish) eligible.push("and(status.eq.scheduled,scheduled_at.not.is.null)");

      const pageSize = 100;
      const offset = (input.page - 1) * pageSize;
      let query = supabase.from("social_posts")
        .select("id,version,title,channel,status,display_at,social_campaigns!inner(status)")
        .eq("campaign_id", input.campaignId)
        .gt("display_at", new Date().toISOString())
        .not("social_campaigns.status", "in", "(archived,completed)")
        .is("provider_processing_started_at", null)
        .eq("reconciliation_required", false)
        .or(eligible.join(","));
      if (input.sourceId) query = query.neq("id", input.sourceId);
      if (input.platform) query = query.eq("schedule_platform", input.platform);
      if (input.status !== "all") query = query.eq("status", input.status);
      const { data, error } = await query.order("display_at").order("id")
        .range(offset, offset + pageSize)
        .returns<(CopyTarget & { social_campaigns: { status: string } })[]>();
      if (error) throw new Error(error.message);
      const hasMore = data.length > pageSize;
      const targets = data.slice(0, pageSize).map(({ id, version, title, channel, status, display_at }) =>
        ({ id, version, title, channel, status, display_at }),
      );
      return ok({ targets, hasMore });
    } catch (error) {
      return fail(error instanceof Error ? error.message : "Could not load copy targets.");
    }
  });

export const copySocialPostDetails = actionClient
  .inputSchema(CopyPostDetailsZod)
  .action(async ({ parsedInput: input }) => {
    try {
      const { supabase } = await requirePermission("social", "edit");
      if (input.source_id) {
        const { data: source, error: sourceError } = await supabase
          .from("social_posts")
          .select("id")
          .eq("id", input.source_id)
          .eq("campaign_id", input.campaign_id)
          .single();
        if (sourceError || !source)
          return clientFail("Source post is not in this campaign.");
      }
      const { data: targets, error } = await supabase
        .from("social_posts")
        .select("id,version,title,status,caption,media_urls,media_alt_texts,hashtags,channel,scheduled_date,time_slot,retryable,next_attempt_at,provider_processing_started_at,external_id,display_at,reconciliation_required")
        .eq("campaign_id", input.campaign_id)
        .in(
          "id",
          input.targets.map((target) => target.id),
        );
      if (error) throw new Error(error.message);
      if (targets.length !== input.targets.length)
        return clientFail("Some selected posts are no longer available.");
      if (input.platform && targets.some(target => schedulePlatformFor(target.channel) !== input.platform))
        return clientFail("Select posts belonging to the default's platform.");
      const details = Object.fromEntries(
        input.fields.map((field) => [field, input.details[field]]),
      );
      if (targets.some(target => target.status === "scheduled"))
        await requirePermission("social", "publish");
      const verifiedMediaChannels = new Set<string>();
      const now = Date.now();
      for (const target of targets) {
        if (!COPY_TARGET_STATUSES.some(status => status === target.status) || target.reconciliation_required || target.provider_processing_started_at || (target.status === "failed" && (target.retryable || target.next_attempt_at || target.external_id)))
          return clientFail(`"${target.title}" can no longer be edited.`);
        if (!target.display_at || Date.parse(target.display_at) <= now)
          return clientFail(`"${target.title}" is no longer a future post.`);
        const merged = {
          caption: target.caption,
          media_items: target.media_urls.map((url: string, index: number) => ({
            url,
            alt_text: target.media_alt_texts[index] ?? "",
          })),
          hashtags: target.hashtags,
          ...details,
        };
        const validation = UpdateSocialPostZod.safeParse({
          ...merged,
          id: target.id,
          version: target.version,
          title: target.title,
          channel: target.channel,
          scheduled_date: target.scheduled_date,
          time_slot: target.time_slot,
          status: "draft",
        });
        if (!validation.success)
          return clientFail(
            `"${target.title}": ${validation.error.issues[0].message} No posts were changed.`,
          );
        if (
          input.fields.includes("media_items") &&
          !verifiedMediaChannels.has(target.channel)
        ) {
          try {
            await assertSocialMediaSelection(
              target.channel,
              validation.data.media_items,
            );
          } catch (failure) {
            return clientFail(
              `"${target.title}": ${failure instanceof Error ? failure.message : String(failure)} No posts were changed.`,
            );
          }
          verifiedMediaChannels.add(target.channel);
        }
      }
      const { error: copyError } = await supabase.rpc(
        "copy_social_post_details",
        {
          p_source_id: input.source_id ?? null,
          p_campaign_id: input.campaign_id,
          p_targets: input.targets,
          p_details: details,
        },
      );
      if (copyError) throw new Error(copyError.message);
      revalidatePath(REVALIDATE);
      const { data: updated, error: refreshError } = await supabase.from("social_posts").select(CALENDAR_POST_FIELDS).in("id", input.targets.map(target => target.id));
      if (refreshError) return clientFail("Content was copied, but refreshing failed. Reload posts before retrying.");
      return ok((updated ?? []).map(row => calendarPost(row as unknown as Parameters<typeof calendarPost>[0])), "Post details copied. Posts require approval.");
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }
  });

export const updatePlannedSocialDraft = actionClient
  .inputSchema(UpdatePlannedPostZod)
  .action(async ({ parsedInput }) => {
    try {
      const { supabase, user } = await requirePermission("social", "edit");
      if (Date.parse(parsedInput.planned_at) <= Date.now()) return clientFail("Choose a future publication time.");
      await assertSocialMediaSelection(parsedInput.channel, parsedInput.media_items, { allowIncomplete: true });
      const { id, version, ...post } = parsedInput;
      const service = createServiceClient();
      const { error } = await service.rpc("update_planned_social_draft", { p_actor: user.id, p_id: id, p_version: version, p_post: post });
      if (error) throw new Error(error.message);
      revalidatePath(REVALIDATE);
      return ok(await readCalendarPost(supabase, id), "Draft updated.");
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error), "Failed to update draft.");
    }
  });

async function validateExactPost(post: z.infer<typeof CampaignPlanPostZod>, approve: boolean, verified?: Set<string>) {
  const validation = UpdateSocialPostZod.safeParse({ ...post, id: "00000000-0000-4000-8000-000000000000", version: 1,
    status: approve ? "scheduled" : "draft", scheduled_date: "2099-01-01", time_slot: "morning" });
  if (!validation.success) throw new Error(validation.error.issues[0].message);
  const key = JSON.stringify([post.channel, post.media_items, approve]);
  if (!verified?.has(key)) {
    await assertSocialMediaSelection(post.channel, post.media_items, { allowIncomplete: !approve });
    verified?.add(key);
  }
}

async function attemptImmediateDelivery(id: string): Promise<boolean> {
  if (process.env.SOCIAL_DELIVERY_ENABLED !== "true" || !process.env.CRON_SECRET) return false;
  const request = new NextRequest("http://localhost/api/cron/delivery", { headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } });
  const response = await runDeliveryCron(request, id);
  if (!response.ok) return false;
  const result = await response.json();
  return Number(result.summary?.claimed ?? 0) > 0;
}

export const saveExactSocialPost = actionClient
  .inputSchema(SaveExactPostZod)
  .action(async ({ parsedInput }) => {
    try {
      const { supabase, user } = await requirePermission("social", "edit");
      if (parsedInput.approve) await requirePermission("social", "publish");
      const { id, version, request_id, approve, post_now, ...post } = parsedInput;
      if (post_now && !approve) return clientFail("Posting now requires approval.");
      const service = createServiceClient();
      const previous = await service.from("social_post_mutation_requests").select("actor_id,post_id").eq("request_id", request_id).maybeSingle();
      if (previous.error) throw new Error(previous.error.message);
      if (previous.data && (previous.data.actor_id !== user.id || previous.data.post_id !== id)) return clientFail("Request ID was used for a different edit.");
      if (!previous.data) await validateExactPost(post, approve);
      const result = await service.rpc("save_exact_social_post_idempotent", { p_actor: user.id, p_email: user.email ?? "", p_request_id: request_id,
        p_id: id, p_version: version, p_post: post, p_approve: approve, p_now: post_now });
      if (result.error) throw new Error(result.error.message);
      const attempted = post_now && !result.data?.adjusted ? await attemptImmediateDelivery(id).catch(() => false) : false;
      revalidatePath(REVALIDATE);
      return ok({ post: await readCalendarPost(supabase, id), adjusted: Boolean(result.data?.adjusted), attempted });
    } catch (error) { return fail(error instanceof Error ? error.message : String(error)); }
  });

export const createExactSocialPost = actionClient
  .inputSchema(CreateExactPostZod)
  .action(async ({ parsedInput }) => {
    try {
      const { supabase, user } = await requirePermission("social", "edit");
      if (parsedInput.approve) await requirePermission("social", "publish");
      const { campaign_id, request_id, approve, post_now, cancellation_request_id, ...post } = parsedInput;
      if (post_now && !approve) return clientFail("Posting now requires approval.");
      if (post.source || post.origin !== "manual") return clientFail("Manual posts cannot use an automatic source.");
      const service = createServiceClient();
      const previous = await service.from("social_exact_post_requests").select("actor_id").eq("request_id", request_id).maybeSingle();
      if (previous.error) throw new Error(previous.error.message);
      if (previous.data && previous.data.actor_id !== user.id) return clientFail("Request ID was used for a different post.");
      if (!previous.data) await validateExactPost(post, approve);
      const { data, error } = await service.rpc("create_exact_social_post", {
        p_actor: user.id, p_email: user.email ?? "", p_request_id: request_id, p_campaign_id: campaign_id, p_post: post, p_approve: approve, p_now: post_now, p_cancel_request: cancellation_request_id,
      });
      if (error) throw new Error(error.message);
      const attempted = post_now && !data.adjusted ? await attemptImmediateDelivery(data.id).catch(() => false) : false;
      revalidatePath(REVALIDATE);
      return ok({ post: await readCalendarPost(supabase, data.id), adjusted: Boolean(data.adjusted), attempted });
    } catch (error) { return fail(error instanceof Error ? error.message : String(error)); }
  });

export const updateSocialPost = actionClient
  .inputSchema(UpdateSocialPostZod)
  .action(async ({ parsedInput }) => {
    try {
      const { supabase } = await requirePermission("social", "edit");

      const { data: existing, error: existingError } = await supabase
        .from("social_posts")
        .select("status, campaign_id, scheduled_date, time_slot,retryable,reconciliation_required,next_attempt_at,provider_processing_started_at,external_id")
        .eq("id", parsedInput.id)
        .single();
      if (existingError) throw new Error(existingError.message);
      if (existing.reconciliation_required || existing.provider_processing_started_at || (existing.status === "failed" && (existing.retryable || existing.next_attempt_at || existing.external_id)) ||
        [
          "cancelled",
          "due",
          "processing",
          "provider_processing",
          "sent",
          "skipped",
        ].includes(existing.status)
      ) {
        return clientFail("This post can no longer be edited.");
      }
      if (parsedInput.status === "scheduled") {
        await requirePermission("social", "publish");
      }

      const schedulePlatform = schedulePlatformFor(parsedInput.channel);
      const scheduledAt =
        ["scheduled", "sent", "failed"].includes(parsedInput.status) &&
        parsedInput.scheduled_date &&
        parsedInput.time_slot
          ? scheduledAtFor(parsedInput.scheduled_date, parsedInput.time_slot)
          : null;
      if (
        parsedInput.status === "scheduled" &&
        scheduledAt &&
        Date.parse(scheduledAt) <= Date.now()
      ) {
        return clientFail("Choose a future time slot before scheduling.");
      }
      if (parsedInput.status === "scheduled") {
        await assertSocialMediaSelection(
          parsedInput.channel,
          parsedInput.media_items,
        );
      }
      const { data: saved, error: updateError } = await supabase
        .rpc("save_social_post", {
          p_id: parsedInput.id,
          p_version: parsedInput.version,
          p_campaign_id: existing.campaign_id,
          p_title: parsedInput.title,
          p_caption: parsedInput.caption,
          p_media_urls: parsedInput.media_items.map((item) => item.url),
          p_media_alt_texts: parsedInput.media_items.map(
            (item) => item.alt_text,
          ),
          p_hashtags: parsedInput.hashtags,
          p_channel: parsedInput.channel,
          p_mode: parsedInput.status,
          p_scheduled_date: parsedInput.scheduled_date,
          p_time_slot: parsedInput.time_slot,
        })
        .single<{ id: string; version: number }>();
      if (updateError) throw new Error(updateError.message);

      await logAudit(
        supabase,
        "social_post",
        parsedInput.id,
        "update",
        `${schedulePlatform}:${parsedInput.scheduled_date}:${parsedInput.time_slot}`,
      );
      revalidatePath(REVALIDATE);
      return ok(await readCalendarPost(supabase, saved.id), "Post updated.");
    } catch (error) {
      return fail(
        error instanceof Error ? error.message : String(error),
        "Failed to update post.",
      );
    }
  });

export const approveSocialPosts = actionClient
  .inputSchema(ApproveSocialPostsZod)
  .action(async ({ parsedInput }) => {
    try {
      const { supabase, user } = await requirePermission("social", "edit");
      await requirePermission("social", "publish");
      const { data: posts, error } = await supabase
        .from("social_posts")
        .select(
          "id,version,status,title,caption,channel,media_urls,media_alt_texts,hashtags,scheduled_date,time_slot,planned_at",
        )
        .in(
          "id",
          parsedInput.posts.map((post) => post.id),
        );
      if (error) throw new Error(error.message);
      if (posts.length !== parsedInput.posts.length)
        return clientFail(
          "A selected post is unavailable. Reload before approving.",
        );
      const batch = [];
      const verified = new Set<string>();
      for (const post of posts) {
        const expected = parsedInput.posts.find((item) => item.id === post.id);
        if (
          post.version !== expected?.version ||
          !["draft", "proposed"].includes(post.status)
        )
          return clientFail(
            `"${post.title}" changed. Reload before approving.`,
          );
        if (!post.planned_at || Date.parse(post.planned_at) <= Date.now()) return clientFail(`"${post.title}" needs a future time. No posts were approved.`);
        const validation = UpdateSocialPostZod.safeParse({
          ...post,
          status: "scheduled",
          scheduled_date: "2099-01-01", time_slot: "morning",
          media_items: post.media_urls.map((url: string, index: number) => ({
            url,
            alt_text: post.media_alt_texts[index] ?? "",
          })),
        });
        if (!validation.success)
          return clientFail(
            `"${post.title}": ${validation.error.issues[0].message} No posts were approved.`,
          );
        try {
          const key = JSON.stringify([validation.data.channel, validation.data.media_items]);
          if (!verified.has(key)) { await assertSocialMediaSelection(validation.data.channel, validation.data.media_items); verified.add(key); }
        } catch (failure) {
          return clientFail(
            `"${post.title}": ${failure instanceof Error ? failure.message : String(failure)} No posts were approved.`,
          );
        }
        batch.push({ id: post.id, version: post.version, post: { title: post.title, caption: post.caption, channel: post.channel,
          media_items: validation.data.media_items, hashtags: post.hashtags, planned_at: post.planned_at, origin: "manual", source: null } });
      }
      const { data, error: approvalError } = await createServiceClient().rpc(
        "bulk_approve_exact_social_posts",
        { p_actor: user.id, p_email: user.email ?? "", p_posts: batch },
      );
      if (approvalError) throw new Error(approvalError.message);
      revalidatePath(REVALIDATE, "layout");
      return ok({ count: Number(data.count), adjusted: Number(data.adjusted) }, "Selected posts approved.");
    } catch (error) {
      return fail(
        error instanceof Error ? error.message : String(error),
        "Failed to approve selected posts.",
      );
    }
  });

export const bulkSocialPostAction = actionClient
  .inputSchema(BulkSocialPostActionZod)
  .action(async ({ parsedInput }) => {
    try {
      const { supabase } = await requirePermission(
        "social",
        parsedInput.action === "delete" ? "delete" : "edit",
      );
      const { data: count, error } = await supabase.rpc(
        "bulk_social_post_action",
        {
          p_posts: parsedInput.posts,
          p_action: parsedInput.action,
        },
      );
      if (error) throw new Error(error.message);
      revalidatePath(REVALIDATE, "layout");
      return ok({ count: count as number }, "Selected posts updated.");
    } catch (error) {
      return fail(
        error instanceof Error ? error.message : String(error),
        "Failed to update selected posts.",
      );
    }
  });

export const deleteSocialPost = actionClient
  .inputSchema(DeleteSocialPostZod)
  .action(async ({ parsedInput }) => {
    try {
      const { supabase } = await requirePermission("social", "delete");
      const { error } = await supabase.rpc("delete_social_post", {
        p_id: parsedInput.id,
      });
      if (error) throw new Error(error.message);
      await logAudit(
        supabase,
        "social_post",
        parsedInput.id,
        "delete",
        "Removed from calendar; generated identity retained",
      );
      revalidatePath(REVALIDATE);
      return ok({ id: parsedInput.id }, "Post removed from the calendar.");
    } catch (error) {
      return fail(
        error instanceof Error ? error.message : String(error),
        "Failed to delete post.",
      );
    }
  });

export const createManualSocialPost = actionClient
  .inputSchema(CreateManualSocialPostZod)
  .action(async ({ parsedInput }) => {
    try {
      const { supabase } = await requirePermission("social", "edit");
      if (parsedInput.mode === "scheduled")
        await requirePermission("social", "publish");
      if (
        parsedInput.mode === "scheduled" &&
        parsedInput.scheduled_date &&
        parsedInput.time_slot
      ) {
        const scheduledAt = scheduledAtFor(
          parsedInput.scheduled_date,
          parsedInput.time_slot,
        );
        if (Date.parse(scheduledAt) <= Date.now())
          return clientFail("Choose a future time slot before scheduling.");
      }
      if (parsedInput.mode === "scheduled") {
        await assertSocialMediaSelection(
          parsedInput.channel,
          parsedInput.media_items,
        );
      }
      const post = parsedInput;
      const { data, error } = await supabase
        .rpc("save_social_post", {
          p_id: null,
          p_version: null,
          p_campaign_id: post.campaign_id,
          p_title: post.title,
          p_caption: post.caption,
          p_media_urls: post.media_items.map((item) => item.url),
          p_media_alt_texts: post.media_items.map((item) => item.alt_text),
          p_hashtags: post.hashtags,
          p_channel: post.channel,
          p_mode: post.mode,
          p_scheduled_date: post.scheduled_date,
          p_time_slot: post.time_slot,
        })
        .single<{ id: string; version: number }>();
      if (error) throw new Error(error.message);
      await logAudit(
        supabase,
        "social_post",
        String(data.id),
        "create",
        `manual:${parsedInput.mode}`,
      );
      revalidatePath(REVALIDATE);
      return ok(
        await readCalendarPost(supabase, String(data.id)),
        parsedInput.mode === "scheduled" ? "Post scheduled." : "Draft saved.",
      );
    } catch (error) {
      return fail(
        error instanceof Error ? error.message : String(error),
        "Failed to create post.",
      );
    }
  });

export const getSocialCampaign = actionClient
  .inputSchema(CampaignIdZod)
  .action(async ({ parsedInput }) => {
    try {
      const { supabase } = await requirePermission("social", "view");
      return ok(await readCampaign(supabase, parsedInput.id));
    } catch (error) {
      return fail(
        error instanceof Error ? error.message : String(error),
        "Failed to load campaign.",
      );
    }
  });

export const resolveCampaignReview = actionClient
  .inputSchema(ReviewVerdictZod)
  .action(async ({ parsedInput }) => {
    try {
      const { supabase } = await requirePermission("social", "publish");
      const { error } = await supabase.rpc("acknowledge_social_campaign", {
        p_campaign_id: parsedInput.campaign_id,
        p_version: parsedInput.version,
      });
      if (error) throw new Error(error.message);
      revalidatePath(REVALIDATE);
      return ok(null, "Review verdict saved.");
    } catch (error) {
      return fail(
        error instanceof Error ? error.message : String(error),
        "Failed to save review verdict.",
      );
    }
  });

export const resolveCampaignScheduleChanges = actionClient
  .inputSchema(ReviewVerdictZod)
  .action(async ({ parsedInput }) => {
    try {
      const { supabase } = await requirePermission("social", "publish");
      const { error } = await supabase.rpc("resolve_social_schedule_changes", { p_campaign_id: parsedInput.campaign_id, p_version: parsedInput.version });
      if (error) throw new Error(error.message);
      revalidatePath(REVALIDATE);
      return ok(true, "Schedule changes acknowledged.");
    } catch (error) { return fail(error instanceof Error ? error.message : String(error)); }
  });

async function scheduledDefaultImages(
  before: PlatformDefaults, after: PlatformDefaults, validatedChannels: SocialPostChannel[],
) {
  const images = changedDefaultImages(before, after);
  await Promise.all(images.filter(image => !validatedChannels.includes(image.channel))
    .map(image => assertSocialMediaSelection(image.channel, [image])));
  return images;
}

export const resolveCampaignEventDefaults = actionClient
  .inputSchema(ReviewVerdictZod.extend({ choice: z.enum(["keep", "update"]), apply_to_scheduled: z.boolean().optional() }))
  .action(async ({ parsedInput }) => {
    try {
      const { supabase, user } = await requirePermission("social", "edit");
      await requirePermission("social", "publish");
      const { data: campaign, error: campaignError } = await supabase.from("social_campaigns")
        .select("id,event_id,version,status,default_channels,platform_defaults").eq("id", parsedInput.campaign_id).single();
      if (campaignError || !campaign) throw new Error(campaignError?.message ?? "Campaign not found.");
      if (campaign.version !== parsedInput.version) return clientFail("Campaign changed. Reload before reviewing defaults.");
      let defaults = campaign.platform_defaults;
      let eventVersion: number | null = null;
      if (parsedInput.choice === "update") {
        const { data: event, error } = await supabase.from("events").select("version,description,poster_url,poster_alt").eq("id", campaign.event_id).single();
        if (error || !event) throw new Error(error?.message ?? "Event not found.");
        eventVersion = event.version;
        const eventDefaults = initializePlatformDefaults(event);
        defaults = { ...eventDefaults, ...Object.fromEntries(Object.entries(campaign.platform_defaults as Record<string, { message: string; poster: { url: string; alt_text: string } | null }>).map(([key, old]) => [key, {
          message: event.description ?? "", poster: key.endsWith("reel") ? old.poster : eventDefaults.instagram?.poster ?? null,
        }])) };
        if (campaign.status === "active") for (const channel of campaign.default_channels) {
          const issue = await validateGenerationDefault(channel, defaults);
          if (issue) return clientFail(`${channel}: ${issue} Update the defaults before applying them.`);
        }
      }
      const service = createServiceClient();
      const args = {
        p_actor: user.id, p_campaign_id: campaign.id, p_version: campaign.version,
        p_defaults: defaults, p_event_version: eventVersion,
      };
      const images = parsedInput.choice === "update" && parsedInput.apply_to_scheduled
        ? await scheduledDefaultImages(campaign.platform_defaults ?? {}, defaults ?? {},
          campaign.status === "active" ? campaign.default_channels : []) : [];
      const result = images.length
        ? await service.rpc("resolve_social_campaign_defaults_with_images", { ...args, p_images: images })
        : await service.rpc("resolve_social_campaign_defaults", { ...args, p_update: parsedInput.choice === "update" });
      if (result.error) throw new Error(result.error.message);
      revalidatePath(REVALIDATE, "layout");
      return ok({ updatedPosts: images.length ? Number(result.data) : 0 }, parsedInput.choice === "update" ? "Defaults updated." : "Existing defaults retained.");
    } catch (error) { return fail(error instanceof Error ? error.message : String(error)); }
  });

export const getCampaignEventOptions = actionClient
  .inputSchema(z.object({ campaignId: z.uuid().optional() }))
  .action(async ({ parsedInput }) => {
    try {
      const { supabase } = await requirePermission("social", "edit");
      const options: CampaignEventOption[] = [];
      for (let offset = 0; ; offset += 500) {
        const { data, error } = await supabase
          .rpc("campaign_event_options", {
            p_campaign_id: parsedInput.campaignId ?? null,
          })
          .range(offset, offset + 499);
        if (error) throw new Error(error.message);
        options.push(...((data ?? []) as CampaignEventOption[]));
        if (!data || data.length < 500) break;
      }
      return ok(options);
    } catch (error) {
      return fail(
        error instanceof Error ? error.message : String(error),
        "Failed to load events.",
      );
    }
  });

export const getSocialAdminUsers = actionClient.action(async () => {
  try {
    await requirePermission("social", "edit");
    const service = createServiceClient();
    const users: AdminUserOption[] = [];
    for (let offset = 0; ; offset += 500) {
      const { data, error } = await service
        .from("profiles")
        .select("id,email")
        .eq("status", "active")
        .order("email")
        .order("id")
        .range(offset, offset + 499);
      if (error) throw new Error(error.message);
      users.push(...(data ?? []));
      if (!data || data.length < 500) break;
    }
    return ok(users);
  } catch (error) {
    return fail(
      error instanceof Error ? error.message : String(error),
      "Failed to load users.",
    );
  }
});

async function readInitialDefaults(supabase: Awaited<ReturnType<typeof requirePermission>>["supabase"], eventId?: number | null) {
  if (!eventId) return initializePlatformDefaults();
  const { data, error } = await supabase.from("events").select("description,poster_url,poster_alt").eq("id", eventId).single();
  if (error) throw new Error(error.message);
  return initializePlatformDefaults(data);
}
export const getInitialCampaignDefaults = actionClient.inputSchema(z.object({ event_id: z.number().int().positive().nullable() }))
  .action(async ({ parsedInput }) => {
    const { supabase } = await requirePermission("social", "edit");
    return readInitialDefaults(supabase, parsedInput.event_id);
  });

export const createSocialCampaign = actionClient
  .inputSchema(CreateCampaignZod)
  .action(async ({ parsedInput }) => {
    try {
      const { supabase, user } = await requirePermission("social", "edit");
      await assertAssignableUser(parsedInput.default_assigned_to);
      const eventSnapshot = await getEventSnapshot(
        supabase,
        parsedInput.event_id,
      );
      const { data, error } = await supabase
        .from("social_campaigns")
        .insert({
          ...parsedInput,
          platform_defaults: parsedInput.platform_defaults ?? await readInitialDefaults(supabase, parsedInput.event_id),
          event_id: parsedInput.event_id ?? null,
          generation_enabled: Boolean(parsedInput.event_id),
          schedule_event_snapshot: eventSnapshot,
          current_event_snapshot: eventSnapshot,
          next_generation_at: parsedInput.event_id
            ? new Date().toISOString()
            : null,
          created_by: user.id,
        })
        .select(SELECT)
        .single();
      if (error) throw new Error(error.message);
      await logAudit(supabase, "social_campaign", data.id, "create", data.name);
      revalidatePath(REVALIDATE);
      return ok(data as SocialCampaign, "Campaign created.");
    } catch (error) {
      return fail(
        error instanceof Error ? error.message : String(error),
        "Failed to create campaign.",
      );
    }
  });

export const createCampaignDraftPlan = actionClient
  .inputSchema(CreateCampaignPlanZod)
  .action(async ({ parsedInput }) => {
    try {
      const { supabase, user } = await requirePermission("social", "edit");
      const { campaign, posts } = parsedInput;
      const previous = await findSavedPlan(user.id, parsedInput);
      if (previous) return ok(await readCampaign(supabase, previous.id), "Campaign draft already saved.");
      await assertAssignableUser(campaign.default_assigned_to);
      const media = [...new Map(posts.flatMap(post => post.media_items).map(item => [item.url, item])).values()];
      if (media.length > 50) return clientFail("A campaign can use at most 50 distinct media items.");
      await assertSocialMediaSelection("whatsapp", media, { allowIncomplete: true });
      if (posts.some(post => Date.parse(post.planned_at) <= Date.now()))
        return clientFail("All planned posts must have a future publication time.");
      const eventId = campaign.event_id ?? null;
      await validateAutomaticPlan(supabase, parsedInput, false);
      const [snapshot, boundary] = eventId ? await Promise.all([
        canonicalEventSnapshot(eventId), readEventCampaignBoundary(supabase, eventId),
      ]) : [{}, null];
      if (boundary && !boundary.hasEligibleOccurrences)
        return clientFail("The event has no eligible occurrences. Review its schedules before saving.");
      const service = createServiceClient();
      const { data: id, error } = await service.rpc("save_new_social_campaign_plan", {
        p_actor: user.id, p_request_id: parsedInput.request_id, p_campaign: campaign,
        p_posts: posts, p_event_version: parsedInput.event_version,
        p_schedules: parsedInput.schedule_versions, p_event_snapshot: snapshot,
        p_derived_ends_at: boundary?.endsAt ?? null, p_suppressed: parsedInput.suppressed,
      });
      if (error) throw new Error(error.message);
      revalidatePath(REVALIDATE);
      return ok(await readCampaign(supabase, id as string), "Campaign draft saved.");
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error), "Failed to save the campaign draft.");
    }
  });

export const createSubmittedCampaignPlan = actionClient
  .inputSchema(CreateCampaignPlanZod)
  .action(async ({ parsedInput }) => {
    try {
      const { supabase, user } = await requirePermission("social", "edit");
      const { campaign, posts } = parsedInput;
      const previous = await findSavedPlan(user.id, parsedInput);
      if (previous) {
        const existing = await readCampaign(supabase, previous.id);
        const submitted = await createServiceClient().from("social_campaign_submit_creation_requests").select("result").eq("request_id", parsedInput.request_id).maybeSingle();
        if (submitted.error) throw new Error(submitted.error.message);
        if (existing.social_campaign_approval_handoffs?.status === "pending") return ok({ campaign: existing, adjusted: Number(submitted.data?.result?.adjusted ?? 0) }, "Campaign already submitted.");
        if (submitted.data) return clientFail("This campaign was already submitted and its review state changed. Open the saved campaign to continue.");
      }
      await assertAssignableUser(campaign.default_assigned_to);
      const media = [...new Map(posts.flatMap(post => post.media_items).map(item => [item.url, item])).values()];
      if (media.length > 50) return clientFail("A campaign can use at most 50 distinct media items.");
      await assertSocialMediaSelection("whatsapp", media, { allowIncomplete: true });
      if (posts.some(post => Date.parse(post.planned_at) <= Date.now())) return clientFail("All planned posts must have a future publication time.");
      const eventId = campaign.event_id ?? null;
      await validateAutomaticPlan(supabase, parsedInput, false);
      const [snapshot, boundary] = eventId ? await Promise.all([canonicalEventSnapshot(eventId), readEventCampaignBoundary(supabase, eventId)]) : [{}, null];
      if (boundary && !boundary.hasEligibleOccurrences) return clientFail("The event has no eligible occurrences. Review its schedules before saving.");
      const { data, error } = await createServiceClient().rpc("create_submitted_social_campaign", {
        p_actor: user.id, p_request_id: parsedInput.request_id, p_campaign: campaign, p_posts: posts,
        p_event_version: parsedInput.event_version, p_schedules: parsedInput.schedule_versions,
        p_event_snapshot: snapshot, p_derived_ends_at: boundary?.endsAt ?? null, p_suppressed: parsedInput.suppressed,
      });
      if (error) throw new Error(error.message);
      revalidatePath(REVALIDATE);
      return ok({ campaign: await readCampaign(supabase, data.id as string), adjusted: Number(data.adjusted ?? 0) });
    } catch (error) { return fail(error instanceof Error ? error.message : String(error), "Failed to submit the campaign."); }
  });

export const createApprovedCampaignPlan = actionClient
  .inputSchema(CreateCampaignPlanZod)
  .action(async ({ parsedInput }) => {
    try {
      const { supabase, user } = await requirePermission("social", "edit");
      await requirePermission("social", "publish");
      const { campaign, posts } = parsedInput;
      const previous = await findSavedPlan(user.id, parsedInput);
      if (previous?.status === "active") return ok({ campaign: await readCampaign(supabase, previous.id), adjusted: 0 }, "Campaign already approved.");
      await assertAssignableUser(campaign.default_assigned_to);
      const eventId = campaign.event_id ?? null;
      await validateAutomaticPlan(supabase, parsedInput, true);
      const verifiedMedia = new Set<string>();
      for (const post of posts) {
        if (Date.parse(post.planned_at) <= Date.now()) return clientFail(`"${post.title}" needs a future publication time.`);
        const validation = UpdateSocialPostZod.safeParse({ ...post, id: "00000000-0000-4000-8000-000000000000", version: 1,
          status: "scheduled", scheduled_date: "2099-01-01", time_slot: "morning" });
        if (!validation.success) return clientFail(`"${post.title}": ${validation.error.issues[0].message}`);
        const mediaKey = JSON.stringify([post.channel, post.media_items]);
        if (!verifiedMedia.has(mediaKey)) {
          await assertSocialMediaSelection(post.channel, post.media_items);
          verifiedMedia.add(mediaKey);
        }
      }
      const [snapshot, boundary] = eventId ? await Promise.all([
        canonicalEventSnapshot(eventId), readEventCampaignBoundary(supabase, eventId),
      ]) : [{}, null];
      if (boundary && !boundary.hasEligibleOccurrences) return clientFail("The event has no eligible occurrences. Review its schedules before approving.");
      const service = createServiceClient();
      const { data, error } = await service.rpc("approve_new_social_campaign_plan", {
        p_actor: user.id, p_email: user.email ?? "", p_request_id: parsedInput.request_id, p_campaign: campaign,
        p_posts: posts, p_event_version: parsedInput.event_version, p_schedules: parsedInput.schedule_versions,
        p_event_snapshot: snapshot, p_derived_ends_at: boundary?.endsAt ?? null, p_suppressed: parsedInput.suppressed,
      });
      if (error) throw new Error(error.message);
      revalidatePath(REVALIDATE);
      return ok({ campaign: await readCampaign(supabase, data.id as string), adjusted: Number(data.adjusted ?? 0) }, "Campaign approved.");
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error), "Failed to approve the campaign.");
    }
  });

export const createCampaignAndPostNow = actionClient
  .inputSchema(CreateCampaignNowZod)
  .action(async ({ parsedInput }) => {
    try {
      const { supabase, user } = await requirePermission("social", "edit");
      await requirePermission("social", "publish");
      const { campaign, posts, now_posts } = parsedInput;
      const previous = await findSavedPlan(user.id, parsedInput);
      await assertAssignableUser(campaign.default_assigned_to);
      const eventId = campaign.event_id ?? null;
      if (previous?.status !== "active") await validateAutomaticPlan(supabase, parsedInput, true);
      const verified = new Set<string>();
      for (const post of previous?.status === "active" ? [] : posts) {
        if (Date.parse(post.planned_at) <= Date.now()) return clientFail(`"${post.title}" needs a future publication time.`);
        await validateExactPost(post, true, verified);
      }
      const priorNow = previous?.status === "active" ? await createServiceClient().from("social_exact_post_requests").select("request_id,actor_id").in("request_id", now_posts.map(post => post.request_id)) : { data: [], error: null };
      if (priorNow.error) throw new Error(priorNow.error.message);
      const completedRequests = new Set((priorNow.data ?? []).filter(item => item.actor_id === user.id).map(item => item.request_id));
      for (const post of now_posts) {
        if (post.source || post.origin !== "manual") return clientFail("A post-now message must be a new manual post.");
        if (!completedRequests.has(post.request_id)) await validateExactPost(post, true, verified);
      }
      const [snapshot, boundary] = eventId && previous?.status !== "active" ? await Promise.all([canonicalEventSnapshot(eventId), readEventCampaignBoundary(supabase, eventId)]) : [{}, null];
      if (boundary && !boundary.hasEligibleOccurrences) return clientFail("The event has no eligible occurrences. Review its schedules before approving.");
      const { data, error } = await createServiceClient().rpc("approve_and_post_now_campaign", {
        p_actor: user.id, p_email: user.email ?? "", p_request_id: parsedInput.request_id, p_campaign: campaign, p_posts: posts,
        p_event_version: parsedInput.event_version, p_schedules: parsedInput.schedule_versions, p_event_snapshot: snapshot,
        p_derived_ends_at: boundary?.endsAt ?? null, p_suppressed: parsedInput.suppressed, p_now_posts: now_posts,
      });
      if (error) throw new Error(error.message);
      const nowResults = data.posts as { id: string; adjusted: boolean }[];
      const attempts = await Promise.all(nowResults.map(post => post.adjusted ? false : attemptImmediateDelivery(post.id).catch(() => false)));
      const { data: nowStatuses, error: statusError } = await supabase.from("social_posts").select("id,status").in("id", nowResults.map(post => post.id));
      if (statusError) throw new Error("Campaign was saved, but the immediate post statuses could not be loaded. Open the campaign to check them.");
      revalidatePath(REVALIDATE);
      return ok({ campaign: await readCampaign(supabase, data.id), adjusted: Number(data.adjusted ?? 0) + nowResults.filter(post => post.adjusted).length,
        queued: attempts.filter(attempt => !attempt).length, failed: (nowStatuses ?? []).filter(post => post.status === "failed").length });
    } catch (error) { return fail(error instanceof Error ? error.message : String(error), "Failed to approve and post now."); }
  });

export const updateSocialCampaign = actionClient
  .inputSchema(UpdateCampaignZod)
  .action(async ({ parsedInput }) => {
    try {
      const { supabase, user } = await requirePermission("social", "edit");
      await assertAssignableUser(parsedInput.default_assigned_to);
      if (parsedInput.status === "archived") {
        return clientFail("Archive campaigns through the archive action.");
      }
      const { id, version, apply_to_scheduled, ...changes } = parsedInput;
      const { data: existing, error: existingError } = await supabase
        .from("social_campaigns")
        .select("event_id,status,starts_on,ends_on,default_channels,platform_defaults")
        .eq("id", id)
        .single();
      if (existingError) throw new Error(existingError.message);
      if (existing.status !== changes.status) return clientFail("Use the campaign lifecycle controls to change status.");
      const eventId = changes.event_id ?? null;
      const eventChanged = existing.event_id !== eventId;
      if (!eventChanged && eventId && (existing.starts_on !== (changes.starts_on ?? null) || existing.ends_on !== (changes.ends_on ?? null)))
        return clientFail("Event-linked campaign dates are derived from the event.");
      const policyChanged = eventChanged || stableValue(existing.default_channels) !== stableValue(changes.default_channels)
        || stableValue(existing.platform_defaults) !== stableValue(changes.platform_defaults ?? {});
      if (existing.status === "active" && policyChanged) {
        await requirePermission("social", "publish");
        if (eventId) for (const channel of changes.default_channels) {
          const issue = await validateGenerationDefault(channel, changes.platform_defaults ?? {});
          if (issue) return clientFail(`${channel}: ${issue}`);
        }
      }
      let eventVersion: number | null = null;
      let schedules: [string, number, boolean][] = [];
      let snapshot: unknown = {};
      let endsAt: string | null = null;
      let hasOccurrences = true;
      if (eventChanged && eventId) {
        const [event, revisions] = await Promise.all([
          supabase.from("events").select("version").eq("id", eventId).single(),
          supabase.from("event_schedules").select("id,version,cancelled").eq("event_id", eventId).order("id"),
        ]);
        if (event.error || revisions.error) throw new Error(event.error?.message ?? revisions.error?.message);
        eventVersion = event.data.version;
        schedules = (revisions.data ?? []).map(row => [row.id, row.version, row.cancelled]);
        const [boundary, eventSnapshot] = await Promise.all([readEventCampaignBoundary(supabase, eventId), canonicalEventSnapshot(eventId)]);
        endsAt = boundary.endsAt; hasOccurrences = boundary.hasEligibleOccurrences; snapshot = eventSnapshot;
      }
      const args = {
        p_actor: user.id, p_id: id, p_version: version, p_fields: changes, p_event_version: eventVersion,
        p_schedules: schedules, p_event_snapshot: snapshot, p_ends_at: endsAt, p_has_occurrences: hasOccurrences,
      };
      const images = apply_to_scheduled && !eventChanged
        ? await scheduledDefaultImages(existing.platform_defaults ?? {}, changes.platform_defaults ?? {},
          existing.status === "active" && policyChanged && eventId ? changes.default_channels : []) : [];
      const service = createServiceClient();
      const result = images.length
        ? await service.rpc("save_social_campaign_settings_with_images", { ...args, p_images: images })
        : await service.rpc("save_social_campaign_settings_v2", args);
      if (result.error) throw new Error(result.error.message);
      revalidatePath(REVALIDATE, "layout");
      return ok({ campaign: await readCampaign(supabase, id), updatedPosts: images.length ? Number(result.data) : 0 }, "Campaign updated.");
    } catch (error) {
      return fail(
        error instanceof Error ? error.message : String(error),
        "Failed to update campaign.",
      );
    }
  });

const LIFECYCLE_TRANSITIONS = {
  activate: { from: ["draft"], to: "active" },
  pause: { from: ["active"], to: "paused" },
  resume: { from: ["paused"], to: "active" },
  complete: { from: ["active", "paused"], to: "completed" },
} as const;

export const approveSavedCampaignPlan = actionClient
  .inputSchema(ApproveCampaignPlanZod)
  .action(async ({ parsedInput }) => {
    try {
      const { supabase, user } = await requirePermission("social", "edit");
      await requirePermission("social", "publish");
      const service = createServiceClient();
      const previous = await service.from("social_campaign_approval_requests").select("actor_id,campaign_id,expected_version,result").eq("request_id", parsedInput.request_id).maybeSingle();
      if (previous.error) throw new Error(previous.error.message);
      if (previous.data) {
        if (previous.data.actor_id !== user.id || previous.data.campaign_id !== parsedInput.id || previous.data.expected_version !== parsedInput.version)
          return clientFail("Request ID was used for a different approval.");
        return ok({ adjusted: Number(previous.data.result?.adjusted ?? 0) }, "Campaign already approved.");
      }
      const { data: campaign, error: campaignError } = await supabase.from("social_campaigns")
        .select("id,version,event_id,status").eq("id", parsedInput.id).single();
      if (campaignError || !campaign) throw new Error(campaignError?.message ?? "Campaign not found.");
      if (campaign.version !== parsedInput.version || campaign.status !== "draft") return clientFail("Campaign changed. Reload before approving.");
      const { data: posts, error: postError } = await supabase.from("social_posts")
        .select("id,version,title,caption,channel,media_urls,media_alt_texts,hashtags,planned_at")
        .eq("campaign_id", campaign.id).in("status", ["draft", "proposed"]).order("id").limit(501);
      if (postError) throw new Error(postError.message);
      if (!posts?.length || posts.length > 500) return clientFail("Approve a plan with between 1 and 500 posts.");
      const verifiedMedia = new Set<string>();
      for (const post of posts) {
        if (!post.planned_at || Date.parse(post.planned_at) <= Date.now()) return clientFail(`"${post.title}" needs a future publication time.`);
        const media = post.media_urls.map((url: string, index: number) => ({ url, alt_text: post.media_alt_texts[index] ?? "" }));
        const validation = UpdateSocialPostZod.safeParse({ ...post, media_items: media, status: "scheduled", scheduled_date: "2099-01-01", time_slot: "morning" });
        if (!validation.success) return clientFail(`"${post.title}": ${validation.error.issues[0].message}`);
        const key = JSON.stringify([post.channel, media]);
        if (!verifiedMedia.has(key)) { await assertSocialMediaSelection(post.channel, media); verifiedMedia.add(key); }
      }
      let eventVersion: number | null = null;
      let versions: [string, number, boolean][] = [];
      if (campaign.event_id) {
        const [event, schedules] = await Promise.all([
          supabase.from("events").select("version").eq("id", campaign.event_id).single(),
          supabase.from("event_schedules").select("id,version,cancelled").eq("event_id", campaign.event_id).order("id"),
        ]);
        if (event.error || schedules.error) throw new Error(event.error?.message ?? schedules.error?.message);
        eventVersion = event.data.version;
        versions = (schedules.data ?? []).map(row => [row.id, row.version, row.cancelled]);
      }
      const { data, error } = await service.rpc("approve_saved_social_campaign_idempotent", {
        p_actor: user.id, p_email: user.email ?? "", p_request_id: parsedInput.request_id, p_campaign_id: campaign.id, p_version: parsedInput.version,
        p_event_version: eventVersion, p_schedules: versions, p_posts: posts.map(post => ({ id: post.id, version: post.version })),
      });
      if (error) throw new Error(error.message);
      revalidatePath(REVALIDATE);
      return ok({ adjusted: Number(data.adjusted ?? 0) }, "Campaign approved.");
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error), "Failed to approve campaign.");
    }
  });

export const transitionSocialCampaign = actionClient
  .inputSchema(CampaignLifecycleZod)
  .action(async ({ parsedInput }) => {
    try {
      const { supabase } = await requirePermission("social", "publish");
      if (parsedInput.action === "activate") return clientFail("Approve the campaign plan before activation.");
      const transition = LIFECYCLE_TRANSITIONS[parsedInput.action];
      const { data, error } = await supabase
        .from("social_campaigns")
        .update({ status: transition.to })
        .eq("id", parsedInput.id)
        .in("status", [...transition.from])
        .select(SELECT)
        .single();
      if (error) throw new Error(error.message);
      await logAudit(
        supabase,
        "social_campaign",
        parsedInput.id,
        parsedInput.action,
      );
      revalidatePath(REVALIDATE);
      return ok(data as SocialCampaign, `Campaign ${parsedInput.action}d.`);
    } catch (error) {
      return fail(
        error instanceof Error ? error.message : String(error),
        "Failed to change campaign status.",
      );
    }
  });

export const refreshApprovedCampaign = actionClient
  .inputSchema(CampaignIdZod)
  .action(async ({ parsedInput }) => {
    try {
      const { supabase } = await requirePermission("social", "edit");
      await requirePermission("social", "publish");
      const { data, error } = await supabase.from("social_campaigns").select("id").eq("id", parsedInput.id).single();
      if (error || !data) throw new Error(error?.message ?? "Campaign not found.");
      const result = await runApprovedGeneration(createServiceClient(), parsedInput.id);
      if (result.skipped) return clientFail(result.skipped);
      revalidatePath(REVALIDATE);
      return ok(result, "Campaign schedule refreshed.");
    } catch (error) { return fail(error instanceof Error ? error.message : String(error)); }
  });

export const getCampaignSuppressions = actionClient
  .inputSchema(z.object({ id: z.uuid(), page: z.number().int().min(1).max(100).default(1) }))
  .action(async ({ parsedInput }) => {
    try {
      const { supabase } = await requirePermission("social", "view");
      const today = formatInTimeZone(new Date(), "America/Toronto", "yyyy-MM-dd");
      const start = (parsedInput.page - 1) * 50;
      const { data, error } = await supabase.from("social_generation_suppressions")
        .select("source_schedule_id,source_date,milestone,channel,reason,retained_source_date,retained_milestone,retained_channel")
        .eq("campaign_id", parsedInput.id).is("resolved_at", null).gte("source_date", today).lte("source_date", addCalendarDays(today, 118))
        .order("source_date").order("source_schedule_id").order("milestone").order("channel").range(start, start + 50);
      if (error) throw new Error(error.message);
      return ok({ rows: (data ?? []).slice(0, 50), hasMore: (data?.length ?? 0) > 50 });
    } catch (error) { return fail(error instanceof Error ? error.message : String(error)); }
  });

export const generateCampaignProposal = actionClient
  .inputSchema(GenerateCampaignProposalZod)
  .action(async () => {
    try {
      await requirePermission("social", "publish");
      return clientFail("Legacy schedule generation has been replaced by the approved campaign policy. Use Refresh future suggestions.");
    } catch (error) { return fail(error instanceof Error ? error.message : String(error)); }
  });

export const archiveSocialCampaign = actionClient
  .inputSchema(CampaignIdZod)
  .action(async ({ parsedInput }) => {
    try {
      const { supabase } = await requirePermission("social", "delete");
      const { data: campaign, error: campaignError } = await supabase
        .from("social_campaigns")
        .select("status")
        .eq("id", parsedInput.id)
        .single();
      if (campaignError) throw new Error(campaignError.message);
      const { count: postCount, error: countError } = await supabase
        .from("social_posts")
        .select("id", { count: "exact", head: true })
        .eq("campaign_id", parsedInput.id);
      if (countError) throw new Error(countError.message);
      const permanentlyDelete = campaign.status === "draft" && postCount === 0;
      const operation = permanentlyDelete
        ? supabase.from("social_campaigns").delete().eq("id", parsedInput.id)
        : supabase
            .from("social_campaigns")
            .update({ status: "archived" })
            .eq("id", parsedInput.id);
      const { error } = await operation;
      if (error) throw new Error(error.message);
      await logAudit(
        supabase,
        "social_campaign",
        parsedInput.id,
        permanentlyDelete ? "delete" : "archive",
      );
      revalidatePath(REVALIDATE);
      return ok(
        { deleted: permanentlyDelete },
        permanentlyDelete
          ? "Empty draft campaign deleted."
          : "Campaign archived.",
      );
    } catch (error) {
      return fail(
        error instanceof Error ? error.message : String(error),
        "Failed to archive campaign.",
      );
    }
  });

export const resumeWhatsAppPost = actionClient
  .inputSchema(z.object({ id: z.uuid(), version: z.number().int().positive() }))
  .action(async ({ parsedInput }) => {
    try {
      const { supabase } = await requirePermission("social", "publish");
      const { error } = await supabase.rpc("resume_whatsapp_post_after_relink", {
        p_id: parsedInput.id, p_version: parsedInput.version,
      });
      if (error?.code === "40001") return clientFail("This post changed. Reload and try again.");
      if (error) throw new Error(error.message);
      revalidatePath(REVALIDATE);
      try {
        return ok(await readCalendarPost(supabase, parsedInput.id), "WhatsApp post queued for delivery.");
      } catch {
        return ok(null, "WhatsApp post queued for delivery. Reload the calendar to see the result.");
      }
    } catch (error) {
      return fail(error instanceof Error ? error.message : "Unable to resume this WhatsApp post.");
    }
  });

export const reconcileSocialPost = actionClient
  .inputSchema(z.object({ id: z.uuid(), version: z.number().int().positive(), outcome: z.enum(["sent", "draft"]), evidence: z.string().trim().min(5).max(500) }))
  .action(async ({ parsedInput }) => {
    try {
      const { supabase } = await requirePermission("social", "publish");
      const { error } = await supabase.rpc("reconcile_social_post", { p_id: parsedInput.id, p_version: parsedInput.version, p_outcome: parsedInput.outcome, p_evidence: parsedInput.evidence });
      if (error?.code === "40001") return clientFail("This post changed. Reload and try again.");
      if (error) throw new Error(error.message);
      revalidatePath(REVALIDATE);
      try {
        return ok(await readCalendarPost(supabase, parsedInput.id), "Delivery reconciled.");
      } catch {
        return ok(null, "Delivery reconciled. Reload the calendar to see the result.");
      }
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error), "Unable to reconcile delivery.");
    }
  });
