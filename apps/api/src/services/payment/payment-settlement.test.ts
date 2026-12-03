import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { Prisma } from '@prisma/client';
import { DefaultPaymentProviderFactory, PaymentService } from './payment.service.js';
import { createSettlementPaymentService } from './payment-settlement.service.js';
import { BasePaymentProvider } from './provider.js';
import type {
  CreatePaymentParams,
  CreatePaymentResult,
  ExpirePaymentParams,
  ExpirePaymentResult,
  GetPaymentStatusParams,
  GetPaymentStatusResult,
  VerifyPaymentParams,
  VerifyPaymentResult
} from './provider.js';
import type { CustomerWalletService } from '../wallet.service.js';
import type { TelegramNotificationService } from '../notifications/telegram-notification.service.js';
import type { FulfillmentService } from '../fulfillment.service.js';

/**
 * Always-approved fake provider standing in for ABA PayWay.
 */
class AlwaysSucceedsProvider extends BasePaymentProvider {
  readonly name = 'Fake ABA PayWay Provider';
  readonly providerType = 'ABA_PAYWAY' as const;

  async createPayment(params: CreatePaymentParams): Promise<CreatePaymentResult> {
    return {
      success: true,
      reference: params.reference,
      providerPaymentId: 'pw-tran-1',
      expiresAt: params.expiresAt,
      qrCodeData: '00020101021230...'
    };
  }

  async verifyPayment(_params: VerifyPaymentParams): Promise<VerifyPaymentResult> {
    return {
      success: true,
      status: 'SUCCEEDED',
      providerPaymentId: 'pw-tran-1',
      providerTransactionHash: 'hash-1',
      paidAt: new Date()
    };
  }

  async getPaymentStatus(_params: GetPaymentStatusParams): Promise<GetPaymentStatusResult> {
    return { success: true, status: 'SUCCEEDED' };
  }

  async expirePayment(_params: ExpirePaymentParams): Promise<ExpirePaymentResult> {
    return { success: true };
  }
}

const DEPOSIT_ROW = {
  id: 'payment-1',
  orderId: null,
  userId: 'user-1',
  provider: 'ABA_PAYWAY',
  status: 'PENDING',
  amount: new Prisma.Decimal('5.00'),
  currency: 'USD',
  reference: 'JR-DP-TEST',
  providerPaymentId: 'pw-tran-1',
  idempotencyKey: 'idem-dep-1',
  providerTransactionHash: null,
  expiresAt: new Date(Date.now() + 15 * 60 * 1000),
  paidAt: null,
  metadata: null,
  createdAt: new Date(),
  updatedAt: new Date(),
  order: null
};

function makePrismaMock() {
  const tx = {
    payment: {
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      findUnique: vi.fn().mockResolvedValue(DEPOSIT_ROW),
      update: vi.fn().mockResolvedValue(DEPOSIT_ROW)
    },
    order: {
      findUnique: vi.fn().mockResolvedValue(null),
      update: vi.fn().mockResolvedValue({})
    },
    productStock: {
      findMany: vi.fn().mockResolvedValue([]),
      updateMany: vi.fn().mockResolvedValue({ count: 0 })
    },
    paymentEvent: { create: vi.fn().mockResolvedValue({}) }
  };

  const prisma = {
    payment: {
      findUnique: vi.fn().mockResolvedValue(DEPOSIT_ROW),
      findFirst: vi.fn().mockResolvedValue(null),
      create: vi.fn().mockResolvedValue(DEPOSIT_ROW),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      update: vi.fn().mockResolvedValue(DEPOSIT_ROW)
    },
    order: {
      findUnique: vi.fn().mockResolvedValue(null),
      update: vi.fn().mockResolvedValue({})
    },
    productStock: {
      findMany: vi.fn().mockResolvedValue([]),
      updateMany: vi.fn().mockResolvedValue({ count: 0 })
    },
    paymentEvent: { create: vi.fn().mockResolvedValue({}) },
    walletTransaction: { findFirst: vi.fn().mockResolvedValue(null) },
    $transaction: vi.fn(async (fn: unknown) => (fn as (t: unknown) => Promise<unknown>)(tx))
  };

  return { prisma: prisma as unknown as PrismaClient, tx };
}

describe('PayWay deposit settlement wiring', () => {
  let factory: DefaultPaymentProviderFactory;
  let walletService: { creditDeposit: ReturnType<typeof vi.fn> };
  let mock: ReturnType<typeof makePrismaMock>;

  beforeEach(() => {
    vi.resetModules();
    mock = makePrismaMock();
    factory = new DefaultPaymentProviderFactory();
    factory.registerProvider('ABA_PAYWAY', new AlwaysSucceedsProvider());
    walletService = { creditDeposit: vi.fn().mockResolvedValue(undefined) };
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('refuses to settle a deposit when no wallet service is wired', async () => {
    // Regression test for the polling-worker bug: a PaymentService built
    // without a wallet service previously marked a verified deposit SUCCEEDED
    // while never crediting the wallet, silently losing the customer's money.
    const unsafeService = new PaymentService(mock.prisma, factory);

    await expect(unsafeService.verifyPayment('payment-1')).rejects.toThrow(
      /refusing to settle a deposit without crediting the wallet/i
    );

    // The transaction must roll back, so the payment is never marked paid.
    expect(mock.tx.payment.updateMany).toHaveBeenCalled();
    expect(walletService.creditDeposit).not.toHaveBeenCalled();
  });

  it('credits the correct wallet when settlement is wired through the settlement factory', async () => {
    const settlement = {
      walletService: walletService as unknown as CustomerWalletService,
      notificationService: {} as unknown as TelegramNotificationService,
      fulfillmentService: {} as unknown as FulfillmentService
    };

    const service = createSettlementPaymentService(mock.prisma, settlement, factory);
    const result = await service.verifyPayment('payment-1');

    expect(result.status).toBe('SUCCEEDED');
    expect(walletService.creditDeposit).toHaveBeenCalledTimes(1);
    expect(walletService.creditDeposit).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'payment-1',
        userId: 'user-1',
        reference: 'JR-DP-TEST',
        currency: 'USD'
      }),
      expect.anything()
    );
  });

  it('credits the wallet only once when the same deposit is verified twice', async () => {
    const settlement = {
      walletService: walletService as unknown as CustomerWalletService,
      notificationService: {} as unknown as TelegramNotificationService,
      fulfillmentService: {} as unknown as FulfillmentService
    };

    const service = createSettlementPaymentService(mock.prisma, settlement, factory);

    // First call claims the payment; the second sees it already claimed.
    let claimed = false;
    mock.tx.payment.updateMany.mockImplementation(async () => {
      if (claimed) return { count: 0 };
      claimed = true;
      return { count: 1 };
    });

    const first = await service.verifyPayment('payment-1');
    expect(first.status).toBe('SUCCEEDED');

    mock.prisma.payment.findUnique.mockResolvedValue({
      ...DEPOSIT_ROW,
      status: 'SUCCEEDED',
      paidAt: new Date()
    });

    await service.verifyPayment('payment-1');

    expect(walletService.creditDeposit).toHaveBeenCalledTimes(1);
  });
});
