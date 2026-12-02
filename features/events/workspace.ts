import "server-only";
import { cache } from "react";
import { notFound, redirect } from "next/navigation";
import { getViewerAccess } from "@/features/access/server";
import { createClient } from "@/utils/supabase/server";
import { readEventHeader } from "./server";

export const readEventWorkspace = cache(async (eventId: string) => {
  const access = await getViewerAccess();
  if (!access.permissions["events.view"] && !access.permissions["events.edit"])
    redirect("/dashboard/access-denied?permission=events.view");
  const id = Number(eventId);
  if (!Number.isSafeInteger(id) || id <= 0) notFound();
  const detail = await readEventHeader(await createClient(), id);
  if (!detail.event) notFound();
  return { ...detail, event: detail.event };
});
