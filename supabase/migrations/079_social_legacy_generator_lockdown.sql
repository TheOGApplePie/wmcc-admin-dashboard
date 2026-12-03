-- Apply after the exact-time dashboard and generation worker are deployed.
BEGIN;
REVOKE ALL ON FUNCTION public.persist_schedule_campaign_proposals(uuid,integer,integer,jsonb,jsonb,date,uuid,timestamptz,boolean)
 FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
