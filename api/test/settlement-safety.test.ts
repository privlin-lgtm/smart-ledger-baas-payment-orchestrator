import { beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { supabase } from '../src/supabase.js';
import { authHeaders, balanceOf, createAccount, fundAccount, getApp, issueCard, uniqueKey } from './helpers.js';

// Regression tests for the 6 Dec 2026 code-health review's top findings:
//  1. a concurrent capture + reverse (or payout settle + fail) could both post to the ledger,
//     because each path used its own idempotency key and the status check happened in app code
//     before the post, outside any lock;
//  2. a caller-chosen idempotency key could collide with a derived "<key>:hold" key, so
//     post_guarded_debit returned someone else's transaction and skipped the balance check.

const RACE_ROUNDS = 5;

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

  it('rejects a caller key in a reserved namespace, but accepts other keys with ":"', async () => {
    const funder = await createAccount(app, 'business');
    const recipient = await createAccount(app, 'supplier');
    const split = (idempotencyKey: string) =>
      app.inject({
        method: 'POST',
        url: '/api/payments/split',
        headers: authHeaders(),
        payload: { idempotencyKey, sourceAccountId: funder.id, amountCents: 100, splits: [{ accountId: recipient.id, amountCents: 100 }] },
      });

    expect((await split(`payout:${uniqueKey('reserved')}:hold`)).statusCode).toBe(400);
    expect((await split(`card-auth:${uniqueKey('reserved')}:hold`)).statusCode).toBe(400);
    expect((await split(`order:${uniqueKey('colon-ok')}`)).statusCode).toBe(201);
  });

  it('a payout or card authorization replayed with a different request is refused with 409', async () => {
    const account = await createAccount(app, 'supplier');
    await fundAccount(app, account.id, 10000);
    const card = await issueCard(app, account.id);
    const payoutKey = uniqueKey('payout-replay');
    const authKey = uniqueKey('auth-replay');

    const payout = (amountCents: number) =>
      app.inject({ method: 'POST', url: '/api/payouts', headers: authHeaders(), payload: { idempotencyKey: payoutKey, accountId: account.id, amountCents } });
    expect((await payout(1000)).statusCode).toBe(201);
    expect((await payout(1000)).statusCode).toBe(200);
    expect((await payout(2000)).statusCode).toBe(409);

    const authorize = (amountCents: number) =>
      app.inject({
        method: 'POST',
        url: `/api/cards/${card.id}/authorize`,
        headers: authHeaders(),
        payload: { idempotencyKey: authKey, amountCents, merchant: 'Replay Store' },
      });
    expect((await authorize(500)).statusCode).toBe(201);
    expect((await authorize(500)).statusCode).toBe(200);
    expect((await authorize(900)).statusCode).toBe(409);

    expect(await balanceOf(app, account.id)).toBe(8500);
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

  it('post_transaction treats a replay in a different currency as a conflict', async () => {
    const funder = await createAccount(app, 'business');
    const recipient = await createAccount(app, 'supplier');
    const key = uniqueKey('currency');
    const entries = (currency: string) => [
      { account_id: funder.id, amount_cents: -300, currency },
      { account_id: recipient.id, amount_cents: 300, currency },
    ];
    const first = await supabase.rpc('post_transaction', { p_idempotency_key: key, p_description: 'usd', p_entries: entries('USD') });
    expect(first.error).toBeNull();
    const again = await supabase.rpc('post_transaction', { p_idempotency_key: key, p_description: 'usd', p_entries: entries('USD') });
    expect(again.data).toBe(first.data);
    const eur = await supabase.rpc('post_transaction', { p_idempotency_key: key, p_description: 'eur', p_entries: entries('EUR') });
    expect(eur.error?.message).toMatch(/idempotency_key_conflict/);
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

describe('same-key requests arriving together', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await getApp();
  });

  it('two identical split payments get the same transaction, posted once', async () => {
    const funder = await createAccount(app, 'business');
    const recipient = await createAccount(app, 'supplier');
    const payload = {
      idempotencyKey: uniqueKey('same-split'),
      sourceAccountId: funder.id,
      amountCents: 400,
      splits: [{ accountId: recipient.id, amountCents: 400 }],
    };
    const [a, b] = await Promise.all([
      app.inject({ method: 'POST', url: '/api/payments/split', headers: authHeaders(), payload }),
      app.inject({ method: 'POST', url: '/api/payments/split', headers: authHeaders(), payload }),
    ]);
    expect([a.statusCode, b.statusCode]).toEqual([201, 201]);
    expect(a.json().transactionId).toBe(b.json().transactionId);
    expect(await balanceOf(app, recipient.id)).toBe(400);
  });

  it('two identical payouts that only fit once both return the one payout', async () => {
    const account = await createAccount(app, 'supplier');
    await fundAccount(app, account.id, 1000);
    const payload = { idempotencyKey: uniqueKey('same-payout'), accountId: account.id, amountCents: 800 };
    const [a, b] = await Promise.all([
      app.inject({ method: 'POST', url: '/api/payouts', headers: authHeaders(), payload }),
      app.inject({ method: 'POST', url: '/api/payouts', headers: authHeaders(), payload }),
    ]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 201]);
    expect(a.json().id).toBe(b.json().id);
    expect(await balanceOf(app, account.id)).toBe(200);
  });

  it('two identical card authorizations that only fit once both return the one authorization', async () => {
    const account = await createAccount(app, 'supplier');
    await fundAccount(app, account.id, 1000);
    const card = await issueCard(app, account.id);
    const payload = { idempotencyKey: uniqueKey('same-auth'), amountCents: 800, merchant: 'Twice Store' };
    const [a, b] = await Promise.all([
      app.inject({ method: 'POST', url: `/api/cards/${card.id}/authorize`, headers: authHeaders(), payload }),
      app.inject({ method: 'POST', url: `/api/cards/${card.id}/authorize`, headers: authHeaders(), payload }),
    ]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 201]);
    expect(a.json().id).toBe(b.json().id);
    expect(a.json().status).toBe('authorized');
    expect(await balanceOf(app, account.id)).toBe(200);
  });
});

describe('records opened before the key change', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await getApp();
  });

  async function systemId(name: string): Promise<string> {
    const { data, error } = await supabase.from('accounts').select('id').eq('type', 'system').eq('name', name).single();
    if (error) throw new Error(error.message);
    return data.id as string;
  }

  it('a payout whose old-format settlement was already posted adopts it instead of posting again', async () => {
    const account = await createAccount(app, 'supplier');
    await fundAccount(app, account.id, 5000);
    const key = uniqueKey('legacy-payout');
    const create = await app.inject({ method: 'POST', url: '/api/payouts', headers: authHeaders(), payload: { idempotencyKey: key, accountId: account.id, amountCents: 2000 } });
    expect(create.statusCode).toBe(201);

    // The old code posted '<key>:settle' and then failed to update the payout row.
    const legacy = await supabase.rpc('post_transaction', {
      p_idempotency_key: `${key}:settle`,
      p_description: 'legacy settle',
      p_entries: [
        { account_id: await systemId('Payouts Clearing'), amount_cents: -2000 },
        { account_id: await systemId('External Bank Rail'), amount_cents: 2000 },
      ],
    });
    expect(legacy.error).toBeNull();

    const late = await app.inject({
      method: 'POST',
      url: `/api/payouts/${create.json().id}/webhook`,
      headers: authHeaders(),
      payload: { status: 'failed', failureReason: 'late' },
    });
    expect(late.json().status).toBe('settled'); // the money already left; the record follows it
    expect(late.json().settlement_transaction_id).toBe(legacy.data);
    expect(await balanceOf(app, account.id)).toBe(3000);
  });

  it('a card authorization whose old-format capture was already posted adopts it', async () => {
    const account = await createAccount(app, 'supplier');
    await fundAccount(app, account.id, 5000);
    const card = await issueCard(app, account.id);
    const key = uniqueKey('legacy-auth');
    const auth = await app.inject({
      method: 'POST',
      url: `/api/cards/${card.id}/authorize`,
      headers: authHeaders(),
      payload: { idempotencyKey: key, amountCents: 1000, merchant: 'Legacy Store' },
    });
    expect(auth.json().status).toBe('authorized');

    const legacy = await supabase.rpc('post_transaction', {
      p_idempotency_key: `${key}:capture`,
      p_description: 'legacy partial capture',
      p_entries: [
        { account_id: await systemId('Card Holds'), amount_cents: -1000 },
        { account_id: await systemId('Card Network Settlement'), amount_cents: 600 },
        { account_id: account.id, amount_cents: 400 },
      ],
    });
    expect(legacy.error).toBeNull();

    const reverse = await app.inject({ method: 'POST', url: `/api/cards/authorizations/${auth.json().id}/reverse`, headers: authHeaders() });
    expect(reverse.json().status).toBe('captured');
    expect(Number(reverse.json().captured_amount_cents)).toBe(600);
    expect(reverse.json().settlement_transaction_id).toBe(legacy.data);
    expect(await balanceOf(app, account.id)).toBe(4400);
  });

  it('retrying a payout whose old-format hold was posted reuses that hold', async () => {
    const account = await createAccount(app, 'supplier');
    await fundAccount(app, account.id, 5000);
    const key = uniqueKey('legacy-hold');

    // The old code posted '<key>:hold' and then failed to insert the payout row.
    const legacy = await supabase.rpc('post_guarded_debit', {
      p_idempotency_key: `${key}:hold`,
      p_description: 'legacy hold',
      p_debit_account_id: account.id,
      p_credit_account_id: await systemId('Payouts Clearing'),
      p_amount_cents: 3000,
    });
    expect(legacy.error).toBeNull();

    const retry = await app.inject({ method: 'POST', url: '/api/payouts', headers: authHeaders(), payload: { idempotencyKey: key, accountId: account.id, amountCents: 3000 } });
    expect(retry.statusCode).toBe(201);
    expect(retry.json().hold_transaction_id).toBe(legacy.data);
    expect(await balanceOf(app, account.id)).toBe(2000);
  });
});
