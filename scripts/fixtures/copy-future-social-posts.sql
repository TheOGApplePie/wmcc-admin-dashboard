-- Run against an empty disposable PostgreSQL database.
\set ON_ERROR_STOP on
CREATE SCHEMA auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULL::uuid $$;
CREATE FUNCTION public.has_perm(text,text) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT $1 = 'social' AND ($2 = 'edit' OR COALESCE(current_setting('fixture.publish', true) = 'yes', false))
$$;
CREATE TABLE public.social_campaigns(id uuid PRIMARY KEY, status text);
CREATE TABLE public.social_posts (
  id uuid PRIMARY KEY, campaign_id uuid, version integer, status text, caption text,
  channel text, hashtags text[] DEFAULT '{}', media_urls text[] DEFAULT '{}', media_alt_texts text[] DEFAULT '{}',
  reconciliation_required boolean DEFAULT false, provider_processing_started_at timestamptz, retryable boolean DEFAULT false,
  next_attempt_at timestamptz, external_id text, scheduled_at timestamptz, planned_at timestamptz,
  display_at timestamptz GENERATED ALWAYS AS (COALESCE(scheduled_at,planned_at)) STORED,
  publication_consented_at timestamptz, publication_consented_by uuid, publisher_user_id uuid
);
CREATE TABLE public.audit_logs(user_id uuid, entity_type text, entity_id text, action text, detail text);
\ir ../../supabase/migrations/087_copy_future_social_posts.sql

INSERT INTO public.social_campaigns VALUES ('10000000-0000-4000-8000-000000000001','active');
INSERT INTO public.social_posts (id,campaign_id,version,status,caption,channel,planned_at,scheduled_at,reconciliation_required)
SELECT ('20000000-0000-4000-8000-00000000000'||n)::uuid,
  '10000000-0000-4000-8000-000000000001',1,status,'Original','whatsapp',planned,scheduled,held
FROM (VALUES
  (1,'draft',now()+interval '1 day',NULL::timestamptz,false),
  (2,'draft',now()-interval '1 day',NULL::timestamptz,false),
  (3,'proposed',NULL::timestamptz,NULL::timestamptz,false),
  (4,'failed',now()+interval '1 day',NULL::timestamptz,true),
  (5,'scheduled',now()+interval '1 day',now()+interval '1 day',false),
  (6,'failed',now()-interval '1 day',NULL::timestamptz,false)
) AS fixtures(n,status,planned,scheduled,held);

DO $$
DECLARE campaign uuid := '10000000-0000-4000-8000-000000000001';
        target_id uuid;
BEGIN
  FOR target_id IN SELECT id FROM social_posts WHERE display_at IS NULL OR display_at <= now() OR reconciliation_required LOOP
    BEGIN
      PERFORM copy_social_post_details(NULL,campaign,jsonb_build_array(jsonb_build_object('id',target_id,'version',1)),'{"caption":"Changed"}');
      RAISE EXCEPTION USING MESSAGE='Unexpected copy success', ERRCODE='23514';
    EXCEPTION WHEN raise_exception THEN NULL;
    END;
  END LOOP;
  BEGIN
    PERFORM copy_social_post_details(NULL,campaign,'[{"id":"20000000-0000-4000-8000-000000000005","version":1}]','{"caption":"Changed"}');
    RAISE EXCEPTION USING MESSAGE='Scheduled post changed without publish permission', ERRCODE='23514';
  EXCEPTION WHEN raise_exception THEN NULL;
  END;
  PERFORM copy_social_post_details(NULL,campaign,'[{"id":"20000000-0000-4000-8000-000000000001","version":1}]','{"caption":"Changed"}');
  IF (SELECT count(*) FROM social_posts WHERE caption='Changed') <> 1 THEN
    RAISE EXCEPTION 'Expected only the future draft to change';
  END IF;
END $$;
