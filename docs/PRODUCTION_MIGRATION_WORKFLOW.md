# Production migrations and schema checks

Production migrations can be rehearsed on a disposable Neon copy and then applied
from one GitHub environment approval. The application still deploys from `main`;
apply the expansion and backfill **before** merging the matching application PR.
This workflow does not merge PRs, change product decisions, or enable Render migrations.

## One-time setup

### Parity-only configuration preflight

The inspected PR #54 comparison run `39732802275` received three empty inputs.
That is evidence about that run, not proof of today's GitHub configuration or
production schema. A failed configuration check is not a schema-drift result.

| Required input | Classification and configured location | Approved source and purpose | Impact when absent |
|---|---|---|---|
| `PRODUCTION_READONLY_DATABASE_URL` | **Secret**, in the GitHub environment `Production read-only` | Operator-held direct PostgreSQL connection for the dedicated read-only role below, with `sslmode=require`. It authenticates schema inspection; never substitute the writer URL, a Neon API key or a URL from a repository `.env`. | No database connection is attempted; parity fails. |
| `NEON_PRODUCTION_HOST` | **Non-secret repository Actions variable** | Operator verifies the hostname of the actual production branch's direct endpoint in Neon. Hostname only, no protocol, port or pooler suffix. It pins the allowed host rather than trusting whichever host the secret names. | Target cannot be validated; parity fails before connection. |
| `NEON_DATABASE_NAME` | **Non-secret repository Actions variable** | Operator verifies the actual database name on that production branch. It must match the decoded database path in the read-only URL. It prevents comparison against another database on the same endpoint. | Target cannot be validated; parity fails before connection. |

These are not interchangeable. `GH_TOKEN`, supplied by the workflow's
`github.token`, is separate; the parity-only check does not need `NEON_API_KEY`,
the production writer secret, or migration-rehearsal settings.

Operator checklist (requires separate authorization; not performed by preparing
this documentation):

1. Confirm the repository, intended production branch/database and direct endpoint
   privately. Never paste connection strings into issues, chat, logs or this file.
2. Verify the dedicated role already has the documented read-only grants and
   defaults. If it does not exist or is too privileged, stop for authorization;
   creating roles or changing grants is a production change.
3. Check the exact secret name in `Production read-only`, the environment's
   `main` deployment restriction, and both repository Actions variable names.
   Check for environment-level variables with the same names that would override
   repository values. Do not copy secret values into variables.
4. Configure missing values only with owner authorization. Use GitHub's protected
   settings or approved secret management, not tracked files or command arguments
   containing credentials.
5. After authorization, run **Production schema parity** from trusted `main` for
   the intended same-repository open PR targeting `main`. Record the run link,
   exact checked head SHA, and final explicit parity check result. A green local
   drift check or a successful job on a different commit is not a substitute.

The checker reports only missing names from a fixed allowlist in its annotation,
job summary and failed PR check. Missing, empty or whitespace-only values fail
before URL parsing or database access. Other failures remain generic so database
errors and credentials are not published. The job summary is written even if
updating the PR check fails; that failure still makes the workflow fail.

**Trusted-base behavior:** `pull_request_target` checks out the PR's base commit,
not the candidate code. The diagnostic improvement from PR #54 is reused on the
local checkpoint branch; it cannot change the remote workflow's behavior until
reviewed code reaches its trusted base. Do not check out PR code in this privileged
workflow to make it test itself. PR #54 and its original branch remain separate.

First merge the infrastructure PR containing these workflows. GitHub dispatches
use the trusted workflow on `main`; a migration PR supplies only its pinned
candidate commit. No secrets are needed to review or merge the infrastructure.

Create/configure these GitHub environments in Settings → Environments. Restrict
each environment to the selected deployment branch `main` (not “protected
branches only”, which has different behavior when no branches are protected).

| Environment | Secret | Protection |
|---|---|---|
| `Migration rehearsal` | `NEON_API_KEY` | Main only; no reviewer needed. Prefer a project-scoped Neon API key. It can manage production branches, so it must never be a repository-wide secret. |
| `Production` | `PRODUCTION_DATABASE_URL` | Main only; add the owner as a **required reviewer**. Use the direct, unpooled writer URL with `sslmode=require`. |
| `Production read-only` | `PRODUCTION_READONLY_DATABASE_URL` | Main only; no reviewer needed. Use the dedicated role below, direct endpoint, `sslmode=require`. |

Keep “prevent self-review” off if the same owner will dispatch and approve. If a
different person dispatches, it can be enabled. Disable administrative bypass of
environment protection where available. A named environment alone is not an
approval gate: the workflow refuses to start if `Production` has no required
reviewer, and checks that rule again after approval.

Add these **repository Actions variables**, not secrets:

| Variable | Value |
|---|---|
| `NEON_PROJECT_ID` | Neon project ID |
| `NEON_PRODUCTION_BRANCH_ID` | Explicit production branch ID, not an assumed default |
| `NEON_PRODUCTION_HOST` | Direct production endpoint hostname, without protocol, port or `-pooler` |
| `NEON_DATABASE_NAME` | Production database name |
| `NEON_DATABASE_ROLE` | Migration owner role to use on the disposable copy |

The Neon helper confirms the parent branch owns that production endpoint. On the
copy it rotates **every API-listed inherited role password** before any candidate
code runs, and waits for the reset operations. The candidate receives only the
copy's URL. The API key is used before candidate execution and then in a separate
cleanup job; it never enters migration/backfill subprocesses. Review same-repository
candidate code before dispatching: a production copy still contains sensitive data,
and a malicious program could publish it. Dispatch is a trusted operator action,
not an automatic action on arbitrary PRs.

### Read-only role

Create a SQL role with no privileged memberships. Do not use a Neon owner role or
assume a role created through a console has sufficiently narrow privileges.
Run the following once as the database owner in a secure `psql` session. Substitute
the real database name for `your_database` and set a generated password at the
interactive prompt; never commit a password or connection URL.

```sql
CREATE ROLE oiano_ci_readonly LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE
  NOREPLICATION NOBYPASSRLS;
\password oiano_ci_readonly
GRANT CONNECT ON DATABASE your_database TO oiano_ci_readonly;
GRANT USAGE ON SCHEMA public TO oiano_ci_readonly;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO oiano_ci_readonly;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT SELECT ON TABLES TO oiano_ci_readonly;
ALTER ROLE oiano_ci_readonly SET default_transaction_read_only = on;
ALTER ROLE oiano_ci_readonly SET statement_timeout = '30s';
ALTER ROLE oiano_ci_readonly SET lock_timeout = '5s';
```

Default privileges above apply to the role executing that statement: repeat
`ALTER DEFAULT PRIVILEGES FOR ROLE actual_migration_owner ...` for any other
creator. The reader must not own tables, sequences, schemas, or the database, and
must not inherit write permissions. On older PostgreSQL installations `PUBLIC`
may have schema `CREATE`; remove that grant after confirming your migration owner
retains it (`REVOKE CREATE ON SCHEMA public FROM PUBLIC`). The checker fails closed
if it detects those privileges. `default_transaction_read_only` is an extra
guardrail; actual SQL grants remain the authorization boundary.

Store this role's URL only in `Production read-only`. The automated check reads
schema metadata; it does not execute the readiness report or publish row counts,
names, IDs, raw database errors, dumps, or diff artifacts.

### Make the result enforceable

After secrets and variables are configured, run **Production schema parity** on
an open PR with no schema changes. Require these GitHub checks on `main`:

- `verify`
- `integration`
- `Production schema parity` (the explicit GitHub Actions check on the PR head,
  not the base-branch workflow job called `compare`)

Use a ruleset or branch protection to require PRs and these checks, restrict
bypass, and keep branches up to date as appropriate. The workflow cannot make a
check required by itself. Protect changes to `.github/workflows` and
`scripts/production` through review. These files, `package-lock.json`, and the
trusted base branch are part of the privileged automation's trust boundary.

GitHub may block `pull_request_target` under a repository/organization Actions
policy. Enable this reviewed workflow if required; until then the manual
**Production schema parity** dispatch runs the same check. Missing secrets are
a failure, never a successful skip. No database work runs from normal `pull_request`
CI. The privileged workflow checks out **only the base commit**, installs its
locked dependencies with lifecycle scripts disabled, downloads the PR schema as
data, and never executes candidate code or generators.

### Reading a parity result

Every run prints one line, `parity-result {...}`, and repeats it in the job
summary and the check run. It holds a `category`, the PR number and exact
head SHA, the production PostgreSQL major version once connected, and at most an
allowlisted Prisma code (`P1000`…), SQLSTATE or fixed `reason`. Raw Prisma and
PostgreSQL output is never published, because it can name production objects.
The Prisma engine is started before any database work, and the database URL
reaches Prisma only through the child's environment, never its argv.

Connection rules for the read-only URL:
- Its query string may carry only `sslmode=require` (exactly once),
  `channel_binding`, `connect_timeout` and `application_name`. Anything else,
  for example `host`, `hostaddr`, `schema`, `options`, `sslaccept` or `sslcert`,
  could move or weaken the connection behind the hostname check, so it fails as
  `CONFIGURATION_ERROR` with reason `url-parameter`. Neon's copy-paste URL
  (`?sslmode=require&channel_binding=require`) is accepted.
- Prisma's `sslmode=require` encrypts but accepts any certificate. The checker
  therefore adds `sslaccept=strict` for the comparison only, so Prisma verifies
  Neon's certificate and hostname against the runner's trust store. A refused
  certificate is `CONNECTION_ERROR`, never a match.
- A match requires both Prisma's exit code 0 and its own
  `No difference detected.` line. Anything else that exits 0 is
  `UNKNOWN_ERROR` with reason `unexpected-output`.

Scope: `prisma migrate diff` compares what Prisma models: tables, columns,
types, defaults, indexes, unique, primary and foreign keys, and enums. It does
not compare triggers, functions, views, row-level security policies, grants or
extensions. A match therefore proves that the Prisma-managed schema is identical,
not that the database is.

The check therefore also verifies, from the catalog, the database-native
safeguards Prisma cannot see: the booking overlap constraint, the ledger and
policy CHECK constraints and the audit-log triggers (NATIVE_SAFEGUARDS in
scripts/production/common.cjs). Any missing or different definition is
SCHEMA_DRIFT with reason native-safeguards. A migration that adds, changes or
removes one of them updates that list in the same PR.

| Category | Meaning | Next step |
| --- | --- | --- |
| `SCHEMA_MATCH` | Production matches the exact PR head schema. | None. |
| `SCHEMA_DRIFT` | Prisma compared both and found a difference. | Review privately (below). Never "fix" by editing the check. |
| `CONFIGURATION_ERROR` | Missing input, wrong endpoint or database name, invalid PR or schema file. | Fix the secret or variables. No comparison happened. |
| `CONNECTION_ERROR` | Network, TLS, availability or a closed connection. | Check Neon status and the endpoint. |
| `AUTHENTICATION_ERROR` | The read-only credential was rejected. | Rotate the role's password and update the secret. |
| `PRIVILEGE_ERROR` | `reason: insufficient` lacks a runbook grant; `overprivileged` holds more than read-only access. | Restore exactly the runbook grants. Never broaden them to pass. |
| `ENGINE_ERROR` | The trusted Prisma tooling could not start or could not introspect. | A tooling fault, not drift. Reproduce in the `production checker` CI job. |
| `TIMEOUT` | The comparison exceeded its limit. | Retry once; then investigate the endpoint. |
| `STALE_COMMIT` | The PR head changed. | The new head gets its own run. |
| `GITHUB_ERROR` / `UNKNOWN_ERROR` | GitHub API failure or an unclassified failure. | Inspect privately. |

Only `SCHEMA_DRIFT` is evidence that production differs. To see a difference
privately, run `prisma migrate diff` yourself with the read-only role from a
trusted checkout. Never paste its output into an issue, PR or log in this public
repository. Any reconciliation is a production change and follows **Run a
migration stage**.

The `production checker` CI job runs this checker, as the runbook role, against
every tracked migration on PostgreSQL 16 and on production's major version (18).
When Neon production moves to a new PostgreSQL major, add it to that matrix first.

## Run a migration stage

1. Review the PR and the outstanding owner decisions. This infrastructure does
   not approve the canonical gate, discipline policy, name repair, or Weave backfill.
   Update the candidate from current `main`; both CI jobs must pass on its head.
2. In Actions → **Production migration** → Run workflow, choose branch `main`,
   the PR number, and the stage:

   | Stage | Allowed new migration | Backfill |
   |---|---|---|
   | `schema-check` | None; performs checks only | None |
   | `identity-person-profile` | `20261005120000_identity_person_profile` | Existing identity backfill and `--verify` |
   | `identity-discipline` | `20261008120000_identity_discipline` | Existing identity backfill and `--verify` |

3. The workflow pins the exact head, confirms a required reviewer, creates a
   copy from the explicit production branch, checks baseline schema and migration
   checksums, applies only that stage's migrations, runs backfill and data parity,
   repeats the backfill in rehearsal, and compares the final schema and history.
   Repeating the backfill checks that it can run again and still pass parity; the
   existing integration tests separately check row-for-row idempotency.
4. Cleanup deletes the copy before approval. Cleanup also runs after rehearsal
   failure or cancellation when GitHub can schedule it. Six-hour Neon expiry is
   the fallback if a runner disappears. A cleanup failure blocks apply.
5. Review the run summary and exact commit. Before approving `Production`, confirm
   backups/recovery readiness and pause relevant application writers for stages
   that require it. **Identity currently backfills before dual-write code is
   deployed:** keep legacy identity writers paused through application deployment,
   or new/changed identities can invalidate parity in that gap. The workflow does
   not provide a maintenance-mode switch or atomically deploy the application.
6. Approve the pending Production deployment in GitHub. The job rechecks the PR
   head, main commit, green CI and reviewer rule, then validates the live baseline
   again, acquires a database advisory lock, applies, backfills and verifies.
   A single workflow concurrency group serializes stages, including approval waits.
7. A separate job refreshes `Production schema parity` on the applied PR head.
   Merge that exact PR only after the required checks pass, verify Render's
   application deployment, and resume paused writers. If the head changed, review
   the replacement and recheck; the job never transfers the approval to it.

#39 must wait for #16 to merge and then be retargeted/rebased onto `main`. The
stage allowlist refuses a discipline run carrying both expansions. Application
PRs changing schema will intentionally fail the read-only comparison until the
approved expansion is applied. Data-backfill parity is certified by the approved
stage, not by the schema-only PR check. Neither result is a perpetual guarantee
against later manual production changes.

Add future stages explicitly to `scripts/production/stages.json`, the dispatch
choices, and the runner's reviewed recipe handling, with a backfill and parity
test where required. No arbitrary shell command can be entered in the dispatch
form. Weave is deliberately not a stage while its owner decision is outstanding.

## Failure and recovery

- Missing configuration, unexpected parent/endpoint, stale CI, a changed commit,
  baseline drift, edited migration checksums, unexpected pending migrations,
  unresolved migration history, or a held advisory lock stops the run.
- If rehearsal fails, production has not been touched. Fix the candidate or
  configuration and start a **new complete run**. Do not rerun only failed jobs:
  cleanup names include the GitHub run attempt, and approval applies to a single
  complete rehearsal. Neon API creation is not blindly retried after an ambiguous
  network error; cleanup finds the run's deterministic branch name.
- If apply starts and later fails, some DDL/data may already be committed. The
  workflow does **not** claim a transaction across Prisma deploy and the backfill,
  perform an automatic rollback, use `migrate resolve`, or restore a snapshot over
  live writes. Stop merging/deploying, keep affected writers paused, inspect the
  database privately and prepare a reviewed forward repair or restore plan.
  Re-running against a partially applied stage fails the baseline check on purpose.
- Public logs contain fixed phase labels and pass/fail only for database commands.
  Reproduce failures privately on an authorized disposable branch using the pinned
  commit and existing CLI scripts; never paste their row-level errors into public
  PR comments. Check Neon for `oiano-rehearsal-<run-id>-<attempt>` after an interrupted
  run and verify cleanup/expiry. Delete only that confirmed child if manual cleanup
  is necessary.
- `schema-check` creates no migration changes, but still uses a copy and the normal
  approval path. For the canonical gate's one-time read-only comparison, the
  standalone **Production schema parity** workflow is sufficient.

## Apply a repair migration by hand

Some migrations are applied by hand with `npx prisma migrate deploy`, as `render.yaml` describes, rather than through **Run a migration stage**. One example is `20261130120000_repair_unexecuted_migration_objects`, which restores objects that production lacks. The stage runner cannot apply it, because its baseline check requires production to already match `main`.

The hand-applied path keeps these gates:

1. **Before:** run **Production schema parity** from `main`, and the private read-only checks: migration history and structure. Record the result privately. Stop if production differs from the known state the migration targets.
2. **Recovery point:** create a Neon branch from `production` immediately before applying, and note the time. Check the Neon plan's point-in-time restore window, which can be only hours.
3. **Writes:** pause the operations the migration locks. For the repair above, those are staff settlement and bookings. Each statement waits at most 5 s for a lock.
4. **Apply:** from a clean checkout of the exact reviewed commit, set `DATABASE_URL` to the production **direct** (non-pooler) owner URL in that shell only. Run `npx prisma migrate deploy`. It must list exactly the expected pending migration. Never run SQL that `prisma migrate diff` generates.
5. **After:** run **Production schema parity** again (expect `SCHEMA_MATCH`), plus the private structure and history checks, then resume writes.

### If the migration is refused or fails

The migration runs as one transaction, so nothing was changed.

- **Read the reason in the operator's terminal only.** Never paste it into an issue or PR.
- **Prisma records the migration as failed** (P3009), and blocks every later deploy until it is resolved. Mark it with:

  ```
  npx prisma migrate resolve --rolled-back <migration name>
  ```

  Then fix the reported cause and apply again.
- **Never resolve a refused repair as `--applied`.** That is how the original gap arose.

### If a problem appears after it committed

Prefer a reviewed forward migration. Reverse SQL is never run automatically.

A Neon restore to the recovery point loses every write made after that point. It also has to be followed by a check that `_prisma_migrations` matches the restored structure.

## Verification and sources

Local commands (no production credentials):

```powershell
node --test scripts/production/safety.test.cjs
# Use ONLY a disposable local test DB from npm run db:local:fresh:
node --test --test-concurrency=1 scripts/production/readonly.database-test.cjs scripts/production/parity.database-test.cjs scripts/production/reconciliation.database-test.cjs
```

The database tests require `INTEGRATION_DATABASE_URL` with every tracked migration
applied (`prisma migrate deploy`), and reject non-local hosts or non-test database
names. Run them one at a time: both change the public schema's ACL. Regular CI runs
them in the `production checker` job on PostgreSQL 16 and 18. A developer cluster
with `trust` authentication skips only the invalid-password assertion and says so.

Implementation references:
[GitHub environment protection](https://docs.github.com/en/actions/reference/workflows-and-actions/deployments-and-environments),
[privileged PR workflow security](https://docs.github.com/en/actions/reference/security/securely-using-pull_request_target),
[Neon branch creation](https://api-docs.neon.tech/reference/createprojectbranch),
[branch role password reset](https://api-docs.neon.tech/reference/resetprojectbranchrolepassword),
[direct connection URI](https://api-docs.neon.tech/reference/getconnectionuri), and
[branch pagination](https://api-docs.neon.tech/reference/listprojectbranches).
