import { PageShell } from "@/app/components/ui/PageShell";
import { requireViewerPermission } from "@/features/access/server";
import { GuardedLink as Link } from "@/features/navigation/UnsavedChangesProvider";
import { EventAuthoring } from "../../../../features/events/components/EventAuthoring";
import { utcInput } from "@/features/events/lib/formUtilities";
import { Temporal } from "temporal-polyfill";
import { z } from "zod";

const scheduleQuery = z.object({
  date: z.iso.date(),
  time: z.iso.time({ precision: -1 }),
});

function initialScheduleTimes(query: Record<string, string | string[] | undefined>) {
  const result = scheduleQuery.safeParse(query);
  if (!result.success) return undefined;
  const { date, time } = result.data;
  let start = Temporal.PlainDateTime.from(`${date}T${time}`);
  for (let attempt = 0; attempt < 3; attempt++, start = start.add({ hours: 1 })) {
    const times = {
      start: start.toString({ smallestUnit: "minute" }),
      end: start.add({ hours: 1 }).toString({ smallestUnit: "minute" }),
    };
    try {
      utcInput(times.start);
      utcInput(times.end);
      return times;
    } catch (error) {
      // Find the next one-hour window with two unambiguous Toronto form values.
      if (!(error instanceof RangeError)) throw error;
    }
  }
}

export default async function NewEvent({ searchParams }: Readonly<{
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}>) {
  await requireViewerPermission("events", "edit");
  const scheduleTimes = initialScheduleTimes(await searchParams);
  return (
    <PageShell
      title="New event"
      subtitle="Add event details and schedules, then save or publish"
    >
      <div className="mx-auto max-w-3xl space-y-4">
        <Link href="/dashboard/events" className="text-sm underline">
          Back to calendar
        </Link>
        <EventAuthoring key={scheduleTimes?.start ?? "blank"} initialScheduleTimes={scheduleTimes} />
      </div>
    </PageShell>
  );
}
