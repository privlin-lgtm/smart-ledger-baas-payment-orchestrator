import { randomUUID } from 'node:crypto';
import { supabase } from '../supabase.js';

const SETTLEMENT_DELAY_MS_MIN = Number(process.env.PAYOUT_SETTLEMENT_DELAY_MS_MIN ?? 3000);
const SETTLEMENT_DELAY_MS_MAX = Number(process.env.PAYOUT_SETTLEMENT_DELAY_MS_MAX ?? 8000);
const FAILURE_RATE = Number(process.env.PAYOUT_FAILURE_RATE ?? 0.15);

const SIMULATED_FAILURE_REASONS = [
  'bank_account_closed',
  'compliance_hold',
  'invalid_routing_number',
  'processor_timeout',
];

interface PayoutRow {
  id: string;
  idempotency_key: string;
  account_id: string;
  amount_cents: number;
  status: 'processing' | 'settled' | 'failed';
}

export interface PayoutOutcome {
  status: 'settled' | 'failed';
  failureReason?: string;
}

function randomOutcome(): PayoutOutcome {
  if (Math.random() < FAILURE_RATE) {
    const reason = SIMULATED_FAILURE_REASONS[Math.floor(Math.random() * SIMULATED_FAILURE_REASONS.length)];
    return { status: 'failed', failureReason: reason };
  }
  return { status: 'settled' };
}

// Mimics a real BaaS provider's async transfer webhook: schedule this right after the hold
// is posted, as if we'd just called their "create transfer" endpoint and are waiting for
// their callback. `forcedOutcome` lets the demo UI / a manual webhook call skip the wait.
export function scheduleSimulatedSettlement(payoutId: string): void {
  const delay = SETTLEMENT_DELAY_MS_MIN + Math.random() * (SETTLEMENT_DELAY_MS_MAX - SETTLEMENT_DELAY_MS_MIN);
  setTimeout(() => {
    applyPayoutOutcome(payoutId, randomOutcome()).catch((err) => {
      console.error(`simulated settlement failed for payout ${payoutId}:`, err);
    });
  }, delay);
}

// Idempotent and race-safe: settle_payout locks the payout row, and a payout already out of
// 'processing' is returned unchanged with nothing posted. So a replayed webhook (real
// processors retry), a race with the scheduled timer, or a concurrent settle + fail can
// never post two settlement transactions.
export async function applyPayoutOutcome(payoutId: string, outcome: PayoutOutcome): Promise<PayoutRow | null> {
  const { data, error } = await supabase
    .rpc('settle_payout', {
      p_payout_id: payoutId,
      p_outcome: outcome.status,
      p_failure_reason: outcome.status === 'failed' ? (outcome.failureReason ?? 'unknown') : null,
      p_external_reference: outcome.status === 'settled' ? `sim_${randomUUID()}` : null,
    })
    .maybeSingle<PayoutRow>();
  if (error) throw new Error(error.message);
  return data ?? null;
}
