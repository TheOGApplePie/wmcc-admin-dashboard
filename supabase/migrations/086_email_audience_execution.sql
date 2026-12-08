BEGIN;

CREATE TABLE public.email_contacts (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 email text NOT NULL UNIQUE CHECK (
   email = lower(btrim(email)) AND length(email) <= 254
   AND email ~ '^[^[:space:]@]+@[^[:space:]@]+[.][^[:space:]@]+$'
 ),
 provider_subscriber_id text UNIQUE,
 provider_status text CHECK (provider_status IN ('active','unsubscribed','unconfirmed','bounced','junk')),
 provider_status_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.email_consent_history (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 contact_id uuid NOT NULL REFERENCES public.email_contacts(id) ON DELETE CASCADE,
 scope text NOT NULL CHECK (scope IN ('digest','event_invitations','all_promotions')),
 event_id bigint,
 allowed boolean NOT NULL,
 evidence text NOT NULL CHECK (length(btrim(evidence)) BETWEEN 1 AND 500),
 actor uuid NOT NULL,
 recorded_at timestamptz NOT NULL DEFAULT now(),
 CHECK ((scope='event_invitations' AND event_id>0 AND event_id IS NOT NULL)
   OR (scope<>'event_invitations' AND event_id IS NULL))
);
CREATE INDEX email_consent_latest_idx
 ON public.email_consent_history(contact_id,scope,event_id,id DESC);

CREATE TABLE public.email_executions (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 campaign_id uuid NOT NULL REFERENCES public.email_campaigns(id),
 kind text NOT NULL CHECK (kind IN ('registration','invitation','digest')),
 execution_key text NOT NULL CHECK (length(execution_key) BETWEEN 1 AND 200),
 approved_revisions jsonb NOT NULL CHECK (jsonb_typeof(approved_revisions)='object'),
 delivery_at timestamptz,
 provider_id text,
 provider_group_id text,
 state text NOT NULL DEFAULT 'pending' CHECK (state IN (
   'pending','provisioning','scheduled','active','sent','completed','canceled','failed','unknown'
 )),
 attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count>=0),
 last_error_code text CHECK (length(last_error_code)<=100),
 updated_at timestamptz NOT NULL DEFAULT now(),
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE (campaign_id,kind,execution_key)
);
CREATE INDEX email_execution_history_idx ON public.email_executions(campaign_id,created_at DESC,id DESC);

ALTER TABLE public.email_contacts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.email_consent_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.email_executions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.email_contacts,public.email_consent_history,public.email_executions FROM PUBLIC,anon,authenticated;
GRANT SELECT ON public.email_contacts,public.email_consent_history,public.email_executions TO authenticated;
GRANT SELECT,INSERT,UPDATE,DELETE ON public.email_contacts,public.email_consent_history,public.email_executions TO service_role;
GRANT USAGE ON SEQUENCE public.email_consent_history_id_seq TO service_role;
CREATE POLICY email_contacts_read ON public.email_contacts FOR SELECT TO authenticated USING ((SELECT public.has_perm('email','view')));
CREATE POLICY email_consent_read ON public.email_consent_history FOR SELECT TO authenticated USING ((SELECT public.has_perm('email','view')));
CREATE POLICY email_execution_read ON public.email_executions FOR SELECT TO authenticated USING ((SELECT public.has_perm('email','view')));

CREATE FUNCTION public.record_email_consent(
 p_email text,p_scope text,p_event_id bigint,p_allowed boolean,p_evidence text
) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE contact uuid;
BEGIN
 IF NOT public.has_perm('email','edit') THEN
   RAISE EXCEPTION 'Permission denied: email.edit' USING ERRCODE='42501';
 END IF;
 IF p_event_id IS NOT NULL AND (
   NOT public.has_perm('events','view') OR NOT EXISTS (SELECT 1 FROM public.events WHERE id=p_event_id)
 ) THEN
   RAISE EXCEPTION 'Event unavailable.' USING ERRCODE='42501';
 END IF;

 -- Serialize concurrent changes for the same contact and retain every recorded decision.
 INSERT INTO public.email_contacts AS c(email) VALUES(lower(btrim(p_email)))
 ON CONFLICT (email) DO UPDATE SET email=EXCLUDED.email
 RETURNING c.id INTO contact;
 INSERT INTO public.email_consent_history(contact_id,scope,event_id,allowed,evidence,actor)
 VALUES (contact,p_scope,p_event_id,p_allowed,btrim(p_evidence),auth.uid());
 RETURN contact;
END $$;
REVOKE ALL ON FUNCTION public.record_email_consent(text,text,bigint,boolean,text) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.record_email_consent(text,text,bigint,boolean,text) TO authenticated;

-- Requires a positive decision for the requested scope. A global opt-out or provider
-- suppression takes precedence, including when the scoped opt-in was recorded later.
CREATE FUNCTION public.email_eligible_contacts(p_scope text,p_event_id bigint,p_after uuid,p_limit integer)
RETURNS TABLE (id uuid,email text,provider_subscriber_id text)
LANGUAGE sql STABLE SECURITY INVOKER SET search_path='' AS $$
 SELECT c.id,c.email,c.provider_subscriber_id
 FROM public.email_contacts c
 JOIN LATERAL (
   SELECT h.allowed FROM public.email_consent_history h
   WHERE h.contact_id=c.id AND h.scope=p_scope
     AND (h.event_id=p_event_id OR (h.event_id IS NULL AND p_event_id IS NULL))
   ORDER BY h.id DESC LIMIT 1
 ) scoped ON scoped.allowed
 LEFT JOIN LATERAL (
   SELECT h.allowed FROM public.email_consent_history h
   WHERE h.contact_id=c.id AND h.scope='all_promotions' AND h.event_id IS NULL
   ORDER BY h.id DESC LIMIT 1
 ) global_preference ON true
 WHERE (p_scope='digest' AND p_event_id IS NULL OR p_scope='event_invitations' AND p_event_id IS NOT NULL)
   AND (p_after IS NULL OR c.id>p_after)
   AND (c.provider_status IS NULL OR c.provider_status='active')
   AND global_preference.allowed IS DISTINCT FROM false
 ORDER BY c.id
 LIMIT greatest(0,least(p_limit,500));
$$;
REVOKE ALL ON FUNCTION public.email_eligible_contacts(text,bigint,uuid,integer) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.email_eligible_contacts(text,bigint,uuid,integer) TO service_role;

CREATE FUNCTION public.suppress_mailerlite_contact(p_email text,p_provider_id text,p_status text)
RETURNS void LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
 UPDATE public.email_contacts
 SET provider_status=p_status,provider_status_at=now()
 WHERE email=lower(btrim(p_email)) AND (provider_subscriber_id IS NULL OR provider_subscriber_id=p_provider_id)
   AND p_status IN ('unsubscribed','bounced','junk')
   AND provider_status IS DISTINCT FROM p_status
   AND (provider_status IS DISTINCT FROM 'unsubscribed' OR p_status='unsubscribed')
   AND (provider_status IS DISTINCT FROM 'junk' OR p_status='unsubscribed');
$$;
REVOKE ALL ON FUNCTION public.suppress_mailerlite_contact(text,text,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.suppress_mailerlite_contact(text,text,text) TO service_role;


COMMIT;
