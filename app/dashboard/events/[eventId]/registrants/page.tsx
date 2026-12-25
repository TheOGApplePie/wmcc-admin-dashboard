import Link from "next/link";
import { requireViewerPermission } from "@/features/access/server";
import { readRegistrants } from "@/features/events/readRegistrants";
import { readEventWorkspace } from "@/features/events/workspace";
import { RegistrationAvailability } from "@/features/events/components/RegistrationAvailability";
import { RegistrationDrawer } from "@/features/events/components/RegistrationDrawer";
import { RegistrationRow } from "@/features/events/components/RegistrationRow";
import { registrationRows, registrationPaths, registrationColumnLabel, flattenRegistration, parseRegistrationRange, registrationLocalTime, type RegistrationQuery } from "@/features/events/lib/registrationTable";
import { createClient } from "@/utils/supabase/server";
import { lastCompletedScheduleDate } from "@/features/events/domain";
import { readEventSchedules } from "@/features/events/server";
import { EVENT_TIME_ZONE, formatRegistrationTimestamp } from "@/app/utils/date";
import { Temporal } from "temporal-polyfill";

const PAGE_SIZE = 25;

async function defaultRange(eventId: number, now: Date) {
  const schedules = await readEventSchedules(await createClient(), eventId, true);
  const to = now.toISOString();
  let latest: string | undefined;
  for (const schedule of schedules) {
    const end = lastCompletedScheduleDate(schedule, to)?.end_at;
    if (end && (!latest || Temporal.Instant.compare(end, latest) > 0)) latest = end;
  }
  const fallback = Temporal.Instant.from(to).toZonedDateTimeISO(EVENT_TIME_ZONE).subtract({ days: 30 });
  return { from: latest ?? fallback.toInstant().toString(), to };
}

async function resolveRange(eventId: number, query: RegistrationQuery) {
  if ([query.from, query.to, query.fromLocal, query.toLocal].every(value => value === undefined)) {
    return { range: await defaultRange(eventId, new Date()), rangeError: false };
  }
  try {
    return { range: parseRegistrationRange(query), rangeError: false };
  } catch {
    return { range: await defaultRange(eventId, new Date()), rangeError: true };
  }
}

export default async function EventRegistrantsPage({ params, searchParams }: Readonly<{
  params: Promise<{ eventId: string }>;
  searchParams: Promise<RegistrationQuery>;
}>) {
  await requireViewerPermission("events", "view");
  const { event } = await readEventWorkspace((await params).eventId);
  const query = await searchParams;
  const pageNumber = typeof query.page === "string" ? Number(query.page) : 1;
  const page = Number.isSafeInteger(pageNumber) && pageNumber > 0 && pageNumber <= 1000000 ? pageNumber : 1;
  const base = `/dashboard/events/${event.id}/registrants`;
  const { range, rangeError } = await resolveRange(event.id, query);
  const currentPage = rangeError ? 1 : page;
  const { availability, data, error } = await readRegistrants({
    eventId: event.id, page: currentPage, from: range.from, to: range.to,
  });
  if (error) throw new Error(error.message);
  const rows = registrationRows.parse(data?.registrations ?? []);
  const columns = registrationPaths.parse(data?.columns ?? []).map(path => ({
    key: JSON.stringify(path), label: registrationColumnLabel(path),
  }));
  const total = data?.total ?? 0;
  let emptyMessage = "No registrations in this date range.";
  if (total) emptyMessage = "No registrations on this page.";
  const offset = (currentPage - 1) * PAGE_SIZE;
  const href = (targetPage: number) => {
    const search = new URLSearchParams({ page: String(targetPage), ...range });
    return `${base}?${search}`;
  };

  return (
    <section className="min-w-0 space-y-4" aria-labelledby="registrants-heading">
      <h2 id="registrants-heading" className="text-lg font-semibold">Registrants</h2>
      <RegistrationAvailability eventId={event.id} availability={availability} />
      <form action={base} method="get" className="flex flex-wrap items-end gap-3" key={range.from + range.to}>
        <input type="hidden" name="from" value={range.from} />
        <input type="hidden" name="to" value={range.to} />
        <label className="grid gap-1 text-sm">From
          <input name="fromLocal" type="datetime-local" step="60" required defaultValue={registrationLocalTime(range.from)} className="rounded-lg border border-line p-2" />
        </label>
        <label className="grid gap-1 text-sm">To
          <input name="toLocal" type="datetime-local" step="60" required defaultValue={registrationLocalTime(range.to)} className="rounded-lg border border-line p-2" />
        </label>
        <button type="submit" className="rounded-lg border border-line px-3 py-2 text-sm font-semibold text-teal">Apply range</button>
        <span className="pb-2 text-xs text-muted">Toronto time</span>
      </form>
      <form action={base} method="get">
        <button type="submit" className="text-sm font-semibold text-teal">Reset date range</button>
      </form>
      {rangeError && <p role="alert" className="text-sm text-coral">Enter a valid Toronto date and time for each boundary, with From on or before To. Showing the default range.</p>}
      <p className="text-sm">{total} {total === 1 ? "registration" : "registrations"}{rows.length > 0 && ` · Showing ${offset + 1}–${offset + rows.length}`}</p>
      {!rows.length ? (
        <p className="rounded-xl border border-line p-5 text-sm text-muted">{emptyMessage}</p>
      ) : (
        <RegistrationDrawer eventId={event.id} key={href(currentPage)}>
          <div className="w-full overflow-x-auto rounded-xl border border-line" tabIndex={0} role="region" aria-label="Registrations table">
            <table className="w-full text-left text-sm">
              <caption className="sr-only">Registrations for {event.title}</caption>
              <thead className="bg-canvas">
                <tr>
                  <th scope="col" className="whitespace-nowrap p-3">Registration ID</th>
                  <th scope="col" className="whitespace-nowrap p-3">Registration Created At</th>
                  {columns.map(column => <th scope="col" key={column.key} title={column.key} className="min-w-36 break-words p-3">{column.label}</th>)}
                </tr>
              </thead>
              <tbody>{rows.map(row => {
                const cells = flattenRegistration(row.form_data);
                return <RegistrationRow key={row.id} id={row.id}>
                  <td className="whitespace-nowrap p-3">{formatRegistrationTimestamp(row.created_at)}</td>
                  {columns.map(column => <td key={column.key} className="max-w-64 break-words p-3">{cells.get(column.key) ?? "—"}</td>)}
                </RegistrationRow>;
              })}</tbody>
            </table>
          </div>
        </RegistrationDrawer>
      )}
      {(currentPage > 1 || offset + rows.length < total) && <nav aria-label="Registration pages" className="flex flex-wrap items-center gap-4 text-sm">
        {currentPage > 1 && <Link href={href(currentPage - 1)} prefetch={false} className="rounded-lg border border-line bg-surface px-3 py-2 font-semibold text-teal transition hover:border-teal">Previous</Link>}
        <span>Page {currentPage}</span>
        {offset + rows.length < total && <Link href={href(currentPage + 1)} prefetch={false} className="rounded-lg border border-line bg-surface px-3 py-2 font-semibold text-teal transition hover:border-teal">Next</Link>}
        {!rows.length && currentPage > 1 && <Link href={href(1)} prefetch={false} className="rounded-lg border border-line bg-surface px-3 py-2 font-semibold text-teal transition hover:border-teal">Back to first page</Link>}
      </nav>}
    </section>
  );
}
