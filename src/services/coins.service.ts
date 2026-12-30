import { Prisma } from '@prisma/client';
import { prisma } from '../config/prisma';
import { asDecimal, toMoney } from '../utils/money';

export const COIN_SETTING_KEY = 'coins.rewards';

export type CoinSettings = {
  welcomeBonusEnabled: boolean;
  welcomeBonusCoins: number;
  coinsPerRupee: number;
  redemptionEnabled: boolean;
  maxRedemptionPercent: number;
  minRedemptionCoins: number;
  purchaseRewardEnabled: boolean;
  purchaseRewardCoins: number;
  referralRewardEnabled: boolean;
  referralRewardCoins: number;
  birthdayRewardEnabled: boolean;
  campaignRewardEnabled: boolean;
  expiryEnabled: boolean;
  expiryDays: number | null;
};

export const DEFAULT_COIN_SETTINGS: CoinSettings = {
  welcomeBonusEnabled: true,
  welcomeBonusCoins: 500,
  coinsPerRupee: 1,
  redemptionEnabled: true,
  maxRedemptionPercent: 10,
  minRedemptionCoins: 1,
  purchaseRewardEnabled: false,
  purchaseRewardCoins: 0,
  referralRewardEnabled: false,
  referralRewardCoins: 0,
  birthdayRewardEnabled: false,
  campaignRewardEnabled: false,
  expiryEnabled: false,
  expiryDays: null,
};

export class CoinError extends Error {
  code: string;
  status: number;
  constructor(code: string, message: string, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

function asInt(value: unknown, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.floor(n) : fallback;
}

export function normalizeCoinSettings(raw: unknown): CoinSettings {
  const value = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const expiryDays = value.expiryDays == null || value.expiryDays === '' ? null : asInt(value.expiryDays, 0);
  return {
    welcomeBonusEnabled: value.welcomeBonusEnabled !== false,
    welcomeBonusCoins: Math.max(0, asInt(value.welcomeBonusCoins, DEFAULT_COIN_SETTINGS.welcomeBonusCoins)),
    coinsPerRupee: Math.max(1, asInt(value.coinsPerRupee, DEFAULT_COIN_SETTINGS.coinsPerRupee)),
    redemptionEnabled: value.redemptionEnabled !== false,
    maxRedemptionPercent: Math.min(100, Math.max(0, asInt(value.maxRedemptionPercent, DEFAULT_COIN_SETTINGS.maxRedemptionPercent))),
    minRedemptionCoins: Math.max(1, asInt(value.minRedemptionCoins, DEFAULT_COIN_SETTINGS.minRedemptionCoins)),
    purchaseRewardEnabled: value.purchaseRewardEnabled === true,
    purchaseRewardCoins: Math.max(0, asInt(value.purchaseRewardCoins, 0)),
    referralRewardEnabled: value.referralRewardEnabled === true,
    referralRewardCoins: Math.max(0, asInt(value.referralRewardCoins, 0)),
    birthdayRewardEnabled: value.birthdayRewardEnabled === true,
    campaignRewardEnabled: value.campaignRewardEnabled === true,
    expiryEnabled: value.expiryEnabled === true,
    expiryDays: expiryDays && expiryDays > 0 ? expiryDays : null,
  };
}

export async function getCoinSettings(): Promise<CoinSettings> {
  const row = await prisma.platformSetting.findUnique({ where: { key: COIN_SETTING_KEY } });
  if (!row) {
    await prisma.platformSetting.create({
      data: {
        key: COIN_SETTING_KEY,
        value: DEFAULT_COIN_SETTINGS as unknown as Prisma.InputJsonValue,
        description: 'Customer coins and rewards',
      },
    }).catch(() => undefined);
    return { ...DEFAULT_COIN_SETTINGS };
  }
  return normalizeCoinSettings(row.value);
}

export async function saveCoinSettings(next: CoinSettings): Promise<CoinSettings> {
  const value = normalizeCoinSettings(next);
  await prisma.platformSetting.upsert({
    where: { key: COIN_SETTING_KEY },
    create: {
      key: COIN_SETTING_KEY,
      value: value as unknown as Prisma.InputJsonValue,
      description: 'Customer coins and rewards',
    },
    update: { value: value as unknown as Prisma.InputJsonValue },
  });
  return value;
}

export function coinsToRupees(coins: number, settings: CoinSettings): string {
  return toMoney(asDecimal(coins).div(settings.coinsPerRupee));
}

export function quoteCoins(params: {
  subtotal: string | number;
  availableCoins: number;
  redeem: boolean;
  settings: CoinSettings;
}) {
  const settings = params.settings;
  const subtotal = asDecimal(params.subtotal);
  const maxDiscount = subtotal.mul(settings.maxRedemptionPercent).div(100);
  const maxCoinsByBill = Math.max(0, maxDiscount.mul(settings.coinsPerRupee).floor().toNumber());
  const maxCoins = Math.min(Math.max(0, params.availableCoins), maxCoinsByBill);
  const canRedeem = settings.redemptionEnabled && params.redeem && maxCoins >= settings.minRedemptionCoins;
  const coinsToUse = canRedeem ? maxCoins : 0;
  const discountAmount = coinsToRupees(coinsToUse, settings);
  const payable = subtotal.minus(asDecimal(discountAmount));
  return {
    subtotal: toMoney(subtotal),
    availableCoins: Math.max(0, params.availableCoins),
    maxCoins,
    coinsToUse,
    discountAmount,
    payableAmount: toMoney(payable.lessThan(0) ? 0 : payable),
    coinsPerRupee: settings.coinsPerRupee,
    maxRedemptionPercent: settings.maxRedemptionPercent,
    minRedemptionCoins: settings.minRedemptionCoins,
    redemptionEnabled: settings.redemptionEnabled,
    canRedeem: settings.redemptionEnabled && maxCoins >= settings.minRedemptionCoins,
  };
}

export function splitCoins(totalCoins: number, amounts: string[]): number[] {
  if (totalCoins <= 0 || amounts.length === 0) return amounts.map(() => 0);
  const weights = amounts.map((amount) => asDecimal(amount));
  const sum = weights.reduce((acc, item) => acc.plus(item), new Prisma.Decimal(0));
  if (sum.lessThanOrEqualTo(0)) return amounts.map(() => 0);
  const shares = weights.map((weight) => Math.floor(totalCoins * Number(weight.div(sum).toString())));
  let used = shares.reduce((acc, item) => acc + item, 0);
  let index = shares.length - 1;
  while (used < totalCoins && index >= 0) {
    shares[index] += 1;
    used += 1;
    index -= 1;
  }
  return shares;
}

export function bookingPayableAmount(booking: { totalAmount?: string | null; coinDiscountAmount?: string | null }): string {
  const payable = asDecimal(booking.totalAmount).minus(asDecimal(booking.coinDiscountAmount || '0'));
  return toMoney(payable.lessThan(0) ? 0 : payable);
}

async function ensureWallet(tx: Prisma.TransactionClient, userId: string) {
  const existing = await tx.coinWallet.findUnique({ where: { userId } });
  if (existing) return existing;
  try {
    return await tx.coinWallet.create({ data: { userId } });
  } catch (err: any) {
    if (err?.code === 'P2002') {
      const again = await tx.coinWallet.findUnique({ where: { userId } });
      if (again) return again;
    }
    throw err;
  }
}

export async function getWalletSummary(userId: string) {
  const settings = await getCoinSettings();
  const wallet = await prisma.coinWallet.findUnique({ where: { userId } });
  const transactions = wallet
    ? await prisma.coinTransaction.findMany({
        where: { userId },
        orderBy: { createdAt: 'desc' },
        take: 30,
      })
    : [];
  const availableCoins = wallet?.availableCoins || 0;
  return {
    availableCoins,
    reservedCoins: wallet?.reservedCoins || 0,
    earnedCoins: wallet?.earnedCoins || 0,
    redeemedCoins: wallet?.redeemedCoins || 0,
    rupeeValue: coinsToRupees(availableCoins, settings),
    coinsPerRupee: settings.coinsPerRupee,
    maxRedemptionPercent: settings.maxRedemptionPercent,
    minRedemptionCoins: settings.minRedemptionCoins,
    redemptionEnabled: settings.redemptionEnabled,
    expiryEnabled: settings.expiryEnabled,
    expiringCoins: 0,
    transactions,
  };
}

export async function creditWelcomeBonus(userId: string, phone?: string | null) {
  const settings = await getCoinSettings();
  if (!settings.welcomeBonusEnabled || settings.welcomeBonusCoins <= 0) {
    return { credited: false, coins: 0, rupeeValue: '0.00' };
  }
  if (!phone || String(phone).replace(/\D/g, '').length < 10) {
    return { credited: false, coins: 0, rupeeValue: '0.00' };
  }
  const idempotencyKey = `welcome:${userId}`;
  const existing = await prisma.coinTransaction.findUnique({ where: { idempotencyKey } });
  if (existing) {
    return {
      credited: false,
      coins: existing.coins,
      rupeeValue: coinsToRupees(existing.coins, settings),
      alreadyCredited: true,
    };
  }

  try {
    await prisma.$transaction(async (tx) => {
      const wallet = await ensureWallet(tx, userId);
      await tx.coinWallet.update({
        where: { id: wallet.id },
        data: {
          availableCoins: { increment: settings.welcomeBonusCoins },
          earnedCoins: { increment: settings.welcomeBonusCoins },
        },
      });
      await tx.coinTransaction.create({
        data: {
          walletId: wallet.id,
          userId,
          type: 'WELCOME_BONUS',
          coins: settings.welcomeBonusCoins,
          direction: 'CREDIT',
          status: 'COMPLETED',
          idempotencyKey,
          reason: 'Welcome bonus after mobile verification',
        },
      });
    });
  } catch (err: any) {
    if (err?.code === 'P2002') {
      return {
        credited: false,
        coins: settings.welcomeBonusCoins,
        rupeeValue: coinsToRupees(settings.welcomeBonusCoins, settings),
        alreadyCredited: true,
      };
    }
    throw err;
  }

  return {
    credited: true,
    coins: settings.welcomeBonusCoins,
    rupeeValue: coinsToRupees(settings.welcomeBonusCoins, settings),
  };
}

export async function quoteRedemption(userId: string, subtotal: string, redeem: boolean) {
  const settings = await getCoinSettings();
  const wallet = await prisma.coinWallet.findUnique({ where: { userId } });
  return quoteCoins({
    subtotal,
    availableCoins: wallet?.availableCoins || 0,
    redeem,
    settings,
  });
}

export async function reserveCoins(params: {
  userId: string;
  coins: number;
  idempotencyKey: string;
  bookingId?: string | null;
}) {
  if (params.coins <= 0) return null;
  const existing = await prisma.coinTransaction.findUnique({ where: { idempotencyKey: params.idempotencyKey } });
  if (existing) return existing;

  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await prisma.$transaction(async (tx) => {
        const wallet = await ensureWallet(tx, params.userId);
        const updated = await tx.coinWallet.updateMany({
          where: { id: wallet.id, availableCoins: { gte: params.coins } },
          data: {
            availableCoins: { decrement: params.coins },
            reservedCoins: { increment: params.coins },
          },
        });
        if (updated.count !== 1) {
          throw new CoinError('INSUFFICIENT_COINS', 'Not enough coins to redeem on this booking.', 409);
        }
        return tx.coinTransaction.create({
          data: {
            walletId: wallet.id,
            userId: params.userId,
            type: 'COIN_REDEMPTION',
            coins: params.coins,
            direction: 'DEBIT',
            bookingId: params.bookingId || null,
            status: 'PENDING',
            idempotencyKey: params.idempotencyKey,
            reason: 'Coins reserved at checkout',
          },
        });
      });
    } catch (err: any) {
      if (err?.code === 'P2002') {
        return prisma.coinTransaction.findUnique({ where: { idempotencyKey: params.idempotencyKey } });
      }
      const conflict = err?.code === 'P2034' || /write conflict|deadlock|transaction.*aborted/i.test(String(err?.message || ''));
      if (conflict && attempt < 2) continue;
      throw err;
    }
  }
  throw new CoinError('INSUFFICIENT_COINS', 'Not enough coins to redeem on this booking.', 409);
}

export async function attachReservationBooking(idempotencyKey: string, bookingId: string) {
  await prisma.coinTransaction.updateMany({
    where: { idempotencyKey, bookingId: null },
    data: { bookingId },
  });
}

export async function releaseReservation(idempotencyKey: string) {
  const txn = await prisma.coinTransaction.findUnique({ where: { idempotencyKey } });
  if (!txn || txn.type !== 'COIN_REDEMPTION' || txn.status !== 'PENDING') return false;
  await prisma.$transaction(async (tx) => {
    const fresh = await tx.coinTransaction.findUnique({ where: { id: txn.id } });
    if (!fresh || fresh.status !== 'PENDING') return;
    await tx.coinWallet.update({
      where: { id: fresh.walletId },
      data: {
        availableCoins: { increment: fresh.coins },
        reservedCoins: { decrement: fresh.coins },
      },
    });
    await tx.coinTransaction.update({
      where: { id: fresh.id },
      data: { status: 'REVERSED' },
    });
  });
  return true;
}

export async function markBookingCoinsReleased(bookingId: string) {
  await prisma.booking.updateMany({
    where: { id: bookingId, coinRedemptionStatus: 'RESERVED' },
    data: { coinRedemptionStatus: 'RELEASED' },
  });
}

export async function releaseBookingCoins(bookingId: string) {
  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    select: { id: true, coinsRedeemed: true, coinRedemptionStatus: true, cartGroupId: true, customer: { select: { userId: true } } },
  });
  if (!booking || booking.coinRedemptionStatus !== 'RESERVED' || booking.coinsRedeemed <= 0) return false;

  const cartKey = booking.cartGroupId ? `redeem-cart:${booking.cartGroupId}` : null;
  const singleKey = `redeem-booking:${booking.id}`;
  const txn = await prisma.coinTransaction.findFirst({
    where: {
      userId: booking.customer.userId,
      type: 'COIN_REDEMPTION',
      status: 'PENDING',
      OR: [
        { bookingId: booking.id },
        { idempotencyKey: singleKey },
        ...(cartKey ? [{ idempotencyKey: cartKey }] : []),
      ],
    },
  });

  await prisma.$transaction(async (tx) => {
    const fresh = await tx.booking.findUnique({ where: { id: booking.id }, select: { coinRedemptionStatus: true, coinsRedeemed: true } });
    if (!fresh || fresh.coinRedemptionStatus !== 'RESERVED' || fresh.coinsRedeemed <= 0) return;
    const wallet = await tx.coinWallet.findUnique({ where: { userId: booking.customer.userId } });
    if (wallet) {
      await tx.coinWallet.update({
        where: { id: wallet.id },
        data: {
          availableCoins: { increment: fresh.coinsRedeemed },
          reservedCoins: { decrement: fresh.coinsRedeemed },
        },
      });
    }
    await tx.booking.update({
      where: { id: booking.id },
      data: { coinRedemptionStatus: 'RELEASED' },
    });
    if (txn) {
      const siblings = booking.cartGroupId
        ? await tx.booking.count({
            where: { cartGroupId: booking.cartGroupId, coinRedemptionStatus: 'RESERVED', id: { not: booking.id } },
          })
        : 0;
      if (siblings === 0) {
        await tx.coinTransaction.update({ where: { id: txn.id }, data: { status: 'REVERSED' } });
      }
    }
  });
  return true;
}

export async function finalizeBookingCoins(bookingId: string) {
  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    select: {
      id: true,
      coinsRedeemed: true,
      coinRedemptionStatus: true,
      cartGroupId: true,
      customer: { select: { userId: true } },
    },
  });
  if (!booking || booking.coinRedemptionStatus !== 'RESERVED' || booking.coinsRedeemed <= 0) {
    await maybeAwardPurchaseReward(bookingId);
    return false;
  }

  await prisma.$transaction(async (tx) => {
    const fresh = await tx.booking.findUnique({
      where: { id: booking.id },
      select: { coinRedemptionStatus: true, coinsRedeemed: true },
    });
    if (!fresh || fresh.coinRedemptionStatus !== 'RESERVED') return;
    const wallet = await tx.coinWallet.findUnique({ where: { userId: booking.customer.userId } });
    if (wallet) {
      await tx.coinWallet.update({
        where: { id: wallet.id },
        data: {
          reservedCoins: { decrement: fresh.coinsRedeemed },
          redeemedCoins: { increment: fresh.coinsRedeemed },
        },
      });
    }
    await tx.booking.update({
      where: { id: booking.id },
      data: { coinRedemptionStatus: 'FINALIZED' },
    });
    const cartKey = booking.cartGroupId ? `redeem-cart:${booking.cartGroupId}` : `redeem-booking:${booking.id}`;
    const pendingSiblings = booking.cartGroupId
      ? await tx.booking.count({
          where: { cartGroupId: booking.cartGroupId, coinRedemptionStatus: 'RESERVED' },
        })
      : 0;
    if (pendingSiblings === 0) {
      await tx.coinTransaction.updateMany({
        where: { idempotencyKey: cartKey, status: 'PENDING' },
        data: { status: 'COMPLETED' },
      });
    }
  });
  await maybeAwardPurchaseReward(bookingId);
  return true;
}

export async function restoreBookingCoins(bookingId: string, refundId: string) {
  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    select: {
      id: true,
      coinsRedeemed: true,
      coinRedemptionStatus: true,
      customer: { select: { userId: true } },
    },
  });
  if (booking?.coinRedemptionStatus === 'FINALIZED' && booking.coinsRedeemed > 0) {
    const idempotencyKey = `refund-coins:${refundId}:${bookingId}`;
    const existing = await prisma.coinTransaction.findUnique({ where: { idempotencyKey } });
    if (!existing) {
      try {
        await prisma.$transaction(async (tx) => {
          const wallet = await ensureWallet(tx, booking.customer.userId);
          await tx.coinWallet.update({
            where: { id: wallet.id },
            data: {
              availableCoins: { increment: booking.coinsRedeemed },
              redeemedCoins: { decrement: booking.coinsRedeemed },
            },
          });
          await tx.coinTransaction.create({
            data: {
              walletId: wallet.id,
              userId: booking.customer.userId,
              type: 'REFUND_REVERSAL',
              coins: booking.coinsRedeemed,
              direction: 'CREDIT',
              bookingId,
              status: 'COMPLETED',
              idempotencyKey,
              reason: 'Redeemed coins restored after refund',
            },
          });
          await tx.booking.update({
            where: { id: bookingId },
            data: { coinRedemptionStatus: 'RELEASED' },
          });
        });
      } catch (err: any) {
        if (err?.code !== 'P2002') throw err;
      }
    }
  }
  await reversePurchaseReward(bookingId);
}

async function maybeAwardPurchaseReward(bookingId: string) {
  const settings = await getCoinSettings();
  if (!settings.purchaseRewardEnabled || settings.purchaseRewardCoins <= 0) return;
  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    select: { id: true, status: true, paymentStatus: true, customer: { select: { userId: true } } },
  });
  if (!booking || booking.status !== 'COMPLETED' || booking.paymentStatus !== 'PAID') return;
  const idempotencyKey = `purchase:${bookingId}`;
  const existing = await prisma.coinTransaction.findUnique({ where: { idempotencyKey } });
  if (existing) return;
  try {
    await prisma.$transaction(async (tx) => {
      const wallet = await ensureWallet(tx, booking.customer.userId);
      await tx.coinWallet.update({
        where: { id: wallet.id },
        data: {
          availableCoins: { increment: settings.purchaseRewardCoins },
          earnedCoins: { increment: settings.purchaseRewardCoins },
        },
      });
      await tx.coinTransaction.create({
        data: {
          walletId: wallet.id,
          userId: booking.customer.userId,
          type: 'PURCHASE_REWARD',
          coins: settings.purchaseRewardCoins,
          direction: 'CREDIT',
          bookingId,
          status: 'COMPLETED',
          idempotencyKey,
          reason: 'Purchase reward',
        },
      });
    });
  } catch (err: any) {
    if (err?.code !== 'P2002') throw err;
  }
}

async function reversePurchaseReward(bookingId: string) {
  const reward = await prisma.coinTransaction.findUnique({ where: { idempotencyKey: `purchase:${bookingId}` } });
  if (!reward || reward.status !== 'COMPLETED') return;
  const idempotencyKey = `purchase-reverse:${bookingId}`;
  const existing = await prisma.coinTransaction.findUnique({ where: { idempotencyKey } });
  if (existing) return;
  try {
    await prisma.$transaction(async (tx) => {
      const wallet = await tx.coinWallet.findUnique({ where: { id: reward.walletId } });
      if (!wallet || wallet.availableCoins < reward.coins) {
        throw new CoinError('COIN_REWARD_LOCKED', 'Purchase reward coins were already used and cannot be reversed automatically.', 409);
      }
      await tx.coinWallet.update({
        where: { id: wallet.id },
        data: {
          availableCoins: { decrement: reward.coins },
          earnedCoins: { decrement: reward.coins },
        },
      });
      await tx.coinTransaction.update({ where: { id: reward.id }, data: { status: 'REVERSED' } });
      await tx.coinTransaction.create({
        data: {
          walletId: wallet.id,
          userId: reward.userId,
          type: 'REFUND_REVERSAL',
          coins: reward.coins,
          direction: 'DEBIT',
          bookingId,
          status: 'COMPLETED',
          idempotencyKey,
          reason: 'Purchase reward reversed after refund',
        },
      });
    });
  } catch (err: any) {
    if (err?.code !== 'P2002') throw err;
  }
}

export async function adminAdjustCoins(params: {
  userId: string;
  coins: number;
  direction: 'CREDIT' | 'DEBIT';
  reason: string;
  adminId: string;
}) {
  const coins = Math.floor(params.coins);
  if (coins <= 0) throw new CoinError('BAD_REQUEST', 'Coin amount must be greater than zero.');
  if (!params.reason.trim()) throw new CoinError('BAD_REQUEST', 'A reason is required.');
  const idempotencyKey = `admin:${params.adminId}:${params.userId}:${Date.now()}:${coins}:${params.direction}`;
  return prisma.$transaction(async (tx) => {
    const wallet = await ensureWallet(tx, params.userId);
    if (params.direction === 'DEBIT') {
      const updated = await tx.coinWallet.updateMany({
        where: { id: wallet.id, availableCoins: { gte: coins } },
        data: {
          availableCoins: { decrement: coins },
          redeemedCoins: { increment: coins },
        },
      });
      if (updated.count !== 1) throw new CoinError('INSUFFICIENT_COINS', 'Customer does not have enough available coins.', 409);
    } else {
      await tx.coinWallet.update({
        where: { id: wallet.id },
        data: {
          availableCoins: { increment: coins },
          earnedCoins: { increment: coins },
        },
      });
    }
    return tx.coinTransaction.create({
      data: {
        walletId: wallet.id,
        userId: params.userId,
        type: 'ADMIN_ADJUSTMENT',
        coins,
        direction: params.direction,
        status: 'COMPLETED',
        idempotencyKey,
        reason: params.reason.trim(),
        createdByUserId: params.adminId,
      },
    });
  });
}

export async function coinLiabilitySummary() {
  const wallets = await prisma.coinWallet.findMany({
    select: { availableCoins: true, reservedCoins: true, earnedCoins: true, redeemedCoins: true },
  });
  const settings = await getCoinSettings();
  const outstanding = wallets.reduce((sum, wallet) => sum + wallet.availableCoins + wallet.reservedCoins, 0);
  const issued = wallets.reduce((sum, wallet) => sum + wallet.earnedCoins, 0);
  const redeemed = wallets.reduce((sum, wallet) => sum + wallet.redeemedCoins, 0);
  return {
    customers: wallets.length,
    coinsIssued: issued,
    coinsRedeemed: redeemed,
    outstandingCoins: outstanding,
    outstandingRupees: coinsToRupees(outstanding, settings),
    settings,
  };
}
