// transactions.idempotency_key is one global namespace shared by every operation. Caller keys
// may not contain ':' (see idempotencyKeySchema), and every key the API derives contains one
// and starts with its operation, so a caller key can never equal a derived key, and a payout
// and a card authorization that happen to share a caller key get separate holds.
// Split payments keep the caller's key as-is, so a replay of a payment made before this
// change still finds its original transaction.
export type HoldOperation = 'payout' | 'card-auth';

export function holdIdempotencyKey(operation: HoldOperation, callerKey: string): string {
  return `${operation}:${callerKey}:hold`;
}
