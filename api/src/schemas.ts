import { z } from 'zod';
import { DERIVED_KEY_OPERATIONS } from './lib/idempotency.js';

// IDs use z.guid() rather than z.uuid(): zod 4's z.uuid() enforces RFC 9562 version/variant
// bits, while zod 3's .uuid() (and Postgres's uuid type) accept any 8-4-4-4-12 hex string.

// A generous but real ceiling ($100M) -- prevents absurd/overflow-adjacent values from
// ever reaching the ledger without constraining any plausible real transaction.
const MAX_AMOUNT_CENTS = 100_000_000_00;
const amountCentsSchema = z.number().int().positive().max(MAX_AMOUNT_CENTS);

// Keys starting with an operation prefix ('payout:', 'card-auth:') are reserved for the keys
// the API derives from a caller key (see lib/idempotency.ts), so a caller-chosen key can
// never collide with one of them.
const reservedKeyPrefix = new RegExp(`^(${DERIVED_KEY_OPERATIONS.join('|')}):`);
const idempotencyKeySchema = z
  .string()
  .min(1)
  .max(200)
  .refine((key) => !reservedKeyPrefix.test(key), {
    message: `idempotencyKey may not start with ${DERIVED_KEY_OPERATIONS.map((op) => `"${op}:"`).join(' or ')} (reserved for derived keys)`,
  });

export const createAccountSchema = z.object({
  name: z.string().min(1).max(200),
  type: z.enum(['platform', 'supplier', 'business']),
});

export const splitSchema = z.object({
  accountId: z.guid(),
  amountCents: amountCentsSchema,
  kind: z.string().min(1).max(50).optional(),
});

export const splitPaymentSchema = z.object({
  idempotencyKey: idempotencyKeySchema,
  description: z.string().max(500).optional(),
  sourceAccountId: z.guid(),
  amountCents: amountCentsSchema,
  splits: z.array(splitSchema).min(1),
});

export const createPayoutSchema = z.object({
  idempotencyKey: idempotencyKeySchema,
  accountId: z.guid(),
  amountCents: amountCentsSchema,
  description: z.string().max(500).optional(),
});

export const payoutWebhookSchema = z.object({
  status: z.enum(['settled', 'failed']),
  failureReason: z.string().max(200).optional(),
});

export const issueCardSchema = z.object({
  idempotencyKey: idempotencyKeySchema,
  accountId: z.guid(),
  spendLimitCents: amountCentsSchema.optional(),
});

export const authorizeCardSchema = z.object({
  idempotencyKey: idempotencyKeySchema,
  amountCents: amountCentsSchema,
  merchant: z.string().min(1).max(200),
});

export const captureAuthorizationSchema = z.object({
  captureAmountCents: amountCentsSchema.optional(),
});

export const paginationSchema = z.object({
  limit: z.coerce.number().int().positive().max(200).optional(),
  before: z.string().datetime({ offset: true }).optional(),
});
