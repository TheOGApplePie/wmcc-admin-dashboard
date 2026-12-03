BEGIN;
CREATE OR REPLACE FUNCTION public.valid_social_platform_defaults(value jsonb) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE SET search_path=public AS $$
DECLARE platform text; content jsonb;
BEGIN
  IF jsonb_typeof(value) IS DISTINCT FROM 'object' THEN RETURN false; END IF;
  FOR platform,content IN SELECT * FROM jsonb_each(value) LOOP
    IF platform NOT IN ('instagram','whatsapp','tiktok','instagram_feed','instagram_story','instagram_reel','tiktok_reel') OR jsonb_typeof(content) IS DISTINCT FROM 'object'
      OR NOT (content ?& ARRAY['message','poster']) OR (content - 'message' - 'poster')<>'{}'::jsonb
      OR jsonb_typeof(content->'message') IS DISTINCT FROM 'string' OR length(content->>'message')>2200 THEN RETURN false; END IF;
    IF content->'poster'<>'null'::jsonb AND (
      jsonb_typeof(content->'poster') IS DISTINCT FROM 'object'
      OR NOT ((content->'poster') ?& ARRAY['url','alt_text'])
      OR ((content->'poster') - 'url' - 'alt_text')<>'{}'::jsonb
      OR jsonb_typeof(content->'poster'->'url') IS DISTINCT FROM 'string'
      OR (content->'poster'->>'url') !~ '^https://[^/]+'
      OR jsonb_typeof(content->'poster'->'alt_text') IS DISTINCT FROM 'string'
      OR length(content->'poster'->>'alt_text')>1000) THEN RETURN false; END IF;
  END LOOP;
  RETURN true;
END $$;
COMMIT;
