"use client";

import { useRef, useState } from "react";
import toast from "react-hot-toast";
import { assertResponse } from "../lib/formUtilities";
import type { ActionResponse } from "../lib/formUtilities";

type Task = () => Promise<ActionResponse>;

export function useEventMutation() {
  const lock = useRef(false);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  async function run(task: Task, after?: () => void) {
    if (lock.current) return;
    lock.current = true;
    setWorking(true);
    setError("");
    try {
      assertResponse(await task());
      toast.success("Changes saved.");
      after?.();
    } catch (error) {
      setError(
        error instanceof Error
          ? error.message
          : "The change could not be saved. Please retry.",
      );
    } finally {
      lock.current = false;
      setWorking(false);
    }
  }
  return { run, busy: working, error };
}
