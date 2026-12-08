import "server-only";
import { createClient } from "@supabase/supabase-js";
import { apiKeyFetch, supabaseUrl } from "./apiKeys";

// Service-role client bypasses Row Level Security.
// Only use in trusted server code after checking the caller's permissions.
export function createServiceClient() {
  const local = process.env.NODE_ENV === "development";
  const key = (local ? process.env.DEV_SUPABASE_SECRET_KEY : process.env.SUPABASE_SECRET_KEY)?.trim();
  if (!key?.startsWith("sb_secret_")) throw new Error(local
    ? "Set DEV_SUPABASE_SECRET_KEY to the DEV server secret key."
    : "Set SUPABASE_SECRET_KEY to a Supabase secret key.");
  return createClient(
    supabaseUrl(),
    key,
    {
      global: { fetch: apiKeyFetch(key) },
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    },
  );
}
