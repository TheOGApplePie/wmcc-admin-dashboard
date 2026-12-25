import type { PlatformDefaults, SocialPostChannel } from "@/app/schemas/socialCampaigns";

type EventContent = { description?: string | null; poster_url?: string | null; poster_alt?: string | null };
export function initializePlatformDefaults(event: EventContent = {}): PlatformDefaults {
  return Object.fromEntries((["instagram", "whatsapp", "tiktok"] as const).map(platform => [platform, {
    message: event.description ?? "",
    poster: event.poster_url ? { url: event.poster_url, alt_text: event.poster_alt ?? "" } : null,
  }]));
}
export function defaultForChannel(defaults: PlatformDefaults, channel: SocialPostChannel) {
  let platform: "instagram" | "whatsapp" | "tiktok" = "tiktok";
  if (channel.startsWith("instagram_")) platform = "instagram";
  else if (channel === "whatsapp") platform = "whatsapp";
  const specific = defaults[channel];
  const inherited = defaults[platform];
  if (specific) return specific;
  if (!inherited) return undefined;
  return channel === "instagram_reel" || channel === "tiktok_reel" ? { ...inherited, poster: null } : inherited;
}
export function contentForChannel(defaults: PlatformDefaults, channel: SocialPostChannel, fallback: EventContent) {
  const content = defaultForChannel(defaults, channel);
  return content ? { caption: content.message, mediaUrl: content.poster?.url ?? null, mediaAlt: content.poster?.alt_text ?? "" }
    : { caption: fallback.description ?? "", mediaUrl: fallback.poster_url ?? null, mediaAlt: fallback.poster_alt ?? "" };
}

export function changedDefaultImages(before: PlatformDefaults = {}, after: PlatformDefaults = {}) {
  return (["instagram_feed", "instagram_story", "whatsapp"] as const).flatMap(channel => {
    const previous = defaultForChannel(before, channel)?.poster;
    const poster = defaultForChannel(after, channel)?.poster;
    if (!poster || (poster.url === previous?.url && poster.alt_text === previous.alt_text)) return [];
    return [{ channel, ...poster }];
  });
}
