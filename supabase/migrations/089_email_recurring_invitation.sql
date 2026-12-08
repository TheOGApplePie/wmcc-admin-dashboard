BEGIN;

ALTER TABLE public.email_communications DROP CONSTRAINT email_milestone_configuration;
ALTER TABLE public.email_communications ADD CONSTRAINT email_milestone_configuration CHECK (
 (milestone_code IS NULL AND delivery_time IS NULL)
 OR (milestone_code IS NOT NULL AND milestone_code='confirmation' AND delivery_time IS NULL)
 OR (milestone_code IS NOT NULL
   AND milestone_code IN ('reminder_28','reminder_21','reminder_14','reminder_10','reminder_7','reminder_3','day_of','follow_up','recurring_invitation')
   AND delivery_time IS NOT NULL AND delivery_time>=time '00:00' AND delivery_time<time '24:00')
);

CREATE FUNCTION public.create_email_recurring_invitation(p_campaign_id uuid)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE linked_event_id bigint;
DECLARE existing uuid;
BEGIN
 IF NOT public.has_perm('email','edit') OR NOT public.has_perm('events','view') THEN
   RAISE EXCEPTION 'Permission denied.' USING ERRCODE='42501';
 END IF;
 SELECT c.event_id INTO linked_event_id
 FROM public.email_campaigns c
 JOIN public.events e ON e.id=c.event_id
 WHERE c.id=p_campaign_id AND e.cognito_form_id IS NOT NULL
 FOR UPDATE OF c;
 IF NOT FOUND OR NOT EXISTS (
   SELECT 1 FROM public.event_schedules s
   WHERE s.event_id=linked_event_id AND NOT s.cancelled AND s.recurrence_rule_id IS NOT NULL
 ) THEN
   RAISE EXCEPTION 'This campaign needs a recurring schedule with registration.' USING ERRCODE='22023';
 END IF;
 SELECT id INTO existing FROM public.email_communications
 WHERE campaign_id=p_campaign_id AND milestone_code='recurring_invitation';
 IF existing IS NOT NULL THEN RETURN existing; END IF;
 INSERT INTO public.email_communications(
   campaign_id,title,trigger_kind,offset_days,audience,created_by,milestone_code,milestone_enabled,delivery_time
 ) VALUES(
   p_campaign_id,'Recurring invitation','relative_to_event',-3,'Eligible past registrants',auth.uid(),
   'recurring_invitation',false,'10:00'
 ) RETURNING id INTO existing;
 RETURN existing;
END $$;

REVOKE ALL ON FUNCTION public.create_email_recurring_invitation(uuid) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.create_email_recurring_invitation(uuid) TO authenticated;

COMMIT;
