import { Prisma } from '@prisma/client';
import { prisma } from '../config/prisma';
import { ymdInBookingTz } from '../config/scheduling';
import { asDecimal, toMoney } from '../utils/money';

export type ExpertShareScopeType = 'CATEGORY' | 'SUBCATEGORY' | 'PACKAGE';

/** Reserved non-working days per calendar month (hidden from expert UI). */
export const WORKING_LEAVES_PER_MONTH = 4;

export function daysInCalendarMonth(year: number, month1to12: number): number {
  return new Date(Date.UTC(year, month1to12, 0)).getUTCDate();
}

export function maxWorkingDaysForMonth(year: number, month1to12: number): number {
  return Math.max(0, daysInCalendarMonth(year, month1to12) - WORKING_LEAVES_PER_MONTH);
}

export function maxWorkingDaysForYmd(ymd: string): number {
  const year = Number(ymd.slice(0, 4));
  const month = Number(ymd.slice(5, 7));
  return maxWorkingDaysForMonth(year, month);
}

export function currentMonthMaxWorkingDays(now: Date = new Date()): number {
  return maxWorkingDaysForYmd(ymdInBookingTz(now));
}

export type ResolvedExpertShare = {
  expertPercent: string | null;
  inheritedFrom: ExpertShareScopeType | null;
};

export type ShareFieldSet = {
  expertPercent: string | null;
  requiredWorkingDays: number | null;
  incentivePercent: string | null;
};

export type ResolvedIncentiveShare = ShareFieldSet & {
  expertPercentFrom: ExpertShareScopeType | null;
  requiredWorkingDaysFrom: ExpertShareScopeType | null;
  incentivePercentFrom: ExpertShareScopeType | null;
};

function normalizePercent(raw: unknown, label = 'Expert percent'): string | null {
  if (raw === null || raw === undefined || raw === '') return null;
  const n = asDecimal(String(raw));
  if (n.lt(0) || n.gt(100)) {
    throw Object.assign(new Error(`${label} must be between 0 and 100`), {
      code: 'BAD_REQUEST',
      status: 400,
    });
  }
  return n.toFixed(2);
}

function normalizeWorkingDays(raw: unknown, maxDays: number): number | null {
  if (raw === null || raw === undefined || raw === '') return null;
  const n = typeof raw === 'number' ? raw : Number(String(raw).trim());
  if (!Number.isFinite(n) || !Number.isInteger(n)) {
    throw Object.assign(new Error('Working days must be a whole number'), {
      code: 'BAD_REQUEST',
      status: 400,
    });
  }
  if (n < 1 || n > maxDays) {
    throw Object.assign(
      new Error(`Working days must be between 1 and ${maxDays} this month`),
      { code: 'BAD_REQUEST', status: 400 }
    );
  }
  return n;
}

/**
 * Resolve expert share for a package: PACKAGE > SUBCATEGORY > CATEGORY.
 */
export async function resolveExpertPercent(
  vendorId: string | null | undefined,
  packageId: string | null | undefined
): Promise<ResolvedExpertShare> {
  const full = await resolveIncentiveShareFields(vendorId, { packageId });
  return {
    expertPercent: full.expertPercent,
    inheritedFrom: full.expertPercentFrom,
  };
}

export function computeExpertPayoutFromPercent(
  totalAmount: string | number,
  expertPercent: string
): string {
  const total = asDecimal(totalAmount);
  const pct = asDecimal(expertPercent);
  return toMoney(total.mul(pct).div(100));
}

/**
 * Resolve money payout for a booking from Account expert-share cascade.
 * Returns null when no share is configured for the package/sub/category.
 */
export async function resolveExpertPayoutMoney(
  vendorId: string | null | undefined,
  packageId: string | null | undefined,
  totalAmount: string | number,
  catalogIds?: { categoryId?: string | null; subCategoryId?: string | null }
): Promise<string | null> {
  if (!vendorId || !packageId) return null;
  const resolved = catalogIds
    ? await resolveIncentiveShareFields(vendorId, {
        packageId,
        categoryId: catalogIds.categoryId,
        subCategoryId: catalogIds.subCategoryId,
      })
    : await resolveExpertPercent(vendorId, packageId);
  if (resolved.expertPercent == null) return null;
  const payout = computeExpertPayoutFromPercent(totalAmount, resolved.expertPercent);
  return asDecimal(payout).gt(0) ? payout : null;
}

export type ExpertPayoutEnsureResult<T> = T & {
  expertSharePercent?: string | null;
  expertShareInheritedFrom?: ExpertShareScopeType | null;
};

/**
 * Persist expertPayout from Account share cascade (PACKAGE > SUBCATEGORY > CATEGORY).
 * - Default: fill only when missing/zero.
 * - forceSync (order detail): rewrite when hub share % is configured so UI matches BOM routing,
 *   including cases where a stale full-fare payout was stored.
 */
export async function ensureExpertPayoutPersisted<T extends {
  id: string;
  vendorId?: string | null;
  packageId?: string | null;
  totalAmount?: string | number | null;
  expertPayout?: string | number | null;
}>(
  order: T,
  opts?: { forceSync?: boolean }
): Promise<ExpertPayoutEnsureResult<T>> {
  if (!order?.id) return order;
  const resolved = await resolveExpertPercent(order.vendorId, order.packageId);
  if (resolved.expertPercent == null) {
    return {
      ...order,
      expertSharePercent: null,
      expertShareInheritedFrom: null,
    };
  }

  let money = computeExpertPayoutFromPercent(order.totalAmount ?? 0, resolved.expertPercent);
  if (!asDecimal(money).gt(0)) {
    return {
      ...order,
      expertSharePercent: resolved.expertPercent,
      expertShareInheritedFrom: resolved.inheritedFrom,
    };
  }

  const existing =
    order.expertPayout != null && String(order.expertPayout).trim() !== ''
      ? asDecimal(order.expertPayout)
      : asDecimal(0);
  if (existing.gt(0) && !existing.eq(asDecimal(money))) {
    // Partner Add/Deduct adjustments are already baked into expertPayout; keep them on re-sync.
    let adjustment = (order as { expertPayoutAdjustment?: string | null }).expertPayoutAdjustment;
    if (adjustment === undefined) {
      const row = await prisma.booking.findUnique({
        where: { id: order.id },
        select: { expertPayoutAdjustment: true },
      });
      adjustment = row?.expertPayoutAdjustment ?? null;
    }
    if (adjustment && !asDecimal(adjustment).isZero()) {
      money = toMoney(Prisma.Decimal.max(asDecimal(money).plus(asDecimal(adjustment)), 0));
    }
  }
  const target = asDecimal(money);
  const total = asDecimal(order.totalAmount ?? 0);
  const looksLikeFullFare = existing.gt(0) && total.gt(0) && existing.eq(total);
  const mismatch = existing.gt(0) && !existing.eq(target);
  const shouldWrite =
    existing.lte(0) ||
    (opts?.forceSync === true && (mismatch || looksLikeFullFare)) ||
    looksLikeFullFare;

  if (!shouldWrite) {
    return {
      ...order,
      expertSharePercent: resolved.expertPercent,
      expertShareInheritedFrom: resolved.inheritedFrom,
    };
  }

  const updated = await prisma.booking.update({
    where: { id: order.id },
    data: { expertPayout: money },
    select: { crewChoice: true, helperEmployeeId: true, extraCrewEmployeeIds: true, expertPayoutAdjustment: true },
  });
  let crewSplit: { leadPayoutAmount?: string; helperPayoutAmount?: string } = {};
  if (updated.crewChoice === 'TEAM' && updated.helperEmployeeId) {
    const { splitCrewPayout } = await import('./crew.presence');
    const adjustment = asDecimal(updated.expertPayoutAdjustment ?? 0);
    const split = splitCrewPayout(toMoney(target.minus(adjustment)), 2 + (updated.extraCrewEmployeeIds?.length || 0));
    crewSplit = {
      leadPayoutAmount: toMoney(asDecimal(split.lead).plus(adjustment)),
      helperPayoutAmount: split.member,
    };
    await prisma.booking.update({ where: { id: order.id }, data: crewSplit });
  }
  return {
    ...order,
    ...crewSplit,
    expertPayout: money,
    expertSharePercent: resolved.expertPercent,
    expertShareInheritedFrom: resolved.inheritedFrom,
  };
}

type StoredShare = ShareFieldSet;

type ShareMap = Map<string, StoredShare>;

function shareKey(scopeType: string, scopeId: string) {
  return `${scopeType}:${scopeId}`;
}

function emptyShare(): StoredShare {
  return { expertPercent: null, requiredWorkingDays: null, incentivePercent: null };
}

function pickFieldCascade<K extends keyof ShareFieldSet>(
  levels: Array<{ scope: ExpertShareScopeType; fields: StoredShare | undefined }>,
  key: K
): { value: ShareFieldSet[K]; from: ExpertShareScopeType | null } {
  for (const level of levels) {
    const v = level.fields?.[key];
    if (v != null && v !== ('' as unknown)) {
      return { value: v as ShareFieldSet[K], from: level.scope };
    }
  }
  return { value: null as ShareFieldSet[K], from: null };
}

function resolveFromLevels(
  levels: Array<{ scope: ExpertShareScopeType; fields: StoredShare | undefined }>
): ResolvedIncentiveShare {
  const pct = pickFieldCascade(levels, 'expertPercent');
  const days = pickFieldCascade(levels, 'requiredWorkingDays');
  const inc = pickFieldCascade(levels, 'incentivePercent');
  return {
    expertPercent: pct.value,
    requiredWorkingDays: days.value,
    incentivePercent: inc.value,
    expertPercentFrom: pct.from,
    requiredWorkingDaysFrom: days.from,
    incentivePercentFrom: inc.from,
  };
}

function levelsForPackage(
  shareMap: ShareMap,
  packageId: string,
  subCategoryId: string | null,
  categoryId: string
) {
  return [
    { scope: 'PACKAGE' as const, fields: shareMap.get(shareKey('PACKAGE', packageId)) },
    ...(subCategoryId
      ? [
          {
            scope: 'SUBCATEGORY' as const,
            fields: shareMap.get(shareKey('SUBCATEGORY', subCategoryId)),
          },
        ]
      : []),
    { scope: 'CATEGORY' as const, fields: shareMap.get(shareKey('CATEGORY', categoryId)) },
  ];
}

function levelsForSubcategory(shareMap: ShareMap, subCategoryId: string, categoryId: string) {
  return [
    { scope: 'SUBCATEGORY' as const, fields: shareMap.get(shareKey('SUBCATEGORY', subCategoryId)) },
    { scope: 'CATEGORY' as const, fields: shareMap.get(shareKey('CATEGORY', categoryId)) },
  ];
}

function levelsForCategory(shareMap: ShareMap, categoryId: string) {
  return [{ scope: 'CATEGORY' as const, fields: shareMap.get(shareKey('CATEGORY', categoryId)) }];
}

async function loadShareMap(vendorId: string): Promise<ShareMap> {
  const shares = await prisma.vendorExpertShare.findMany({
    where: { vendorId },
    select: {
      scopeType: true,
      scopeId: true,
      expertPercent: true,
      requiredWorkingDays: true,
      incentivePercent: true,
    },
  });
  const map: ShareMap = new Map();
  for (const s of shares) {
    map.set(shareKey(s.scopeType, s.scopeId), {
      expertPercent: s.expertPercent != null ? toMoney(s.expertPercent) : null,
      requiredWorkingDays: s.requiredWorkingDays ?? null,
      incentivePercent: s.incentivePercent != null ? toMoney(s.incentivePercent) : null,
    });
  }
  return map;
}

/**
 * Resolve payout %, working days, and incentive % with independent PACKAGE > SUB > CAT cascade.
 */
export async function resolveIncentiveShareFields(
  vendorId: string | null | undefined,
  ids: {
    packageId?: string | null;
    subCategoryId?: string | null;
    categoryId?: string | null;
  }
): Promise<ResolvedIncentiveShare> {
  const empty: ResolvedIncentiveShare = {
    expertPercent: null,
    requiredWorkingDays: null,
    incentivePercent: null,
    expertPercentFrom: null,
    requiredWorkingDaysFrom: null,
    incentivePercentFrom: null,
  };
  if (!vendorId) return empty;

  let categoryId = ids.categoryId ?? null;
  let subCategoryId = ids.subCategoryId ?? null;
  const packageId = ids.packageId ?? null;

  if (packageId && (!categoryId || subCategoryId === undefined)) {
    const pkg = await prisma.servicePackage.findUnique({
      where: { id: packageId },
      select: {
        id: true,
        service: { select: { categoryId: true, subCategoryId: true } },
      },
    });
    if (!pkg?.service) return empty;
    categoryId = pkg.service.categoryId;
    subCategoryId = pkg.service.subCategoryId;
  }

  if (!categoryId && !subCategoryId && !packageId) return empty;

  const shareMap = await loadShareMap(vendorId);

  if (packageId && categoryId) {
    return resolveFromLevels(levelsForPackage(shareMap, packageId, subCategoryId, categoryId));
  }
  if (subCategoryId && categoryId) {
    return resolveFromLevels(levelsForSubcategory(shareMap, subCategoryId, categoryId));
  }
  if (categoryId) {
    return resolveFromLevels(levelsForCategory(shareMap, categoryId));
  }
  return empty;
}

function nodeShareFields(
  shareMap: ShareMap,
  scopeType: ExpertShareScopeType,
  scopeId: string,
  resolved: ResolvedIncentiveShare
) {
  const explicit = shareMap.get(shareKey(scopeType, scopeId)) ?? emptyShare();
  return {
    expertPercent: explicit.expertPercent,
    effectivePercent: resolved.expertPercent,
    inheritedFrom: resolved.expertPercentFrom,
    requiredWorkingDays: explicit.requiredWorkingDays,
    effectiveRequiredWorkingDays: resolved.requiredWorkingDays,
    requiredWorkingDaysFrom: resolved.requiredWorkingDaysFrom,
    incentivePercent: explicit.incentivePercent,
    effectiveIncentivePercent: resolved.incentivePercent,
    incentivePercentFrom: resolved.incentivePercentFrom,
  };
}

/**
 * Hub-assigned catalog tree with explicit + effective expert shares / incentive fields.
 */
export async function getExpertShareTree(vendorId: string) {
  const [hubConfigs, vendorServices, shareMap] = await Promise.all([
    prisma.hubPackageConfig.findMany({
      where: { vendorId, isActive: true, package: { isActive: true } },
      select: {
        packageId: true,
        package: {
          select: {
            id: true,
            name: true,
            title: true,
            parentPackageId: true,
            parentPackage: { select: { name: true, title: true } },
            discountedPrice: true,
            originalPrice: true,
            price: true,
            serviceId: true,
            service: {
              select: {
                id: true,
                name: true,
                categoryId: true,
                subCategoryId: true,
                category: { select: { id: true, name: true } },
                subCategory: { select: { id: true, name: true } },
              },
            },
          },
        },
      },
    }),
    prisma.vendorService.findMany({
      where: { vendorId, isActive: true, service: { isActive: true, deletedAt: null } },
      select: {
        serviceId: true,
        service: {
          select: {
            id: true,
            name: true,
            categoryId: true,
            subCategoryId: true,
            category: { select: { id: true, name: true } },
            subCategory: { select: { id: true, name: true } },
            packages: {
              where: { isActive: true },
              select: {
                id: true,
                name: true,
                title: true,
                parentPackageId: true,
                parentPackage: { select: { name: true, title: true } },
                discountedPrice: true,
                originalPrice: true,
                price: true,
              },
            },
          },
        },
      },
    }),
    loadShareMap(vendorId),
  ]);

  type PkgNode = {
    scopeType: 'PACKAGE';
    scopeId: string;
    name: string;
    unitPrice: string;
    expertPercent: string | null;
    effectivePercent: string | null;
    inheritedFrom: ExpertShareScopeType | null;
    requiredWorkingDays: number | null;
    effectiveRequiredWorkingDays: number | null;
    requiredWorkingDaysFrom: ExpertShareScopeType | null;
    incentivePercent: string | null;
    effectiveIncentivePercent: string | null;
    incentivePercentFrom: ExpertShareScopeType | null;
  };
  type SubNode = {
    scopeType: 'SUBCATEGORY';
    scopeId: string;
    name: string;
    expertPercent: string | null;
    effectivePercent: string | null;
    inheritedFrom: ExpertShareScopeType | null;
    requiredWorkingDays: number | null;
    effectiveRequiredWorkingDays: number | null;
    requiredWorkingDaysFrom: ExpertShareScopeType | null;
    incentivePercent: string | null;
    effectiveIncentivePercent: string | null;
    incentivePercentFrom: ExpertShareScopeType | null;
    packages: PkgNode[];
  };
  type CatNode = {
    scopeType: 'CATEGORY';
    scopeId: string;
    name: string;
    expertPercent: string | null;
    effectivePercent: string | null;
    inheritedFrom: ExpertShareScopeType | null;
    requiredWorkingDays: number | null;
    effectiveRequiredWorkingDays: number | null;
    requiredWorkingDaysFrom: ExpertShareScopeType | null;
    incentivePercent: string | null;
    effectiveIncentivePercent: string | null;
    incentivePercentFrom: ExpertShareScopeType | null;
    subcategories: SubNode[];
  };

  const categories = new Map<string, CatNode>();
  const ensureCategory = (id: string, name: string) => {
    let cat = categories.get(id);
    if (!cat) {
      const eff = resolveFromLevels(levelsForCategory(shareMap, id));
      cat = {
        scopeType: 'CATEGORY',
        scopeId: id,
        name,
        ...nodeShareFields(shareMap, 'CATEGORY', id, eff),
        subcategories: [],
      };
      categories.set(id, cat);
    }
    return cat;
  };
  const ensureSub = (cat: CatNode, subId: string, subName: string) => {
    let sub = cat.subcategories.find((s) => s.scopeId === subId);
    if (!sub) {
      const eff = resolveFromLevels(levelsForSubcategory(shareMap, subId, cat.scopeId));
      sub = {
        scopeType: 'SUBCATEGORY',
        scopeId: subId,
        name: subName,
        ...nodeShareFields(shareMap, 'SUBCATEGORY', subId, eff),
        packages: [],
      };
      cat.subcategories.push(sub);
    }
    return sub;
  };
  const addPackage = (
    cat: CatNode,
    subId: string | null,
    subName: string | null,
    pkg: { id: string; name: string; unitPrice: string }
  ) => {
    const targetSubId = subId || `__uncat__:${cat.scopeId}`;
    const targetSubName = subName || 'General';
    const sub = ensureSub(cat, targetSubId, targetSubName);
    if (sub.packages.some((p) => p.scopeId === pkg.id)) return;
    const eff = resolveFromLevels(levelsForPackage(shareMap, pkg.id, subId, cat.scopeId));
    sub.packages.push({
      scopeType: 'PACKAGE',
      scopeId: pkg.id,
      name: pkg.name,
      unitPrice: pkg.unitPrice,
      ...nodeShareFields(shareMap, 'PACKAGE', pkg.id, eff),
    });
  };

  const packageUnitPrice = (p: {
    discountedPrice?: string | null;
    originalPrice?: string | null;
    price?: string | null;
  }) => toMoney(p.discountedPrice || p.originalPrice || p.price || 0);

  const packageName = (p: {
    name?: string | null;
    title?: string | null;
    parentPackage?: { name?: string | null; title?: string | null } | null;
  }) => {
    const base = (p.name || p.title || 'Package').trim();
    return p.parentPackage
      ? `${(p.parentPackage.name || p.parentPackage.title || 'Package').trim()} · ${base}`
      : base;
  };

  const groupPackageIds = new Set<string>();
  for (const row of hubConfigs) {
    if (row.package?.parentPackageId) groupPackageIds.add(row.package.parentPackageId);
  }
  for (const vs of vendorServices) {
    for (const p of vs.service?.packages ?? []) {
      if (p.parentPackageId) groupPackageIds.add(p.parentPackageId);
    }
  }

  for (const row of hubConfigs) {
    const pkg = row.package;
    const svc = pkg?.service;
    if (!pkg || !svc?.category) continue;
    if (groupPackageIds.has(pkg.id)) continue;
    const cat = ensureCategory(svc.category.id, svc.category.name);
    addPackage(cat, svc.subCategory?.id ?? null, svc.subCategory?.name ?? null, {
      id: pkg.id,
      name: packageName(pkg),
      unitPrice: packageUnitPrice(pkg),
    });
  }

  for (const vs of vendorServices) {
    const svc = vs.service;
    if (!svc?.category) continue;
    const cat = ensureCategory(svc.category.id, svc.category.name);
    for (const pkg of svc.packages) {
      if (groupPackageIds.has(pkg.id)) continue;
      addPackage(cat, svc.subCategory?.id ?? null, svc.subCategory?.name ?? null, {
        id: pkg.id,
        name: packageName(pkg),
        unitPrice: packageUnitPrice(pkg),
      });
    }
  }

  const tree = Array.from(categories.values())
    .map((cat) => ({
      ...cat,
      subcategories: cat.subcategories
        .map((sub) => ({
          ...sub,
          packages: sub.packages.sort((a, b) => a.name.localeCompare(b.name)),
        }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));

  return {
    categories: tree,
    maxWorkingDays: currentMonthMaxWorkingDays(),
  };
}

export async function upsertExpertShare(params: {
  vendorId: string;
  scopeType: ExpertShareScopeType;
  scopeId: string;
  expertPercent: unknown;
  requiredWorkingDays?: unknown;
  incentivePercent?: unknown;
}) {
  const { vendorId, scopeType, scopeId } = params;
  if (!scopeId?.trim()) {
    throw Object.assign(new Error('scopeId is required'), { code: 'BAD_REQUEST', status: 400 });
  }
  if (!['CATEGORY', 'SUBCATEGORY', 'PACKAGE'].includes(scopeType)) {
    throw Object.assign(new Error('Invalid scopeType'), { code: 'BAD_REQUEST', status: 400 });
  }

  const maxDays = currentMonthMaxWorkingDays();
  const percent = normalizePercent(params.expertPercent, 'Expert percent');
  const incentivePercent = normalizePercent(params.incentivePercent, 'Incentive percent');
  const requiredWorkingDays = normalizeWorkingDays(params.requiredWorkingDays, maxDays);

  const allCleared = percent == null && incentivePercent == null && requiredWorkingDays == null;
  if (allCleared) {
    await prisma.vendorExpertShare.deleteMany({
      where: { vendorId, scopeType, scopeId },
    });
    return {
      cleared: true,
      scopeType,
      scopeId,
      expertPercent: null,
      requiredWorkingDays: null,
      incentivePercent: null,
      maxWorkingDays: maxDays,
    };
  }

  const row = await prisma.vendorExpertShare.upsert({
    where: {
      vendorId_scopeType_scopeId: { vendorId, scopeType, scopeId },
    },
    create: {
      vendorId,
      scopeType,
      scopeId,
      expertPercent: percent,
      requiredWorkingDays,
      incentivePercent,
    },
    update: {
      expertPercent: percent,
      requiredWorkingDays,
      incentivePercent,
    },
  });

  return {
    cleared: false,
    scopeType: row.scopeType,
    scopeId: row.scopeId,
    expertPercent: row.expertPercent,
    requiredWorkingDays: row.requiredWorkingDays,
    incentivePercent: row.incentivePercent,
    maxWorkingDays: maxDays,
  };
}
