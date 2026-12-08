import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { createServiceClient } from "@/utils/supabase/serviceRole";
import { normalizeSchedule } from "@/features/events/server";
import { scheduleDates, type Schedule } from "@/features/events/domain";
import { Temporal } from "temporal-polyfill";

const fields = {
  sourceKey: z.string().trim().min(1).max(200),
  sourceVersion: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  scheduleId: z.uuid(),
  occurrenceDate: z.iso.date(),
  email: z.email().max(254),
  canceled: z.boolean(),
};
const positiveId = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const payload = z.union([
  z.object({ ...fields, registrationId: positiveId }).strict(),
  z.object({
    ...fields, eventId: positiveId, formId: z.string().trim().min(1).max(200),
    entryId: z.string().trim().min(1).max(200),
  }).strict(),
]);

export async function POST(request: Request) {
  const secret = process.env.EMAIL_REGISTRATION_WRITER_SECRET;
  if (!secret) return new Response(null, { status: 503 });
  const supplied = Buffer.from(request.headers.get("authorization") ?? "");
  const expected = Buffer.from(`Bearer ${secret}`);
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
    return new Response(null, { status: 401 });
  }

  const reader = request.body?.getReader();
  if (!reader) return new Response(null, { status: 400 });
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.length;
    if (bytes > 4096) {
      await reader.cancel();
      return new Response(null, { status: 413 });
    }
    chunks.push(value);
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return new Response(null, { status: 400 });
  }
  const parsed = payload.safeParse(decoded);
  if (!parsed.success) return new Response(null, { status: 422 });
  const row = parsed.data;
  const supabase = createServiceClient();
  let registrationId: number;
  if ("registrationId" in row) {
    registrationId = row.registrationId;
  } else {
    const { data, error } = await supabase.from("event_registrations").select("id")
      .eq("event_id",row.eventId).eq("provider_form_id",row.formId).eq("provider_entry_id",row.entryId).maybeSingle();
    if (error) return new Response(null, { status: 503 });
    if (!data) return new Response(null, { status: 404 });
    const storedId = positiveId.safeParse(data.id);
    if (!storedId.success) return new Response(null, { status: 503 });
    registrationId = storedId.data;
  }

  if (!row.canceled) {
    const { data, error } = await supabase.from("event_schedules")
      .select("id,event_id,start_at,end_at,time_zone,recurrence_rule(frequency,interval,by_weekdays,by_month_day,by_set_position,until,count,exdates)")
      .eq("id", row.scheduleId).eq("cancelled", false).maybeSingle<Schedule>();
    if (error) return new Response(null, { status: 503 });
    if (!data) return new Response(null, { status: 422 });
    try {
      const date = Temporal.PlainDate.from(row.occurrenceDate);
      const boundary = (day: Temporal.PlainDate) => day.toZonedDateTime(data.time_zone).toInstant().toString();
      const range = { from: boundary(date), through: boundary(date.add({ days: 1 })) };
      if (!scheduleDates(normalizeSchedule(data), range).some(occurrence => occurrence.original_key === row.occurrenceDate && !occurrence.cancelled)) {
        return new Response(null, { status: 422 });
      }
    } catch {
      return new Response(null, { status: 422 });
    }
  }

  const { data, error } = await supabase.rpc("bind_verified_registration_email", {
    p_registration_id: registrationId,
    p_source_key: row.sourceKey,
    p_source_version: row.sourceVersion,
    p_schedule_id: row.scheduleId,
    p_occurrence_date: row.occurrenceDate,
    p_email: row.email,
    p_canceled: row.canceled,
  });
  if (error) {
    if (error.code === "P0002") return new Response(null, { status: 404 });
    if (error.code === "23505") return new Response(null, { status: 409 });
    if (error.code === "22023" || error.code === "23514") return new Response(null, { status: 422 });
    console.error("Verified registration update failed", { code: error.code });
    return new Response(null, { status: 503 });
  }
  return Response.json({ applied: data === true });
}
