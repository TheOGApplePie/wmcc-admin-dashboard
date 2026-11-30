-- Roll back 055 after reverting the broader app release. Migration 054 remains active.

BEGIN;

SET LOCAL search_path = public, pg_catalog;

CREATE OR REPLACE FUNCTION has_permission_for_user(p_user_id uuid, p_module TEXT, p_action TEXT)
RETURNS BOOLEAN LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_role member_role;
  v_status member_status;
  v_overrides JSONB;
  v_key TEXT := p_module || '.' || p_action;
  v_preset BOOLEAN;
BEGIN
  -- Older RPCs and RLS policies resolve to the same canonical permission.
  IF p_module='social' AND p_action IN ('schedule','send','review','override') THEN v_key:='social.publish'; END IF;
  SELECT role, status, permission_overrides INTO v_role, v_status, v_overrides
    FROM profiles WHERE id = p_user_id;
  IF NOT FOUND OR v_status <> 'active' THEN RETURN FALSE; END IF;
  IF v_role::TEXT = 'board' THEN RETURN TRUE; END IF;
  v_preset := CASE v_role::TEXT
    WHEN 'management' THEN v_key IN (
      'announcements.view', 'announcements.edit', 'announcements.publish', 'announcements.delete',
      'events.view', 'events.edit', 'events.publish', 'events.delete',
      'social.view', 'social.edit', 'social.publish', 'social.delete',
      'email.view', 'email.edit', 'email.approve',
      'feedback.view', 'feedback.respond', 'users.view'
    )
    WHEN 'general' THEN v_key IN (
      'announcements.view', 'announcements.edit', 'events.view', 'events.edit',
      'social.view', 'social.edit', 'email.view', 'email.edit', 'feedback.view'
    )
    ELSE FALSE
  END;
  IF v_overrides ? v_key THEN RETURN (v_overrides ->> v_key)::BOOLEAN; END IF;
  RETURN COALESCE(v_preset, FALSE);
END;
$$;

REVOKE ALL ON FUNCTION has_permission_for_user(uuid,text,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION has_permission_for_user(uuid,text,text) TO service_role;
CREATE OR REPLACE FUNCTION has_perm(p_module text,p_action text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public AS $$
 SELECT has_permission_for_user(auth.uid(),p_module,p_action)
$$;

CREATE OR REPLACE FUNCTION get_my_access()
RETURNS JSONB
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_profile profiles%ROWTYPE;
  v_permissions JSONB;
BEGIN
  SELECT * INTO v_profile
    FROM profiles
   WHERE id = auth.uid();

  IF NOT FOUND THEN
    RETURN jsonb_build_object('profile', NULL, 'permissions', '{}'::JSONB);
  END IF;

  SELECT COALESCE(
    jsonb_object_agg(permission_key, has_perm(module_key, action_key)),
    '{}'::JSONB
  ) INTO v_permissions
  FROM (VALUES
    ('announcements.view', 'announcements', 'view'),
    ('announcements.edit', 'announcements', 'edit'),
    ('announcements.publish', 'announcements', 'publish'),
    ('announcements.delete', 'announcements', 'delete'),
    ('events.view', 'events', 'view'),
    ('events.edit', 'events', 'edit'),
    ('events.publish', 'events', 'publish'),
    ('events.delete', 'events', 'delete'),
    ('social.view', 'social', 'view'),
    ('social.edit', 'social', 'edit'),
    ('social.publish', 'social', 'publish'),
    ('social.delete', 'social', 'delete'),
    ('email.view', 'email', 'view'),
    ('email.edit', 'email', 'edit'),
    ('email.approve', 'email', 'approve'),
    ('feedback.view', 'feedback', 'view'),
    ('feedback.respond', 'feedback', 'respond'),
    ('users.view', 'users', 'view'),
    ('users.manage', 'users', 'manage'),
    ('users.delete', 'users', 'delete'),
    ('integrations.manage', 'integrations', 'manage')
  ) AS permission_list(permission_key, module_key, action_key);

  RETURN jsonb_build_object(
    'profile', jsonb_build_object(
      'id', v_profile.id,
      'displayName', v_profile.display_name,
      'role', v_profile.role,
      'status', v_profile.status
    ),
    'permissions', CASE
      WHEN v_profile.status = 'active'::member_status THEN v_permissions
      ELSE '{}'::JSONB
    END
  );
END;
$$;

REVOKE ALL ON FUNCTION get_my_access() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION get_my_access() TO authenticated;
ALTER POLICY announcement_history_staff_read ON public.announcement_history
  USING (public.has_perm('announcements'::text, 'view'::text));
ALTER POLICY announcements_permission_delete ON public.announcements
  USING (public.has_perm('announcements'::text, 'delete'::text));
ALTER POLICY announcements_permission_insert ON public.announcements
  WITH CHECK (public.has_perm('announcements'::text, 'edit'::text));
ALTER POLICY announcements_permission_update ON public.announcements
  USING (public.has_perm('announcements'::text, 'edit'::text))
  WITH CHECK (public.has_perm('announcements'::text, 'edit'::text));
ALTER POLICY announcements_publisher_update ON public.announcements
  USING (public.has_perm('announcements'::text, 'publish'::text))
  WITH CHECK (public.has_perm('announcements'::text, 'publish'::text));
ALTER POLICY announcements_staff_select ON public.announcements
  USING ((public.has_perm('announcements'::text, 'view'::text) OR public.has_perm('announcements'::text, 'edit'::text)));
ALTER POLICY feedback_permission_select ON public."community-feedback"
  USING (public.has_perm('feedback'::text, 'view'::text));
ALTER POLICY email_campaigns_read ON public.email_campaigns
  USING (public.has_perm('email'::text, 'view'::text));
ALTER POLICY email_history_read ON public.email_communication_history
  USING (public.has_perm('email'::text, 'view'::text));
ALTER POLICY email_communications_read ON public.email_communications
  USING (public.has_perm('email'::text, 'view'::text));
ALTER POLICY email_templates_read ON public.email_templates
  USING (public.has_perm('email'::text, 'view'::text));
ALTER POLICY schedule_exceptions_read ON public.event_schedule_exceptions
  USING (((EXISTS ( SELECT 1
   FROM public.events e
  WHERE (e.id = event_schedule_exceptions.event_id))) AND (public.has_perm('events'::text, 'view'::text) OR public.has_perm('events'::text, 'edit'::text))));
ALTER POLICY events_permission_delete ON public.events
  USING (public.has_perm('events'::text, 'delete'::text));
ALTER POLICY events_permission_insert ON public.events
  WITH CHECK (public.has_perm('events'::text, 'edit'::text));
ALTER POLICY events_permission_update ON public.events
  USING (public.has_perm('events'::text, 'edit'::text))
  WITH CHECK (public.has_perm('events'::text, 'edit'::text));
ALTER POLICY events_staff_select ON public.events
  USING ((public.has_perm('events'::text, 'view'::text) OR public.has_perm('events'::text, 'edit'::text) OR public.has_perm('events'::text, 'publish'::text) OR public.has_perm('events'::text, 'delete'::text) OR public.has_perm('social'::text, 'view'::text) OR public.has_perm('social'::text, 'edit'::text)));
ALTER POLICY "Users can update own notifications" ON public.notifications
  USING ((auth.uid() = user_id));
ALTER POLICY "Users can view own notifications" ON public.notifications
  USING ((auth.uid() = user_id));
ALTER POLICY profiles_delete ON public.profiles
  USING (((id <> auth.uid()) AND public.has_perm('users'::text, 'delete'::text)));
ALTER POLICY profiles_insert ON public.profiles
  WITH CHECK (public.has_perm('users'::text, 'manage'::text));
ALTER POLICY profiles_select ON public.profiles
  USING (((id = auth.uid()) OR public.has_perm('users'::text, 'view'::text)));
ALTER POLICY profiles_update ON public.profiles
  USING (((id = auth.uid()) OR public.has_perm('users'::text, 'manage'::text) OR public.has_perm('users'::text, 'delete'::text)))
  WITH CHECK (((id = auth.uid()) OR public.has_perm('users'::text, 'manage'::text) OR public.has_perm('users'::text, 'delete'::text)));
ALTER POLICY recurrence_permission_delete ON public.recurrence_rule
  USING (public.has_perm('events'::text, 'delete'::text));
ALTER POLICY recurrence_permission_insert ON public.recurrence_rule
  WITH CHECK (public.has_perm('events'::text, 'edit'::text));
ALTER POLICY recurrence_permission_update ON public.recurrence_rule
  USING ((public.has_perm('events'::text, 'edit'::text) OR public.has_perm('events'::text, 'delete'::text)))
  WITH CHECK ((public.has_perm('events'::text, 'edit'::text) OR public.has_perm('events'::text, 'delete'::text)));
ALTER POLICY registration_availability_staff_read ON public.registration_availability
  USING (public.has_perm('events'::text, 'view'::text));
ALTER POLICY social_campaigns_delete ON public.social_campaigns
  USING (public.has_perm('social'::text, 'delete'::text));
ALTER POLICY social_campaigns_insert ON public.social_campaigns
  WITH CHECK (((created_by = auth.uid()) AND public.has_perm('social'::text, 'edit'::text)));
ALTER POLICY social_campaigns_select ON public.social_campaigns
  USING (public.has_perm('social'::text, 'view'::text));
ALTER POLICY social_campaigns_update ON public.social_campaigns
  USING (public.has_perm('social'::text, 'edit'::text))
  WITH CHECK (public.has_perm('social'::text, 'edit'::text));
ALTER POLICY social_posts_read ON public.social_posts
  USING (public.has_perm('social'::text, 'view'::text));
ALTER POLICY whatsapp_account_self ON public.whatsapp_accounts
  USING ((user_id = auth.uid()));

DROP FUNCTION wmcc_authz.has_any_permission(text[]);

DROP FUNCTION wmcc_authz.evaluate_permission(public.member_role,public.member_status,jsonb,text,text);

DROP SCHEMA wmcc_authz;

DROP FUNCTION public.announcement_refresh_token();
DROP FUNCTION public.event_library_date_page(text,text,text,bigint,timestamptz,text);

COMMIT;
