import { Prisma } from '@prisma/client';
import { prisma } from '../config/prisma';
import { asDecimal, toMoney } from '../utils/money';

export type HubDiscountRule = {
  discountType: 'PERCENT' | 'AMOUNT';
  discountValue: string;
};

export type PricedOption = {
  unitCount: number;
  originalTotal: string;
  sellTotal: string;
  originalUnit: string;
  sellUnit: string;
  percentOff: number;
  savedAmount: string;
};

export function unitCountOf(value: unknown): number {
  const n = Math.trunc(Number(value) || 1);
  return Math.min(20, Math.max(1, n));
}

export function normalizeDiscountRule(
  discountType: unknown,
  discountValue: unknown
): HubDiscountRule | null {
  const type = String(discountType || '').trim().toUpperCase();
  if (type !== 'PERCENT' && type !== 'AMOUNT') return null;
  const value = asDecimal(discountValue as string);
  if (value.lte(0)) return null;
  if (type === 'PERCENT' && value.gt(90)) return null;
  return { discountType: type, discountValue: toMoney(value) };
}

export function priceOption(
  pkg: {
    originalPrice?: string | null;
    discountedPrice?: string | null;
    price?: string | null;
    unitCount?: number | null;
  },
  rule?: HubDiscountRule | null
): PricedOption {
  const unitCount = unitCountOf(pkg.unitCount);
  const originalTotal = asDecimal(pkg.originalPrice || pkg.discountedPrice || pkg.price || 0);
  const catalogSell = asDecimal(pkg.discountedPrice || pkg.price || pkg.originalPrice || 0);
  const originalUnit = unitCount > 0 ? originalTotal.div(unitCount) : originalTotal;
  let sellUnit = unitCount > 0 ? catalogSell.div(unitCount) : catalogSell;

  if (rule && originalUnit.gt(0)) {
    if (rule.discountType === 'PERCENT') {
      sellUnit = originalUnit.mul(new Prisma.Decimal(100).minus(asDecimal(rule.discountValue))).div(100);
    } else {
      sellUnit = originalUnit.minus(asDecimal(rule.discountValue));
    }
  }

  if (sellUnit.lt(0)) sellUnit = new Prisma.Decimal(0);
  const sellTotal = sellUnit.mul(unitCount);
  const saved = originalTotal.minus(sellTotal);
  const percentOff =
    originalTotal.gt(sellTotal) && originalTotal.gt(0)
      ? Math.round(saved.div(originalTotal).mul(100).toNumber())
      : 0;

  return {
    unitCount,
    originalTotal: toMoney(originalTotal),
    sellTotal: toMoney(sellTotal),
    originalUnit: toMoney(originalUnit),
    sellUnit: toMoney(sellUnit),
    percentOff,
    savedAmount: toMoney(saved.gt(0) ? saved : 0),
  };
}

export function applyPricedOption<T extends Record<string, any>>(pkg: T, priced: PricedOption): T {
  return {
    ...pkg,
    unitCount: priced.unitCount,
    originalPrice: priced.originalTotal,
    discountedPrice: priced.sellTotal,
    price: priced.sellTotal,
    unitSellPrice: priced.sellUnit,
    unitOriginalPrice: priced.originalUnit,
    percentOff: priced.percentOff,
    savedAmount: priced.savedAmount,
  };
}

export async function loadHubDiscountRules(vendorId: string): Promise<Map<string, HubDiscountRule>> {
  const rows = await prisma.hubPackageConfig.findMany({
    where: { vendorId },
    select: { packageId: true, discountType: true, discountValue: true },
  });
  const map = new Map<string, HubDiscountRule>();
  for (const row of rows) {
    const rule = normalizeDiscountRule(row.discountType, row.discountValue);
    if (rule) map.set(row.packageId, rule);
  }
  return map;
}

export async function resolveHubOptionSellPrice(params: {
  vendorId?: string | null;
  pkg: {
    id: string;
    parentPackageId?: string | null;
    originalPrice?: string | null;
    discountedPrice?: string | null;
    price?: string | null;
    unitCount?: number | null;
  } | null;
  fallback: Prisma.Decimal;
}): Promise<Prisma.Decimal> {
  if (!params.pkg) return params.fallback;
  let rule: HubDiscountRule | null = null;
  if (params.vendorId) {
    const row = await prisma.hubPackageConfig.findUnique({
      where: { vendorId_packageId: { vendorId: params.vendorId, packageId: params.pkg.id } },
      select: { discountType: true, discountValue: true },
    });
    rule = normalizeDiscountRule(row?.discountType, row?.discountValue);
  }
  if (!rule) return params.fallback;
  return asDecimal(priceOption(params.pkg, rule).sellTotal);
}
