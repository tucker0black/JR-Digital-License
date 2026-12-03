import type { PrismaClient } from '@prisma/client';
import { DefaultPaymentProviderFactory, PaymentService } from './payment.service.js';
import type { PaymentProviderFactory } from './payment.service.js';
import { CustomerWalletService } from '../wallet.service.js';
import { TelegramNotificationService } from '../notifications/telegram-notification.service.js';
import { StockService } from '../stock.service.js';
import { FulfillmentService } from '../fulfillment.service.js';
import { DefaultSmmProviderFactory, SmmService } from '../smm/smm.service.js';
import { TopUpService } from '../topup/topup.service.js';

/**
 * Collaborators required to settle a verified payment.
 *
 * Used by the background worker so it always has the wallet and notification
 * services wired. The HTTP application builds the same collaborators inline
 * in `buildApp`.
 *
 * The safety net for this bug class lives in PaymentService: settling a deposit
 * without a wallet service now throws instead of silently skipping the credit.
 */
export interface SettlementServices {
  walletService: CustomerWalletService;
  notificationService: TelegramNotificationService;
  fulfillmentService: FulfillmentService;
}

export function createSettlementServices(prisma: PrismaClient): SettlementServices {
  const stockService = new StockService(prisma);
  const smmService = new SmmService(prisma, new DefaultSmmProviderFactory());
  const topUpService = new TopUpService(prisma);

  return {
    walletService: new CustomerWalletService(prisma),
    notificationService: new TelegramNotificationService(undefined, undefined, prisma),
    fulfillmentService: new FulfillmentService(prisma, stockService, smmService, topUpService)
  };
}

/**
 * Builds a PaymentService that is safe to use for settlement (wallet credit
 * and order state transitions included).
 */
export function createSettlementPaymentService(
  prisma: PrismaClient,
  services: SettlementServices = createSettlementServices(prisma),
  factory: PaymentProviderFactory = new DefaultPaymentProviderFactory()
): PaymentService {
  return new PaymentService(
    prisma,
    factory,
    services.walletService,
    services.notificationService
  );
}

/**
 * Sends the private "order delivered" Telegram message to the buyer.
 * Never throws: notification failure must not fail a completed order.
 */
export async function notifyCustomerDelivery(
  prisma: PrismaClient,
  notificationService: TelegramNotificationService,
  orderId: string
): Promise<void> {
  try {
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: {
        user: { select: { telegramId: true } },
        items: true
      }
    });
    if (!order || order.status !== 'COMPLETED') return;

    await notificationService.sendOrderDeliveredMessage({
      chatId: order.user.telegramId.toString(),
      orderNumber: order.orderNumber,
      items: order.items.map((item) => ({
        productName: item.productNameSnapshot,
        quantity: item.quantitySnapshot
      })),
      total: order.total.toString(),
      currency: order.currency
    });
  } catch (error) {
    console.error('Failed to send delivery notification.', error);
  }
}

/**
 * Fulfills every item of a paid order and sends the follow-up notifications.
 *
 * Safe to call repeatedly: FulfillmentService skips already-DELIVERED items and
 * upserts the fulfillment record on the unique orderItemId, so a duplicate
 * payment confirmation cannot deliver twice.
 */
export async function fulfillOrderAndNotify(
  prisma: PrismaClient,
  services: SettlementServices,
  orderId: string
): Promise<{ success: boolean; fulfilledItems: number; errors: string[] }> {
  const result = await services.fulfillmentService.fulfillOrder(orderId);

  if (result.success) {
    const completedOrder = await prisma.order.findUnique({
      where: { id: orderId },
      select: { status: true }
    });
    if (completedOrder?.status === 'COMPLETED') {
      void notifyCustomerDelivery(prisma, services.notificationService, orderId);
    }
  }

  if (result.success) {
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: {
        items: { include: { product: { select: { isHandDelivery: true } } } },
        user: { select: { username: true, firstName: true } }
      }
    });
    if (order && order.items.some((item) => item.product?.isHandDelivery) && order.status !== 'COMPLETED') {
      void services.notificationService.sendHandDeliveryOrderNotification({
        orderNumber: order.orderNumber,
        items: order.items.map((item) => ({
          productName: item.productNameSnapshot,
          quantity: item.quantitySnapshot
        })),
        total: order.total.toString(),
        currency: order.currency,
        customerUsername: order.user.username,
        customerFirstName: order.user.firstName
      });
    }
  }

  return result;
}
