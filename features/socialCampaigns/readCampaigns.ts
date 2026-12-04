import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { CampaignStatus, SocialCampaign, SocialCampaignSummary } from "@/app/schemas/socialCampaigns";

export const SELECT =
  "*, events(title, publication_status, event_schedules(id, recurrence_rule_id)), social_campaign_approval_handoffs(status,revision_message)";

export async function readCampaigns(supabase: SupabaseClient, status: CampaignStatus | "current" | "all", page: number) {
  let query = supabase
    .from("social_campaigns")
    .select("id,name,description,status,created_at,event_id,social_campaign_approval_handoffs(status,revision_message)", { count: "exact" });
  if (status === "current")
    query = query.neq("status", "archived");
  else if (status !== "all")
    query = query.eq("status", status);
  const { data, error, count } = await query
    .order("created_at", { ascending: false })
    .order("id")
    .range((page - 1) * 30, page * 30 - 1);
  if (error) throw new Error(error.message);
  return { campaigns: (data ?? []) as unknown as SocialCampaignSummary[], total: count ?? 0 };
}

export async function readCampaign(supabase: SupabaseClient, id: string) {
  const { data, error } = await supabase.from("social_campaigns").select(SELECT).eq("id", id).single();
  if (error) throw new Error(error.message);
  return data as SocialCampaign;
}
