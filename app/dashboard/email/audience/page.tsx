import Link from "next/link";
import { notFound } from "next/navigation";
import { z } from "zod";
import { requireViewerPermission } from "@/features/access/server";
import { recordEmailConsent } from "@/features/email/actions";
import { createClient } from "@/utils/supabase/server";

const scopes = {
  digest: "WMCC Digest",
  event_invitations: "Recurring event invitations",
  all_promotions: "All promotional email",
} as const;
const pageSize = 25;
const input = "mt-1 block w-full rounded-lg border border-line p-2";

export default async function EmailAudiencePage({ searchParams }: Readonly<{
  searchParams: Promise<{ contact?: string; page?: string; saved?: string }>;
}>) {
  const access = await requireViewerPermission("email", "view");
  const params = await searchParams;
  const selected = params.contact ? z.uuid().safeParse(params.contact) : null;
  if (selected && !selected.success) notFound();
  const page = Math.min(100000, Math.max(1, Math.floor(Number(params.page) || 1)));
  const start = (page - 1) * pageSize;
  const supabase = await createClient();
  const [contact, contacts, history] = await Promise.all([
    selected ? supabase.from("email_contacts").select("id,email,provider_status").eq("id", selected.data).maybeSingle() : null,
    selected ? null : supabase.from("email_contacts").select("id,email")
      .order("email").range(start, start + pageSize),
    selected ? supabase.from("email_consent_history").select("id,scope,event_id,allowed,evidence,recorded_at")
      .eq("contact_id", selected.data).order("id", { ascending: false }).range(start,start + pageSize) : null,
  ]);
  if (contact?.error || contacts?.error || history?.error) throw new Error("Unable to load the email audience.");
  if (selected && !contact?.data) notFound();
  const pageItems = history?.data ?? contacts?.data ?? [];
  const prefix = selected ? `?contact=${selected.data}&page=` : "?page=";
  return <div className="mx-auto w-full max-w-5xl space-y-5 p-6">
    <Link href="/dashboard/email" className="text-sm font-semibold text-teal">Back to email campaigns</Link>
    <h1 className="text-2xl font-bold">Audience and subscriptions</h1>
    {params.saved && <p role="status" className="rounded-lg bg-teal-soft p-3 text-sm">Preference recorded.</p>}
    {access.permissions["email.edit"] && <form action={recordEmailConsent} className="grid gap-4 rounded-xl border border-line p-5 sm:grid-cols-2">
      <h2 className="font-semibold sm:col-span-2">Record a preference</h2>
      <label className="text-sm">Email address<input className={input} name="email" type="email" required maxLength={254} defaultValue={contact?.data?.email} /></label>
      <label className="text-sm">Scope<select className={input} name="scope">
        {Object.entries(scopes).map(([key,label]) => <option key={key} value={key}>{label}</option>)}
      </select></label>
      <label className="text-sm">Event ID (recurring invitations only)<input className={input} name="event" type="number" min={1} step={1} /></label>
      <label className="text-sm">Decision<select className={input} name="decision"><option value="withdraw">Withdraw permission</option><option value="allow">Record opt-in</option></select></label>
      <label className="text-sm sm:col-span-2">Evidence or request reference<textarea className={input} name="evidence" maxLength={500} required rows={3} /></label>
      <div className="sm:col-span-2"><button className="rounded-lg bg-teal px-4 py-2 font-semibold text-white">Record preference</button></div>
    </form>}
    {contact?.data && <section className="space-y-3 rounded-xl border border-line p-5">
      <Link href="/dashboard/email/audience" className="text-sm text-teal">All contacts</Link>
      <h2 className="break-all font-semibold">{contact.data.email}</h2>
      <p className="text-sm text-muted">MailerLite status {contact.data.provider_status ?? "unknown"}</p>
      {(history?.data?.length ?? 0) === 0 && <p className="text-sm">No preference history.</p>}
      <ul className="divide-y divide-line">{history?.data?.slice(0,pageSize).map(row => <li key={row.id} className="space-y-1 py-3 text-sm">
        <p>{scopes[row.scope as keyof typeof scopes]}{row.event_id && ` · Event ${row.event_id}`} · {row.allowed ? "Opt-in" : "Withdrawn"}</p>
        <p className="break-words text-muted">{row.evidence}</p>
        <time dateTime={row.recorded_at}>{new Date(row.recorded_at).toLocaleString("en-CA", { timeZone: "America/Toronto" })}</time>
      </li>)}</ul>
    </section>}
    {contacts?.data && <section className="space-y-3 rounded-xl border border-line p-5">
      <h2 className="font-semibold">Contacts</h2>
      {contacts.data.length === 0 && <p className="text-sm">No contacts on this page.</p>}
      <ul className="divide-y divide-line">{contacts.data.slice(0,pageSize).map(row => <li key={row.id} className="py-3">
        <Link className="break-all text-sm text-teal" href={`?contact=${row.id}`}>{row.email}</Link>
      </li>)}</ul>
    </section>}
    <nav aria-label="Audience pages" className="flex gap-3 text-sm">
      {page > 1 && <Link href={`${prefix}${page - 1}`}>Previous</Link>}
      <span>Page {page}</span>
      {pageItems.length > pageSize && <Link href={`${prefix}${page + 1}`}>Next</Link>}
    </nav>
  </div>;
}
