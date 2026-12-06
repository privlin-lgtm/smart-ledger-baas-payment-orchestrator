// transactions.idempotency_key is one global namespace shared by every operation. Caller keys
// may not contain ':' (see idempotencyKeySchema), and every key the API or the database
// derives is '<operation>:<caller key>:<step>' (SQL: derived_idempotency_key), so a caller
// key can never equal a derived key, and a payout and a card authorization that share a
// caller key get separate holds. Split payments keep the caller's key as-is, so a replay of
// a payment made before this change still finds its original transaction.
export function holdIdempotencyKey(operation: 'payout' | 'card-auth', callerKey: string): string {
  return `${operation}:${callerKey}:hold`;
}

// HTTP status for a ledger RPC error that has no route-specific meaning. A key reused for a
// different posting (post_transaction raises idempotency_key_conflict) is a 409.
export function rpcErrorStatus(message: string, fallback: number): number {
  return message.includes('idempotency_key_conflict') ? 409 : fallback;
}
