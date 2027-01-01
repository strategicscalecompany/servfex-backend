import { DEFAULT_HOME_LAYOUT, normalizeHomeLayoutValue } from './settings.controller';
import { Request, Response } from 'express';
import { Prisma } from '@prisma/client';
import { prisma } from '../config/prisma';
import { sendSuccess, sendError } from '../utils/response';
import { haversineKm, isValidCoordinate } from '../services/dispatch.rules';
import { toMoney } from '../utils/money';
import { withCatalogContent } from '../utils/package-content';
import {
  applyPricedOption,
  normalizeDiscountRule,
  priceOption,
} from '../services/hub-pricing.service';

interface CacheEntry<T> {
  data: T;
  meta?: any;
  expiresAt: number;
}

const catalogMemoryCache = new Map<string, CacheEntry<any>>();
const CACHE_TTL_MS = 2 * 60 * 1000; // 2 minutes in-memory cache
const HUB_LIST_TTL_MS = 45_000;
let reachabilityHubCache: { rows: any[]; expiresAt: number } | null = null;
let contactHubCache: { rows: any[]; expiresAt: number } | null = null;
const homeLayoutCache = new Map<string, CacheEntry<any>>();

export const invalidateCatalogCache = (): void => {
  catalogMemoryCache.clear();
  homeLayoutCache.clear();
  reachabilityHubCache = null;
  contactHubCache = null;
};

async function loadReachabilityHubs() {
  if (reachabilityHubCache && reachabilityHubCache.expiresAt > Date.now()) {
    return reachabilityHubCache.rows;
  }
  const rows = await prisma.vendorProfile.findMany({
    where: { isActive: true },
    select: {
      id: true,
      companyName: true,
      warehouseName: true,
      latitude: true,
      longitude: true,
      serviceRadiusKm: true,
    },
  });
  reachabilityHubCache = { rows, expiresAt: Date.now() + HUB_LIST_TTL_MS };
  return rows;
}

async function loadContactHubs() {
  if (contactHubCache && contactHubCache.expiresAt > Date.now()) {
    return contactHubCache.rows;
  }
  const rows = await prisma.vendorProfile.findMany({
    where: { isActive: true },
    select: {
      id: true,
      companyName: true,
      warehouseName: true,
      warehousePhone: true,
      latitude: true,
      longitude: true,
      user: { select: { phone: true, name: true, status: true, deletedAt: true } },
      managers: {
        where: { kind: 'OPERATIONS', user: { status: 'ACTIVE', deletedAt: null } },
        orderBy: { createdAt: 'asc' },
        take: 1,
        select: {
          user: { select: { name: true, phone: true } },
        },
      },
    },
  });
  contactHubCache = { rows, expiresAt: Date.now() + HUB_LIST_TTL_MS };
  return rows;
}

const notDeletedClause = {
  OR: [
    { deletedAt: null },
    { deletedAt: { isSet: false } },
  ],
};

const parseCoord = (raw: unknown): number | null => {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
  }
  return null;
};

type CatalogReachability = {
  serviceIds: Set<string>;
  /** Packages BOM explicitly enabled for the matched hub (HubPackageConfig.isActive). */
  packageIds: Set<string>;
  /** False when no hub covers the customer point (or location is missing). */
  inServiceArea: boolean;
  matchedHubId?: string | null;
  matchedHubName?: string | null;
  distanceKm?: number | null;
  /** Nearest-hub VendorService.customPrice by serviceId (null = use catalog base). */
  priceByServiceId: Map<string, string | null>;
  /** BOM discount for a bookable option on the matched hub. */
  discountByPackageId: Map<string, { discountType: 'PERCENT' | 'AMOUNT'; discountValue: string }>;
};

const OUT_OF_AREA_MESSAGE =
  'Services are not available in your location. Please contact the nearest Business Operation Manager.';

const coveragePayload = (reachability: CatalogReachability) => ({
  inServiceArea: reachability.inServiceArea,
  message: reachability.inServiceArea ? null : OUT_OF_AREA_MESSAGE,
  matchedHubId: reachability.matchedHubId ?? null,
  matchedHubName: reachability.matchedHubName ?? null,
  distanceKm: reachability.distanceKm ?? null,
});

/**
 * Inside a hub radius: ONLY services assigned to the nearest covering hub.
 * Outside every hub (or no GPS): empty catalog + inServiceArea=false so the app
 * shows the unavailable banner / Request / call-HOM — not the full platform list.
 */
const resolveReachableServiceIds = async (
  latitude: number | null,
  longitude: number | null
): Promise<CatalogReachability> => {
  const emptyReachability = (): CatalogReachability => ({
    serviceIds: new Set(),
    packageIds: new Set(),
    inServiceArea: false,
    priceByServiceId: new Map(),
    discountByPackageId: new Map(),
  });

  const hasCustomerPoint = isValidCoordinate(latitude, longitude);
  if (!hasCustomerPoint) {
    return emptyReachability();
  }

  const hubs = await loadReachabilityHubs();

  type Covering = { id: string; name: string; distanceKm: number };
  const covering: Covering[] = [];
  for (const hub of hubs) {
    if (!isValidCoordinate(hub.latitude, hub.longitude)) continue;
    const radiusKm =
      typeof hub.serviceRadiusKm === 'number' && hub.serviceRadiusKm > 0 ? hub.serviceRadiusKm : 15;
    const distanceKm = haversineKm(
      latitude as number,
      longitude as number,
      hub.latitude as number,
      hub.longitude as number
    );
    if (distanceKm <= radiusKm) {
      covering.push({
        id: hub.id,
        name: hub.warehouseName || hub.companyName,
        distanceKm,
      });
    }
  }

  if (covering.length === 0) {
    return emptyReachability();
  }

  covering.sort((a, b) => a.distanceKm - b.distanceKm);
  const nearest = covering[0];

  const [assignments, enabledPackages, discountRows] = await Promise.all([
    prisma.vendorService.findMany({
      where: {
        vendorId: nearest.id,
        service: {
          isActive: true,
          ...notDeletedClause,
        },
      },
      select: { serviceId: true, customPrice: true },
    }),
    prisma.hubPackageConfig.findMany({
      where: { vendorId: nearest.id, isActive: true },
      select: {
        packageId: true,
        package: {
          select: {
            serviceId: true,
            isActive: true,
            service: { select: { isActive: true, deletedAt: true } },
          },
        },
      },
    }),
    prisma.hubPackageConfig.findMany({
      where: { vendorId: nearest.id },
      select: { packageId: true, discountType: true, discountValue: true },
    }),
  ]);

  const priceByServiceId = new Map<string, string | null>();
  for (const row of assignments) {
    const custom =
      row.customPrice != null && String(row.customPrice).trim() !== ''
        ? toMoney(row.customPrice)
        : null;
    priceByServiceId.set(row.serviceId, custom);
  }

  // BOM-enabled packages drive discoverability; VendorService only supplies optional hub price.
  const packageIds = new Set<string>();
  const serviceIds = new Set<string>();
  for (const row of enabledPackages) {
    const pkg = row.package;
    if (!pkg?.isActive) continue;
    if (pkg.service?.isActive === false) continue;
    if (pkg.service?.deletedAt) continue;
    packageIds.add(row.packageId);
    serviceIds.add(pkg.serviceId);
    if (!priceByServiceId.has(pkg.serviceId)) {
      priceByServiceId.set(pkg.serviceId, null);
    }
  }

  const discountByPackageId = new Map<string, { discountType: 'PERCENT' | 'AMOUNT'; discountValue: string }>();
  for (const row of discountRows) {
    const rule = normalizeDiscountRule(row.discountType, row.discountValue);
    if (rule) discountByPackageId.set(row.packageId, rule);
  }

  return {
    serviceIds,
    packageIds,
    discountByPackageId,
    inServiceArea: true,
    matchedHubId: nearest.id,
    matchedHubName: nearest.name,
    distanceKm: nearest.distanceKm,
    priceByServiceId,
  };
};

const digitsOnlyPhone = (raw: string | null | undefined): string =>
  (raw || '').replace(/\D/g, '');

/**
 * Nearest active fulfillment hub + its Business Operation Manager phone for out-of-area requests.
 */
const resolveNearestHubOperationsContact = async (
  latitude: number | null,
  longitude: number | null
): Promise<{
  hubId: string;
  hubName: string;
  managerName: string;
  phone: string;
  hubPhone: string;
  distanceKm: number | null;
} | null> => {
  const hubs = await loadContactHubs();

  if (hubs.length === 0) return null;

  const hasCustomerPoint = isValidCoordinate(latitude, longitude);
  type Ranked = {
    hub: (typeof hubs)[number];
    distanceKm: number | null;
  };

  const ranked: Ranked[] = hubs.map((hub) => {
    if (
      hasCustomerPoint &&
      isValidCoordinate(hub.latitude, hub.longitude)
    ) {
      return {
        hub,
        distanceKm: haversineKm(
          latitude as number,
          longitude as number,
          hub.latitude as number,
          hub.longitude as number
        ),
      };
    }
    return { hub, distanceKm: null };
  });

  ranked.sort((a, b) => {
    if (a.distanceKm == null && b.distanceKm == null) return 0;
    if (a.distanceKm == null) return 1;
    if (b.distanceKm == null) return -1;
    return a.distanceKm - b.distanceKm;
  });

  for (const row of ranked) {
    const manager = row.hub.managers[0]?.user;
    const managerPhone = digitsOnlyPhone(manager?.phone);
    const warehousePhone = digitsOnlyPhone(row.hub.warehousePhone);
    const ownerPhone =
      row.hub.user?.status === 'ACTIVE' && !row.hub.user?.deletedAt
        ? digitsOnlyPhone(row.hub.user.phone)
        : '';
    const hubPhone = warehousePhone || ownerPhone;
    const phone = managerPhone || hubPhone;
    if (!phone && !hubPhone) continue;

    return {
      hubId: row.hub.id,
      hubName: row.hub.warehouseName || row.hub.companyName,
      managerName: manager?.name || row.hub.user?.name || 'Hub Operations',
      phone: phone || hubPhone,
      hubPhone,
      distanceKm: row.distanceKm,
    };
  }

  return null;
};

const CATALOG_SERVICE_INCLUDE = {
  category: {
    select: { id: true, name: true, slug: true, icon: true, iconUrl: true },
  },
  subCategory: {
    select: { id: true, name: true, displayOrder: true },
  },
  packages: {
    where: { isActive: true },
    orderBy: [{ displayOrder: 'asc' as const }, { discountedPrice: 'asc' as const }],
    include: {
      addOns: {
        where: { isActive: true },
        orderBy: [{ displayOrder: 'asc' as const }, { createdAt: 'asc' as const }],
      },
      addOnLinks: {
        orderBy: [{ displayOrder: 'asc' as const }, { createdAt: 'asc' as const }],
        include: { addOn: true },
      },
    },
  },
} satisfies Prisma.ServiceInclude;

const sanitizeCatalogService = (s: any) => ({
  ...s,
  imageUrl: s.imageUrl && s.imageUrl.startsWith('data:') && s.imageUrl.length > 2000 ? (s.iconUrl || '') : s.imageUrl,
  category: s.category
    ? {
        ...s.category,
        icon:
          s.category.icon && s.category.icon.startsWith('data:') && s.category.icon.length > 2000
            ? s.category.iconUrl || ''
            : s.category.icon,
      }
    : null,
  packages: Array.isArray(s.packages) ? s.packages.map((pkg: any) => withCatalogContent(pkg)) : s.packages,
});

/**
 * Authoritative hub sell price: VendorService.customPrice overrides catalog startingPrice
 * and package discountedPrice for the customer's matched fulfillment hub.
 */
const applyHubSellPrice = (service: any, sellPrice: string | null | undefined) => {
  const base = sanitizeCatalogService(service);
  if (!sellPrice) return base;
  const packages = Array.isArray(base.packages)
    ? base.packages.map((pkg: any) => {
        // Requirement options keep their own price. A hub service price must not flatten every count to one amount.
        if (pkg.parentPackageId) return pkg;
        const catalogSell = pkg.discountedPrice ?? pkg.originalPrice ?? base.startingPrice;
        return {
          ...pkg,
          originalPrice: pkg.originalPrice ?? catalogSell,
          discountedPrice: sellPrice,
        };
      })
    : base.packages;
  return {
    ...base,
    startingPrice: sellPrice,
    packages,
  };
};

/**
 * Nest sub-packages under their parent. A parent that has sub-packages is a non-bookable group:
 * it is only listed when at least one sub-package is enabled at the customer's hub, and its price
 * shows the cheapest sub-package ("Starts at"). Packages without sub-packages are unchanged.
 */
const packageAddOns = (pkg: any) => {
  const legacy = Array.isArray(pkg?.addOns) ? pkg.addOns : [];
  const linked = Array.isArray(pkg?.addOnLinks)
    ? pkg.addOnLinks
        .filter((link: any) => link?.addOn && link.addOn.isActive !== false)
        .map((link: any) => ({
          ...link.addOn,
          optionPackageIds: Array.isArray(link.optionPackageIds) ? link.optionPackageIds : [],
          linkId: link.id,
        }))
    : [];
  return [...legacy, ...linked];
};

const nestSubPackages = (packages: any[], isReachable: (pkg: any) => boolean): any[] => {
  const childrenByParent = new Map<string, any[]>();
  for (const pkg of packages) {
    if (pkg.parentPackageId) {
      const list = childrenByParent.get(pkg.parentPackageId) ?? [];
      list.push(pkg);
      childrenByParent.set(pkg.parentPackageId, list);
    }
  }

  const result: any[] = [];
  for (const pkg of packages) {
    if (pkg.parentPackageId) continue; // listed inside its parent
    if (childrenByParent.has(pkg.id)) {
      const kids = (childrenByParent.get(pkg.id) ?? []).filter(isReachable).sort((a, b) => {
        const order = (Number(a.displayOrder) || 0) - (Number(b.displayOrder) || 0);
        if (order) return order;
        const count = (Number(a.unitCount) || 1) - (Number(b.unitCount) || 1);
        if (count) return count;
        return String(a.name || a.title || '').localeCompare(String(b.name || b.title || ''));
      });
      if (kids.length === 0) continue; // nothing in this group is available at the hub
      const unitPrice = (k: any) => {
        const count = Math.max(1, Number(k.unitCount) || 1);
        const unit = Number(k.unitSellPrice);
        if (unit > 0) return unit;
        return Number(k.discountedPrice ?? k.originalPrice ?? Number.POSITIVE_INFINITY) / count;
      };
      const cheapest = kids.reduce((a, b) => (unitPrice(b) < unitPrice(a) ? b : a));
      const addOns = packageAddOns(pkg);
      result.push({
        ...pkg,
        discountedPrice: String(unitPrice(cheapest)),
        originalPrice: cheapest.unitOriginalPrice ?? cheapest.originalPrice ?? pkg.originalPrice,
        addOns,
        subPackages: kids.map((kid) => ({
          ...kid,
          addOns: addOns.filter((addOn: any) => {
            const optionIds = Array.isArray(addOn.optionPackageIds) ? addOn.optionPackageIds : [];
            return optionIds.length === 0 || optionIds.includes(kid.id);
          }),
        })),
      });
    } else if (isReachable(pkg)) {
      result.push({ ...pkg, addOns: packageAddOns(pkg), subPackages: [] });
    }
  }
  return result;
};

const priceCatalogPackage = (pkg: any, reachability: CatalogReachability) => {
  const priced = applyPricedOption(pkg, priceOption(pkg, reachability.discountByPackageId.get(pkg.id)));
  if (!Array.isArray(pkg.subPackages) || pkg.subPackages.length === 0) return priced;
  const subPackages = pkg.subPackages
    .map((kid: any) => applyPricedOption(kid, priceOption(kid, reachability.discountByPackageId.get(kid.id))))
    .sort((a: any, b: any) => {
      const order = (Number(a.displayOrder) || 0) - (Number(b.displayOrder) || 0);
      if (order) return order;
      const count = (Number(a.unitCount) || 1) - (Number(b.unitCount) || 1);
      if (count) return count;
      return String(a.name || a.title || '').localeCompare(String(b.name || b.title || ''));
    });
  const cheapest = subPackages.reduce((best: any, kid: any) =>
    Number(kid.unitSellPrice) < Number(best.unitSellPrice) ? kid : best
  );
  return {
    ...priced,
    subPackages,
    discountedPrice: cheapest.unitSellPrice,
    originalPrice: cheapest.unitOriginalPrice,
    price: cheapest.unitSellPrice,
    startingUnitPrice: cheapest.unitSellPrice,
  };
};

const withHubPricing = (service: any, reachability: CatalogReachability) => {
  const priced = applyHubSellPrice(service, reachability.priceByServiceId.get(service.id));
  if (!Array.isArray(priced.packages) || reachability.packageIds.size === 0) {
    return { ...priced, packages: [] };
  }
  return {
    ...priced,
    packages: nestSubPackages(priced.packages, (pkg: any) => reachability.packageIds.has(pkg.id)).map((pkg: any) =>
      priceCatalogPackage(pkg, reachability)
    ),
  };
};

const parseRequestedIds = (raw: unknown): string[] => {
  const values = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(',') : [];
  return [...new Set(values.map((id) => String(id).trim()).filter((id) => id.length > 0))];
};

const loadCatalogServicesByIds = async (ids: string[], reachability?: CatalogReachability) => {
  if (ids.length === 0) return [];
  const fetched = await prisma.service.findMany({
    where: {
      id: { in: ids },
      isActive: true,
      ...notDeletedClause,
    },
    include: CATALOG_SERVICE_INCLUDE,
  });
  const byId = new Map(
    fetched.map((s) => [
      s.id,
      reachability ? withHubPricing(s, reachability) : sanitizeCatalogService(s),
    ])
  );
  return ids.map((id) => byId.get(id)).filter(Boolean);
};

const attachHomeSectionServices = async (
  sections: Array<{ id: string; title: string; subtitle: string; serviceIds: string[]; enabled: boolean }>,
  reachability?: CatalogReachability
) => {
  const allIds = [...new Set(sections.flatMap((section) => section.serviceIds))];
  const loaded = await loadCatalogServicesByIds(allIds, reachability);
  const byId = new Map(loaded.map((service: any) => [service.id, service]));
  return sections.map((section) => ({
    ...section,
    services: section.serviceIds.map((id) => byId.get(id)).filter(Boolean),
  }));
};

/**
 * List active service categories that have at least one partner-assigned service
 * reachable from the customer's location (radius filter when lat/lng provided).
 * Public - no authentication required.
 */
export const getCatalogCategories = async (req: Request, res: Response): Promise<void> => {
  try {
    const latitude = parseCoord(req.query.latitude ?? req.query.lat);
    const longitude = parseCoord(req.query.longitude ?? req.query.lng);
    const locKey =
      isValidCoordinate(latitude, longitude)
        ? `${(latitude as number).toFixed(3)}:${(longitude as number).toFixed(3)}`
        : 'noloc';
    const reachability = await resolveReachableServiceIds(latitude, longitude);
    const cacheKey = `categories:assigned:${locKey}:${reachability.inServiceArea ? 'in' : 'oor'}`;
    const cached = catalogMemoryCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      res.setHeader('Cache-Control', 'private, max-age=60, stale-while-revalidate=120');
      sendSuccess(res, cached.data, 200);
      return;
    }

    if (reachability.serviceIds.size === 0) {
      const empty = { categories: [] as any[], coverage: coveragePayload(reachability) };
      catalogMemoryCache.set(cacheKey, { data: empty, expiresAt: Date.now() + CACHE_TTL_MS });
      res.setHeader('Cache-Control', 'private, max-age=60, stale-while-revalidate=120');
      sendSuccess(res, empty, 200);
      return;
    }

    const reachableList = [...reachability.serviceIds];

    const serviceTileSelect = {
      id: true,
      name: true,
      slug: true,
      startingPrice: true,
      priceUnit: true,
      durationText: true,
      rating: true,
      reviewCount: true,
      iconUrl: true,
      imageUrl: true,
      bannerImages: true,
      iconName: true,
      categoryId: true,
      subCategoryId: true,
    } as const;

    const categories = await prisma.serviceCategory.findMany({
      where: {
        isActive: true,
        OR: [
          { deletedAt: null },
          { deletedAt: { isSet: false } },
        ],
        services: {
          some: {
            id: { in: reachableList },
            isActive: true,
            ...notDeletedClause,
          },
        },
      },
      orderBy: {
        displayOrder: 'asc',
      },
      include: {
        subCategories: {
          where: { isActive: true },
          orderBy: { displayOrder: 'asc' },
          include: {
            services: {
              where: {
                id: { in: reachableList },
                isActive: true,
                OR: [
                  { deletedAt: null },
                  { deletedAt: { isSet: false } },
                ],
              },
              orderBy: { name: 'asc' },
              select: serviceTileSelect,
            },
          },
        },
        _count: {
          select: {
            services: {
              where: {
                id: { in: reachableList },
                isActive: true,
                ...notDeletedClause,
              },
            },
          },
        },
      },
    });

    // Services with no (active) subcategory never appeared as category tiles in the app —
    // they were counted in _count but omitted from subCategories. Surface each as its own tile.
    const nestedServiceIds = new Set(
      categories.flatMap((cat) =>
        (cat.subCategories || []).flatMap((sub) => (sub.services || []).map((s) => s.id))
      )
    );
    const orphanServices = await prisma.service.findMany({
      where: {
        id: { in: reachableList.filter((id) => !nestedServiceIds.has(id)) },
        isActive: true,
        ...notDeletedClause,
        categoryId: { in: categories.map((c) => c.id) },
      },
      orderBy: { name: 'asc' },
      select: serviceTileSelect,
    });
    const orphansByCategory = new Map<string, typeof orphanServices>();
    for (const svc of orphanServices) {
      const list = orphansByCategory.get(svc.categoryId) || [];
      list.push(svc);
      orphansByCategory.set(svc.categoryId, list);
    }

    const pricedService = (svc: any) => withHubPricing(svc, reachability);

    const sanitizedCategories = categories
      .map((cat) => {
        const subCategories = (cat.subCategories || [])
          .map((sub) => ({
            ...sub,
            services: (sub.services || []).map(pricedService),
          }))
          .filter((sub) => sub.services.length > 0);

        const orphanTiles = (orphansByCategory.get(cat.id) || []).map((svc) => ({
          id: `svc-tile:${svc.id}`,
          categoryId: cat.id,
          name: svc.name,
          iconUrl: svc.iconUrl || svc.imageUrl || null,
          displayOrder: 9999,
          isActive: true,
          createdAt: new Date(0),
          updatedAt: new Date(0),
          services: [pricedService(svc)],
          isSyntheticServiceTile: true,
        }));

        const mergedSubs = [...subCategories, ...orphanTiles];
        const serviceCount =
          typeof cat._count?.services === 'number'
            ? cat._count.services
            : mergedSubs.reduce((sum, sub) => sum + (sub.services?.length || 0), 0);
        return {
          ...cat,
          subCategories: mergedSubs,
          _count: { ...(cat._count || {}), services: serviceCount },
          icon: cat.icon && cat.icon.startsWith('data:') && cat.icon.length > 2000 ? (cat.iconUrl || '') : cat.icon,
          iconUrl: cat.iconUrl && cat.iconUrl.startsWith('data:') && cat.iconUrl.length > 2000 ? null : cat.iconUrl,
        };
      })
      .filter((cat) => (cat._count?.services || 0) > 0 || cat.subCategories.some((s) => s.services.length > 0));

    const resultData = {
      categories: sanitizedCategories,
      coverage: coveragePayload(reachability),
    };
    catalogMemoryCache.set(cacheKey, { data: resultData, expiresAt: Date.now() + CACHE_TTL_MS });

    res.setHeader('Cache-Control', 'private, max-age=60, stale-while-revalidate=120');
    sendSuccess(res, resultData, 200);
  } catch (err: any) {
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

/**
 * List active services with optional category filtering and search.
 * Public - no authentication required.
 */
export const getCatalogServices = async (req: Request, res: Response): Promise<void> => {
  try {
    const categoryId = typeof req.query.categoryId === 'string' ? req.query.categoryId : undefined;
    const subCategoryId = typeof req.query.subCategoryId === 'string' ? req.query.subCategoryId : undefined;
    const categorySlug = typeof req.query.categorySlug === 'string' ? req.query.categorySlug : undefined;
    const search = typeof req.query.search === 'string' ? req.query.search : undefined;
    const isPopular = req.query.isPopular === 'true';
    const requestedIds = parseRequestedIds(req.query.ids);
    const latitude = parseCoord(req.query.latitude ?? req.query.lat);
    const longitude = parseCoord(req.query.longitude ?? req.query.lng);
    const page = parseInt(String(req.query.page || '1'), 10) || 1;
    const limit = Math.min(Math.max(parseInt(String(req.query.limit || '100'), 10) || 100, 1), 100);
    const skip = (page - 1) * limit;

    const locKey =
      isValidCoordinate(latitude, longitude)
        ? `${(latitude as number).toFixed(3)}:${(longitude as number).toFixed(3)}`
        : 'noloc';
    const reachability = await resolveReachableServiceIds(latitude, longitude);
    const cacheKey = `services:assigned:${locKey}:${reachability.inServiceArea ? 'in' : 'oor'}:${categoryId || ''}:${subCategoryId || ''}:${categorySlug || ''}:${search || ''}:${isPopular}:${requestedIds.join(',')}:${page}:${limit}`;
    const cached = catalogMemoryCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      res.setHeader('Cache-Control', 'private, max-age=60, stale-while-revalidate=120');
      sendSuccess(res, cached.data, 200, cached.meta);
      return;
    }

    if (reachability.serviceIds.size === 0) {
      const empty = { services: [] as any[], coverage: coveragePayload(reachability) };
      const meta = { total: 0, page, limit, totalPages: 0 };
      catalogMemoryCache.set(cacheKey, { data: empty, meta, expiresAt: Date.now() + CACHE_TTL_MS });
      res.setHeader('Cache-Control', 'private, max-age=60, stale-while-revalidate=120');
      sendSuccess(res, empty, 200, meta);
      return;
    }

    const reachableList = [...reachability.serviceIds];
    const filteredRequestedIds =
      requestedIds.length > 0 ? requestedIds.filter((id) => reachability.serviceIds.has(id)) : [];

    const where: any = {
      isActive: true,
      ...notDeletedClause,
      id: { in: filteredRequestedIds.length > 0 ? filteredRequestedIds : reachableList },
    };

    if (categoryId) {
      where.categoryId = categoryId;
    } else if (categorySlug) {
      where.category = { slug: categorySlug };
    }

    if (subCategoryId) {
      where.subCategoryId = subCategoryId;
    }

    if (isPopular) {
      where.isPopular = true;
    }

    if (search && search.trim().length > 0) {
      const term = search.trim();
      where.OR = [
        { name: { contains: term, mode: 'insensitive' } },
        { description: { contains: term, mode: 'insensitive' } },
      ];
    }

    const [services, total] = await Promise.all([
      prisma.service.findMany({
        where,
        take: filteredRequestedIds.length > 0 ? Math.min(Math.max(filteredRequestedIds.length, 1), 100) : limit,
        skip: filteredRequestedIds.length > 0 ? 0 : skip,
        orderBy: [{ isPopular: 'desc' }, { rating: 'desc' }],
        include: CATALOG_SERVICE_INCLUDE,
      }),
      prisma.service.count({ where }),
    ]);

    const servicesById = new Map(services.map((s) => [s.id, s]));
    const sanitizedServices =
      filteredRequestedIds.length > 0
        ? filteredRequestedIds
            .map((id) => servicesById.get(id))
            .filter((s): s is NonNullable<typeof s> => s != null)
            .map((s) => withHubPricing(s, reachability))
        : services.map((s) => withHubPricing(s, reachability));

    const resultData = {
      services: sanitizedServices,
      coverage: coveragePayload(reachability),
    };
    const meta = {
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };

    catalogMemoryCache.set(cacheKey, { data: resultData, meta, expiresAt: Date.now() + CACHE_TTL_MS });

    res.setHeader('Cache-Control', 'private, max-age=60, stale-while-revalidate=120');
    sendSuccess(res, resultData, 200, meta);
  } catch (err: any) {
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

/**
 * Get single service details with packages and vendor count.
 * Public - no authentication required.
 */
export const getCatalogServiceById = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = req.params.id as string;
    const latitude = parseCoord(req.query.latitude ?? req.query.lat);
    const longitude = parseCoord(req.query.longitude ?? req.query.lng);
    const locKey =
      isValidCoordinate(latitude, longitude)
        ? `${(latitude as number).toFixed(3)}:${(longitude as number).toFixed(3)}`
        : 'noloc';
    const reachability = await resolveReachableServiceIds(latitude, longitude);

    const cacheKey = `service:${id}:${locKey}:${reachability.matchedHubId || 'none'}`;
    const cached = catalogMemoryCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      res.setHeader('Cache-Control', 'private, max-age=60, stale-while-revalidate=120');
      sendSuccess(res, cached.data, 200);
      return;
    }

    const service = await prisma.service.findFirst({
      where: {
        id,
        isActive: true,
        ...notDeletedClause,
      },
      include: {
        category: true,
        subCategory: true,
        packages: {
          where: { isActive: true },
          orderBy: [{ displayOrder: 'asc' }, { discountedPrice: 'asc' }],
          include: {
            addOns: {
              where: { isActive: true },
              orderBy: [{ displayOrder: 'asc' }, { createdAt: 'asc' }],
            },
            addOnLinks: {
              orderBy: [{ displayOrder: 'asc' }, { createdAt: 'asc' }],
              include: { addOn: true },
            },
          },
        },
        reviews: {
          where: { isHidden: false },
          take: 5,
          orderBy: { createdAt: 'desc' },
          include: {
            customer: {
              select: { name: true, profilePhotoUrl: true },
            },
          },
        },
        _count: {
          select: {
            vendorServices: { where: { isActive: true } },
            reviews: { where: { isHidden: false } },
          },
        },
      },
    });

    if (!service) {
      sendError(res, 'NOT_FOUND', 'Service not found or inactive', 404);
      return;
    }

    const priced = withHubPricing(service, reachability);
    const availableAtHub =
      reachability.inServiceArea &&
      reachability.serviceIds.has(service.id) &&
      Array.isArray(priced.packages) &&
      priced.packages.length > 0;
    const resultData = {
      service: priced,
      coverage: coveragePayload(reachability),
      availableAtHub,
      availabilityMessage: availableAtHub ? null : 'Currently not available',
    };
    catalogMemoryCache.set(cacheKey, { data: resultData, expiresAt: Date.now() + CACHE_TTL_MS });

    res.setHeader('Cache-Control', 'private, max-age=60, stale-while-revalidate=120');
    sendSuccess(res, resultData, 200);
  } catch (err: any) {
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

/**
 * Get popular/trending services.
 * Public - no authentication required.
 */
export const getPopularServices = async (req: Request, res: Response): Promise<void> => {
  try {
    const requestedLimit = Math.min(Math.max(parseInt(String(req.query.limit || '10'), 10) || 10, 1), 50);
    const latitude = parseCoord(req.query.latitude ?? req.query.lat);
    const longitude = parseCoord(req.query.longitude ?? req.query.lng);
    const locKey =
      isValidCoordinate(latitude, longitude)
        ? `${(latitude as number).toFixed(3)}:${(longitude as number).toFixed(3)}`
        : 'noloc';
    const reachability = await resolveReachableServiceIds(latitude, longitude);

    const layoutConfig = await prisma.appConfiguration.findUnique({
      where: { key: 'HOME_LAYOUT' },
    });
    const layoutValue = normalizeHomeLayoutValue(layoutConfig?.value);
    const firstEnabled = Array.isArray(layoutValue.serviceSections)
      ? layoutValue.serviceSections.find((section: any) => section.enabled !== false)
      : null;
    const selectedIds: string[] = (
      Array.isArray(firstEnabled?.serviceIds)
        ? firstEnabled.serviceIds.filter((id: unknown) => typeof id === 'string' && id.length > 0)
        : Array.isArray(layoutValue.popularServiceIds)
          ? layoutValue.popularServiceIds.filter((id: unknown) => typeof id === 'string' && id.length > 0)
          : []
    ).filter((id: string) => reachability.serviceIds.has(id));
    const limit = selectedIds.length > 0 ? Math.min(Math.max(selectedIds.length, 1), 50) : requestedLimit;

    const cacheKey = `services:popular:assigned:${locKey}:${reachability.inServiceArea ? 'in' : 'oor'}:${limit}:${selectedIds.join(',')}`;
    const cached = catalogMemoryCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      res.setHeader('Cache-Control', 'private, max-age=60, stale-while-revalidate=120');
      sendSuccess(res, cached.data, 200);
      return;
    }

    if (reachability.serviceIds.size === 0) {
      const empty = { services: [] as any[], coverage: coveragePayload(reachability) };
      catalogMemoryCache.set(cacheKey, { data: empty, expiresAt: Date.now() + CACHE_TTL_MS });
      res.setHeader('Cache-Control', 'private, max-age=60, stale-while-revalidate=120');
      sendSuccess(res, empty, 200);
      return;
    }

    const include = {
      category: {
        select: { id: true, name: true, slug: true, icon: true, iconUrl: true },
      },
      // No `take: 1` — sub-packages must be loaded so a group parent can be nested/priced.
      packages: {
        where: { isActive: true },
        orderBy: { discountedPrice: 'asc' as const },
        include: {
          addOns: {
            where: { isActive: true },
            orderBy: [{ displayOrder: 'asc' as const }, { createdAt: 'asc' as const }],
          },
          addOnLinks: {
            orderBy: [{ displayOrder: 'asc' as const }, { createdAt: 'asc' as const }],
            include: { addOn: true },
          },
        },
      },
    } satisfies Prisma.ServiceInclude;

    let services;
    if (selectedIds.length > 0) {
      const fetched = await prisma.service.findMany({
        where: {
          id: { in: selectedIds },
          isActive: true,
          ...notDeletedClause,
        },
        include,
      });
      const byId = new Map(fetched.map((s) => [s.id, s]));
      const ordered = [];
      for (const id of selectedIds) {
        const match = byId.get(id);
        if (match) ordered.push(match);
      }
      services = ordered.slice(0, limit);
    } else {
      services = await prisma.service.findMany({
        where: {
          id: { in: [...reachability.serviceIds] },
          isActive: true,
          isPopular: true,
          ...notDeletedClause,
        },
        take: limit,
        orderBy: { rating: 'desc' },
        include,
      });
    }

    const sanitizedServices = services.map((s) => withHubPricing(s, reachability));

    const resultData = {
      services: sanitizedServices,
      coverage: coveragePayload(reachability),
    };
    catalogMemoryCache.set(cacheKey, { data: resultData, expiresAt: Date.now() + CACHE_TTL_MS });

    res.setHeader('Cache-Control', 'private, max-age=60, stale-while-revalidate=120');
    sendSuccess(res, resultData, 200);
  } catch (err: any) {
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

/**
 * Get paginated public reviews for a specific service.
 * Public - no authentication required.
 */
export const getCatalogServiceReviews = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = req.params.id as string;
    const page = parseInt(String(req.query.page || '1'), 10) || 1;
    const limit = Math.min(Math.max(parseInt(String(req.query.limit || '10'), 10) || 10, 1), 50);
    const skip = (page - 1) * limit;

    const where = {
      serviceId: id,
      isHidden: false,
    };

    const [reviews, total] = await Promise.all([
      prisma.review.findMany({
        where,
        take: limit,
        skip,
        orderBy: { createdAt: 'desc' },
        include: {
          customer: {
            select: { name: true, profilePhotoUrl: true },
          },
        },
      }),
      prisma.review.count({ where }),
    ]);

    sendSuccess(
      res,
      { reviews },
      200,
      {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      }
    );
  } catch (err: any) {
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

type MostBookedRanking = {
  /** AREA = bookings at the customer's hub, PLATFORM = fallback across all hubs. */
  scope: 'AREA' | 'PLATFORM' | 'NONE';
  serviceIds: string[];
  packages: Array<{ serviceId: string; packageId: string }>;
};

const MOST_BOOKED_WINDOW_MS = 90 * 24 * 60 * 60 * 1000;
const MOST_BOOKED_TTL_MS = 10 * 60 * 1000;
const MOST_BOOKED_LIMIT = 30;
const EMPTY_MOST_BOOKED: MostBookedRanking = { scope: 'NONE', serviceIds: [], packages: [] };

/**
 * Ranks the hub's reachable services and packages by recent non-cancelled bookings.
 * Only the order is exposed; raw booking volumes stay private.
 */
const loadMostBookedRanking = async (reachability: CatalogReachability): Promise<MostBookedRanking> => {
  const hubId = reachability.matchedHubId;
  if (!hubId || reachability.packageIds.size === 0) return EMPTY_MOST_BOOKED;

  const cacheKey = `most-booked:${hubId}`;
  const cached = catalogMemoryCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.data as MostBookedRanking;

  try {
    const packageIds = [...reachability.packageIds];
    const since = new Date(Date.now() - MOST_BOOKED_WINDOW_MS);
    const countBookings = (vendorId?: string) =>
      prisma.booking.groupBy({
        by: ['serviceId', 'packageId'],
        where: {
          ...(vendorId ? { vendorId } : {}),
          packageId: { in: packageIds },
          status: { notIn: ['CANCELLED', 'DECLINED'] },
          createdAt: { gte: since },
        },
        _count: { _all: true },
      });

    let scope: MostBookedRanking['scope'] = 'AREA';
    let rows = await countBookings(hubId);
    if (rows.length === 0) {
      scope = 'PLATFORM';
      rows = await countBookings();
    }

    let ranking = EMPTY_MOST_BOOKED;
    if (rows.length > 0) {
      // Sub-package bookings count toward the group card shown on Home.
      const children = await prisma.servicePackage.findMany({
        where: { id: { in: rows.map((r) => r.packageId as string) }, parentPackageId: { not: null } },
        select: { id: true, parentPackageId: true },
      });
      const parentOf = new Map(children.map((c) => [c.id, c.parentPackageId as string]));

      const byService = new Map<string, number>();
      const byPackage = new Map<string, { serviceId: string; packageId: string; count: number }>();
      for (const row of rows) {
        const count = row._count._all;
        const packageId = parentOf.get(row.packageId as string) ?? (row.packageId as string);
        byService.set(row.serviceId, (byService.get(row.serviceId) ?? 0) + count);
        const entry = byPackage.get(packageId) ?? { serviceId: row.serviceId, packageId, count: 0 };
        entry.count += count;
        byPackage.set(packageId, entry);
      }

      ranking = {
        scope,
        serviceIds: [...byService.entries()]
          .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
          .slice(0, MOST_BOOKED_LIMIT)
          .map(([id]) => id),
        packages: [...byPackage.values()]
          .sort((a, b) => b.count - a.count || a.packageId.localeCompare(b.packageId))
          .slice(0, MOST_BOOKED_LIMIT)
          .map(({ serviceId, packageId }) => ({ serviceId, packageId })),
      };
    }

    catalogMemoryCache.set(cacheKey, { data: ranking, expiresAt: Date.now() + MOST_BOOKED_TTL_MS });
    return ranking;
  } catch (err: any) {
    // Ranking is optional decoration; never let it break the home layout.
    console.error('[catalog] most-booked ranking failed:', err?.message);
    return EMPTY_MOST_BOOKED;
  }
};

/**
 * Get Customer App Home Screen Layout (slides, section visibility, search hints)
 * Public - no authentication required.
 */
export const getCatalogHomeLayout = async (req: Request, res: Response): Promise<void> => {
  try {
    // Send explicit zero-delay headers so mobile clients and proxies NEVER serve stale cache
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');

    const latitude = parseCoord(req.query.latitude ?? req.query.lat);
    const longitude = parseCoord(req.query.longitude ?? req.query.lng);
    const locKey =
      isValidCoordinate(latitude, longitude)
        ? `${(latitude as number).toFixed(3)}:${(longitude as number).toFixed(3)}`
        : 'noloc';
    const cachedLayout = homeLayoutCache.get(locKey);
    if (cachedLayout && cachedLayout.expiresAt > Date.now()) {
      sendSuccess(res, cachedLayout.data, 200);
      return;
    }
    const reachability = await resolveReachableServiceIds(latitude, longitude);
    const nearestContact = reachability.inServiceArea
      ? null
      : await resolveNearestHubOperationsContact(latitude, longitude);

    const config = await prisma.appConfiguration.findUnique({
      where: { key: 'HOME_LAYOUT' },
    });

    const data = normalizeHomeLayoutValue(config?.value);
    const rawSections = (data.serviceSections || []).map((section: any) => ({
      ...section,
      serviceIds: Array.isArray(section.serviceIds)
        ? section.serviceIds.filter((id: string) => reachability.serviceIds.has(id))
        : [],
    }));
    const [serviceSections, mostBooked] = await Promise.all([
      attachHomeSectionServices(rawSections, reachability),
      loadMostBookedRanking(reachability),
    ]);
    const updatedAt = config?.updatedAt ? config.updatedAt.getTime() : Date.now();
    const payload = {
      ...data,
      serviceSections,
      mostBooked,
      updatedAt,
      coverage: coveragePayload(reachability),
      nearestHubContact: nearestContact,
    };
    homeLayoutCache.set(locKey, { data: payload, expiresAt: Date.now() + 20_000 });

    sendSuccess(res, payload, 200);
  } catch (err: any) {
    sendSuccess(res, DEFAULT_HOME_LAYOUT, 200);
  }
};

/**
 * Nearest Business Operation Manager contact for the customer's coordinates.
 * Public — used when the customer is outside every hub service radius.
 */
export const getNearestHubContact = async (req: Request, res: Response): Promise<void> => {
  try {
    const latitude = parseCoord(req.query.latitude ?? req.query.lat);
    const longitude = parseCoord(req.query.longitude ?? req.query.lng);
    const reachability = await resolveReachableServiceIds(latitude, longitude);
    const contact = await resolveNearestHubOperationsContact(latitude, longitude);
    sendSuccess(
      res,
      {
        coverage: coveragePayload(reachability),
        contact,
      },
      200
    );
  } catch (err: any) {
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

