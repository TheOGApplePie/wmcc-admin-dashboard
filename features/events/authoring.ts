import "server-only";
import { z } from "zod";
import { scheduleAuthoringFields, scheduleFields } from "./schemas";
import { utcInput } from "./lib/formUtilities";
import { validateSchedule } from "./domain";

/** Convert one complete authoring snapshot into the existing schedule contract. */
export function normalizeAuthoringSchedule(input: z.infer<typeof scheduleAuthoringFields>) {
  if (!input.start || !input.end) throw new Error("Enter a start and an end time.");
  let start: string;
  let end: string;
  try {
    start = utcInput(input.start);
    end = utcInput(input.end);
  } catch {
    throw new Error("Enter valid Toronto times; ambiguous or nonexistent daylight-saving times are not allowed.");
  }
  const recurring = input.frequency !== "once";
  const monthlyWeekdays = input.frequency === "monthly" && input.monthly_mode === "weekday";
  const fields = scheduleFields.parse({
    label: input.label,
    start_at: start, end_at: end,
    time_zone: "America/Toronto",
    recurrence_rule: recurring ? {
      frequency: input.frequency,
      interval: Number(input.interval),
      by_weekdays: input.frequency === "weekly" || monthlyWeekdays ? input.weekdays : [],
      by_month_day: input.frequency === "monthly" && input.monthly_mode === "date" ? Number(input.month_day) : null,
      by_set_position: monthlyWeekdays ? input.positions : [],
      until: input.termination === "until" ? input.until : null,
      count: input.termination === "count" ? Number(input.count) : null,
      exdates: [],
    } : null,
    poster_url: input.poster_url, poster_alt: input.poster_alt,
    location: input.location.trim() || null,
  });
  validateSchedule(fields);
  return fields;
}
