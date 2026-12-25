import { formatInTimeZone } from "date-fns-tz";
import { Temporal } from "temporal-polyfill";
import { z } from "zod";
import { EVENT_TIME_ZONE } from "@/app/utils/date";
import { utcInput } from "./formUtilities";

const record = z.record(z.string(), z.unknown());
export const registrationRows = z.array(z.object({
  id: z.string(),
  created_at: z.string().nullable(),
  form_data: record,
}));
export const registrationPaths = z.array(z.array(z.string()).min(1));

export function flattenRegistration(record: Record<string, unknown>) {
  const cells = new Map<string, string>();
  function visit(value: unknown, path: string[]) {
    const key = JSON.stringify(path);
    if (value == null) { cells.set(key, "—"); return; }
    if (Array.isArray(value)) {
      cells.set(key, `${value.length} ${value.length === 1 ? "item" : "items"}`);
      return;
    }
    if (typeof value === "object") {
      const entries = Object.entries(value);
      if (!entries.length && path.length) cells.set(key, "Empty object");
      for (const [name, child] of entries) visit(child, [...path, name]);
      return;
    }
    if (value === true) { cells.set(key, "Yes"); return; }
    if (value === false) { cells.set(key, "No"); return; }
    cells.set(key, String(value));
  }
  visit(record, []);
  return cells;
}

export function registrationColumnLabel(path: string[]) {
  return (path.at(-1) ?? "")
    .replace(/([A-Z])([A-Z][a-z])/g, "$1 $2")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/([A-Za-z])([0-9])/g, "$1 $2")
    .replace(/([0-9])([A-Za-z])/g, "$1 $2")
    .replace(/[_\s-]+/g, " ").trim()
    .replace(/^[a-z]/, letter => letter.toUpperCase()) || "(Blank field name)";
}

export function registrationLocalTime(instant: string) {
  return formatInTimeZone(instant, EVENT_TIME_ZONE, "yyyy-MM-dd'T'HH:mm");
}

const instantSchema = z.iso.datetime({ offset: true });
export type RegistrationQuery = Record<string, string | string[] | undefined>;

export function parseRegistrationRange(query: RegistrationQuery) {
  function boundary(instant: unknown, local: unknown, through = false) {
    const original = instantSchema.safeParse(instant);
    if (local === undefined) {
      if (original.success) return original.data;
      throw new Error("Enter both date boundaries.");
    }
    if (typeof local !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(local))
      throw new Error("Enter valid Toronto dates and times.");
    if (original.success && registrationLocalTime(original.data) === local) return original.data;
    const start = Temporal.Instant.from(utcInput(local));
    return through ? start.add({ seconds: 59, microseconds: 999999 }).toString() : start.toString();
  }
  const from = boundary(query.from, query.fromLocal);
  const to = boundary(query.to, query.toLocal, true);
  if (Temporal.Instant.compare(from, to) > 0) throw new Error("From must be on or before To.");
  return { from, to };
}
