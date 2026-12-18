-- 0012_businesses: managing businesses from the app.
--
--   * Company profile per business (CRM-style record: brand, website, industry, legal name and the
--     postal address that marketing email footers must carry, default sender details).
--   * Creating a business from the app (group admins only, enforced here as well as in the app).
--   * Archiving: an archived business stops sending and drops out of the business switcher, but
--     every row of its data stays. Businesses are never hard-deleted.
--   * Onboarding state, and redirects from old slugs so renamed businesses keep working links.
--
-- Follows the 0001 isolation model: organization_id on every business row, RLS forced.

CREATE OR REPLACE FUNCTION app_user_id() RETURNS uuid
LANGUAGE sql STABLE AS $$
  SELECT NULLIF(current_setting('app.user_id', true), '')::uuid
$$;

-- ───────────────────────── organizations ─────────────────────────
ALTER TABLE organizations
  ADD COLUMN created_by              uuid REFERENCES users(id),
  -- Archived: no sending, hidden from switchers, data kept. NULL = active.
  ADD COLUMN archived_at             timestamptz,
  ADD COLUMN archived_by             uuid REFERENCES users(id),
  -- Set once every onboarding checklist item is done (the checklist then leaves the business home).
  ADD COLUMN onboarding_completed_at timestamptz,
  -- "Review workflows" checklist item, ticked by the person or by any workflow change.
  ADD COLUMN workflows_reviewed_at   timestamptz,
  ADD CONSTRAINT organizations_archived_by_check CHECK (archived_by IS NULL OR archived_at IS NOT NULL),
  ADD CONSTRAINT organizations_name_check CHECK (length(btrim(name)) BETWEEN 1 AND 80),
  -- /b/all is the group view and /b/<slug>/businesses/new the wizard.
  ADD CONSTRAINT organizations_slug_reserved CHECK (slug NOT IN ('all', 'new', 'api', 'admin'));

-- Businesses that existed before this migration are already set up.
UPDATE organizations SET onboarding_completed_at = created_at, workflows_reviewed_at = created_at;

CREATE INDEX organizations_group_active_idx ON organizations (group_id) WHERE archived_at IS NULL;

-- ───────────────────────── company profile ─────────────────────────
-- One row per business (createBusiness() writes it). The business's default time zone lives in
-- deliverability_settings.timezone (0007), so send windows and the profile never disagree.
CREATE TABLE business_profiles (
  organization_id  uuid PRIMARY KEY REFERENCES organizations(id),
  -- Brand mark: an uploaded logo (served from /api/businesses/<id>/logo) or 1-3 initials.
  initials         text CHECK (initials ~ '^[A-Z0-9]{1,3}$'),
  logo             bytea CHECK (octet_length(logo) BETWEEN 1 AND 262144),
  logo_type        text CHECK (logo_type IN ('image/png', 'image/jpeg', 'image/webp', 'image/gif')),
  logo_updated_at  timestamptz,
  -- Company record
  website          text CHECK (length(website) <= 300 AND website ~* '^https?://[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:[0-9]{1,5})?(/[^\s]*)?$'),
  industry         text CHECK (length(industry) BETWEEN 1 AND 80),
  description      text CHECK (length(description) <= 2000),
  employee_range   text CHECK (employee_range IN ('1-10', '11-50', '51-200', '201-500', '501-1000', '1001-5000', '5000+')),
  founded_year     int CHECK (founded_year BETWEEN 1800 AND 2100),
  phone            text CHECK (phone ~ '^\+?[0-9 ()./-]{5,40}$'),
  linkedin_url     text CHECK (length(linkedin_url) <= 300 AND linkedin_url ~* '^https://([a-z]{2,3}\.)?linkedin\.com/'),
  currency         text NOT NULL DEFAULT 'GBP' CHECK (currency ~ '^[A-Z]{3}$'),
  country          text NOT NULL DEFAULT 'GB' CHECK (country ~ '^[A-Z]{2}$'),
  -- Legal identity and postal address (UK PECR / US CAN-SPAM: marketing email must identify the
  -- sender with a valid postal address; the worker adds it to every campaign footer).
  legal_name       text CHECK (length(legal_name) BETWEEN 1 AND 160),
  company_number   text CHECK (company_number ~ '^[A-Za-z0-9 -]{2,30}$'),
  address_line1    text CHECK (length(address_line1) BETWEEN 1 AND 120),
  address_line2    text CHECK (length(address_line2) BETWEEN 1 AND 120),
  city             text CHECK (length(city) BETWEEN 1 AND 80),
  region           text CHECK (length(region) BETWEEN 1 AND 80),
  postal_code      text CHECK (postal_code ~ '^[A-Za-z0-9 -]{2,12}$'),
  -- Sending defaults for new mailboxes and templates.
  sender_name      text CHECK (length(sender_name) BETWEEN 1 AND 80),
  reply_to         text CHECK (length(reply_to) <= 320 AND reply_to ~* '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
  signature        text CHECK (length(signature) <= 2000),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  updated_by       uuid REFERENCES users(id),
  CHECK ((logo IS NULL) = (logo_type IS NULL))
);
CREATE TRIGGER business_profiles_updated_at BEFORE UPDATE ON business_profiles
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

INSERT INTO business_profiles (organization_id, initials)
SELECT id, upper(left(regexp_replace(name, '[^A-Za-z0-9]', '', 'g'), 2)) FROM organizations
WHERE regexp_replace(name, '[^A-Za-z0-9]', '', 'g') <> ''
ON CONFLICT DO NOTHING;
INSERT INTO business_profiles (organization_id) SELECT id FROM organizations ON CONFLICT DO NOTHING;

-- ───────────────────────── slug redirects ─────────────────────────
-- When a business changes its slug, the old one keeps working (it redirects to the new one).
-- A slug held here belongs to that business until it takes the slug back; nobody else can claim it.
CREATE TABLE business_slug_redirects (
  old_slug         text PRIMARY KEY CHECK (old_slug ~ '^[a-z0-9][a-z0-9-]{1,40}$'),
  organization_id  uuid NOT NULL REFERENCES organizations(id),
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX business_slug_redirects_org_idx ON business_slug_redirects (organization_id);

CREATE OR REPLACE FUNCTION organizations_slug_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.slug = OLD.slug THEN
    RETURN NEW;
  END IF;
  IF EXISTS (SELECT 1 FROM business_slug_redirects r WHERE r.old_slug = NEW.slug AND r.organization_id <> NEW.id) THEN
    RAISE EXCEPTION 'slug % is reserved by another business', NEW.slug USING ERRCODE = '23505';
  END IF;
  DELETE FROM business_slug_redirects WHERE old_slug = NEW.slug;
  IF TG_OP = 'UPDATE' THEN
    INSERT INTO business_slug_redirects (old_slug, organization_id) VALUES (OLD.slug, NEW.id)
    ON CONFLICT (old_slug) DO UPDATE SET organization_id = EXCLUDED.organization_id, created_at = now();
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER organizations_slug_guard BEFORE INSERT OR UPDATE OF slug ON organizations
  FOR EACH ROW EXECUTE FUNCTION organizations_slug_guard();

-- Is a slug free (not a business, not an old slug of one)? Format is checked by the app and the
-- CHECK constraint. Slugs are global (they are the URL), so this looks across groups; it returns
-- only true/false.
CREATE OR REPLACE FUNCTION business_slug_available(p_slug text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT NOT EXISTS (SELECT 1 FROM organizations WHERE slug = lower(p_slug))
     AND NOT EXISTS (SELECT 1 FROM business_slug_redirects WHERE old_slug = lower(p_slug))
$$;

-- Old slug -> current slug, only for businesses in the user's own group.
CREATE OR REPLACE FUNCTION resolve_business_slug(p_user uuid, p_slug text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT o.slug FROM business_slug_redirects r
  JOIN organizations o ON o.id = r.organization_id
  JOIN users u ON u.group_id = o.group_id
  WHERE r.old_slug = p_slug AND u.id = p_user AND u.disabled_at IS NULL
$$;

-- ───────────────────────── switcher directory ─────────────────────────
-- Adds archived state and the brand mark. Still names/colours only: no business data.
DROP FUNCTION group_directory(uuid);
CREATE FUNCTION group_directory(p_user uuid)
RETURNS TABLE (id uuid, slug text, name text, color text, archived boolean, initials text, logo_version text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT o.id, o.slug, o.name, o.color, o.archived_at IS NOT NULL, p.initials,
         CASE WHEN p.logo IS NOT NULL THEN extract(epoch FROM p.logo_updated_at)::bigint::text END
  FROM organizations o
  JOIN users u ON u.group_id = o.group_id
  LEFT JOIN business_profiles p ON p.organization_id = o.id
  WHERE u.id = p_user AND u.disabled_at IS NULL
  ORDER BY o.name
$$;

-- Logos are shown in the switcher to everyone in the group (like name and colour).
CREATE OR REPLACE FUNCTION business_logo(p_user uuid, p_org uuid)
RETURNS TABLE (logo bytea, logo_type text, logo_updated_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT p.logo, p.logo_type, p.logo_updated_at
  FROM business_profiles p
  JOIN organizations o ON o.id = p.organization_id
  JOIN users u ON u.group_id = o.group_id
  WHERE p.organization_id = p_org AND u.id = p_user AND u.disabled_at IS NULL AND p.logo IS NOT NULL
$$;

-- ───────────────────────── creating businesses ─────────────────────────
-- The app may now insert organizations. Besides the usual scope check (the new id must be in
-- app.org_ids), a RESTRICTIVE policy requires the row to be in the actor's group and the actor
-- to be a group admin of that group. System jobs (no app.user_id: seeding, tests) may create too.
GRANT INSERT ON organizations TO signal_app;
CREATE POLICY org_create_guard ON organizations AS RESTRICTIVE FOR INSERT
  WITH CHECK (
    group_id = app_group_id()
    AND (app_user_id() IS NULL OR EXISTS (
      SELECT 1 FROM users u
      WHERE u.id = app_user_id() AND u.group_id = organizations.group_id
        AND u.group_role = 'group_admin' AND u.disabled_at IS NULL))
  );

-- ───────────────────────── system jobs ─────────────────────────
-- Businesses the worker should send for (archived ones are skipped; their data stays).
CREATE OR REPLACE FUNCTION business_is_archived(p_org uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT COALESCE((SELECT archived_at IS NOT NULL FROM organizations WHERE id = p_org), false)
$$;

-- ───────────────────────── grants & RLS ─────────────────────────
REVOKE ALL ON FUNCTION business_slug_available(text), resolve_business_slug(uuid, text), group_directory(uuid),
  business_logo(uuid, uuid), business_is_archived(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION business_slug_available(text), resolve_business_slug(uuid, text), group_directory(uuid),
  business_logo(uuid, uuid), business_is_archived(uuid) TO signal_app;

GRANT SELECT, INSERT, UPDATE ON business_profiles TO signal_app;          -- never deleted
GRANT SELECT, INSERT, DELETE ON business_slug_redirects TO signal_app;

-- RLS is enabled but not FORCED on these two (like organizations in 0001): the application role
-- is always restricted, while the SECURITY DEFINER lookups above (switcher directory, logo, slug
-- availability and redirects, owned by the migration owner) can read across businesses.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['business_profiles', 'business_slug_redirects'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (organization_id = ANY (app_org_ids())) '
      'WITH CHECK (organization_id = ANY (app_org_ids()))', t);
  END LOOP;
END $$;
