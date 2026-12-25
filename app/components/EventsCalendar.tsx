"use client";

import { type Event } from "@/app/schemas/events";
import { EVENT_TIME_ZONE, formatDateTimeLocal } from "@/app/utils/date";
import { CalendarToolbar } from "@/features/events/components/CalendarToolbar";
import { EmptyCalendarState } from "@/features/events/components/EmptyCalendarState";
import { useCalendarEvents } from "@/features/events/hooks/useCalendarEvents";
import {
  eventFromCalendarApi,
  eventFromCalendarClick,
} from "@/features/events/lib/calendarEventAdapter";
import luxonFormatPlugin from "@fullcalendar/format-luxon3";
import FullCalendar, {
  type EventApi,
  type EventClickInfo,
  useCalendarController,
} from "@fullcalendar/react";
import dayGridPlugin from "@fullcalendar/react/daygrid";
import interactionPlugin from "@fullcalendar/react/interaction";
import "@fullcalendar/react/skeleton.css";
import themePlugin from "@fullcalendar/react/themes/classic";
import "@fullcalendar/react/themes/classic/theme.css";
import { fromZonedTime } from "date-fns-tz";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import { EventDetailsPanel } from "../../features/events/components/EventDetailsPanel";
import styles from "./EventsCalendar.module.css";
import { CALENDAR_VISIBLE_EVENTS_PER_DAY } from "@/features/events/constants";
import { useCan } from "@/store/hooks";

const CALENDAR_PLUGINS = [
  themePlugin,
  dayGridPlugin,
  luxonFormatPlugin,
  interactionPlugin,
];

function eventsOnDay(events: Event[], date: string) {
  const start = fromZonedTime(`${date}T00:00:00`, EVENT_TIME_ZONE);
  const nextDate = new Date(`${date}T00:00:00Z`);
  nextDate.setUTCDate(nextDate.getUTCDate() + 1);
  const end = fromZonedTime(
    `${nextDate.toISOString().slice(0, 10)}T00:00:00`,
    EVENT_TIME_ZONE,
  );
  return events.filter((event) =>
    new Date(event.start_date) < end && new Date(event.end_date) > start,
  );
}

export default function EventsCalendar() {
  const [selectedDay, setSelectedDay] = useState<string | null>(null);
  const [detailsCollapsed, setDetailsCollapsed] = useState(true);
  const [calendarOccurrences, setCalendarOccurrences] = useState<Event[]>([]);
  const router = useRouter();
  const canEdit = useCan("events.edit");
  const [isCalendarReady, setIsCalendarReady] = useState(false);
  const controller = useCalendarController();
  const { events, error, isLoading, changeRange, reload } = useCalendarEvents();

  const openEvent = (event: Event) =>
    router.push(`/dashboard/events/${event.id}`);
  const openNewEvent = () => router.push("/dashboard/events/new");

  const selectEvent = (info: EventClickInfo) => {
    openEvent(eventFromCalendarClick(info));
  };

  const selectedEvents = useMemo(() => {
    if (!selectedDay) return [];
    return eventsOnDay(calendarOccurrences, selectedDay).sort(
      (a, b) =>
        new Date(a.start_date).getTime() - new Date(b.start_date).getTime(),
    );
  }, [calendarOccurrences, selectedDay]);

  const handleEventsSet = (eventApis: EventApi[]) => {
    setCalendarOccurrences(eventApis.map(eventFromCalendarApi));
  };

  // Fetch completion and FullCalendar's event-store update can land in
  // separate renders. Reveal only after the fetched source has committed and
  // the browser has completed a layout frame; this also works for empty data.
  useEffect(() => {
    if (isLoading || error) return;

    let revealFrame: number | undefined;
    const layoutFrame = requestAnimationFrame(() => {
      revealFrame = requestAnimationFrame(() => setIsCalendarReady(true));
    });

    return () => {
      cancelAnimationFrame(layoutFrame);
      if (revealFrame !== undefined) cancelAnimationFrame(revealFrame);
    };
  }, [error, events, isLoading]);

  const handleDateClick = (info: { dateStr: string }) => {
    if (isLoading || error || !isCalendarReady) return;
    const date = info.dateStr.slice(0, 10);
    if (eventsOnDay(calendarOccurrences, date).length) {
      setSelectedDay(date);
      setDetailsCollapsed(false);
      return;
    }
    if (canEdit) {
      const time = formatDateTimeLocal(new Date()).slice(11);
      const params = new URLSearchParams({ date, time });
      router.push(`/dashboard/events/new?${params}`);
    }
  };

  const handleRangeChange = (range: { start: Date; end: Date }) => {
    setIsCalendarReady(false);
    changeRange(range);
  };

  const handleRetry = () => {
    setIsCalendarReady(false);
    reload();
  };

  const isCalendarBusy = isLoading || (!error && !isCalendarReady);

  return (
    <div className="flex flex-col gap-5 lg:flex-row">
      <div
        className={`${styles.surface} min-w-0 w-full flex-1 rounded-2xl bg-surface p-4`}
      >
        <CalendarToolbar
          controller={controller}
          onAdd={openNewEvent}
          detailsCollapsed={detailsCollapsed}
          onToggleDetails={() => setDetailsCollapsed((collapsed) => !collapsed)}
        />

        {error && (
          <div
            role="alert"
            className="mb-3 flex items-center justify-between gap-4 rounded-xl border border-coral/30 bg-coral-soft px-4 py-3 text-sm text-coral"
          >
            <span>{error}</span>
            <button
              type="button"
              className="shrink-0 font-semibold underline"
              onClick={handleRetry}
            >
              Retry
            </button>
          </div>
        )}

        {isCalendarReady && !isLoading && !error && events.length === 0 && (
          <EmptyCalendarState onAdd={openNewEvent} />
        )}

        <div className="relative min-h-120" aria-busy={isCalendarBusy}>
          {isCalendarBusy && (
            <div className="absolute inset-0 z-10 grid place-items-center rounded-xl bg-surface">
              <span
                className="loading loading-spinner loading-md text-teal"
                aria-label="Loading events"
              />
            </div>
          )}
          <FullCalendar
            controller={controller}
            plugins={CALENDAR_PLUGINS}
            initialView="dayGridMonth"
            height="auto"
            timeZone={EVENT_TIME_ZONE}
            dayCellTopInnerClass={(info) => (info.isToday ? styles.today : "")}
            fixedWeekCount={false}
            dayMaxEvents={CALENDAR_VISIBLE_EVENTS_PER_DAY}
            events={events}
            eventClass="cursor-pointer"
            datesSet={handleRangeChange}
            eventClick={selectEvent}
            dateClick={handleDateClick}
            eventsSet={handleEventsSet}
          />
        </div>
      </div>

      <aside
        id="event-details-sidebar"
        aria-label="Event details"
        hidden={detailsCollapsed}
        className={`${detailsCollapsed ? "hidden" : "flex"} sticky top-18.25 w-full shrink-0 flex-col self-start overflow-hidden rounded-2xl border border-line bg-surface lg:w-87.5`}
      >
        <div className="border-b border-line px-5 py-3">
          <p className="text-xs font-semibold uppercase tracking-wide text-muted">
            {selectedEvents.length ? "Events on selected day" : "Events"}
          </p>
        </div>
        <EventDetailsPanel
          events={isCalendarBusy || error ? [] : selectedEvents}
          onEdit={openEvent}
          selectedDay={selectedDay}
        />
      </aside>
    </div>
  );
}
