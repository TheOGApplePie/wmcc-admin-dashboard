import { z } from "zod";

export const CampaignStatusZod = z.enum([
  "draft",
  "active",
  "paused",
  "completed",
  "archived",
]);
export const SocialPostChannelZod = z.enum([
  "instagram_feed",
  "instagram_story",
  "instagram_reel",
  "whatsapp",
  "tiktok_reel",
]);

const HttpsUrlZod = z
  .url()
  .refine(
    (value) => URL.canParse(value) && new URL(value).protocol === "https:",
    "URL must use HTTPS.",
  );
export const SocialMediaItemZod = z.object({
  url: HttpsUrlZod,
  alt_text: z.string().trim().max(1_000),
});

const PlatformDefaultZod = z.object({ message: z.string().max(2200), poster: SocialMediaItemZod.nullable() }).strict();
export const PlatformDefaultsZod = z.object({
  instagram: PlatformDefaultZod.optional(),
  whatsapp: PlatformDefaultZod.optional(),
  tiktok: PlatformDefaultZod.optional(),
  instagram_feed: PlatformDefaultZod.optional(),
  instagram_story: PlatformDefaultZod.optional(),
  instagram_reel: PlatformDefaultZod.optional(),
  tiktok_reel: PlatformDefaultZod.optional(),
}).strict();
export type PlatformDefaults = z.infer<typeof PlatformDefaultsZod>;

export const CreateCampaignZod = z
  .object({
    name: z.string().trim().min(1, "Campaign name is required.").max(120),
    description: z.string().trim().max(2_000).default(""),
    event_id: z.coerce.number().int().positive().nullable().optional(),
    starts_on: z.iso.date().nullable().optional(),
    ends_on: z.iso.date().nullable().optional(),
    default_channels: z.array(SocialPostChannelZod).refine(channels => new Set(channels).size === channels.length, "Choose each channel only once.").default([]),
    platform_defaults: PlatformDefaultsZod.optional(),
    default_assigned_to: z.uuid().nullable().optional(),
    launch_occurrence_at: z.iso.datetime({ offset: true }).nullable().optional(),
  })
  .superRefine((data, ctx) => {
    if (data.starts_on && data.ends_on && data.ends_on < data.starts_on) {
      ctx.addIssue({
        code: "custom",
        path: ["ends_on"],
        message: "End date must be on or after the start date.",
      });
    }
  });

export const UpdateCampaignZod = CreateCampaignZod.safeExtend({
  apply_to_scheduled: z.boolean().optional(),
  version: z.number().int().positive(),
  id: z.uuid(),
  status: CampaignStatusZod,
});

export const CampaignIdZod = z.object({ id: z.uuid() });

export const CampaignLifecycleZod = z.object({
  id: z.uuid(),
  action: z.enum(["activate", "pause", "resume", "complete"]),
});
export const ApproveCampaignPlanZod = z.object({ id: z.uuid(), version: z.number().int().positive(), request_id: z.uuid() });

export const GenerateCampaignProposalZod = z.object({
  id: z.uuid(),
  preview: z.boolean().default(true),
  launch_behavior: z.enum(["next", "reminders_only"]).optional(),
});

export const PreviewCampaignPlanZod = z.object({
  event_id: z.number().int().positive(),
  channels: z.array(SocialPostChannelZod).min(1).max(5),
  horizon_days: z.number().int().min(1).max(90).default(28),
});

const MilestoneZod = z.union([z.literal(28), z.literal(21), z.literal(14), z.literal(10), z.literal(7), z.literal(4), z.literal(2), z.literal(0)]);
export const CampaignPlanPostZod = z.object({
  title: z.string().trim().min(1).max(120),
  channel: SocialPostChannelZod,
  caption: z.string().max(2200),
  media_items: z.array(SocialMediaItemZod).max(10),
  hashtags: z.array(z.string().trim().min(1).max(100)).max(30),
  planned_at: z.iso.datetime({ offset: true }),
  origin: z.enum(["automatic", "customized", "manual"]),
  source: z.object({
    schedule_id: z.uuid(),
    source_date: z.iso.date(),
    milestone: MilestoneZod,
    occurrence_at: z.iso.datetime({ offset: true }),
  }).strict().nullable(),
}).strict().superRefine((post, ctx) => {
  if ((post.origin === "manual") !== (post.source === null)) ctx.addIssue({ code: "custom", path: ["source"], message: "Manual posts and event suggestions must retain their correct source." });
});

export const CreateCampaignPlanZod = z.object({
  request_id: z.uuid(),
  campaign: CreateCampaignZod,
  posts: z.array(CampaignPlanPostZod).min(1, "Add at least one post.").max(500),
  event_version: z.number().int().positive().nullable(),
  schedule_versions: z.array(z.tuple([z.uuid(), z.number().int().positive(), z.boolean()])).max(100),
  suppressed: z.array(z.object({ schedule_id: z.uuid(), source_date: z.iso.date(), milestone: MilestoneZod, channel: SocialPostChannelZod }).strict()).max(1000).default([]),
}).strict();
export const CreateCampaignNowZod = CreateCampaignPlanZod.extend({
  now_posts: z.array(CampaignPlanPostZod.safeExtend({ request_id: z.uuid() })).min(1).max(5),
});

export const UpdatePlannedPostZod = CampaignPlanPostZod.safeExtend({ id: z.uuid(), version: z.number().int().positive() });
export const SaveExactPostZod = CampaignPlanPostZod.safeExtend({ id: z.uuid(), version: z.number().int().positive(), request_id: z.uuid(), approve: z.boolean(), post_now: z.boolean().default(false) });
export const CreateExactPostZod = CampaignPlanPostZod.safeExtend({ campaign_id: z.uuid(), request_id: z.uuid(), approve: z.boolean(), post_now: z.boolean().default(false), cancellation_request_id: z.uuid().nullable().default(null) });

export const ReviewVerdictZod = z.object({ campaign_id: z.uuid(), version: z.number().int().positive() });

export const CampaignMediaLinkZod = z.object({
  url: HttpsUrlZod,
});

const SocialPostFieldsZod = z
  .object({
    id: z.uuid(),
    version: z.number().int().positive(),
    title: z.string().trim().min(1).max(120),
    caption: z.string().max(2_200),
    media_items: z.array(SocialMediaItemZod).max(10).default([]),
    hashtags: z.array(z.string().trim().min(1).max(100)).max(30).default([]),
    channel: SocialPostChannelZod,
    scheduled_date: z.iso.date().nullable(),
    time_slot: z.enum(["morning", "afternoon", "evening"]).nullable(),
    status: z.enum(["draft", "scheduled"]),
  });

export const UpdateSocialPostZod = SocialPostFieldsZod
  .superRefine((data, ctx) => {
    const mediaCount = data.media_items.length;
    if (data.channel !== "instagram_feed" && mediaCount > 1) {
      ctx.addIssue({
        code: "custom",
        path: ["media_items"],
        message: "Only Instagram Feed supports multiple media links.",
      });
    }
    if (data.channel === "whatsapp" && data.media_items.some(item => {
      const url = new URL(item.url);
      let path: string;
      try { path = decodeURIComponent(url.pathname); } catch { return true; }
      return !path.startsWith("/storage/v1/object/public/event-posters/public/") || !/\.jpe?g$/i.test(path) || path.split("/").some(segment => segment === "." || segment === "..");
    })) ctx.addIssue({code: "custom", path: ["media_items"], message: "WhatsApp media must be a JPEG poster from event-posters/public. Videos are unsupported."});
    if (data.channel === "instagram_feed" || data.channel === "instagram_reel") {
      const combined = [data.caption.trim(), data.hashtags.map(tag => `#${tag.replace(/^#/, "")}`).join(" ")].filter(Boolean).join("\n\n");
      if (combined.length > 2200) ctx.addIssue({code: "custom", path: ["hashtags"], message: "Caption and hashtags together must be 2,200 characters or fewer."});
      const count = (combined.match(/#[^\s#]+/g) ?? []).length;
      if (count > 30) ctx.addIssue({code: "custom", path: ["hashtags"], message: "Use at most 30 hashtags across the caption and hashtag field."});
    }
    if (data.status === "scheduled") {
      if (data.channel !== "instagram_story" && !data.caption.trim()) ctx.addIssue({code: "custom", path: ["caption"], message: "Caption is required to schedule."});
      if (data.channel !== "whatsapp" && !data.media_items.length) ctx.addIssue({code: "custom", path: ["media_items"], message: "Media is required for this platform."});
      if (!data.scheduled_date)
        ctx.addIssue({
          code: "custom",
          path: ["scheduled_date"],
          message: "Date is required.",
        });
      if (!data.time_slot)
        ctx.addIssue({
          code: "custom",
          path: ["time_slot"],
          message: "Time slot is required.",
        });
      if (
        data.channel === "instagram_feed" &&
        data.media_items.some((item) => !item.alt_text.trim())
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["media_items"],
          message: "Alt text is required for every Instagram image.",
        });
      }
    }
  });

export const DeleteSocialPostZod = z.object({ id: z.uuid() });

export const CreateManualSocialPostZod = SocialPostFieldsZod
  .omit({id: true, version: true, status: true})
  .extend({campaign_id: z.uuid(), mode: z.enum(["draft", "scheduled"])})
  .superRefine((data, ctx) => {
    const result = UpdateSocialPostZod.safeParse({...data, id: "00000000-0000-4000-8000-000000000000", version: 1, status: data.mode});
    if (!result.success) for (const issue of result.error.issues) ctx.addIssue({...issue, code: "custom"});
  });

export type CampaignStatus = z.infer<typeof CampaignStatusZod>;
export type SocialPostChannel = z.infer<typeof SocialPostChannelZod>;

export type SocialPostStatus =
  | "draft"
  | "proposed"
  | "scheduled"
  | "due"
  | "processing"
  | "provider_processing"
  | "sent"
  | "failed"
  | "skipped"
  | "cancelled";

export interface SocialCalendarPost {
  approval_handoff?: { status: "pending" | "revisions_requested" | "approved"; revision_message: string | null } | null;
  id: string;
  campaign_id: string;
  campaign_name: string;
  campaign_status: CampaignStatus;
  version: number;
  needs_review: boolean;
  review_reason: string | null;
  post_title: string;
  caption: string;
  media_items: Array<{ url: string; alt_text: string }>;
  hashtags: string[];
  channel: SocialPostChannel;
  schedule_platform: "instagram" | "whatsapp" | "tiktok";
  scheduled_date: string | null;
  time_slot: "morning" | "afternoon" | "evening" | null;
  scheduled_at: string | null;
  planned_at?: string | null;
  post_kind?: "normal" | "cancellation";
  cancellation_request_id?: string | null;
  status: SocialPostStatus;
  publisher_user_id?: string | null;
  attempt_count: number;
  retryable: boolean;
  reconciliation_required?: boolean;
  next_attempt_at: string | null;
  provider_error: string | null;
  external_id?: string | null;
  provider_processing_started_at?: string | null;
}

export interface SocialCampaign {
  social_campaign_approval_handoffs?: { status: "pending" | "revisions_requested" | "approved"; revision_message: string | null } | null;
  id: string;
  version: number;
  name: string;
  description: string;
  event_id: number | null;
  status: CampaignStatus;
  needs_review: boolean;
  review_reason: string | null;
  schedule_review_pending?: boolean;
  defaults_review_pending?: boolean;
  starts_on: string | null;
  ends_on: string | null;
  default_channels: SocialPostChannel[];
  platform_defaults: PlatformDefaults;
  default_assigned_to: string | null;
  launch_occurrence_at: string | null;
  launch_decision_made: boolean;
  generation_enabled: boolean;
  generation_horizon_days: number;
  generation_lead_days: number;
  generated_through: string | null;
  last_generated_at: string | null;
  next_generation_at: string | null;
  schedule_event_snapshot: Record<string, unknown>;
  current_event_snapshot: Record<string, unknown>;
  created_by: string;
  created_at: string;
  updated_at: string;
  events?: {
    title: string;
    publication_status: "draft" | "published" | "archived";
    event_schedules: { id: string; recurrence_rule_id: number | null }[];
  } | null;
}

export interface CampaignEventOption {
  id: number;
  title: string;
  publication_status: "draft" | "published" | "archived";
  is_recurring: boolean;
  campaign_id: string | null;
}

export interface AdminUserOption {
  id: string;
  email: string;
}

/** Minimal campaign list DTO; detailed snapshots remain server-side until requested. */
export type SocialCampaignSummary = Pick<SocialCampaign, "id" | "name" | "description" | "status" | "created_at" | "event_id" | "social_campaign_approval_handoffs">;
