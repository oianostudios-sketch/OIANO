-- Restore objects that earlier migrations define but that a database can lack if
-- those migrations were recorded as applied without their SQL running.
--
-- Safety properties:
-- * Atomic, with bounded lock and statement waits. Prisma Migrate runs a
--   migration file as one implicit transaction (verified on Prisma 5.22 and 6.19),
--   so any failure leaves the database exactly as it was. There is deliberately
--   no explicit BEGIN/COMMIT: with one, a failure leaves Prisma's connection in an
--   aborted transaction and Prisma reports that instead of the real error.
-- * On a database built from the migrations, nothing changes; the postconditions
--   still run.
-- * No row is inserted, updated or deleted. TEXT identifiers become UUID only when
--   every value is already a canonical lowercase UUID, so each identifier's text
--   form, and every reference to it, is unchanged.
-- * Refused rather than repaired: unconvertible identifiers, a column default
--   that differs from the intended one, and existing rows that a restored
--   constraint would reject. Refusals use fixed messages that name no row.
-- * The postconditions compare every restored object, on its own table, with
--   its exact definition, including the audit-log function body.
-- * A refused run is recorded by Prisma as a failed migration. Before retrying,
--   mark it with `prisma migrate resolve --rolled-back <this migration>`.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';

-- Preconditions --------------------------------------------------------------
DO $pre$
DECLARE
  col record;
  bad bigint;
  kind text;
  dflt text;
BEGIN
  FOR col IN SELECT * FROM (VALUES
      ('financial_transactions', 'id'), ('financial_ledger_entries', 'id'),
      ('financial_ledger_entries', 'transaction_id'), ('session_completion_requests', 'id')) AS v(tbl, name)
  LOOP
    SELECT data_type INTO kind FROM information_schema.columns WHERE table_schema = current_schema()
      AND table_name = col.tbl AND column_name = col.name;
    IF kind IS NULL OR kind NOT IN ('text', 'uuid') THEN
      RAISE EXCEPTION 'repair refused: %.% is missing or neither text nor uuid', col.tbl, col.name;
    END IF;
    IF kind = 'text' THEN
      EXECUTE format('SELECT count(*) FROM %I WHERE %I IS NULL OR %I !~ ''^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$''',
        col.tbl, col.name, col.name) INTO bad;
      IF bad > 0 THEN
        RAISE EXCEPTION 'repair refused: % value(s) in %.% are not canonical lowercase UUIDs; converting would change identifiers', bad, col.tbl, col.name;
      END IF;
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM financial_ledger_entries l WHERE NOT EXISTS
      (SELECT 1 FROM financial_transactions t WHERE t.id::text = l.transaction_id::text)) THEN
    RAISE EXCEPTION 'repair refused: ledger entries reference missing transactions';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'btree_gist') THEN
    RAISE EXCEPTION 'repair refused: btree_gist is not installed';
  END IF;
  -- A default is restored only where none exists or it already matches.
  FOR col IN SELECT * FROM (VALUES
      ('financial_transactions', 'id', 'gen_random_uuid()'),
      ('financial_ledger_entries', 'id', 'gen_random_uuid()'),
      ('studio_policies', 'id', '(gen_random_uuid())::text'),
      ('policy_exceptions', 'id', '(gen_random_uuid())::text'),
      ('rights_decisions', 'id', '(gen_random_uuid())::text'),
      ('rights_decisions', 'updated_at', 'CURRENT_TIMESTAMP')) AS v(tbl, name, want)
  LOOP
    SELECT pg_get_expr(d.adbin, d.adrelid) INTO dflt FROM pg_attribute a
      JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
      WHERE a.attrelid = format('%I', col.tbl)::regclass AND a.attname = col.name;
    IF dflt IS NOT NULL AND dflt <> col.want THEN
      RAISE EXCEPTION 'repair refused: %.% already has a different default', col.tbl, col.name;
    END IF;
  END LOOP;
  -- Rows a restored constraint would reject: refuse with a fixed message rather
  -- than let PostgreSQL report the offending row.
  IF EXISTS (SELECT 1 FROM studio_staff WHERE capabilities IS NULL) THEN
    RAISE EXCEPTION 'repair refused: studio_staff rows have NULL capabilities';
  END IF;
  IF EXISTS (SELECT 1 FROM financial_ledger_entries WHERE amount_usd <= 0 OR direction NOT IN ('DEBIT', 'CREDIT')) THEN
    RAISE EXCEPTION 'repair refused: ledger entries with a non-positive amount or an unknown direction';
  END IF;
  IF EXISTS (SELECT 1 FROM studio_policies WHERE enforcement NOT IN ('ADVISORY','CONTROLLED','HARD') OR status NOT IN ('DRAFT','ACTIVE','RETIRED'))
     OR EXISTS (SELECT 1 FROM policy_exceptions WHERE status NOT IN ('REQUESTED','APPROVED','REJECTED','ESCALATED','APPLIED','EXPIRED','REVOKED')) THEN
    RAISE EXCEPTION 'repair refused: studio policies or policy exceptions in an unknown state';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'bookings_room_time_no_overlap' AND conrelid = '"bookings"'::regclass)
     AND EXISTS (SELECT 1 FROM bookings a JOIN bookings b ON a.room_id = b.room_id AND a.id < b.id
       AND tsrange(a.starts_at, a.ends_at, '[)') && tsrange(b.starts_at, b.ends_at, '[)')
       WHERE a.status NOT IN ('CANCELLED', 'NO_SHOW') AND b.status NOT IN ('CANCELLED', 'NO_SHOW')) THEN
    RAISE EXCEPTION 'repair refused: active bookings overlap in the same room; resolve them first';
  END IF;
END
$pre$;

-- 1. Financial identifiers: TEXT -> UUID, values preserved.
DO $fin$
BEGIN
  IF (SELECT data_type FROM information_schema.columns WHERE table_schema = current_schema()
      AND table_name = 'financial_transactions' AND column_name = 'id') = 'text' THEN
    ALTER TABLE "financial_ledger_entries" DROP CONSTRAINT "financial_ledger_entries_transaction_id_fkey";
    ALTER TABLE "financial_transactions" ALTER COLUMN "id" TYPE UUID USING "id"::uuid;
    ALTER TABLE "financial_ledger_entries"
      ALTER COLUMN "id" TYPE UUID USING "id"::uuid,
      ALTER COLUMN "transaction_id" TYPE UUID USING "transaction_id"::uuid;
    ALTER TABLE "financial_ledger_entries" ADD CONSTRAINT "financial_ledger_entries_transaction_id_fkey"
      FOREIGN KEY ("transaction_id") REFERENCES "financial_transactions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
  IF (SELECT data_type FROM information_schema.columns WHERE table_schema = current_schema()
      AND table_name = 'session_completion_requests' AND column_name = 'id') = 'text' THEN
    ALTER TABLE "session_completion_requests" ALTER COLUMN "id" TYPE UUID USING "id"::uuid;
  END IF;
END
$fin$;
ALTER TABLE "financial_transactions" ALTER COLUMN "id" SET DEFAULT gen_random_uuid();
ALTER TABLE "financial_ledger_entries" ALTER COLUMN "id" SET DEFAULT gen_random_uuid();

-- 2. Database-generated identifiers and timestamps the application relies on.
ALTER TABLE "studio_policies" ALTER COLUMN "id" SET DEFAULT (gen_random_uuid())::text;
ALTER TABLE "policy_exceptions" ALTER COLUMN "id" SET DEFAULT (gen_random_uuid())::text;
ALTER TABLE "rights_decisions" ALTER COLUMN "id" SET DEFAULT (gen_random_uuid())::text,
  ALTER COLUMN "updated_at" SET DEFAULT CURRENT_TIMESTAMP;

-- 3. Staff capabilities are never NULL; staff are listed by studio and position.
ALTER TABLE "studio_staff" ALTER COLUMN "capabilities" SET NOT NULL;
CREATE INDEX IF NOT EXISTS "studio_staff_studio_id_position_idx" ON "studio_staff"("studio_id", "position");

-- 4. Value constraints. Adding one validates every existing row; a violation
--    fails the migration and rolls everything back.
DO $chk$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'financial_ledger_entries_direction_check' AND conrelid = '"financial_ledger_entries"'::regclass) THEN
    ALTER TABLE "financial_ledger_entries" ADD CONSTRAINT "financial_ledger_entries_direction_check" CHECK ("direction" IN ('DEBIT','CREDIT'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'financial_ledger_entries_amount_check' AND conrelid = '"financial_ledger_entries"'::regclass) THEN
    ALTER TABLE "financial_ledger_entries" ADD CONSTRAINT "financial_ledger_entries_amount_check" CHECK ("amount_usd" > 0);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'studio_policies_enforcement_check' AND conrelid = '"studio_policies"'::regclass) THEN
    ALTER TABLE "studio_policies" ADD CONSTRAINT "studio_policies_enforcement_check" CHECK ("enforcement" IN ('ADVISORY','CONTROLLED','HARD'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'studio_policies_status_check' AND conrelid = '"studio_policies"'::regclass) THEN
    ALTER TABLE "studio_policies" ADD CONSTRAINT "studio_policies_status_check" CHECK ("status" IN ('DRAFT','ACTIVE','RETIRED'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'policy_exceptions_status_check' AND conrelid = '"policy_exceptions"'::regclass) THEN
    ALTER TABLE "policy_exceptions" ADD CONSTRAINT "policy_exceptions_status_check"
      CHECK ("status" IN ('REQUESTED','APPROVED','REJECTED','ESCALATED','APPLIED','EXPIRED','REVOKED'));
  END IF;
  -- 5. No two active bookings may overlap in the same room. btree_gist's
  --    operator classes resolve wherever the extension is installed.
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'bookings_room_time_no_overlap' AND conrelid = '"bookings"'::regclass) THEN
    ALTER TABLE "bookings" ADD CONSTRAINT "bookings_room_time_no_overlap"
      EXCLUDE USING gist ("room_id" WITH =, tsrange("starts_at", "ends_at", '[)') WITH &&)
      WHERE ("status" NOT IN ('CANCELLED', 'NO_SHOW'));
  END IF;
END
$chk$;

-- 6. The administrative audit log refuses UPDATE and DELETE.
CREATE OR REPLACE FUNCTION prevent_admin_audit_log_mutation() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'Administrative audit logs are immutable';
END;
$$ LANGUAGE plpgsql;
DO $trg$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'admin_audit_logs_no_update' AND tgrelid = '"admin_audit_logs"'::regclass) THEN
    CREATE TRIGGER admin_audit_logs_no_update BEFORE UPDATE ON "admin_audit_logs"
      FOR EACH ROW EXECUTE FUNCTION prevent_admin_audit_log_mutation();
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'admin_audit_logs_no_delete' AND tgrelid = '"admin_audit_logs"'::regclass) THEN
    CREATE TRIGGER admin_audit_logs_no_delete BEFORE DELETE ON "admin_audit_logs"
      FOR EACH ROW EXECUTE FUNCTION prevent_admin_audit_log_mutation();
  END IF;
END
$trg$;

-- Postconditions: every restored object exactly as the migrations define it.
DO $post$
DECLARE
  want record;
  got text;
BEGIN
  FOR want IN SELECT * FROM (VALUES
      ('financial_transactions', 'id', 'uuid', 'gen_random_uuid()'),
      ('financial_ledger_entries', 'id', 'uuid', 'gen_random_uuid()'),
      ('financial_ledger_entries', 'transaction_id', 'uuid', NULL),
      ('session_completion_requests', 'id', 'uuid', NULL),
      ('studio_policies', 'id', 'text', '(gen_random_uuid())::text'),
      ('policy_exceptions', 'id', 'text', '(gen_random_uuid())::text'),
      ('rights_decisions', 'id', 'text', '(gen_random_uuid())::text'),
      ('rights_decisions', 'updated_at', 'timestamp(3) without time zone', 'CURRENT_TIMESTAMP')) AS v(tbl, name, type, dflt)
  LOOP
    SELECT format_type(a.atttypid, a.atttypmod) || ' | ' || coalesce(pg_get_expr(d.adbin, d.adrelid), '<none>') INTO got
    FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    WHERE a.attrelid = format('%I', want.tbl)::regclass AND a.attname = want.name;
    IF got IS DISTINCT FROM want.type || ' | ' || coalesce(want.dflt, '<none>') THEN
      RAISE EXCEPTION 'repair postcondition failed: %.% is "%"', want.tbl, want.name, got;
    END IF;
  END LOOP;
  IF NOT (SELECT attnotnull FROM pg_attribute WHERE attrelid = '"studio_staff"'::regclass AND attname = 'capabilities') THEN
    RAISE EXCEPTION 'repair postcondition failed: studio_staff.capabilities is nullable';
  END IF;
  FOR want IN SELECT * FROM (VALUES
      ('financial_ledger_entries_transaction_id_fkey', 'financial_ledger_entries', 'FOREIGN KEY (transaction_id) REFERENCES financial_transactions(id) ON UPDATE CASCADE ON DELETE RESTRICT'),
      ('financial_ledger_entries_direction_check', 'financial_ledger_entries', 'CHECK ((direction = ANY (ARRAY[''DEBIT''::text, ''CREDIT''::text])))'),
      ('financial_ledger_entries_amount_check', 'financial_ledger_entries', 'CHECK ((amount_usd > (0)::numeric))'),
      ('studio_policies_enforcement_check', 'studio_policies', 'CHECK ((enforcement = ANY (ARRAY[''ADVISORY''::text, ''CONTROLLED''::text, ''HARD''::text])))'),
      ('studio_policies_status_check', 'studio_policies', 'CHECK ((status = ANY (ARRAY[''DRAFT''::text, ''ACTIVE''::text, ''RETIRED''::text])))'),
      ('policy_exceptions_status_check', 'policy_exceptions', 'CHECK ((status = ANY (ARRAY[''REQUESTED''::text, ''APPROVED''::text, ''REJECTED''::text, ''ESCALATED''::text, ''APPLIED''::text, ''EXPIRED''::text, ''REVOKED''::text])))'),
      ('bookings_room_time_no_overlap', 'bookings', 'EXCLUDE USING gist (room_id WITH =, tsrange(starts_at, ends_at, ''[)''::text) WITH &&) WHERE ((status <> ALL (ARRAY[''CANCELLED''::"BookingStatus", ''NO_SHOW''::"BookingStatus"])))')) AS v(name, tbl, def)
  LOOP
    SELECT string_agg(pg_get_constraintdef(oid), ' || ') INTO got FROM pg_constraint
    WHERE conname = want.name AND conrelid = format('%I', want.tbl)::regclass;
    IF got IS DISTINCT FROM want.def THEN
      RAISE EXCEPTION 'repair postcondition failed: constraint % is "%"', want.name, coalesce(got, '<missing>');
    END IF;
  END LOOP;
  FOR want IN SELECT * FROM (VALUES ('admin_audit_logs_no_update', 'UPDATE'), ('admin_audit_logs_no_delete', 'DELETE')) AS v(name, op) LOOP
    SELECT pg_get_triggerdef(t.oid) INTO got FROM pg_trigger t WHERE t.tgname = want.name AND t.tgrelid = '"admin_audit_logs"'::regclass AND t.tgenabled = 'O';
    IF got IS DISTINCT FROM format('CREATE TRIGGER %s BEFORE %s ON %I.admin_audit_logs FOR EACH ROW EXECUTE FUNCTION prevent_admin_audit_log_mutation()', want.name, want.op, current_schema()) THEN
      RAISE EXCEPTION 'repair postcondition failed: trigger % is "%"', want.name, coalesce(got, '<missing or disabled>');
    END IF;
  END LOOP;
  SELECT regexp_replace(prosrc, '\s+', ' ', 'g') INTO got FROM pg_proc
    WHERE proname = 'prevent_admin_audit_log_mutation' AND pronamespace = current_schema()::regnamespace;
  IF got IS DISTINCT FROM ' BEGIN RAISE EXCEPTION ''Administrative audit logs are immutable''; END; ' THEN
    RAISE EXCEPTION 'repair postcondition failed: prevent_admin_audit_log_mutation does not refuse changes';
  END IF;
  SELECT pg_get_indexdef(indexrelid) INTO got FROM pg_index WHERE indexrelid = to_regclass('studio_staff_studio_id_position_idx');
  IF got IS DISTINCT FROM format('CREATE INDEX studio_staff_studio_id_position_idx ON %I.studio_staff USING btree (studio_id, "position")', current_schema()) THEN
    RAISE EXCEPTION 'repair postcondition failed: index studio_staff_studio_id_position_idx is "%"', coalesce(got, '<missing>');
  END IF;
END
$post$;
