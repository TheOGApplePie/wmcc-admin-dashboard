-- Apply ONLY after the server-boundary dashboard is deployed and all other
-- authenticated RPC consumers have migrated. Older dashboards need these RPCs.
BEGIN;
REVOKE EXECUTE ON FUNCTION public.mutate_event(text,jsonb,uuid), public.save_event_authoring(jsonb,uuid) FROM PUBLIC,anon,authenticated;
COMMIT;
