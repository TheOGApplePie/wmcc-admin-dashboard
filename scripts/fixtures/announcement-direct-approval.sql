-- Run against an empty disposable PostgreSQL database.
\set ON_ERROR_STOP on
CREATE ROLE anon;
CREATE ROLE authenticated;
CREATE SCHEMA auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT '10000000-0000-4000-8000-000000000001'::uuid
$$;
CREATE FUNCTION public.has_perm(text,text) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT $1 = 'announcements' AND $2 = current_setting('fixture.permission', true)
$$;
CREATE TABLE public.announcements (
  id bigint PRIMARY KEY, title text, description text, poster_url text, poster_alt text,
  call_to_action_link text, call_to_action_caption text, publish_at timestamptz,
  expires_at timestamptz, display_order integer
);
ALTER TABLE public.announcements ENABLE ROW LEVEL SECURITY;
CREATE POLICY announcements_public_select ON public.announcements FOR SELECT USING (true);
\ir ../../supabase/migrations/048_announcement_approval.sql
\ir ../../supabase/migrations/049_announcement_review_rpc.sql
\ir ../../supabase/migrations/086_announcement_direct_approval.sql

INSERT INTO public.announcements(id,title,description,publish_at,expires_at)
VALUES (1,'Test announcement','This is a valid announcement.',now()+interval '1 day',now()+interval '2 days'),
       (2,'Another announcement','Another valid announcement.',now(),now()+interval '2 days'),
       (3,'Expired announcement','This announcement has expired.',now()-interval '2 days',now()-interval '1 day');
SET ROLE authenticated;
SET fixture.permission='edit';
DO $$ BEGIN
  BEGIN
    PERFORM public.transition_announcement_review(1,1,'approve');
    RAISE EXCEPTION 'Editor approved without publish permission';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  PERFORM public.transition_announcement_review(2,1,'submit');
END $$;
SET fixture.permission='publish';
DO $$ BEGIN
  IF public.transition_announcement_review(1,1,'approve') <> 2 THEN
    RAISE EXCEPTION 'Direct draft approval failed';
  END IF;
  IF public.transition_announcement_review(2,2,'approve') <> 3 THEN
    RAISE EXCEPTION 'Pending approval failed';
  END IF;
  BEGIN
    PERFORM public.transition_announcement_review(3,1,'approve');
    RAISE EXCEPTION 'Expired draft was approved';
  EXCEPTION WHEN invalid_parameter_value THEN NULL;
  END;
  BEGIN
    PERFORM public.transition_announcement_review(1,1,'approve');
    RAISE EXCEPTION 'Stale revision was approved';
  EXCEPTION WHEN serialization_failure THEN NULL;
  END;
END $$;
RESET ROLE;
DO $$ BEGIN
  IF NOT EXISTS(SELECT 1 FROM public.announcements WHERE id=1 AND review_state='approved'
    AND approved_at IS NOT NULL AND approved_by IS NOT NULL AND publish_at>now())
    OR NOT EXISTS(SELECT 1 FROM public.announcement_history WHERE announcement_id=1
      AND revision=1 AND snapshot->>'review_state'='draft') THEN
    RAISE EXCEPTION 'Approval metadata, schedule or revision history was lost';
  END IF;
END $$;
