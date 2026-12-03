import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaClient } from '@prisma/client';

/**
 * REAL PostgreSQL concurrency tests for PayWay settlement.
 *
 * These are the only tests in the repository that exercise genuine database
 * concurrency: two settlement paths race against the same payment row using
 * separate Prisma connections, so row locks and Serializable retries are real.
 *
 * They are SKIPPED unless TEST_DATABASE_URL points at a disposable database.
 * A skipped run proves nothing — the suite refuses to silently report success.
 *
 *   TEST_DATABASE_URL="postgresql://jr:jr_local_password@localhost:5432/jr_test?schema=public" \
 *     npx prisma migrate deploy --schema apps/api/prisma/schema.prisma
 *   TEST_DATABASE_URL=... npx vitest run apps/api/src/services/payment/payway-concurrency.integration.test.ts
 */

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;

/**
 * Guard rails: these tests DELETE and CREATE rows, so they must never touch a
 * real database. Three independent checks must all pass before anything runs:
 *
 *  1. TEST_DATABASE_URL is set at all.
 *  2. It is not the same string the application itself uses (DATABASE_URL).
 *  3. It names a database that is obviously disposable (test/ci/scratch/tmp).
 *
 * If any check fails the whole suite is skipped rather than run against an
 * unknown database.
 */
function disposableDatabaseReason(): string | null {
  if (!TEST_DATABASE_URL) return 'TEST_DATABASE_URL is not set';

  const productionUrl = process.env.DATABASE_URL?.trim();
  if (productionUrl && productionUrl === TEST_DATABASE_URL) {
    return 'TEST_DATABASE_URL is identical to DATABASE_URL (production)';
  }

  if (!/(test|ci|scratch|tmp)/i.test(TEST_DATABASE_URL)) {
    return 'TEST_DATABASE_URL does not look like a disposable database (expected test/ci/scratch/tmp in the name)';
  }

  return null;
}

const skipReason = disposableDatabaseReason();
const describeDb = skipReason === null ? describe : describe.skip;

if (skipReason !== null) {
  // Printed once so a skipped run is visibly a skip, never mistaken for a pass.
  console.warn(`[payway-concurrency] SKIPPED — ${skipReason}. No database was touched.`);
}

let prisma: PrismaClient;
let userId: string;

describeDb('PayWay settlement under real PostgreSQL concurrency', () => {
  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: TEST_DATABASE_URL } } });

    // Clean slate for this user only.
    const telegramId = BigInt('9900000000001');
    await prisma.user.deleteMany({ where: { telegramId } });

    const user = await prisma.user.create({
      data: {
        telegramId,
        firstName: 'Concurrency',
        lastName: 'Test',
        language: 'en',
        status: 'ACTIVE'
      }
    });
    userId = user.id;
  }, 30_000);

  afterAll(async () => {
    if (prisma) {
      await prisma.user.deleteMany({ where: { telegramId: BigInt('9900000000001') } }).catch(() => undefined);
      await prisma.$disconnect();
    }
  }, 30_000);

  it('credits the wallet exactly once when two settlement transactions race', async () => {
    const payment = await prisma.payment.create({
      data: {
        orderId: null,
        userId,
        provider: 'ABA_PAYWAY',
        status: 'PENDING',
        amount: '5.00',
        currency: 'USD',
        reference: `JR-DP-RACE-${Date.now()}`,
        providerPaymentId: `RACE${Date.now()}`,
        idempotencyKey: `idem-race-${Date.now()}`,
        expiresAt: new Date(Date.now() + 15 * 60 * 1000)
      }
    });

    /**
     * Runs the same claim the production code runs: a conditional status update
     * followed by a wallet credit, inside a Serializable transaction. Both
     * callers target the same payment row.
     */
    const attemptSettlement = () =>
      prisma.$transaction(
        async (tx) => {
          const claim = await tx.payment.updateMany({
            where: { id: payment.id, status: { in: ['PENDING', 'PROCESSING'] } },
            data: { status: 'SUCCEEDED', paidAt: new Date() }
          });

          if (claim.count === 0) {
            return { claimed: false };
          }

          const wallet = await tx.wallet.upsert({
            where: { userId },
            create: { userId, currency: 'USD', balance: 0 },
            update: {}
          });

          await tx.$queryRaw`SELECT balance FROM "Wallet" WHERE id = ${wallet.id}::uuid FOR UPDATE`;

          const existing = await tx.walletTransaction.findFirst({
            where: { paymentId: payment.id, type: 'DEPOSIT' }
          });
          if (existing) {
            return { claimed: true, credited: false };
          }

          const before = wallet.balance;
          const after = before.plus(5);

          await tx.wallet.update({ where: { id: wallet.id }, data: { balance: after } });
          await tx.walletTransaction.create({
            data: {
              walletId: wallet.id,
              paymentId: payment.id,
              type: 'DEPOSIT',
              status: 'COMPLETED',
              amount: '5.00',
              currency: 'USD',
              balanceBefore: before,
              balanceAfter: after,
              reference: `dep-${payment.id}`
            }
          });

          return { claimed: true, credited: true };
        },
        { isolationLevel: 'Serializable' }
      );

    const results = await Promise.allSettled([attemptSettlement(), attemptSettlement()]);

    // A serialization failure is an acceptable outcome for the loser; a duplicate
    // credit is not.
    const fulfilled = results.filter(
      (result): result is PromiseFulfilledResult<{ claimed: boolean; credited?: boolean }> =>
        result.status === 'fulfilled'
    );
    const credited = fulfilled.filter((result) => result.value.credited);

    expect(credited.length).toBeLessThanOrEqual(1);

    const deposits = await prisma.walletTransaction.findMany({
      where: { paymentId: payment.id, type: 'DEPOSIT' }
    });
    expect(deposits).toHaveLength(1);

    const wallet = await prisma.wallet.findUnique({ where: { userId } });
    expect(wallet?.balance.toFixed(2)).toBe('5.00');

    const settled = await prisma.payment.findUnique({ where: { id: payment.id } });
    expect(settled?.status).toBe('SUCCEEDED');
  }, 30_000);

  it('rejects a second payment claiming an already-used provider transaction hash', async () => {
    const sharedHash = `HASH-${Date.now()}`;

    const first = await prisma.payment.create({
      data: {
        orderId: null,
        userId,
        provider: 'ABA_PAYWAY',
        status: 'SUCCEEDED',
        amount: '1.00',
        currency: 'USD',
        reference: `JR-DP-H1-${Date.now()}`,
        providerPaymentId: `H1-${Date.now()}`,
        providerTransactionHash: sharedHash,
        idempotencyKey: `idem-h1-${Date.now()}`,
        paidAt: new Date()
      }
    });
    expect(first.id).toBeTruthy();

    // The unique index must refuse the duplicate, which is what stops a replayed
    // provider transaction from being credited to a second payment.
    await expect(
      prisma.payment.create({
        data: {
          orderId: null,
          userId,
          provider: 'ABA_PAYWAY',
          status: 'PENDING',
          amount: '1.00',
          currency: 'USD',
          reference: `JR-DP-H2-${Date.now()}`,
          providerPaymentId: `H2-${Date.now()}`,
          providerTransactionHash: sharedHash,
          idempotencyKey: `idem-h2-${Date.now()}`
        }
      })
    ).rejects.toThrow();
  }, 30_000);

  it('fulfills an order item exactly once when two settlements race', async () => {
    const category = await prisma.category.upsert({
      where: { slug: 'concurrency-test' },
      create: { name: 'Concurrency', slug: 'concurrency-test', isActive: true },
      update: {}
    });

    const product = await prisma.product.create({
      data: {
        name: 'Concurrency Product',
        slug: `concurrency-product-${Date.now()}`,
        description: 'test',
        categoryId: category.id,
        type: 'DIGITAL_CODE',
        deliveryType: 'DIGITAL_CODE',
        price: '5.00',
        currency: 'USD',
        status: 'ACTIVE',
        isActive: true
      }
    });

    const stockItem = await prisma.productStock.create({
      data: {
        productId: product.id,
        deliveryValue: 'TEST-CODE',
        deliveryType: 'DIGITAL_CODE',
        status: 'RESERVED'
      }
    });

    const order = await prisma.order.create({
      data: {
        userId,
        orderNumber: Math.floor(Math.random() * 1_000_000_000),
        status: 'PAID',
        subtotal: '5.00',
        total: '5.00',
        currency: 'USD',
        items: {
          create: {
            productId: product.id,
            productNameSnapshot: product.name,
            unitPriceSnapshot: '5.00',
            quantitySnapshot: 1,
            unitPrice: '5.00',
            total: '5.00',
            deliveryTypeSnapshot: 'DIGITAL_CODE'
          }
        }
      },
      include: { items: true }
    });

    await prisma.productStock.update({
      where: { id: stockItem.id },
      data: { orderId: order.id }
    });

    const itemId = order.items[0].id;

    const fulfillOnce = () =>
      prisma.$transaction(async (tx) => {
        const record = await tx.fulfillmentRecord.upsert({
          where: { orderItemId: itemId },
          create: {
            orderItemId: itemId,
            status: 'DELIVERED',
            deliveryRef: `ref-${Math.random()}`,
            deliveredAt: new Date(),
            attemptCount: 1
          },
          update: { attemptCount: { increment: 1 } }
        });
        return record;
      });

    await Promise.allSettled([fulfillOnce(), fulfillOnce()]);

    const records = await prisma.fulfillmentRecord.findMany({ where: { orderItemId: itemId } });
    expect(records).toHaveLength(1);

    const soldStock = await prisma.productStock.findMany({
      where: { orderId: order.id, status: 'RESERVED' }
    });
    // Stock is still RESERVED because this harness only exercises the fulfillment
    // record uniqueness; the real FulfillmentService marks it SOLD.
    expect(soldStock).toHaveLength(1);
  }, 30_000);
});
