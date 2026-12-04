"use server";

import { createSafeActionClient } from "next-safe-action";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { fromZonedTime } from "date-fns-tz";
import { requirePermission } from "@/utils/permissions";
import {
  saveEventSchema,
  saveScheduleSchema,
  versionedEventSchema as versioned,
  scheduleExceptionSchema,
  eventRangeSchema,
  saveEventAuthoringSchema,
  publicationEventFields,
} from "@/features/events/schemas";

import { readScheduleDates, readEventSchedule, readEventHeader, readSocialCalendarEvents } from "@/features/events/server";
import { ok, fail } from "@/utils/actionResponse";
import { scheduleDateIndex, scheduleDates, validateSchedule } from "@/features/events/domain";
import { calendarInputs } from "@/features/events/lib/calendarInputs";
import { normalizeAuthoringSchedule } from "@/features/events/authoring";
import { createServiceClient } from "@/utils/supabase/serviceRole";
import { scheduleFields } from "@/features/events/schemas";
import { readEventSchedules } from "@/features/events/server";
import { runApprovedGeneration } from "@/features/socialCampaigns/generation/runApprovedGeneration";
const client = createSafeActionClient();
function message(error: unknown) {
  if (error instanceof z.ZodError) return error.issues.map((issue) => issue.message).join("\n");
  return error instanceof Error ? error.message : String(error);
}
export const saveEventAuthoring = client
  .inputSchema(saveEventAuthoringSchema)
  .action(async ({ parsedInput: input }) => {
    try {
      const { user } = await requirePermission("events", "edit");
      let schedules: ReturnType<typeof normalizeAuthoringSchedule>[] = [];
      let fields: object = { ...input.fields, navigation_slug: null, poster_url: null, poster_alt: "", cognito_form_id: null, call_to_action_link: null, call_to_action_caption: null, gallery_url: null };
      if (input.publish) {
        await requirePermission("events", "publish");
        fields = publicationEventFields.parse(input.fields);
        if (!input.schedules.length) throw new Error("Add a schedule before publishing.");
        schedules = input.schedules.map((schedule, index) => {
          try { return normalizeAuthoringSchedule(schedule); }
          catch (error) { throw new Error(`Schedule ${index + 1}: ${message(error)}`); }
        });
      }
      const { data, error } = await createServiceClient().rpc("event_server_mutation", {
        p_actor: user.id, p_email: user.email ?? null, p_operation: "save_authoring",
        p_request_id: input.request_id,
        p_payload: { event_id: input.event_id, version: input.version, publish: input.publish,
          fields, draft_fields: input.fields, schedules, draft_schedules: input.schedules },
      });
      if (error) throw new Error(error.message);
      const result = data as { id: number; version: number };
      revalidatePath("/dashboard");
      revalidatePath("/dashboard/events");
      revalidatePath("/dashboard/events/library");
      revalidatePath(`/dashboard/events/${result.id}`, "layout");
      revalidatePath("/dashboard/posts");
      return ok(result, input.publish ? "Event published." : "Draft saved.");
    } catch (error) {
      return fail(message(error));
    }
  });
async function mutate(
  operation: string,
  payload: object,
  requestId: string,
  permission = "edit",
) {
  const { user } = await requirePermission("events", permission);
  const { data, error } = await createServiceClient().rpc("event_server_mutation", {
    p_actor: user.id, p_email: user.email ?? null,
    p_operation: operation,
    p_payload: payload,
    p_request_id: requestId,
  });
  if (error) throw new Error(error.message);
  const result = data as { id: number; schedule_id: string | null };
  revalidatePath("/dashboard");
  revalidatePath("/dashboard/events");
  revalidatePath("/dashboard/events/library");
  revalidatePath(`/dashboard/events/${result.id}`, "layout");
  revalidatePath("/dashboard/posts");
  revalidatePath("/dashboard/posts/[campaignId]", "page");
  return result;
}
export const saveBaseEvent = client
  .inputSchema(saveEventSchema)
  .action(async ({ parsedInput: input }) => {
    try {
      return ok(
        await mutate(
          "save_event",
          { event_id: input.id, version: input.version, fields: input.fields },
          input.request_id,
        ),
        "Event saved.",
      );
    } catch (error) {
      return fail(message(error));
    }
  });
export const saveEventSchedule = client
  .inputSchema(saveScheduleSchema)
  .action(async ({ parsedInput: input }) => {
    try {
      validateSchedule(input.fields);
      const { request_id, reduction_choice, reduction_expected, ...payload } = input;
      if (input.split_from && input.id) {
        const schedule = await currentSchedule(input.event_id, input.id);
        if (schedule && schedule.version === input.version)
          scheduleDateIndex(schedule, input.split_from);
      }
      const reduction = await inspectRecurrenceReduction(payload);
      if (!reduction) return ok(await mutate("save_schedule", payload, request_id), "Schedule saved.");
      if (reduction.affected > 0 && (!reduction_choice || reduction_expected === undefined)) throw new Error("Review the affected posts before saving.");
      if (reduction.affected > 0) await requirePermission("social", reduction_choice === "delete" ? "delete" : "edit");
      const { user } = await requirePermission("events", "edit");
      const { data, error } = await createServiceClient().rpc("event_server_recurrence_reduction", {
        p_actor: user.id, p_email: user.email ?? null, p_payload: payload, p_request_id: request_id,
        p_cutoff: reduction.cutoff, p_choice: reduction_choice ?? "delete", p_expected: reduction_expected ?? 0,
      });
      if (error) throw new Error(error.message);
      revalidatePath("/dashboard"); revalidatePath("/dashboard/events"); revalidatePath("/dashboard/events/library");
      revalidatePath(`/dashboard/events/${input.event_id}`, "layout"); revalidatePath("/dashboard/posts"); revalidatePath("/dashboard/posts/[campaignId]", "page");
      return ok(data as { id: number; schedule_id: string | null }, "Schedule saved.");
    } catch (error) {
      return fail(message(error));
    }
  });

async function inspectRecurrenceReduction(input: Omit<z.infer<typeof saveScheduleSchema>, "request_id" | "reduction_choice" | "reduction_expected">) {
  if (!input.id || input.split_from) return null;
  const schedule = await currentSchedule(input.event_id, input.id);
  // Let the mutation RPC handle stale versions and recognize a successful retry by request ID.
  if (!schedule || schedule.version !== input.version) return null;
  const before = schedule.recurrence_rule, after = input.fields.recurrence_rule;
  if (!before?.count || !after?.count || after.count >= before.count) return null;
  const pattern = (rule: typeof before) => JSON.stringify([rule.frequency, rule.interval ?? 1, rule.by_weekdays ?? [], rule.by_month_day, rule.by_set_position ?? [], rule.until, rule.exdates ?? []]);
  if (Date.parse(schedule.start_at) !== Date.parse(input.fields.start_at) || Date.parse(schedule.end_at) !== Date.parse(input.fields.end_at)
    || schedule.time_zone !== input.fields.time_zone || pattern(before) !== pattern(after))
    throw new Error("Save the recurrence count decrease separately from changes to its dates or pattern.");
  const cutoff = scheduleDates(input.fields).at(-1)?.original_key;
  if (!cutoff) throw new Error("The reduced schedule has no occurrences.");
  const service = createServiceClient();
  const exceptions = await service.from("event_schedule_exceptions").select("excluded_date").eq("source_schedule_id", input.id).gt("excluded_date", cutoff).not("replacement_schedule_id", "is", null).limit(1);
  if (exceptions.error) throw new Error(exceptions.error.message);
  if (exceptions.data?.length) throw new Error("Restore or remove moved occurrences after the new end before reducing this count.");
  const { data: campaigns, error: campaignError } = await service.from("social_campaigns").select("id").eq("event_id", input.event_id);
  if (campaignError) throw new Error(campaignError.message);
  if (!campaigns?.length) return { cutoff, affected: 0, inFlight: 0 };
  const campaignIds = campaigns.map(campaign => campaign.id);
  const count = (statuses: string[]) => service.from("social_posts").select("id", { count: "exact", head: true })
    .in("campaign_id", campaignIds).eq("source_schedule_id", input.id).gt("source_date", cutoff).in("status", statuses);
  const [affected, inFlight] = await Promise.all([count(["draft", "proposed", "scheduled", "due"]), count(["processing", "provider_processing"])]);
  if (affected.error || inFlight.error) throw new Error(affected.error?.message ?? inFlight.error?.message);
  return { cutoff, affected: affected.count ?? 0, inFlight: inFlight.count ?? 0 };
}

export const previewRecurrenceReduction = client
  .inputSchema(saveScheduleSchema.omit({ request_id: true, reduction_choice: true, reduction_expected: true }))
  .action(async ({ parsedInput }) => {
    try { await requirePermission("events", "edit"); validateSchedule(parsedInput.fields); return ok(await inspectRecurrenceReduction(parsedInput)); }
    catch (error) { return fail(message(error)); }
  });
export const changeEventStatus = client
  .inputSchema(
    versioned.extend({ status: z.enum(["draft", "published", "archived"]) }),
  )
  .action(async ({ parsedInput }) => {
    try {
      if (parsedInput.status === "published") {
        const { supabase } = await requirePermission("events", "edit");
        await requirePermission("events", "publish");
        const { event } = await readEventHeader(supabase, parsedInput.event_id);
        if (!event) throw new Error("Event no longer exists.");
        publicationEventFields.parse(event);
        const schedules = await readEventSchedules(supabase, parsedInput.event_id, true);
        if (!schedules.length) throw new Error("Add a schedule before publishing.");
        for (const schedule of schedules) validateSchedule(scheduleFields.parse(schedule));
      }
      return ok(
        await mutate("status", parsedInput, parsedInput.request_id, "publish"),
      );
    } catch (error) {
      return fail(message(error));
    }
  });
export const removeBaseEvent = client
  .inputSchema(versioned)
  .action(async ({ parsedInput }) => {
    try {
      return ok(
        await mutate("delete", parsedInput, parsedInput.request_id, "delete"),
      );
    } catch (error) {
      return fail(message(error));
    }
  });
async function refreshSocialAfterCancellation(eventId: number) {
  try {
    const service = createServiceClient();
    const { data: campaign, error } = await service.from("social_campaigns").select("id")
      .eq("event_id", eventId).eq("status", "active").eq("generation_enabled", true).maybeSingle();
    if (error) throw new Error(error.message);
    if (campaign) await runApprovedGeneration(service, campaign.id);
  } catch (error) {
    // The event mutation has committed; the scheduled worker will retry generation.
    console.error("Could not refresh social reminders after cancellation", error);
  }
}
export const removeEventSchedule = client
  .inputSchema(
    versioned.extend({ id: z.uuid(), restore_original: z.boolean() }),
  )
  .action(async ({ parsedInput }) => {
    try {
      const result = await mutate("remove_schedule", parsedInput, parsedInput.request_id);
      if (!parsedInput.restore_original) await refreshSocialAfterCancellation(parsedInput.event_id);
      return ok(result);
    } catch (error) {
      return fail(message(error));
    }
  });
export const changeScheduleException = client
  .inputSchema(scheduleExceptionSchema)
  .action(async ({ parsedInput }) => {
    try {
      const schedule = await currentSchedule(
        parsedInput.event_id,
        parsedInput.id,
      );
      if (
        schedule?.version === parsedInput.version &&
        parsedInput.action !== "restore"
      ) {
        scheduleDateIndex(schedule, parsedInput.original_date);
      }
      const result = await mutate("exception", parsedInput, parsedInput.request_id);
      if (parsedInput.action === "cancel") {
        await refreshSocialAfterCancellation(parsedInput.event_id);
      }
      return ok(result);
    } catch (error) {
      return fail(message(error));
    }
  });
export const fetchAllEvents = client
  .inputSchema(eventRangeSchema)
  .action(async ({ parsedInput }) => {
    try {
      const { supabase } = await requirePermission("events", "view");
      return calendarInputs(
        await readScheduleDates(
          supabase,
          parsedInput.rangeStart.toISOString(),
          parsedInput.rangeEnd.toISOString(),
        ),
      );
    } catch (error) {
      return { error: message(error), data: null };
    }
  });

/** Minimal range-limited event markers for the social calendar. */
export const fetchSocialCalendarEvents = client
  .inputSchema(z.object({ from: z.iso.date(), through: z.iso.date(), event_id: z.number().int().positive().optional() }))
  .action(async ({ parsedInput }) => {
    try {
      const { supabase } = await requirePermission("events", "view");
      const range = eventRangeSchema.parse({ rangeStart: fromZonedTime(`${parsedInput.from}T00:00:00`, "America/Toronto"), rangeEnd: fromZonedTime(`${parsedInput.through}T00:00:00`, "America/Toronto") });
      return ok(await readSocialCalendarEvents(supabase, range.rangeStart.toISOString(), range.rangeEnd.toISOString(), parsedInput.event_id));
    } catch (error) { return fail(message(error)); }
  });

async function currentSchedule(eventId: number, id: string) {
  const { supabase } = await requirePermission("events", "edit");
  return readEventSchedule(supabase, eventId, id);
}

/** Validate a selected recurring date and calculate split defaults on the server. */
export const inspectScheduleDate = client
  .inputSchema(
    z.object({
      event_id: z.number().int().positive(),
      id: z.uuid(),
      version: z.number().int().positive(),
      date: z.iso.date(),
    }),
  )
  .action(async ({ parsedInput }) => {
    try {
      const schedule = await currentSchedule(
        parsedInput.event_id,
        parsedInput.id,
      );
      if (!schedule || schedule.version !== parsedInput.version)
        return fail("This schedule changed. Reload before editing.");
      const index = scheduleDateIndex(schedule, parsedInput.date);
      return ok({
        remainingCount: schedule.recurrence_rule?.count
          ? schedule.recurrence_rule.count - index
          : null,
      });
    } catch (error) {
      return fail(message(error));
    }
  });
