"use client";

import { useEffect, useId, useRef } from "react";

export default function ApplyDefaultImagesDialog({ canPublish, onCancel, onDecide }: Readonly<{
  canPublish: boolean;
  onCancel: () => void;
  onDecide: (applyToScheduled: boolean) => void;
}>) {
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useId();
  const description = useId();

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  const decide = (applyToScheduled: boolean) => {
    dialog.current?.close();
    onDecide(applyToScheduled);
  };

  return (
    <dialog ref={dialog} aria-labelledby={title} aria-describedby={description}
      onCancel={event => { event.preventDefault(); dialog.current?.close(); onCancel(); }}
      className="m-auto w-[calc(100%-2rem)] max-w-lg rounded-2xl border border-line bg-surface p-6 text-ink shadow-xl backdrop:bg-black/50">
      <h2 id={title} className="text-lg font-semibold">Apply new default images to scheduled posts?</h2>
      <p id={description} className="mt-2 text-sm text-muted">
        This replaces images on eligible upcoming posts for the affected platforms.{" "}
        {canPublish ? "Updated posts keep their scheduled times." : "Updated posts return to draft for approval."}
      </p>
      <div className="mt-5 flex flex-wrap justify-end gap-2">
        <button type="button" onClick={() => { dialog.current?.close(); onCancel(); }} className="rounded-xl px-4 py-2 text-sm font-semibold">Cancel</button>
        <button type="button" onClick={() => decide(false)} className="rounded-xl border border-line px-4 py-2 text-sm font-semibold">Save defaults only</button>
        <button type="button" onClick={() => decide(true)} className="rounded-xl bg-teal px-4 py-2 text-sm font-semibold text-white">Save and update posts</button>
      </div>
    </dialog>
  );
}
