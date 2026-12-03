-- Explicit handoff for campaign plans. Proposed posts reserve exact instants.
BEGIN;
CREATE TABLE public.social_campaign_approval_handoffs (
 campaign_id uuid PRIMARY KEY REFERENCES public.social_campaigns(id) ON DELETE CASCADE,
 status text NOT NULL CHECK(status IN ('pending','revisions_requested','approved')),
 submitted_by uuid NOT NULL REFERENCES auth.users(id), submitted_at timestamptz NOT NULL DEFAULT now(),
 reviewed_by uuid REFERENCES auth.users(id), reviewed_at timestamptz, revision_message text
);
ALTER TABLE public.social_campaign_approval_handoffs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.social_campaign_approval_handoffs FROM PUBLIC,anon,authenticated;
GRANT SELECT ON public.social_campaign_approval_handoffs TO authenticated;
CREATE POLICY social_campaign_handoff_read ON public.social_campaign_approval_handoffs FOR SELECT TO authenticated USING (public.has_perm('social','view'));
CREATE OR REPLACE FUNCTION public.invalidate_social_campaign_handoff(p_id uuid,p_reason text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE submitter uuid;
BEGIN
 UPDATE social_campaign_approval_handoffs SET status='revisions_requested',reviewed_by=NULL,reviewed_at=now(),revision_message=p_reason
   WHERE campaign_id=p_id AND status='pending' RETURNING submitted_by INTO submitter;
 IF submitter IS NOT NULL THEN
   UPDATE social_posts SET status='draft',scheduled_at=NULL,next_attempt_at=NULL,version=version+1,updated_at=now() WHERE campaign_id=p_id AND status='proposed';
   INSERT INTO notifications(user_id,type,title,body,entity_type,entity_id) VALUES(submitter,'social_revisions_requested','Campaign needs review',p_reason,'social_campaign',p_id::text);
 END IF;
 WITH affected AS (
   UPDATE social_post_approval_handoffs h SET status='revisions_requested',reviewed_by=NULL,reviewed_at=now(),revision_message=p_reason
   FROM social_posts p WHERE p.id=h.post_id AND p.campaign_id=p_id AND p.source_schedule_id IS NOT NULL AND h.status='pending' RETURNING h.post_id,h.submitted_by
 ), held AS (
   UPDATE social_posts p SET status='draft',scheduled_at=NULL,next_attempt_at=NULL,needs_review=true,review_reason=p_reason,version=version+1,updated_at=now()
   FROM affected a WHERE p.id=a.post_id AND p.status='proposed' RETURNING p.id,a.submitted_by
 ) INSERT INTO notifications(user_id,type,title,body,entity_type,entity_id)
   SELECT submitted_by,'social_revisions_requested','Post needs review',p_reason,'social_campaign',p_id::text FROM held;
END $$;
CREATE OR REPLACE FUNCTION public.social_campaign_approval_pending(p_id uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public AS $$
 SELECT EXISTS(SELECT 1 FROM social_campaign_approval_handoffs WHERE campaign_id=p_id AND status='pending')
$$;
CREATE FUNCTION public.guard_submitted_social_post() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
BEGIN
 IF auth.role()='authenticated' AND pg_trigger_depth()=1 AND (public.social_campaign_approval_pending(OLD.campaign_id) OR public.social_post_approval_pending(OLD.id))
   AND public.has_perm('social','publish') IS NOT TRUE THEN
   RAISE EXCEPTION 'This campaign is awaiting approval. Ask a publisher to request revisions before editing.';
 END IF;
 IF TG_OP='DELETE' THEN RETURN OLD; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER guard_submitted_social_post BEFORE UPDATE OR DELETE ON public.social_posts FOR EACH ROW EXECUTE FUNCTION public.guard_submitted_social_post();

CREATE FUNCTION public.submit_social_campaign_for_approval(p_actor uuid,p_id uuid,p_version integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE c social_campaigns%ROWTYPE; p social_posts%ROWTYPE; platform social_schedule_platform; candidate timestamptz; adjusted integer:=0;
BEGIN
 IF auth.role() IS DISTINCT FROM 'service_role' OR public.has_permission_for_user(p_actor,'social','edit') IS NOT TRUE THEN RAISE EXCEPTION 'Permission denied: social.edit'; END IF;
 SELECT * INTO c FROM social_campaigns WHERE id=p_id FOR UPDATE;
 IF c.id IS NULL OR c.version IS DISTINCT FROM p_version OR c.status<>'draft' OR c.needs_review THEN RAISE EXCEPTION 'Campaign changed or is not ready for submission.'; END IF;
 IF EXISTS(SELECT 1 FROM social_campaign_approval_handoffs WHERE campaign_id=c.id AND status='pending') THEN RAISE EXCEPTION 'This campaign is already awaiting approval.'; END IF;
 IF NOT EXISTS(SELECT 1 FROM social_posts WHERE campaign_id=c.id AND status IN ('draft','proposed')) THEN RAISE EXCEPTION 'Add a post before submitting.'; END IF;
 PERFORM id FROM social_posts WHERE campaign_id=c.id AND status IN ('draft','proposed') ORDER BY id FOR UPDATE;
 FOR platform IN SELECT DISTINCT schedule_platform FROM social_posts WHERE campaign_id=c.id AND status IN ('draft','proposed') ORDER BY schedule_platform LOOP
   PERFORM pg_advisory_xact_lock(hashtextextended('social-exact:'||platform::text,0));
 END LOOP;
 FOR p IN SELECT * FROM social_posts WHERE campaign_id=c.id AND status IN ('draft','proposed') ORDER BY planned_at,id LOOP
   candidate:=p.planned_at;
   IF candidate IS NULL OR candidate<=now() THEN RAISE EXCEPTION 'Post "%" needs a future time before submission.',p.title; END IF;
   WHILE EXISTS(SELECT 1 FROM social_posts other WHERE other.id<>p.id AND other.schedule_platform=p.schedule_platform
      AND other.status IN ('proposed','scheduled','due','processing','provider_processing','sent')
      AND COALESCE(other.scheduled_at,other.planned_at,social_slot_scheduled_at(other.scheduled_date,other.time_slot))=candidate) LOOP
     candidate:=candidate+interval '10 minutes';
   END LOOP;
   IF p.plan_origin='automatic' AND ((candidate AT TIME ZONE 'America/Toronto')::date<>(p.planned_at AT TIME ZONE 'America/Toronto')::date
     OR (c.derived_ends_at IS NOT NULL AND candidate>c.derived_ends_at)
     OR (p.reminder_milestone='0' AND (candidate>p.source_occurrence_at OR (candidate=p.source_occurrence_at AND (p.source_occurrence_at AT TIME ZONE 'America/Toronto')::time<>'00:00'::time)))) THEN
     RAISE EXCEPTION 'Post "%" has no valid time available; edit it before submission.',p.title;
   END IF;
   IF candidate<>p.planned_at THEN adjusted:=adjusted+1; END IF;
   UPDATE social_posts SET status='proposed',planned_at=candidate,scheduled_at=NULL,scheduled_date=(candidate AT TIME ZONE 'America/Toronto')::date,
     time_slot=NULL,next_attempt_at=NULL,publication_consented_at=NULL,publication_consented_by=NULL,version=version+1,updated_at=now() WHERE id=p.id;
 END LOOP;
 INSERT INTO social_campaign_approval_handoffs(campaign_id,status,submitted_by,submitted_at,reviewed_by,reviewed_at,revision_message)
 VALUES(c.id,'pending',p_actor,now(),NULL,NULL,NULL) ON CONFLICT(campaign_id) DO UPDATE SET status='pending',submitted_by=p_actor,submitted_at=now(),reviewed_by=NULL,reviewed_at=NULL,revision_message=NULL;
 UPDATE social_campaigns SET updated_at=now() WHERE id=c.id;
 INSERT INTO audit_logs(user_id,entity_type,entity_id,action,detail) VALUES(p_actor,'social_campaign',c.id::text,'submit_for_approval',adjusted::text||' times adjusted');
 PERFORM notify_social_publishers('social_approval_requested','Campaign awaiting approval',c.name||' is ready for review.','social_campaign',c.id::text);
 RETURN jsonb_build_object('adjusted',adjusted);
END $$;

CREATE FUNCTION public.request_social_campaign_revisions(p_actor uuid,p_id uuid,p_version integer,p_message text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE c social_campaigns%ROWTYPE; handoff social_campaign_approval_handoffs%ROWTYPE;
BEGIN
 IF auth.role() IS DISTINCT FROM 'service_role' OR public.has_permission_for_user(p_actor,'social','publish') IS NOT TRUE THEN RAISE EXCEPTION 'Permission denied: social.publish'; END IF;
 IF length(btrim(COALESCE(p_message,''))) NOT BETWEEN 1 AND 2000 THEN RAISE EXCEPTION 'Explain the requested revisions.'; END IF;
 SELECT * INTO c FROM social_campaigns WHERE id=p_id FOR UPDATE;
 SELECT * INTO handoff FROM social_campaign_approval_handoffs WHERE campaign_id=p_id FOR UPDATE;
 IF c.id IS NULL OR c.version IS DISTINCT FROM p_version OR c.status<>'draft' OR handoff.status IS DISTINCT FROM 'pending' THEN RAISE EXCEPTION 'Approval request changed. Reload before responding.'; END IF;
 UPDATE social_posts SET status='draft',scheduled_at=NULL,next_attempt_at=NULL,version=version+1,updated_at=now() WHERE campaign_id=p_id AND status='proposed';
 UPDATE social_campaign_approval_handoffs SET status='revisions_requested',reviewed_by=p_actor,reviewed_at=now(),revision_message=btrim(p_message) WHERE campaign_id=p_id;
 UPDATE social_campaigns SET updated_at=now() WHERE id=p_id;
 INSERT INTO notifications(user_id,type,title,body,entity_type,entity_id) VALUES(handoff.submitted_by,'social_revisions_requested','Campaign revisions requested',btrim(p_message),'social_campaign',p_id::text);
 INSERT INTO audit_logs(user_id,entity_type,entity_id,action,detail) VALUES(p_actor,'social_campaign',p_id::text,'request_revisions',btrim(p_message));
END $$;

CREATE FUNCTION public.complete_social_campaign_handoff() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
BEGIN
 IF OLD.status='draft' AND NEW.status='active' THEN
   UPDATE social_campaign_approval_handoffs SET status='approved',reviewed_by=auth.uid(),reviewed_at=now() WHERE campaign_id=NEW.id AND status='pending';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER social_campaign_handoff_approved AFTER UPDATE OF status ON social_campaigns FOR EACH ROW EXECUTE FUNCTION public.complete_social_campaign_handoff();
CREATE TABLE public.social_post_approval_handoffs (
 post_id uuid PRIMARY KEY REFERENCES public.social_posts(id) ON DELETE CASCADE,
 status text NOT NULL CHECK(status IN ('pending','revisions_requested','approved')),
 submitted_by uuid NOT NULL REFERENCES auth.users(id),submitted_at timestamptz NOT NULL DEFAULT now(),
 reviewed_by uuid REFERENCES auth.users(id),reviewed_at timestamptz,revision_message text
);
ALTER TABLE public.social_post_approval_handoffs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.social_post_approval_handoffs FROM PUBLIC,anon,authenticated;
GRANT SELECT ON public.social_post_approval_handoffs TO authenticated;
CREATE POLICY social_post_handoff_read ON public.social_post_approval_handoffs FOR SELECT TO authenticated USING(has_perm('social','view'));
CREATE OR REPLACE FUNCTION public.social_post_approval_pending(p_id uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public AS $$
 SELECT EXISTS(SELECT 1 FROM social_post_approval_handoffs WHERE post_id=p_id AND status='pending')
$$;
CREATE FUNCTION public.submit_social_post_for_approval(p_actor uuid,p_id uuid,p_version integer) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE p social_posts%ROWTYPE; c social_campaigns%ROWTYPE; candidate timestamptz;
BEGIN
 IF auth.role() IS DISTINCT FROM 'service_role' OR has_permission_for_user(p_actor,'social','edit') IS NOT TRUE THEN RAISE EXCEPTION 'Permission denied: social.edit'; END IF;
 SELECT * INTO c FROM social_campaigns WHERE id=(SELECT campaign_id FROM social_posts WHERE id=p_id) FOR UPDATE;
 SELECT * INTO p FROM social_posts WHERE id=p_id FOR UPDATE;
 IF p.id IS NULL OR p.version IS DISTINCT FROM p_version OR p.status<>'draft' OR c.status<>'active' OR c.needs_review THEN RAISE EXCEPTION 'Post or campaign changed; reload before submitting.'; END IF;
 IF social_post_approval_pending(p.id) THEN RAISE EXCEPTION 'Post is already awaiting approval.'; END IF;
 candidate:=p.planned_at;
 IF candidate IS NULL OR candidate<=now() THEN RAISE EXCEPTION 'Choose a future time before submitting.'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('social-exact:'||p.schedule_platform::text,0));
 WHILE EXISTS(SELECT 1 FROM social_posts other WHERE other.id<>p.id AND other.schedule_platform=p.schedule_platform AND other.status IN ('proposed','scheduled','due','processing','provider_processing','sent')
   AND COALESCE(other.scheduled_at,other.planned_at,social_slot_scheduled_at(other.scheduled_date,other.time_slot))=candidate) LOOP candidate:=candidate+interval '10 minutes'; END LOOP;
 IF p.plan_origin='automatic' AND ((candidate AT TIME ZONE 'America/Toronto')::date<>(p.planned_at AT TIME ZONE 'America/Toronto')::date
   OR (c.derived_ends_at IS NOT NULL AND candidate>c.derived_ends_at)
   OR (p.reminder_milestone='0' AND (candidate>p.source_occurrence_at OR (candidate=p.source_occurrence_at AND (p.source_occurrence_at AT TIME ZONE 'America/Toronto')::time<>'00:00'::time)))) THEN
   RAISE EXCEPTION 'This post has no valid time available; edit it before submission.';
 END IF;
 UPDATE social_posts SET status='proposed',planned_at=candidate,scheduled_at=NULL,scheduled_date=(candidate AT TIME ZONE 'America/Toronto')::date,time_slot=NULL,next_attempt_at=NULL,version=version+1,updated_at=now() WHERE id=p.id;
 INSERT INTO social_post_approval_handoffs(post_id,status,submitted_by,submitted_at,reviewed_by,reviewed_at,revision_message) VALUES(p.id,'pending',p_actor,now(),NULL,NULL,NULL)
 ON CONFLICT(post_id) DO UPDATE SET status='pending',submitted_by=p_actor,submitted_at=now(),reviewed_by=NULL,reviewed_at=NULL,revision_message=NULL;
 INSERT INTO audit_logs(user_id,entity_type,entity_id,action,detail) VALUES(p_actor,'social_post',p.id::text,'submit_for_approval','Submitted for review.');
 PERFORM notify_social_publishers('social_approval_requested','Post awaiting approval',p.title||' is ready for review.','social_campaign',c.id::text);
 RETURN jsonb_build_object('adjusted',candidate<>p.planned_at);
END $$;
CREATE FUNCTION public.request_social_post_revisions(p_actor uuid,p_id uuid,p_version integer,p_message text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE p social_posts%ROWTYPE; h social_post_approval_handoffs%ROWTYPE;
BEGIN
 IF auth.role() IS DISTINCT FROM 'service_role' OR has_permission_for_user(p_actor,'social','publish') IS NOT TRUE THEN RAISE EXCEPTION 'Permission denied: social.publish'; END IF;
 IF length(btrim(COALESCE(p_message,''))) NOT BETWEEN 1 AND 2000 THEN RAISE EXCEPTION 'Explain the requested revisions.'; END IF;
 PERFORM id FROM social_campaigns WHERE id=(SELECT campaign_id FROM social_posts WHERE id=p_id) FOR UPDATE;
 SELECT * INTO p FROM social_posts WHERE id=p_id FOR UPDATE;
 SELECT * INTO h FROM social_post_approval_handoffs WHERE post_id=p_id FOR UPDATE;
 IF p.id IS NULL OR p.version IS DISTINCT FROM p_version OR p.status<>'proposed' OR h.status IS DISTINCT FROM 'pending' THEN RAISE EXCEPTION 'Approval request changed. Reload before responding.'; END IF;
 UPDATE social_post_approval_handoffs SET status='revisions_requested',reviewed_by=p_actor,reviewed_at=now(),revision_message=btrim(p_message) WHERE post_id=p_id;
 UPDATE social_posts SET status='draft',scheduled_at=NULL,next_attempt_at=NULL,needs_review=true,review_reason=btrim(p_message),version=version+1,updated_at=now() WHERE id=p_id;
 INSERT INTO notifications(user_id,type,title,body,entity_type,entity_id) VALUES(h.submitted_by,'social_revisions_requested','Post revisions requested',btrim(p_message),'social_campaign',p.campaign_id::text);
 INSERT INTO audit_logs(user_id,entity_type,entity_id,action,detail) VALUES(p_actor,'social_post',p_id::text,'request_revisions',btrim(p_message));
END $$;
CREATE FUNCTION public.complete_social_post_handoff() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
BEGIN
 IF NEW.status='scheduled' AND OLD.status IS DISTINCT FROM NEW.status THEN
   UPDATE social_post_approval_handoffs SET status='approved',reviewed_by=NEW.publication_consented_by,reviewed_at=now() WHERE post_id=NEW.id AND status='pending';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER social_post_handoff_approved AFTER UPDATE OF status ON social_posts FOR EACH ROW EXECUTE FUNCTION public.complete_social_post_handoff();
REVOKE ALL ON FUNCTION public.submit_social_campaign_for_approval(uuid,uuid,integer),public.request_social_campaign_revisions(uuid,uuid,integer,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.submit_social_campaign_for_approval(uuid,uuid,integer),public.request_social_campaign_revisions(uuid,uuid,integer,text) TO service_role;
REVOKE ALL ON FUNCTION public.invalidate_social_campaign_handoff(uuid,text),public.social_campaign_approval_pending(uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.invalidate_social_campaign_handoff(uuid,text),public.social_campaign_approval_pending(uuid) TO service_role;
REVOKE ALL ON FUNCTION public.submit_social_post_for_approval(uuid,uuid,integer),public.request_social_post_revisions(uuid,uuid,integer,text),public.social_post_approval_pending(uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.submit_social_post_for_approval(uuid,uuid,integer),public.request_social_post_revisions(uuid,uuid,integer,text),public.social_post_approval_pending(uuid) TO service_role;
COMMIT;
