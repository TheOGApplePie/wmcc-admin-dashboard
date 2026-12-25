-- Run in an empty disposable PostgreSQL database.
\set ON_ERROR_STOP on
CREATE SCHEMA auth;
CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql AS $$ SELECT 'service_role'::text $$;
CREATE ROLE anon;
CREATE ROLE authenticated;
CREATE ROLE service_role;
CREATE FUNCTION public.has_permission_for_user(uuid,text,text) RETURNS boolean LANGUAGE sql AS $$
 SELECT $2='social' AND ($3='edit' OR COALESCE(current_setting('fixture.publish',true)='yes',false))
$$;
CREATE TYPE social_post_channel AS ENUM ('instagram_feed','instagram_story','whatsapp');
CREATE TYPE post_status AS ENUM ('scheduled','draft','processing');
CREATE TABLE social_posts (
 id integer PRIMARY KEY,campaign_id uuid,channel social_post_channel,status post_status,
 media_urls text[],media_alt_texts text[],scheduled_at timestamptz,planned_at timestamptz,next_attempt_at timestamptz,
 publication_consented_at timestamptz,publication_consented_by uuid,publisher_user_id uuid,
 needs_review boolean DEFAULT false,review_reason text,reconciliation_required boolean DEFAULT false,
 provider_processing_started_at timestamptz,external_id text,post_kind text DEFAULT 'normal'
);
CREATE TABLE audit_logs(user_id uuid,entity_type text,entity_id text,action text,detail text);
CREATE FUNCTION save_social_campaign_settings_v2(uuid,uuid,integer,jsonb,integer,jsonb,jsonb,timestamptz,boolean)
RETURNS uuid LANGUAGE sql AS $$ SELECT $2 $$;
CREATE FUNCTION resolve_social_campaign_defaults(uuid,uuid,integer,boolean,jsonb,integer)
RETURNS void LANGUAGE plpgsql AS $$ BEGIN END $$;
\ir ../../supabase/migrations/088_apply_social_default_images.sql

BEGIN;
INSERT INTO social_posts(id,campaign_id,channel,status,media_urls,media_alt_texts,scheduled_at,
 next_attempt_at,publication_consented_at,publication_consented_by,publisher_user_id,reconciliation_required)
SELECT n,'10000000-0000-4000-8000-000000000001',channel::social_post_channel,status::post_status,ARRAY['old'],ARRAY['old alt'],
 now()+offset_from_now,now()+offset_from_now,now(),
 '20000000-0000-4000-8000-000000000001','20000000-0000-4000-8000-000000000001',held
FROM (VALUES
 (1,'instagram_feed','scheduled',interval '1 day',false),
 (2,'whatsapp','scheduled',interval '2 days',false),
 (3,'instagram_feed','scheduled',interval '-1 day',false),
 (4,'instagram_feed','processing',interval '1 day',false),
 (5,'instagram_feed','scheduled',interval '1 day',true),
 (6,'instagram_story','scheduled',interval '1 day',false),
 (7,'instagram_feed','scheduled',interval '1 day',false)
) AS fixtures(n,channel,status,offset_from_now,held);
UPDATE social_posts SET post_kind='cancellation' WHERE id=7;

DO $$
DECLARE
  campaign uuid := '10000000-0000-4000-8000-000000000001';
  actor uuid := '20000000-0000-4000-8000-000000000002';
  publisher uuid := '20000000-0000-4000-8000-000000000001';
  feed jsonb := '[{"channel":"instagram_feed","url":"new","alt_text":"new alt"}]';
  whatsapp jsonb := '[{"channel":"whatsapp","url":"new","alt_text":"new alt"}]';
BEGIN
  PERFORM set_config('fixture.publish','yes',true);
  IF resolve_social_campaign_defaults_with_images(actor,campaign,1,'{}',1,feed)<>1 THEN
    RAISE EXCEPTION 'Expected one publisher update';
  END IF;
  IF NOT EXISTS(SELECT 1 FROM social_posts WHERE id=1 AND status='scheduled' AND scheduled_at=now()+interval '1 day'
        AND publisher_user_id=publisher AND media_alt_texts=ARRAY['new alt']) THEN
    RAISE EXCEPTION 'Publisher update did not preserve the approved schedule';
  END IF;
  IF apply_scheduled_social_default_images(actor,campaign,feed)<>0 THEN
    RAISE EXCEPTION 'Reapplying the same image should not update rows';
  END IF;
  PERFORM set_config('fixture.publish','no',true);
  IF save_social_campaign_settings_with_images(actor,campaign,1,'{}',NULL,'[]','{}',NULL,true,whatsapp)<>1 THEN
    RAISE EXCEPTION 'Expected one editor update';
  END IF;
  IF NOT EXISTS(SELECT 1 FROM social_posts WHERE id=2 AND status='draft' AND planned_at=now()+interval '2 days'
      AND scheduled_at IS NULL AND next_attempt_at IS NULL AND publisher_user_id IS NULL
      AND publication_consented_at IS NULL AND needs_review AND media_alt_texts=ARRAY['']) THEN
    RAISE EXCEPTION 'Editor update did not hold the post for approval';
  END IF;
  IF (SELECT count(*) FROM social_posts WHERE media_urls=ARRAY['new'])<>2 OR
     (SELECT count(*) FROM audit_logs WHERE user_id=actor)<>2 THEN
    RAISE EXCEPTION 'Unexpected posts changed or audit entries are missing';
  END IF;
END $$;

ROLLBACK;
