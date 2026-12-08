BEGIN;

ALTER TABLE public.email_campaigns ADD COLUMN event_id bigint REFERENCES public.events(id) ON DELETE SET NULL;
CREATE UNIQUE INDEX email_campaigns_event_idx ON public.email_campaigns(event_id) WHERE event_id IS NOT NULL;

ALTER TABLE public.email_communications
 ADD COLUMN milestone_code text,
 ADD COLUMN milestone_enabled boolean NOT NULL DEFAULT true,
 ADD COLUMN delivery_time time(0),
 ADD CONSTRAINT email_milestone_configuration CHECK (
   (milestone_code IS NULL AND delivery_time IS NULL)
   OR (milestone_code IS NOT NULL AND milestone_code = 'confirmation' AND delivery_time IS NULL)
   OR (milestone_code IS NOT NULL AND milestone_code IN ('reminder_28','reminder_21','reminder_14','reminder_10','reminder_7','reminder_3','day_of','follow_up')
       AND delivery_time >= time '00:00' AND delivery_time < time '24:00' AND delivery_time IS NOT NULL)
 );
CREATE UNIQUE INDEX email_campaign_milestone_idx
 ON public.email_communications(campaign_id,milestone_code) WHERE milestone_code IS NOT NULL;

CREATE FUNCTION public.create_event_email_campaign(p_event_id bigint)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE
 campaign uuid;
 event_title text;
 weekly boolean;
BEGIN
 IF NOT public.has_perm('email','edit') OR NOT public.has_perm('events','view') THEN
   RAISE EXCEPTION 'Permission denied.' USING ERRCODE='42501';
 END IF;

 SELECT e.title INTO event_title FROM public.events e WHERE e.id=p_event_id FOR KEY SHARE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Event not found.' USING ERRCODE='P0002'; END IF;

 INSERT INTO public.email_campaigns(event_id,name,created_by)
 VALUES(p_event_id,COALESCE(NULLIF(left(btrim(event_title),120),''),'Untitled event'),auth.uid())
 ON CONFLICT (event_id) WHERE event_id IS NOT NULL DO NOTHING
 RETURNING id INTO campaign;
 IF campaign IS NULL THEN
   SELECT id INTO STRICT campaign FROM public.email_campaigns WHERE event_id=p_event_id;
   RETURN campaign;
 END IF;

 SELECT EXISTS (
   SELECT 1 FROM public.event_schedules s
   JOIN public.recurrence_rule r ON r.id=s.recurrence_rule_id
   WHERE s.event_id=p_event_id AND NOT s.cancelled AND r.frequency='weekly'
 ) INTO weekly;

 INSERT INTO public.email_communications(
   campaign_id,title,trigger_kind,offset_days,audience,created_by,
   milestone_code,milestone_enabled,delivery_time
 )
 SELECT campaign,m.title,m.trigger_kind,m.offset_days,'Occurrence registrants',auth.uid(),
   m.code,CASE WHEN weekly THEN m.weekly_default ELSE m.standard_default END,m.delivery_time
 FROM (VALUES
   ('confirmation','Registration confirmation','registration',NULL::integer,true,true,NULL::time),
   ('reminder_28','28-day reminder','relative_to_event',-28,false,false,time '10:00'),
   ('reminder_21','21-day reminder','relative_to_event',-21,false,false,time '10:00'),
   ('reminder_14','14-day reminder','relative_to_event',-14,false,false,time '10:00'),
   ('reminder_10','10-day reminder','relative_to_event',-10,false,false,time '10:00'),
   ('reminder_7','7-day reminder','relative_to_event',-7,true,false,time '10:00'),
   ('reminder_3','3-day reminder','relative_to_event',-3,true,false,time '10:00'),
   ('day_of','Day-of reminder','relative_to_event',0,true,true,time '10:00'),
   ('follow_up','Post-event communication','relative_to_event',2,true,false,time '10:00')
 ) AS m(code,title,trigger_kind,offset_days,standard_default,weekly_default,delivery_time);
 RETURN campaign;
END $$;

CREATE FUNCTION public.save_email_milestone_timing(
 p_id uuid,p_revision integer,p_enabled boolean,p_delivery_time time
) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE old_row public.email_communications%ROWTYPE;
BEGIN
 IF NOT public.has_perm('email','edit') THEN
   RAISE EXCEPTION 'Permission denied: email.edit' USING ERRCODE='42501';
 END IF;
 SELECT * INTO old_row FROM public.email_communications WHERE id=p_id FOR UPDATE;
 IF old_row.id IS NULL OR old_row.revision IS DISTINCT FROM p_revision THEN
   RAISE EXCEPTION 'Communication changed. Reload before saving.' USING ERRCODE='40001';
 END IF;
 IF old_row.milestone_code IS NULL OR p_enabled IS NULL OR
    ((old_row.milestone_code='confirmation') IS DISTINCT FROM (p_delivery_time IS NULL)) THEN
   RAISE EXCEPTION 'Invalid milestone timing.' USING ERRCODE='22023';
 END IF;
 IF ROW(old_row.milestone_enabled,old_row.delivery_time) IS NOT DISTINCT FROM ROW(p_enabled,p_delivery_time) THEN
   RETURN old_row.revision;
 END IF;
 INSERT INTO public.email_communication_history(communication_id,revision,snapshot,actor)
 VALUES(old_row.id,old_row.revision,to_jsonb(old_row),auth.uid());
 UPDATE public.email_communications
 SET milestone_enabled=p_enabled,delivery_time=p_delivery_time,review_state='draft',
     approved_by=NULL,approved_at=NULL,revision=revision+1,updated_at=now()
 WHERE id=p_id;
 RETURN old_row.revision+1;
END $$;

CREATE FUNCTION public.save_event_email_milestone(
 p_id uuid,p_revision integer,p_title text,p_subject text,p_preheader text,p_sender text,p_audience text,
 p_trigger_kind text,p_offset_days integer,p_body text,p_enabled boolean,p_delivery_time time,p_approve boolean
) RETURNS integer LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE current_revision integer;
BEGIN
 current_revision := public.save_email_milestone_timing(p_id,p_revision,p_enabled,p_delivery_time);
 IF p_approve THEN
   RETURN public.save_and_approve_email_communication(p_id,current_revision,p_title,p_subject,p_preheader,
     p_sender,p_audience,p_trigger_kind,p_offset_days,p_body);
 END IF;
 RETURN public.save_email_communication(p_id,current_revision,p_title,p_subject,p_preheader,
   p_sender,p_audience,p_trigger_kind,p_offset_days,p_body);
END $$;

-- Lock the trigger type to the milestone identity even for callers of the existing save RPC.
ALTER TABLE public.email_communications ADD CONSTRAINT email_milestone_trigger CHECK (
 milestone_code IS NULL OR
 (milestone_code='confirmation' AND trigger_kind='registration' AND offset_days IS NULL) OR
 (milestone_code<>'confirmation' AND trigger_kind='relative_to_event' AND offset_days IS NOT NULL)
);

REVOKE ALL ON FUNCTION public.create_event_email_campaign(bigint),
 public.save_email_milestone_timing(uuid,integer,boolean,time),
 public.save_event_email_milestone(uuid,integer,text,text,text,text,text,text,integer,text,boolean,time,boolean) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.create_event_email_campaign(bigint),
 public.save_email_milestone_timing(uuid,integer,boolean,time),
 public.save_event_email_milestone(uuid,integer,text,text,text,text,text,text,integer,text,boolean,time,boolean) TO authenticated;

COMMIT;
