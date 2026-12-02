"use server";

import { createSafeActionClient } from "next-safe-action";
import { revalidatePath } from "next/cache";
import { z } from "zod";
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

import { readScheduleDates, readEventSchedule, readEventHeader } from "@/features/events/server";
import { ok, fail } from "@/utils/actionResponse";
import { scheduleDateIndex, validateSchedule } from "@/features/events/domain";
import { calendarInputs } from "@/features/events/lib/calendarInputs";
import { normalizeAuthoringSchedule } from "@/features/events/authoring";
import { createServiceClient } from "@/utils/supabase/serviceRole";
import { scheduleFields } from "@/features/events/schemas";
import { readEventSchedules } from "@/features/events/server";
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
      const { request_id, ...payload } = input;
      if (input.split_from && input.id) {
        const schedule = await currentSchedule(input.event_id, input.id);
        if (schedule && schedule.version === input.version)
          scheduleDateIndex(schedule, input.split_from);
      }
      return ok(
        await mutate("save_schedule", payload, request_id),
        "Schedule saved.",
      );
    } catch (error) {
      return fail(message(error));
    }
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
export const removeEventSchedule = client
  .inputSchema(
    versioned.extend({ id: z.uuid(), restore_original: z.boolean() }),
  )
  .action(async ({ parsedInput }) => {
    try {
      return ok(
        await mutate("remove_schedule", parsedInput, parsedInput.request_id),
      );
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
      return ok(await mutate("exception", parsedInput, parsedInput.request_id));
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
