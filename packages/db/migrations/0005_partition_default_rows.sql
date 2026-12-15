-- Monthly raw_events partitions: if events for a month already landed in raw_events_default
-- (for example before the worker first ran, or demo data), PostgreSQL refuses to create that
-- month's partition. Move those rows into a new table and attach it as the partition instead.
-- Rows are moved unchanged, inside one transaction, so the evidence is preserved.
CREATE OR REPLACE FUNCTION ensure_raw_events_partition(p_month date)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  start_d date := date_trunc('month', p_month)::date;
  end_d date := (date_trunc('month', p_month) + interval '1 month')::date;
  part text := format('raw_events_%s', to_char(start_d, 'YYYY_MM'));
BEGIN
  IF to_regclass(part) IS NOT NULL THEN
    RETURN;
  END IF;
  -- Serialise with concurrent inserts into the default partition while rows are moved.
  LOCK TABLE raw_events_default IN SHARE ROW EXCLUSIVE MODE;
  IF NOT EXISTS (SELECT 1 FROM raw_events_default WHERE occurred_at >= start_d AND occurred_at < end_d) THEN
    EXECUTE format('CREATE TABLE %I PARTITION OF raw_events FOR VALUES FROM (%L) TO (%L)', part, start_d, end_d);
    RETURN;
  END IF;
  EXECUTE format('CREATE TABLE %I (LIKE raw_events INCLUDING DEFAULTS INCLUDING CONSTRAINTS)', part);
  EXECUTE format(
    'WITH moved AS (DELETE FROM raw_events_default WHERE occurred_at >= %L AND occurred_at < %L RETURNING *)
     INSERT INTO %I SELECT * FROM moved', start_d, end_d, part);
  EXECUTE format('ALTER TABLE raw_events ATTACH PARTITION %I FOR VALUES FROM (%L) TO (%L)', part, start_d, end_d);
END $$;

REVOKE ALL ON FUNCTION ensure_raw_events_partition(date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ensure_raw_events_partition(date) TO signal_app;
