import "server-only";
import { randomUUID } from "node:crypto";
import { createClient } from "@/utils/supabase/server";
import type { Availability } from "./components/RegistrationAvailability";

export async function readRegistrants({
  eventId, page, pageSize, columnPage, columnPageSize,
}: {
  eventId: number;
  page: number;
  pageSize: number;
  columnPage: number;
  columnPageSize: number;
}) {
  const supabase = await createClient();
  const startedAt = performance.now();
  const logRead = (rpcCount: number, outcome: string) => {
    if (process.env.WMCC_LOG_REGISTRATION_READS !== "true") return;
    console.info(JSON.stringify({
      operation: "registrants.read",
      runId: randomUUID(),
      timestamp: new Date().toISOString(),
      durationMs: Math.round(performance.now() - startedAt),
      rpcCount,
      retryCount: 0,
      outcome,
    }));
  };
  const { data: availability, error: availabilityError } = await supabase.rpc("registration_availability_status", { p_event_id: eventId }).single<Availability>();
  if (availabilityError || !availability) {
    logRead(1, availabilityError?.code === "42501" ? "denied" : "availability_error");
    throw new Error("Unable to load registration availability.");
  }
  const { data, error } = await supabase.rpc("event_registration_table", {
    p_event_id: eventId, p_page: page, p_page_size: pageSize,
    p_column_page: columnPage, p_column_page_size: columnPageSize,
  }).single<{ total: number; registrations: unknown; column_total: number; columns: unknown }>();
  let outcome = "ok";
  if (error?.code === "42501") outcome = "denied";
  else if (error) outcome = "table_error";
  logRead(2, outcome);
  return { availability, data, error };
}
