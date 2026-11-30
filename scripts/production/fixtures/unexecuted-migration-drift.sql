-- TEST FIXTURE ONLY. Recreates, on a disposable database built from the first 21
-- migrations, the structural gap left when migrations are recorded as applied
-- without their SQL running: what 20261130120000_repair_unexecuted_migration_objects
-- repairs. btree_gist is moved to a separate schema because a database built
-- that way can hold it outside the application schema.
DROP TRIGGER IF EXISTS admin_audit_logs_no_update ON "admin_audit_logs";
DROP TRIGGER IF EXISTS admin_audit_logs_no_delete ON "admin_audit_logs";
DROP FUNCTION IF EXISTS prevent_admin_audit_log_mutation();
ALTER TABLE "bookings" DROP CONSTRAINT IF EXISTS "bookings_room_time_no_overlap";
ALTER TABLE "financial_ledger_entries" DROP CONSTRAINT IF EXISTS "financial_ledger_entries_direction_check",
  DROP CONSTRAINT IF EXISTS "financial_ledger_entries_amount_check";
ALTER TABLE "studio_policies" DROP CONSTRAINT IF EXISTS "studio_policies_enforcement_check",
  DROP CONSTRAINT IF EXISTS "studio_policies_status_check";
ALTER TABLE "policy_exceptions" DROP CONSTRAINT IF EXISTS "policy_exceptions_status_check";
DROP INDEX IF EXISTS "studio_staff_studio_id_position_idx";
ALTER TABLE "studio_staff" ALTER COLUMN "capabilities" DROP NOT NULL;
ALTER TABLE "studio_policies" ALTER COLUMN "id" DROP DEFAULT;
ALTER TABLE "policy_exceptions" ALTER COLUMN "id" DROP DEFAULT;
ALTER TABLE "rights_decisions" ALTER COLUMN "id" DROP DEFAULT, ALTER COLUMN "updated_at" DROP DEFAULT;
ALTER TABLE "session_completion_requests" ALTER COLUMN "id" TYPE TEXT USING "id"::text;
ALTER TABLE "financial_ledger_entries" DROP CONSTRAINT "financial_ledger_entries_transaction_id_fkey";
ALTER TABLE "financial_transactions" ALTER COLUMN "id" DROP DEFAULT, ALTER COLUMN "id" TYPE TEXT USING "id"::text;
ALTER TABLE "financial_ledger_entries" ALTER COLUMN "id" DROP DEFAULT, ALTER COLUMN "id" TYPE TEXT USING "id"::text,
  ALTER COLUMN "transaction_id" TYPE TEXT USING "transaction_id"::text;
ALTER TABLE "financial_ledger_entries" ADD CONSTRAINT "financial_ledger_entries_transaction_id_fkey"
  FOREIGN KEY ("transaction_id") REFERENCES "financial_transactions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE SCHEMA IF NOT EXISTS oiano_extension_elsewhere;
ALTER EXTENSION btree_gist SET SCHEMA oiano_extension_elsewhere;
