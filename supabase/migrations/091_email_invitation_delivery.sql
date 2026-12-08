BEGIN;

ALTER TABLE public.email_campaigns
 ADD COLUMN invitation_delivery_enabled boolean NOT NULL DEFAULT false;
ALTER TABLE public.email_communications ADD CONSTRAINT email_invitation_offset
 CHECK (milestone_code IS DISTINCT FROM 'recurring_invitation' OR offset_days<=0) NOT VALID;
ALTER TABLE public.email_executions
 ADD COLUMN invitation_schedule_id uuid,
 ADD COLUMN invitation_occurrence_date date,
 ADD COLUMN invitation_start_at timestamptz,
 ADD COLUMN invitation_schedule_version integer,
 ADD COLUMN invitation_event_version integer,
 ADD CONSTRAINT email_invitation_execution_occurrence CHECK (
   kind<>'invitation' OR num_nonnulls(invitation_schedule_id,invitation_occurrence_date,
     invitation_schedule_version,invitation_event_version,invitation_start_at)=5
 );

CREATE INDEX email_invitation_dispatch_idx ON public.email_executions(delivery_at,id)
 WHERE kind='invitation' AND state IN ('pending','provisioning','scheduled','unknown');
CREATE INDEX email_invitation_cleanup_idx ON public.email_executions(updated_at,id)
 WHERE kind='invitation' AND state IN ('sent','canceled','failed') AND provider_group_id IS NOT NULL;
CREATE INDEX email_registration_unverified_event_idx ON public.event_registrations(event_id) WHERE email_source_key IS NULL;
CREATE INDEX email_campaign_invitation_enabled_idx ON public.email_campaigns(id) WHERE invitation_delivery_enabled;

CREATE FUNCTION public.set_invitation_delivery(p_id uuid,p_enabled boolean)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
 IF NOT public.has_perm('email','approve') OR NOT public.has_perm('events','view') THEN
   RAISE EXCEPTION 'Permission denied.' USING ERRCODE='42501';
 END IF;
 UPDATE public.email_campaigns c SET invitation_delivery_enabled=p_enabled
 WHERE c.id=p_id AND c.event_id IS NOT NULL AND (
   NOT p_enabled OR (NOT EXISTS (
     SELECT 1 FROM public.event_registrations r WHERE r.event_id=c.event_id AND r.email_source_key IS NULL
   ) AND EXISTS (
     SELECT 1 FROM public.email_communications m
     CROSS JOIN LATERAL (SELECT public.email_approved_communication(m.id) AS snapshot OFFSET 0) a
     WHERE m.campaign_id=c.id AND m.milestone_code='recurring_invitation'
       AND a.snapshot->>'milestone_enabled'='true' AND (a.snapshot->>'offset_days')::integer<=0
   ))
 );
 IF NOT FOUND THEN RAISE EXCEPTION 'Approve an enabled invitation and resolve unverified registrations before enabling delivery.' USING ERRCODE='22023'; END IF;
END $$;
REVOKE ALL ON FUNCTION public.set_invitation_delivery(uuid,boolean) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.set_invitation_delivery(uuid,boolean) TO authenticated;

CREATE FUNCTION public.email_invitation_candidates(p_after uuid,p_limit integer)
RETURNS TABLE(campaign_id uuid,event_id bigint,communication_id uuid,revision integer,offset_days integer,
 delivery_time time,subject text,sender text,body text,title text,slug text,event_version integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
 SELECT c.id,e.id,m.id,(a.snapshot->>'revision')::integer,(a.snapshot->>'offset_days')::integer,
   (a.snapshot->>'delivery_time')::time,a.snapshot->>'subject',a.snapshot->>'sender',a.snapshot->>'body',
   e.title,e.navigation_slug,e.version
 FROM public.email_campaigns c
 JOIN public.events e ON e.id=c.event_id AND e.publication_status='published' AND e.navigation_slug IS NOT NULL
 JOIN public.email_communications m ON m.campaign_id=c.id AND m.milestone_code='recurring_invitation'
 CROSS JOIN LATERAL (SELECT public.email_approved_communication(m.id) AS snapshot OFFSET 0) a
 WHERE c.invitation_delivery_enabled AND (p_after IS NULL OR c.id>p_after)
   AND a.snapshot->>'milestone_enabled'='true' AND (a.snapshot->>'offset_days')::integer<=0
   AND e.cognito_form_id IS NOT NULL
 ORDER BY c.id LIMIT greatest(0,least(p_limit,50));
$$;

-- Validate the lifecycle again immediately before handoff using the approved
-- revision and occurrence versions captured at preparation.
CREATE FUNCTION public.email_invitation_still_enabled(p_execution_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
 SELECT EXISTS (
   SELECT 1 FROM public.email_executions x
   JOIN public.email_campaigns c ON c.id=x.campaign_id AND c.invitation_delivery_enabled
   JOIN public.events e ON e.id=c.event_id AND e.version=x.invitation_event_version
   JOIN public.event_schedules s ON s.id=x.invitation_schedule_id AND s.event_id=e.id
     AND s.version=x.invitation_schedule_version AND NOT s.cancelled AND s.recurrence_rule_id IS NOT NULL
   JOIN public.email_communications m ON m.campaign_id=c.id AND m.milestone_code='recurring_invitation'
   CROSS JOIN LATERAL (SELECT public.email_approved_communication(m.id) AS snapshot OFFSET 0) a
   WHERE x.id=p_execution_id AND x.kind='invitation' AND x.state IN ('pending','provisioning')
     AND a.snapshot->>'milestone_enabled'='true'
     AND a.snapshot->>'revision'=x.approved_revisions->>m.id::text
     AND x.invitation_start_at>now() AND public.public_registration_open(e.id)
     AND NOT EXISTS (
       SELECT 1 FROM public.event_registrations r WHERE r.event_id=e.id AND r.email_source_key IS NULL
     )
 );
$$;

CREATE FUNCTION public.claim_due_email_invitation(p_cutoff timestamptz)
RETURNS TABLE(id uuid,execution_key text,rendered_html text,subject text,sender text,
 event_id bigint,schedule_id uuid,occurrence_date date)
LANGUAGE sql SECURITY DEFINER SET search_path='' AS $$
 WITH due AS (
   SELECT x.id,c.event_id
   FROM public.email_executions x JOIN public.email_campaigns c ON c.id=x.campaign_id
   WHERE x.kind='invitation' AND x.state='pending' AND x.delivery_at<=p_cutoff
     AND x.delivery_at>p_cutoff-interval '20 minutes'
     AND public.email_invitation_still_enabled(x.id)
   ORDER BY x.delivery_at,x.id
   LIMIT 1
   FOR UPDATE OF x SKIP LOCKED
 ), claimed AS (
   UPDATE public.email_executions x SET state='provisioning',attempt_count=x.attempt_count+1,updated_at=now()
   FROM due WHERE x.id=due.id
   RETURNING x.*,due.event_id
 )
 SELECT x.id,x.execution_key,x.rendered_html,a.snapshot->>'subject',a.snapshot->>'sender',
   x.event_id,x.invitation_schedule_id,x.invitation_occurrence_date
 FROM claimed x
 JOIN public.email_communications m ON m.campaign_id=x.campaign_id AND m.milestone_code='recurring_invitation'
 CROSS JOIN LATERAL (SELECT public.email_approved_communication(m.id) AS snapshot OFFSET 0) a
 WHERE a.snapshot->>'revision'=x.approved_revisions->>m.id::text;
$$;

CREATE FUNCTION public.save_prepared_email_invitation(
 p_campaign_id uuid,p_communication_id uuid,p_revision integer,p_event_version integer,
 p_schedule_id uuid,p_schedule_version integer,p_occurrence_date date,p_start_at timestamptz,p_delivery_at timestamptz,p_html text
) RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
 WITH inserted AS (
   INSERT INTO public.email_executions(campaign_id,kind,execution_key,approved_revisions,delivery_at,rendered_html,
     invitation_schedule_id,invitation_occurrence_date,invitation_schedule_version,invitation_event_version,invitation_start_at)
   VALUES(p_campaign_id,'invitation',p_schedule_id::text || ':' || p_occurrence_date::text,
     jsonb_build_object(p_communication_id::text,p_revision),p_delivery_at,p_html,p_schedule_id,p_occurrence_date,
     p_schedule_version,p_event_version,p_start_at)
   ON CONFLICT (campaign_id,kind,execution_key) DO UPDATE
   SET approved_revisions=EXCLUDED.approved_revisions,delivery_at=EXCLUDED.delivery_at,rendered_html=EXCLUDED.rendered_html,
     invitation_schedule_version=EXCLUDED.invitation_schedule_version,
     invitation_event_version=EXCLUDED.invitation_event_version,invitation_start_at=EXCLUDED.invitation_start_at,updated_at=now()
   WHERE email_executions.state='pending'
     AND ROW(email_executions.approved_revisions,email_executions.delivery_at,email_executions.invitation_schedule_version,
       email_executions.invitation_event_version) IS DISTINCT FROM
         ROW(EXCLUDED.approved_revisions,EXCLUDED.delivery_at,EXCLUDED.invitation_schedule_version,EXCLUDED.invitation_event_version)
   RETURNING 1
 )
 SELECT EXISTS (SELECT 1 FROM inserted);
$$;
REVOKE ALL ON FUNCTION public.save_prepared_email_invitation(uuid,uuid,integer,integer,uuid,integer,date,timestamptz,timestamptz,text)
 FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.save_prepared_email_invitation(uuid,uuid,integer,integer,uuid,integer,date,timestamptz,timestamptz,text)
 TO service_role;

REVOKE ALL ON FUNCTION public.email_invitation_candidates(uuid,integer),
 public.email_invitation_still_enabled(uuid),public.claim_due_email_invitation(timestamptz)
 FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.email_invitation_candidates(uuid,integer),
 public.email_invitation_still_enabled(uuid),public.claim_due_email_invitation(timestamptz) TO service_role;

COMMIT;
