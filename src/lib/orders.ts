import crypto from "crypto";
import { partialRefundMinor } from "./partial-refund";
import { OrderStatus, PaymentKind, PaymentStatus, WalletTransactionType } from "@prisma/client";
import { prisma } from "./db";
import { AppError } from "./http";
import { addPrmOrder, getPrmStatuses, hasProviderListingConflict, normalizeProviderStatus, PRM4UError } from "./prm4u";
import { notifyOrderStatusChanged, notifyPaymentSucceeded, queueTelegramNotification } from "./telegram-notify";
import type { VerifiedChapa } from "./chapa";

export function newPublicOrderId() {
  return `DKP-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
}

export function newPaymentRef(prefix = "DKP") {
  return `${prefix}-${Date.now()}-${crypto.randomBytes(5).toString("hex")}`;
}

export async function fulfillOrder(orderId: string) {
  const claimed = await prisma.order.updateMany({
    where: {
      id: orderId,
      providerOrderId: null,
      status: { in: [OrderStatus.PAID, OrderStatus.PROVIDER_ERROR] },
    },
    data: { status: OrderStatus.QUEUED },
  });
  if (claimed.count === 0) return;

  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: { service: true },
  });
  if (!order) return;
  if (!order.service.active || !order.service.compatible ||
      order.providerServiceIdSnapshot !== order.service.providerServiceId ||
      hasProviderListingConflict(order.service)) {
    await prisma.order.update({
      where: { id: order.id },
      data: { status: OrderStatus.PROVIDER_REVIEW },
    });
    throw new AppError("Paid order requires service review before fulfillment", 409, "SERVICE_CHANGED");
  }

  let providerOrderId: string | undefined;
  try {
    providerOrderId = await addPrmOrder({
      service: order.providerServiceIdSnapshot,
      link: order.link,
      quantity: order.quantity,
    });
    await prisma.order.update({
      where: { id: order.id },
      data: {
        providerOrderId,
        providerStatusRaw: "Pending",
        status: OrderStatus.PENDING,
      },
    });
  } catch (error) {
    // Unknown errors (including persistence errors after a provider response)
    // are not evidence that the provider rejected the order.
    const definitiveRejection = !providerOrderId && error instanceof PRM4UError && error.definitive;
    await prisma.order.updateMany({
      where: { id: order.id, status: OrderStatus.QUEUED, providerOrderId: null },
      data: {
        status: definitiveRejection ? OrderStatus.PROVIDER_ERROR : OrderStatus.PROVIDER_REVIEW,
        ...(providerOrderId ? { providerOrderId } : {}),
      },
    });
    throw error;
  }
}

export async function refundOrderToWalletOnce(orderId: string, reason: string, partial = false) {
  await prisma.$transaction(async (tx) => {
    // Serialize refunds for this order, including concurrent status syncs and cancellations.
    await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${orderId} FOR UPDATE`;
    const order = await tx.order.findUnique({ where: { id: orderId }, include: { payment: true } });
    if (!order) throw new AppError("Order not found", 404, "ORDER_NOT_FOUND");
    if (partial && order.status !== OrderStatus.PARTIAL) return;

    const directPayment = order.payment?.status === PaymentStatus.SUCCESS && order.payment.kind === PaymentKind.ORDER
      ? order.payment : null;
    if (partial && !directPayment) {
      const debit = await tx.walletTransaction.findUnique({ where: { reference: `order-debit:${order.id}` } });
      if (!debit || debit.userId !== order.userId || debit.amountMinor !== -order.amountMinor) return;
    }
    const paidMinor = directPayment?.amountMinor ?? order.amountMinor;
    const target = partial ? partialRefundMinor(paidMinor, order.quantity, order.remains) : paidMinor;
    if (target === null || target <= 0) return;

    const baseReference = `order-refund:${order.id}`;
    const adjustmentReference = `order-refund-adjustment:${order.id}`;
    const partialPrefix = `order-partial-refund:${order.id}:`;
    const refunds = await tx.walletTransaction.findMany({
      where: { userId: order.userId, type: WalletTransactionType.ORDER_REFUND, OR: [
        { reference: baseReference }, { reference: adjustmentReference },
        { reference: { startsWith: partialPrefix } },
      ] },
    });
    const creditedMinor = refunds.reduce((sum, refund) => sum + Math.max(0, refund.amountMinor), 0);
    const amount = target - creditedMinor;
    if (amount <= 0) return;

    const reference = partial ? `${partialPrefix}${target}`
      : refunds.some((refund) => refund.reference === baseReference) ? adjustmentReference : baseReference;
    const wallet = await tx.walletAccount.upsert({
      where: { userId: order.userId },
      create: { userId: order.userId, balanceMinor: amount },
      update: { balanceMinor: { increment: amount } },
    });
    await tx.walletTransaction.create({
      data: {
        userId: order.userId,
        paymentId: refunds.length === 0 ? directPayment?.id : undefined,
        type: WalletTransactionType.ORDER_REFUND,
        amountMinor: amount,
        balanceAfter: wallet.balanceMinor,
        reference,
        description: reason,
      },
    });
  });
}

export async function applySuccessfulChapaPayment(verified: VerifiedChapa) {
  if (verified.status.toLowerCase() !== "success") {
    throw new AppError("Payment is not successful", 409, "PAYMENT_NOT_SUCCESSFUL");
  }
  if (verified.currency !== "ETB") throw new AppError("Payment currency mismatch", 409, "PAYMENT_MISMATCH");

  const payment = await prisma.payment.findUnique({ where: { txRef: verified.txRef } });
  if (!payment) throw new AppError("Payment reference not found", 404, "PAYMENT_NOT_FOUND");
  if (payment.amountMinor !== verified.amountMinor) {
    throw new AppError("Payment amount mismatch", 409, "PAYMENT_MISMATCH");
  }
  const expectedMode = process.env.CHAPA_MODE?.trim().toLowerCase();
  if (expectedMode && verified.mode && expectedMode !== verified.mode.toLowerCase()) {
    throw new AppError("Payment mode mismatch", 409, "PAYMENT_MODE_MISMATCH");
  }

  const result = await prisma.$transaction(async (tx) => {
    const updated = await tx.payment.updateMany({
      where: { id: payment.id, txRef: verified.txRef, status: { not: PaymentStatus.SUCCESS } },
      data: {
        status: PaymentStatus.SUCCESS,
        chapaRef: verified.reference,
        chapaMode: verified.mode,
        verifiedAt: new Date(),
      },
    });
    if (updated.count === 0) return { alreadyProcessed: true, orderId: payment.orderId };

    if (payment.kind === PaymentKind.WALLET_TOPUP) {
      const wallet = await tx.walletAccount.upsert({
        where: { userId: payment.userId },
        create: { userId: payment.userId, balanceMinor: payment.amountMinor },
        update: { balanceMinor: { increment: payment.amountMinor } },
      });
      await tx.walletTransaction.create({
        data: {
          userId: payment.userId,
          paymentId: payment.id,
          type: WalletTransactionType.TOP_UP,
          amountMinor: payment.amountMinor,
          balanceAfter: wallet.balanceMinor,
          reference: `payment:${payment.id}`,
          description: "Wallet top-up via Chapa",
        },
      });
    } else if (payment.orderId) {
      await tx.order.updateMany({
        where: { id: payment.orderId, status: OrderStatus.AWAITING_PAYMENT },
        data: { status: OrderStatus.PAID },
      });
    }

    return { alreadyProcessed: false, orderId: payment.orderId };
  });

  if (!result.alreadyProcessed && result.orderId) {
    try {
      await fulfillOrder(result.orderId);
    } catch (error) {
      console.error("Order fulfillment failed after verified payment", error);
    }
  }

  if (!result.alreadyProcessed) {
    queueTelegramNotification(`payment-success:${payment.id}`, () => notifyPaymentSucceeded(payment.id));
  }
  return result;
}

export async function payOrderFromWallet(orderId: string, userId: string) {
  const order = await prisma.order.findFirst({ where: { id: orderId, userId } });
  if (!order) throw new AppError("Order not found", 404, "ORDER_NOT_FOUND");
  if (order.status !== OrderStatus.AWAITING_PAYMENT) {
    throw new AppError("This order is no longer awaiting payment", 409, "ORDER_NOT_PAYABLE");
  }

  const reference = `order-debit:${order.id}`;
  await prisma.$transaction(async (tx) => {
    const existing = await tx.walletTransaction.findUnique({ where: { reference } });
    if (existing) return;

    const debited = await tx.walletAccount.updateMany({
      where: { userId, balanceMinor: { gte: order.amountMinor } },
      data: { balanceMinor: { decrement: order.amountMinor } },
    });
    if (debited.count === 0) {
      throw new AppError("Insufficient wallet balance", 409, "INSUFFICIENT_BALANCE");
    }
    const updated = await tx.walletAccount.findUniqueOrThrow({ where: { userId } });

    await tx.walletTransaction.create({
      data: {
        userId,
        type: WalletTransactionType.ORDER_DEBIT,
        amountMinor: -order.amountMinor,
        balanceAfter: updated.balanceMinor,
        reference,
        description: `Payment for ${order.publicId}`,
      },
    });
    await tx.order.update({ where: { id: order.id }, data: { status: OrderStatus.PAID } });
  });

  try {
    await fulfillOrder(order.id);
  } catch (error) {
    console.error("Wallet-paid order fulfillment failed", error);
  }
}

export async function syncOpenProviderOrders(userId?: string) {
  const orders = await prisma.order.findMany({
    where: {
      ...(userId ? { userId } : {}),
      providerOrderId: { not: null },
      status: { in: [OrderStatus.PENDING, OrderStatus.PROCESSING, OrderStatus.IN_PROGRESS, OrderStatus.PARTIAL] },
    },
    include: {
      user: { select: { telegramId: true } },
      service: { select: { displayName: true } },
    },
    orderBy: { updatedAt: "asc" },
    take: 100,
  });
  const ids = orders.map((order) => order.providerOrderId!).filter(Boolean);
  if (!ids.length) return { checked: 0, updated: 0 };
  const statuses = await getPrmStatuses(ids);
  let updated = 0;

  for (const order of orders) {
    const providerId = order.providerOrderId!;
    const status = statuses[providerId];
    if (!status || status.error) continue;
    const mapped = normalizeProviderStatus(status.status);
    const data = {
      status: mapped,
      providerStatusRaw: status.status,
      providerChargeUsd: status.charge,
      startCount: status.start_count,
      remains: status.remains,
      completedAt: mapped === OrderStatus.COMPLETED ? new Date() : order.completedAt,
    };

    let transitionApplied = false;
    if (mapped !== order.status) {
      const changed = await prisma.order.updateMany({
        where: { id: order.id, status: order.status },
        data,
      });
      transitionApplied = changed.count > 0;
      if (!transitionApplied) continue;
    } else {
      await prisma.order.update({ where: { id: order.id }, data });
    }

    // Retry even when the status is unchanged if a previous credit failed.
    if (mapped === OrderStatus.PARTIAL && typeof status.remains === "string" && /^\d+$/.test(status.remains.trim())) {
      try {
        await refundOrderToWalletOnce(order.id, `Refund for undelivered ${order.publicId}`, true);
      } catch (error) {
        console.error("Could not apply partial order refund", error);
      }
    }

    if (mapped === OrderStatus.CANCELED) {
      try {
        await refundOrderToWalletOnce(order.id, `Refund for cancelled ${order.publicId}`);
      } catch (error) {
        console.error("Could not apply provider cancellation refund", error);
      }
    }

    if (transitionApplied) {
      queueTelegramNotification(`order-status:${order.id}:${mapped}`, () => notifyOrderStatusChanged({
        telegramId: order.user.telegramId,
        publicId: order.publicId,
        serviceName: order.service.displayName,
        status: mapped,
        remains: status.remains,
      }));
    }
    updated += 1;
  }
  return { checked: orders.length, updated };
}
