"use server";

import { z } from "zod";
import { createSafeActionClient } from "next-safe-action";
import { requirePermission } from "@/utils/permissions";
import { fail, ok } from "@/utils/actionResponse";

export const getRegistrationDetails = createSafeActionClient()
  .inputSchema(z.object({
    eventId: z.number().int().positive(),
    id: z.string().regex(/^[1-9]\d{0,18}$/),
  }))
  .action(async ({ parsedInput }) => {
    try {
      const { supabase } = await requirePermission("events", "view");
      const { data, error } = await supabase.from("event_registrations")
        .select("created_at,form_data")
        .eq("event_id", parsedInput.eventId)
        .eq("id", parsedInput.id)
        .maybeSingle();
      if (error || !data) return fail("This registration could not be loaded.");
      return ok({ id: parsedInput.id, createdAt: data.created_at as string | null, submission: data.form_data as unknown });
    } catch {
      return fail("This registration could not be loaded.");
    }
  });
