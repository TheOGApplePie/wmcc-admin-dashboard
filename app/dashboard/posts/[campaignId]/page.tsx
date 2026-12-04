import styles from "@/features/socialCampaigns/components/CampaignLayout.module.css";
import Link from "next/link";
import { notFound } from "next/navigation";
import { readCalendarPosts } from "@/features/socialCampaigns/calendarPosts";
import { SocialPostQuery } from "@/features/socialCampaigns/lib/query";
import { readCampaign } from "@/features/socialCampaigns/readCampaigns";
import { createClient } from "@/utils/supabase/server";
import { requireViewerPermission } from "@/features/access/server";
import { z } from "zod";
import { PageShell } from "@/app/components/ui/PageShell";
import CampaignLifecycleControls from "@/features/socialCampaigns/components/CampaignLifecycleControls";
import CampaignPageActions from "@/features/socialCampaigns/components/CampaignPageActions";
import CampaignReviewPanel from "@/features/socialCampaigns/components/CampaignReviewPanel";

export const dynamic = "force-dynamic";

export default async function CampaignPage({
  params,
}: Readonly<{ params: Promise<{ campaignId: string }> }>) {
  const { campaignId } = await params;
  const { permissions } = await requireViewerPermission("social", "view");
  if (!z.uuid().safeParse(campaignId).success) notFound();
  const supabase = await createClient();
  const [campaign, deliveries] = await Promise.all([
    readCampaign(supabase, campaignId).catch(() => notFound()),
    readCalendarPosts(supabase, SocialPostQuery.parse({ campaignId })).catch(() => null),
  ]);

  return (
    <PageShell
      title={campaign.name}
      subtitle={campaign.events?.title ?? "Standalone campaign"}
      noPad
    >
      <div className={`${styles.page} bg-canvas p-6`}>
        <div className="mx-auto flex max-w-6xl flex-col gap-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <Link
              href="/dashboard/posts"
              className="inline-flex items-center gap-2 text-sm font-semibold text-teal"
            >
              <svg aria-hidden="true" className="shrink-0" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                <path d="m12 5-7 7 7 7M5 12h14" />
              </svg>
              All campaigns
            </Link>
            <CampaignLifecycleControls
              id={campaign.id}
              version={campaign.version}
              status={campaign.status}
              handoff={campaign.social_campaign_approval_handoffs}
              eventPublished={
                !campaign.event_id ||
                campaign.events?.publication_status === "published"
              }
              canPublish={Boolean(permissions["social.publish"])}
              canEdit={Boolean(permissions["social.edit"])}
              canDelete={Boolean(permissions["social.delete"])}
            />
          </div>

          {campaign.event_id && permissions["events.view"] && <Link href={`/dashboard/events/${campaign.event_id}`} className="self-start text-sm font-semibold text-teal hover:underline">View linked event</Link>}

          {(campaign.needs_review || campaign.schedule_review_pending || campaign.defaults_review_pending) && <CampaignReviewPanel campaign={campaign} canReview={Boolean(permissions["social.publish"])} canEdit={Boolean(permissions["social.edit"])} />}

          <CampaignPageActions
            key={`${campaign.id}:${campaign.version}:${campaign.status}`}
            initialCampaign={campaign}
            initialDeliveries={deliveries?.posts ?? []}
            canEdit={Boolean(permissions["social.edit"])}
            canPublish={Boolean(permissions["social.publish"])}
            canDelete={Boolean(permissions["social.delete"])}
          />
        </div>
      </div>
    </PageShell>
  );
}
