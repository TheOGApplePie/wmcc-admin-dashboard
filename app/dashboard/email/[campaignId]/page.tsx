import Link from "next/link";
import { notFound } from "next/navigation";
import { z } from "zod";
import { requireViewerPermission } from "@/features/access/server";
import { createClient } from "@/utils/supabase/server";
import { configureDigest, createCommunication, createRecurringInvitation, setDigestDelivery, setInvitationDelivery } from "@/features/email/actions";

export default async function EmailCampaignPage({ params, searchParams }: Readonly<{ params: Promise<{ campaignId: string }>; searchParams: Promise<{ page?: string; executionPage?: string }> }>) {
  const access = await requireViewerPermission("email", "view");
  const parsed = z.uuid().safeParse((await params).campaignId); if (!parsed.success) notFound();
  const query = await searchParams;
  const page = Math.min(100000, Math.max(1, Math.floor(Number(query.page) || 1)));
  const executionPage = Math.min(100000, Math.max(1, Math.floor(Number(query.executionPage) || 1)));
  const executionStart = (executionPage - 1) * 25;
  const supabase = await createClient();
  const [campaign, communications, executions] = await Promise.all([
    supabase.from("email_campaigns").select("id,name,event_id,is_digest,digest_day,digest_time,digest_preparation_enabled,digest_delivery_enabled,invitation_delivery_enabled").eq("id", parsed.data).maybeSingle(),
    supabase.from("email_communications").select("id,title,review_state,revision,milestone_code,milestone_enabled,offset_days,delivery_time", { count: "exact" }).eq("campaign_id", parsed.data).order("trigger_kind", { ascending: false }).order("offset_days", { nullsFirst: false }).order("created_at").order("id").range((page-1)*25,page*25-1),
    supabase.from("email_executions").select("id,kind,execution_key,state,delivery_at,last_error_code,recipient_count,unavailable_recipient_count")
      .eq("campaign_id", parsed.data).order("created_at", { ascending: false }).order("id", { ascending: false })
      .range(executionStart, executionStart + 25),
  ]);
  if (campaign.error || communications.error || executions.error) throw new Error("Unable to load the email campaign.");
  if (!campaign.data) notFound();
  const hasInvitation = communications.data?.some(row => row.milestone_code === "recurring_invitation");
  const canConfigureInvitation = campaign.data.event_id &&
    access.permissions["email.edit"] && access.permissions["events.view"] &&
    !hasInvitation;
  const recurring = canConfigureInvitation
    ? await supabase.from("event_schedules").select("id,events!inner(cognito_form_id)")
      .eq("event_id", campaign.data.event_id).eq("cancelled", false)
      .not("recurrence_rule_id", "is", null).not("events.cognito_form_id", "is", null)
      .limit(1).maybeSingle()
    : null;
  if (recurring?.error) throw new Error("Unable to check recurring invitation availability.");
  const unresolved = hasInvitation && campaign.data.event_id && access.permissions["events.view"]
    ? await supabase.from("event_registrations").select("id")
      .eq("event_id",campaign.data.event_id).is("email_source_key",null).limit(1).maybeSingle()
    : null;
  if (unresolved?.error) throw new Error("Unable to check registration verification.");

  return <div className="mx-auto w-full max-w-4xl space-y-5 p-6"><Link href="/dashboard/email" className="text-sm font-semibold text-teal">Back to email campaigns</Link>
    <h1 className="text-2xl font-bold">{campaign.data.name}</h1><p className="text-sm text-muted">{campaign.data.is_digest ? "Manage monthly Digest preparation and delivery." : "Configure and approve this campaign’s communications."}</p>
    {campaign.data.is_digest && <section className="space-y-3 rounded-xl border border-line bg-surface p-4">
      <h2 className="font-semibold">Monthly preparation</h2>
      {access.permissions["email.approve"] ? <form action={configureDigest} className="flex flex-wrap items-end gap-4">
        <input type="hidden" name="campaign" value={parsed.data} />
        <label className="text-sm">Day of month<input name="day" type="number" min={1} max={31} required defaultValue={campaign.data.digest_day} className="mt-1 block rounded-lg border border-line p-2" /></label>
        <label className="text-sm">Time (Toronto)<input name="time" type="time" required defaultValue={campaign.data.digest_time?.slice(0,5)} className="mt-1 block rounded-lg border border-line p-2" /></label>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="enabled" defaultChecked={campaign.data.digest_preparation_enabled} />Prepare automatically</label>
        <button className="rounded-lg border border-teal px-3 py-2">Save schedule</button>
      </form> : <p className="text-sm">Day {campaign.data.digest_day} at {campaign.data.digest_time?.slice(0,5)} Toronto time · {campaign.data.digest_preparation_enabled ? "Enabled" : "Paused"}</p>}
      <div className="flex flex-wrap items-center gap-3">
        <p className="text-sm">MailerLite delivery {process.env.EMAIL_DIGEST_DELIVERY_ENABLED !== "true" ? "unavailable in this environment" : campaign.data.digest_delivery_enabled ? "enabled" : "paused"}</p>
        {access.permissions["email.approve"] && process.env.EMAIL_DIGEST_DELIVERY_ENABLED === "true" &&
          <form action={setDigestDelivery}>
            <input type="hidden" name="campaign" value={parsed.data} />
            <button name="delivery" value={campaign.data.digest_delivery_enabled ? "pause" : "enable"} className="rounded-lg border border-teal px-3 py-2">
              {campaign.data.digest_delivery_enabled ? "Pause delivery" : "Enable delivery"}
            </button>
          </form>}
      </div>
      <Link href="/dashboard/email/digest" className="text-sm font-semibold text-teal">Preview events</Link>
    </section>}
    {recurring?.data &&
      <form action={createRecurringInvitation}>
        <input type="hidden" name="campaign" value={parsed.data} />
        <button className="rounded-lg border border-teal px-3 py-2">Configure recurring invitation</button>
      </form>}
    {hasInvitation &&
      <section className="flex flex-wrap items-center gap-3 rounded-xl border border-line p-4">
        <p className="text-sm">Recurring invitation delivery {process.env.EMAIL_INVITATION_DELIVERY_ENABLED !== "true" ? "unavailable in this environment" : campaign.data.invitation_delivery_enabled ? "enabled" : "paused"}</p>
        {unresolved?.data && <p className="w-full text-sm text-muted">Invitations are held while this event has unverified submissions.</p>}
        {access.permissions["email.approve"] && access.permissions["events.view"] && process.env.EMAIL_INVITATION_DELIVERY_ENABLED === "true" &&
          (campaign.data.invitation_delivery_enabled || !unresolved?.data) &&
          <form action={setInvitationDelivery}>
            <input type="hidden" name="campaign" value={parsed.data} />
            <button name="delivery" value={campaign.data.invitation_delivery_enabled ? "pause" : "enable"} className="rounded-lg border border-teal px-3 py-2">
              {campaign.data.invitation_delivery_enabled ? "Pause invitations" : "Enable invitations"}
            </button>
          </form>}
      </section>}
    {!campaign.data.event_id && !campaign.data.is_digest && access.permissions["email.edit"] && <form action={createCommunication} className="flex flex-wrap items-end gap-2"><input type="hidden" name="campaign" value={parsed.data} /><label className="flex-1 text-sm">Communication name<input name="title" required maxLength={120} className="mt-1 block w-full rounded-lg border border-line p-2" /></label><button className="rounded-lg bg-teal px-4 py-2 text-white">Add communication</button></form>}
    {!communications.data?.length ? <p className="rounded-xl border border-line p-4 text-sm text-muted">No communications on this page.</p> : <ul className="divide-y divide-line rounded-xl border border-line bg-surface">{communications.data.map(row => <li key={row.id} className="flex flex-wrap justify-between gap-2 p-4"><Link href={`/dashboard/email/${parsed.data}/${row.id}`} className="font-semibold text-teal">{row.title}</Link><span className="text-sm">{row.milestone_code && `${row.milestone_enabled ? "Enabled" : "Disabled"} · ${row.delivery_time ? `${row.offset_days} days at ${row.delivery_time.slice(0,5)} · ` : "Immediate · "}`}{row.review_state} · revision {row.revision}</span></li>)}</ul>}
    <nav aria-label="Communication pages" className="flex gap-3 text-sm">{page > 1 && <Link href={`?page=${page-1}`}>Previous</Link>}<span>Page {page}</span>{page*25 < (communications.count ?? 0) && <Link href={`?page=${page+1}`}>Next</Link>}</nav>
    <section className="space-y-3">
      <h2 className="text-lg font-semibold">Execution history</h2>
      {!executions.data?.length ? <p className="text-sm text-muted">No executions on this page.</p> : <ul className="divide-y divide-line rounded-xl border border-line bg-surface">
        {executions.data.slice(0,25).map(row => <li key={row.id} className="flex flex-wrap justify-between gap-2 p-4 text-sm">
          <span className="capitalize">{row.kind} · {row.execution_key}{(row.kind === "digest" || row.kind === "invitation") && <Link className="ml-3 font-semibold text-teal" href={`/dashboard/email/${parsed.data}/execution/${row.id}`}>Preview message</Link>}</span>
          <span>{row.state}{row.delivery_at && ` · ${new Date(row.delivery_at).toLocaleString("en-CA",{timeZone:"America/Toronto"})}`}{row.recipient_count !== null && ` · ${row.recipient_count} selected`}{row.unavailable_recipient_count > 0 && ` · ${row.unavailable_recipient_count} unavailable`}{row.last_error_code && ` · ${row.last_error_code}`}</span>
        </li>)}
      </ul>}
      <nav aria-label="Execution history pages" className="flex gap-3 text-sm">
        {executionPage > 1 && <Link href={`?page=${page}&executionPage=${executionPage-1}`}>Previous</Link>}
        <span>Page {executionPage}</span>
        {(executions.data?.length ?? 0) > 25 && <Link href={`?page=${page}&executionPage=${executionPage+1}`}>Next</Link>}
      </nav>
    </section>
  </div>;
}
