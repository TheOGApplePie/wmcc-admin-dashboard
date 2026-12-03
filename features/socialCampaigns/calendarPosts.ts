import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { SocialPostQuery } from "./lib/query";
import type { z } from "zod";
import type { SocialCalendarPost } from "@/app/schemas/socialCampaigns";

export const CALENDAR_POST_FIELDS = "id,campaign_id,version,needs_review,review_reason,title,caption,media_urls,media_alt_texts,hashtags,channel,schedule_platform,scheduled_date,time_slot,scheduled_at,planned_at,post_kind,cancellation_request_id,status,publisher_user_id,attempt_count,retryable,reconciliation_required,next_attempt_at,provider_error,external_id,provider_processing_started_at,social_campaigns!inner(name,status),social_post_approval_handoffs(status,revision_message)";
type PostRow = Omit<SocialCalendarPost, "campaign_name" | "campaign_status" | "post_title" | "media_items"> & {
  title: string; media_urls: string[]; media_alt_texts: string[];
  social_campaigns: { name: string; status: SocialCalendarPost["campaign_status"] };
  social_post_approval_handoffs: SocialCalendarPost["approval_handoff"];
};
export function calendarPost(row: PostRow): SocialCalendarPost {
  const { title, media_urls, media_alt_texts, social_campaigns, social_post_approval_handoffs, ...post } = row;
  return { ...post, approval_handoff: social_post_approval_handoffs, post_title: title, campaign_name: social_campaigns.name, campaign_status: social_campaigns.status,
    media_items: media_urls.map((url, index) => ({ url, alt_text: media_alt_texts[index] ?? "" })) };
}
export async function readCalendarPost(supabase: SupabaseClient, id: string): Promise<SocialCalendarPost> {
  const { data, error } = await supabase.from("social_posts").select(CALENDAR_POST_FIELDS).eq("id", id).single();
  if (error) throw new Error(error.message);
  return calendarPost(data as unknown as PostRow);
}

export type CalendarPostSummary = Pick<SocialCalendarPost,
  "id" | "campaign_id" | "campaign_status" | "version" | "needs_review" | "post_title" |
  "schedule_platform" | "scheduled_date" | "time_slot" | "scheduled_at" | "planned_at" | "status" |
  "provider_processing_started_at" | "retryable" | "next_attempt_at" | "external_id"
>;

export const CALENDAR_SUMMARY_FIELDS = "id,campaign_id,version,needs_review,title,schedule_platform,scheduled_date,time_slot,scheduled_at,planned_at,status,provider_processing_started_at,retryable,next_attempt_at,external_id,social_campaigns!inner(status)";

type SummaryRow = Omit<CalendarPostSummary, "post_title" | "campaign_status"> & {
  title: string;
  social_campaigns: { status: CalendarPostSummary["campaign_status"] };
};

export function calendarSummary({ title, social_campaigns, ...post }: SummaryRow): CalendarPostSummary {
  return { ...post, post_title: title, campaign_status: social_campaigns.status };
}

export async function readCalendarPosts(supabase: SupabaseClient, input: z.output<typeof SocialPostQuery>) {
  let query = supabase
    .from("social_posts")
    .select(CALENDAR_POST_FIELDS, { count: "exact" });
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
  if (input.copySourceId || input.copyTargets) {
    const { data: allowed, error: permissionError } = await supabase.rpc(
      "has_perm",
      { p_module: "social", p_action: "publish" },
    );
    if (permissionError) throw new Error(permissionError.message);
    query = query
      .not("social_campaigns.status", "in", "(archived,completed)");
    if (input.copySourceId) query = query.neq("id", input.copySourceId);
    query = query.is("provider_processing_started_at", null);
    query = allowed
      ? query.or(
          `status.in.(draft,proposed),and(status.eq.failed,retryable.eq.false,next_attempt_at.is.null,external_id.is.null),and(status.eq.scheduled,scheduled_at.gt.${new Date().toISOString()})`,
        )
      : query.or("status.in.(draft,proposed),and(status.eq.failed,retryable.eq.false,next_attempt_at.is.null,external_id.is.null)");
  }
  // Default reads are bounded to the current calendar month, including its grid padding.
  // Campaign-specific lists are separately paginated and include unscheduled drafts.
  if (!input.campaignId && !input.from && !input.through) {
    const now = new Date();
    input.from = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), -6),
    )
      .toISOString()
      .slice(0, 10);
    input.through = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 8),
    )
      .toISOString()
      .slice(0, 10);
  }
  if (input.from) query = query.gte("scheduled_date", input.from);
  if (input.through) query = query.lt("scheduled_date", input.through);
  const { data, error, count } = await query
    .order("scheduled_date", { nullsFirst: false })
    .order("display_at", { nullsFirst: false })
    .order("id")
    .range(
      (input.page - 1) * input.pageSize,
      input.page * input.pageSize - 1,
    );
  if (error) throw new Error(error.message);
  const deliveries = (data ?? []).map((row) =>
    calendarPost(row as unknown as Parameters<typeof calendarPost>[0]),
  );
  return {
    posts: deliveries,
    total: count ?? 0,
    hasMore: input.page * input.pageSize < (count ?? 0),
  };
}
