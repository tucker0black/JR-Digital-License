import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { Prisma } from '@prisma/client';
import { generateCallbackHash } from './payway-provider.js';
import { processPayWayCallback } from './payway-webhook.service.js';
import type { PaymentService } from './payment.service.js';
import type { SettlementServices } from './payment-settlement.service.js';

const SECRET = 'whsec_unit_test';

function callbackBody(overrides: Record<string, unknown> = {}) {
  return {
    tran_id: 'TRAN123',
    apv: '544415',
    status: '0',
    payment_amount: 5.0,
    payment_currency: 'USD',
    transaction_date: '2026-08-03 13:57:20',
    ...overrides
  };
}

function makePrismaMock(options: {
  payment?: Record<string, unknown> | null;
  eventDuplicate?: boolean;
} = {}) {
  const payment =
    options.payment === undefined
      ? {
          id: 'payment-1',
          orderId: 'order-1',
          provider: 'ABA_PAYWAY',
          status: 'PENDING',
          order: { id: 'order-1' }
        }
      : options.payment;

  const prisma = {
    payment: {
      findFirst: vi.fn().mockResolvedValue(payment)
    },
    paymentEvent: {
      create: vi.fn().mockImplementation(async () => {
        if (options.eventDuplicate) {
          throw new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
            code: 'P2002',
            clientVersion: 'test'
          });
        }
        return {};
      })
    }
  };

  return prisma as unknown as PrismaClient;
}

function makePaymentServiceMock(verifyResult: { success: boolean; status: string }) {
  return {
    verifyPayment: vi.fn().mockResolvedValue(verifyResult)
  } as unknown as PaymentService;
}

function makeSettlement(): SettlementServices {
  return {
    walletService: {} as never,
    notificationService: {} as never,
    fulfillmentService: {} as never
  };
}

describe('processPayWayCallback', () => {
  let signature: string;

  beforeEach(() => {
    signature = generateCallbackHash(callbackBody(), SECRET);
  });

  describe('signature authentication', () => {
    it('rejects a callback with no signature header', async () => {
      const prisma = makePrismaMock();
      const result = await processPayWayCallback(
        prisma,
        makePaymentServiceMock({ success: false, status: 'PENDING' }),
        makeSettlement(),
        { body: callbackBody(), signature: undefined, secret: SECRET }
      );

      expect(result.status).toBe(401);
      expect(result.outcome).toBe('invalid_signature');
      expect(prisma.payment.findFirst).not.toHaveBeenCalled();
    });

    it('rejects a tampered body carrying a valid-looking signature', async () => {
      const prisma = makePrismaMock();
      const result = await processPayWayCallback(
        prisma,
        makePaymentServiceMock({ success: false, status: 'PENDING' }),
        makeSettlement(),
        {
          body: callbackBody({ payment_amount: 999999 }),
          signature,
          secret: SECRET
        }
      );

      expect(result.status).toBe(401);
      expect(result.outcome).toBe('invalid_signature');
    });

    it('rejects when the webhook secret is not configured', async () => {
      const prisma = makePrismaMock();
      const result = await processPayWayCallback(
        prisma,
        makePaymentServiceMock({ success: false, status: 'PENDING' }),
        makeSettlement(),
        { body: callbackBody(), signature, secret: '' }
      );

      expect(result.status).toBe(503);
      expect(result.outcome).toBe('invalid_signature');
    });

    it('accepts a signature made with the fallback secret (ABA may sign with the API key)', async () => {
      const apiKey = 'test_payway_api_key';
      const apiKeySignature = generateCallbackHash(callbackBody(), apiKey);
      // orderId: null keeps this on the deposit path so the assertion is about
      // signature authentication, not fulfillment wiring.
      const prisma = makePrismaMock({
        payment: { id: 'p1', orderId: null, provider: 'ABA_PAYWAY', status: 'PENDING', order: null }
      });

      const result = await processPayWayCallback(
        prisma,
        makePaymentServiceMock({ success: true, status: 'SUCCEEDED' }),
        makeSettlement(),
        {
          body: callbackBody(),
          signature: apiKeySignature,
          secret: SECRET,
          fallbackSecrets: [apiKey]
        }
      );

      expect(result.status).toBe(200);
      expect(result.outcome).toBe('settled');
    });

    it('still rejects a signature made with neither configured secret', async () => {
      const unrelated = generateCallbackHash(callbackBody(), 'attacker_guess');
      const prisma = makePrismaMock();

      const result = await processPayWayCallback(
        prisma,
        makePaymentServiceMock({ success: true, status: 'SUCCEEDED' }),
        makeSettlement(),
        {
          body: callbackBody(),
          signature: unrelated,
          secret: SECRET,
          fallbackSecrets: ['test_payway_api_key']
        }
      );

      expect(result.status).toBe(401);
      expect(result.outcome).toBe('invalid_signature');
      expect(prisma.payment.findFirst).not.toHaveBeenCalled();
    });

    it('ignores empty and duplicate fallbacks instead of weakening the check', async () => {
      const prisma = makePrismaMock({
        payment: { id: 'p1', orderId: null, provider: 'ABA_PAYWAY', status: 'PENDING', order: null }
      });

      const result = await processPayWayCallback(
        prisma,
        makePaymentServiceMock({ success: true, status: 'SUCCEEDED' }),
        makeSettlement(),
        {
          body: callbackBody(),
          signature: generateCallbackHash(callbackBody(), SECRET),
          secret: SECRET,
          fallbackSecrets: ['', '   ', SECRET]
        }
      );

      expect(result.status).toBe(200);
      expect(result.outcome).toBe('settled');
    });

    it('rejects a correctly signed body when the signature came from another secret', async () => {
      const otherSignature = generateCallbackHash(callbackBody(), 'different_secret');
      const prisma = makePrismaMock();

      const result = await processPayWayCallback(
        prisma,
        makePaymentServiceMock({ success: false, status: 'PENDING' }),
        makeSettlement(),
        { body: callbackBody(), signature: otherSignature, secret: SECRET }
      );

      expect(result.status).toBe(401);
      expect(result.outcome).toBe('invalid_signature');
    });
  });

  describe('payload validation', () => {
    it('rejects a signed body without a transaction id', async () => {
      const body = { apv: '544415', status: '0' };
      const prisma = makePrismaMock();

      const result = await processPayWayCallback(
        prisma,
        makePaymentServiceMock({ success: false, status: 'PENDING' }),
        makeSettlement(),
        { body, signature: generateCallbackHash(body, SECRET), secret: SECRET }
      );

      expect(result.status).toBe(400);
      expect(result.outcome).toBe('invalid_payload');
    });

    it('acknowledges an unknown transaction without revealing existence', async () => {
      const prisma = makePrismaMock({ payment: null });

      const result = await processPayWayCallback(
        prisma,
        makePaymentServiceMock({ success: false, status: 'PENDING' }),
        makeSettlement(),
        { body: callbackBody(), signature, secret: SECRET }
      );

      expect(result.status).toBe(200);
      expect(result.outcome).toBe('unknown_transaction');
    });

    it('never settles a payment owned by another provider', async () => {
      const paymentService = makePaymentServiceMock({ success: true, status: 'SUCCEEDED' });
      const prisma = makePrismaMock({
        payment: { id: 'p1', orderId: null, provider: 'KHQRCC', status: 'PENDING', order: null }
      });

      const result = await processPayWayCallback(
        prisma,
        paymentService,
        makeSettlement(),
        { body: callbackBody(), signature, secret: SECRET }
      );

      expect(result.status).toBe(200);
      expect(result.outcome).toBe('wrong_provider');
      expect(paymentService.verifyPayment).not.toHaveBeenCalled();
    });
  });

  describe('idempotency and replay', () => {
    it('returns already_settled without re-verifying a SUCCEEDED payment', async () => {
      const paymentService = makePaymentServiceMock({ success: true, status: 'SUCCEEDED' });
      const prisma = makePrismaMock({
        payment: { id: 'p1', orderId: 'o1', provider: 'ABA_PAYWAY', status: 'SUCCEEDED', order: null }
      });

      const result = await processPayWayCallback(
        prisma,
        paymentService,
        makeSettlement(),
        { body: callbackBody(), signature, secret: SECRET }
      );

      expect(result.status).toBe(200);
      expect(result.outcome).toBe('already_settled');
      expect(paymentService.verifyPayment).not.toHaveBeenCalled();
    });

    it('ignores a callback for a payment already expired', async () => {
      const paymentService = makePaymentServiceMock({ success: false, status: 'EXPIRED' });
      const prisma = makePrismaMock({
        payment: { id: 'p1', orderId: null, provider: 'ABA_PAYWAY', status: 'EXPIRED', order: null }
      });

      const result = await processPayWayCallback(
        prisma,
        paymentService,
        makeSettlement(),
        { body: callbackBody(), signature, secret: SECRET }
      );

      expect(result.status).toBe(200);
      expect(result.outcome).toBe('terminal');
      expect(paymentService.verifyPayment).not.toHaveBeenCalled();
    });

    it('treats a replayed identical notification as already_settled', async () => {
      const paymentService = makePaymentServiceMock({ success: true, status: 'SUCCEEDED' });
      // The unique providerEventId insert fails on the replay.
      const prisma = makePrismaMock({ eventDuplicate: true });

      const result = await processPayWayCallback(
        prisma,
        paymentService,
        makeSettlement(),
        { body: callbackBody(), signature, secret: SECRET }
      );

      expect(result.status).toBe(200);
      expect(result.outcome).toBe('already_settled');
      // The replay must not reach settlement again.
      expect(paymentService.verifyPayment).not.toHaveBeenCalled();
    });

    it('stores a unique providerEventId derived from tran_id and apv', async () => {
      const prisma = makePrismaMock();

      await processPayWayCallback(
        prisma,
        makePaymentServiceMock({ success: false, status: 'PENDING' }),
        makeSettlement(),
        { body: callbackBody(), signature, secret: SECRET }
      );

      const createArg = (prisma.paymentEvent.create as unknown as { mock: { calls: unknown[][] } }).mock.calls[0][0] as {
        data: { providerEventId: string };
      };
      expect(createArg.data.providerEventId).toBe('payway:TRAN123:544415');
    });
  });

  describe('settlement', () => {
    it('settles only after authoritative verification succeeds', async () => {
      const paymentService = makePaymentServiceMock({ success: true, status: 'SUCCEEDED' });
      const prisma = makePrismaMock({
        payment: { id: 'p1', orderId: null, provider: 'ABA_PAYWAY', status: 'PENDING', order: null }
      });

      const result = await processPayWayCallback(
        prisma,
        paymentService,
        makeSettlement(),
        { body: callbackBody(), signature, secret: SECRET }
      );

      expect(paymentService.verifyPayment).toHaveBeenCalledWith('p1');
      expect(result.outcome).toBe('settled');
      expect(result.verificationStatus).toBe('SUCCEEDED');
    });

    it('does not settle when the provider has not confirmed yet', async () => {
      const paymentService = makePaymentServiceMock({ success: false, status: 'PENDING' });
      const prisma = makePrismaMock();

      const result = await processPayWayCallback(
        prisma,
        paymentService,
        makeSettlement(),
        { body: callbackBody(), signature, secret: SECRET }
      );

      expect(result.status).toBe(200);
      expect(result.outcome).toBe('not_confirmed');
    });

    it('reports a decline as terminal without fulfilling', async () => {
      const paymentService = makePaymentServiceMock({ success: false, status: 'FAILED' });
      const prisma = makePrismaMock();

      const result = await processPayWayCallback(
        prisma,
        paymentService,
        makeSettlement(),
        { body: callbackBody(), signature, secret: SECRET }
      );

      expect(result.status).toBe(200);
      expect(result.outcome).toBe('terminal');
      expect(result.verificationStatus).toBe('FAILED');
    });
  });
});
