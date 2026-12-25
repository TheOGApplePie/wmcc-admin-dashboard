import styles from "@/features/socialCampaigns/components/CampaignLayout.module.css";
import { GuardedLink } from "@/features/navigation/UnsavedChangesProvider";
import { notFound } from "next/navigation";
import { readCalendarPosts } from "@/features/socialCampaigns/calendarPosts";
import { SocialPostQuery } from "@/features/socialCampaigns/lib/query";
import { readCampaign } from "@/features/socialCampaigns/readCampaigns";
import { createClient } from "@/utils/supabase/server";
import { requireViewerPermission } from "@/features/access/server";
import { z } from "zod";
import { PageShell } from "@/app/components/ui/PageShell";
import CampaignLifecycleControls from "@/features/socialCampaigns/components/CampaignLifecycleControls";
import CampaignCalendarSection from "@/features/socialCampaigns/components/CampaignCalendarSection";
import CampaignSettingsForm from "@/features/socialCampaigns/components/CampaignSettingsModal";
import CampaignReviewPanel from "@/features/socialCampaigns/components/CampaignReviewPanel";

export const dynamic = "force-dynamic";

export default async function CampaignPage({
  params,
  searchParams,
}: Readonly<{
  params: Promise<{ campaignId: string }>;
  searchParams: Promise<{ tab?: string | string[] }>;
}>) {
  const [{ campaignId }, { tab }] = await Promise.all([params, searchParams]);
  const showCalendar = tab === "calendar";
  const { permissions } = await requireViewerPermission("social", "view");
  if (!z.uuid().safeParse(campaignId).success) notFound();
  const supabase = await createClient();
  const [campaign, deliveries] = await Promise.all([
    readCampaign(supabase, campaignId).catch(() => notFound()),
    showCalendar ? readCalendarPosts(supabase, SocialPostQuery.parse({ campaignId })).catch(() => null) : null,
  ]);

  const campaignHref = `/dashboard/posts/${campaign.id}`;
  const campaignRevision = `${campaign.id}:${campaign.version}:${campaign.status}`;
  const canEdit = Boolean(permissions["social.edit"]);
  const canPublish = Boolean(permissions["social.publish"]);
  const canDelete = Boolean(permissions["social.delete"]);

  return (
    <PageShell
      title={campaign.name}
      subtitle={campaign.events?.title ?? "Standalone campaign"}
      noPad
    >
      <div className={`${styles.page} bg-canvas p-6`}>
        <div className="mx-auto flex max-w-6xl flex-col gap-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <GuardedLink
              href="/dashboard/posts"
              className="inline-flex items-center gap-2 text-sm font-semibold text-teal"
            >
              <svg aria-hidden="true" className="shrink-0" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                <path d="m12 5-7 7 7 7M5 12h14" />
              </svg>
              All campaigns
            </GuardedLink>
            <CampaignLifecycleControls
              id={campaign.id}
              version={campaign.version}
              status={campaign.status}
              handoff={campaign.social_campaign_approval_handoffs}
              eventPublished={
                !campaign.event_id ||
                campaign.events?.publication_status === "published"
              }
              canPublish={canPublish}
              canEdit={canEdit}
              canDelete={canDelete}
            />
          </div>

          {campaign.event_id && permissions["events.view"] && <GuardedLink href={`/dashboard/events/${campaign.event_id}`} className="self-start text-sm font-semibold text-teal hover:underline">View linked event</GuardedLink>}

          {(campaign.needs_review || campaign.schedule_review_pending || campaign.defaults_review_pending) && <CampaignReviewPanel campaign={campaign} canReview={canPublish} canEdit={canEdit} />}

          <nav aria-label="Campaign tabs" className="flex gap-6 border-b border-line">
            {[
              { href: campaignHref, label: "Campaign settings", active: !showCalendar },
              { href: `${campaignHref}?tab=calendar`, label: "Calendar", active: showCalendar },
            ].map(({ href, label, active }) => (
              <GuardedLink key={href} href={href} prefetch={false} aria-current={active ? "page" : undefined}
                className={`border-b-2 pb-4 pt-2 text-sm transition-colors sm:text-base ${active ? "border-teal font-semibold text-ink" : "border-transparent text-muted hover:text-ink"}`}>
                {label}
              </GuardedLink>
            ))}
          </nav>

          {showCalendar ? (
            <CampaignCalendarSection key={campaignRevision} campaign={campaign} initialDeliveries={deliveries?.posts ?? []}
              canEdit={canEdit} canPublish={canPublish} canDelete={canDelete} />
          ) : (
            <CampaignSettingsForm key={campaignRevision} campaign={campaign} canEdit={canEdit} canPublish={canPublish} />
          )}
        </div>
      </div>
    </PageShell>
  );
}
