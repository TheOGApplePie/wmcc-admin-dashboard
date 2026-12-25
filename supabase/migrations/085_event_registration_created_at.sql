BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE public.event_registrations ADD COLUMN created_at timestamptz;
ALTER TABLE public.event_registrations ALTER COLUMN created_at SET DEFAULT now();

CREATE FUNCTION public.event_registrations_by_date(
  p_event_id bigint, p_page integer, p_from timestamptz, p_to timestamptz
) RETURNS TABLE(total bigint, registrations jsonb, columns jsonb)
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path='' AS $$
BEGIN
  IF public.has_perm('events','view') IS DISTINCT FROM TRUE THEN
    RAISE EXCEPTION 'Permission denied: events.view' USING ERRCODE='42501';
  END IF;
  IF p_event_id IS NULL OR p_event_id <= 0 OR p_page IS NULL OR p_page NOT BETWEEN 1 AND 1000000
    OR (p_from IS NULL) <> (p_to IS NULL) OR p_from > p_to THEN
    RAISE EXCEPTION 'Invalid registration range or page.' USING ERRCODE='22023';
  END IF;

  RETURN QUERY WITH RECURSIVE matching AS MATERIALIZED (
    SELECT r.id, r.created_at, r.form_data FROM public.event_registrations r
    WHERE r.event_id = p_event_id AND
      (p_from IS NULL OR r.created_at BETWEEN p_from AND p_to)
  ), fields(path, value) AS (
    SELECT ARRAY[f.key], f.value FROM matching r
    CROSS JOIN LATERAL jsonb_each(r.form_data) f
    UNION ALL
    SELECT parent.path || f.key, f.value FROM fields parent
    CROSS JOIN LATERAL jsonb_each(
      CASE WHEN jsonb_typeof(parent.value) = 'object' THEN parent.value ELSE '{}'::jsonb END
    ) f
  ), paths AS (
    SELECT DISTINCT path COLLATE "C" AS path FROM fields
    WHERE jsonb_typeof(value) <> 'object' OR value = '{}'::jsonb
  ), page_rows AS (
    SELECT * FROM matching ORDER BY created_at DESC NULLS LAST, id DESC
    LIMIT 25 OFFSET (p_page::bigint-1)*25
  )
  SELECT (SELECT count(*) FROM matching),
    COALESCE((SELECT jsonb_agg(jsonb_build_object('id', id::text, 'created_at', created_at, 'form_data', form_data)
      ORDER BY created_at DESC NULLS LAST, id DESC) FROM page_rows), '[]'::jsonb),
    COALESCE((SELECT jsonb_agg(path ORDER BY path) FROM paths), '[]'::jsonb);
END $$;

REVOKE ALL ON FUNCTION public.event_registrations_by_date(bigint,integer,timestamptz,timestamptz) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.event_registrations_by_date(bigint,integer,timestamptz,timestamptz) TO authenticated;
COMMIT;
