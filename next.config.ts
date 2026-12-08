import { configuredSupabaseUrl } from "./utils/supabase/apiKeys";

const storage = configuredSupabaseUrl();

const nextConfig = {
  images: {
    remotePatterns: storage ? [new URL("/**",storage)] : [],
  },
  experimental: {
    serverActions: {
      bodySizeLimit: "6mb",
    },
  },
};

export default nextConfig;
