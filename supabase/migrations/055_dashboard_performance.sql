-- Dashboard authorization, announcement freshness, and Event Library reads.

BEGIN;

SET LOCAL lock_timeout = '5s';

CREATE SCHEMA wmcc_authz;

REVOKE ALL ON SCHEMA wmcc_authz FROM PUBLIC;
GRANT USAGE ON SCHEMA wmcc_authz TO authenticated;

CREATE FUNCTION wmcc_authz.evaluate_permission(
  v_role public.member_role, v_status public.member_status, v_overrides jsonb,
  p_module text, p_action text
)
RETURNS BOOLEAN LANGUAGE plpgsql IMMUTABLE SET search_path = '' AS $$
DECLARE
  v_key TEXT := p_module || '.' || p_action;
  v_preset BOOLEAN;
BEGIN
  -- Older RPCs and RLS policies resolve to the same canonical permission.
  IF p_module='social' AND p_action IN ('schedule','send','review','override') THEN v_key:='social.publish'; END IF;
  IF v_status IS DISTINCT FROM 'active' THEN RETURN FALSE; END IF;
  IF v_role = 'board' THEN RETURN TRUE; END IF;
  v_preset := CASE v_role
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
REVOKE ALL ON FUNCTION wmcc_authz.evaluate_permission(public.member_role,public.member_status,jsonb,text,text) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.has_permission_for_user(p_user_id uuid, p_module text, p_action text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT CASE WHEN p.id IS NULL THEN false ELSE
    wmcc_authz.evaluate_permission(p.role, p.status, p.permission_overrides, p_module, p_action) END
  FROM (VALUES (p_user_id)) AS requested(id)
  LEFT JOIN public.profiles p ON p.id = requested.id
$$;
REVOKE ALL ON FUNCTION public.has_permission_for_user(uuid,text,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.has_permission_for_user(uuid,text,text) TO service_role;

CREATE OR REPLACE FUNCTION public.get_my_access()
RETURNS JSONB
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_profile public.profiles%ROWTYPE;
  v_permissions JSONB;
BEGIN
  SELECT * INTO v_profile
    FROM public.profiles
   WHERE id = auth.uid();

  IF NOT FOUND THEN
    RETURN jsonb_build_object('profile', NULL, 'permissions', '{}'::JSONB);
  END IF;

  SELECT COALESCE(
    jsonb_object_agg(permission_key, wmcc_authz.evaluate_permission(
      v_profile.role, v_profile.status, v_profile.permission_overrides, module_key, action_key
    )),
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
      WHEN v_profile.status = 'active'::public.member_status THEN v_permissions
      ELSE '{}'::JSONB
    END
  );
END;
$$;

-- Only checks the current viewer. Keep this policy helper outside the API schema.
CREATE FUNCTION wmcc_authz.has_any_permission(VARIADIC permission_keys text[])
RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  viewer record;
  permission_key text;
  allowed boolean;
  result boolean := false;
BEGIN
  SELECT role, status, permission_overrides INTO viewer FROM public.profiles WHERE id = auth.uid();
  IF NOT FOUND THEN RETURN false; END IF;

  FOREACH permission_key IN ARRAY permission_keys LOOP
    allowed := wmcc_authz.evaluate_permission(viewer.role, viewer.status, viewer.permission_overrides,
      split_part(permission_key, '.', 1), split_part(permission_key, '.', 2));
    IF allowed THEN RETURN true; END IF;
    result := result OR allowed;
  END LOOP;
  RETURN result;
END;
$$;
REVOKE ALL ON FUNCTION wmcc_authz.has_any_permission(text[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION wmcc_authz.has_any_permission(text[]) TO authenticated;

ALTER POLICY announcement_history_staff_read ON public.announcement_history
  USING ((SELECT public.has_perm('announcements', 'view')));
ALTER POLICY announcements_permission_delete ON public.announcements
  USING ((SELECT public.has_perm('announcements', 'delete')));
ALTER POLICY announcements_permission_insert ON public.announcements
  WITH CHECK ((SELECT public.has_perm('announcements', 'edit')));
ALTER POLICY announcements_permission_update ON public.announcements
  USING ((SELECT public.has_perm('announcements', 'edit')))
  WITH CHECK ((SELECT public.has_perm('announcements', 'edit')));
ALTER POLICY announcements_publisher_update ON public.announcements
  USING ((SELECT public.has_perm('announcements', 'publish')))
  WITH CHECK ((SELECT public.has_perm('announcements', 'publish')));
ALTER POLICY announcements_staff_select ON public.announcements
  USING ((SELECT wmcc_authz.has_any_permission('announcements.view', 'announcements.edit')));
ALTER POLICY feedback_permission_select ON public."community-feedback"
  USING ((SELECT public.has_perm('feedback', 'view')));
ALTER POLICY email_campaigns_read ON public.email_campaigns
  USING ((SELECT public.has_perm('email', 'view')));
ALTER POLICY email_history_read ON public.email_communication_history
  USING ((SELECT public.has_perm('email', 'view')));
ALTER POLICY email_communications_read ON public.email_communications
  USING ((SELECT public.has_perm('email', 'view')));
ALTER POLICY email_templates_read ON public.email_templates
  USING ((SELECT public.has_perm('email', 'view')));
ALTER POLICY schedule_exceptions_read ON public.event_schedule_exceptions
  USING (EXISTS (SELECT 1 FROM public.events e WHERE e.id = event_schedule_exceptions.event_id)
    AND (SELECT wmcc_authz.has_any_permission('events.view', 'events.edit')));
ALTER POLICY events_permission_delete ON public.events
  USING ((SELECT public.has_perm('events', 'delete')));
ALTER POLICY events_permission_insert ON public.events
  WITH CHECK ((SELECT public.has_perm('events', 'edit')));
ALTER POLICY events_permission_update ON public.events
  USING ((SELECT public.has_perm('events', 'edit')))
  WITH CHECK ((SELECT public.has_perm('events', 'edit')));
ALTER POLICY events_staff_select ON public.events
  USING ((SELECT wmcc_authz.has_any_permission(
    'events.view', 'events.edit', 'events.publish', 'events.delete', 'social.view', 'social.edit'
  )));
ALTER POLICY "Users can update own notifications" ON public.notifications
  USING (((SELECT auth.uid()) = user_id));
ALTER POLICY "Users can view own notifications" ON public.notifications
  USING (((SELECT auth.uid()) = user_id));
ALTER POLICY profiles_delete ON public.profiles
  USING (((id <> (SELECT auth.uid())) AND (SELECT public.has_perm('users', 'delete'))));
ALTER POLICY profiles_insert ON public.profiles
  WITH CHECK ((SELECT public.has_perm('users', 'manage')));
ALTER POLICY profiles_select ON public.profiles
  USING (((id = (SELECT auth.uid())) OR (SELECT public.has_perm('users', 'view'))));
ALTER POLICY profiles_update ON public.profiles
  USING (((id = (SELECT auth.uid())) OR (SELECT public.has_perm('users', 'manage')) OR (SELECT public.has_perm('users', 'delete'))))
  WITH CHECK (((id = (SELECT auth.uid())) OR (SELECT public.has_perm('users', 'manage')) OR (SELECT public.has_perm('users', 'delete'))));
ALTER POLICY recurrence_permission_delete ON public.recurrence_rule
  USING ((SELECT public.has_perm('events', 'delete')));
ALTER POLICY recurrence_permission_insert ON public.recurrence_rule
  WITH CHECK ((SELECT public.has_perm('events', 'edit')));
ALTER POLICY recurrence_permission_update ON public.recurrence_rule
  USING ((SELECT wmcc_authz.has_any_permission('events.edit', 'events.delete')))
  WITH CHECK ((SELECT wmcc_authz.has_any_permission('events.edit', 'events.delete')));
ALTER POLICY registration_availability_staff_read ON public.registration_availability
  USING ((SELECT public.has_perm('events', 'view')));
ALTER POLICY social_campaigns_delete ON public.social_campaigns
  USING ((SELECT public.has_perm('social', 'delete')));
ALTER POLICY social_campaigns_insert ON public.social_campaigns
  WITH CHECK (((created_by = (SELECT auth.uid())) AND (SELECT public.has_perm('social', 'edit'))));
ALTER POLICY social_campaigns_select ON public.social_campaigns
  USING ((SELECT public.has_perm('social', 'view')));
ALTER POLICY social_campaigns_update ON public.social_campaigns
  USING ((SELECT public.has_perm('social', 'edit')))
  WITH CHECK ((SELECT public.has_perm('social', 'edit')));
ALTER POLICY social_posts_read ON public.social_posts
  USING ((SELECT public.has_perm('social', 'view')));
ALTER POLICY whatsapp_account_self ON public.whatsapp_accounts
  USING ((user_id = (SELECT auth.uid())));

-- A compact token for staff polling. Derived time flags detect publication and expiry
-- without a write. The projection contains only version and ordering information.
CREATE FUNCTION public.announcement_refresh_token() RETURNS text
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = '' AS $$
DECLARE token text;
BEGIN
  IF public.has_perm('announcements', 'view') IS DISTINCT FROM TRUE THEN
    RAISE EXCEPTION 'Permission denied: announcements.view' USING ERRCODE = '42501';
  END IF;
  SELECT md5(coalesce(jsonb_agg(jsonb_build_array(id, revision, display_order,
    publish_at IS NULL OR publish_at <= now(), expires_at <= now()) ORDER BY id)::text, '[]'))
    INTO token FROM public.announcements;
  RETURN token;
END;
$$;
REVOKE ALL ON FUNCTION public.announcement_refresh_token() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.announcement_refresh_token() TO authenticated;

-- Keep cursor validation, the event page and its schedule projection in one MVCC snapshot.
CREATE FUNCTION public.event_library_date_page(
  p_sort text, p_query text, p_status text, p_after_id bigint DEFAULT NULL,
  p_after_at timestamptz DEFAULT NULL, p_snapshot text DEFAULT NULL
) RETURNS TABLE(total bigint, events jsonb, schedules jsonb, snapshot text, has_more boolean)
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  IF public.has_perm('events','view') IS DISTINCT FROM TRUE THEN
    RAISE EXCEPTION 'Permission denied: events.view' USING ERRCODE = '42501';
  END IF;
  IF p_sort IS NULL OR p_sort NOT IN ('created_at','updated_at') OR p_query IS NULL
    OR length(p_query) > 100 OR p_status IS NULL OR p_status NOT IN ('','draft','published','archived')
    OR (p_after_id IS NULL) <> (p_snapshot IS NULL) OR (p_after_id IS NULL AND p_after_at IS NOT NULL)
  THEN RAISE EXCEPTION 'Invalid event library page' USING ERRCODE = '22023'; END IF;

  RETURN QUERY WITH filtered AS MATERIALIZED (
    SELECT e.id, e.title, e.publication_status, e.poster_url, e.poster_alt,
      e.created_at, e.updated_at, e.version,
      CASE p_sort WHEN 'created_at' THEN e.created_at ELSE e.updated_at END AS sort_at
    FROM public.events e
    WHERE (p_query = '' OR e.title ILIKE '%' || p_query || '%')
      AND (p_status = '' OR e.publication_status = p_status)
  ), related AS MATERIALIZED (
    SELECT s.id, s.event_id, s.start_at, s.end_at, s.time_zone, s.cancelled,
      CASE WHEN r.id IS NOT NULL THEN jsonb_build_object(
        'frequency', r.frequency, 'interval', r.interval, 'by_weekdays', r.by_weekdays,
        'by_month_day', r.by_month_day, 'by_set_position', r.by_set_position,
        'until', r.until, 'count', r.count, 'exdates', r.exdates) END AS recurrence_rule
    FROM filtered f JOIN public.event_schedules s ON s.event_id = f.id
    LEFT JOIN public.recurrence_rule r ON r.id = s.recurrence_rule_id
  ), fingerprint AS (
    SELECT count(*) AS amount, encode(sha256(convert_to(
      coalesce(jsonb_agg(to_jsonb(f) ORDER BY f.id)::text,'[]') ||
      coalesce((SELECT jsonb_agg(to_jsonb(r) ORDER BY r.id)::text FROM related r),'[]'),
      'UTF8')), 'hex') AS token FROM filtered f
  ), candidates AS MATERIALIZED (
    SELECT f.* FROM filtered f CROSS JOIN fingerprint fp
    WHERE (p_snapshot IS NULL OR p_snapshot = fp.token)
      AND (p_after_id IS NULL OR EXISTS (
        SELECT 1 FROM filtered anchor WHERE anchor.id = p_after_id AND anchor.sort_at IS NOT DISTINCT FROM p_after_at
      ))
      AND (p_after_id IS NULL
        OR (p_after_at IS NOT NULL AND (f.sort_at < p_after_at OR f.sort_at IS NULL))
        OR (f.sort_at IS NOT DISTINCT FROM p_after_at AND f.id > p_after_id))
    ORDER BY f.sort_at DESC NULLS LAST, f.id
    LIMIT 31
  ), page AS MATERIALIZED (
    SELECT * FROM candidates c ORDER BY c.sort_at DESC NULLS LAST, c.id LIMIT 30
  )
  SELECT fp.amount,
    coalesce((SELECT jsonb_agg(to_jsonb(p) - 'sort_at' ORDER BY p.sort_at DESC NULLS LAST, p.id) FROM page p), '[]'),
    coalesce((SELECT jsonb_agg(to_jsonb(r) ORDER BY r.id) FROM related r JOIN page p ON p.id = r.event_id), '[]'),
    fp.token, (SELECT count(*) > 30 FROM candidates)
  FROM fingerprint fp;
END;
$$;
REVOKE ALL ON FUNCTION public.event_library_date_page(text,text,text,bigint,timestamptz,text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.event_library_date_page(text,text,text,bigint,timestamptz,text) TO authenticated;

COMMIT;
