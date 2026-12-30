# AGENTS.md

Only what the code doesn't tell you. See `README.md` for the design and API.

## Commands (from the repo root)

- `npm ci`, then `npm run build:api` and `npm run build:web`. The builds are also the type checks; there is no linter.
- `npm test --workspace=api` runs the API tests. They need the local stack below.
- `npm run dev:api` (port 8787) and `npm run dev:web` (port 5173).

## Database

- Use a local Supabase stack (`supabase start`, needs Docker). `api/test/README.md` has the exact
  command and the test setup.
- Never point the tests or `npm run seed` at a hosted database. Ledger rows can't be edited or
  deleted, so whatever they write is permanent.
- The guard in `api/test/env-guard.ts` doesn't cover the seed, which writes through the API at
  `API_URL` (default `http://localhost:8787`) to whatever database that API uses, possibly the
  hosted one in `api/.env`. Before seeding, start the API with the local stack's `SUPABASE_URL` and
  `SUPABASE_SERVICE_ROLE_KEY` exported; they win over `api/.env`.
- Schema changes go in a new file in `supabase/migrations/`. Never edit an existing migration.

## Limits

- Merging is Paul's call: never merge a pull request or turn on auto-merge.
- Never push to the default branch.
- Merge commits only, no force-push or rebase.
- Never read `.env` files.
