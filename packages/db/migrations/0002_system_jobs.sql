-- 0002_system_jobs: helpers for background workers.
--
-- Note on the threat model: the application role can set app.org_ids itself, so RLS protects
-- against query bugs and missing filters, not against a fully compromised app process. These
-- functions therefore do not weaken isolation; they let system jobs enumerate scopes explicitly.

-- Every (group, organization) pair, for system jobs that must iterate tenants one at a time.
CREATE OR REPLACE FUNCTION all_org_scopes()
RETURNS TABLE (group_id uuid, organization_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT group_id, id FROM organizations ORDER BY created_at
$$;

-- Monthly partitions for raw_events, created ahead of time by the worker.
CREATE OR REPLACE FUNCTION ensure_raw_events_partition(p_month date)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  start_d date := date_trunc('month', p_month)::date;
  end_d date := (date_trunc('month', p_month) + interval '1 month')::date;
  part text := format('raw_events_%s', to_char(start_d, 'YYYY_MM'));
BEGIN
  IF to_regclass(part) IS NULL THEN
    EXECUTE format('CREATE TABLE %I PARTITION OF raw_events FOR VALUES FROM (%L) TO (%L)', part, start_d, end_d);
  END IF;
END $$;

REVOKE ALL ON FUNCTION all_org_scopes(), ensure_raw_events_partition(date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION all_org_scopes(), ensure_raw_events_partition(date) TO signal_app;
