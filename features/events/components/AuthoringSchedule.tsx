"use client";
import type { z } from "zod";
import { scheduleAuthoringFields } from "../schemas";
import { EVENT_FIELD_LIMITS, MAX_RECURRENCE_INTERVAL, MAX_SCHEDULE_OCCURRENCES } from "../constants";
import type { BaseEvent } from "../domain";
import { inputClass } from "../lib/formUtilities";
import { Field } from "./Field";
import { PosterFields } from "./PosterFields";

export type AuthoringScheduleValue = z.infer<typeof scheduleAuthoringFields>;
export const emptyAuthoringSchedule = (): AuthoringScheduleValue => ({
  label: "", start: "", end: "", frequency: "once", interval: "1", monthly_mode: "date", month_day: "1",
  weekdays: [], positions: [1], termination: "count", count: "10", until: "", location: "", poster_url: null, poster_alt: "",
});

export function AuthoringSchedule({ value, event, onChange }: Readonly<{
  value: AuthoringScheduleValue; event: BaseEvent; onChange: (next: AuthoringScheduleValue) => void;
}>) {
  const set = (patch: Partial<AuthoringScheduleValue>) => onChange({ ...value, ...patch });
  return <div className="space-y-4 rounded-xl border border-line p-4">
    <p className="text-sm text-muted">Times use America/Toronto.</p>
    <Field label="Schedule label"><input className={inputClass} maxLength={EVENT_FIELD_LIMITS.shortTextMax} value={value.label} onChange={(e) => set({label:e.target.value})} /></Field>
    <div className="grid gap-4 md:grid-cols-2">
      <Field label="First session starts"><input className={inputClass} type="datetime-local" value={value.start} onChange={(e) => set({start:e.target.value})} /></Field>
      <Field label="First session ends"><input className={inputClass} type="datetime-local" value={value.end} onChange={(e) => set({end:e.target.value})} /></Field>
    </div>
    <Field label="Repeat"><select className={inputClass} value={value.frequency} onChange={(e) => set({frequency:e.target.value as AuthoringScheduleValue["frequency"]})}>
      <option value="once">Does not repeat</option><option value="daily">Daily</option><option value="weekly">Weekly</option><option value="monthly">Monthly</option>
    </select></Field>
    {value.frequency !== "once" && <>
      <Field label="Every (interval)"><input className={inputClass} type="number" min={1} max={MAX_RECURRENCE_INTERVAL} value={value.interval} onChange={(e) => set({interval:e.target.value})} /></Field>
      {value.frequency === "monthly" && <Field label="Monthly pattern"><select className={inputClass} value={value.monthly_mode} onChange={(e) => set({monthly_mode:e.target.value as "date" | "weekday"})}><option value="date">Day of month</option><option value="weekday">Weekday position</option></select></Field>}
      {value.frequency === "monthly" && value.monthly_mode === "date" && <Field label="Day of month"><input className={inputClass} type="number" min={1} max={31} value={value.month_day} onChange={(e) => set({month_day:e.target.value})} /></Field>}
      {value.frequency === "monthly" && value.monthly_mode === "weekday" && <fieldset><legend className="mb-2 text-sm">Positions among matching weekdays</legend><div className="flex flex-wrap gap-3">
        {([[1,"First"],[2,"Second"],[3,"Third"],[4,"Fourth"],[-2,"Second last"],[-1,"Last"]] as const).map(([position,label]) => <label key={position} className="text-sm"><input type="checkbox" checked={value.positions.includes(position)} onChange={(e) => set({positions:e.target.checked ? [...value.positions,position] : value.positions.filter((p) => p!==position)})} /> {label}</label>)}
      </div></fieldset>}
      {(value.frequency === "weekly" || (value.frequency === "monthly" && value.monthly_mode === "weekday")) && <fieldset><legend className="mb-2 text-sm">Weekdays</legend><div className="flex flex-wrap gap-3">
        {(["su","mo","tu","we","th","fr","sa"] as const).map((day) => <label key={day} className="text-sm"><input type="checkbox" checked={value.weekdays.includes(day)} onChange={(e) => set({weekdays:e.target.checked ? [...value.weekdays,day] : value.weekdays.filter((d) => d!==day)})} /> {day.toUpperCase()}</label>)}
      </div></fieldset>}
      <Field label="End recurrence"><select className={inputClass} value={value.termination} onChange={(e) => set({termination:e.target.value as "count" | "until" | "never"})}><option value="count">After a number of sessions</option><option value="until">On a date (inclusive)</option><option value="never">No fixed end</option></select></Field>
      {value.termination === "count" && <Field label="Number of sessions"><input className={inputClass} type="number" min={1} max={MAX_SCHEDULE_OCCURRENCES} value={value.count} onChange={(e) => set({count:e.target.value})} /></Field>}
      {value.termination === "until" && <Field label="Last date"><input className={inputClass} type="date" value={value.until} onChange={(e) => set({until:e.target.value})} /></Field>}
    </>}
    <Field label="Location override (leave blank to inherit)"><input className={inputClass} maxLength={EVENT_FIELD_LIMITS.shortTextMax} value={value.location} onChange={(e) => set({location:e.target.value})} /></Field>
    <PosterFields url={value.poster_url} alt={value.poster_alt} inherited={event} onChange={() => {}} onValueChange={(url,alt) => set({poster_url:url,poster_alt:alt})} />
  </div>;
}
