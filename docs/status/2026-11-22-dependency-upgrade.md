**Every workspace runs on current dependencies except Prisma, held at 6.19, on branch `appmod/typescript-upgrade-20261122074428`.**

TypeScript 7 (with the TypeScript 6 API kept for ts-node), Express 5, Zod 4, Prisma 6, Stripe 23, React 19, Zustand 5, Vite 8.3, Vitest 5.1, jsdom 31 and Tailwind 4.

## What was wrong along the way, and what changed

- The TypeScript 7 layout stopped hoisting `typescript` to the root, so the integration runner could not start. The root now declares the same TypeScript 6 alias the workspaces use.
- The Tailwind 4 migration tool renamed CSS properties in an inline stylesheet (`flex-shrink` to `shrink`), edited a comment, and replaced `text-[#C9A84C]` with `text-gold`, which collides with an app rule. These were reverted.
- Tailwind 4 defaults changed how the app looks: layered utilities lose to the app's unlayered rules, the palette differs, and `space-y` has no specificity. `apps/web/src/index.css` keeps Tailwind 3's behaviour. Two classes that did nothing under Tailwind 3 (`bg-dome/8` on booking options, `ml-13` in the contribution inbox) were removed so they would not start to apply.

## Evidence

| Check | Result |
|---|---|
| Typecheck API and web, full build, secret scan | Pass |
| API security / intelligence / web suites | 128 / 31 / 275 pass |
| `npm run test:integration:local`, fresh database | 273 pass |
| Production workflow safety tests | 37 pass |
| `prisma validate`; CI drift check on the migrated test database | Pass |
| Compiled API booted on a local database | `/health` 200, unauthenticated 401, invalid body 400 |
| Tailwind 3 against 4, computed styles and boxes | 4,756 elements from 117 files at 1280, 768 and 390 px, with hover and focus forced; only equivalent or 1 px divider differences remain |

dotenv 18 was checked to leave `DATABASE_URL` alone when `NODE_ENV=test`.

## Not exercised

- Stripe, SendGrid, R2 and Sentry against live credentials.
- Signed-in screens in a browser. The style comparison renders their markup statically, so inline styles and runtime-only class names are not covered.
- `apps/watcher` syncing real files in this pass.

## Observed, not changed

- The Stripe upgrade replaced `payment_method_types: ['card']` with `allowed_payment_method_types: ['card']` and moved the API version pin. Stripe's own types say the new field filters the dynamically eligible methods instead of fixing the list, so this is a change in payment behaviour and needs an owner decision (rule 3). The title of `b3fe52f` says 32.6.0; the installed version is 23.2.0.
- `npm audit --omit=dev` reports 6 advisories (4 high, 2 moderate), through Prisma 6's CLI tooling and satori's `fflate`. The Prisma fix is Prisma 7, which needs a driver-adapter migration.
- jsdom 31 needs Node 22.22.2+ or 24.15+, while `engines` says 22+. CI uses 24.
