import { prisma } from '../config/prisma';
import { asDecimal, toMoney } from '../utils/money';

export type ExpertShareScopeType = 'CATEGORY' | 'SUBCATEGORY' | 'PACKAGE';

export type ResolvedExpertShare = {
  expertPercent: string | null;
  inheritedFrom: ExpertShareScopeType | null;
};

function normalizePercent(raw: unknown): string | null {
  if (raw === null || raw === undefined || raw === '') return null;
  const n = asDecimal(String(raw));
  if (n.lt(0) || n.gt(100)) {
    throw Object.assign(new Error('Expert percent must be between 0 and 100'), {
      code: 'BAD_REQUEST',
      status: 400,
    });
  }
  return n.toFixed(2);
}

/**
 * Resolve expert share for a package: PACKAGE > SUBCATEGORY > CATEGORY.
 */
export async function resolveExpertPercent(
  vendorId: string | null | undefined,
  packageId: string | null | undefined
): Promise<ResolvedExpertShare> {
  if (!vendorId || !packageId) {
    return { expertPercent: null, inheritedFrom: null };
  }

  const pkg = await prisma.servicePackage.findUnique({
    where: { id: packageId },
    select: {
      id: true,
      service: { select: { categoryId: true, subCategoryId: true } },
    },
  });
  if (!pkg?.service) {
    return { expertPercent: null, inheritedFrom: null };
  }

  const categoryId = pkg.service.categoryId;
  const subCategoryId = pkg.service.subCategoryId;

  const shares = await prisma.vendorExpertShare.findMany({
    where: {
      vendorId,
      OR: [
        { scopeType: 'PACKAGE', scopeId: packageId },
        ...(subCategoryId ? [{ scopeType: 'SUBCATEGORY' as const, scopeId: subCategoryId }] : []),
        { scopeType: 'CATEGORY', scopeId: categoryId },
      ],
    },
    select: { scopeType: true, scopeId: true, expertPercent: true },
  });

  const byKey = new Map(shares.map((s) => [`${s.scopeType}:${s.scopeId}`, s.expertPercent]));

  const pkgShare = byKey.get(`PACKAGE:${packageId}`);
  if (pkgShare != null) {
    return { expertPercent: toMoney(pkgShare), inheritedFrom: 'PACKAGE' };
  }
  if (subCategoryId) {
    const subShare = byKey.get(`SUBCATEGORY:${subCategoryId}`);
    if (subShare != null) {
      return { expertPercent: toMoney(subShare), inheritedFrom: 'SUBCATEGORY' };
    }
  }
  const catShare = byKey.get(`CATEGORY:${categoryId}`);
  if (catShare != null) {
    return { expertPercent: toMoney(catShare), inheritedFrom: 'CATEGORY' };
  }
  return { expertPercent: null, inheritedFrom: null };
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
  totalAmount: string | number
): Promise<string | null> {
  if (!vendorId || !packageId) return null;
  const resolved = await resolveExpertPercent(vendorId, packageId);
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

  const money = computeExpertPayoutFromPercent(order.totalAmount ?? 0, resolved.expertPercent);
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

  await prisma.booking.update({
    where: { id: order.id },
    data: { expertPayout: money },
  });
  return {
    ...order,
    expertPayout: money,
    expertSharePercent: resolved.expertPercent,
    expertShareInheritedFrom: resolved.inheritedFrom,
  };
}

type ShareMap = Map<string, string>;

function shareKey(scopeType: string, scopeId: string) {
  return `${scopeType}:${scopeId}`;
}

function effectiveForPackage(
  shareMap: ShareMap,
  packageId: string,
  subCategoryId: string | null,
  categoryId: string
): ResolvedExpertShare {
  const pkg = shareMap.get(shareKey('PACKAGE', packageId));
  if (pkg != null) return { expertPercent: pkg, inheritedFrom: 'PACKAGE' };
  if (subCategoryId) {
    const sub = shareMap.get(shareKey('SUBCATEGORY', subCategoryId));
    if (sub != null) return { expertPercent: sub, inheritedFrom: 'SUBCATEGORY' };
  }
  const cat = shareMap.get(shareKey('CATEGORY', categoryId));
  if (cat != null) return { expertPercent: cat, inheritedFrom: 'CATEGORY' };
  return { expertPercent: null, inheritedFrom: null };
}

function effectiveForSubcategory(
  shareMap: ShareMap,
  subCategoryId: string,
  categoryId: string
): ResolvedExpertShare {
  const sub = shareMap.get(shareKey('SUBCATEGORY', subCategoryId));
  if (sub != null) return { expertPercent: sub, inheritedFrom: 'SUBCATEGORY' };
  const cat = shareMap.get(shareKey('CATEGORY', categoryId));
  if (cat != null) return { expertPercent: cat, inheritedFrom: 'CATEGORY' };
  return { expertPercent: null, inheritedFrom: null };
}

function effectiveForCategory(shareMap: ShareMap, categoryId: string): ResolvedExpertShare {
  const cat = shareMap.get(shareKey('CATEGORY', categoryId));
  if (cat != null) return { expertPercent: cat, inheritedFrom: 'CATEGORY' };
  return { expertPercent: null, inheritedFrom: null };
}

/**
 * Hub-assigned catalog tree with explicit + effective expert shares.
 */
export async function getExpertShareTree(vendorId: string) {
  const [hubConfigs, vendorServices, shares] = await Promise.all([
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
    prisma.vendorExpertShare.findMany({
      where: { vendorId },
      select: { scopeType: true, scopeId: true, expertPercent: true },
    }),
  ]);

  const shareMap: ShareMap = new Map(
    shares.map((s) => [shareKey(s.scopeType, s.scopeId), toMoney(s.expertPercent)])
  );

  type PkgNode = {
    scopeType: 'PACKAGE';
    scopeId: string;
    name: string;
    unitPrice: string;
    expertPercent: string | null;
    effectivePercent: string | null;
    inheritedFrom: ExpertShareScopeType | null;
  };
  type SubNode = {
    scopeType: 'SUBCATEGORY';
    scopeId: string;
    name: string;
    expertPercent: string | null;
    effectivePercent: string | null;
    inheritedFrom: ExpertShareScopeType | null;
    packages: PkgNode[];
  };
  type CatNode = {
    scopeType: 'CATEGORY';
    scopeId: string;
    name: string;
    expertPercent: string | null;
    effectivePercent: string | null;
    inheritedFrom: ExpertShareScopeType | null;
    subcategories: SubNode[];
  };

  const categories = new Map<string, CatNode>();
  const ensureCategory = (id: string, name: string) => {
    let cat = categories.get(id);
    if (!cat) {
      const eff = effectiveForCategory(shareMap, id);
      cat = {
        scopeType: 'CATEGORY',
        scopeId: id,
        name,
        expertPercent: shareMap.get(shareKey('CATEGORY', id)) ?? null,
        effectivePercent: eff.expertPercent,
        inheritedFrom: eff.inheritedFrom,
        subcategories: [],
      };
      categories.set(id, cat);
    }
    return cat;
  };
  const ensureSub = (cat: CatNode, subId: string, subName: string) => {
    let sub = cat.subcategories.find((s) => s.scopeId === subId);
    if (!sub) {
      const eff = effectiveForSubcategory(shareMap, subId, cat.scopeId);
      sub = {
        scopeType: 'SUBCATEGORY',
        scopeId: subId,
        name: subName,
        expertPercent: shareMap.get(shareKey('SUBCATEGORY', subId)) ?? null,
        effectivePercent: eff.expertPercent,
        inheritedFrom: eff.inheritedFrom,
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
    const eff = effectiveForPackage(shareMap, pkg.id, subId, cat.scopeId);
    sub.packages.push({
      scopeType: 'PACKAGE',
      scopeId: pkg.id,
      name: pkg.name,
      unitPrice: pkg.unitPrice,
      expertPercent: shareMap.get(shareKey('PACKAGE', pkg.id)) ?? null,
      effectivePercent: eff.expertPercent,
      inheritedFrom: eff.inheritedFrom,
    });
  };

  const packageUnitPrice = (p: {
    discountedPrice?: string | null;
    originalPrice?: string | null;
    price?: string | null;
    name?: string | null;
    title?: string | null;
  }) => toMoney(p.discountedPrice || p.originalPrice || p.price || 0);

  const packageName = (p: {
    name?: string | null;
    title?: string | null;
    parentPackage?: { name?: string | null; title?: string | null } | null;
  }) => {
    const base = (p.name || p.title || 'Package').trim();
    return p.parentPackage ? `${(p.parentPackage.name || p.parentPackage.title || 'Package').trim()} · ${base}` : base;
  };

  // Packages that hold sub-packages are non-bookable groups: shares are set on the sub-packages.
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

  return { categories: tree };
}

export async function upsertExpertShare(params: {
  vendorId: string;
  scopeType: ExpertShareScopeType;
  scopeId: string;
  expertPercent: unknown;
}) {
  const { vendorId, scopeType, scopeId } = params;
  if (!scopeId?.trim()) {
    throw Object.assign(new Error('scopeId is required'), { code: 'BAD_REQUEST', status: 400 });
  }
  if (!['CATEGORY', 'SUBCATEGORY', 'PACKAGE'].includes(scopeType)) {
    throw Object.assign(new Error('Invalid scopeType'), { code: 'BAD_REQUEST', status: 400 });
  }

  const percent = normalizePercent(params.expertPercent);
  if (percent == null) {
    await prisma.vendorExpertShare.deleteMany({
      where: { vendorId, scopeType, scopeId },
    });
    return { cleared: true, scopeType, scopeId, expertPercent: null };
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
    },
    update: { expertPercent: percent },
  });

  return {
    cleared: false,
    scopeType: row.scopeType,
    scopeId: row.scopeId,
    expertPercent: row.expertPercent,
  };
}
