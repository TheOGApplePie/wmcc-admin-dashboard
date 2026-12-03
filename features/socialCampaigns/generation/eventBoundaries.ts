import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { Temporal } from "temporal-polyfill";
import { readEventSchedules } from "@/features/events/server";
import { scheduleDates } from "@/features/events/domain";

/** Calculate finite recurrence ends with the canonical recurrence implementation. */
export async function readEventCampaignBoundary(supabase: SupabaseClient, eventId: number) {
  const schedules = await readEventSchedules(supabase, eventId, true);
  let lastEnd: string | null = null;
  let openEnded = false;
  for (const schedule of schedules) {
    if (schedule.recurrence_rule && !schedule.recurrence_rule.count && !schedule.recurrence_rule.until) {
      openEnded = true;
      continue;
    }
    for (const occurrence of scheduleDates(schedule)) {
      if (!occurrence.cancelled && (!lastEnd || Temporal.Instant.compare(occurrence.end_at, lastEnd) > 0)) lastEnd = occurrence.end_at;
    }
  }
  return { endsAt: openEnded ? null : lastEnd, hasEligibleOccurrences: openEnded || lastEnd !== null };
}
