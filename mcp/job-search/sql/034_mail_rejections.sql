-- 034: Auto-recorded Gmail rejections (2026-12-05).
--
-- The confirm job now marks a matched rejection mail's listing lost and reports every rejection outcome. The
-- ledger gains the listing it acted on and the subject and From display name it saw, so the morning report can
-- list them without re-reading Gmail.
--
-- One-time reprocess: the old rules dropped hand-applied rejections as no_match, and called some rejections
-- unknown. The first run of this migration (listing_id column absent) deletes those ledger rows so the new
-- rules read the mail once more. Later runs find the column and delete nothing, so the migration stays safe on
-- every startup. Registered in bin/migrate.js MIGRATIONS, src/core/schema.js AUX_MIGRATIONS and
-- bin/bootstrap-test-db.js MIGRATIONS per the sql/011-033 precedent.

BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_name = 'ic_gmail_processed_messages' AND column_name = 'listing_id'
  ) THEN
    DELETE FROM ic_gmail_processed_messages WHERE outcome IN ('no_match', 'unknown');
  END IF;
END
$$;

ALTER TABLE ic_gmail_processed_messages ADD COLUMN IF NOT EXISTS listing_id int REFERENCES ic_job_listings(id) ON DELETE SET NULL;
ALTER TABLE ic_gmail_processed_messages ADD COLUMN IF NOT EXISTS subject text;
ALTER TABLE ic_gmail_processed_messages ADD COLUMN IF NOT EXISTS from_display text;

CREATE INDEX IF NOT EXISTS ic_gmail_processed_messages_listing_id_idx ON ic_gmail_processed_messages (listing_id);

COMMIT;
