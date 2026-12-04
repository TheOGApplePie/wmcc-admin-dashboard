import { createClient } from "@/utils/supabase/server";
import { readEventWorkspace } from "@/features/events/workspace";
import { readScheduleExceptions, readEventSchedules, readEventAuthoring } from "@/features/events/server";
import EventManager from "@/features/events/components/EventManager";
import { EventAuthoring } from "@/features/events/components/EventAuthoring";

export default async function EventPage({ params }: Readonly<{ params: Promise<{ eventId: string }> }>) {
  const detail = await readEventWorkspace((await params).eventId);
  const supabase = await createClient();
  const authoring = detail.event.publication_status === "draft" ? await readEventAuthoring(supabase, detail.event.id) : null;
  if (authoring) return <EventAuthoring event={detail.event} initialSchedules={authoring.schedules} draftFields={authoring.fields} />;
  const [schedules, exceptions] = await Promise.all([
    readEventSchedules(supabase, detail.event.id),
    readScheduleExceptions(supabase, detail.event.id),
  ]);
  return <EventManager event={detail.event} campaign={detail.campaign} schedules={schedules} exceptions={exceptions} />;
}
