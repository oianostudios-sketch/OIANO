**Merge-readiness audit of `appmod/typescript-upgrade-20261122074428` at `58100f9`, 2026-11-22: ready for a pull request and CI, not yet for `main`.** Three things stand between it and a merge: CI has never run on this branch, nobody has used the signed-in screens in a browser since React 19 and Tailwind 4, and an owner must decide the order in which the stashed work lands. No known defect introduced by the branch is open.

Details of the upgrade are in [2026-11-22-dependency-upgrade.md](2026-11-22-dependency-upgrade.md), and of the Stripe rollback in [2026-11-22-stripe-23-deferred.md](2026-11-22-stripe-23-deferred.md).

## Verified

On Windows, Node 24.16.0. The database and production-safety rows ran just before `58100f9`, which changed only API text.

| Area | Result |
|---|---|
| API and web typecheck, full build, secret scan | Pass |
| API security / intelligence / web tests | 128 / 31 / 275 pass |
| Integration tests, fresh local database | 273 of 273 pass |
| Production safety tests; read-only role test on local PostgreSQL | 37 pass; 1 pass |
| `prisma validate`, 21 migrations on an empty database, drift check, `db:verify-baseline` | Pass (local database) |
| Stripe requests, responses, database state and ledger lines, 32 steps | Byte-identical to `08364b3`, also on Node 22.11.0 and 22.22.2 |
| Clean `npm ci` and the suites on this branch merged with local `main` (`858ebe1`, not on `origin/main`) | No conflict; typechecks and build pass; 128 / 31 / 286 / 273 pass |

No Prisma migration or schema file changed, so deploying needs no migration and going back is a code change only.

## Found and fixed in this pass

- **Stripe.** Back to 22.3.0, `2026-06-24.dahlia` and card-only checkout (`cca8487`).
- **Garbled text.** The TypeScript 7 and Express 5 typing commits damaged non-ASCII text in 10 files. One string reached users: the booking conflict message read `09:00â€“11:00`. Its test was damaged the same way and passed, so earlier green runs missed it. Restored from `08364b3` (`58100f9`); the repaired test fails when the defect is put back.

## Security advisories

| Scope | `08364b3` | Now |
|---|---|---|
| Production (`npm audit --omit=dev`) | 10: 1 critical, 6 high, 3 moderate | 6: 0 critical, 4 high, 2 moderate |
| All | 26: 2 critical, 11 high, 13 moderate | 8: 1 critical, 5 high, 2 moderate |

| Remaining | Where | Exposure | Action |
|---|---|---|---|
| `effect`, `deepmerge-ts`, through `@prisma/config` and `prisma` (4 high) | Prisma CLI. New on this branch, with Prisma 6 | Not loaded by the running API; used by `prisma` commands | Prisma 7, as its own migration |
| `fflate`, through `satori` (2 moderate) | Session card image. Already present at `08364b3` | Loaded, but the flaw is in `unzipSync`; satori's bundle calls only `inflateSync` | Watch for a satori release. `audit fix` would downgrade satori |
| `shell-quote` (1 critical) | `concurrently`, development only. Already present | Local `npm run dev` | Non-breaking `npm audit fix` in a separate change |
| `brace-expansion` (1 high) | `ts-node-dev`, development only. Already present | Local `dev` | Same |

Do not run `npm audit fix --force`: it would install Prisma 7 and downgrade satori.

## Node.js

| Version | API tests and Stripe comparison | Web tests and build |
|---|---|---|
| 24.16.0 | Pass | Pass |
| 22.22.2 | Pass (128 API tests) | Pass (275) |
| 22.11.0 | Pass (128 API tests) | Fail: Vite needs 22.12+, jsdom's dependencies need a newer Node |

CI uses Node 24 and `.nvmrc` says 24. `package.json` says `>=22` and `apps/api/package.json` says `>=20.0.0`; both promise more than works. Recommended: `^22.22.2 || ^24.15.0 || >=26.0.0` at the root (jsdom's own range) and the same or 22.12+ for the API, whose `@sentry/core` asks for it. Not changed here.

## Database verification

- **Closed:** `db:verify-baseline` and the read-only role test now pass on the local cluster. The earlier failure was a placeholder URL reaching another PostgreSQL on port 5432.
- **Open:** the production schema was not compared with the migrations. That is the production parity workflow's job. `db:verify-baseline` checks only the first migration.
- **Hazard, already there:** without `DATABASE_URL` set, `db:verify-baseline` (and so `npm run verify`) uses the shared database in `.env`, where it creates and drops a schema.

## Outstanding risks

| Risk | Level | What settles it |
|---|---|---|
| CI and Linux: nothing pushed, so neither has run | Must, before merge | A pull request with green CI |
| Signed-in screens not used in a browser. Markup styles were compared statically; inline styles, runtime class names and interaction were not | Must, before merge | Browser pass over each role on `npm run dev:local` |
| `stash@{0}` (`8ccff8d`): 46 changed files and 32 untracked ones, taken from `feat/creative-experience-accuracy` at `08364b3`. Simulated against this branch: 7 conflicts, all in `apps/web` | Must decide, before merge | See below |
| Production Stripe settings. `render.yaml` sets `STRIPE_ENABLED=false`; the Render dashboard was not checked | Before deploy | Owner checks Render and the webhook API version in Stripe |
| SendGrid, R2, Sentry and real Stripe not called; watcher not run on real files in this pass | Before deploy | Staging smoke test |
| `apps/api/.env` on this machine has `STRIPE_ENABLED=true` with a test key and the shared database. A plain `npm run dev` uses both | Watch | Use `npm run dev:local` |
| Main web bundle grew from 334 to 362 kB | Low | Accept, or review later |
| Four migration-tool files are tracked under `.tsupgrader/` and `apps/api/.tsupgrader/` | Low | Remove before merge if not wanted |

**Already there, not caused by this branch:** the session card image route calls satori with no fonts, and satori refuses that at `08364b3` and now alike.

The 7 stash conflicts: `AccessBoundary.tsx`, `MessageThread.tsx`, `ProjectActionPanel.tsx`, `ArtistProjectsPage.tsx`, `ContributionInboxPage.tsx`, `ContributionWorkspacePage.tsx`, `ProfessionalOnboardingPage.tsx`. The stash was not restored or changed.

## Recommended order

1. Recover the stash on `feat/creative-experience-accuracy`, which is still at the commit it was taken from, so it applies without conflict. Use `git stash apply`, commit it there, and drop the stash only after that commit is checked.
2. Push this branch and open a pull request. Merge only with green CI and the browser pass done.
3. Decide whether the upgrade or the creative-experience work merges first; resolve the 7 conflicts in whichever comes second. New classes written for Tailwind 3 need a check.
4. Deploy to staging, smoke-test email, uploads and error reporting, and check the Stripe settings above.
5. Then, separately and each with its own tests: the `engines` ranges and development advisories; Prisma 7; Stripe 23.
