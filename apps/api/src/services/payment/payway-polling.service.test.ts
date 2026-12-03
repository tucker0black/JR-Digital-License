import { describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { PAYWAY_VERIFY_MIN_AGE_MS, verifyPendingPayWayPayments } from './payway-polling.service.js';
import type { SettlementServices } from './payment-settlement.service.js';

/**
 * The polling worker is the safety net that settles ABA PayWay payments when the
 * callback is late, duplicated, or never arrives. These tests exercise the query
 * it issues and how it reacts to each provider outcome, so settlement does not
 * depend on callback delivery.
 *
 * The verifier and settlement services are injected, so no provider call, no
 * Stripe-style fetch stub and no database is involved: this is purely the
 * orchestration contract.
 */

function makePrismaMock(pending: Array<{ id: string; orderId: string | null }>) {
  return {
    payment: { findMany: vi.fn().mockResolvedValue(pending) },
    // fulfillOrderAndNotify reads the order after a successful fulfillment.
    order: {
      findUnique: vi.fn().mockResolvedValue({
        status: 'PAID',
        items: [],
        user: { username: null, firstName: null }
      })
    }
  } as unknown as PrismaClient;
}

/** The subset of the Prisma query this pass is expected to build. */
interface PendingPaymentQuery {
  where: {
    provider: string;
    status: string;
    expiresAt: { gt: Date };
    createdAt: { lt: Date };
  };
  orderBy: { createdAt: 'asc' | 'desc' };
  take: number;
}

function findManyArgs(prisma: PrismaClient): PendingPaymentQuery {
  const mock = prisma.payment.findMany as unknown as ReturnType<typeof vi.fn>;
  return mock.mock.calls[0][0] as PendingPaymentQuery;
}

/** Statuses are returned in order; the last one repeats if there are more calls. */
function verifierReturning(...statuses: string[]) {
  const verifyPayment = vi.fn();
  statuses.forEach((status, index) => {
    verifyPayment.mockResolvedValueOnce({ success: status === 'SUCCEEDED', status, ...(index < 0 ? {} : {}) });
  });
  verifyPayment.mockResolvedValue({ success: false, status: statuses.at(-1) ?? 'PENDING' });
  return { verifyPayment };
}

function settlementWith(fulfillOrder: ReturnType<typeof vi.fn> = vi.fn()) {
  return {
    services: {
      walletService: {} as never,
      notificationService: {} as never,
      fulfillmentService: { fulfillOrder }
    } as unknown as SettlementServices,
    fulfillOrder
  };
}

describe('verifyPendingPayWayPayments', () => {
  it('queries only PENDING, unexpired PayWay payments older than the minimum age', async () => {
    const prisma = makePrismaMock([]);
    await verifyPendingPayWayPayments(prisma, { verifier: verifierReturning() });

    const args = findManyArgs(prisma);
    expect(args.where.provider).toBe('ABA_PAYWAY');
    expect(args.where.status).toBe('PENDING');
    // Unexpired: an expired session must never be resurrected into a paid order.
    expect(args.where.expiresAt.gt).toBeInstanceOf(Date);
    // Only payments old enough that the customer has plausibly finished paying.
    expect(args.where.createdAt.lt).toBeInstanceOf(Date);
    expect(args.orderBy).toEqual({ createdAt: 'asc' });
    expect(args.take).toBeGreaterThan(0);
  });

  it('defaults to a 20s minimum age and a bounded batch of 25', async () => {
    const prisma = makePrismaMock([]);
    await verifyPendingPayWayPayments(prisma, { verifier: verifierReturning() });

    const args = findManyArgs(prisma);
    const age = Date.now() - (args.where.createdAt.lt as Date).getTime();
    expect(age).toBeGreaterThanOrEqual(PAYWAY_VERIFY_MIN_AGE_MS - 1000);
    expect(args.take).toBe(25);
    expect(PAYWAY_VERIFY_MIN_AGE_MS).toBe(20_000);
  });

  it('does nothing when there are no pending payments', async () => {
    const prisma = makePrismaMock([]);
    const verifier = verifierReturning();

    const result = await verifyPendingPayWayPayments(prisma, { verifier });

    expect(result).toEqual({ scanned: 0, succeeded: 0, fulfilled: 0, failed: 0 });
    expect(verifier.verifyPayment).not.toHaveBeenCalled();
  });

  it('scans every pending payment but settles none when the provider still says pending', async () => {
    const prisma = makePrismaMock([
      { id: 'p1', orderId: null },
      { id: 'p2', orderId: null }
    ]);
    const verifier = verifierReturning('PENDING', 'PENDING');

    const result = await verifyPendingPayWayPayments(prisma, { verifier });

    expect(result.scanned).toBe(2);
    expect(result.succeeded).toBe(0);
    expect(result.fulfilled).toBe(0);
    expect(verifier.verifyPayment).toHaveBeenCalledTimes(2);
  });

  it('settles a deposit whose provider confirms payment, without touching fulfillment', async () => {
    const prisma = makePrismaMock([{ id: 'p1', orderId: null }]);
    const { services, fulfillOrder } = settlementWith();

    const result = await verifyPendingPayWayPayments(prisma, {
      verifier: verifierReturning('SUCCEEDED'),
      settlement: services
    });

    expect(result.succeeded).toBe(1);
    expect(result.fulfilled).toBe(0);
    expect(fulfillOrder).not.toHaveBeenCalled();
  });

  it('fulfills an order whose payment the provider confirms', async () => {
    const prisma = makePrismaMock([{ id: 'p1', orderId: 'o1' }]);
    const { services, fulfillOrder } = settlementWith(
      vi.fn().mockResolvedValue({ success: true, fulfilledItems: 1, errors: [] })
    );

    const result = await verifyPendingPayWayPayments(prisma, {
      verifier: verifierReturning('SUCCEEDED'),
      settlement: services
    });

    expect(result.succeeded).toBe(1);
    expect(result.fulfilled).toBe(1);
    expect(fulfillOrder).toHaveBeenCalledWith('o1');
  });

  it('keeps going when one payment throws, and reports it as failed', async () => {
    const prisma = makePrismaMock([
      { id: 'p1', orderId: null },
      { id: 'p2', orderId: null }
    ]);
    const verifyPayment = vi
      .fn()
      .mockRejectedValueOnce(new Error('provider unavailable'))
      .mockResolvedValueOnce({ success: false, status: 'PENDING' });
    const logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn() };

    const result = await verifyPendingPayWayPayments(prisma, {
      verifier: { verifyPayment },
      logger
    });

    expect(result.scanned).toBe(2);
    expect(result.failed).toBe(1);
    // The second payment was still processed after the first one threw.
    expect(verifyPayment).toHaveBeenCalledTimes(2);
    expect(logger.error).toHaveBeenCalled();
  });

  it('never fulfills a payment the provider reports as failed', async () => {
    const prisma = makePrismaMock([{ id: 'p1', orderId: 'o1' }]);
    const { services, fulfillOrder } = settlementWith();

    const result = await verifyPendingPayWayPayments(prisma, {
      verifier: verifierReturning('FAILED'),
      settlement: services
    });

    expect(result.succeeded).toBe(0);
    expect(fulfillOrder).not.toHaveBeenCalled();
  });

  it('never fulfills a payment that is still PENDING', async () => {
    const prisma = makePrismaMock([{ id: 'p1', orderId: 'o1' }]);
    const { services, fulfillOrder } = settlementWith();

    const result = await verifyPendingPayWayPayments(prisma, {
      verifier: verifierReturning('PENDING'),
      settlement: services
    });

    expect(result.succeeded).toBe(0);
    expect(fulfillOrder).not.toHaveBeenCalled();
  });

  it('warns but does not throw when fulfillment is incomplete', async () => {
    const prisma = makePrismaMock([{ id: 'p1', orderId: 'o1' }]);
    const { services } = settlementWith(
      vi.fn().mockResolvedValue({ success: false, fulfilledItems: 0, errors: ['out of stock'] })
    );
    const logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn() };

    const result = await verifyPendingPayWayPayments(prisma, {
      verifier: verifierReturning('SUCCEEDED'),
      settlement: services,
      logger
    });

    // A failed delivery must not abort the pass: the money is already taken and
    // the order stays retryable, so this is a warning rather than a throw.
    expect(result.failed).toBe(0);
    expect(result.succeeded).toBe(1);
    expect(logger.warn).toHaveBeenCalled();
  });

  it('logs a summary only when something was actually settled', async () => {
    const prisma = makePrismaMock([{ id: 'p1', orderId: null }]);
    const logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn() };

    await verifyPendingPayWayPayments(prisma, {
      verifier: verifierReturning('SUCCEEDED'),
      logger
    });

    expect(logger.info).toHaveBeenCalledWith(
      { succeededCount: 1 },
      'PayWay pending payments verified as paid'
    );
  });

  it('stays silent when a pass settles nothing', async () => {
    const prisma = makePrismaMock([{ id: 'p1', orderId: null }]);
    const logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn() };

    await verifyPendingPayWayPayments(prisma, {
      verifier: verifierReturning('PENDING'),
      logger
    });

    expect(logger.info).not.toHaveBeenCalled();
  });

  it('respects a custom batch size and minimum age', async () => {
    const prisma = makePrismaMock([]);
    await verifyPendingPayWayPayments(prisma, {
      verifier: verifierReturning(),
      batchSize: 5,
      minAgeMs: 120_000
    });

    const args = findManyArgs(prisma);
    expect(args.take).toBe(5);
    const age = Date.now() - (args.where.createdAt.lt as Date).getTime();
    expect(age).toBeGreaterThanOrEqual(119_000);
  });
});
