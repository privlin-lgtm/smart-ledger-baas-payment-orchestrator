// transactions.idempotency_key is one global namespace shared by every operation. Every key
// the API or the database derives is '<operation>:<caller key>:<step>' (SQL:
// derived_idempotency_key), and caller keys may not start with an operation prefix (see
// idempotencyKeySchema). So a caller key, which split payments use as-is, can never equal a
// derived key, and a payout and a card authorization that share a caller key get separate
// holds.
export const DERIVED_KEY_OPERATIONS = ['payout', 'card-auth'] as const;
type Operation = (typeof DERIVED_KEY_OPERATIONS)[number];

export function holdIdempotencyKey(operation: Operation, callerKey: string): string {
  return `${operation}:${callerKey}:hold`;
}

// The key an API version before 2026-12-06 used for the same hold. post_guarded_debit reuses
// a hold already posted under it, so retrying an old request doesn't hold the funds twice.
export function legacyHoldIdempotencyKey(callerKey: string): string {
  return `${callerKey}:hold`;
}

// HTTP status for a ledger RPC error that has no route-specific meaning. A key reused for a
// different posting (post_transaction raises idempotency_key_conflict) is a 409.
export function rpcErrorStatus(message: string, fallback: number): number {
  return message.includes('idempotency_key_conflict') ? 409 : fallback;
}

// Postgres unique_violation: a concurrent request with the same caller key inserted first.
export function isUniqueViolation(error: { code?: string } | null): boolean {
  return error?.code === '23505';
}
