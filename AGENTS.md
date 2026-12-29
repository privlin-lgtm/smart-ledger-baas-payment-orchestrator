# AGENTS.md

Only what the code doesn't tell you. See `README.md` for the design and API, and
`api/test/README.md` for the test setup.

## Commands (from the repo root)

- `npm ci`, then `npm run build:api` and `npm run build:web`. The builds are also the type checks; there is no linter.
- `npm test --workspace=api` runs the API tests. They need the local stack below.
- `npm run dev:api` (port 8787) and `npm run dev:web` (port 5173).
- CI runs the builds, `npm audit --audit-level=high` and the API tests.

## Database

- Use a local Supabase stack: `supabase start` (needs Docker). `api/test/README.md` has the exact
  command and how to write `api/.env.test` from it.
- Never point the tests or `npm run seed` at a hosted database. Ledger rows can't be edited or
  deleted, so whatever they write is permanent.
- The guard in `api/test/env-guard.ts` covers the tests only, not the seed. The seed writes through
  the API at `API_URL` (default `http://localhost:8787`), so it lands in whatever database that API
  uses. A local API can still be using the hosted one through `api/.env`. Before seeding, start the
  API with `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` exported from the local stack; exported
  values win over `api/.env`.
- Schema changes go in a new file in `supabase/migrations/`. Never edit an existing migration.

## Limits

- Merging is Paul's call: never merge a pull request or turn on auto-merge.
- Never push to the default branch.
- Merge commits only, no force-push or rebase.
- Never read `.env` files.
