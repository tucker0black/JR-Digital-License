import type { PrismaClient } from '@prisma/client';
import { Prisma } from '@prisma/client';
import { PayWayPaymentProvider } from './payway-provider.js';
import type { PayWayWebhookPayload } from './payway-provider.js';
import type { PaymentService } from './payment.service.js';
import type { SettlementServices } from './payment-settlement.service.js';
import { fulfillOrderAndNotify } from './payment-settlement.service.js';

export interface ProcessPayWayCallbackInput {
  /** Parsed JSON body exactly as PayWay sent it (needed for the signature). */
  body: Record<string, unknown>;
  /** Value of the X-PAYWAY-HMAC-SHA512 header. */
  signature: string | undefined | null;
  /** Secret used to verify the signature (ABA_PAYWAY_WEBHOOK_SECRET). */
  secret: string;
  /**
   * Additional secrets to try when `secret` does not verify.
   *
   * ABA's callback sample names only `YOUR_SECRET_KEY` and does not say which
   * value it is; independent implementations read it as the merchant API key.
   * Both are server-side secrets that only ABA and this server know, so trying
   * both is not a weakening: an unsigned or wrongly-signed request still fails
   * every candidate. This only prevents a guaranteed 401 loop when the operator
   * has configured the wrong one of the two.
   */
  fallbackSecrets?: string[];
}

export interface ProcessPayWayCallbackResult {
  /**
   * HTTP status to return. PayWay retries non-2xx responses, so every
   * unrecoverable condition answers 200 and only an unauthenticated or
   * malformed request answers 4xx.
   */
  status: number;
  outcome:
    | 'invalid_signature'
    | 'invalid_payload'
    | 'unknown_transaction'
    | 'wrong_provider'
    | 'already_settled'
    | 'terminal'
    | 'settled'
    | 'pending'
    | 'not_confirmed'
    | 'error';
  paymentId?: string;
  /** Authoritative verification status, when verification ran. */
  verificationStatus?: string;
}

/**
 * Processes an ABA PayWay callback.
 *
 * Two independent guarantees are enforced here, and BOTH are required:
 *
 *  1. AUTHENTICITY — the `X-PAYWAY-HMAC-SHA512` header must match
 *     base64(HMAC-SHA512(sorted values, secret)). Without a valid signature the
 *     notification is rejected outright.
 *
 *  2. AUTHORITY — even a correctly signed body is only a *trigger*. PayWay's
 *     documentation requires calling Check Transaction before marking anything
 *     paid, so the amount, currency and status used for settlement always come
 *     from the server-to-server response, never from the callback body.
 *
 * Settlement itself is delegated to PaymentService, whose state-checked claim
 * inside a Serializable transaction makes duplicate callbacks idempotent.
 */
export async function processPayWayCallback(
  prisma: PrismaClient,
  paymentService: PaymentService,
  settlement: SettlementServices,
  input: ProcessPayWayCallbackInput
): Promise<ProcessPayWayCallbackResult> {
  const { body, signature, secret } = input;

  // ---- 1. Authenticity -----------------------------------------------------
  const candidates = [...new Set([secret, ...(input.fallbackSecrets ?? [])].map((value) => value?.trim()).filter((value): value is string => Boolean(value)))];

  if (candidates.length === 0) {
    console.error(
      '[PayWay webhook] No PayWay callback secret is configured; rejecting callback. Set ABA_PAYWAY_WEBHOOK_SECRET (or ABA_PAYWAY_API_KEY) to enable automatic settlement.'
    );
    return { status: 503, outcome: 'invalid_signature' };
  }

  const verified = candidates.some((candidate) =>
    PayWayPaymentProvider.verifyCallbackSignature(body, candidate, signature)
  );

  if (!verified) {
    console.warn('[PayWay webhook] Rejected callback with missing or invalid X-PAYWAY-HMAC-SHA512 signature.');
    return { status: 401, outcome: 'invalid_signature' };
  }

  const payload = body as PayWayWebhookPayload;
  const transactionId =
    (typeof payload.tran_id === 'string' && payload.tran_id.trim()) ||
    (typeof payload.transaction_id === 'string' && payload.transaction_id.trim()) ||
    '';

  if (!transactionId) {
    return { status: 400, outcome: 'invalid_payload' };
  }

  // ---- 2. Locate the payment ----------------------------------------------
  const payment = await prisma.payment.findFirst({
    where: {
      OR: [{ providerPaymentId: transactionId }, { reference: transactionId }]
    },
    include: { order: true }
  });

  if (!payment) {
    // Do not reveal whether the id exists; acknowledge so PayWay stops retrying.
    console.warn('[PayWay webhook] Callback for an unknown transaction id; ignoring.');
    return { status: 200, outcome: 'unknown_transaction' };
  }

  if (payment.provider !== 'ABA_PAYWAY') {
    // A payment belonging to another provider must never be settled through the
    // PayWay endpoint, even with a valid signature.
    console.warn(
      { paymentId: payment.id, provider: payment.provider },
      '[PayWay webhook] Callback matched a payment owned by a different provider; ignoring.'
    );
    return { status: 200, outcome: 'wrong_provider', paymentId: payment.id };
  }

  if (payment.status === 'SUCCEEDED') {
    return { status: 200, outcome: 'already_settled', paymentId: payment.id };
  }

  if (payment.status === 'EXPIRED' || payment.status === 'CANCELLED' || payment.status === 'FAILED' || payment.status === 'REFUNDED') {
    console.warn(
      { paymentId: payment.id, status: payment.status },
      '[PayWay webhook] Callback for a payment in a terminal state; ignoring.'
    );
    return { status: 200, outcome: 'terminal', paymentId: payment.id };
  }

  // ---- 3. Replay protection ------------------------------------------------
  // A unique providerEventId makes a replayed callback a no-op even before the
  // status check runs. `apv` is the provider approval code; the transaction id is
  // included so two different transactions can never collide.
  const eventKey = `${transactionId}:${typeof payload.apv === 'string' ? payload.apv : ''}`;
  try {
    await prisma.paymentEvent.create({
      data: {
        paymentId: payment.id,
        providerEventId: `payway:${eventKey}`,
        eventType: 'payway_callback_received',
        payload: {
          transactionId,
          status: payload.status ?? null,
          paymentAmount: payload.payment_amount ?? null,
          paymentCurrency: payload.payment_currency ?? null
        } as Prisma.InputJsonValue
      }
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      // The exact same notification was already processed.
      return { status: 200, outcome: 'already_settled', paymentId: payment.id };
    }
    throw error;
  }

  // ---- 4. Authoritative verification --------------------------------------
  const verification = await paymentService.verifyPayment(payment.id);

  if (verification.status === 'SUCCEEDED') {
    if (payment.orderId) {
      const fulfillment = await fulfillOrderAndNotify(prisma, settlement, payment.orderId);
      if (!fulfillment.success && fulfillment.errors.length > 0) {
        console.warn(
          { orderId: payment.orderId, errors: fulfillment.errors },
          '[PayWay webhook] Order verified but fulfillment is incomplete; it will be retried.'
        );
      }
    }
    return {
      status: 200,
      outcome: 'settled',
      paymentId: payment.id,
      verificationStatus: verification.status
    };
  }

  if (verification.status === 'FAILED' || verification.status === 'CANCELLED') {
    return {
      status: 200,
      outcome: 'terminal',
      paymentId: payment.id,
      verificationStatus: verification.status
    };
  }

  if (verification.status === 'EXPIRED') {
    return {
      status: 200,
      outcome: 'terminal',
      paymentId: payment.id,
      verificationStatus: verification.status
    };
  }

  // PENDING / PROCESSING: the provider has not confirmed yet. Answer 200 —
  // a non-2xx would make PayWay retry a notification we cannot act on — and let
  // the polling worker settle it once the provider confirms.
  return {
    status: 200,
    outcome: 'not_confirmed',
    paymentId: payment.id,
    verificationStatus: verification.status
  };
}
