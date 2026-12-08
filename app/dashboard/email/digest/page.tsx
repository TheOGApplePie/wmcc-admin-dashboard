import Image from "next/image";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Temporal } from "temporal-polyfill";
import { requireViewerPermission } from "@/features/access/server";
import { createDigest } from "@/features/email/actions";
import { readDigestPreview } from "@/features/email/digest";
import { createClient } from "@/utils/supabase/server";

const dateFormat = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Toronto", dateStyle: "medium",
});

export default async function DigestPreview({ searchParams }: Readonly<{
  searchParams: Promise<{ date?: string }>;
}>) {
  const access = await requireViewerPermission("email","view");
  await requireViewerPermission("events","view");
  const { date } = await searchParams;
  let issue: Temporal.PlainDate;
  try {
    issue = date ? Temporal.PlainDate.from(date) : Temporal.Now.plainDateISO("America/Toronto");
  } catch {
    notFound();
  }
  const supabase = await createClient();
  const [preview, campaign] = await Promise.all([
    readDigestPreview(supabase, issue),
    supabase.from("email_campaigns").select("id").eq("is_digest", true).maybeSingle(),
  ]);
  if (campaign.error) throw new Error("Unable to read Digest configuration.");
  return <div className="mx-auto max-w-4xl space-y-6 p-6">
    <Link href="/dashboard/email" className="text-sm font-semibold text-teal">Back to email campaigns</Link>
    <h1 className="text-2xl font-bold">WMCC Digest preview</h1>
    {campaign.data
      ? <Link className="text-sm font-semibold text-teal" href={`/dashboard/email/${campaign.data.id}`}>Manage Digest configuration</Link>
      : access.permissions["email.edit"] && <form action={createDigest}><button className="rounded-lg border border-teal px-3 py-2">Create Digest configuration</button></form>}
    <form className="flex flex-wrap items-end gap-3">
      <label className="text-sm font-semibold">Edition date<input name="date" type="date" required defaultValue={issue.toString()} className="mt-1 block rounded-lg border border-line p-2" /></label>
      <button className="rounded-lg bg-teal px-4 py-2 font-semibold text-white">Preview</button>
    </form>
    {preview.past.length + preview.upcoming.length === 0 && <p className="text-sm text-muted">No published events in this edition’s date range.</p>}
    {([["Looking Back",preview.past],["Looking Ahead",preview.upcoming]] as const).map(([title,events]) => events.length > 0 && <section key={title} className="space-y-3">
      <h2 className="text-xl font-semibold">{title}</h2>
      <ul className="divide-y divide-line rounded-xl border border-line bg-surface">
        {events.map(event => <li key={event.eventId} className="flex flex-wrap gap-4 p-4">
          {event.poster && <Image unoptimized src={event.poster} alt={event.posterAlt} width={96} height={120} className="h-auto max-h-32 w-24 rounded-lg object-contain" />}
          <div className="min-w-48 flex-1 space-y-1">
            <h3 className="font-semibold">{event.eventUrl ? <Link href={event.eventUrl} className="text-teal">{event.title}</Link> : event.title}</h3>
            <p className="text-sm">{dateFormat.format(new Date(event.dates[0]))}
              {event.dates.length > 1 && ` – ${dateFormat.format(new Date(event.dates.at(-1)!))} · ${event.dates.length} occurrences`}
            </p>
            {event.description && <p className="text-sm">{event.description}</p>}
            {event.registrationUrl && <Link className="text-sm font-semibold text-teal" href={event.registrationUrl}>Register</Link>}
          </div>
        </li>)}
      </ul>
    </section>)}
  </div>;
}
