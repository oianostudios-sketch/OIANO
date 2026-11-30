**A guarded migration restores database objects that the early migrations define, for a database where those migrations were recorded as applied without their SQL running. The production parity check now also verifies the database-native safeguards that Prisma's diff cannot see. Not yet applied in production.**

## What was wrong

The production schema check (#62) reported `SCHEMA_DRIFT` for #61.

**Proven:** production's `_prisma_migrations` records all 21 migrations with matching checksums. The first eight (`20260819000000_baseline` through `20260825130000_staff_positions_and_capabilities`) record zero applied steps, and every difference traces to objects those eight define.

**Inferred, not proven:** they were marked applied with `prisma migrate resolve --applied` after an earlier schema push created the tables. A push creates tables and columns, but not the hand-written SQL in a migration.

The restored objects:
- UUID types and database defaults on the financial ledger identifiers;
- identifier and timestamp defaults on studio policies, policy exceptions and rights decisions;
- `bookings_room_time_no_overlap`;
- the ledger and policy `CHECK` constraints;
- the audit-log immutability triggers;
- `NOT NULL` on staff capabilities;
- one staff index.

A private record holds the production impact. It will be summarised here once the repair is applied.

## What changed

- **Migration `20261130120000_repair_unexecuted_migration_objects`:**
  - **Atomic.** Prisma runs the file as one implicit transaction, and the waits are bounded (`lock_timeout` 5 s, `statement_timeout` 120 s).
  - **A no-op on a database built from the migrations.**
  - **Writes no rows.**
  - **Converts `text` identifiers to `uuid` only when every value is a canonical lowercase UUID,** so their text form and every reference to them is unchanged.
  - **Refuses with fixed messages** when it finds unconvertible identifiers, a differing existing default, or existing rows a restored constraint would reject.
  - **Postconditions** compare every object, on its own table, with its exact definition, including the audit function body.
  - The `UserRole` enum's label order is not changed. Only `ORDER BY role` in the admin readiness report depends on it.
- **The production parity check** also verifies `NATIVE_SAFEGUARDS` (`scripts/production/common.cjs`): each constraint on its table with its exact definition, enabled audit triggers, and an audit function that refuses changes. A failure is `SCHEMA_DRIFT` with reason `native-safeguards`.
- **Tests:**
  - `scripts/production/reconciliation.database-test.cjs`, with `drift-fixture.cjs` and `fixtures/unexecuted-migration-drift.sql`, runs on PostgreSQL 16 and 18.
  - CI job `integration on the repaired gap` runs the full integration suite after `prisma migrate deploy` repairs a reproduced gap on PostgreSQL 18.
- **Runbook:** applying a repair migration and recovering from a refused run (`docs/PRODUCTION_MIGRATION_WORKFLOW.md`).

## Evidence

All of it uses the real `prisma migrate deploy` on disposable databases.

| Acceptance test | Result |
|---|---|
| Healthy database unchanged; history 22 of 22 | pass |
| Reproduced gap repaired to exactly the migrations' structure; Prisma reports a match; native safeguards present | pass |
| Financial and session-completion identifiers (as text), values, metadata, links and debit/credit totals unchanged | pass |
| Database-generated identifiers; a repeated `(source_type, source_id)` is refused | pass |
| Ledger, policy and staff constraints refuse invalid rows; the audit log refuses `UPDATE`/`DELETE` | pass |
| Overlapping active bookings refused, including two genuinely concurrent transactions; adjacent, cancelled and other-room bookings allowed | pass |
| Uppercase or non-UUID identifiers in any converted column refused, with nothing changed | pass |
| Same-named constraint with another definition, invalid ledger data, overlapping bookings, `NULL` capabilities or a differing default refused with a fixed message, nothing changed | pass |
| Held lock: bounded failure, nothing changed; after `migrate resolve --rolled-back`, the retry succeeds and history is consistent | pass |
| Parity checker catches a disabled audit trigger or a no-op audit function | pass |
| Prisma 6.19 applies the repair to the reproduced gap; parity matches | pass (local) |

Defects put back to prove the tests catch them:
- Disabling the identifier precondition fails test 5.
- Disabling the definition postcondition fails test 8.

## Not exercised

- **A rehearsal on a Neon branch of production.** It needs separate authorization.

## Observed, not changed

- **The audit-log triggers protect against application and ordinary-session edits only.** They are not a control against privileged database roles.
- **`btree_gist` can live outside the application schema.** Its operator classes still resolve there, and the repair does not move it. Relocate it before dropping any schema that holds it.
