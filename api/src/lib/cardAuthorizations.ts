import { supabase } from '../supabase.js';
import { getSystemAccountId } from './systemAccounts.js';
import { holdIdempotencyKey } from './idempotency.js';

export function generateSimulatedCardDetails() {
  const now = new Date();
  return {
    last4: String(Math.floor(1000 + Math.random() * 9000)),
    exp_month: now.getMonth() + 1,
    exp_year: now.getFullYear() + 3,
  };
}

interface CardRow {
  id: string;
  account_id: string;
  status: 'active' | 'frozen' | 'canceled';
  spend_limit_cents: number | null;
}

interface AuthorizationRow {
  id: string;
  idempotency_key: string;
  card_id: string;
  account_id: string;
  amount_cents: number;
  status: 'authorized' | 'captured' | 'reversed' | 'declined';
}

// Synchronous decision, like a real card network's sub-second authorization response —
// unlike a payout, there's no async callback: the card is either approved and held or
// declined right here.
export async function authorizeCard(
  cardId: string,
  input: { idempotencyKey: string; amountCents: number; merchant: string },
): Promise<{ authorization: unknown; status: number } | { error: string; status: number }> {
  const { data: existing, error: existingError } = await supabase
    .from('card_authorizations')
    .select('*')
    .eq('idempotency_key', input.idempotencyKey)
    .maybeSingle();
  if (existingError) return { error: existingError.message, status: 500 };
  if (existing) return { authorization: existing, status: 200 };

  const { data: card, error: cardError } = await supabase
    .from('cards')
    .select('id, account_id, status, spend_limit_cents')
    .eq('id', cardId)
    .maybeSingle<CardRow>();
  if (cardError) return { error: cardError.message, status: 500 };
  if (!card) return { error: 'card not found', status: 404 };

  async function decline(reason: string) {
    const { data, error } = await supabase
      .from('card_authorizations')
      .insert({
        idempotency_key: input.idempotencyKey,
        card_id: cardId,
        account_id: card!.account_id,
        merchant: input.merchant,
        amount_cents: input.amountCents,
        status: 'declined',
        decline_reason: reason,
        settled_at: new Date().toISOString(),
      })
      .select()
      .single();
    if (error) return { error: error.message, status: 500 } as const;
    return { authorization: data, status: 201 } as const;
  }

  if (card.status !== 'active') return decline(`card_${card.status}`);
  if (card.spend_limit_cents !== null && input.amountCents > card.spend_limit_cents) {
    return decline('card_limit_exceeded');
  }

  // post_guarded_debit locks the account row and checks its balance inside the same
  // transaction as the hold, so two concurrent authorizations against the same account
  // can't both read the same starting balance and both post.
  const holdAccountId = getSystemAccountId('Card Holds');
  const { data: holdTransactionId, error: rpcError } = await supabase.rpc('post_guarded_debit', {
    p_idempotency_key: holdIdempotencyKey('card-auth', input.idempotencyKey),
    p_description: `Card authorization at ${input.merchant}`,
    p_debit_account_id: card.account_id,
    p_credit_account_id: holdAccountId,
    p_amount_cents: input.amountCents,
  });
  if (rpcError) {
    if (rpcError.message.includes('insufficient_funds')) return decline('insufficient_funds');
    if (rpcError.message.includes('idempotency_key_conflict')) return { error: rpcError.message, status: 409 };
    return { error: rpcError.message, status: 422 };
  }

  const { data: authorization, error: insertError } = await supabase
    .from('card_authorizations')
    .insert({
      idempotency_key: input.idempotencyKey,
      card_id: cardId,
      account_id: card.account_id,
      merchant: input.merchant,
      amount_cents: input.amountCents,
      hold_transaction_id: holdTransactionId,
    })
    .select()
    .single();
  if (insertError) return { error: insertError.message, status: 500 };

  return { authorization, status: 201 };
}

// Idempotent and race-safe: settle_card_authorization locks the authorization row, and one
// no longer 'authorized' is returned unchanged with nothing posted. So a duplicate capture, or
// a capture racing a reverse, can never double-settle or both settle and release the hold.
async function settleAuthorization(
  authorizationId: string,
  action: 'capture' | 'reverse',
  captureAmountCents?: number,
): Promise<AuthorizationRow | null | { error: string }> {
  const { data, error } = await supabase
    .rpc('settle_card_authorization', {
      p_authorization_id: authorizationId,
      p_action: action,
      p_capture_amount_cents: captureAmountCents ?? null,
    })
    .maybeSingle<AuthorizationRow>();
  if (error) return { error: error.message.replace(/^capture_amount_invalid: /, '') };
  return data ?? null;
}

export function captureAuthorization(
  authorizationId: string,
  captureAmountCents?: number,
): Promise<AuthorizationRow | null | { error: string }> {
  return settleAuthorization(authorizationId, 'capture', captureAmountCents);
}

export function reverseAuthorization(authorizationId: string): Promise<AuthorizationRow | null | { error: string }> {
  return settleAuthorization(authorizationId, 'reverse');
}
