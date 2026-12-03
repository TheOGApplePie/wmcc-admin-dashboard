BEGIN;
CREATE OR REPLACE FUNCTION public.write_schedule_rule(p_rule jsonb,p_zone text) RETURNS bigint
LANGUAGE plpgsql SET search_path=public AS $$
DECLARE r recurrence_rule%ROWTYPE; rule_id bigint;
BEGIN
 IF p_rule IS NULL OR p_rule='null'::jsonb THEN RETURN NULL; END IF;
 SELECT * INTO r FROM jsonb_populate_record(NULL::recurrence_rule,p_rule);
 IF r.frequency NOT IN ('daily','weekly','monthly') OR COALESCE(r.interval,1)<1
   OR (r.count IS NOT NULL AND r.until IS NOT NULL) OR r.count<1 THEN RAISE EXCEPTION 'Invalid recurrence rule.'; END IF;
 INSERT INTO recurrence_rule(frequency,interval,by_weekdays,by_month_day,by_set_position,until,count,exdates)
 VALUES(r.frequency,COALESCE(r.interval,1),r.by_weekdays,r.by_month_day,r.by_set_position,
   CASE WHEN r.until IS NOT NULL THEN ((left(p_rule->>'until',10)::date+1)::timestamp AT TIME ZONE p_zone)-interval '1 microsecond' END,
   r.count,COALESCE(r.exdates,'{}')) RETURNING id INTO rule_id;
 RETURN rule_id;
END $$;
REVOKE ALL ON FUNCTION public.write_schedule_rule(jsonb,text) FROM PUBLIC,anon,authenticated;
COMMIT;
