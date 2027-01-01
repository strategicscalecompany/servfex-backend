import { Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { prisma } from '../config/prisma';
import { sendError, sendSuccess } from '../utils/response';
import { logAuditEvent } from '../utils/audit';
import { uploadToCloudinary } from '../utils/cloudinary';
import { Prisma } from '@prisma/client';
import { toMoney } from '../utils/money';
import { invalidateCatalogCache } from './catalog.controller';
import { durationMinutesFromLabel } from '../config/scheduling';
import {
  includedLabels,
  mergeIncludedImages,
  mergeRequirementImages,
  normalizeDetailBlocks,
  normalizeDetailSectionOrder,
  normalizeIncludedItems,
  normalizeRequirements,
} from '../utils/package-content';

/** Keep Service.startingPrice = cheapest active package so tiles + hub fallbacks stay current. */
async function syncServiceStartingPriceFromPackages(
  tx: Prisma.TransactionClient,
  serviceId: string
): Promise<void> {
  const service = await tx.service.findUnique({
    where: { id: serviceId },
    select: { startingPrice: true },
  });
  if (!service) return;

  const allPackages = await tx.servicePackage.findMany({
    where: { serviceId, isActive: true },
    select: { id: true, parentPackageId: true, discountedPrice: true, price: true },
    orderBy: { displayOrder: 'asc' },
  });
  // A package that has sub-packages is a non-bookable group: price off the bookable ones only.
  const groupIds = new Set(allPackages.map((p) => p.parentPackageId).filter((id): id is string => !!id));
  const packages = allPackages.filter((p) => !groupIds.has(p.id));
  if (packages.length === 0) return;

  let minPrice = Number.POSITIVE_INFINITY;
  for (const pkg of packages) {
    const candidate = Number(pkg.discountedPrice || pkg.price || NaN);
    if (Number.isFinite(candidate) && candidate >= 0 && candidate < minPrice) {
      minPrice = candidate;
    }
  }
  if (!Number.isFinite(minPrice)) return;

  const nextStarting = toMoney(minPrice);
  const oldStarting = toMoney(service.startingPrice);
  if (nextStarting !== oldStarting) {
    await tx.service.update({
      where: { id: serviceId },
      data: { startingPrice: nextStarting },
    });
  }
  // Always drop hub snapshots on package price sync so managers see live catalog pricing.
  await tx.vendorService.updateMany({
    where: { serviceId },
    data: { customPrice: null },
  });
}

// ==========================================
// VALIDATION SCHEMAS
// ==========================================

const processStepSchema = z.object({
  stepNumber: z.number().int().optional(),
  title: z.string().optional().default(''),
  description: z.string().optional().default(''),
  imageUrl: z.string().optional().nullable(),
}).refine((step) => Boolean(step.title?.trim() || step.description?.trim() || step.imageUrl), {
  message: 'Each process step needs text or an image',
});

const requirementSchema = z.object({
  iconUrl: z.string().optional().default(''),
  label: z.string().optional().default(''),
}).refine((item) => Boolean(item.label?.trim() || item.iconUrl?.trim()), {
  message: 'Each equipment item needs text or an image',
});

const includedItemSchema = z.union([
  z.string(),
  z.object({
    label: z.string().optional().default(''),
    imageUrl: z.string().optional().nullable(),
  }).refine((item) => Boolean(item.label?.trim() || item.imageUrl), {
    message: 'Each included item needs text or an image',
  }),
]);

const faqSchema = z.object({
  question: z.string().min(1),
  answer: z.string().min(1),
});

const detailBlockSchema = z.object({
  id: z.string().min(1).max(80),
  kind: z.enum(['TEXT', 'COLLAGE', 'COVERED', 'EXCLUDED', 'REQUIREMENTS', 'ADDONS', 'MEDIA', 'HIGHLIGHTS', 'PROCESS', 'INCLUDED', 'EQUIPMENT', 'NOTE', 'FAQ']).optional().default('TEXT'),
  title: z.string().max(160).optional().default(''),
  text: z.string().max(2000).optional().default(''),
  imageUrl: z.string().optional().nullable(),
  layout: z.string().regex(/^[1-4]x[1-3]$/).optional().nullable(),
  items: z.array(z.object({
    label: z.string().max(80).optional().default(''),
    imageUrl: z.string().optional().nullable(),
  })).max(12).optional().default([]),
  rows: z.array(z.object({
    text: z.string().max(240).optional().default(''),
  })).max(20).optional().default([]),
  optionIds: z.array(z.string()).max(40).optional().default([]),
  highlights: z.array(z.string()).max(40).optional().default([]),
  processSteps: z.array(processStepSchema).max(20).optional().default([]),
  includedItems: z.array(includedItemSchema).max(40).optional().default([]),
  requirements: z.array(requirementSchema).max(40).optional().default([]),
  pleaseNote: z.array(z.string()).max(40).optional().default([]),
  faqs: z.array(faqSchema).max(20).optional().default([]),
}).refine((block) => {
  const kind = block.kind || 'TEXT';
  if (['REQUIREMENTS', 'ADDONS', 'MEDIA', 'HIGHLIGHTS', 'PROCESS', 'INCLUDED', 'EQUIPMENT', 'NOTE', 'FAQ'].includes(kind)) {
    return true;
  }
  if (kind === 'COLLAGE') {
    return Boolean(block.title?.trim() || block.text?.trim() || block.items?.some((item) => item.label?.trim() || item.imageUrl));
  }
  if (kind === 'COVERED' || kind === 'EXCLUDED') {
    return Boolean(block.title?.trim() || block.rows?.some((row) => row.text?.trim()));
  }
  return Boolean(block.title?.trim() || block.text?.trim() || block.imageUrl);
}, {
  message: 'Each extra section needs text or an image',
});

export const createPackageSchema = z.object({
  body: z.object({
    // Identity
    name: z.string().min(2),
    shortDescription: z.string().optional(),
    badgeText: z.string().optional(),
    sectionTitle: z.string().optional().nullable(),

    // Pricing
    originalPrice: z.number().min(0),
    discountedPrice: z.number().min(0),
    savingsLabel: z.string().optional(),
    pricePerUnitLabel: z.string().optional(),
    unitCount: z.coerce.number().int().min(1).max(20).optional(),
    duration: z.string().optional().default('60 mins'),
    timeGapMinutes: z.coerce.number().int().min(0).max(480).optional().default(15),

    // Media
    cardImage: z.string().optional().nullable(),
    detailBannerImages: z.array(z.string()).max(4).optional().default([]),
    detailBannerVideo: z.string().optional().nullable(),
    offersBanner: z.string().optional().nullable(),

    // Detail content & titles
    highlightsTitle: z.string().optional().default('Highlights'),
    highlights: z.array(z.string()).optional().default([]),
    processTitle: z.string().optional().default('Our Process'),
    processSteps: z.array(processStepSchema).optional().default([]),
    whatsIncludedTitle: z.string().optional().default("What's Included"),
    whatsIncluded: z.array(includedItemSchema).optional().default([]),
    includedItems: z.array(includedItemSchema).optional(),
    requirementsTitle: z.string().optional().default('What We Need From You'),
    requirements: z.array(requirementSchema).optional().default([]),
    pleaseNoteTitle: z.string().optional().default('Please Note'),
    pleaseNote: z.array(z.string()).optional().default([]),
    faqsTitle: z.string().optional().default('Frequently Asked Questions'),
    faqs: z.array(faqSchema).optional().default([]),
    reviews: z.array(z.any()).optional().default([]),

    // Meta
    displayOrder: z.number().int().optional().default(0),
    isPopular: z.boolean().optional().default(false),
    isActive: z.boolean().optional().default(true),
  }),
});

export const updatePackageSchema = z.object({
  params: z.object({ id: z.string().uuid() }),
  body: z.object({
    name: z.string().min(2).optional(),
    shortDescription: z.string().optional().nullable(),
    badgeText: z.string().optional().nullable(),
    sectionTitle: z.string().optional().nullable(),
    originalPrice: z.number().min(0).optional(),
    discountedPrice: z.number().min(0).optional(),
    savingsLabel: z.string().optional().nullable(),
    pricePerUnitLabel: z.string().optional().nullable(),
    unitCount: z.coerce.number().int().min(1).max(20).optional(),
    duration: z.string().optional(),
    timeGapMinutes: z.coerce.number().int().min(0).max(480).optional(),
    cardImage: z.string().optional().nullable(),
    detailBannerImages: z.array(z.string()).max(4).optional(),
    detailBannerVideo: z.string().optional().nullable(),
    offersBanner: z.string().optional().nullable(),
    highlightsTitle: z.string().optional(),
    highlights: z.array(z.string()).optional(),
    processTitle: z.string().optional(),
    processSteps: z.array(processStepSchema).optional(),
    whatsIncludedTitle: z.string().optional(),
    whatsIncluded: z.array(includedItemSchema).optional(),
    includedItems: z.array(includedItemSchema).optional(),
    requirementsTitle: z.string().optional(),
    requirements: z.array(requirementSchema).optional(),
    pleaseNoteTitle: z.string().optional(),
    pleaseNote: z.array(z.string()).optional(),
    faqsTitle: z.string().optional(),
    faqs: z.array(faqSchema).optional(),
    detailSectionOrder: z.array(z.string()).max(80).optional(),
    detailBlocks: z.array(detailBlockSchema).max(40).optional(),
    reviews: z.array(z.any()).optional(),
    displayOrder: z.number().int().optional(),
    isPopular: z.boolean().optional(),
    isActive: z.boolean().optional(),
    reason: z.string().optional(),
  }),
});

export const reorderPackagesSchema = z.object({
  body: z.object({
    orders: z.array(z.object({ id: z.string().uuid(), displayOrder: z.number().int() })),
  }),
});

// ==========================================
// HELPERS
// ==========================================

/**
 * Upload banner images array to Cloudinary in parallel
 */
async function uploadBannerImages(images: string[]): Promise<string[]> {
  return Promise.all(
    images.map(async (img) => {
      if (!img) return img;
      try {
        return await uploadToCloudinary(img, 'servfex/packages/banners');
      } catch {
        return img; // fallback to original on upload error
      }
    })
  );
}

/**
 * Upload requirement icons to Cloudinary in parallel
 */
async function uploadRequirementIcons(requirements: Array<{ iconUrl: string; label: string }>): Promise<typeof requirements> {
  return Promise.all(
    requirements.map(async (req) => {
      if (!req.iconUrl) return req;
      try {
        const uploaded = await uploadToCloudinary(req.iconUrl, 'servfex/packages/icons');
        return { ...req, iconUrl: uploaded };
      } catch {
        return req;
      }
    })
  );
}

async function uploadIncludedImages(items: Array<{ label: string; imageUrl: string }>): Promise<typeof items> {
  return Promise.all(
    items.map(async (item) => {
      if (!item.imageUrl) return item;
      try {
        const uploaded = await uploadToCloudinary(item.imageUrl, 'servfex/packages/included');
        return { ...item, imageUrl: uploaded };
      } catch {
        return item;
      }
    })
  );
}

async function inheritHubEnablement(parentId: string, childId: string): Promise<void> {
  const siblings = await prisma.servicePackage.findMany({
    where: { parentPackageId: parentId },
    select: { id: true },
  });
  const sourceIds = [parentId, ...siblings.map((row) => row.id).filter((id) => id !== childId)];
  const enabled = await prisma.hubPackageConfig.findMany({
    where: { packageId: { in: sourceIds }, isActive: true },
  });
  const byVendor = new Map<string, (typeof enabled)[number]>();
  for (const row of enabled) {
    if (!byVendor.has(row.vendorId)) byVendor.set(row.vendorId, row);
  }
  for (const row of byVendor.values()) {
    await prisma.hubPackageConfig.upsert({
      where: { vendorId_packageId: { vendorId: row.vendorId, packageId: childId } },
      create: {
        vendorId: row.vendorId,
        packageId: childId,
        requiredProfessionals: row.requiredProfessionals || 1,
        isActive: true,
        updatedBy: row.updatedBy,
      },
      update: {},
    });
  }
}

/**
 * Upload process step images to Cloudinary in parallel
 */
async function uploadDetailBlockImages<T extends {
  imageUrl: string;
  items: Array<{ label: string; imageUrl: string }>;
  processSteps?: Array<{ title: string; description: string; imageUrl?: string | null; stepNumber?: number }>;
  includedItems?: Array<{ label: string; imageUrl: string }>;
  requirements?: Array<{ label: string; iconUrl: string }>;
}>(blocks: T[]): Promise<T[]> {
  return Promise.all(
    blocks.map(async (block) => {
      let imageUrl = block.imageUrl;
      if (imageUrl) {
        try {
          imageUrl = await uploadToCloudinary(imageUrl, 'servfex/packages/blocks');
        } catch {
          imageUrl = block.imageUrl;
        }
      }
      const items = await Promise.all(
        (block.items || []).map(async (item) => {
          if (!item.imageUrl) return item;
          try {
            return { ...item, imageUrl: await uploadToCloudinary(item.imageUrl, 'servfex/packages/blocks') };
          } catch {
            return item;
          }
        })
      );
      const processSteps = block.processSteps
        ? await uploadProcessStepImages(block.processSteps)
        : block.processSteps;
      const includedItems = block.includedItems
        ? await uploadIncludedImages(block.includedItems)
        : block.includedItems;
      const requirements = block.requirements
        ? await uploadRequirementIcons(block.requirements)
        : block.requirements;
      return { ...block, imageUrl, items, processSteps, includedItems, requirements };
    })
  );
}

async function uploadProcessStepImages(steps: Array<{ title: string; description: string; imageUrl?: string | null; stepNumber?: number }>): Promise<typeof steps> {
  return Promise.all(
    steps.map(async (step, idx) => {
      if (!step.imageUrl) return { ...step, stepNumber: step.stepNumber ?? idx + 1 };
      try {
        const uploaded = await uploadToCloudinary(step.imageUrl, 'servfex/packages/steps');
        return { ...step, stepNumber: step.stepNumber ?? idx + 1, imageUrl: uploaded };
      } catch {
        return { ...step, stepNumber: step.stepNumber ?? idx + 1 };
      }
    })
  );
}

// ==========================================
// CONTROLLERS
// ==========================================

/**
 * GET /admin/services/:serviceId/packages
 * List all packages for a service
 */
export const getPackages = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const serviceId = req.params.serviceId as string;

    const service = await prisma.service.findUnique({
      where: { id: serviceId, deletedAt: null },
    });
    if (!service) {
      sendError(res, 'SERVICE_NOT_FOUND', 'Service not found', 404);
      return;
    }

    const packages = await prisma.servicePackage.findMany({
      where: { serviceId, isActive: true },
      orderBy: [{ displayOrder: 'asc' }, { createdAt: 'asc' }],
    });

    sendSuccess(res, packages);
  } catch (error) {
    next(error);
  }
};

/**
 * GET /admin/packages/:id
 * Get full package detail
 */
export const getPackageById = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const id = req.params.id as string;

    const pkg = await prisma.servicePackage.findUnique({
      where: { id },
      include: {
        service: {
          select: { id: true, name: true, categoryId: true },
        },
      },
    });

    if (!pkg) {
      sendError(res, 'PACKAGE_NOT_FOUND', 'Package not found', 404);
      return;
    }

    sendSuccess(res, pkg);
  } catch (error) {
    next(error);
  }
};

/**
 * POST /admin/services/:serviceId/packages
 * Create a new package under a service
 */
export const createPackage = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const serviceId = req.params.serviceId as string;
    const {
      name, shortDescription, badgeText, sectionTitle,
      originalPrice, discountedPrice, savingsLabel, pricePerUnitLabel, duration,
      cardImage, detailBannerImages, detailBannerVideo, offersBanner,
      highlightsTitle, highlights, processTitle, processSteps,
      whatsIncludedTitle, whatsIncluded, includedItems, requirementsTitle, requirements,
      pleaseNoteTitle, pleaseNote, faqsTitle, faqs, reviews,
      displayOrder, isPopular, isActive,
    } = req.body;

    const service = await prisma.service.findUnique({ where: { id: serviceId, deletedAt: null } });
    if (!service) {
      sendError(res, 'SERVICE_NOT_FOUND', 'Service not found', 404);
      return;
    }

    // Upload all media in parallel
    const [
      uploadedCardImage,
      uploadedBanners,
      uploadedBannerVideo,
      uploadedOffersBanner,
      uploadedSteps,
      uploadedRequirements,
    ] = await Promise.all([
      cardImage ? uploadToCloudinary(cardImage, 'servfex/packages/cards').catch(() => cardImage) : Promise.resolve(null),
      uploadBannerImages(detailBannerImages || []),
      detailBannerVideo ? uploadToCloudinary(detailBannerVideo, 'servfex/packages/videos').catch(() => detailBannerVideo) : Promise.resolve(null),
      offersBanner ? uploadToCloudinary(offersBanner, 'servfex/packages/offers').catch(() => offersBanner) : Promise.resolve(null),
      uploadProcessStepImages(processSteps || []),
      uploadRequirementIcons(normalizeRequirements(requirements || [])),
    ]);
    const uploadedIncluded = await uploadIncludedImages(normalizeIncludedItems(includedItems ?? whatsIncluded ?? []));

    // Set only by createSubPackage — never write parentPackageId otherwise (Mongo: missing, not null).
    const parentPackageId = res.locals.parentPackageId as string | undefined;

    const pkg = await prisma.$transaction(async (tx) => {
      const created = await tx.servicePackage.create({
        data: {
          serviceId,
          ...(parentPackageId ? { parentPackageId } : {}),
          name,
          shortDescription: shortDescription || null,
          badgeText: badgeText || null,
          sectionTitle: sectionTitle?.trim() || null,
          originalPrice: toMoney(originalPrice),
          discountedPrice: toMoney(discountedPrice),
          savingsLabel: savingsLabel || null,
          pricePerUnitLabel: pricePerUnitLabel || null,
          unitCount: Math.min(20, Math.max(1, Math.trunc(Number(req.body.unitCount) || 1))),
          duration: duration || '60 mins',
          cardImage: uploadedCardImage || null,
          detailBannerImages: uploadedBanners,
          detailBannerVideo: uploadedBannerVideo || null,
          offersBanner: uploadedOffersBanner || null,
          highlightsTitle: highlightsTitle || 'Highlights',
          highlights: highlights || [],
          processTitle: processTitle || 'Our Process',
          processSteps: uploadedSteps as any,
          whatsIncludedTitle: whatsIncludedTitle || "What's Included",
          whatsIncluded: includedLabels(uploadedIncluded),
          includedItems: uploadedIncluded as any,
          requirementsTitle: requirementsTitle || 'What We Need From You',
          requirements: uploadedRequirements as any,
          pleaseNoteTitle: pleaseNoteTitle || 'Please Note',
          pleaseNote: pleaseNote || [],
          faqsTitle: faqsTitle || 'Frequently Asked Questions',
          faqs: faqs || [],
          reviews: reviews || [],
          displayOrder: displayOrder ?? 0,
          isPopular: isPopular || false,
          isActive: isActive !== undefined ? isActive : true,
          // Keep legacy fields populated for backwards compat
          title: name,
          description: shortDescription || name,
          price: toMoney(discountedPrice),
          // Same source of truth as admin duration label (e.g. "4-5 hours" → 300).
          durationMinutes: durationMinutesFromLabel(duration || '60 mins'),
          timeGapMinutes: Number.isFinite(Number(req.body.timeGapMinutes)) ? Math.max(0, Math.min(480, Math.trunc(Number(req.body.timeGapMinutes)))) : 15,
          features: highlights || [],
        },
      });

      await logAuditEvent({
        superAdminId: req.user!.userId,
        action: 'PACKAGE_CREATED',
        entityType: 'ServicePackage',
        entityId: created.id,
        after: { name, serviceId, discountedPrice },
        ipAddress: req.ip,
        userAgent: req.headers['user-agent'],
        tx,
      });

      await syncServiceStartingPriceFromPackages(tx, serviceId);
      return created;
    });

    if (parentPackageId) {
      await inheritHubEnablement(parentPackageId, pkg.id);
    }

    invalidateCatalogCache();
    sendSuccess(res, pkg, 201);
  } catch (error) {
    next(error);
  }
};

/**
 * PATCH /admin/packages/:id
 * Update a package
 */
export const updatePackage = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const id = req.params.id as string;
    const {
      name, shortDescription, badgeText, sectionTitle,
      originalPrice, discountedPrice, savingsLabel, pricePerUnitLabel, duration,
      cardImage, detailBannerImages, detailBannerVideo, offersBanner,
      highlightsTitle, highlights, processTitle, processSteps,
      whatsIncludedTitle, whatsIncluded, includedItems, requirementsTitle, requirements,
      pleaseNoteTitle, pleaseNote, faqsTitle, faqs, detailSectionOrder, detailBlocks, reviews,
      displayOrder, isPopular, isActive, reason,
    } = req.body;

    const existing = await prisma.servicePackage.findUnique({ where: { id } });
    if (!existing) {
      sendError(res, 'PACKAGE_NOT_FOUND', 'Package not found', 404);
      return;
    }

    // Upload new media in parallel (only if provided)
    const [
      uploadedCardImage,
      uploadedBanners,
      uploadedBannerVideo,
      uploadedOffersBanner,
      uploadedSteps,
      uploadedRequirements,
    ] = await Promise.all([
      cardImage !== undefined
        ? (cardImage ? uploadToCloudinary(cardImage, 'servfex/packages/cards').catch(() => cardImage) : Promise.resolve(null))
        : Promise.resolve(undefined),
      detailBannerImages ? uploadBannerImages(detailBannerImages) : Promise.resolve(undefined),
      detailBannerVideo !== undefined
        ? (detailBannerVideo ? uploadToCloudinary(detailBannerVideo, 'servfex/packages/videos').catch(() => detailBannerVideo) : Promise.resolve(null))
        : Promise.resolve(undefined),
      offersBanner !== undefined
        ? (offersBanner ? uploadToCloudinary(offersBanner, 'servfex/packages/offers').catch(() => offersBanner) : Promise.resolve(null))
        : Promise.resolve(undefined),
      processSteps ? uploadProcessStepImages(processSteps) : Promise.resolve(undefined),
      requirements ? uploadRequirementIcons(mergeRequirementImages(requirements, existing.requirements)) : Promise.resolve(undefined),
    ]);
    const includedIncoming = includedItems ?? whatsIncluded;
    const uploadedIncluded = includedIncoming !== undefined
      ? await uploadIncludedImages(mergeIncludedImages(includedIncoming, existing))
      : undefined;
    const uploadedBlocks = detailBlocks !== undefined
      ? await uploadDetailBlockImages(normalizeDetailBlocks(detailBlocks))
      : undefined;
    const blocksForOrder = uploadedBlocks ?? normalizeDetailBlocks(existing.detailBlocks);

    const updated = await prisma.$transaction(async (tx) => {
      const pkg = await tx.servicePackage.update({
        where: { id },
        data: {
          ...(name !== undefined ? { name, title: name } : {}),
          ...(shortDescription !== undefined ? { shortDescription, description: shortDescription } : {}),
          ...(badgeText !== undefined ? { badgeText } : {}),
          ...(sectionTitle !== undefined ? { sectionTitle: sectionTitle?.trim() || null } : {}),
          ...(originalPrice !== undefined ? { originalPrice: toMoney(originalPrice) } : {}),
          ...(discountedPrice !== undefined ? {
            discountedPrice: toMoney(discountedPrice),
            price: toMoney(discountedPrice),
          } : {}),
          ...(savingsLabel !== undefined ? { savingsLabel } : {}),
          ...(pricePerUnitLabel !== undefined ? { pricePerUnitLabel } : {}),
          ...(req.body.unitCount !== undefined
            ? { unitCount: Math.min(20, Math.max(1, Math.trunc(Number(req.body.unitCount) || 1))) }
            : {}),
          ...(duration !== undefined
            ? {
                duration,
                durationMinutes: durationMinutesFromLabel(duration),
              }
            : {}),
          ...(req.body.timeGapMinutes !== undefined
            ? { timeGapMinutes: Math.max(0, Math.min(480, Math.trunc(Number(req.body.timeGapMinutes) || 0))) }
            : {}),
          ...(uploadedCardImage !== undefined ? { cardImage: uploadedCardImage } : {}),
          ...(uploadedBanners !== undefined ? { detailBannerImages: uploadedBanners } : {}),
          ...(uploadedBannerVideo !== undefined ? { detailBannerVideo: uploadedBannerVideo } : {}),
          ...(uploadedOffersBanner !== undefined ? { offersBanner: uploadedOffersBanner } : {}),
          ...(highlightsTitle !== undefined ? { highlightsTitle } : {}),
          ...(highlights !== undefined ? { highlights, features: highlights } : {}),
          ...(processTitle !== undefined ? { processTitle } : {}),
          ...(uploadedSteps !== undefined ? { processSteps: uploadedSteps as any } : {}),
          ...(whatsIncludedTitle !== undefined ? { whatsIncludedTitle } : {}),
          ...(uploadedIncluded !== undefined ? { whatsIncluded: includedLabels(uploadedIncluded), includedItems: uploadedIncluded as any } : {}),
          ...(requirementsTitle !== undefined ? { requirementsTitle } : {}),
          ...(uploadedRequirements !== undefined ? { requirements: uploadedRequirements as any } : {}),
          ...(pleaseNoteTitle !== undefined ? { pleaseNoteTitle } : {}),
          ...(pleaseNote !== undefined ? { pleaseNote } : {}),
          ...(faqsTitle !== undefined ? { faqsTitle } : {}),
          ...(faqs !== undefined ? { faqs } : {}),
          ...(uploadedBlocks !== undefined ? { detailBlocks: uploadedBlocks as any } : {}),
          ...(detailSectionOrder !== undefined || uploadedBlocks !== undefined
            ? { detailSectionOrder: normalizeDetailSectionOrder(detailSectionOrder ?? existing.detailSectionOrder, blocksForOrder) }
            : {}),
          ...(reviews !== undefined ? { reviews: reviews as any } : {}),
          ...(displayOrder !== undefined ? { displayOrder } : {}),
          ...(isPopular !== undefined ? { isPopular } : {}),
          ...(isActive !== undefined ? { isActive } : {}),
        },
      });

      await logAuditEvent({
        superAdminId: req.user!.userId,
        action: 'PACKAGE_UPDATED',
        entityType: 'ServicePackage',
        entityId: id,
        before: { name: existing.name },
        after: { name: pkg.name },
        reason: reason || undefined,
        ipAddress: req.ip,
        userAgent: req.headers['user-agent'],
        tx,
      });

      const priceChanged =
        originalPrice !== undefined ||
        discountedPrice !== undefined ||
        req.body.unitCount !== undefined ||
        isActive !== undefined;
      if (priceChanged) {
        await syncServiceStartingPriceFromPackages(tx, existing.serviceId);
      }
      return pkg;
    });

    invalidateCatalogCache();
    sendSuccess(res, updated);
  } catch (error) {
    next(error);
  }
};

/**
 * POST /admin/packages/:parentId/sub-packages
 * Create a sub-package inside an existing package (one level only). The parent becomes a
 * non-bookable group; customers pick a sub-package, which is the bookable package.
 */
export const createSubPackage = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const parentId = req.params.parentId as string;
    const parent = await prisma.servicePackage.findUnique({ where: { id: parentId } });
    if (!parent) {
      sendError(res, 'PACKAGE_NOT_FOUND', 'Parent package not found', 404);
      return;
    }
    if (parent.parentPackageId) {
      sendError(
        res,
        'SUB_PACKAGE_NESTING_NOT_ALLOWED',
        'A sub-package cannot contain its own sub-packages. Add it to the main package instead.',
        400
      );
      return;
    }
    req.params.serviceId = parent.serviceId;
    res.locals.parentPackageId = parent.id;
    return createPackage(req, res, next);
  } catch (error) {
    next(error);
  }
};

/**
 * POST /admin/sub-categories/:subCategoryId/packages
 * Create a package under a sub-category directly (creates or reuses a default backing service)
 */
export const createSubCategoryPackage = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const subCategoryId = req.params.subCategoryId as string;
    const subCategory = await prisma.serviceSubCategory.findUnique({
      where: { id: subCategoryId },
      include: { category: true },
    });
    if (!subCategory) {
      sendError(res, 'SUBCATEGORY_NOT_FOUND', 'Sub-category not found', 404);
      return;
    }

    // Find existing service for this subcategory or create one
    let service = await prisma.service.findFirst({
      where: { subCategoryId, deletedAt: null },
    });

    if (!service) {
      const baseSlug = subCategory.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)+/g, '');
      const uniqueSlug = `${baseSlug}-${Date.now().toString().slice(-4)}`;
      const priceStr = req.body.discountedPrice !== undefined ? toMoney(req.body.discountedPrice) : '0.00';
      service = await prisma.service.create({
        data: {
          categoryId: subCategory.categoryId,
          subCategoryId: subCategory.id,
          name: subCategory.name,
          slug: uniqueSlug,
          description: `Services under ${subCategory.name}`,
          startingPrice: priceStr,
          isActive: true,
        },
      });
    } else if (service.name !== subCategory.name) {
      // Admin subcategory rename may leave a stale Service.name — heal on write.
      service = await prisma.service.update({
        where: { id: service.id },
        data: {
          name: subCategory.name,
          description: `Services under ${subCategory.name}`,
        },
      });
    }

    // Assign serviceId to req.params and delegate
    req.params.serviceId = service.id;
    return createPackage(req, res, next);
  } catch (error) {
    next(error);
  }
};

/**
 * GET /admin/sub-categories/:subCategoryId/packages
 * Fetch all packages for a subcategory
 */
export const getSubCategoryPackages = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const subCategoryId = req.params.subCategoryId as string;
    const services = await prisma.service.findMany({
      where: { subCategoryId, deletedAt: null },
      select: { id: true, name: true },
    });
    const serviceIds = services.map((s) => s.id);
    const serviceNameMap = new Map(services.map((s) => [s.id, s.name]));

    const packages = await prisma.servicePackage.findMany({
      where: { serviceId: { in: serviceIds }, isActive: true },
      orderBy: [{ displayOrder: 'asc' }, { createdAt: 'asc' }],
    });

    const enriched = packages.map((p) => ({
      ...p,
      _serviceName: serviceNameMap.get(p.serviceId) || '',
    }));

    sendSuccess(res, enriched);
  } catch (error) {
    next(error);
  }
};

/**
 * PATCH /admin/packages/reorder
 * Bulk reorder packages within a service
 */
export const reorderPackages = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { orders } = req.body;

    await prisma.$transaction(async (tx) => {
      for (const item of orders) {
        await tx.servicePackage.update({
          where: { id: item.id },
          data: { displayOrder: item.displayOrder },
        });
      }

      await logAuditEvent({
        superAdminId: req.user!.userId,
        action: 'PACKAGES_REORDERED',
        entityType: 'ServicePackage',
        entityId: 'BATCH',
        after: { count: orders.length },
        ipAddress: req.ip,
        userAgent: req.headers['user-agent'],
        tx,
      });
    });

    sendSuccess(res, { message: 'Packages reordered successfully' });
  } catch (error) {
    next(error);
  }
};

/**
 * DELETE /admin/packages/:id
 * Delete a package
 */
export const deletePackage = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const id = req.params.id as string;
    const { reason } = req.body;

    const existing = await prisma.servicePackage.findUnique({ where: { id } });
    if (!existing) {
      sendError(res, 'PACKAGE_NOT_FOUND', 'Package not found', 404);
      return;
    }

    // Deleting a package also deletes its sub-packages, so check bookings across all of them.
    const subPackages = await prisma.servicePackage.findMany({
      where: { parentPackageId: id },
      select: { id: true },
    });
    const subIds = subPackages.map((s) => s.id);
    const idsToCheck = [id, ...subIds];
    const hasBookings = await prisma.booking.count({ where: { packageId: { in: idsToCheck } } });
    if (hasBookings > 0) {
      sendError(
        res,
        'PACKAGE_HAS_BOOKINGS',
        subIds.length > 0
          ? 'Cannot delete a package whose sub-packages have existing bookings. Deactivate it instead.'
          : 'Cannot delete a package that has existing bookings. Deactivate it instead.',
        409
      );
      return;
    }

    await prisma.$transaction(async (tx) => {
      await tx.packageAddOn.deleteMany({ where: { packageId: { in: idsToCheck } } });
      await tx.packageAddOnLink.deleteMany({ where: { packageId: { in: idsToCheck } } });
      await tx.packageBlockLink.deleteMany({ where: { packageId: { in: idsToCheck } } });
      if (subIds.length > 0) {
        await tx.servicePackage.deleteMany({ where: { id: { in: subIds } } });
      }
      await tx.servicePackage.delete({ where: { id } });

      await logAuditEvent({
        superAdminId: req.user!.userId,
        action: 'PACKAGE_DELETED',
        entityType: 'ServicePackage',
        entityId: id,
        before: { name: existing.name, serviceId: existing.serviceId },
        reason: reason || 'Deleted by Super Admin',
        ipAddress: req.ip,
        userAgent: req.headers['user-agent'],
        tx,
      });
    });

    sendSuccess(res, { message: 'Package deleted successfully' });
  } catch (error) {
    next(error);
  }
};

/**
 * Super Admin Platform Operations → Add page:
 * Full Category → Sub-Category → Package → Sub-Package tree with `allowQuantity` toggle.
 */
export const getPackageQuantityTree = async (
  _req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const categories = await prisma.serviceCategory.findMany({
      where: { isActive: true },
      orderBy: [{ displayOrder: 'asc' }, { name: 'asc' }],
      select: {
        id: true,
        name: true,
        subCategories: {
          where: { isActive: true },
          orderBy: [{ displayOrder: 'asc' }, { name: 'asc' }],
          select: {
            id: true,
            name: true,
            services: {
              where: { isActive: true, deletedAt: null },
              orderBy: { name: 'asc' },
              select: {
                id: true,
                name: true,
                packages: {
                  where: { isActive: true },
                  orderBy: [{ displayOrder: 'asc' }, { createdAt: 'asc' }],
                  select: {
                    id: true,
                    parentPackageId: true,
                    name: true,
                    title: true,
                    discountedPrice: true,
                    originalPrice: true,
                    price: true,
                    duration: true,
                    durationMinutes: true,
                    allowQuantity: true,
                  },
                },
              },
            },
          },
        },
      },
    });

    const tree = categories.map((cat) => ({
      id: cat.id,
      name: cat.name,
      subCategories: cat.subCategories.map((sub) => {
        const allPkgs = sub.services.flatMap((s) =>
          s.packages.map((p) => ({
            id: p.id,
            parentPackageId: p.parentPackageId,
            serviceName: s.name,
            name: p.name || p.title || s.name,
            price: p.discountedPrice || p.originalPrice || p.price || '0',
            duration: p.duration || `${p.durationMinutes ?? 60} mins`,
            allowQuantity: Boolean(p.allowQuantity),
          }))
        );
        const byParent = new Map<string, typeof allPkgs>();
        for (const p of allPkgs) {
          if (p.parentPackageId) {
            const list = byParent.get(p.parentPackageId) || [];
            list.push(p);
            byParent.set(p.parentPackageId, list);
          }
        }
        const topLevel = allPkgs
          .filter((p) => !p.parentPackageId)
          .map((p) => ({
            ...p,
            subPackages: byParent.get(p.id) || [],
          }));
        return {
          id: sub.id,
          name: sub.name,
          packages: topLevel,
        };
      }),
    }));

    sendSuccess(res, { categories: tree });
  } catch (error) {
    next(error);
  }
};

export const attachPackagesSchema = z.object({
  params: z.object({ parentId: z.string().uuid() }),
  body: z.object({
    packageIds: z.array(z.string().uuid()).min(1),
  }),
});

export const detachPackageSchema = z.object({
  params: z.object({ id: z.string().uuid() }),
});

export const createPackageGroupSchema = z.object({
  params: z.object({ subCategoryId: z.string().uuid() }),
  body: z.object({
    name: z.string().min(2),
    packageIds: z.array(z.string().uuid()).min(1),
    cardImage: z.string().optional().nullable(),
    sectionTitle: z.string().optional().nullable(),
  }),
});

const packagePrice = (pkg: { discountedPrice?: string | null; price?: string | null; originalPrice?: string | null }) =>
  Number(pkg.discountedPrice || pkg.price || pkg.originalPrice || 0);

async function loadGroupParent(parentId: string) {
  return prisma.servicePackage.findUnique({
    where: { id: parentId },
    select: { id: true, serviceId: true, parentPackageId: true, name: true },
  });
}

async function assertAttachablePackages(parent: { id: string; serviceId: string }, packageIds: string[]) {
  const uniqueIds = [...new Set(packageIds)];
  if (uniqueIds.includes(parent.id)) {
    return { error: { code: 'INVALID_PACKAGE_GROUP', message: 'A package cannot be grouped under itself.' } };
  }

  const packages = await prisma.servicePackage.findMany({
    where: { id: { in: uniqueIds } },
    select: {
      id: true,
      name: true,
      serviceId: true,
      parentPackageId: true,
      subPackages: { select: { id: true }, take: 1 },
    },
  });

  if (packages.length !== uniqueIds.length) {
    return { error: { code: 'PACKAGE_NOT_FOUND', message: 'One or more selected packages were not found.' } };
  }

  for (const pkg of packages) {
    if (pkg.serviceId !== parent.serviceId) {
      return { error: { code: 'PACKAGE_SERVICE_MISMATCH', message: `"${pkg.name}" belongs to a different service.` } };
    }
    if (pkg.parentPackageId && pkg.parentPackageId !== parent.id) {
      return { error: { code: 'PACKAGE_ALREADY_GROUPED', message: `"${pkg.name}" is already an option under another package.` } };
    }
    if (pkg.subPackages.length > 0) {
      return { error: { code: 'PACKAGE_IS_GROUP', message: `"${pkg.name}" already has options. Move those options first.` } };
    }
  }

  return { packages: packages.filter((pkg) => pkg.parentPackageId !== parent.id) };
}

async function unsetParentPackageId(packageId: string) {
  await prisma.$runCommandRaw({
    update: 'ServicePackage',
    updates: [{ q: { _id: packageId }, u: { $unset: { parentPackageId: '' } } }],
  });
}

/**
 * POST /admin/sub-categories/:subCategoryId/package-groups
 * Create a parent card and attach existing live packages under it.
 * Selected package ids, prices, hub settings, and bookings stay unchanged.
 */
export const createPackageGroup = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const subCategoryId = req.params.subCategoryId as string;
    const { name, packageIds, cardImage, sectionTitle } = req.body as z.infer<typeof createPackageGroupSchema>['body'];

    const subCategory = await prisma.serviceSubCategory.findUnique({ where: { id: subCategoryId } });
    if (!subCategory) {
      sendError(res, 'SUBCATEGORY_NOT_FOUND', 'Sub-category not found', 404);
      return;
    }

    const service = await prisma.service.findFirst({
      where: { subCategoryId, deletedAt: null },
      select: { id: true },
    });
    if (!service) {
      sendError(res, 'SERVICE_NOT_FOUND', 'No service found for this sub-category.', 404);
      return;
    }

    const selected = await prisma.servicePackage.findMany({
      where: { id: { in: [...new Set(packageIds)] } },
      select: {
        id: true,
        name: true,
        serviceId: true,
        parentPackageId: true,
        originalPrice: true,
        discountedPrice: true,
        price: true,
        duration: true,
        cardImage: true,
        subPackages: { select: { id: true }, take: 1 },
      },
    });

    if (selected.length !== new Set(packageIds).size) {
      sendError(res, 'PACKAGE_NOT_FOUND', 'One or more selected packages were not found.', 404);
      return;
    }

    for (const pkg of selected) {
      if (pkg.serviceId !== service.id) {
        sendError(res, 'PACKAGE_SERVICE_MISMATCH', `"${pkg.name}" belongs to a different service.`, 400);
        return;
      }
      if (pkg.parentPackageId) {
        sendError(res, 'PACKAGE_ALREADY_GROUPED', `"${pkg.name}" is already an option under another package.`, 400);
        return;
      }
      if (pkg.subPackages.length > 0) {
        sendError(res, 'PACKAGE_IS_GROUP', `"${pkg.name}" already has options. Move those options first.`, 400);
        return;
      }
    }

    const cheapest = selected.reduce((best, pkg) => (packagePrice(pkg) < packagePrice(best) ? pkg : best));
    const hostedCardImage = cardImage
      ? await uploadToCloudinary(cardImage, 'servfex/packages/cards').catch(() => cardImage)
      : cheapest.cardImage || null;
    const sellPrice = toMoney(cheapest.discountedPrice || cheapest.price || 0);
    const originalPrice = toMoney(cheapest.originalPrice || sellPrice);
    const duration = cheapest.duration || '60 mins';

    const group = await prisma.$transaction(async (tx) => {
      const created = await tx.servicePackage.create({
        data: {
          serviceId: service.id,
          name: name.trim(),
          title: name.trim(),
          shortDescription: name.trim(),
          description: name.trim(),
          sectionTitle: sectionTitle?.trim() || null,
          originalPrice,
          discountedPrice: sellPrice,
          price: sellPrice,
          duration,
          durationMinutes: durationMinutesFromLabel(duration),
          cardImage: hostedCardImage,
          detailBannerImages: [],
          highlights: [],
          processSteps: [],
          whatsIncluded: [],
          requirements: [],
          pleaseNote: [],
          faqs: [],
          reviews: [],
        },
      });

      await tx.servicePackage.updateMany({
        where: { id: { in: selected.map((pkg) => pkg.id) } },
        data: { parentPackageId: created.id },
      });

      await logAuditEvent({
        superAdminId: req.user!.userId,
        action: 'PACKAGE_GROUP_CREATED',
        entityType: 'ServicePackage',
        entityId: created.id,
        after: { name: created.name, packageIds: selected.map((pkg) => pkg.id) },
        ipAddress: req.ip,
        userAgent: req.headers['user-agent'],
        tx,
      });

      await syncServiceStartingPriceFromPackages(tx, service.id);
      return created;
    });

    invalidateCatalogCache();
    sendSuccess(res, group, 201);
  } catch (error) {
    next(error);
  }
};

/**
 * POST /admin/packages/:parentId/attach
 * Move existing live packages under a parent. Ids, prices, and bookings stay the same.
 */
export const attachPackagesToGroup = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const parentId = req.params.parentId as string;
    const { packageIds } = req.body as z.infer<typeof attachPackagesSchema>['body'];
    const parent = await loadGroupParent(parentId);
    if (!parent) {
      sendError(res, 'PACKAGE_NOT_FOUND', 'Parent package not found', 404);
      return;
    }
    if (parent.parentPackageId) {
      sendError(res, 'SUB_PACKAGE_NESTING_NOT_ALLOWED', 'Options can only be added to a main package.', 400);
      return;
    }

    const checked = await assertAttachablePackages(parent, packageIds);
    if (checked.error) {
      sendError(res, checked.error.code, checked.error.message, checked.error.code === 'PACKAGE_NOT_FOUND' ? 404 : 400);
      return;
    }

    const toAttach = checked.packages ?? [];
    if (toAttach.length > 0) {
      await prisma.$transaction(async (tx) => {
        await tx.servicePackage.updateMany({
          where: { id: { in: toAttach.map((pkg) => pkg.id) } },
          data: { parentPackageId: parent.id },
        });
        await logAuditEvent({
          superAdminId: req.user!.userId,
          action: 'PACKAGES_ATTACHED_TO_GROUP',
          entityType: 'ServicePackage',
          entityId: parent.id,
          after: { packageIds: toAttach.map((pkg) => pkg.id) },
          ipAddress: req.ip,
          userAgent: req.headers['user-agent'],
          tx,
        });
        await syncServiceStartingPriceFromPackages(tx, parent.serviceId);
      });
    }

    invalidateCatalogCache();
    sendSuccess(res, { parentId: parent.id, attachedIds: toAttach.map((pkg) => pkg.id) });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /admin/packages/:id/detach
 * Move a live option back to a standalone package. Id, price, and bookings stay the same.
 */
export const detachPackageFromGroup = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const id = req.params.id as string;
    const existing = await prisma.servicePackage.findUnique({
      where: { id },
      select: { id: true, name: true, serviceId: true, parentPackageId: true },
    });
    if (!existing) {
      sendError(res, 'PACKAGE_NOT_FOUND', 'Package not found', 404);
      return;
    }
    if (!existing.parentPackageId) {
      sendError(res, 'PACKAGE_NOT_GROUPED', 'This package is already a standalone package.', 400);
      return;
    }

    await unsetParentPackageId(existing.id);
    await prisma.$transaction(async (tx) => {
      await logAuditEvent({
        superAdminId: req.user!.userId,
        action: 'PACKAGE_DETACHED_FROM_GROUP',
        entityType: 'ServicePackage',
        entityId: existing.id,
        before: { parentPackageId: existing.parentPackageId },
        after: { parentPackageId: null },
        ipAddress: req.ip,
        userAgent: req.headers['user-agent'],
        tx,
      });
      await syncServiceStartingPriceFromPackages(tx, existing.serviceId);
    });

    invalidateCatalogCache();
    sendSuccess(res, { id: existing.id, parentPackageId: null });
  } catch (error) {
    next(error);
  }
};

export const togglePackageAllowQuantitySchema = z.object({
  allowQuantity: z.boolean(),
});

export const togglePackageAllowQuantity = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const id = String(req.params.id);
    const { allowQuantity } = req.body as z.infer<typeof togglePackageAllowQuantitySchema>;

    const existing = await prisma.servicePackage.findUnique({
      where: { id },
      select: { id: true, name: true, allowQuantity: true },
    });
    if (!existing) {
      sendError(res, 'NOT_FOUND', 'Package not found', 404);
      return;
    }

    const updated = await prisma.servicePackage.update({
      where: { id },
      data: { allowQuantity },
      select: { id: true, name: true, allowQuantity: true },
    });

    const { invalidateCatalogCache } = await import('./catalog.controller');
    invalidateCatalogCache();

    sendSuccess(res, { package: updated });
  } catch (error) {
    next(error);
  }
};
