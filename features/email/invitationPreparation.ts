import "server-only";

import type { SupabaseClient } from "@supabase/supabase-js";
import { Temporal } from "temporal-polyfill";
import { z } from "zod";
import { DATABASE_PAGE_SIZE } from "@/features/events/constants";
import { scheduleDates, type Schedule } from "@/features/events/domain";
import { normalizeSchedule } from "@/features/events/server";
import { escapeHtml, htmlParagraphs } from "./emailHtml";

const zone = "America/Toronto";
const candidate = z.object({
  campaign_id: z.uuid(), event_id: z.number().int().positive(),
  communication_id: z.uuid(), revision: z.number().int().positive(),
  offset_days: z.number().int().min(-365).max(0), delivery_time: z.string(),
  title: z.string(), slug: z.string().min(1), event_version: z.number().int().positive(),
  subject: z.string().min(1), body: z.string(),
});
const formatDate = new Intl.DateTimeFormat("en-CA",{timeZone: zone,dateStyle: "full",timeStyle: "short"});

function invitationHtml(config: z.infer<typeof candidate>, start: string) {
  const title = escapeHtml(config.title);
  const url = `https://wmcc.ca/events/${encodeURIComponent(config.slug)}#sign-up-form`;
  return '<!doctype html><html lang="en"><body style="margin:0;padding:24px;font-family:Arial,sans-serif">' +
    `<main style="margin:auto;max-width:640px"><h1>${escapeHtml(config.subject)}</h1>` +
    htmlParagraphs(config.body) +
    `<h2>${title}</h2><p>${escapeHtml(formatDate.format(new Date(start)))}</p>` +
    `<p><a href="${escapeHtml(url)}">Register for ${title}</a></p>` +
    '<p><a href="{$unsubscribe}">Unsubscribe</a></p></main></body></html>';
}

export async function prepareRecurringInvitations(supabase: SupabaseClient, cutoff: string) {
  const now = Temporal.Instant.from(cutoff).toZonedDateTimeISO(zone);
  const first = now.subtract({ minutes: 20 });
  const last = now.add({ hours: 2 });
  let after: string | null = null;
  const summary = { campaigns: 0, prepared: 0, failed: 0 };
  for (;;) {
    const { data,error } = await supabase.rpc("email_invitation_candidates",{p_after: after,p_limit: 25});
    if (error) throw new Error("invitation_candidates_read");
    const configs = z.array(candidate).parse(data);
    for (const config of configs) {
      summary.campaigns++;
      try {
        const occurrenceFirst = first.toPlainDate().subtract({ days: config.offset_days });
        const occurrenceLast = last.toPlainDate().subtract({ days: config.offset_days });
        const boundary = (date: Temporal.PlainDate) => date.toZonedDateTime(zone).toInstant().toString();
        const range = { from: boundary(occurrenceFirst), through: boundary(occurrenceLast.add({ days: 1 })) };
        for (let offset = 0; ; offset += DATABASE_PAGE_SIZE) {
          const schedules = await supabase.from("event_schedules")
            .select("id,event_id,start_at,end_at,time_zone,version,recurrence_rule(frequency,interval,by_weekdays,by_month_day,by_set_position,until,count,exdates)")
            .eq("event_id",config.event_id).eq("cancelled",false).not("recurrence_rule_id","is",null)
            .lt("start_at",range.through).order("id").range(offset,offset + DATABASE_PAGE_SIZE - 1).returns<Schedule[]>();
          if (schedules.error) throw new Error("invitation_schedule_read");
          for (const raw of schedules.data ?? []) {
            const schedule = normalizeSchedule(raw);
            for (const occurrence of scheduleDates(schedule,range)) {
              if (occurrence.cancelled) continue;
              const start = Temporal.Instant.from(occurrence.start_at);
              const delivery = start.toZonedDateTimeISO(zone).toPlainDate().add({ days: config.offset_days })
                .toPlainDateTime(config.delivery_time).toZonedDateTime(zone);
              if (delivery.epochMilliseconds <= first.epochMilliseconds ||
                  delivery.epochMilliseconds > last.epochMilliseconds ||
                  delivery.epochMilliseconds >= start.epochMilliseconds || start.epochMilliseconds <= now.epochMilliseconds) continue;
              const saved = await supabase.rpc("save_prepared_email_invitation", {
                p_campaign_id: config.campaign_id,p_communication_id: config.communication_id,p_revision: config.revision,
                p_event_version: config.event_version,p_schedule_id: schedule.id,p_schedule_version: schedule.version,
                p_occurrence_date: occurrence.original_key,p_start_at: occurrence.start_at,p_delivery_at: delivery.toInstant().toString(),
                p_html: invitationHtml(config,occurrence.start_at),
              });
              if (saved.error) throw new Error("invitation_execution_save");
              if (saved.data) summary.prepared++;
            }
          }
          if (!schedules.data || schedules.data.length < DATABASE_PAGE_SIZE) break;
        }
      } catch {
        summary.failed++;
      }
    }
    if (configs.length < 25) return summary;
    after = configs[configs.length - 1].campaign_id;
  }
}
