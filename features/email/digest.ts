import "server-only";

import type { SupabaseClient } from "@supabase/supabase-js";
import { Temporal } from "temporal-polyfill";
import { DATABASE_PAGE_SIZE } from "@/features/events/constants";
import { resolvePoster, scheduleDates, type Schedule } from "@/features/events/domain";
import { normalizeSchedule } from "@/features/events/server";

const zone = "America/Toronto";
const excerptLimit = 250;

type DigestSchedule = Schedule & {
  events: {
    title: string;
    description: string | null;
    poster_url: string | null;
    poster_alt: string;
    navigation_slug: string | null;
    cognito_form_id: string | null;
    registration_availability: { closed: boolean; reopen_at: string | null } | null;
  };
};

type DigestEvent = {
  eventId: number;
  title: string;
  dates: string[];
  poster: string | null;
  posterAlt: string;
  eventUrl: string | null;
  registrationUrl: string | null;
  description: string | null;
  recurring: boolean;
};

function excerpt(description: string | null) {
  const plain = description?.replace(/<[^>]*>/g, " ").replace(/&nbsp;/gi, " ").replace(/\s+/g, " ").trim();
  if (!plain) return null;
  const sentences = new Intl.Segmenter("en-CA", { granularity: "sentence" }).segment(plain);
  let result = "";
  for (const { segment } of sentences) {
    const sentence = segment.trim();
    if (!/[.!?]["”')\]]?$/.test(sentence)) break;
    const next = [result, sentence].filter(Boolean).join(" ");
    if (next.length > excerptLimit) break;
    result = next;
  }
  return result || null;
}

function safePoster(value: string | null) {
  if (!value) return null;
  const url = URL.parse(value);
  return url?.protocol === "https:" ? url.href : null;
}

export async function readDigestPreview(supabase: SupabaseClient, issueDate: Temporal.PlainDate) {
  const dateBoundary = (date: Temporal.PlainDate) => date.toZonedDateTime(zone).toInstant();
  const cutoff = dateBoundary(issueDate);
  const from = dateBoundary(issueDate.subtract({ days: 30 }));
  const through = dateBoundary(issueDate.add({ days: 30 }));
  const range = { from: from.toString(), through: through.toString() };
  const past = new Map<number, DigestEvent>();
  const upcoming = new Map<number, DigestEvent>();
  for (let offset = 0; ; offset += DATABASE_PAGE_SIZE) {
    const { data, error } = await supabase.from("event_schedules")
      .select("id,event_id,start_at,end_at,time_zone,poster_url,poster_alt,recurrence_rule(frequency,interval,by_weekdays,by_month_day,by_set_position,until,count,exdates),events!inner(title,description,poster_url,poster_alt,navigation_slug,cognito_form_id,registration_availability(closed,reopen_at))")
      .eq("cancelled", false)
      .eq("events.publication_status", "published")
      .lt("start_at", range.through)
      .or(`recurrence_rule_id.not.is.null,end_at.gt.${range.from}`)
      .order("id")
      .range(offset, offset + DATABASE_PAGE_SIZE - 1)
      .returns<DigestSchedule[]>();
    if (error) throw new Error("Unable to load events for the Digest preview.");

    for (const row of data ?? []) {
      const schedule = normalizeSchedule(row);
      const event = schedule.events;
      const photo = resolvePoster(event, schedule);
      const url = event.navigation_slug ? `https://wmcc.ca/events/${encodeURIComponent(event.navigation_slug)}` : null;
      const availability = event.registration_availability;
      const canRegister = Boolean(event.cognito_form_id) && (!availability?.closed ||
        Boolean(availability.reopen_at && Date.parse(availability.reopen_at) <= cutoff.epochMilliseconds));
      for (const date of scheduleDates(schedule, range)) {
        const instant = Temporal.Instant.from(date.start_at);
        if (date.cancelled || Temporal.Instant.compare(instant, from) < 0 || Temporal.Instant.compare(instant, through) >= 0) continue;
        const isUpcoming = Temporal.Instant.compare(instant, cutoff) >= 0;
        const section = isUpcoming ? upcoming : past;
        const existing = section.get(schedule.event_id);
        if (existing) {
          existing.dates.push(date.start_at);
          existing.recurring ||= Boolean(schedule.recurrence_rule);
          continue;
        }
        section.set(schedule.event_id, {
          eventId: schedule.event_id,
          title: event.title,
          dates: [date.start_at],
          poster: safePoster(photo.poster_url),
          posterAlt: photo.poster_alt ?? "",
          eventUrl: url,
          registrationUrl: isUpcoming && canRegister && url ? `${url}#sign-up-form` : null,
          description: isUpcoming ? excerpt(event.description) : null,
          recurring: Boolean(schedule.recurrence_rule),
        });
      }
    }
    if (!data || data.length < DATABASE_PAGE_SIZE) break;
  }
  for (const [eventId, event] of past) {
    const future = upcoming.get(eventId);
    if (future && (event.recurring || future.recurring)) past.delete(eventId);
  }
  const sort = (section: Map<number, DigestEvent>) => [...section.values()]
    .map(event => ({ ...event, dates: event.dates.sort((a,b) => Date.parse(a)-Date.parse(b)) }))
    .sort((a,b) => Date.parse(a.dates[0])-Date.parse(b.dates[0]) || a.eventId-b.eventId);
  return { past: sort(past), upcoming: sort(upcoming) };
}
