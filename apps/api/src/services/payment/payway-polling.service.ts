import type { PrismaClient } from '@prisma/client';
import {
  createSettlementPaymentService,
  createSettlementServices,
  fulfillOrderAndNotify
} from './payment-settlement.service.js';
import type { SettlementServices } from './payment-settlement.service.js';

/** A PENDING payment younger than this may still be mid-checkout; skip it. */
export const PAYWAY_VERIFY_MIN_AGE_MS = 20_000;

/** Bounded so one slow provider cannot stall the whole worker tick. */
export const PAYWAY_VERIFY_BATCH_SIZE = 25;

export interface PayWayPollingLogger {
  info?: (payload: Record<string, unknown>, message: string) => void;
  warn?: (payload: Record<string, unknown>, message: string) => void;
  error?: (payload: Record<string, unknown>, message: string) => void;
}

export interface PayWayPollingOptions {
  minAgeMs?: number;
  batchSize?: number;
  logger?: PayWayPollingLogger;
  /** Injectable for tests; defaults to the real settlement wiring. */
  settlement?: SettlementServices;
  /** Overrides the verification step. Used by tests to avoid the provider/DB. */
  verifier?: PayWayPaymentVerifier;
}

/** The only slice of PaymentService this pass needs. */
export interface PayWayPaymentVerifier {
  verifyPayment(paymentId: string): Promise<{ status: string }>;
}

export interface PayWayPollingResult {
  /** Pending payments examined in this pass. */
  scanned: number;
  /** Payments the provider confirmed as paid. */
  succeeded: number;
  /** Orders whose fulfillment was attempted. */
  fulfilled: number;
  /** Payments that threw and were skipped. */
  failed: number;
}

/**
 * Independently verifies PayWay payments that are still PENDING.
 *
 * This is the safety net that makes automatic settlement work without relying on
 * the callback: ABA may deliver the notification late, twice, or never, so every
 * pending payment is re-checked server-to-server against check-transaction-2.
 *
 * Idempotency does NOT live at this layer. `PaymentService.verifyPayment` claims
 * the payment with a state-checked `updateMany` inside a Serializable
 * transaction, and `FulfillmentService` skips items already marked DELIVERED, so
 * this pass may safely overlap the webhook — or itself — without double-crediting
 * a wallet or double-delivering a product.
 *
 * Only genuinely PENDING, unexpired payments are considered: terminal states are
 * excluded by the query so an expired session can never be resurrected into a
 * paid order by a late provider response.
 */
export async function verifyPendingPayWayPayments(
  prisma: PrismaClient,
  options: PayWayPollingOptions = {}
): Promise<PayWayPollingResult> {
  const {
    minAgeMs = PAYWAY_VERIFY_MIN_AGE_MS,
    batchSize = PAYWAY_VERIFY_BATCH_SIZE,
    logger,
    settlement: providedSettlement,
    verifier
  } = options;

  const settlement = providedSettlement ?? createSettlementServices(prisma);
  const paymentService = verifier ?? createSettlementPaymentService(prisma, settlement);
  const now = Date.now();

  const pending = await prisma.payment.findMany({
    where: {
      provider: 'ABA_PAYWAY',
      status: 'PENDING',
      expiresAt: { gt: new Date(now) },
      createdAt: { lt: new Date(now - minAgeMs) }
    },
    orderBy: { createdAt: 'asc' },
    take: batchSize,
    select: { id: true, orderId: true }
  });

  const result: PayWayPollingResult = {
    scanned: pending.length,
    succeeded: 0,
    fulfilled: 0,
    failed: 0
  };

  for (const { id, orderId } of pending) {
    try {
      const verification = await paymentService.verifyPayment(id);
      if (verification.status !== 'SUCCEEDED') continue;
      result.succeeded += 1;

      if (orderId) {
        const fulfillment = await fulfillOrderAndNotify(prisma, settlement, orderId);
        result.fulfilled += 1;
        if (!fulfillment.success && fulfillment.errors.length > 0) {
          logger?.warn?.(
            { orderId, errors: fulfillment.errors },
            'PayWay order verified but fulfillment is incomplete'
          );
        }
      }
    } catch (error) {
      // One failing payment must never abort the pass; the rest still get checked.
      result.failed += 1;
      logger?.error?.({ err: error, paymentId: id }, 'PayWay pending payment verification failed');
    }
  }

  if (result.succeeded > 0) {
    logger?.info?.(
      { succeededCount: result.succeeded },
      'PayWay pending payments verified as paid'
    );
  }

  return result;
}
