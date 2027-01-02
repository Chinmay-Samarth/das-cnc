-- Repair active purchase invoices whose filename uses a double-letter register
-- series (e.g. AA01.jpg, AA12.pdf) after moving past Z99, but mistakenly got a
-- single-letter fallback serial (A01, A02, ...) or NULL when SERIAL_RE only
-- allowed a single leading letter.

WITH raw_names AS (
  SELECT
    id,
    created_at,
    register_serial,
    import_filename,
    COALESCE(
      NULLIF(BTRIM(REGEXP_REPLACE(COALESCE(import_filename, ''), '^.*[/\\]', '')), ''),
      NULLIF(
        BTRIM(
          REGEXP_REPLACE(
            REPLACE(
              REGEXP_REPLACE(SPLIT_PART(COALESCE(file_url, ''), '?', 1), '^.*/', ''),
              '%20',
              ' '
            ),
            '^[0-9]+_',
            ''
          )
        ),
        ''
      )
    ) AS orig_name
  FROM invoices
  WHERE COALESCE(LOWER(status), '') <> 'cancelled'
    AND COALESCE(LOWER(review_status), '') <> 'superseded'
),
parsed AS (
  SELECT
    id,
    created_at,
    register_serial,
    orig_name,
    UPPER(BTRIM(REGEXP_REPLACE(orig_name, '\.[^.]+$', ''))) AS target_serial
  FROM raw_names
  WHERE orig_name IS NOT NULL
    AND orig_name ~* '\.(pdf|jpe?g|jfif|png|gif|webp|bmp|tiff?)$'
),
candidates AS (
  SELECT
    p.id,
    p.orig_name,
    p.target_serial,
    ROW_NUMBER() OVER (
      PARTITION BY p.target_serial
      ORDER BY p.created_at ASC NULLS LAST, p.id ASC
    ) AS rn
  FROM parsed p
  WHERE p.target_serial ~ '^[A-Z]{2}[0-9]{2,}$'
    AND COALESCE(UPPER(BTRIM(p.register_serial)), '') <> p.target_serial
    AND NOT EXISTS (
      SELECT 1
      FROM invoices existing
      WHERE existing.id <> p.id
        AND UPPER(BTRIM(COALESCE(existing.register_serial, ''))) = p.target_serial
        AND COALESCE(LOWER(existing.status), '') <> 'cancelled'
        AND COALESCE(LOWER(existing.review_status), '') <> 'superseded'
    )
)
UPDATE invoices inv
SET
  register_serial = c.target_serial,
  import_filename = COALESCE(NULLIF(BTRIM(inv.import_filename), ''), c.orig_name)
FROM candidates c
WHERE inv.id = c.id
  AND c.rn = 1;
