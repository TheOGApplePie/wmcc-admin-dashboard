import "server-only";

import type { SupabaseClient } from "@supabase/supabase-js";
import { Temporal } from "temporal-polyfill";
import { z } from "zod";
import { escapeHtml, htmlParagraphs } from "./emailHtml";
import { readDigestPreview } from "./digest";

const timezone = "America/Toronto";
const approved = z.object({
  revision: z.number().int().positive(),
  subject: z.string().min(1),
  sender: z.email(),
  body: z.string(),
});

export async function prepareDueDigest(supabase: SupabaseClient, cutoff: string) {
  const campaign = await supabase.from("email_campaigns")
    .select("id,digest_day,digest_time").eq("is_digest", true)
    .eq("digest_preparation_enabled", true).maybeSingle();
  if (campaign.error) throw new Error("digest_configuration_read");
  if (!campaign.data) return "disabled";

  const now = Temporal.Instant.from(cutoff).toZonedDateTimeISO(timezone);
  const date = now.toPlainDate().with({ day: Math.min(campaign.data.digest_day, now.daysInMonth) });
  const delivery = date.toPlainDateTime(campaign.data.digest_time).toZonedDateTime(timezone);
  const minutesUntil = (delivery.epochMilliseconds - now.epochMilliseconds) / 60000;
  if (minutesUntil < 0 || minutesUntil > 24 * 60) return "outside_window";
  const key = date.toPlainYearMonth().toString();
  const existing = await supabase.from("email_executions").select("id")
    .eq("campaign_id", campaign.data.id).eq("kind", "digest").eq("execution_key", key).maybeSingle();
  if (existing.error) throw new Error("digest_execution_read");
  if (existing.data) return "already_prepared";

  const communication = await supabase.from("email_communications").select("id")
    .eq("campaign_id", campaign.data.id).order("created_at").order("id").limit(1).maybeSingle();
  if (communication.error) throw new Error("digest_communication_read");
  if (!communication.data) return "not_approved";
  const revision = await supabase.rpc("email_approved_communication", { p_id: communication.data.id });
  if (revision.error) throw new Error("digest_approval_read");
  if (!revision.data) return "not_approved";
  const content = approved.parse(revision.data);
  const { past, upcoming } = await readDigestPreview(supabase, date);
  const format = new Intl.DateTimeFormat("en-CA", { timeZone: timezone, dateStyle: "medium" });
  const section = (heading: string, events: typeof past) => {
    if (events.length === 0) return "";
    const rows = events.map(event => {
      const title = escapeHtml(event.title);
      const first = format.format(new Date(event.dates[0]));
      const last = event.dates.at(-1);
      const range = event.dates.length > 1 && last
        ? `${first} – ${format.format(new Date(last))} · ${event.dates.length} occurrences`
        : first;
      return `<article><h3>${event.eventUrl ? `<a href="${escapeHtml(event.eventUrl)}">${title}</a>` : title}</h3>` +
        (event.poster ? `<img src="${escapeHtml(event.poster)}" alt="${escapeHtml(event.posterAlt)}" width="160" style="max-width:100%;height:auto">` : "") +
        `<p>${escapeHtml(range)}</p>` +
        (event.description ? `<p>${escapeHtml(event.description)}</p>` : "") +
        (event.registrationUrl ? `<p><a href="${escapeHtml(event.registrationUrl)}">Register for ${title}</a></p>` : "") +
        "</article>";
    });
    return `<section><h2>${heading}</h2>${rows.join("")}</section>`;
  };
  const introduction = htmlParagraphs(content.body);
  const html = '<!doctype html><html lang="en"><body style="margin:0;padding:24px;font-family:Arial,sans-serif">' +
    `<main style="margin:auto;max-width:640px"><h1>${escapeHtml(content.subject)}</h1>${introduction}` +
    section("Looking Back", past) + section("Looking Ahead", upcoming) +
    '<p><a href="{$unsubscribe}">Unsubscribe</a></p></main></body></html>';
  const saved = await supabase.rpc("save_prepared_email_digest", {
    p_campaign_id: campaign.data.id,
    p_communication_id: communication.data.id,
    p_revision: content.revision,
    p_key: key,
    p_day: campaign.data.digest_day,
    p_time: campaign.data.digest_time,
    p_delivery_at: delivery.toInstant().toString(),
    p_html: html,
  });
  if (saved.error) throw new Error("digest_execution_save");
  return saved.data ? "prepared" : "configuration_changed_or_already_prepared";
}
