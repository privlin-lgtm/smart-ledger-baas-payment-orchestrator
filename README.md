# Smart Ledger — BaaS Payment Orchestrator (MVP)

An embeddable sub-ledger for platforms that route split payments between
multiple parties (e.g. a marketplace paying a supplier and taking a platform
fee out of the same order). Built to demonstrate fintech-grade handling of
multi-party ledgers: atomic double-entry postings, idempotent writes, and an
immutable audit trail — the core plumbing a BaaS/card-issuance integration
would sit on top of.

## Architecture

- **Database — Supabase (Postgres)**
  - `accounts` — platform / supplier / business sub-accounts.
  - `transactions` — one row per logical financial event, keyed by a caller-supplied
    `idempotency_key` (unique).
  - `ledger_entries` — append-only, signed double-entry rows. A transaction's
    entries must sum to zero; both tables have `BEFORE UPDATE OR DELETE`
    triggers that reject mutation outright, so history can only be added to,
    never edited.
  - `post_transaction(...)` — a `SECURITY INVOKER`, search-path-pinned Postgres
    function that posts a transaction's entries atomically, validates the
    zero-sum invariant, and returns the existing transaction id on a replayed
    idempotency key instead of double-posting. A replay only counts if its
    ledger entries are identical; reusing a key for a different posting raises
    `idempotency_key_conflict` (the API answers `409`).
  - `accounts.balance_cents` — maintained by a trigger on every `ledger_entries`
    insert (`account_balances` just reads it) rather than aggregating the whole
    ledger on every read.
  - `post_guarded_debit(...)` — used by payouts and card authorizations (not
    manual split payments, which intentionally allow an account to go
    negative). Locks the debited account's row for the rest of the
    transaction before checking its balance, so two concurrent requests
    against the same account can't both read the same starting balance and
    both post — the second waits for the first to commit, then sees the
    updated balance.
  - `settle_payout(...)` / `settle_card_authorization(...)` — lock the payout
    or authorization row (`SELECT ... FOR UPDATE`), check it is still open,
    post the settlement and update the row in one database transaction. A
    concurrent settle + fail (or capture + reverse) can't both post: the second
    caller waits, sees the terminal status and posts nothing.
  - `payouts` — the operational lifecycle of a simulated payout to an external
    bank rail (`processing` → `settled` | `failed`). Unlike the ledger this row
    is mutable (status advances as the simulated processor "calls back"), but
    every transition is backed by an immutable ledger transaction
    (`hold_transaction_id`, `settlement_transaction_id`), so the money movement
    itself stays fully auditable.
  - `cards` — simulated virtual cards issued against an account. Only a fake
    `last4` is ever generated or stored — never a full PAN/CVV, matching how a
    real card-issuing API keeps that out of your systems entirely (PCI scope).
    An optional `spend_limit_cents` caps a single authorization.
  - `card_authorizations` — a card transaction's lifecycle: `authorized` (funds
    held) → `captured` (merchant paid) or `reversed` (hold released), or
    `declined` outright with no ledger impact. Same hold/settle pattern as
    payouts, but the authorization decision is synchronous — approved or
    declined immediately, like a real card network's sub-second response,
    rather than an async callback.
  - Four seeded `system`-type accounts — `Payouts Clearing`, `External Bank
    Rail`, `Card Holds`, `Card Network Settlement` — are the ledger-internal
    rails money moves through; the API rejects (`400`) a split payment that
    names one as its source or a recipient.
  - RLS is enabled on every table with **no policies**, so `anon`/`authenticated`
    have zero access by default — all reads/writes are mediated by the API below.

- **API — `/api` (Fastify + TypeScript)**
  - Talks to Postgres with the Supabase **service role** key (server-side only).
  - Every request (except `GET /health`) requires an `x-api-key` header matching
    `API_KEY`, and is rate-limited (`RATE_LIMIT_MAX` per minute per IP).
  - Validates all input with `zod` before it reaches the database.
  - `POST /api/payments/split` builds a balanced entry set (source account
    debited the full amount, each split recipient credited their share) and
    posts it through `post_transaction`.
  - `POST /api/payouts` holds funds immediately (source account → Payouts
    Clearing, one balanced transaction) and schedules a simulated async
    settlement — a stand-in for calling a real BaaS provider's transfer API and
    waiting for their webhook.
  - `POST /api/payouts/:id/webhook` simulates that provider's callback (also
    used internally by the automatic timer): on `settled` it moves funds from
    Payouts Clearing to External Bank Rail; on `failed` it reverses the hold
    back to the source account. Idempotent — a payout no longer `processing` is
    left untouched, so a duplicate/late callback can't double-post.
  - `POST /api/cards/:id/authorize` decides synchronously: declines outright
    (frozen/canceled card, over the card's limit, insufficient account balance)
    with no ledger entry at all, or approves and holds funds against Card Holds.
  - `POST /api/cards/authorizations/:id/capture` (optionally partial — the
    difference is released back to the account) and `.../reverse` settle or
    void an authorization; both are idempotent the same way the payout webhook
    is, and a terminal authorization can't be captured after being reversed
    (or vice versa).

- **Web — `/web` (React + Vite)**
  - Minimal console: create accounts, see live balances, post a split payment,
    request a payout and watch it settle or fail in real time (polls while any
    payout is `processing`), issue cards and manage their status, run card
    authorizations and capture/reverse them, browse recent transactions.

## Setup

1. Install dependencies from the repo root:

   ```bash
   npm install
   ```

2. **Create the database.** smart-ledger runs in its own Supabase project. On a
   new project, apply the schema first: run every file in
   [`supabase/migrations/`](supabase/migrations) against it, in filename order
   (via the Supabase SQL editor, `supabase db push`, or the `apply_migration`
   MCP tool). Then set `SUPABASE_URL` in `api/.env` to that project's URL. To
   carry existing data over from another project, follow
   [`docs/supabase-move.md`](docs/supabase-move.md) instead: a plain copy
   double-counts balances.

3. Fill in `api/.env` (copy from `api/.env.example` if it doesn't exist yet):
   - `SUPABASE_SERVICE_ROLE_KEY` — Supabase Dashboard → Project Settings → API
     → Service role secret.
   - `API_KEY` — any random string every API request must send back as the
     `x-api-key` header. Generate one with:
     ```bash
     node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"
     ```
   **Do not commit `api/.env` or share these values** — the service role key
   bypasses Row Level Security entirely.

4. Fill in `web/.env` with `VITE_API_KEY` set to the **same** value as the
   API's `API_KEY`.

5. Run both apps (two terminals):

   ```bash
   npm run dev:api   # http://localhost:8787
   npm run dev:web   # http://localhost:5173
   ```

6. Run the API test suite (see [`api/test/README.md`](api/test/README.md) for
   what it does and does not cover):

   ```bash
   npm test --workspace=api
   ```

## API reference

Every request needs an `x-api-key: <API_KEY>` header (except `GET /health`).
List endpoints (`transactions`, `payouts`, `cards`, `cards/authorizations`)
accept `?limit=` (max 200, default 50) and `?before=<ISO timestamp>` for
cursor pagination.

| Method | Path                      | Purpose                                        |
| ------ | ------------------------- | ----------------------------------------------- |
| GET    | `/api/accounts`            | List accounts with derived balances             |
| GET    | `/api/accounts/:id`        | One account + its 50 most recent entries        |
| POST   | `/api/accounts`            | Create an account (`name`, `type`)              |
| POST   | `/api/payments/split`      | Post a balanced split-payment transaction       |
| GET    | `/api/transactions`        | List recent transactions                        |
| GET    | `/api/transactions/:id`    | One transaction + its ledger entries            |
| POST   | `/api/payouts`             | Request a payout (holds funds, schedules settlement) |
| GET    | `/api/payouts`             | List recent payouts                             |
| GET    | `/api/payouts/:id`         | One payout                                      |
| POST   | `/api/payouts/:id/webhook` | Simulate the bank rail's settlement callback     |
| POST   | `/api/cards`               | Issue a simulated virtual card                  |
| GET    | `/api/cards`               | List cards                                      |
| GET    | `/api/cards/:id`           | One card + its authorizations                   |
| POST   | `/api/cards/:id/freeze`    | Freeze a card (blocks future authorizations)    |
| POST   | `/api/cards/:id/unfreeze`  | Reactivate a frozen card                        |
| POST   | `/api/cards/:id/cancel`    | Cancel a card (terminal)                        |
| POST   | `/api/cards/:id/authorize` | Attempt a card authorization (sync approve/decline) |
| GET    | `/api/cards/authorizations` | List recent authorizations across all cards    |
| POST   | `/api/cards/authorizations/:id/capture` | Capture (optionally partial) an authorization |
| POST   | `/api/cards/authorizations/:id/reverse` | Void an authorization, releasing the hold |

`POST /api/payments/split` body:

```json
{
  "idempotencyKey": "unique-per-attempt",
  "description": "Order #1042",
  "sourceAccountId": "<business account uuid>",
  "amountCents": 10000,
  "splits": [
    { "accountId": "<supplier account uuid>", "amountCents": 9000, "kind": "payout" },
    { "accountId": "<platform account uuid>", "amountCents": 1000, "kind": "fee" }
  ]
}
```

Retrying the same `idempotencyKey` returns the original transaction instead of
posting a duplicate; retrying it with different amounts or accounts returns
`409`. The same holds for payouts and card authorizations: a retry returns the
original record, and a different request under a used key is a `409`.
Idempotency keys may not start with `payout:` or `card-auth:`, which are
reserved for the keys the API derives from yours (`payout:<key>:hold`,
`card-auth:<key>:capture` and so on), so a key you choose can never collide
with one of them.

`POST /api/payouts` body:

```json
{
  "idempotencyKey": "unique-per-attempt",
  "accountId": "<supplier account uuid>",
  "amountCents": 4000,
  "description": "Weekly supplier payout"
}
```

Returns `400` if the account doesn't have enough balance. Settlement timing
and outcome are controlled by env vars (`PAYOUT_SETTLEMENT_DELAY_MS_MIN/MAX`,
`PAYOUT_FAILURE_RATE`, default 15%) — or force it immediately for a demo via
`POST /api/payouts/:id/webhook` with `{"status": "settled"}` or
`{"status": "failed", "failureReason": "..."}`.

`POST /api/cards` body:

```json
{
  "idempotencyKey": "unique-per-attempt",
  "accountId": "<supplier account uuid>",
  "spendLimitCents": 5000
}
```

`spendLimitCents` is optional and caps a single authorization; omit it to bound
spending only by the account's ledger balance. `POST /api/cards/:id/authorize`
body:

```json
{ "idempotencyKey": "unique-per-attempt", "amountCents": 2500, "merchant": "Office Depot" }
```

The response's `status` is `authorized` or `declined` (with a `decline_reason`
of `card_frozen`, `card_canceled`, `card_limit_exceeded`, or
`insufficient_funds`) — both are `200`/`201` responses, not errors, since a
decline is a normal outcome for a card network.

## What's simulated vs. real

The ledger, balances, and audit trail are fully real (backed by actual
Postgres constraints and triggers, not just application code). The payout and
card-issuance engines each model a real BaaS provider's lifecycle entirely
within the ledger — payouts as an async hold → webhook → settle/fail, cards as
a synchronous authorize → capture/reverse — but no money actually leaves
anywhere, no card can be used outside this app, and there's no real bank or
card network integration behind either yet. That's the next layer this would
plug into.

## Known limitations

Deliberate scope cuts for this MVP, not oversights:

- **Auth is a single shared API key, not multi-tenant.** `x-api-key` proves
  "you're allowed to talk to this API at all" — it does not scope any account
  to a particular caller. A real multi-tenant deployment needs per-tenant
  credentials and RLS policies that key off them (today RLS is enabled on
  every table with no policies at all — only the service-role API server can
  read or write anything).
- **The API key ships in the browser bundle.** `web/src/api.ts` sends it from
  `VITE_API_KEY`, which anyone using the deployed dashboard can read out of
  their own network tab. It stops casual/drive-by discovery of the API; it is
  not a real per-user boundary.
- **The concurrency guard (`post_guarded_debit`) only covers payouts and card
  authorizations.** Split payments have no balance floor by design (a
  business account is allowed to go negative, modeling an implicit line of
  credit to the platform) — this is a modeling choice, not a gap in the same
  bug class as the one the guard fixes.
- **The test suite runs against a throwaway local Supabase stack**
  (`supabase start`), in CI and locally, never the demo or production project.
  See [`api/test/README.md`](api/test/README.md).

## Licence

All rights reserved, with one exception: you may read, clone, build and run this code to evaluate the work, in a non-production environment with test data only. Provided as is, without warranty. See [LICENSE](LICENSE) for the exact terms.
