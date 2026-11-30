-- Serve current accepted submissions without a shared snapshot across requests.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER POLICY event_registrations_staff_read ON public.event_registrations
  USING ((SELECT public.has_perm('events', 'view')));

CREATE OR REPLACE FUNCTION public.event_registration_table(
  p_event_id bigint, p_page integer DEFAULT 1, p_page_size integer DEFAULT 25,
  p_column_page integer DEFAULT 1, p_column_page_size integer DEFAULT 10,
  p_snapshot text DEFAULT NULL
) RETURNS TABLE(total bigint, registrations jsonb, column_total bigint, columns jsonb, snapshot text)
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path=public AS $$
BEGIN
  IF public.has_perm('events','view') IS DISTINCT FROM TRUE THEN RAISE EXCEPTION 'Permission denied: events.view' USING ERRCODE='42501'; END IF;
  IF p_event_id IS NULL OR p_event_id <= 0 OR p_page IS NULL OR p_page NOT BETWEEN 1 AND 1000000
    OR p_page_size IS NULL OR p_page_size NOT BETWEEN 1 AND 100
    OR p_column_page IS NULL OR p_column_page NOT BETWEEN 1 AND 1000000
    OR p_column_page_size IS NULL OR p_column_page_size NOT BETWEEN 1 AND 50 THEN
    RAISE EXCEPTION 'Invalid registration table page.' USING ERRCODE='22023';
  END IF;
  -- Keep the legacy argument and output column for deployed clients.
  RETURN QUERY WITH labels AS MATERIALIZED (
    SELECT DISTINCT key COLLATE "C" AS label FROM public.event_registrations r
    CROSS JOIN LATERAL jsonb_object_keys(r.form_data) AS fields(key) WHERE r.event_id=p_event_id
  ), page_rows AS (
    SELECT r.id, r.form_data FROM public.event_registrations r WHERE r.event_id=p_event_id
    ORDER BY r.id LIMIT p_page_size OFFSET (p_page::bigint-1)*p_page_size
  ), page_columns AS (
    SELECT label FROM labels ORDER BY label LIMIT p_column_page_size OFFSET (p_column_page::bigint-1)*p_column_page_size
  ) SELECT (SELECT count(*) FROM public.event_registrations r WHERE r.event_id=p_event_id),
    COALESCE((SELECT jsonb_agg(form_data ORDER BY id) FROM page_rows),'[]'::jsonb),
    (SELECT count(*) FROM labels),
    COALESCE((SELECT jsonb_agg(label ORDER BY label) FROM page_columns),'[]'::jsonb), ''::text;
END $$;

COMMIT;
