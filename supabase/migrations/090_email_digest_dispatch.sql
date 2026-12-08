BEGIN;

ALTER TABLE public.email_campaigns ADD COLUMN digest_delivery_enabled boolean NOT NULL DEFAULT false
 CHECK (is_digest OR NOT digest_delivery_enabled);

ALTER TABLE public.email_executions
 ADD COLUMN recipient_count integer CHECK (recipient_count>=0),
 ADD COLUMN unavailable_recipient_count integer CHECK (unavailable_recipient_count>=0);

CREATE INDEX email_digest_dispatch_idx ON public.email_executions(delivery_at,id)
 WHERE kind='digest' AND state IN ('pending','provisioning','scheduled','unknown');
CREATE INDEX email_digest_cleanup_idx ON public.email_executions(updated_at,id)
 WHERE kind='digest' AND state IN ('sent','canceled','failed') AND provider_group_id IS NOT NULL;

CREATE FUNCTION public.invalidate_digest_on_schedule_change()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
 UPDATE public.email_executions
 SET state='failed',last_error_code='delivery_schedule_changed',updated_at=now()
 WHERE campaign_id=NEW.id AND kind='digest' AND state='pending';
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.invalidate_digest_on_schedule_change() FROM PUBLIC,anon,authenticated;
CREATE TRIGGER invalidate_digest_on_schedule_change
 AFTER UPDATE OF digest_day,digest_time ON public.email_campaigns
 FOR EACH ROW WHEN (NEW.is_digest AND (OLD.digest_day,OLD.digest_time) IS DISTINCT FROM (NEW.digest_day,NEW.digest_time))
 EXECUTE FUNCTION public.invalidate_digest_on_schedule_change();

CREATE FUNCTION public.set_digest_delivery(p_id uuid,p_enabled boolean)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
 IF NOT public.has_perm('email','approve') THEN
   RAISE EXCEPTION 'Permission denied: email.approve' USING ERRCODE='42501';
 END IF;
 UPDATE public.email_campaigns SET digest_delivery_enabled=p_enabled
 WHERE id=p_id AND is_digest;
 IF NOT FOUND THEN RAISE EXCEPTION 'Digest campaign unavailable.' USING ERRCODE='P0002'; END IF;
END $$;
REVOKE ALL ON FUNCTION public.set_digest_delivery(uuid,boolean) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.set_digest_delivery(uuid,boolean) TO authenticated;

CREATE FUNCTION public.claim_due_email_digest(p_cutoff timestamptz)
RETURNS TABLE(id uuid,execution_key text,rendered_html text,subject text,sender text,schedule_day integer,schedule_time time)
LANGUAGE sql SECURITY DEFINER SET search_path='' AS $$
 WITH due AS (
   SELECT x.id,c.digest_day,c.digest_time
   FROM public.email_executions x
   JOIN public.email_campaigns c ON c.id=x.campaign_id
   WHERE x.kind='digest' AND x.state='pending' AND x.delivery_at<=p_cutoff
     AND x.delivery_at>p_cutoff-interval '20 minutes'
     AND c.is_digest AND c.digest_preparation_enabled AND c.digest_delivery_enabled
   ORDER BY x.delivery_at,x.id
   LIMIT 1
   FOR UPDATE OF x SKIP LOCKED
 ), claimed AS (
   UPDATE public.email_executions x SET state='provisioning',attempt_count=x.attempt_count+1,updated_at=now()
   FROM due WHERE x.id=due.id
   RETURNING x.id,x.execution_key,x.rendered_html,x.approved_revisions,due.digest_day,due.digest_time
 )
 SELECT x.id,x.execution_key,x.rendered_html,approved.snapshot->>'subject',approved.snapshot->>'sender',x.digest_day::integer,x.digest_time
 FROM claimed x
 LEFT JOIN LATERAL (
   SELECT snapshot
   FROM jsonb_each_text(x.approved_revisions) AS reviewed(communication_id,revision)
   JOIN public.email_communications c ON c.id=reviewed.communication_id::uuid
   CROSS JOIN LATERAL (
     SELECT to_jsonb(c) AS snapshot WHERE c.review_state='approved' AND c.revision=reviewed.revision::integer
     UNION ALL
     SELECT h.snapshot FROM public.email_communication_history h
     WHERE h.communication_id=c.id AND h.revision=reviewed.revision::integer AND h.snapshot->>'review_state'='approved'
   ) revisions
   LIMIT 1
 ) approved ON true;
$$;

-- The worker must call this immediately before handing off the finished draft.
CREATE FUNCTION public.email_digest_still_enabled(p_execution_id uuid,p_day integer,p_time time)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
 SELECT EXISTS (
   SELECT 1 FROM public.email_executions x JOIN public.email_campaigns c ON c.id=x.campaign_id
   WHERE x.id=p_execution_id AND x.kind='digest' AND x.state='provisioning'
     AND c.is_digest AND c.digest_preparation_enabled AND c.digest_delivery_enabled
     AND c.digest_day=p_day AND c.digest_time=p_time
     AND x.delivery_at>now()-interval '20 minutes'
 );
$$;
REVOKE ALL ON FUNCTION public.claim_due_email_digest(timestamptz),public.email_digest_still_enabled(uuid,integer,time) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.claim_due_email_digest(timestamptz),public.email_digest_still_enabled(uuid,integer,time) TO service_role;

COMMIT;
