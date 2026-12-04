import {
  SOCIAL_SLOT_TIMES,
  type SchedulePlatform,
  type SocialChannel,
  type SocialTimeSlot,
} from "./types";

export function schedulePlatformFor(channel: SocialChannel): SchedulePlatform {
  if (channel.startsWith("instagram_")) return "instagram";
  if (channel === "whatsapp") return "whatsapp";
  return "tiktok";
}

export function scheduledAtFor(date: string, slot: SocialTimeSlot): string {
  const instant = new Date(`${date}T${SOCIAL_SLOT_TIMES[slot]}Z`);
  if (slot === "evening") instant.setUTCDate(instant.getUTCDate() + 1);
  return instant.toISOString();
}

/** Display legacy slot records as an exact Toronto-local time as well. */
export function formatPostTime(post: { scheduled_at?: string | null; planned_at?: string | null; scheduled_date?: string | null; time_slot?: SocialTimeSlot | null }): string {
  const instant = post.scheduled_at ?? post.planned_at ?? (post.scheduled_date && post.time_slot ? scheduledAtFor(post.scheduled_date, post.time_slot) : null);
  return instant ? new Intl.DateTimeFormat("en-CA", { timeZone: "America/Toronto", dateStyle: "medium", timeStyle: "short" }).format(new Date(instant)) : "Unscheduled";
}
