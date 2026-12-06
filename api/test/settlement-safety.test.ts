import { beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { supabase } from '../src/supabase.js';
import { authHeaders, createAccount, fundAccount, getApp, uniqueKey } from './helpers.js';

// Regression tests for the 6 Dec 2026 code-health review's top findings:
//  1. a concurrent capture + reverse (or payout settle + fail) could both post to the ledger,
//     because each path used its own idempotency key and the status check happened in app code
//     before the post, outside any lock;
//  2. a caller-chosen idempotency key could collide with a derived "<key>:hold" key, so
//     post_guarded_debit returned someone else's transaction and skipped the balance check.

const RACE_ROUNDS = 5;

async function balanceOf(app: FastifyInstance, accountId: string): Promise<number> {
  const res = await app.inject({ method: 'GET', url: `/api/accounts/${accountId}`, headers: authHeaders() });
  if (res.statusCode !== 200) throw new Error(`balanceOf failed: ${res.statusCode} ${res.body}`);
  const body = res.json();
  return Number(body.balance_cents ?? body.account?.balance_cents);
}

// Every ledger transaction that belongs to one payout / authorization carries the caller's
// idempotency key somewhere in its own key (hold, settle, fail, capture, reverse).
async function transactionsFor(callerKey: string): Promise<string[]> {
  const { data, error } = await supabase
    .from('transactions')
    .select('idempotency_key')
    .like('idempotency_key', `%${callerKey}%`);
  if (error) throw new Error(error.message);
  return (data ?? []).map((t) => t.idempotency_key as string);
}

async function issueCard(app: FastifyInstance, accountId: string) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/cards',
    headers: authHeaders(),
    payload: { idempotencyKey: uniqueKey('card'), accountId },
  });
  if (res.statusCode !== 201) throw new Error(`issueCard failed: ${res.statusCode} ${res.body}`);
  return res.json();
}

describe('settlement races', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await getApp();
  });

  it('a concurrent capture and reverse post exactly one settlement to the ledger', async () => {
    for (let round = 0; round < RACE_ROUNDS; round++) {
      const account = await createAccount(app, 'supplier');
      await fundAccount(app, account.id, 10000);
      const card = await issueCard(app, account.id);
      const authKey = uniqueKey('race-capture-reverse');

      const auth = await app.inject({
        method: 'POST',
        url: `/api/cards/${card.id}/authorize`,
        headers: authHeaders(),
        payload: { idempotencyKey: authKey, amountCents: 1000, merchant: 'Race Store' },
      });
      expect(auth.json().status).toBe('authorized');
      const authId = auth.json().id;

      const [capture, reverse] = await Promise.all([
        app.inject({ method: 'POST', url: `/api/cards/authorizations/${authId}/capture`, headers: authHeaders() }),
        app.inject({ method: 'POST', url: `/api/cards/authorizations/${authId}/reverse`, headers: authHeaders() }),
      ]);
      expect(capture.statusCode).toBe(200);
      expect(reverse.statusCode).toBe(200);
      // Both callers see the same terminal state.
      expect(capture.json().status).toBe(reverse.json().status);

      const final = capture.json().status as 'captured' | 'reversed';
      expect(['captured', 'reversed']).toContain(final);

      // The hold plus exactly one settlement, never both a capture and a reverse.
      expect(await transactionsFor(authKey)).toHaveLength(2);
      expect(await balanceOf(app, account.id)).toBe(final === 'captured' ? 9000 : 10000);
    }
  });

  it('a concurrent payout settle and fail post exactly one settlement to the ledger', async () => {
    for (let round = 0; round < RACE_ROUNDS; round++) {
      const account = await createAccount(app, 'supplier');
      await fundAccount(app, account.id, 10000);
      const payoutKey = uniqueKey('race-settle-fail');

      const create = await app.inject({
        method: 'POST',
        url: '/api/payouts',
        headers: authHeaders(),
        payload: { idempotencyKey: payoutKey, accountId: account.id, amountCents: 4000 },
      });
      expect(create.statusCode).toBe(201);
      const payoutId = create.json().id;

      const [settle, fail] = await Promise.all([
        app.inject({
          method: 'POST',
          url: `/api/payouts/${payoutId}/webhook`,
          headers: authHeaders(),
          payload: { status: 'settled' },
        }),
        app.inject({
          method: 'POST',
          url: `/api/payouts/${payoutId}/webhook`,
          headers: authHeaders(),
          payload: { status: 'failed', failureReason: 'race-test' },
        }),
      ]);
      expect(settle.statusCode).toBe(200);
      expect(fail.statusCode).toBe(200);
      expect(settle.json().status).toBe(fail.json().status);

      const final = settle.json().status as 'settled' | 'failed';
      expect(['settled', 'failed']).toContain(final);

      expect(await transactionsFor(payoutKey)).toHaveLength(2);
      expect(await balanceOf(app, account.id)).toBe(final === 'settled' ? 6000 : 10000);
    }
  });
});

describe('idempotency key namespaces', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await getApp();
  });

  it('a split payment keyed "<k>:hold" cannot make a later payout keyed "<k>" skip the balance check', async () => {
    const empty = await createAccount(app, 'supplier'); // balance 0
    const funder = await createAccount(app, 'business');
    const recipient = await createAccount(app, 'supplier');
    const k = uniqueKey('collide');

    // Whether or not the API accepts this key, it must not open a hole for the payout below.
    await app.inject({
      method: 'POST',
      url: '/api/payments/split',
      headers: authHeaders(),
      payload: {
        idempotencyKey: `${k}:hold`,
        sourceAccountId: funder.id,
        amountCents: 5000,
        splits: [{ accountId: recipient.id, amountCents: 5000 }],
      },
    });

    const payout = await app.inject({
      method: 'POST',
      url: '/api/payouts',
      headers: authHeaders(),
      payload: { idempotencyKey: k, accountId: empty.id, amountCents: 5000 },
    });

    expect(payout.statusCode).toBe(400);
    expect(payout.json().error).toMatch(/insufficient_funds/);
    expect(await balanceOf(app, empty.id)).toBe(0);

    const { data: rows } = await supabase.from('payouts').select('id').eq('idempotency_key', k);
    expect(rows ?? []).toHaveLength(0);
  });

  it('a payout and a card authorization with the same caller key each post their own hold', async () => {
    const account = await createAccount(app, 'supplier');
    await fundAccount(app, account.id, 10000);
    const card = await issueCard(app, account.id);
    const k = uniqueKey('shared-key');

    const payout = await app.inject({
      method: 'POST',
      url: '/api/payouts',
      headers: authHeaders(),
      payload: { idempotencyKey: k, accountId: account.id, amountCents: 3000 },
    });
    expect(payout.statusCode).toBe(201);

    const auth = await app.inject({
      method: 'POST',
      url: `/api/cards/${card.id}/authorize`,
      headers: authHeaders(),
      payload: { idempotencyKey: k, amountCents: 2000, merchant: 'Shared Key Store' },
    });
    expect(auth.json().status).toBe('authorized');
    expect(auth.json().hold_transaction_id).not.toBe(payout.json().hold_transaction_id);

    // 10000 - 3000 payout hold - 2000 card hold
    expect(await balanceOf(app, account.id)).toBe(5000);
  });

  it('rejects a caller key containing ":" (reserved for derived ledger keys)', async () => {
    const funder = await createAccount(app, 'business');
    const recipient = await createAccount(app, 'supplier');

    const res = await app.inject({
      method: 'POST',
      url: '/api/payments/split',
      headers: authHeaders(),
      payload: {
        idempotencyKey: `${uniqueKey('colon')}:hold`,
        sourceAccountId: funder.id,
        amountCents: 100,
        splits: [{ accountId: recipient.id, amountCents: 100 }],
      },
    });
    expect(res.statusCode).toBe(400);
  });

  it('a split payment replayed with the same key but a different amount is refused with 409', async () => {
    const funder = await createAccount(app, 'business');
    const recipient = await createAccount(app, 'supplier');
    const key = uniqueKey('replay-different-body');
    const body = (amountCents: number) => ({
      idempotencyKey: key,
      sourceAccountId: funder.id,
      amountCents,
      splits: [{ accountId: recipient.id, amountCents }],
    });

    const first = await app.inject({ method: 'POST', url: '/api/payments/split', headers: authHeaders(), payload: body(500) });
    expect(first.statusCode).toBe(201);
    const same = await app.inject({ method: 'POST', url: '/api/payments/split', headers: authHeaders(), payload: body(500) });
    expect(same.statusCode).toBe(201);
    expect(same.json().transactionId).toBe(first.json().transactionId);

    const different = await app.inject({ method: 'POST', url: '/api/payments/split', headers: authHeaders(), payload: body(900) });
    expect(different.statusCode).toBe(409);
    expect(await balanceOf(app, recipient.id)).toBe(500);
  });

  it('post_guarded_debit refuses to reuse a key that belongs to a different transaction', async () => {
    const empty = await createAccount(app, 'supplier');
    const funder = await createAccount(app, 'business');
    const recipient = await createAccount(app, 'supplier');
    const key = `legacy-${uniqueKey('db-guard')}:hold`;

    // Plant a transaction under the key directly (as legacy data or a bypassed API might).
    const { error: plantError } = await supabase.rpc('post_transaction', {
      p_idempotency_key: key,
      p_description: 'planted',
      p_entries: [
        { account_id: funder.id, amount_cents: -5000 },
        { account_id: recipient.id, amount_cents: 5000 },
      ],
    });
    expect(plantError).toBeNull();

    const { data, error } = await supabase.rpc('post_guarded_debit', {
      p_idempotency_key: key,
      p_description: 'should not reuse',
      p_debit_account_id: empty.id,
      p_credit_account_id: recipient.id,
      p_amount_cents: 5000,
    });
    expect(data).toBeNull();
    expect(error?.message).toMatch(/idempotency_key_conflict/);
  });
});

describe('split payments and system accounts', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await getApp();
  });

  async function systemAccountId(name: string): Promise<string> {
    const { data, error } = await supabase.from('accounts').select('id').eq('type', 'system').eq('name', name).single();
    if (error) throw new Error(error.message);
    return data.id as string;
  }

  it('rejects a split payment that credits a system account', async () => {
    const funder = await createAccount(app, 'business');
    const clearing = await systemAccountId('Payouts Clearing');
    const before = await balanceOf(app, clearing);

    const res = await app.inject({
      method: 'POST',
      url: '/api/payments/split',
      headers: authHeaders(),
      payload: {
        idempotencyKey: uniqueKey('split-to-system'),
        sourceAccountId: funder.id,
        amountCents: 700,
        splits: [{ accountId: clearing, amountCents: 700 }],
      },
    });
    expect(res.statusCode).toBe(400);
    expect(await balanceOf(app, clearing)).toBe(before);
    expect(await balanceOf(app, funder.id)).toBe(0);
  });

  it('rejects a split payment drawn from a system account', async () => {
    const recipient = await createAccount(app, 'supplier');
    const holds = await systemAccountId('Card Holds');

    const res = await app.inject({
      method: 'POST',
      url: '/api/payments/split',
      headers: authHeaders(),
      payload: {
        idempotencyKey: uniqueKey('split-from-system'),
        sourceAccountId: holds,
        amountCents: 700,
        splits: [{ accountId: recipient.id, amountCents: 700 }],
      },
    });
    expect(res.statusCode).toBe(400);
    expect(await balanceOf(app, recipient.id)).toBe(0);
  });

  it('rejects a split payment to an account that does not exist', async () => {
    const funder = await createAccount(app, 'business');

    const res = await app.inject({
      method: 'POST',
      url: '/api/payments/split',
      headers: authHeaders(),
      payload: {
        idempotencyKey: uniqueKey('split-missing'),
        sourceAccountId: funder.id,
        amountCents: 700,
        splits: [{ accountId: '00000000-0000-0000-0000-000000000000', amountCents: 700 }],
      },
    });
    expect(res.statusCode).toBe(400);
    expect(await balanceOf(app, funder.id)).toBe(0);
  });
});
