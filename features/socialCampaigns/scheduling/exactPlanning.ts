import { Temporal } from "temporal-polyfill";
import type { SchedulePlatform, SocialChannel } from "./types";

const ZONE = "America/Toronto";
const MILESTONES = [28, 21, 14, 10, 7, 4, 2, 0] as const;
const CHANNEL_ORDER: SocialChannel[] = ["instagram_feed", "instagram_story", "instagram_reel", "whatsapp", "tiktok_reel"];

type Occurrence = { id: string; startAt: string };
type Candidate = { occurrenceId: string; occurrenceAt: string; days: number; date: string; channel: SocialChannel; scheduledAt: string;
  suppressedBy?: { occurrenceId: string; days: number; channel: SocialChannel } };
type Input = {
  occurrences: Occurrence[];
  channels: SocialChannel[];
  startsOn: string;
  from: string;
  through: string;
  now: string;
  occupied: { platform: SchedulePlatform; scheduledAt: string }[];
};

function platform(channel: SocialChannel): SchedulePlatform {
  return channel.startsWith("instagram_") ? "instagram" : channel === "whatsapp" ? "whatsapp" : "tiktok";
}

/** Pure planning only. Reservations and approval must be rechecked transactionally. */
export function planMilestones(input: Input): {
  posts: Candidate[];
  suppressed: Candidate[];
  unresolved: Candidate[];
} {
  const now = Temporal.Instant.from(input.now);
  const occupied = new Set(input.occupied.map(item => `${item.platform}:${Temporal.Instant.from(item.scheduledAt).toString()}`));
  const owners = new Map<string, { occurrenceId: string; days: number; channel: SocialChannel }>();
  const posts: Candidate[] = [];
  const suppressed: Candidate[] = [];
  const unresolved: Candidate[] = [];
  const channels = CHANNEL_ORDER.filter(channel => input.channels.includes(channel));
  const occurrences = [...input.occurrences].sort((a, b) => Temporal.Instant.compare(a.startAt, b.startAt) || a.id.localeCompare(b.id));
  let sessionDate: Temporal.PlainDate | undefined;
  let previousSessionDate: Temporal.PlainDate | undefined;

  for (const occurrence of occurrences) {
    const start = Temporal.Instant.from(occurrence.startAt).toZonedDateTimeISO(ZONE);
    const localStartDate = start.toPlainDate();
    // Sessions on the same event date share the preceding date's cutoff.
    if (!sessionDate?.equals(localStartDate)) {
      previousSessionDate = sessionDate;
      sessionDate = localStartDate;
    }
    if (Temporal.Instant.compare(start.toInstant(), now) < 0) continue;
    for (const days of MILESTONES) {
      const date = localStartDate.subtract({ days });
      const dateText = date.toString();
      if (dateText < input.startsOn || dateText < input.from || dateText > input.through) continue;
      const eventDayTime = start.toPlainTime().subtract({ hours: 8 });
      const time = days === 0 && start.hour < 8 ? Temporal.PlainTime.from("00:00") : days === 0 ? eventDayTime : start.toPlainTime();
      const instant = date.toPlainDateTime(time).toZonedDateTime(ZONE, { disambiguation: "compatible" }).toInstant();
      if (Temporal.Instant.compare(instant, now) <= 0) continue;
      const overlapsPreviousSession = previousSessionDate !== undefined && Temporal.PlainDate.compare(date, previousSessionDate) <= 0;
      for (const channel of channels) {
        const group = `${platform(channel)}:${dateText}`;
        const candidate: Candidate = { occurrenceId: occurrence.id, occurrenceAt: occurrence.startAt, days, date: dateText, channel, scheduledAt: instant.toString() };
        if (overlapsPreviousSession) {
          suppressed.push(candidate);
          continue;
        }
        const owner = owners.get(group);
        if (owner && owner.occurrenceId !== occurrence.id) { suppressed.push({ ...candidate, suppressedBy: owner }); continue; }
        if (!owner) owners.set(group, { occurrenceId: occurrence.id, days, channel });
        let scheduled = instant;
        while (occupied.has(`${platform(channel)}:${scheduled.toString()}`)) {
          scheduled = scheduled.add({ minutes: 10 });
          if (scheduled.toZonedDateTimeISO(ZONE).toPlainDate().toString() !== dateText || (days === 0 && Temporal.Instant.compare(scheduled, start.toInstant()) > 0)) break;
        }
        const localDate = scheduled.toZonedDateTimeISO(ZONE).toPlainDate().toString();
        const midnightException = days === 0 && start.toPlainTime().equals(Temporal.PlainTime.from("00:00"));
        if (localDate !== dateText || (days === 0 && (Temporal.Instant.compare(scheduled, start.toInstant()) > 0 || (!midnightException && Temporal.Instant.compare(scheduled, start.toInstant()) === 0)))) {
          unresolved.push(candidate);
          continue;
        }
        occupied.add(`${platform(channel)}:${scheduled.toString()}`);
        posts.push({ ...candidate, scheduledAt: new Date(scheduled.epochMilliseconds).toISOString() });
      }
    }
  }
  return { posts, suppressed, unresolved };
}
