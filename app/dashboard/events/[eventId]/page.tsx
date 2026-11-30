import { createClient } from "@/utils/supabase/server";
import { readEventWorkspace } from "@/features/events/workspace";
import { readScheduleExceptions, readEventSchedules } from "@/features/events/server";
import EventManager from "@/features/events/components/EventManager";

export default async function EventPage({ params }: Readonly<{ params: Promise<{ eventId: string }> }>) {
  const detail = await readEventWorkspace((await params).eventId);
  const supabase = await createClient();
  const [schedules, exceptions] = await Promise.all([
    readEventSchedules(supabase, detail.event.id),
    readScheduleExceptions(supabase, detail.event.id),
  ]);
  return <EventManager event={detail.event} schedules={schedules} exceptions={exceptions} />;
}
