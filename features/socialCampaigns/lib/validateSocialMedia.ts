import "server-only";
import { supabaseUrl } from "@/utils/supabase/apiKeys";
import { createServiceClient } from "@/utils/supabase/serviceRole";
import { assertInstagramImageUrl } from "@/features/socialCampaigns/instagram/imageValidation";
import type { SocialChannel } from "@/features/socialCampaigns/scheduling/types";

type SocialMediaItemInput = { url: string; alt_text: string };

const IMAGE_MIME_TYPES = new Set(["image/jpeg", "image/jpg"]);
const VIDEO_MIME_TYPES = new Set(["video/mp4"]);

export async function assertSocialMediaSelection(
  channel: SocialChannel,
  mediaItems: SocialMediaItemInput[],
  options?: { allowIncomplete: boolean },
) {
  if (!mediaItems.length) return;
  const service = createServiceClient();
  const storageOrigin = new URL(supabaseUrl()).origin;

  for (const item of mediaItems) {
    const url = new URL(item.url);
    if (url.origin !== storageOrigin)
      throw new Error(
        "Social media must come from this project's Supabase Storage.",
      );
    const match = url.pathname.match(
      /^\/storage\/v1\/object\/public\/(event-posters|videos)\/(.+)$/,
    );
    if (!match)
      throw new Error("Select media from the event-posters or videos bucket.");
    const bucket = match[1] as "event-posters" | "videos";
    const path = decodeURIComponent(match[2]);
    const slash = path.lastIndexOf("/");
    const folder = slash >= 0 ? path.slice(0, slash) : "";
    const name = slash >= 0 ? path.slice(slash + 1) : path;
    const { data, error } = await service.storage
      .from(bucket)
      .list(folder, { limit: 100, search: name });
    if (error)
      throw new Error(`Unable to verify selected media: ${error.message}`);
    const object = data?.find(
      (entry) => entry.name === name && entry.id !== null,
    );
    if (!object)
      throw new Error("A selected media object no longer exists in Storage.");
    if (options?.allowIncomplete) continue;
    const mimeType = String(object.metadata?.mimetype ?? "").toLowerCase();
    const requiresVideo =
      channel === "instagram_reel" || channel === "tiktok_reel";
    const requiresImage =
      channel === "instagram_feed" || channel === "instagram_story";
    const allowedVideo = VIDEO_MIME_TYPES.has(mimeType);
    if (requiresVideo && (bucket !== "videos" || !allowedVideo)) {
      throw new Error(
        channel === "instagram_reel"
          ? "Instagram Reel requires an MP4 video from the videos bucket."
          : "TikTok requires an MP4 video from the videos bucket.",
      );
    }
    if (
      requiresImage &&
      (bucket !== "event-posters" || mimeType !== "image/jpeg")
    ) {
      throw new Error(
        "Instagram image publishing requires a JPEG from the event-posters bucket.",
      );
    }
    if (requiresImage)
      await assertInstagramImageUrl(item.url);
    if (
      channel === "whatsapp" &&
      (bucket !== "event-posters" ||
        !IMAGE_MIME_TYPES.has(mimeType) ||
        !path.startsWith("public/") ||
        path
          .split("/")
          .some((segment) => segment === "." || segment === "..") ||
        !/\.jpe?g$/i.test(path) ||
        url.username ||
        url.password)
    ) {
      throw new Error(
        "WhatsApp supports one JPG/JPEG poster from event-posters/public, or a message without media. Videos are unsupported.",
      );
    }
  }
}

