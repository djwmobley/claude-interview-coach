-- 033: company_site apply target (PR A of A/B/C).
--
-- A model fills any employer application, so an unrecognized careers site is a valid apply target, not a
-- dropped listing. company_site joins the closed ats vocabularies: ic_job_applications.ats_type (012), the
-- assisted breaker and lease tables (019), and the one-in-flight-per-assisted-ATS unique index (019).
-- 012 and 019 re-run on startup with IF NOT EXISTS guards, so their original lists stay as written; this
-- file replaces the constraints and the index by name afterwards (033 runs after both).
--
-- Pure idempotent DDL, safe on every startup. Registered in bin/migrate.js MIGRATIONS, src/core/schema.js
-- AUX_MIGRATIONS and bin/bootstrap-test-db.js MIGRATIONS per the sql/011-032 precedent.

BEGIN;

ALTER TABLE ic_job_applications DROP CONSTRAINT IF EXISTS ic_job_applications_ats_type_check;
ALTER TABLE ic_job_applications ADD CONSTRAINT ic_job_applications_ats_type_check
  CHECK (ats_type IN ('greenhouse', 'lever', 'workday', 'dayforce', 'indeed_easy', 'linkedin_easy', 'icims', 'smartrecruiters', 'company_site', 'unknown'));

ALTER TABLE ic_easy_apply_breaker DROP CONSTRAINT IF EXISTS ic_easy_apply_breaker_ats_check;
ALTER TABLE ic_easy_apply_breaker ADD CONSTRAINT ic_easy_apply_breaker_ats_check CHECK (ats IN ('linkedin_easy', 'workday', 'company_site'));

ALTER TABLE ic_easy_apply_leases DROP CONSTRAINT IF EXISTS ic_easy_apply_leases_ats_check;
ALTER TABLE ic_easy_apply_leases ADD CONSTRAINT ic_easy_apply_leases_ats_check CHECK (ats IN ('linkedin_easy', 'workday', 'company_site'));

DROP INDEX IF EXISTS ic_job_applications_assisted_inflight_uq;
CREATE UNIQUE INDEX ic_job_applications_assisted_inflight_uq
  ON ic_job_applications (ats_type)
  WHERE ats_type IN ('linkedin_easy', 'workday', 'company_site')
    AND (state = 'submitting' OR (state = 'needs_human' AND pending_question->>'kind' = 'awaiting_submit'));

COMMIT;
