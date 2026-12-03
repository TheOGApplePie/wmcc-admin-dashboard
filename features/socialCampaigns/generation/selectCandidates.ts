import type { SocialPostChannel } from "@/app/schemas/socialCampaigns";

export type GenerationCandidate = {
  source: { scheduleId: string; sourceDate: string; occurrenceAt: string };
  days: number; channel: SocialPostChannel; date: string; scheduledAt: string;
};
export type ExistingGenerationPost = { source_schedule_id: string | null; source_date: string | null; reminder_milestone: string | null;
  channel: SocialPostChannel; status: string; scheduled_date: string | null; schedule_platform: string; source_occurrence_at: string | null; needs_review?: boolean; plan_origin?: string };
type Suppression = { schedule_id: string; source_date: string; milestone: number; channel: SocialPostChannel };
const legacy: Record<string, number> = { two_weeks: 14, ten_days: 10, one_week: 7, four_days: 4, two_days: 2, event_day: 0 };
const identity = (schedule: string, date: string, days: number, channel: string) => `${schedule}:${date}:${days}:${channel}`;
function platform(channel: SocialPostChannel) {
  if (channel.startsWith("instagram_")) return "instagram";
  return channel === "whatsapp" ? "whatsapp" : "tiktok";
}

/** A stored identity always wins, and automatic reminders from different occurrences cannot share a platform/date. */
export function selectCandidates<T extends GenerationCandidate>(candidates: T[], existing: ExistingGenerationPost[], suppressed: Suppression[], recoverable: Suppression[] = []): T[] {
  const used = new Set(suppressed.map(item => identity(item.schedule_id, item.source_date, item.milestone, item.channel)));
  const recoverableKeys = new Set(recoverable.map(item => identity(item.schedule_id, item.source_date, item.milestone, item.channel)));
  const owners = new Map<string, ExistingGenerationPost>();
  for (const item of existing) {
    if (!item.source_schedule_id || !item.source_date || !item.reminder_milestone) continue;
    const days = legacy[item.reminder_milestone] ?? Number(item.reminder_milestone);
    const key = identity(item.source_schedule_id, item.source_date, days, item.channel);
    if (Number.isFinite(days) && !(item.status === "cancelled" && recoverableKeys.has(key))) used.add(key);
    if (item.status !== "cancelled" && !item.needs_review && item.plan_origin !== "customized" && item.scheduled_date) owners.set(`${item.schedule_platform}:${item.scheduled_date}`, item);
  }
  return candidates.filter(item => {
    const key = identity(item.source.scheduleId, item.source.sourceDate, item.days, item.channel);
    if (used.has(key)) return false;
    const group = `${platform(item.channel)}:${item.date}`;
    const owner = owners.get(group);
    if (owner && `${owner.source_schedule_id}:${owner.source_date}` !== `${item.source.scheduleId}:${item.source.sourceDate}`) {
      const canReplace = owner.plan_origin === "automatic" && owner.status === "scheduled"
        && owner.source_occurrence_at && Date.parse(item.source.occurrenceAt) < Date.parse(owner.source_occurrence_at);
      if (!canReplace) return false;
    }
    used.add(key);
    return true;
  });
}
