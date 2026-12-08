BEGIN;

ALTER TABLE public.email_templates ADD COLUMN revision integer NOT NULL DEFAULT 1 CHECK (revision > 0);

CREATE FUNCTION public.save_email_template(p_id uuid, p_revision integer, p_name text, p_body text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
 IF NOT public.has_perm('email','edit') THEN
   RAISE EXCEPTION 'Permission denied: email.edit' USING ERRCODE='42501';
 END IF;
 UPDATE public.email_templates
 SET name=btrim(p_name), body=p_body, revision=revision+1
 WHERE id=p_id AND revision=p_revision;
 IF NOT FOUND THEN
   RAISE EXCEPTION 'Template changed. Reload before saving.' USING ERRCODE='40001';
 END IF;
END $$;

REVOKE ALL ON FUNCTION public.save_email_template(uuid,integer,text,text) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.save_email_template(uuid,integer,text,text) TO authenticated;

CREATE FUNCTION public.save_and_approve_email_communication(
 p_id uuid, p_revision integer, p_title text, p_subject text, p_preheader text,
 p_sender text, p_audience text, p_trigger_kind text, p_offset_days integer, p_body text
) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE
 current_revision integer;
 current_state text;
BEGIN
 IF NOT public.has_perm('email','edit') OR NOT public.has_perm('email','approve') THEN
   RAISE EXCEPTION 'Permission denied.' USING ERRCODE='42501';
 END IF;

 current_revision := public.save_email_communication(
   p_id,p_revision,p_title,p_subject,p_preheader,p_sender,p_audience,p_trigger_kind,p_offset_days,p_body
 );
 SELECT review_state INTO STRICT current_state FROM public.email_communications WHERE id=p_id;
 IF current_state='approved' THEN
   RETURN current_revision;
 END IF;
 IF current_state='draft' THEN
   current_revision := public.transition_email_communication(p_id,current_revision,'submit');
 END IF;
 RETURN public.transition_email_communication(p_id,current_revision,'approve');
END $$;

-- A save archives the prior approved row before clearing approval on the editable row.
CREATE FUNCTION public.email_approved_communication(p_id uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
 SELECT CASE WHEN c.review_state='approved' THEN to_jsonb(c)
 ELSE (
   SELECT h.snapshot FROM public.email_communication_history h
   WHERE h.communication_id=c.id AND h.snapshot->>'review_state'='approved'
   ORDER BY h.revision DESC LIMIT 1
 ) END
 FROM public.email_communications c WHERE c.id=p_id;
$$;

CREATE INDEX email_history_approved_revision_idx
 ON public.email_communication_history(communication_id,revision DESC)
 WHERE snapshot->>'review_state'='approved';

REVOKE ALL ON FUNCTION public.save_and_approve_email_communication(uuid,integer,text,text,text,text,text,text,integer,text) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.save_and_approve_email_communication(uuid,integer,text,text,text,text,text,text,integer,text) TO authenticated;
REVOKE ALL ON FUNCTION public.email_approved_communication(uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.email_approved_communication(uuid) TO service_role;

COMMIT;
