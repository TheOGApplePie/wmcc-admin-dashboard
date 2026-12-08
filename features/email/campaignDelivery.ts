import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { createMailerLite, MailerLiteHttpError } from "./mailerlite";

const batchSize = 50;
const claimSchema = z.object({
  id: z.uuid(), execution_key: z.string(),
  rendered_html: z.string().min(1), subject: z.string().min(1), sender: z.email(),
});
const digestClaim = claimSchema.extend({ schedule_day: z.number().int(), schedule_time: z.string() });
const invitationClaim = claimSchema.extend({
  event_id: z.number().int().positive(), schedule_id: z.uuid(), occurrence_date: z.iso.date(),
});
type DeliveryKind = "digest" | "invitation";
type Audience = { eventId: number; scheduleId: string; occurrenceDate: string } | null;
const contactSchema = z.array(z.object({ id: z.uuid(), email: z.email() }));
type Provider = ReturnType<typeof createMailerLite>;

function campaignState(status: string) {
  if (status === "sent") return "sent";
  if (["ready", "queued", "sending", "scheduled"].includes(status)) return "scheduled";
  return "unknown";
}

async function updateExecution(supabase: SupabaseClient, id: string, previous: string, fields: Record<string, unknown>) {
  const { data, error } = await supabase.from("email_executions")
    .update({ ...fields, updated_at: new Date().toISOString() })
    .eq("id", id).eq("state", previous).select("id").maybeSingle();
  if (error || !data) throw new Error("email_execution_update");
}

async function readAudience(supabase: SupabaseClient, allowlist: Set<string> | null, checkBudget: () => void, audience: Audience) {
  const contacts: z.infer<typeof contactSchema> = [];
  let after: string | null = null;
  for (;;) {
    checkBudget();
    const paging = { p_after: after, p_limit: 500 };
    const { data, error } = audience
      ? await supabase.rpc("email_invitation_audience", {
        ...paging, p_event_id: audience.eventId, p_schedule_id: audience.scheduleId,
        p_occurrence_date: audience.occurrenceDate,
      })
      : await supabase.rpc("email_eligible_contacts", { ...paging, p_scope: "digest", p_event_id: null });
    if (error) throw new Error("email_audience_read");
    const page = contactSchema.parse(data);
    contacts.push(...page.filter(row => !allowlist || allowlist.has(row.email)));
    if (page.length < 500) return contacts;
    after = page[page.length - 1].id;
  }
}

async function reconcile(supabase: SupabaseClient, provider: Provider, cutoff: Date, kind: DeliveryKind) {
  const stale = new Date(cutoff.getTime() - 5 * 60000).toISOString();
  const missed = new Date(cutoff.getTime() - 20 * 60000).toISOString();
  const [recovered, expired] = await Promise.all([
    supabase.from("email_executions").update({ state: "unknown", last_error_code: "worker_interrupted", updated_at: cutoff.toISOString() })
      .eq("kind", kind).eq("state", "provisioning").lt("updated_at", stale),
    supabase.from("email_executions").update({ state: "failed", last_error_code: "delivery_window_expired", updated_at: cutoff.toISOString() })
      .eq("kind", kind).eq("state", "pending").lte("delivery_at", missed),
  ]);
  if (recovered.error || expired.error) throw new Error("email_recovery_update");

  const outstanding = await supabase.from("email_executions")
    .select("id,state,provider_id").eq("kind", kind).in("state", ["unknown", "scheduled"])
    .not("provider_id", "is", null).order("updated_at").order("id").limit(2);
  if (outstanding.error) throw new Error("email_recovery_read");
  let issues = 0;
  for (const row of outstanding.data ?? []) {
    try {
      const remote = await provider.campaign(row.provider_id);
      const state = campaignState(remote.status);
      await updateExecution(supabase, row.id, row.state, {
        state, last_error_code: state === "unknown" ? "provider_state_uncertain" : null,
      });
    } catch {
      issues++;
    }
  }

  const sent = await supabase.from("email_executions").select("id,state,provider_group_id")
    .eq("kind", kind).in("state", ["sent", "canceled", "failed"]).not("provider_group_id", "is", null)
    .order("updated_at").order("id").limit(2);
  if (sent.error) throw new Error("email_cleanup_read");
  for (const row of sent.data ?? []) {
    try {
      await provider.deleteGroup(row.provider_group_id);
      await updateExecution(supabase, row.id, row.state, { provider_group_id: null });
    } catch {
      issues++;
    }
  }
  return issues;
}

async function deliverDueCampaign(
  supabase: SupabaseClient, provider: Provider, cutoff: Date, allowlist: Set<string> | null, kind: DeliveryKind,
) {
  const claim = await supabase.rpc(kind === "digest" ? "claim_due_email_digest" : "claim_due_email_invitation", { p_cutoff: cutoff.toISOString() }).maybeSingle();
  if (claim.error) throw new Error("email_claim_failed");
  if (!claim.data) return { outcome: "not_due", issues: await reconcile(supabase, provider, cutoff, kind) };

  const { id } = z.object({ id: z.uuid() }).parse(claim.data);
  const started = Date.now();
  const checkBudget = () => {
    if (Date.now() - started > 105000) throw new Error("email_dispatch_time_budget");
  };
  let handoffStarted = false;
  let resourceCreationPending = false;
  try {
    const edition = kind === "digest" ? digestClaim.parse(claim.data) : invitationClaim.parse(claim.data);
    const audience = "event_id" in edition
      ? { eventId: edition.event_id, scheduleId: edition.schedule_id, occurrenceDate: edition.occurrence_date }
      : null;
    const contacts = await readAudience(supabase, allowlist, checkBudget, audience);
    let recipients: Array<{ id: string; email: string }> = [];
    for (let offset = 0; offset < contacts.length; offset += batchSize) {
      checkBudget();
      const emails = contacts.slice(offset, offset + batchSize).map(row => row.email);
      recipients.push(...await provider.activeSubscribers(emails));
    }
    if (recipients.length === 0) {
      await updateExecution(supabase, id, "provisioning", { state: "canceled", last_error_code: "no_active_eligible_recipients", recipient_count: 0, unavailable_recipient_count: contacts.length });
      return { outcome: "no_audience", issues: 0 };
    }

    const name = `WMCC ${kind === "digest" ? "Digest" : "Recurring invitation"} ${edition.execution_key} - ${id}`;
    resourceCreationPending = true;
    const group = await provider.createGroup(name);
    await updateExecution(supabase, id, "provisioning", { provider_group_id: group.id });
    resourceCreationPending = false;
    for (let offset = 0; offset < recipients.length; offset += batchSize) {
      checkBudget();
      await provider.updateGroup(group.id, recipients.slice(offset, offset + batchSize).map(row => row.id), "POST");
    }
    checkBudget();
    resourceCreationPending = true;
    const draft = await provider.createCampaign({
      name, groupId: group.id, subject: edition.subject, sender: edition.sender, html: edition.rendered_html,
    });
    await updateExecution(supabase, id, "provisioning", {
      provider_id: draft.id, recipient_count: recipients.length,
      unavailable_recipient_count: contacts.length - recipients.length,
    });
    if (draft.status !== "draft") throw new Error("email_provider_draft_expected");
    resourceCreationPending = false;

    const readCurrentAudience = async () => new Set(
      (await readAudience(supabase, allowlist, checkBudget, audience)).map(row => row.email),
    );
    let currentAudience = await readCurrentAudience();
    const withdrawn = recipients.filter(row => !currentAudience.has(row.email.toLowerCase()));
    const unavailable = contacts.length - recipients.length;
    if (withdrawn.length > 0) {
      recipients = recipients.filter(row => currentAudience.has(row.email.toLowerCase()));
      for (let offset = 0; offset < withdrawn.length; offset += batchSize) {
        checkBudget();
        await provider.updateGroup(group.id, withdrawn.slice(offset, offset + batchSize).map(row => row.id), "DELETE");
      }
      await updateExecution(supabase, id, "provisioning", { recipient_count: recipients.length });
      currentAudience = await readCurrentAudience();
    }
    const configuration = "schedule_day" in edition
      ? await supabase.rpc("email_digest_still_enabled", { p_execution_id: id, p_day: edition.schedule_day, p_time: edition.schedule_time })
      : await supabase.rpc("email_invitation_still_enabled", { p_execution_id: id });
    if (configuration.error) throw new Error("email_delivery_permission_read");
    if (!configuration.data || recipients.length === 0 || recipients.some(row => !currentAudience.has(row.email.toLowerCase()))) {
      await updateExecution(supabase, id, "provisioning", { state: "canceled", last_error_code: "configuration_or_audience_changed" });
      return { outcome: "canceled", issues: 0 };
    }

    checkBudget();
    handoffStarted = true;
    const sent = await provider.sendCampaign(draft.id);
    const state = campaignState(sent.status);
    await updateExecution(supabase, id, "provisioning", {
      state, last_error_code: state === "unknown" ? "provider_state_uncertain" : null,
    });
    return { outcome: state, issues: state === "unknown" ? 1 : 0, recipients: recipients.length, unavailable };
  } catch (error) {
    const http = error instanceof MailerLiteHttpError ? error.status : null;
    const definitiveRejection = http !== null && http >= 400 && http < 500 && ![408, 429].includes(http);
    const uncertain = (handoffStarted || resourceCreationPending) && !definitiveRejection;
    await updateExecution(supabase, id, "provisioning", {
      state: uncertain ? "unknown" : "failed",
      last_error_code: http ? `provider_http_${http}` : uncertain ? "provider_outcome_uncertain" : "preparation_failed",
    });
    return { outcome: uncertain ? "unknown" : "failed", issues: 1 };
  }
}

export function deliverDueDigest(
  supabase: SupabaseClient, provider: Provider, cutoff: Date, allowlist: Set<string> | null,
) {
  return deliverDueCampaign(supabase,provider,cutoff,allowlist,"digest");
}

export function deliverDueInvitation(
  supabase: SupabaseClient, provider: Provider, cutoff: Date, allowlist: Set<string> | null,
) {
  return deliverDueCampaign(supabase,provider,cutoff,allowlist,"invitation");
}
