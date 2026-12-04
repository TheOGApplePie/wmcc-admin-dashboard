"use client";
import { EVENT_FIELD_LIMITS } from "@/features/events/constants";
import {
  DEFAULT_SESSION_DURATION_MS,
  MAX_SCHEDULE_OCCURRENCES,
  MAX_RECURRENCE_INTERVAL,
  DEFAULT_RECURRENCE_COUNT,
  ISO_DATE_LENGTH,
} from "../constants";

import { useRequestId } from "../hooks/useRequestId";

import { useEffect, useRef, useState, type SubmitEvent } from "react";
import toast from "react-hot-toast";
import { Temporal } from "temporal-polyfill";
import { previewRecurrenceReduction, saveEventSchedule } from "@/actions/events";
import { scheduleFields } from "../schemas";
import {
  type BaseEvent,
  type Rule,
  type Schedule,
} from "../domain";
import { useTrackedForm } from "../hooks/useTrackedForm";
import { useCan } from "@/store/hooks";
import { formatDateTimeLocal } from "@/app/utils/date";
import {
  assertResponse,
  buttonClass,
  errorMessage,
  inputClass,
  nullable,
  scheduleTitle,
  utcInput,
  value,
} from "../lib/formUtilities";
import { Field } from "./Field";
import { PosterFields } from "./PosterFields";

function initialTermination(schedule?: Schedule) {
  if (!schedule?.recurrence_rule) return "count";
  if (schedule.recurrence_rule.until) return "until";
  return schedule.recurrence_rule.count ? "count" : "never";
}
function canApplyReduction(choice: "delete" | "draft", affected: number, canDelete: boolean, canEdit: boolean) {
  return !affected || (choice === "delete" ? canDelete : canEdit);
}

export function ScheduleForm({
  event,
  schedule,
  splitFrom, remainingCount: splitRemainingCount,
  onClose,
  embedded = false,
}: {
  event: BaseEvent;
  schedule?: Schedule;
  splitFrom?: string;
  remainingCount?: number | null;
  onClose: () => void;
  embedded?: boolean;
}) {
  const formRef = useRef<HTMLFormElement>(null);
  const [baselineVersion] = useState(schedule?.version);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [reduction, setReduction] = useState<{ payload: { event_id: number; id?: string; version?: number; fields: ReturnType<typeof scheduleFields.parse>; split_from?: string }; cutoff: string; affected: number; inFlight: number } | null>(null);
  const [reductionChoice, setReductionChoice] = useState<"delete" | "draft">("delete");
  const reductionDialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { if (reduction) reductionDialog.current?.showModal(); }, [reduction]);
  const canEdit = useCan("events.edit");
  const canDeleteSocial = useCan("social.delete");
  const canEditSocial = useCan("social.edit");
  const [saved, setSaved] = useState(false);
  useEffect(() => { if (saved) onClose(); }, [saved, onClose]);
  const tracked = useTrackedForm("schedule", formRef, busy, onClose);
  const requestId = useRequestId();
  const remainingCount =
    schedule?.recurrence_rule?.count && splitFrom
      ? splitRemainingCount ?? schedule.recurrence_rule.count
      : schedule?.recurrence_rule?.count;
  const [frequency, setFrequency] = useState(
    schedule?.recurrence_rule?.frequency ?? "once",
  );
  const [termination, setTermination] = useState(() => initialTermination(schedule));
  const [monthlyMode, setMonthlyMode] = useState(
    schedule?.recurrence_rule?.by_month_day ? "date" : "weekday",
  );
  const [weekdays, setWeekdays] = useState(
    schedule?.recurrence_rule?.by_weekdays ?? [],
  );
  const [positions, setPositions] = useState(
    schedule?.recurrence_rule?.by_set_position ?? [1],
  );
  const [initialNow] = useState(() => Date.now());
  const start = schedule
    ? formatDateTimeLocal(schedule.start_at)
    : formatDateTimeLocal(new Date(initialNow));
  const end = schedule
    ? formatDateTimeLocal(schedule.end_at)
    : formatDateTimeLocal(new Date(initialNow + DEFAULT_SESSION_DURATION_MS));
  const splitEnd = splitFrom
    ? Temporal.PlainDate.from(splitFrom)
        .add({
          days: Temporal.PlainDate.from(end.slice(0, ISO_DATE_LENGTH)).since(
            Temporal.PlainDate.from(start.slice(0, ISO_DATE_LENGTH)),
          ).days,
        })
        .toString() + end.slice(ISO_DATE_LENGTH)
    : end;
  function parse(form: FormData) {
    const recurrence_rule: Rule | null =
      frequency === "once"
        ? null
        : {
            frequency: frequency as Rule["frequency"],
            interval: Number(value(form, "interval") || 1),
            by_weekdays:
              frequency === "weekly" ||
              (frequency === "monthly" && monthlyMode === "weekday")
                ? weekdays
                : [],
            by_month_day:
              frequency === "monthly" && monthlyMode === "date"
                ? Number(value(form, "month_day"))
                : null,
            by_set_position:
              frequency === "monthly" && monthlyMode === "weekday"
                ? positions
                : [],
            until: termination === "until" ? value(form, "until") : null,
            count:
              termination === "count" ? Number(value(form, "count")) : null,
            exdates: schedule?.recurrence_rule?.exdates ?? [],
          };
    return scheduleFields.parse({
      label: value(form, "label"),
      start_at: utcInput(value(form, "start")),
      end_at: utcInput(value(form, "end")),
      time_zone: "America/Toronto",
      recurrence_rule,
      poster_url: nullable(form, "poster_url"),
      poster_alt: value(form, "poster_alt"),
      location: nullable(form, "location"),
    });
  }
  async function save(e: SubmitEvent<HTMLFormElement>) {
    e.preventDefault();
    if (tracked.blocked || !canEdit) return;
    setError("");
    try {
      const fields = parse(new FormData(e.currentTarget));
      setBusy(true);
      const payload = {
        event_id: event.id,
        id: schedule?.id,
        version: baselineVersion,
        fields,
        split_from: splitFrom,
      };
      const preview = await previewRecurrenceReduction(payload);
      assertResponse(preview);
      const impact = preview?.data?.data;
      if (impact && (impact.affected || impact.inFlight)) {
        setReductionChoice(impact.affected && !canDeleteSocial && canEditSocial ? "draft" : "delete"); setReduction({ payload, ...impact });
      } else await commit(payload);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }
  async function commit(payload: { event_id: number; id?: string; version?: number; fields: ReturnType<typeof scheduleFields.parse>; split_from?: string }, choice?: "delete" | "draft", expected?: number) {
    const result = await saveEventSchedule({ ...payload, reduction_choice: choice, reduction_expected: expected, request_id: requestId({ ...payload, reduction_choice: choice, reduction_expected: expected }) });
    assertResponse(result); tracked.commit(); toast.success("Schedule saved."); setReduction(null); setSaved(true);
  }
  async function confirmReduction() {
    if (!reduction) return;
    setBusy(true); setError("");
    try { await commit(reduction.payload, reductionChoice, reduction.affected); }
    catch (e) { setReduction(null); setError(errorMessage(e)); }
    finally { setBusy(false); }
  }
  return (
    <form
      ref={formRef}
      aria-busy={busy}
      onSubmit={save}
      onChange={tracked.changed}
      className={embedded ? "space-y-4 border-t border-line pt-4" : "space-y-4 rounded-2xl border border-line bg-surface p-5"}
    >
      {reduction && <dialog ref={reductionDialog} aria-labelledby="recurrence-reduction-title" onCancel={event => { event.preventDefault(); if (!busy) setReduction(null); }} className="m-auto w-[calc(100%_-_2rem)] max-w-lg rounded-2xl bg-surface p-6 text-ink shadow-xl backdrop:bg-black/50">
        <h3 id="recurrence-reduction-title" className="text-lg font-semibold">Remove future occurrences?</h3>
        <p className="mt-3 text-sm">The final occurrence will be {reduction.cutoff}. {reduction.affected} linked post{reduction.affected === 1 ? " is" : "s are"} associated with removed occurrences.</p>
        {reduction.inFlight > 0 && <p className="mt-2 text-sm text-amber-800">{reduction.inFlight} post{reduction.inFlight === 1 ? " is" : "s are"} already being published and will be preserved for reconciliation.</p>}
        <fieldset className="mt-4 space-y-2 text-sm"><legend className="font-semibold">What should happen to the affected posts?</legend>
          <label className="flex items-center gap-2"><input type="radio" name="reduction-choice" checked={reductionChoice === "delete"} disabled={Boolean(reduction.affected && !canDeleteSocial)} onChange={() => setReductionChoice("delete")} />Delete affected posts{reduction.affected > 0 && !canDeleteSocial && " (requires social delete permission)"}</label>
          <label className="flex items-center gap-2"><input type="radio" name="reduction-choice" checked={reductionChoice === "draft"} disabled={Boolean(reduction.affected && !canEditSocial)} onChange={() => setReductionChoice("draft")} />Move affected posts to draft{reduction.affected > 0 && !canEditSocial && " (requires social edit permission)"}</label>
        </fieldset><div className="mt-5 flex justify-end gap-3"><button type="button" disabled={busy} onClick={() => setReduction(null)}>Cancel</button><button type="button" disabled={busy || !canApplyReduction(reductionChoice, reduction.affected, canDeleteSocial, canEditSocial)} onClick={confirmReduction} className="rounded-xl bg-teal px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">{busy ? "Saving…" : "Confirm and save"}</button></div>
      </dialog>}
      <h3 className="font-semibold">{scheduleTitle(splitFrom, schedule)}</h3>
      <p className="text-sm text-muted">
        Times use America/Toronto. Existing individual overrides and completed
        sessions are preserved.
      </p>
      <fieldset disabled={tracked.blocked || !canEdit} className="space-y-4">
        <Field label="Schedule label">
          <input
            name="label"
            className={inputClass}
            defaultValue={schedule?.label ?? ""}
            maxLength={EVENT_FIELD_LIMITS.shortTextMax}
          />
        </Field>
        <div className="grid gap-4 md:grid-cols-2">
          <Field label="First session starts">
            <input
              name="start"
              type="datetime-local"
              className={inputClass}
              required
              defaultValue={
                splitFrom ? splitFrom + start.slice(ISO_DATE_LENGTH) : start
              }
            />
          </Field>
          <Field label="First session ends">
            <input
              name="end"
              type="datetime-local"
              className={inputClass}
              required
              defaultValue={splitEnd}
            />
          </Field>
        </div>
        <Field label="Repeat">
          <select
            className={inputClass}
            name="frequency"
            value={frequency}
            onChange={(e) => setFrequency(e.target.value as typeof frequency)}
          >
            <option value="once">Does not repeat</option>
            <option value="daily">Daily</option>
            <option value="weekly">Weekly</option>
            <option value="monthly">Monthly</option>
          </select>
        </Field>
        {frequency !== "once" && (
          <>
            <Field label="Every (interval)">
              <input
                className={inputClass}
                type="number"
                name="interval"
                min={1}
                max={MAX_RECURRENCE_INTERVAL}
                defaultValue={schedule?.recurrence_rule?.interval ?? 1}
                required
              />
            </Field>
            {frequency === "monthly" && (
              <Field label="Monthly pattern">
                <select
                  className={inputClass}
                  name="monthly_mode"
                  value={monthlyMode}
                  onChange={(e) => setMonthlyMode(e.target.value)}
                >
                  <option value="date">Day of month</option>
                  <option value="weekday">Weekday position</option>
                </select>
              </Field>
            )}
            {frequency === "monthly" && monthlyMode === "date" && (
              <Field label="Day of month">
                <input
                  className={inputClass}
                  type="number"
                  name="month_day"
                  min={1}
                  max={31}
                  defaultValue={schedule?.recurrence_rule?.by_month_day ?? 1}
                  required
                />
              </Field>
            )}
            {frequency === "monthly" && monthlyMode === "weekday" && (
              <fieldset>
                <legend className="mb-2 text-sm">
                  Positions among matching weekdays
                </legend>
                <div className="flex flex-wrap gap-3">
                  {[
                    [1, "First"],
                    [2, "Second"],
                    [3, "Third"],
                    [4, "Fourth"],
                    [-2, "Second last"],
                    [-1, "Last"],
                  ].map(([v, l]) => (
                    <label key={v} className="text-sm">
                      <input
                        type="checkbox"
                        name="positions"
                        value={v}
                        checked={positions.includes(Number(v))}
                        onChange={(e) =>
                          setPositions(
                            e.target.checked
                              ? [...positions, Number(v)]
                              : positions.filter((p) => p !== Number(v)),
                          )
                        }
                      />{" "}
                      {l}
                    </label>
                  ))}
                </div>
              </fieldset>
            )}
            {(frequency === "weekly" ||
              (frequency === "monthly" && monthlyMode === "weekday")) && (
              <div className="flex flex-wrap gap-3">
                {["su", "mo", "tu", "we", "th", "fr", "sa"].map((day) => (
                  <label key={day} className="text-sm">
                    <input
                      type="checkbox"
                      name="weekdays"
                      value={day}
                      checked={weekdays.includes(day)}
                      onChange={(e) =>
                        setWeekdays(
                          e.target.checked
                            ? [...weekdays, day]
                            : weekdays.filter((d) => d !== day),
                        )
                      }
                    />{" "}
                    {day.toUpperCase()}
                  </label>
                ))}
              </div>
            )}
            <Field label="End recurrence">
              <select
                className={inputClass}
                name="termination"
                value={termination}
                onChange={(e) => setTermination(e.target.value)}
              >
                <option value="count">After a number of sessions</option>
                <option value="until">On a date (inclusive)</option>
                <option value="never">No fixed end</option>
              </select>
            </Field>
            {termination === "count" && (
              <Field label="Number of sessions in this schedule">
                <input
                  className={inputClass}
                  name="count"
                  type="number"
                  min={1}
                  max={MAX_SCHEDULE_OCCURRENCES}
                  required
                  defaultValue={remainingCount ?? DEFAULT_RECURRENCE_COUNT}
                />
              </Field>
            )}
            {termination === "until" && (
              <Field label="Last date">
                <input
                  className={inputClass}
                  name="until"
                  type="date"
                  required
                  defaultValue={schedule?.recurrence_rule?.until?.slice(
                    0,
                    ISO_DATE_LENGTH,
                  )}
                />
              </Field>
            )}
          </>
        )}
        <Field label="Location override (leave blank to inherit)">
          <input
            className={inputClass}
            name="location"
            maxLength={EVENT_FIELD_LIMITS.shortTextMax}
            defaultValue={schedule?.location ?? ""}
          />
        </Field>
        <PosterFields
          url={schedule?.poster_url ?? null}
          alt={schedule?.poster_alt ?? ""}
          inherited={event}
          onChange={tracked.changed}
        />
        <div className="flex gap-3">
          <button type="submit" className={buttonClass} disabled={Boolean(schedule) && !splitFrom && !tracked.dirty}>
            {busy ? "Saving…" : "Save schedule"}
          </button>
          <button
            type="button"
            className="text-sm underline"
            onClick={() => {
              tracked.cancel(onClose);
            }}
          >
            Cancel
          </button>
        </div>
      </fieldset>
      {busy && <p role="status">Saving schedule…</p>}
      {error && (
        <p role="alert" className="whitespace-pre-wrap text-sm text-coral">
          {error}
        </p>
      )}
    </form>
  );
}
