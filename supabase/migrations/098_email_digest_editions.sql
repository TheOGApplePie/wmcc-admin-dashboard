BEGIN;

ALTER TABLE public.email_campaigns
 ADD COLUMN is_digest boolean NOT NULL DEFAULT false,
 ADD COLUMN digest_day smallint CHECK (digest_day BETWEEN 1 AND 31),
 ADD COLUMN digest_time time(0),
 ADD COLUMN digest_preparation_enabled boolean NOT NULL DEFAULT false,
 ADD CONSTRAINT email_digest_settings CHECK (
   (is_digest AND event_id IS NULL AND digest_day IS NOT NULL AND digest_time IS NOT NULL AND digest_time < time '24:00')
   OR (NOT is_digest AND digest_day IS NULL AND digest_time IS NULL AND NOT digest_preparation_enabled)
 );
CREATE UNIQUE INDEX email_digest_singleton_idx ON public.email_campaigns(is_digest) WHERE is_digest;

ALTER TABLE public.email_executions ADD COLUMN rendered_html text;

CREATE FUNCTION public.create_email_digest()
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE campaign uuid;
BEGIN
 IF NOT public.has_perm('email','edit') THEN
   RAISE EXCEPTION 'Permission denied: email.edit' USING ERRCODE='42501';
 END IF;
 INSERT INTO public.email_campaigns(name,created_by,is_digest,digest_day,digest_time)
 VALUES('WMCC Digest',auth.uid(),true,1,'10:00')
 ON CONFLICT(is_digest) WHERE is_digest DO NOTHING
 RETURNING id INTO campaign;
 IF campaign IS NULL THEN
   SELECT id INTO STRICT campaign FROM public.email_campaigns WHERE is_digest;
   RETURN campaign;
 END IF;
 INSERT INTO public.email_communications(campaign_id,title,subject,audience,created_by)
 VALUES(campaign,'Monthly newsletter','WMCC Digest','Community newsletter subscribers',auth.uid());
 RETURN campaign;
END $$;

CREATE FUNCTION public.configure_email_digest(p_id uuid,p_day smallint,p_time time,p_enabled boolean)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
 IF NOT public.has_perm('email','approve') THEN
   RAISE EXCEPTION 'Permission denied: email.approve' USING ERRCODE='42501';
 END IF;
 UPDATE public.email_campaigns
 SET digest_day=p_day,digest_time=p_time,digest_preparation_enabled=p_enabled
 WHERE id=p_id AND is_digest;
 IF NOT FOUND THEN RAISE EXCEPTION 'Digest campaign unavailable.' USING ERRCODE='P0002'; END IF;
END $$;

CREATE FUNCTION public.save_prepared_email_digest(
 p_campaign_id uuid,p_communication_id uuid,p_revision integer,p_key text,
 p_day integer,p_time time,p_delivery_at timestamptz,p_html text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE prepared_id uuid;
BEGIN
 PERFORM 1 FROM public.email_campaigns
 WHERE id=p_campaign_id AND is_digest AND digest_preparation_enabled AND digest_day=p_day AND digest_time=p_time
 FOR UPDATE;
 IF NOT FOUND THEN RETURN false; END IF;
 PERFORM 1 FROM public.email_communications WHERE id=p_communication_id AND campaign_id=p_campaign_id FOR UPDATE;
 IF NOT FOUND OR (public.email_approved_communication(p_communication_id)->>'revision')::integer IS DISTINCT FROM p_revision THEN
   RETURN false;
 END IF;
 INSERT INTO public.email_executions(campaign_id,kind,execution_key,approved_revisions,delivery_at,rendered_html)
 VALUES(p_campaign_id,'digest',p_key,jsonb_build_object(p_communication_id::text,p_revision),p_delivery_at,p_html)
 ON CONFLICT(campaign_id,kind,execution_key) DO NOTHING RETURNING id INTO prepared_id;
 RETURN prepared_id IS NOT NULL;
END $$;
REVOKE ALL ON FUNCTION public.save_prepared_email_digest(uuid,uuid,integer,text,integer,time,timestamptz,text)
 FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.save_prepared_email_digest(uuid,uuid,integer,text,integer,time,timestamptz,text)
 TO service_role;

REVOKE ALL ON FUNCTION public.create_email_digest(),public.configure_email_digest(uuid,smallint,time,boolean)
 FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.create_email_digest(),public.configure_email_digest(uuid,smallint,time,boolean)
 TO authenticated;

COMMIT;
