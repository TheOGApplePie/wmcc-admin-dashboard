"use client";

import toast from "react-hot-toast";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useOptimistic, useRef, useState, useTransition } from "react";
import type { DragEndEvent } from "@dnd-kit/core";
import { arrayMove } from "@dnd-kit/sortable";
import type { Announcement } from "@/app/schemas/announcement";
import { readAnnouncementRefreshToken, reorderAnnouncements } from "../actions";
import { isExpired } from "../announcementUtils";
import { useCan } from "@/store/hooks";
import CarouselPreview from "./CarouselPreview";
import PreviewHeader from "./PreviewHeader";
import AnnouncementTabs, { type AnnouncementTab } from "./AnnouncementTabs";
import InspectorPanel from "./InspectorPanel";
import { useAnnouncementModal } from "../modalContext";

interface AnnouncementsClientProps {
  currentAnnouncements: Announcement[];
  initialTab: AnnouncementTab;
  refreshToken: string;
  expiredAnnouncements: Announcement[];
  scheduledAnnouncements: Announcement[];
  reviewAnnouncements: Announcement[];
}

export default function AnnouncementsClient({
  currentAnnouncements, initialTab, refreshToken,
  expiredAnnouncements,
  scheduledAnnouncements, reviewAnnouncements,
}: Readonly<AnnouncementsClientProps>) {
  const [reordering, setReordering] = useState(false);
  const reorderingRef = useRef(false);
  const canEdit = useCan("announcements.edit");
  const router = useRouter();
  const { modal } = useAnnouncementModal();
  const modalOpen = modal.type !== "NONE";
  const [refreshing, startRefresh] = useTransition();
  useEffect(() => {
    if (modalOpen || reordering || refreshing) return;
    let disposed = false;
    let pending = false;
    const timer = setInterval(async () => {
      if (document.hidden || pending) return;
      pending = true;
      try {
        const latest = await readAnnouncementRefreshToken();
        if (latest === null) clearInterval(timer);
        if (!disposed && latest !== null && latest !== refreshToken) startRefresh(() => router.refresh());
      } catch {
        // Retry at the next freshness check after a temporary failure.
      } finally {
        pending = false;
      }
    }, 30_000);
    return () => { disposed = true; clearInterval(timer); };
  }, [router, modalOpen, reordering, refreshing, refreshToken]);
  const [liveItems, setLiveItems] = useOptimistic(currentAnnouncements);
  const [, startReorder] = useTransition();
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [isMobile, setIsMobile] = useState(false);
  const [tab, setTab] = useState<AnnouncementTab>(initialTab);

  const handleDragEnd = useCallback(
    (event: DragEndEvent) => {
      if (!canEdit || reorderingRef.current) return;
      const { active, over } = event;
      if (!over || active.id === over.id) return;
      const oldIndex = liveItems.findIndex((a) => a.id === active.id);
      const newIndex = liveItems.findIndex((a) => a.id === over.id);
      if (oldIndex < 0 || newIndex < 0) return;
      const reordered = arrayMove(liveItems, oldIndex, newIndex);
      reorderingRef.current = true;
      setReordering(true);
      startReorder(async () => {
        setLiveItems(reordered);
        try {
          const result = await reorderAnnouncements({
            ids: reordered.map((a) => a.id),
      });
        if (!result?.data?.success && !result?.data?.error)
          throw new Error("Unable to save announcement order.");
        if (result.data?.error) throw new Error(result.data.error);
        toast.success("Announcement order saved.");
      } catch (error) {
        toast.error(
          error instanceof Error
            ? error.message
            : "Unable to save announcement order.",
        );
        router.refresh();
      } finally {
        reorderingRef.current = false;
        setReordering(false);
      }
      });
    },
    [canEdit, liveItems, router, setLiveItems],
  );

  const itemsByTab = {
    live: liveItems,
    scheduled: scheduledAnnouncements,
    expired: expiredAnnouncements,
    review: reviewAnnouncements,
  };
  function handleTabChange(newTab: AnnouncementTab) {
    setTab(newTab);
    setSelectedId(null);
  }

  const selected = itemsByTab[tab].find(item => item.id === selectedId) ?? itemsByTab[tab][0] ?? null;
  const select = (item: Announcement | null) => setSelectedId(item?.id ?? null);
  const isSelectedExpired = selected ? isExpired(selected) : false;
  // Scheduled and expired items still preview, but arrows/dots
  // only make sense for the live rotation.
  const previewItems = tab === "live" && !isSelectedExpired ? liveItems : [];

  return (
    <div className="flex flex-col lg:flex-row gap-5">
      {/* ── Left: preview + tabs ───────────────────────────────────────── */}
      <div className="flex-1 min-w-0 bg-surface border border-line rounded-2xl overflow-hidden">
        {/* Preview header */}
        <PreviewHeader
          selected={selected}
          isLive={tab === "live"}
          isMobile={isMobile}
          onDeviceChange={setIsMobile}
        />

        {/* Carousel preview */}
        <CarouselPreview
          announcements={previewItems}
          selected={selected}
          isMobile={isMobile}
          onNavigate={select}
        />

        {reordering && (
          <p role="status" className="px-4 py-2 text-sm text-muted">
            Saving order…
          </p>
        )}
        <AnnouncementTabs
          tab={tab}
          items={itemsByTab}
          selected={selected}
          canEdit={canEdit && !reordering}
          onTabChange={handleTabChange}
          onSelect={select}
          onDragEnd={handleDragEnd}
        />
      </div>

      {/* ── Right: inspector ───────────────────────────────────────────── */}
      <div className="w-full lg:w-72 shrink-0">
        <div className="bg-surface border border-line rounded-2xl p-5 sticky top-18.25">
          <InspectorPanel
            selected={selected}
            liveIds={liveItems.map((a) => a.id)}
            canEdit={canEdit}
          />
        </div>
      </div>
    </div>
  );
}
