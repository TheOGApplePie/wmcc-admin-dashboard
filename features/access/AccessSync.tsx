"use client";

import { useEffect } from "react";
import { refreshViewerAccess } from "./actions";
import { accessReplaced } from "@/store/accessSlice";
import { useAppDispatch } from "@/store/hooks";

export function AccessSync() {
  const dispatch = useAppDispatch();

  useEffect(() => {
    let disposed = false;
    let pending = false;
    const refresh = async () => {
      if (pending) return;
      pending = true;
      try {
        const access = await refreshViewerAccess();
        if (disposed) return;
        if (!access.profile || access.profile.status !== "active") {
          window.location.reload();
          return;
        }
        dispatch(accessReplaced(access));
      } catch {
        if (!disposed) console.error("Unable to refresh dashboard access");
      } finally {
        pending = false;
      }
    };
    const onFocus = () => void refresh();
    window.addEventListener("focus", onFocus);
    return () => {
      disposed = true;
      window.removeEventListener("focus", onFocus);
    };
  }, [dispatch]);

  return null;
}
