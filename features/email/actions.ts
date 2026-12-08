"use server";

import { z } from "zod";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { requirePermission } from "@/utils/permissions";

const id = z.uuid();
const text = (max: number) => z.string().trim().max(max);
const field = (form: FormData, name: string) => String(form.get(name) ?? "");
const campaignPath = (campaign: string) => `/dashboard/email/${campaign}`;

export async function createCampaign(form: FormData) {
  const name = text(120).min(1).parse(field(form, "name"));
  const { supabase } = await requirePermission("email", "edit");
  const { data, error } = await supabase.rpc("create_email_campaign", { p_name: name });
  if (error) throw new Error("Unable to create the email campaign.");
  revalidatePath("/dashboard/email");
  redirect(campaignPath(id.parse(data)));
}
export async function createTemplate(form: FormData) {
  const name = text(120).min(1).parse(field(form, "name"));
  const body = z.string().max(30000).parse(field(form, "body"));
  const { supabase } = await requirePermission("email", "edit");
  const { error } = await supabase.rpc("create_email_template", { p_name: name, p_body: body });
  if (error) throw new Error("Unable to create the template.");
  revalidatePath("/dashboard/email");
}
export async function saveTemplate(form: FormData) {
  const template = id.parse(field(form, "template"));
  const revision = z.coerce.number().int().positive().parse(field(form, "revision"));
  const name = text(120).min(1).parse(field(form, "name"));
  const body = z.string().max(30000).parse(field(form, "body"));
  const { supabase } = await requirePermission("email", "edit");
  const { error } = await supabase.rpc("save_email_template", {
    p_id: template, p_revision: revision, p_name: name, p_body: body,
  });
  if (error?.code === "40001") throw new Error("This template changed. Reload before saving.");
  if (error) throw new Error("Unable to save the template.");
  revalidatePath("/dashboard/email");
  redirect("/dashboard/email?templateSaved=1");
}
export async function createCommunication(form: FormData) {
  const campaign = id.parse(field(form, "campaign"));
  const title = text(120).min(1).parse(field(form, "title"));
  const { supabase } = await requirePermission("email", "edit");
  const { data, error } = await supabase.rpc("create_email_communication", { p_campaign_id: campaign, p_title: title });
  if (error) throw new Error("Unable to create the communication.");
  revalidatePath(campaignPath(campaign));
  redirect(`${campaignPath(campaign)}/${id.parse(data)}`);
}
export async function saveCommunication(form: FormData) {
  const campaign = id.parse(field(form, "campaign"));
  const communication = id.parse(field(form, "communication"));
  const revision = z.coerce.number().int().positive().parse(field(form, "revision"));
  const trigger = z.enum(["manual", "registration", "relative_to_event"]).parse(field(form, "trigger"));
  const offset = field(form, "offset");
  const { supabase } = await requirePermission("email", "edit");
  const approve = field(form, "intent") === "approve";
  if (approve) await requirePermission("email", "approve");
  const functionName = approve ? "save_and_approve_email_communication" : "save_email_communication";
  const payload = {
    p_id: communication, p_revision: revision, p_title: text(120).min(1).parse(field(form, "title")),
    p_subject: text(200).parse(field(form, "subject")), p_preheader: text(200).parse(field(form, "preheader")),
    p_sender: text(254).parse(field(form, "sender")), p_audience: text(200).parse(field(form, "audience")),
    p_trigger_kind: trigger, p_offset_days: offset ? z.coerce.number().int().min(-365).max(365).parse(offset) : null,
    p_body: z.string().max(30000).parse(field(form, "body")),
  };
  const time = field(form, "deliveryTime");
  const { error } = field(form, "milestone") === "1"
    ? await supabase.rpc("save_event_email_milestone", {
      ...payload,
      p_enabled: field(form, "enabled") === "on",
      p_delivery_time: time ? z.iso.time({ precision: -1 }).parse(time) : null,
      p_approve: approve,
    })
    : await supabase.rpc(functionName, payload);
  if (error?.code === "40001") throw new Error("This communication changed. Reload before saving.");
  if (error?.code === "22023" && approve) throw new Error("Add a valid subject, sender, audience, content and any required timing before approving.");
  if (error) throw new Error("Unable to save the communication. Check its fields and try again.");
  revalidatePath(campaignPath(campaign));
  redirect(`${campaignPath(campaign)}/${communication}?saved=1`);
}
export async function transitionCommunication(form: FormData) {
  const campaign = id.parse(field(form, "campaign"));
  const communication = id.parse(field(form, "communication"));
  const revision = z.coerce.number().int().positive().parse(field(form, "revision"));
  const action = z.enum(["submit", "approve", "reject"]).parse(field(form, "action"));
  const { supabase } = await requirePermission("email", action === "submit" ? "edit" : "approve");
  const { error } = await supabase.rpc("transition_email_communication", { p_id: communication, p_revision: revision, p_action: action });
  if (error?.code === "40001") throw new Error("This communication changed. Reload before continuing.");
  if (error) throw new Error(error.message);
  revalidatePath(campaignPath(campaign));
  redirect(`${campaignPath(campaign)}/${communication}`);
}
export async function applyTemplate(form: FormData) {
  const campaign = id.parse(field(form, "campaign"));
  const communication = id.parse(field(form, "communication"));
  const template = id.parse(field(form, "template"));
  const revision = z.coerce.number().int().positive().parse(field(form, "revision"));
  const { supabase } = await requirePermission("email", "edit");
  const [current, selected] = await Promise.all([
    supabase.from("email_communications").select("id,campaign_id,revision,title,subject,preheader,sender,audience,trigger_kind,offset_days").eq("id", communication).eq("campaign_id", campaign).single(),
    supabase.from("email_templates").select("body").eq("id", template).single(),
  ]);
  if (current.error || selected.error || !current.data || !selected.data) throw new Error("Unable to load the communication or template.");
  if (current.data.revision !== revision) throw new Error("This communication changed. Reload before applying a template.");
  const row = current.data;
  const { error } = await supabase.rpc("save_email_communication", {
    p_id: row.id, p_revision: revision, p_title: row.title, p_subject: row.subject, p_preheader: row.preheader,
    p_sender: row.sender, p_audience: row.audience, p_trigger_kind: row.trigger_kind, p_offset_days: row.offset_days, p_body: selected.data.body,
  });
  if (error) throw new Error("Unable to apply the template. Reload and try again.");
  revalidatePath(campaignPath(campaign));
  redirect(`${campaignPath(campaign)}/${communication}?templateApplied=1`);
}

export async function createEventCampaign(form: FormData) {
  const eventId = z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER).parse(field(form, "event"));
  const { supabase } = await requirePermission("email", "edit");
  await requirePermission("events", "view");
  const { data, error } = await supabase.rpc("create_event_email_campaign", { p_event_id: eventId });
  if (error) throw new Error("Unable to create the event email campaign.");
  revalidatePath("/dashboard/email");
  redirect(campaignPath(id.parse(data)));
}

export async function recordEmailConsent(form: FormData) {
  const email = z.email().max(254).parse(field(form, "email").trim().toLowerCase());
  const scope = z.enum(["digest", "event_invitations", "all_promotions"]).parse(field(form, "scope"));
  const allowed = z.enum(["allow", "withdraw"]).parse(field(form, "decision")) === "allow";
  const evidence = text(500).min(1).parse(field(form, "evidence"));
  const eventId = scope === "event_invitations"
    ? z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER).parse(field(form, "event"))
    : null;
  const { supabase } = await requirePermission("email", "edit");
  const { data, error } = await supabase.rpc("record_email_consent", {
    p_email: email, p_scope: scope, p_event_id: eventId, p_allowed: allowed, p_evidence: evidence,
  });
  if (error) throw new Error("Unable to record the subscription preference.");
  revalidatePath("/dashboard/email/audience");
  redirect(`/dashboard/email/audience?contact=${id.parse(data)}&saved=1`);
}

export async function createDigest() {
  const { supabase } = await requirePermission("email", "edit");
  const { data, error } = await supabase.rpc("create_email_digest");
  if (error) throw new Error("Unable to create WMCC Digest.");
  revalidatePath("/dashboard/email");
  redirect(campaignPath(id.parse(data)));
}

export async function configureDigest(form: FormData) {
  const campaign = id.parse(field(form, "campaign"));
  const day = z.coerce.number().int().min(1).max(31).parse(field(form, "day"));
  const time = z.iso.time({ precision: -1 }).parse(field(form, "time"));
  const { supabase } = await requirePermission("email", "approve");
  const { error } = await supabase.rpc("configure_email_digest", {
    p_id: campaign, p_day: day, p_time: time, p_enabled: field(form, "enabled") === "on",
  });
  if (error) throw new Error("Unable to save the Digest schedule.");
  revalidatePath(campaignPath(campaign));
}

export async function createRecurringInvitation(form: FormData) {
  const campaign = id.parse(field(form, "campaign"));
  const { supabase } = await requirePermission("email", "edit");
  await requirePermission("events", "view");
  const { data, error } = await supabase.rpc("create_email_recurring_invitation", { p_campaign_id: campaign });
  if (error?.code === "22023") throw new Error("An uncanceled recurring schedule and a registration form are required.");
  if (error) throw new Error("Unable to create the recurring invitation.");
  revalidatePath(campaignPath(campaign));
  redirect(`${campaignPath(campaign)}/${id.parse(data)}`);
}

export async function setDigestDelivery(form: FormData) {
  const campaign = id.parse(field(form, "campaign"));
  const enabled = z.enum(["enable", "pause"]).parse(field(form, "delivery")) === "enable";
  if (enabled && process.env.EMAIL_DIGEST_DELIVERY_ENABLED !== "true") throw new Error("Digest delivery is disabled in this environment.");
  const { supabase } = await requirePermission("email", "approve");
  const { error } = await supabase.rpc("set_digest_delivery", { p_id: campaign, p_enabled: enabled });
  if (error) throw new Error("Unable to update Digest delivery.");
  revalidatePath(campaignPath(campaign));
}

export async function setInvitationDelivery(form: FormData) {
  const campaign = id.parse(field(form, "campaign"));
  const enabled = z.enum(["enable", "pause"]).parse(field(form, "delivery")) === "enable";
  if (enabled && process.env.EMAIL_INVITATION_DELIVERY_ENABLED !== "true") throw new Error("Invitation delivery is disabled in this environment.");
  const { supabase } = await requirePermission("email", "approve");
  const { error } = await supabase.rpc("set_invitation_delivery",{p_id: campaign,p_enabled: enabled});
  if (error?.code === "22023") throw new Error("Approve an enabled invitation and resolve unverified registrations before enabling delivery.");
  if (error) throw new Error("Unable to update invitation delivery.");
  revalidatePath(campaignPath(campaign));
}
