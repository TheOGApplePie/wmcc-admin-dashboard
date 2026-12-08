import { NextRequest, NextResponse } from "next/server";
import { createServiceClient } from "@/utils/supabase/serviceRole";
import {
  publishDelivery,
  type ClaimedDelivery,
} from "@/features/socialCampaigns/delivery/publishers";

import { deliverDueDigest, deliverDueInvitation } from "@/features/email/campaignDelivery";
import { createMailerLite } from "@/features/email/mailerlite";
import { withCronLogging } from "./_logging";

function authorized(req: NextRequest): boolean {
  const secret = process.env.CRON_SECRET;
  return Boolean(
    secret && req.headers.get("authorization") === `Bearer ${secret}`,
  );
}

type FailedDelivery = Pick<
  ClaimedDelivery,
  "delivery_id" | "platform" | "attempt_number"
>;

async function notifyTerminalFailure(delivery: FailedDelivery, error: string) {
  const supabase = createServiceClient();
  const { error: notificationError } = await supabase.rpc(
    "notify_social_publishers",
    {
      p_type: "social_delivery_failed",
      p_title: "Social post needs attention",
      p_body: `${delivery.platform} delivery needs attention (attempt ${delivery.attempt_number}): ${error}`,
      p_entity_type: "social_post",
      p_entity_id: delivery.delivery_id,
    },
  );
  if (notificationError) throw new Error(notificationError.message);
}

export async function runDeliveryCron(req: NextRequest, onlyPostId?: string): Promise<NextResponse> {
  return withCronLogging("delivery", async (log) => {
    if (!authorized(req)) {
      log.warn("unauthorized", {
        secretConfigured: Boolean(process.env.CRON_SECRET),
      });
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    const socialEnabled = process.env.SOCIAL_DELIVERY_ENABLED === "true";
    const digestEnabled = !onlyPostId && process.env.EMAIL_DIGEST_DELIVERY_ENABLED === "true";
    const invitationEnabled = !onlyPostId && process.env.EMAIL_INVITATION_DELIVERY_ENABLED === "true";
    if (!socialEnabled && !digestEnabled && !invitationEnabled) {
      log.summary({ bypassed: true });
      return NextResponse.json({ ok: true, summary: { bypassed: true } });
    }
    const supabase = createServiceClient();
    const token = process.env.MAILERLITE_API_TOKEN?.trim();
    const provider = token ? createMailerLite(token) : null;
    const runEmail = async (enabled: boolean, dispatch: typeof deliverDueDigest, allowlisted: string | undefined) => {
      if (!enabled) return { outcome: "disabled", issues: 0 };
      if (!provider) return { outcome: "token_missing", issues: 1 };
      const allowlist = allowlisted?.split(",").map(email => email.trim().toLowerCase()).filter(Boolean);
      return dispatch(supabase,provider,new Date(),allowlist ? new Set(allowlist) : null)
        .catch(() => ({ outcome: "worker_failed", issues: 1 }));
    };
    const email = Promise.all([
      runEmail(digestEnabled, deliverDueDigest, process.env.MAILERLITE_DIGEST_RECIPIENT_ALLOWLIST),
      runEmail(invitationEnabled, deliverDueInvitation, process.env.MAILERLITE_INVITATION_RECIPIENT_ALLOWLIST),
    ]).then(([digest,invitation]) => ({ digest, invitation }));
    if (!socialEnabled) {
      const results = await email;
      const ok = results.digest.issues + results.invitation.issues === 0;
      log.summary({ bypassed: true, ...results });
      return NextResponse.json({ ok, summary: { bypassed: true, ...results } }, { status: ok ? 200 : 503 });
    }
    let notificationFailures = 0;
    const notifyFailure = async (delivery: FailedDelivery, error: string) => {
      try { await notifyTerminalFailure(delivery, error); }
      catch (notificationError) {
        notificationFailures++;
        log.error("delivery_notification_failed", { deliveryId: delivery.delivery_id, error: notificationError instanceof Error ? notificationError.message : String(notificationError) });
      }
    };
    const staleBefore = new Date(Date.now() - 30 * 60_000).toISOString();
    const { data: recovered, error: recoveryError } = onlyPostId ? { data: [], error: null } : await supabase.rpc(
      "recover_stuck_social_posts", { p_stale_before: staleBefore },
    );
    if (recoveryError) {
      log.error("recovery_failed", { error: recoveryError.message });
      await email;
      return NextResponse.json(
        { error: recoveryError.message },
        { status: 500 },
      );
    }
    for (const delivery of recovered ?? []) {
      if (delivery.terminal) {
        await notifyFailure(
          {
            delivery_id: delivery.delivery_id,
            platform: delivery.platform,
            attempt_number: delivery.attempt_number,
          },
          "The worker stopped before the provider outcome was recorded. Confirm the outcome before retrying.",
        );
      }
    }
    const { data: unauthorized, error: holdError } = onlyPostId ? { data: [], error: null } : await supabase.rpc("hold_unauthorized_due_social_posts", { p_limit: 100 });
    if (holdError) {
      log.error("publisher_hold_failed", { error: holdError.message });
      return NextResponse.json({ error: holdError.message }, { status: 500 });
    }
    for (const delivery of unauthorized ?? []) {
      await notifyFailure(delivery, "The publishing administrator is no longer authorized or needs to reconnect WhatsApp.");
    }
    const { data, error } = onlyPostId
      ? await supabase.rpc("claim_specific_social_post", { p_id: onlyPostId })
      : await supabase.rpc("claim_social_posts", { p_limit: 5 });
    if (error) {
      log.error("claim_failed", { error: error.message });
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    const results: Array<{ id: string; platform?: ClaimedDelivery["platform"]; ok: boolean; pending?: boolean; retrying?: boolean; error?: string }> = [];
    await Promise.all(((data ?? []) as ClaimedDelivery[]).map(async (delivery) => {
      try {
      const context = {
        deliveryId: delivery.delivery_id,
        platform: delivery.platform,
        attempt: delivery.attempt_number,
      };
      const result = await publishDelivery(delivery);
      if (result.uncertain) {
        const { error: holdError } = await supabase.rpc("mark_social_delivery_uncertain", {
          p_id: delivery.delivery_id, p_provider_id: result.providerId ?? null, p_error: result.error ?? null,
        });
        if (holdError) {
          log.error("reconciliation_hold_failed", { ...context, error: holdError.message });
          results.push({ id: delivery.delivery_id, ok: false, error: holdError.message });
        } else {
          await notifyFailure(delivery, "The provider outcome is unknown. Confirm it before retrying.");
          results.push({ id: delivery.delivery_id, ok: false, error: "Provider outcome requires reconciliation." });
        }
        return;
      }
      if (result.pending) {
        const { error: pendingError } = await supabase.rpc(
          "mark_social_delivery_provider_processing",
          {
            p_delivery_id: delivery.delivery_id,
            p_provider_post_id: result.providerId ?? null,
            p_message:
              result.error ?? "Provider is processing the publication.",
          },
        );
        if (pendingError)
          log.error("provider_state_save_failed", {
            ...context,
            error: pendingError.message,
          });
        results.push({
          id: delivery.delivery_id,
          platform: delivery.platform,
          ok: false,
          pending: !pendingError,
          error: pendingError?.message,
        });
        return;
      }
      const { error: completionError } = await supabase.rpc(
        "complete_social_delivery_attempt",
        {
          p_delivery_id: delivery.delivery_id,
          p_success: result.success,
          p_provider_post_id: result.providerId ?? null,
          p_external_url: result.externalUrl ?? null,
          p_error: result.error ?? null,
          p_retryable: result.retryable ?? false,
        },
      );
      if (completionError) {
        log.error("completion_save_failed", {
          ...context,
          error: completionError.message,
        });
        results.push({
          id: delivery.delivery_id,
          ok: false,
          error: completionError.message,
        });
        return;
      }
      const terminalFailure =
        !result.success && (!result.retryable || delivery.attempt_number >= 3);
      if (terminalFailure) log.error("delivery_failed", context);
      else if (!result.success) log.warn("delivery_retry_pending", context);
      if (terminalFailure)
        await notifyFailure(
          delivery,
          result.error ?? "Unknown provider failure.",
        );
      results.push({
        id: delivery.delivery_id,
        platform: delivery.platform,
        ok: result.success,
        retrying: !result.success && !terminalFailure,
      });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        log.error("delivery_worker_failed", { deliveryId: delivery.delivery_id, error: message });
        results.push({ id: delivery.delivery_id, ok: false, error: message });
      }
    }));
    const summary = {
      recovered: recovered?.length ?? 0,
      notificationFailures,
      claimed: results.length,
      sent: results.filter((result) => result.ok).length,
      pending: results.filter((result) => "pending" in result && result.pending)
        .length,
      retrying: results.filter(
        (result) => "retrying" in result && result.retrying,
      ).length,
      failed: results.filter(
        (result) =>
          !result.ok &&
          !("pending" in result && result.pending) &&
          !("retrying" in result && result.retrying),
      ).length,
    };
    const emailResults = await email;
    log.summary({ ...summary, ...emailResults });

    const ok = summary.failed === 0 && summary.notificationFailures === 0 && emailResults.digest.issues + emailResults.invitation.issues === 0;
    return NextResponse.json({ ok, summary: { ...summary, ...emailResults } }, { status: ok ? 200 : 503 });
  });
}
