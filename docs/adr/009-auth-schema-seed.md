# ADR-009: Auth schema, permission catalog and the bootstrap seed (M1.1)

## Status

Accepted

## Context

M1.1 is the first task of the Identity milestone and the first service built
on top of the M0 foundation: it scaffolds `apps/auth` via the M0.10.1
generator and lands its database — `users`, `user_permissions`,
`refresh_tokens`, `auth_events` plus the outbox table — exactly as
`docs/design/04-auth.md` specifies, the permission catalog as constants in
`libs/common`, and a seed that creates the first ADMIN from
`BOOTSTRAP_ADMIN_EMAIL` and `BOOTSTRAP_ADMIN_PHONE` (safe to run twice).

Design elements left open (resolved with the lab owner): the seeded admin's
initial `status` and the source of its required `fullName`. The workflow rule
"list it as a question first" was applied; both answers are decisions 5–6
below.

## Decisions

### 1. Schema fidelity: four models in `auth.prisma`, soft references exactly where the design leaves them

- All four models live in one `apps/auth/prisma/schema/auth.prisma` beside
  the synced `common.prisma` (multi-file schema, ADR-002). Nothing was
  added, removed or renamed relative to 04-auth.md.
- Enums are native Prisma enums (`Role`, `UserStatus`, `Locale` with values
  `ar`/`en`, `AuthEventType` with the 13 design values) — closed sets are
  enums per `.kiro/steering/prisma.md`.
- Foreign keys ONLY where the design says: `user_permissions.userId` →
  users (`onDelete: Cascade`), `refresh_tokens.userId` → users (default
  `Restrict` — the design marks cascade on user_permissions only).
  `auth_events.userId`, `user_permissions.grantedBy` and
  `refresh_tokens.replacedById` stay soft UUID columns — the audit log must
  survive user deletion, and a self-referencing FK would complicate token
  rotation ordering.
- `user_permissions` gets no extra index beyond its composite PK: its
  leftmost column is `user_id`, so the "index every foreign key" rule is
  covered by the PK itself.
- `@unique` on `email`, `phone` and `refresh_tokens.tokenHash` produces the
  unique constraints in the generated migration (`users_email_key`,
  `users_phone_key`, `refresh_tokens_token_hash_key`); all designed indexes
  land natively (`users_role_status_idx`, the three `refresh_tokens`
  indexes, the two `auth_events` list-filter indexes). The verified
  migration is `20261109100439_init`.

### 2. `Timestamptz(6)` bancassurance: the accepted ADR wins over the steering sketch

`.kiro/steering/prisma.md` says "Timestamps @db.Timestamptz(3)" while
ADR-002 — the accepted pattern of record — and every M0 table use
`@db.Timestamptz(6)`. Consistency with the existing six tables won: the auth
tables use `Timestamptz(6)`. The steering line predates M0.6 and should be
corrected to match ADR-002 (noted for the next steering review; not edited
here because steering docs are the owner's).

### 3. Permission catalog: grouped const + flat list + `isPermission,` pinned by tests

`libs/common/src/permissions.ts` exports:

- `PERMISSIONS` — the catalog grouped by design module (users, inventory,
  procurement, production, sales, hr, finance, reports), `as const`;
- `PermissionModule`, `Permission` types derived from the const;
- `ALL_PERMISSIONS` — the flat readonly list;
- `isPermission(value)` — set-membership guard for every boundary that
  accepts a permission string (M1.6 RPC validation, M1.7 gateway guards).

`permissions.spec.ts` pins the catalog to a literal copy of the design table
(exact object equality), asserts the flat list matches with no duplicates,
and exercises `isPermission`. The design file remains the human truth; the
test is the mechanical tripwire.

### 4. Seed mechanics: plain `.mjs` over the `pg` driver, not the generated client

`apps/auth/prisma/seed.mjs` runs as bare Node ESM:

- The `prisma-client` generator emits TypeScript with `.js` specifiers into
  gitignored output (ADR-002) — a bare Node seed cannot import it without a
  build or a TS-runner dependency (tsx would be a new dependency only this
  task needs). `pg` is already a production dependency, so the seed runs in
  the dev shell, the container and CI with zero provisioning.
- The SQL mirrors the one migration that creates the tables
  (`INSERT … ON CONFLICT (email) DO NOTHING`), executed in one transaction.
- Idempotency is by construction: a second run hits the email conflict and
  inserts nothing; `ROLLBACK` + a follow-up query report the existing row
  (role, status) and exit 0. Re-running never resurrects a demoted or
  suspended admin.
- A phone collision with a DIFFERENT email violates `users_phone_key` and
  fails loudly (exit 1) instead of being swallowed by `DO NOTHING` — a
  bootstrap configuration error is a genuine error.
- Validation stays bootstrap-cheap: email presence + ≤254 chars, E.164
  phone (`^\+[1-9]\d{1,14}$`), name 1–120 chars. Full normalization
  (trim/case/libphonenumber) arrives with the OTP service (M1.2) where the
  design places it.
- The id is generated client-side as **RFC 9562 UUIDv7** matching the
  `@default(uuid(7))` convention (a 15-line helper; verified: 32 hex chars,
  version 7, variant 10x).

### 5. The bootstrap admin is created ACTIVE (owner decision)

The design's PENDING marks "invited or self-registered, not yet activated";
the seeded admin is neither — the operator provisions it explicitly. ACTIVE
means the admin can log in the moment the OTP flow exists (M1.4), with no
extra activation state between seed and first login.

### 6. `fullName` comes from an optional `BOOTSTRAP_ADMIN_NAME` (owner decision)

The project's definition of done requires configuration through
environment variables; a hardcoded name would violate it. Default fallback:
`Bootstrap Admin` — the seed runs with just EMAIL and PHONE, as the task
specifies.

### 7. `db:seed -- <svc>` joins the script row, loop-driven like every other command

- `scripts/prisma-loop.mjs` gains the `db-seed` command (`prisma db seed`),
  mapped to `<SVC>_DATABASE_URL` → `DATABASE_URL` exactly like the migrate
  commands, and `package.json` gains `"db:seed"`.
- Each service opts in via its own `prisma.config.ts`
  (`migrations: { seed: 'node prisma/seed.mjs' }`); a service without a seed
  simply has no `seed.mjs`. `apps/auth/prisma.config.ts` is the first to
  carry it.
- The design's 16-libs scripts row was updated in `docs/_source/design.md`
  and regenerated (definition of done: "the matching design file is updated
  if it deviates") — `db:seed -- <svc>` now appears between `db:deploy` and
  `infra:up`.

## Consequences

- Every future service copies the same three-step pattern: `gen:service`,
  schema file(s), `npm run db:migrate -- <svc> -- --name init`; a carousel of
  per-service seeds rides on the same loop command.
- The seed is deliberately outside PrismaCI's client path: if a migration
  ever changes column names, the seed's SQL must be updated by hand — the
  same one file, kept adjacent to the migration it mirrors.
- `BOOTSTRAP_ADMIN_*` values are deploy configuration (like
  `DATABASE_URL`), never repo state; `.env.example` documents them.
- The local compose volume predates the ADR-002 `CREATEDB` grant: roles
  created before M0.6 lack it and `migrate dev` fails with P3014 until
  `ALTER ROLE … CREATEDB` is applied once (the volume-init script already
  grants it on fresh volumes).

## References

- `docs/design/04-auth.md` (tables, enums, permission catalog, admin rules)
- `docs/tasks/m1.md` (M1.1 scope), `docs/tasks/m1.1-verification.md`
  (real output)
- `docs/adr/002-prisma-pattern.md` (per-service Prisma pattern, generated
  client layout), `docs/adr/007-service-scaffolding.md` (generator)
- `.kiro/steering/prisma.md` (naming, uuid(7), enums), ADR-008
  (the CI gate that now runs the new integration test)

---

**Date**: 2026-11-09
**Participants**: GLM (OpenCode agent, implementation), lab owner (approval)
