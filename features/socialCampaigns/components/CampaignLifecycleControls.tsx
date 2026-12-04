"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import toast from "react-hot-toast";
import {
  archiveSocialCampaign,
  transitionSocialCampaign,
  approveSavedCampaignPlan,
  submitCampaignForApproval,
  requestCampaignRevisions,
} from "@/actions/socialCampaigns";
import type { CampaignStatus } from "@/app/schemas/socialCampaigns";

export default function CampaignLifecycleControls({
  id,
  version,
  status,
  canPublish,
  canEdit,
  canDelete,
  eventPublished = true,
  handoff,
}: Readonly<{
  id: string;
  version: number;
  status: CampaignStatus;
  canPublish: boolean;
  canEdit: boolean;
  canDelete: boolean;
  eventPublished?: boolean;
  handoff?: { status: "pending" | "revisions_requested" | "approved"; revision_message: string | null } | null;
}>) {
  const router = useRouter();
  const [working, setWorking] = useState(false);
  const [revisionOpen, setRevisionOpen] = useState(false);
  const [revisionMessage, setRevisionMessage] = useState("");
  const revisionDialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { if (revisionOpen) revisionDialog.current?.showModal(); }, [revisionOpen]);
  const approvalRequest = useRef<string | null>(null);
  const submit = async () => {
    setWorking(true);
    try {
      const result = await submitCampaignForApproval({ id, version });
      if (!result?.data || result.data.error) throw new Error(result?.data?.error || result?.serverError || "Could not submit the campaign.");
      const adjusted = result.data.data?.adjusted ?? 0;
      toast.success(adjusted ? `Submitted. ${adjusted} post time(s) moved to avoid conflicts.` : "Campaign submitted for approval.");
      router.refresh();
    } catch (error) { toast.error(error instanceof Error ? error.message : "Could not submit the campaign."); }
    finally { setWorking(false); }
  };
  const requestRevisions = async () => {
    setWorking(true);
    try {
      const result = await requestCampaignRevisions({ id, version, message: revisionMessage });
      if (!result?.data || result.data.error) throw new Error(result?.data?.error || result?.serverError || "Could not request revisions.");
      toast.success("Revisions requested."); setRevisionOpen(false); setRevisionMessage(""); router.refresh();
    } catch (error) { toast.error(error instanceof Error ? error.message : "Could not request revisions."); }
    finally { setWorking(false); }
  };
  const transition =
    status === "draft"
      ? "activate"
      : status === "active"
        ? "pause"
        : status === "paused"
          ? "resume"
          : null;

  const changeStatus = async (
    action: "activate" | "pause" | "resume" | "complete",
  ) => {
    if (action === "resume" && !confirm("Resume this campaign? Posts that became overdue while it was paused will be held for review; they will not publish automatically.")) return;
    setWorking(true);
    try {
      if (action === "activate" && !approvalRequest.current) approvalRequest.current = crypto.randomUUID();
      const result = action === "activate" ? await approveSavedCampaignPlan({ id, version, request_id: approvalRequest.current! }) : await transitionSocialCampaign({ id, action });
      if (!result?.data || result.data.error) {
        toast.error(
          result?.data?.error ||
            result?.serverError ||
            "Could not update campaign.",
        );
        return;
      }
      toast.success(
        action === "complete"
          ? "Campaign marked as completed."
          : action === "resume"
            ? "Campaign resumed. Overdue posts are held for review."
            : "Campaign updated.",
      );
      router.refresh();
    } catch {
      toast.error("Could not update campaign.");
    } finally {
      setWorking(false);
    }
  };

  const remove = async () => {
    if (
      !confirm(
        "Remove this campaign? An empty draft is permanently deleted; otherwise it is archived, pending posts are cancelled, and its history is preserved.",
      )
    )
      return;
    setWorking(true);
    const result = await archiveSocialCampaign({ id });
    setWorking(false);
    if (result?.data?.error) return toast.error(result.data.error);
    toast.success(
      result?.data?.data?.deleted
        ? "Empty draft campaign deleted."
        : "Campaign archived.",
    );
    router.push("/dashboard/posts");
    router.refresh();
  };

  return (
    <div className="flex flex-wrap gap-2">
      {status === "draft" && handoff?.status === "pending" && <p className="w-full text-sm font-semibold text-amber-800" role="status">Awaiting approval · proposed times are reserved</p>}
      {status === "draft" && handoff?.status === "revisions_requested" && <p className="w-full rounded-xl bg-amber-50 p-3 text-sm text-amber-900">Revisions requested: {handoff.revision_message}</p>}
      {status === "draft" && canEdit && handoff?.status !== "pending" && <button type="button" disabled={working} onClick={submit} className="rounded-xl border border-teal px-4 py-2 text-sm font-semibold text-teal disabled:opacity-50">Submit for approval</button>}
      {status === "draft" && canPublish && handoff?.status === "pending" && <button type="button" disabled={working} onClick={() => setRevisionOpen(true)} className="rounded-xl border border-line px-4 py-2 text-sm font-semibold">Request revisions</button>}
      {revisionOpen && <dialog ref={revisionDialog} aria-labelledby="revision-title" onCancel={event => { event.preventDefault(); if (!working) setRevisionOpen(false); }} className="m-auto w-[calc(100%_-_2rem)] max-w-lg rounded-2xl bg-surface p-6 text-ink shadow-xl backdrop:bg-black/50">
        <h2 id="revision-title" className="text-lg font-semibold">Request revisions</h2><p className="mt-2 text-sm text-muted">The proposed times will be released and the editor will be notified.</p>
        <label className="mt-4 block text-sm font-semibold">What needs to change?<textarea value={revisionMessage} onChange={event => setRevisionMessage(event.target.value)} maxLength={2000} className="mt-1 min-h-28 w-full rounded-xl border border-line p-3 font-normal" /></label>
        <div className="mt-4 flex justify-end gap-3"><button type="button" disabled={working} onClick={() => setRevisionOpen(false)}>Cancel</button><button type="button" disabled={working || !revisionMessage.trim()} onClick={requestRevisions} className="rounded-xl bg-teal px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">Send request</button></div>
      </dialog>}
      {!eventPublished && (
        <p className="w-full text-sm text-muted">
          Publish the linked event before activating this campaign. Event
          publication does not activate it automatically.
        </p>
      )}
      {status === "draft" && canPublish && !canEdit && <p className="w-full text-sm text-muted">Campaign approval also requires social edit permission.</p>}
      {canPublish && transition && (
        <button
          type="button"
          disabled={working || (!eventPublished && transition !== "pause") || (transition === "activate" && !canEdit)}
          onClick={() => changeStatus(transition)}
          className="rounded-xl bg-teal px-4 py-2 text-sm font-semibold text-white disabled:opacity-50"
        >
          {transition === "activate"
            ? "Approve and schedule"
            : transition === "pause"
              ? "Pause"
              : "Resume"}
        </button>
      )}
      {canPublish && (status === "active" || status === "paused") && (
        <button
          type="button"
          disabled={working}
          onClick={() => changeStatus("complete")}
          className="rounded-xl border border-teal bg-surface px-4 py-2 text-sm font-semibold text-teal-dark disabled:opacity-50"
        >
          Mark completed
        </button>
      )}
      {status === "completed" && (
        <span
          role="status"
          className="self-center rounded-full bg-teal-soft px-3 py-1 text-sm font-semibold text-teal-dark"
        >
          Completed
        </span>
      )}
      {canDelete && status !== "archived" && (
        <button
          type="button"
          disabled={working}
          onClick={remove}
          className="rounded-xl border border-line bg-surface px-4 py-2 text-sm font-semibold text-muted disabled:opacity-50"
        >
          Remove
        </button>
      )}
    </div>
  );
}
