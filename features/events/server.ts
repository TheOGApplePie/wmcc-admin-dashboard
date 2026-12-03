import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { DATABASE_PAGE_SIZE } from "./constants";
import {
  scheduleDates,
  campaignScheduleDates,
  resolvePoster,
  type BaseEvent,
  type Schedule,
  type ScheduleDate,
} from "./domain";
import { formatInTimeZone } from "date-fns-tz";
import { z } from "zod";
import { draftEventFields, scheduleAuthoringFields } from "./schemas";


const SCHEDULE_FIELDS = "id,event_id,label,start_at,end_at,time_zone,poster_url,poster_alt,location,version,recurrence_rule_id,recurrence_rule(frequency,interval,by_weekdays,by_month_day,by_set_position,until,count,exdates)";
const EVENT_FIELDS = "id,title,description,location,poster_url,poster_alt,navigation_slug,cognito_form_id,call_to_action_link,call_to_action_caption,gallery_url,publication_status,version";
export async function readEventAuthoring(supabase: SupabaseClient, id: number) {
  const { data, error } = await supabase.from("event_authoring_drafts").select("format_version,schedules,fields").eq("event_id", id).maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) return null;
  if (data.format_version !== 1) throw new Error("This draft was created by an unsupported editor version.");
  return { schedules: z.array(scheduleAuthoringFields).max(20).parse(data.schedules), fields: data.fields ? draftEventFields.parse(data.fields) : null };
}
export interface ScheduleDateRow
  extends ScheduleDate, Omit<BaseEvent, "id" | "version"> {
  event_id: number;
  id: string;
  schedule_id: string;
  is_recurring: boolean;
}
export interface CalendarSchedule extends Schedule {
  events: BaseEvent;
}
type SocialCalendarSchedule = Pick<Schedule, "id" | "event_id" | "start_at" | "end_at" | "time_zone" | "recurrence_rule"> & {
  events: Pick<BaseEvent, "title" | "publication_status">;
};
export function normalizeSchedule<T extends Pick<Schedule, "recurrence_rule" | "time_zone">>(schedule: T): T {
  const rule = schedule.recurrence_rule;
  if (!rule) return schedule;
  return {
    ...schedule,
    recurrence_rule: {
      ...rule,
      until: rule.until
        ? formatInTimeZone(rule.until, schedule.time_zone, "yyyy-MM-dd")
        : null,
      by_weekdays: rule.by_weekdays?.map((day) => day.toLowerCase()),
      exdates: rule.exdates?.map((day) => day.slice(0, 10)),
    },
  };
}
export async function readCalendarSchedules(
  supabase: SupabaseClient,
  eventId?: number,
  range?: { from: string | null; through: string },
): Promise<CalendarSchedule[]> {
  const rows: CalendarSchedule[] = [];
  for (;;) {
    let query = supabase
      .from("event_schedules")
      .select(`${SCHEDULE_FIELDS},events!inner(${EVENT_FIELDS})`)
      .eq("cancelled", false)
      .neq("events.publication_status", "archived")
      .order("id")
      .range(rows.length, rows.length + DATABASE_PAGE_SIZE - 1);
    if (range) {
      query = query.lt("start_at", range.through);
      // Recurring schedules can overlap even when their anchor has ended.
      if (range.from) query = query.or(`recurrence_rule_id.not.is.null,end_at.gt.${range.from}`);
    }
    if (eventId !== undefined) query = query.eq("event_id", eventId);
    const { data, error } = await query.returns<CalendarSchedule[]>();
    if (error) throw new Error(error.message);
    if (!data?.length) return rows;
    rows.push(...(data as CalendarSchedule[]).map(normalizeSchedule));
    if (data.length < DATABASE_PAGE_SIZE) return rows;
  }
}
/** RRULE dates used transiently by reminders and the dashboard summary. */
export async function readScheduleDates(
  supabase: SupabaseClient,
  from: string | null,
  through: string,
  eventId?: number,
  forCampaign = false,
): Promise<ScheduleDateRow[]> {
  const schedules = await readCalendarSchedules(supabase, eventId, forCampaign ? undefined : { from, through });
  return schedules
    .flatMap((schedule) =>
      (forCampaign ? campaignScheduleDates(schedule, through) : scheduleDates(schedule, { from, through }))
        .filter(
          (date) =>
            !date.cancelled &&
            (!from || Date.parse(date.end_at) > Date.parse(from)) &&
            (forCampaign || Date.parse(date.start_at) < Date.parse(through)),
        )
        .map((date) => ({
          ...schedule.events,
          ...date,
          ...resolvePoster(schedule.events, schedule),
          location: schedule.location ?? schedule.events.location,
          id: `${schedule.id}:${date.original_key}`,
          event_id: schedule.event_id,
          schedule_id: schedule.id,
          is_recurring: Boolean(schedule.recurrence_rule),
        })),
    )
    .sort(
      (a, b) =>
        Date.parse(a.start_at) - Date.parse(b.start_at) ||
        a.id.localeCompare(b.id),
    );
}

/** Only the fields needed by event markers are read for the visible social-calendar range. */
export async function readSocialCalendarEvents(supabase: SupabaseClient, from: string, through: string, eventId?: number) {
  const schedules: SocialCalendarSchedule[] = [];
  for (;;) {
    let query = supabase.from("event_schedules")
      .select("id,event_id,start_at,end_at,time_zone,recurrence_rule(frequency,interval,by_weekdays,by_month_day,by_set_position,until,count,exdates),events!inner(title,publication_status)")
      .eq("cancelled", false).neq("events.publication_status", "archived")
      .lt("start_at", through).or(`recurrence_rule_id.not.is.null,end_at.gt.${from}`)
      .order("id").range(schedules.length, schedules.length + DATABASE_PAGE_SIZE - 1);
    if (eventId !== undefined) query = query.eq("event_id", eventId);
    const { data, error } = await query.returns<SocialCalendarSchedule[]>();
    if (error) throw new Error(error.message);
    if (!data?.length) break;
    schedules.push(...data.map(normalizeSchedule));
    if (data.length < DATABASE_PAGE_SIZE) break;
  }
  return schedules.flatMap(schedule => scheduleDates(schedule, { from, through })
    .filter(date => !date.cancelled && Date.parse(date.end_at) > Date.parse(from) && Date.parse(date.start_at) < Date.parse(through))
    .map(date => ({ id: `${schedule.id}:${date.original_key}`, eventId: schedule.event_id, title: schedule.events.title,
      start: date.start_at, end: date.end_at, status: schedule.events.publication_status })))
    .sort((a, b) => Date.parse(a.start) - Date.parse(b.start) || a.id.localeCompare(b.id));
}
export interface ScheduleException {
  id: string;
  source_schedule_id: string;
  source_rule_id: number;
  excluded_date: string;
  replacement_schedule_id: string | null;
}
export async function readScheduleExceptions(
  supabase: SupabaseClient,
  eventId: number,
): Promise<ScheduleException[]> {
  const rows: ScheduleException[] = [];
  for (;;) {
    const { data, error } = await supabase
      .from("event_schedule_exceptions")
      .select("id,source_schedule_id,source_rule_id,excluded_date,replacement_schedule_id")
      .eq("event_id", eventId)
      .order("excluded_date")
      .order("id")
      .range(rows.length, rows.length + DATABASE_PAGE_SIZE - 1);
    if (error) throw new Error(error.message);
    if (!data?.length) return rows;
    rows.push(...data);
    if (data.length < DATABASE_PAGE_SIZE) return rows;
  }
}
export async function readEventHeader(supabase: SupabaseClient, id: number) {
  const [event, campaign] = await Promise.all([
    supabase.from("events").select(EVENT_FIELDS).eq("id", id).maybeSingle(),
    supabase.from("social_campaigns").select("id,name,status").eq("event_id", id).maybeSingle(),
  ]);
  if (event.error || campaign.error) throw new Error(event.error?.message ?? campaign.error?.message);
  return { event: event.data as BaseEvent | null, campaign: campaign.data };
}

export async function readEventSchedules(supabase: SupabaseClient, id: number, activeOnly = false): Promise<Schedule[]> {
  let query = supabase.from("event_schedules").select(SCHEDULE_FIELDS).eq("event_id", id);
  if (activeOnly) query = query.eq("cancelled", false);
  const { data, error } = await query.order("start_at").returns<Schedule[]>();
  if (error) throw new Error(error.message);
  return (data ?? []).map(normalizeSchedule);
}

export async function readEventSchedule(supabase: SupabaseClient, eventId: number, id: string): Promise<Schedule | null> {
  const { data, error } = await supabase.from("event_schedules").select(SCHEDULE_FIELDS)
    .eq("event_id", eventId).eq("id", id).maybeSingle();
  if (error) throw new Error(error.message);
  return data ? normalizeSchedule(data as unknown as Schedule) : null;
}
