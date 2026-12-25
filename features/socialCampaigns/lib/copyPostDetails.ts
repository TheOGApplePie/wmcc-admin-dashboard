import { z } from "zod";
import { SocialMediaItemZod, type SocialCalendarPost } from "@/app/schemas/socialCampaigns";

export const COPY_TARGET_LIMIT = 500;
export const COPY_TARGET_STATUSES = ["draft", "proposed", "scheduled", "failed"] as const;

export const CopyTargetQuery = z.object({
  campaignId: z.uuid(),
  sourceId: z.uuid().optional(),
  platform: z.enum(["instagram", "whatsapp", "tiktok"]).optional(),
  status: z.enum(["all", ...COPY_TARGET_STATUSES]),
  page: z.number().int().min(1).max(100000),
});

export type CopyTarget = Pick<SocialCalendarPost, "id" | "version" | "channel" | "status"> & {
  title: string;
  display_at: string;
};

export const COPY_FIELDS = {
  caption: "Caption / message",
  media_items: "Media and alt text",
  hashtags: "Hashtags",
} as const;
export type CopyField = keyof typeof COPY_FIELDS;
export const CopyDetailsZod = z.object({
  caption: z.string().max(2200),
  media_items: z.array(SocialMediaItemZod).max(10),
  hashtags: z.array(z.string().min(1).max(100)).max(30),
});
export const CopyPostDetailsZod = z
  .object({
    source_id: z.uuid().optional(),
    platform: z.enum(["instagram", "whatsapp", "tiktok"]).optional(),
    campaign_id: z.uuid(),
    fields: z
      .array(z.enum(Object.keys(COPY_FIELDS) as [CopyField, ...CopyField[]]))
      .min(1),
    details: CopyDetailsZod.partial(),
    targets: z
      .array(z.object({ id: z.uuid(), version: z.number().int().positive() }))
      .min(1)
      .max(COPY_TARGET_LIMIT),
  })
  .superRefine((input, ctx) => {
    if (!input.source_id && !input.platform) ctx.addIssue({ code: "custom", message: "Choose a source post or campaign platform." });
    if (input.fields.some((field) => input.details[field] === undefined))
      ctx.addIssue({
        code: "custom",
        message: "Provide every selected field.",
      });
    const ids = input.targets.map((target) => target.id);
    if ((input.source_id && ids.includes(input.source_id)) || new Set(ids).size !== ids.length)
      ctx.addIssue({
        code: "custom",
        message: "Select other posts without duplicates.",
      });
  });
export function selectCopyDetails(
  details: z.infer<typeof CopyDetailsZod>,
  fields: CopyField[],
) {
  return Object.fromEntries(fields.map((field) => [field, details[field]]));
}
