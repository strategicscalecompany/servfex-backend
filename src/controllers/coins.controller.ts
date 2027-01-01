import { Request, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../config/prisma';
import { sendError, sendSuccess } from '../utils/response';
import { logAuditEvent } from '../utils/audit';
import {
  adminAdjustCoins,
  CoinError,
  coinLiabilitySummary,
  getCoinSettings,
  getWalletSummary,
  normalizeCoinSettings,
  quoteRedemption,
  saveCoinSettings,
} from '../services/coins.service';
import { asDecimal, toMoney } from '../utils/money';
import { priceSelectedAddOns } from '../utils/booking-addons';
import { isValidCoordinate, resolveWarehouse, type WarehouseCandidate } from '../services/dispatch.rules';

export const coinQuoteSchema = z.object({
  redeemCoins: z.boolean().optional().default(true),
  addressId: z.string().optional().nullable(),
  items: z.array(z.object({
    serviceId: z.string().min(1),
    packageId: z.string().optional().nullable(),
    quantity: z.number().int().min(1).max(9).optional(),
    addOnIds: z.array(z.string().uuid()).max(20).optional(),
  })).min(1).max(10),
});

export const coinSettingsSchema = z.object({
  welcomeBonusEnabled: z.boolean().optional(),
  welcomeBonusCoins: z.number().int().min(0).optional(),
  coinsPerRupee: z.number().int().min(1).optional(),
  redemptionEnabled: z.boolean().optional(),
  maxRedemptionPercent: z.number().int().min(0).max(100).optional(),
  minRedemptionCoins: z.number().int().min(1).optional(),
  purchaseRewardEnabled: z.boolean().optional(),
  purchaseRewardCoins: z.number().int().min(0).optional(),
  referralRewardEnabled: z.boolean().optional(),
  referralRewardCoins: z.number().int().min(0).optional(),
  birthdayRewardEnabled: z.boolean().optional(),
  campaignRewardEnabled: z.boolean().optional(),
  expiryEnabled: z.boolean().optional(),
  expiryDays: z.number().int().min(1).nullable().optional(),
});

export const coinAdjustSchema = z.object({
  userId: z.string().min(1),
  coins: z.number().int().positive(),
  direction: z.enum(['CREDIT', 'DEBIT']),
  reason: z.string().trim().min(3),
});

function coinFailure(res: Response, err: any) {
  if (err instanceof CoinError) {
    sendError(res, err.code, err.message, err.status);
    return;
  }
  sendError(res, 'INTERNAL_SERVER_ERROR', err?.message || 'Coin request failed', 500);
}

export const getCustomerWallet = async (req: Request, res: Response): Promise<void> => {
  try {
    sendSuccess(res, await getWalletSummary(req.user!.userId));
  } catch (err) {
    coinFailure(res, err);
  }
};

export async function priceQuoteItems(userId: string, addressId: string | null | undefined, items: Array<{ serviceId: string; packageId?: string | null; quantity?: number; addOnIds?: string[] }>) {
  const address = addressId
    ? await prisma.userAddress.findFirst({ where: { id: addressId, userId } })
    : await prisma.userAddress.findFirst({ where: { userId }, orderBy: [{ isDefault: 'desc' }, { createdAt: 'desc' }] });

  const lines: Array<{ serviceId: string; packageId: string | null; subtotal: string }> = [];
  for (const item of items) {
    const service = await prisma.service.findFirst({
      where: { id: item.serviceId, isActive: true, deletedAt: null },
      include: { packages: { where: { isActive: true } } },
    });
    if (!service) throw new CoinError('BAD_REQUEST', 'Service not found or inactive');
    const groupPackageIds = new Set(service.packages.map((pkg) => pkg.parentPackageId).filter((id): id is string => !!id));
    let selected = item.packageId ? service.packages.find((pkg) => pkg.id === item.packageId) : undefined;
    if (selected && groupPackageIds.has(selected.id)) {
      throw new CoinError('SUB_PACKAGE_REQUIRED', 'Please choose one of the options for this service before booking.');
    }
    if (!selected) selected = service.packages.find((pkg) => !groupPackageIds.has(pkg.id));
    let base = asDecimal(selected?.discountedPrice ?? selected?.originalPrice ?? service.startingPrice);
    if (address) {
      const vendors = await prisma.vendorProfile.findMany({
        where: { isActive: true, kycStatus: { not: 'REJECTED' } },
        select: {
          id: true,
          latitude: true,
          longitude: true,
          serviceRadiusKm: true,
          location: true,
          vendorServices: { where: { isActive: true }, select: { serviceId: true, customPrice: true } },
          employees: { where: { isAvailable: true }, select: { id: true }, take: 1 },
        },
      });
      const candidates: WarehouseCandidate[] = vendors.map((vendor) => ({
        id: vendor.id,
        latitude: vendor.latitude,
        longitude: vendor.longitude,
        serviceRadiusKm: vendor.serviceRadiusKm ?? 25,
        location: vendor.location || '',
        offersService: vendor.vendorServices.length === 0 || vendor.vendorServices.some((vs) => vs.serviceId === service.id),
        availableExperts: vendor.employees.length,
      }));
      const point = isValidCoordinate(address.latitude, address.longitude)
        ? { lat: address.latitude as number, lng: address.longitude as number }
        : null;
      const resolution = resolveWarehouse(candidates, point, address.city, null);
      const matched = resolution ? vendors.find((vendor) => vendor.id === resolution.vendorId) : null;
      const custom = matched?.vendorServices.find((vs) => vs.serviceId === service.id)?.customPrice;
      if (selected?.parentPackageId) {
        const { resolveHubOptionSellPrice } = await import('../services/hub-pricing.service');
        base = await resolveHubOptionSellPrice({
          vendorId: matched?.id,
          pkg: selected,
          fallback: base,
        });
      } else if (custom != null && String(custom).trim() !== '') {
        base = asDecimal(custom);
      }
    }
    const qty = Math.min(9, Math.max(1, item.quantity || 1));
    const pricedAddOns = await priceSelectedAddOns(selected?.id, item.addOnIds);
    if (pricedAddOns.error) throw new CoinError('ADDON_NOT_AVAILABLE', pricedAddOns.error);
    lines.push({ serviceId: service.id, packageId: selected?.id || null, subtotal: toMoney(base.mul(qty).plus(pricedAddOns.total)) });
  }
  const subtotal = lines.reduce((sum, line) => sum.plus(asDecimal(line.subtotal)), asDecimal(0));
  return { lines, subtotal: toMoney(subtotal) };
}

export const quoteCustomerCoins = async (req: Request, res: Response): Promise<void> => {
  try {
    const priced = await priceQuoteItems(req.user!.userId, req.body.addressId, req.body.items);
    const quote = await quoteRedemption(req.user!.userId, priced.subtotal, req.body.redeemCoins !== false);
    sendSuccess(res, { ...quote, lines: priced.lines });
  } catch (err) {
    coinFailure(res, err);
  }
};

export const getAdminCoinSummary = async (_req: Request, res: Response): Promise<void> => {
  try {
    sendSuccess(res, await coinLiabilitySummary());
  } catch (err) {
    coinFailure(res, err);
  }
};

export const getAdminCoinSettings = async (_req: Request, res: Response): Promise<void> => {
  try {
    sendSuccess(res, { settings: await getCoinSettings() });
  } catch (err) {
    coinFailure(res, err);
  }
};

export const updateAdminCoinSettings = async (req: Request, res: Response): Promise<void> => {
  try {
    const before = await getCoinSettings();
    const settings = await saveCoinSettings(normalizeCoinSettings({ ...before, ...req.body }));
    await logAuditEvent({
      superAdminId: req.user!.userId,
      action: 'COIN_SETTINGS_UPDATED',
      entityType: 'PlatformSetting',
      entityId: 'coins.rewards',
      before,
      after: settings,
      reason: 'Updated coins and rewards settings',
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });
    sendSuccess(res, { settings });
  } catch (err) {
    coinFailure(res, err);
  }
};

export const searchAdminCoinCustomers = async (req: Request, res: Response): Promise<void> => {
  try {
    const q = String(req.query.q || '').trim();
    const users = await prisma.user.findMany({
      where: {
        deletedAt: null,
        customerProfile: { isNot: null },
        ...(q
          ? {
              OR: [
                { name: { contains: q } },
                { phone: { contains: q } },
                { email: { contains: q } },
              ],
            }
          : {}),
      },
      select: {
        id: true,
        name: true,
        phone: true,
        email: true,
        coinWallet: true,
      },
      take: 30,
      orderBy: { createdAt: 'desc' },
    });
    sendSuccess(res, {
      customers: users.map((user) => ({
        id: user.id,
        name: user.name,
        phone: user.phone,
        email: user.email,
        availableCoins: user.coinWallet?.availableCoins || 0,
        reservedCoins: user.coinWallet?.reservedCoins || 0,
        earnedCoins: user.coinWallet?.earnedCoins || 0,
        redeemedCoins: user.coinWallet?.redeemedCoins || 0,
      })),
    });
  } catch (err) {
    coinFailure(res, err);
  }
};

export const listAdminCoinTransactions = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = String(req.query.userId || '').trim();
    const type = String(req.query.type || '').trim();
    const rows = await prisma.coinTransaction.findMany({
      where: {
        ...(userId ? { userId } : {}),
        ...(type ? { type: type as any } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
    sendSuccess(res, { transactions: rows });
  } catch (err) {
    coinFailure(res, err);
  }
};

export const adjustAdminCoins = async (req: Request, res: Response): Promise<void> => {
  try {
    const txn = await adminAdjustCoins({
      userId: req.body.userId,
      coins: req.body.coins,
      direction: req.body.direction,
      reason: req.body.reason,
      adminId: req.user!.userId,
    });
    await logAuditEvent({
      superAdminId: req.user!.userId,
      action: 'COIN_BALANCE_ADJUSTED',
      entityType: 'CoinWallet',
      entityId: req.body.userId,
      after: { coins: req.body.coins, direction: req.body.direction },
      reason: req.body.reason,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });
    sendSuccess(res, { transaction: txn, wallet: await getWalletSummary(req.body.userId) });
  } catch (err) {
    coinFailure(res, err);
  }
};

export const getHubCoinUsage = async (req: Request, res: Response): Promise<void> => {
  try {
    const role = req.user!.role;
    if (role !== 'VENDOR' && role !== 'OPERATIONS_MANAGER') {
      sendError(res, 'FORBIDDEN', 'Only a service provider or operations manager can view hub coin usage.', 403);
      return;
    }
    const { resolvePortalActor, assignedHubsForActor } = await import('./vendor-portal.controller');
    const actor = await resolvePortalActor(req.user!.userId);
    const hubs = await assignedHubsForActor(actor);
    const hubIds = hubs.map((hub) => hub.id);
    const uniqueHubs = [...new Set(hubIds)];
    const bookings = uniqueHubs.length
      ? await prisma.booking.findMany({
          where: { vendorId: { in: uniqueHubs }, coinsRedeemed: { gt: 0 } },
          select: {
            id: true,
            bookingNumber: true,
            coinsRedeemed: true,
            coinDiscountAmount: true,
            coinRedemptionStatus: true,
            totalAmount: true,
            status: true,
            createdAt: true,
            vendorId: true,
          },
          orderBy: { createdAt: 'desc' },
        })
      : [];
    const coinsUsed = bookings.reduce((sum, row) => sum + (row.coinRedemptionStatus === 'RELEASED' ? 0 : row.coinsRedeemed), 0);
    const recentBookings = bookings.slice(0, 100);
    sendSuccess(res, {
      hubIds: uniqueHubs,
      coinsUsed,
      bookings: recentBookings,
    });
  } catch (err) {
    coinFailure(res, err);
  }
};
