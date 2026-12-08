// Keep static NEXT_PUBLIC references so Next.js can inline the public configuration.
export function configuredSupabaseUrl() {
  return (process.env.NODE_ENV === "development"
    ? process.env.NEXT_PUBLIC_DEV_SUPABASE_URL
    : process.env.NEXT_PUBLIC_SUPABASE_URL)?.trim();
}

export function supabaseUrl() {
  const url = configuredSupabaseUrl();
  if (!url) throw new Error(process.env.NODE_ENV === "development"
    ? "Set NEXT_PUBLIC_DEV_SUPABASE_URL for local development."
    : "Set NEXT_PUBLIC_SUPABASE_URL.");
  return url;
}

export function publishableKey() {
  const local = process.env.NODE_ENV === "development";
  const key = (local
    ? process.env.NEXT_PUBLIC_DEV_SUPABASE_PUBLISHABLE_KEY
    : process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY)?.trim();
  if (!key?.startsWith("sb_publishable_")) throw new Error(local
    ? "Set NEXT_PUBLIC_DEV_SUPABASE_PUBLISHABLE_KEY to the DEV publishable key."
    : "Set NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY to a Supabase publishable key.");
  return key;
}

/** Older SDK paths may copy the API key into the bearer header. Preserve real user JWTs. */
export function apiKeyFetch(key: string): typeof fetch {
  return (input, init) => {
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    if (headers.get("authorization") === `Bearer ${key}`) headers.delete("authorization");
    return fetch(input, { ...init, headers });
  };
}
