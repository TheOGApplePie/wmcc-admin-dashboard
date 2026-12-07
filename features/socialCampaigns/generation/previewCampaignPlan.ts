import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { Temporal } from "temporal-polyfill";
import { DATABASE_PAGE_SIZE } from "@/features/events/constants";
import { readScheduleDates } from "@/features/events/server";
import type { SocialPostChannel } from "@/app/schemas/socialCampaigns";
import { planMilestones } from "../scheduling/exactPlanning";
import { scheduledAtFor } from "../scheduling/slots";
import type { SchedulePlatform, SocialTimeSlot } from "../scheduling/types";

async function readReservations(supabase: SupabaseClient, today: string, through: string, end: Temporal.Instant) {
  const occupied: { platform: SchedulePlatform; scheduledAt: string }[] = [];
  for (let offset = 0; ; offset += DATABASE_PAGE_SIZE) {
    const { data, error } = await supabase.from("social_posts")
      .select("schedule_platform,scheduled_at,scheduled_date,time_slot,status")
      .in("status", ["proposed", "scheduled", "due", "processing", "provider_processing", "sent"])
      .gte("scheduled_date", today).lte("scheduled_date", through)
      .order("id").range(offset, offset + DATABASE_PAGE_SIZE - 1);
    if (error) throw new Error(error.message);
    for (const row of data ?? []) {
      const scheduledAt = row.scheduled_at ?? (row.scheduled_date && row.time_slot
        ? scheduledAtFor(row.scheduled_date, row.time_slot as SocialTimeSlot) : null);
      if (scheduledAt && Temporal.Instant.compare(scheduledAt, end) < 0)
        occupied.push({ platform: row.schedule_platform as SchedulePlatform, scheduledAt });
    }
    if (!data || data.length < DATABASE_PAGE_SIZE) return occupied;
  }
}

/** Builds a bounded, non-persistent creation preview. The commit must revalidate it. */
export async function previewCampaignPlan(supabase: SupabaseClient, input: {
  eventId: number; channels: SocialPostChannel[]; horizonDays: number; now?: string;
}) {
  const now = Temporal.Instant.from(input.now ?? new Date().toISOString());
  const today = now.toZonedDateTimeISO("America/Toronto").toPlainDate();
  // A session earlier today still blocks later sessions' reminders today.
  const dayStart = today.toPlainDateTime("00:00").toZonedDateTime("America/Toronto").toInstant();
  const through = today.add({ days: input.horizonDays - 1 });
  const end = through.add({ days: 1 }).toPlainDateTime("00:00").toZonedDateTime("America/Toronto").toInstant();
  const occurrenceEnd = through.add({ days: 29 }).toPlainDateTime("00:00").toZonedDateTime("America/Toronto").toInstant();
  const [eventResult, occurrences, scheduleVersions] = await Promise.all([
    supabase.from("events").select("id,title,version,publication_status").eq("id", input.eventId).maybeSingle(),
    readScheduleDates(supabase, dayStart.toString(), occurrenceEnd.toString(), input.eventId),
    supabase.from("event_schedules").select("id,version,cancelled").eq("event_id", input.eventId).order("id"),
  ]);
  if (eventResult.error) throw new Error(eventResult.error.message);
  if (scheduleVersions.error) throw new Error(scheduleVersions.error.message);
  if (!eventResult.data || eventResult.data.publication_status === "archived") throw new Error("Event is unavailable.");

  const occupied = await readReservations(supabase, today.toString(), through.toString(), end);
  return {
    event: eventResult.data,
    scheduleVersions: (scheduleVersions.data ?? []).map(row => [row.id, row.version, row.cancelled] as [string, number, boolean]),
    sources: occurrences.map(item => ({ id: item.id, scheduleId: item.schedule_id, sourceDate: item.original_key, startAt: item.start_at })),
    startsOn: today.toString(),
    through: through.toString(),
    ...planMilestones({
      occurrences: occurrences.map(item => ({ id: item.id, startAt: item.start_at })),
      channels: input.channels, startsOn: today.toString(), from: today.toString(),
      through: through.toString(), now: now.toString(), occupied,
    }),
  };
}
