"use client";
import { useEffect, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import toast from "react-hot-toast";
import { z } from "zod";
import { useCan } from "@/store/hooks";
import { useNavigationGuard } from "@/features/navigation/UnsavedChangesProvider";
import { saveEventAuthoring } from "@/actions/events";
import { draftEventFields, publicationEventFields } from "../schemas";
import type { BaseEvent } from "../domain";
import { useRequestId } from "../hooks/useRequestId";
import { DEFAULT_EVENT_LOCATION, EVENT_FIELD_LIMITS } from "../constants";
import { eventSlug } from "../lib/eventSlug";
import { assertResponse, buttonClass, errorMessage, inputClass } from "../lib/formUtilities";
import { Field } from "./Field";
import { PosterFields } from "./PosterFields";
import { AuthoringSchedule, emptyAuthoringSchedule, type AuthoringScheduleValue } from "./AuthoringSchedule";

type Fields = z.infer<typeof draftEventFields>;
function initialFields(event?: BaseEvent): Fields {
  return { title: event?.title ?? "", description: event?.description ?? "", location: event?.location ?? DEFAULT_EVENT_LOCATION,
    navigation_slug: event?.navigation_slug ?? "", poster_url: event?.poster_url ?? null, poster_alt: event?.poster_alt ?? "",
    cognito_form_id: event?.cognito_form_id ?? null, call_to_action_link: event?.call_to_action_link ?? null,
    call_to_action_caption: event?.call_to_action_caption ?? null, gallery_url: event?.gallery_url ?? null };
}
export function EventAuthoring({ event, initialSchedules = [], initialScheduleTimes, draftFields }: Readonly<{
  event?: BaseEvent;
  initialSchedules?: AuthoringScheduleValue[];
  initialScheduleTimes?: Pick<AuthoringScheduleValue, "start" | "end">;
  draftFields?: Fields | null;
}>) {
  const router = useRouter();
  const canEdit = useCan("events.edit");
  const canPublish = useCan("events.publish");
  const guard = useNavigationGuard();
  const register = guard?.register;
  const requestId = useRequestId();
  const [fields, setFields] = useState(() => draftFields ?? initialFields(event));
  const [slugEdited, setSlugEdited] = useState(() => { const initial = draftFields ?? initialFields(event); return Boolean(initial.navigation_slug && initial.navigation_slug !== eventSlug(initial.title)); });
  const [savedEvent, setSavedEvent] = useState(() => event ? {id:event.id, version:event.version} : null);
  const [schedules, setSchedules] = useState(() =>
    initialScheduleTimes ? [{ ...emptyAuthoringSchedule(), ...initialScheduleTimes }] : initialSchedules,
  );
  const [active, setActive] = useState<number | null>(schedules.length ? 0 : null);
  const [mode, setMode] = useState<"form" | "link">((draftFields?.call_to_action_link || draftFields?.call_to_action_caption || event?.call_to_action_link) ? "link" : "form");
  const [busy, setBusy] = useState(false);
  const [posterReset, setPosterReset] = useState(0);
  const [refreshing, startRefresh] = useTransition();
  const [error, setError] = useState("");
  const [attemptedPublish, setAttemptedPublish] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const alert = useRef<HTMLParagraphElement>(null);
  const snapshot = JSON.stringify({ fields, schedules, mode, slugEdited });
  const [baseline, setBaseline] = useState(snapshot);
  const dirty = snapshot !== baseline;
  useEffect(() => {
    register?.("event-authoring", { dirty, busy: busy || refreshing, discard: () => {
      const saved = JSON.parse(baseline) as { fields: Fields; schedules: AuthoringScheduleValue[]; mode: "form" | "link"; slugEdited: boolean };
      setFields(saved.fields); setSchedules(saved.schedules); setMode(saved.mode); setSlugEdited(saved.slugEdited); setActive(null); setPosterReset((n) => n + 1);
    } });
    return () => register?.("event-authoring", null);
  }, [register, dirty, busy, refreshing, baseline]);
  const set = (patch: Partial<Fields>) => setFields((current) => ({...current, ...patch}));
  const eventPoster = { ...fields, id: event?.id ?? 0, version: event?.version ?? 1, publication_status: "draft" } as BaseEvent;
  const issues = publicationEventFields.safeParse(fields);
  const missing = new Set(issues.success ? [] : issues.error.issues.map((issue) => issue.path[0]));
  const readiness = [missing.has("title") && "title", missing.has("description") && "description", (missing.has("poster_url") || missing.has("poster_alt")) && "poster and description", missing.has("location") && "location", missing.has("navigation_slug") && "public URL", (!schedules.length || schedules.some((s) => !s.start || !s.end)) && "schedule"].filter(Boolean);
  async function save(publish: boolean) {
    if (!canEdit || busy || refreshing || (publish && !canPublish)) return;
    setError(""); setAttemptedPublish(publish); setPublishing(publish); setBusy(true);
    try {
      const parsed = draftEventFields.parse(fields);
      const payload = { event_id: savedEvent?.id, version: savedEvent?.version, fields: parsed, schedules, publish };
      const response = await saveEventAuthoring({ ...payload, request_id: requestId(payload) });
      assertResponse(response);
      const result = response?.data?.data;
      if (!result) throw new Error("The save did not return the event. Reload before trying again.");
      setBaseline(snapshot);
      setSavedEvent(result);
      toast.success(publish ? "Event published." : "Draft saved.");
      startRefresh(() => { router.replace(`/dashboard/events/${result.id}`); router.refresh(); });
    } catch (err) {
      const text = errorMessage(err);
      const scheduleError = /Schedule (\d+):/.exec(text);
      if (scheduleError) setActive(Number(scheduleError[1]) - 1);
      setError(text);
      requestAnimationFrame(() => alert.current?.focus());
    } finally { setBusy(false); }
  }
  return <div className="space-y-8" aria-busy={busy || refreshing}>
    <fieldset disabled={!canEdit || busy || refreshing} className="space-y-8 disabled:opacity-60">
      <section aria-labelledby="authoring-details" className="space-y-4"><h2 id="authoring-details" className="text-lg font-semibold">Event details</h2>
        <Field label="Event name"><input className={inputClass} aria-invalid={attemptedPublish && missing.has("title")} aria-describedby="publish-readiness" maxLength={EVENT_FIELD_LIMITS.titleMax} value={fields.title} onChange={(e) => { const title = e.target.value; set({title, ...(!slugEdited ? {navigation_slug:eventSlug(title)} : {})}); }} /></Field>
        <Field label="Description"><textarea className={inputClass} aria-invalid={attemptedPublish && missing.has("description")} aria-describedby="publish-readiness" rows={4} maxLength={EVENT_FIELD_LIMITS.descriptionMax} value={fields.description} onChange={(e) => set({description:e.target.value})} /></Field>
        <div className="grid gap-4 md:grid-cols-2"><Field label="Default location"><input className={inputClass} aria-invalid={attemptedPublish && missing.has("location")} aria-describedby="publish-readiness" maxLength={EVENT_FIELD_LIMITS.shortTextMax} value={fields.location} onChange={(e) => set({location:e.target.value})} /></Field><Field label="Public URL slug"><input className={inputClass} aria-invalid={attemptedPublish && missing.has("navigation_slug")} aria-describedby="publish-readiness" maxLength={EVENT_FIELD_LIMITS.shortTextMax} value={fields.navigation_slug} onChange={(e) => {setSlugEdited(true); set({navigation_slug:e.target.value});}} /></Field></div>
        <p className="text-sm text-muted">The public URL is generated from the event name and can be edited.</p>
      </section>
      <section aria-labelledby="authoring-poster" className="space-y-4"><h2 id="authoring-poster" className="text-lg font-semibold">Event poster</h2><PosterFields key={posterReset} url={fields.poster_url} alt={fields.poster_alt} onChange={() => {}} onValueChange={(url,alt) => set({poster_url:url,poster_alt:alt})} /></section>
      <section aria-labelledby="authoring-schedules" className="space-y-4"><div className="flex items-center justify-between"><h2 id="authoring-schedules" className="text-lg font-semibold">Schedules</h2><button type="button" className="text-sm font-semibold text-teal underline" disabled={schedules.length>=20} onClick={() => { setSchedules([...schedules,emptyAuthoringSchedule()]); setActive(schedules.length); }}>Add schedule</button></div>
        {!schedules.length && <p className="text-sm text-muted">No schedules yet.</p>}
        {schedules.map((schedule,index) => <div key={index} className="space-y-3"><div className="flex flex-wrap items-center gap-4"><button type="button" className="font-semibold underline" aria-expanded={active===index} onClick={() => setActive(active===index ? null : index)}>{schedule.label || `Schedule ${index+1}`}</button><button type="button" className="text-sm text-coral underline" onClick={() => {setSchedules(schedules.filter((_,i) => i!==index)); setActive(null);}}>Remove</button></div>
          {active===index && <AuthoringSchedule value={schedule} event={eventPoster} onChange={(next) => setSchedules(schedules.map((s,i) => i===index ? next : s))} />}
        </div>)}
      </section>
      <section aria-labelledby="authoring-options" className="space-y-4"><h2 id="authoring-options" className="text-lg font-semibold">Optional event settings</h2>
        <Field label="Event action"><select className={inputClass} value={mode} onChange={(e) => {const next=e.target.value as "form" | "link"; setMode(next); set(next==="form" ? {call_to_action_link:null,call_to_action_caption:null} : {cognito_form_id:null});}}><option value="form">Cognito form</option><option value="link">CTA link and caption</option></select></Field>
        {mode==="form" ? <Field label="Cognito form ID"><input className={inputClass} inputMode="numeric" value={fields.cognito_form_id ?? ""} onChange={(e) => set({cognito_form_id:e.target.value || null})} /></Field> : <div className="grid gap-4 md:grid-cols-2"><Field label="Call-to-action URL"><input className={inputClass} type="url" value={fields.call_to_action_link ?? ""} onChange={(e) => set({call_to_action_link:e.target.value || null})} /></Field><Field label="Call-to-action caption"><input className={inputClass} maxLength={EVENT_FIELD_LIMITS.ctaCaptionMax} value={fields.call_to_action_caption ?? ""} onChange={(e) => set({call_to_action_caption:e.target.value || null})} /></Field></div>}
        <Field label="Gallery URL"><input className={inputClass} type="url" value={fields.gallery_url ?? ""} onChange={(e) => set({gallery_url:e.target.value || null})} /></Field>
      </section>
      <section aria-label="Save and publication" className="space-y-4"><p id="publish-readiness" aria-live="polite" className="text-sm">{readiness.length ? `Cannot publish: ${readiness.join(", ")} need attention.` : "Details entered; schedules will be checked when publishing."}</p>
        <div className="flex flex-wrap gap-3"><button type="button" className="rounded-xl border border-line px-4 py-2 text-sm font-semibold" onClick={() => void save(false)}>Save as Draft</button>{canPublish && <button type="button" className={buttonClass} onClick={() => void save(true)}>Save and Publish</button>}</div>
      </section>
    </fieldset>
    {!canEdit && <p className="text-sm text-muted">You have read-only access to this draft.</p>}
    {(busy || refreshing) && <p role="status">{publishing ? "Publishing event…" : "Saving draft…"}</p>}
    {error && <p ref={alert} tabIndex={-1} role="alert" className="whitespace-pre-wrap text-sm text-coral">{error}</p>}
  </div>;
}
