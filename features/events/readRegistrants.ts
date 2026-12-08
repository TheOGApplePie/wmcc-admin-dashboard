import "server-only";
import { randomUUID } from "node:crypto";
import { createClient } from "@/utils/supabase/server";
import { lastCompletedScheduleDate, type Schedule } from "./domain";
import { DATABASE_PAGE_SIZE } from "./constants";
import { normalizeSchedule } from "./server";
import type { Availability } from "./components/RegistrationAvailability";

export async function readRegistrants({
  eventId, page, pageSize, columnPage, columnPageSize,
}: {
  eventId: number;
  page: number;
  pageSize: number;
  columnPage: number;
  columnPageSize: number;
}) {
  const supabase = await createClient();
  const startedAt = performance.now();
  const logRead = (rpcCount: number, outcome: string) => {
    if (process.env.WMCC_LOG_REGISTRATION_READS !== "true") return;
    console.info(JSON.stringify({
      operation: "registrants.read",
      runId: randomUUID(),
      timestamp: new Date().toISOString(),
      durationMs: Math.round(performance.now() - startedAt),
      rpcCount,
      retryCount: 0,
      outcome,
    }));
  };
  const { data: availability, error: availabilityError } = await supabase.rpc("registration_availability_status", { p_event_id: eventId }).single<Availability>();
  if (availabilityError || !availability) {
    logRead(1, availabilityError?.code === "42501" ? "denied" : "availability_error");
    throw new Error("Unable to load registration availability.");
  }
  const { data, error } = await supabase.rpc("event_registration_table", {
    p_event_id: eventId, p_page: page, p_page_size: pageSize,
    p_column_page: columnPage, p_column_page_size: columnPageSize,
  }).single<{ total: number; registrations: unknown; column_total: number; columns: unknown }>();
  let outcome = "ok";
  if (error?.code === "42501") outcome = "denied";
  else if (error) outcome = "table_error";
  logRead(2, outcome);
  return { availability, data, error };
}

export async function readSignupsSinceLastSession(eventId: number) {
  const supabase = await createClient();
  const cutoff = new Date().toISOString();
  let lastEnd: string | null = null;
  type Candidate = Pick<Schedule, "start_at" | "end_at" | "time_zone" | "recurrence_rule">;
  for (let offset = 0; ; offset += DATABASE_PAGE_SIZE) {
    const schedules = await supabase.from("event_schedules")
      .select("start_at,end_at,time_zone,recurrence_rule(frequency,interval,by_weekdays,by_month_day,by_set_position,until,count,exdates)")
      .eq("event_id",eventId).eq("cancelled",false).lte("end_at",cutoff)
      .order("id").range(offset,offset+DATABASE_PAGE_SIZE-1).returns<Candidate[]>();
    if (schedules.error) throw new Error("Unable to find the last event session.");
    for (const schedule of schedules.data ?? []) {
      const occurrence = lastCompletedScheduleDate(normalizeSchedule(schedule),cutoff);
      if (occurrence && (!lastEnd || Date.parse(occurrence.end_at)>Date.parse(lastEnd))) {
        lastEnd = occurrence.end_at;
      }
    }
    if (!schedules.data || schedules.data.length<DATABASE_PAGE_SIZE) break;
  }
  if (!lastEnd || Date.parse(lastEnd) >= Date.parse(cutoff)) return null;
  const { data,error } = await supabase.rpc("event_signups_since", {
    p_event_id: eventId, p_since: lastEnd, p_through: cutoff,
  });
  if (error) throw new Error("Unable to count signups since the last session.");
  return { count: Number(data), lastEnd };
}
