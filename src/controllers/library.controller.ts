import { Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { CatalogBlockKind, Prisma } from '@prisma/client';
import { prisma } from '../config/prisma';
import { sendError, sendSuccess } from '../utils/response';
import { logAuditEvent } from '../utils/audit';
import { uploadToCloudinary } from '../utils/cloudinary';
import { toMoney } from '../utils/money';
import { invalidateCatalogCache } from './catalog.controller';
import { includedLabels, normalizeIncludedItems, normalizeRequirements } from '../utils/package-content';

export const catalogAddOnBodySchema = z.object({
  name: z.string().min(2),
  shortDescription: z.string().optional().nullable(),
  originalPrice: z.number().min(0),
  discountedPrice: z.number().min(0),
  durationMinutes: z.coerce.number().int().min(0).max(480).optional().default(0),
  imageUrl: z.string().optional().nullable(),
  displayOrder: z.number().int().optional().default(0),
  isActive: z.boolean().optional().default(true),
});

export const createCatalogAddOnSchema = z.object({ body: catalogAddOnBodySchema });
export const updateCatalogAddOnSchema = z.object({
  params: z.object({ id: z.string().uuid() }),
  body: catalogAddOnBodySchema.partial(),
});

export const catalogBlockBodySchema = z.object({
  kind: z.nativeEnum(CatalogBlockKind),
  name: z.string().min(2),
  title: z.string().min(1),
  items: z.array(z.object({
    title: z.string().optional().default(''),
    description: z.string().optional().default(''),
    label: z.string().optional().default(''),
    imageUrl: z.string().optional().nullable(),
    iconUrl: z.string().optional().nullable(),
  }).refine((item) => Boolean(item.title?.trim() || item.label?.trim() || item.description?.trim() || item.imageUrl || item.iconUrl), {
    message: 'Each item needs text or an image',
  })).optional().default([]),
  isActive: z.boolean().optional().default(true),
});

export const createCatalogBlockSchema = z.object({ body: catalogBlockBodySchema });
export const updateCatalogBlockSchema = z.object({
  params: z.object({ id: z.string().uuid() }),
  body: catalogBlockBodySchema.partial().omit({ kind: true }),
});
export const listCatalogBlocksSchema = z.object({
  query: z.object({ kind: z.nativeEnum(CatalogBlockKind).optional() }),
});

export const libraryIdSchema = z.object({
  params: z.object({ id: z.string().uuid() }),
});

export const packageLinksSchema = z.object({
  params: z.object({ packageId: z.string().uuid() }),
});

export const linkPackageContentSchema = z.object({
  params: z.object({ packageId: z.string().uuid() }),
  body: z.object({
    kind: z.enum(['ADDON', 'PROCESS', 'INCLUDED', 'EQUIPMENT']),
    contentId: z.string().uuid(),
    optionPackageIds: z.array(z.string().uuid()).optional().default([]),
  }),
});

export const unlinkPackageContentSchema = z.object({
  params: z.object({
    packageId: z.string().uuid(),
    linkId: z.string().uuid(),
  }),
});

async function hostImage(imageUrl: string | null | undefined) {
  if (!imageUrl) return null;
  return uploadToCloudinary(imageUrl, 'servfex/catalog/library').catch(() => imageUrl);
}

async function hostBlockItems(items: any[]) {
  return Promise.all(
    (items || []).map(async (item) => {
      if (!item || typeof item !== 'object') return item;
      const imageUrl = item.imageUrl || item.iconUrl || null;
      const hosted = imageUrl ? await hostImage(imageUrl) : null;
      return {
        ...item,
        ...(item.imageUrl !== undefined || hosted ? { imageUrl: hosted } : {}),
        ...(item.iconUrl !== undefined ? { iconUrl: hosted || '' } : {}),
      };
    })
  );
}

async function loadHostPackage(packageId: string) {
  return prisma.servicePackage.findUnique({
    where: { id: packageId },
    select: {
      id: true,
      name: true,
      parentPackageId: true,
      subPackages: { select: { id: true } },
    },
  });
}

function asItems(value: Prisma.JsonValue): any[] {
  return Array.isArray(value) ? value : [];
}

async function applyBlockToPackage(packageId: string, block: { kind: CatalogBlockKind; title: string; items: Prisma.JsonValue }) {
  const items = asItems(block.items);
  if (block.kind === 'PROCESS') {
    await prisma.servicePackage.update({
      where: { id: packageId },
      data: {
        processTitle: block.title,
        processSteps: items.map((item, index) => ({
          stepNumber: index + 1,
          title: String(item?.title || `Step ${index + 1}`),
          description: String(item?.description || ''),
          imageUrl: item?.imageUrl || null,
        })),
      },
    });
    return;
  }

  if (block.kind === 'INCLUDED') {
    const includedItems = normalizeIncludedItems(items);
    await prisma.servicePackage.update({
      where: { id: packageId },
      data: {
        whatsIncludedTitle: block.title,
        whatsIncluded: includedLabels(includedItems),
        includedItems: includedItems as any,
      },
    });
    return;
  }

  await prisma.servicePackage.update({
    where: { id: packageId },
    data: {
      requirementsTitle: block.title,
      requirements: normalizeRequirements(items) as any,
    },
  });
}

export const listCatalogAddOns = async (_req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const addOns = await prisma.catalogAddOn.findMany({
      orderBy: [{ displayOrder: 'asc' }, { createdAt: 'desc' }],
      include: { links: { select: { id: true, packageId: true, package: { select: { id: true, name: true } } } } },
    });
    sendSuccess(res, addOns);
  } catch (error) {
    next(error);
  }
};

export const createCatalogAddOn = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const body = req.body as z.infer<typeof catalogAddOnBodySchema>;
    const addOn = await prisma.catalogAddOn.create({
      data: {
        name: body.name.trim(),
        shortDescription: body.shortDescription?.trim() || null,
        originalPrice: toMoney(body.originalPrice),
        discountedPrice: toMoney(body.discountedPrice),
        durationMinutes: body.durationMinutes ?? 0,
        imageUrl: await hostImage(body.imageUrl),
        displayOrder: body.displayOrder ?? 0,
        isActive: body.isActive ?? true,
      },
    });
    await logAuditEvent({
      superAdminId: req.user!.userId,
      action: 'CATALOG_ADDON_CREATED',
      entityType: 'CatalogAddOn',
      entityId: addOn.id,
      after: { name: addOn.name },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });
    sendSuccess(res, addOn, 201);
  } catch (error) {
    next(error);
  }
};

export const updateCatalogAddOn = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const id = req.params.id as string;
    const body = req.body as Partial<z.infer<typeof catalogAddOnBodySchema>>;
    const existing = await prisma.catalogAddOn.findUnique({ where: { id } });
    if (!existing) {
      sendError(res, 'ADDON_NOT_FOUND', 'Add-on not found', 404);
      return;
    }
    const addOn = await prisma.catalogAddOn.update({
      where: { id },
      data: {
        ...(body.name !== undefined ? { name: body.name.trim() } : {}),
        ...(body.shortDescription !== undefined ? { shortDescription: body.shortDescription?.trim() || null } : {}),
        ...(body.originalPrice !== undefined ? { originalPrice: toMoney(body.originalPrice) } : {}),
        ...(body.discountedPrice !== undefined ? { discountedPrice: toMoney(body.discountedPrice) } : {}),
        ...(body.durationMinutes !== undefined ? { durationMinutes: body.durationMinutes } : {}),
        ...(body.imageUrl !== undefined ? { imageUrl: await hostImage(body.imageUrl) } : {}),
        ...(body.displayOrder !== undefined ? { displayOrder: body.displayOrder } : {}),
        ...(body.isActive !== undefined ? { isActive: body.isActive } : {}),
      },
    });
    invalidateCatalogCache();
    sendSuccess(res, addOn);
  } catch (error) {
    next(error);
  }
};

export const deleteCatalogAddOn = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const id = req.params.id as string;
    const existing = await prisma.catalogAddOn.findUnique({ where: { id } });
    if (!existing) {
      sendError(res, 'ADDON_NOT_FOUND', 'Add-on not found', 404);
      return;
    }
    await prisma.catalogAddOn.delete({ where: { id } });
    invalidateCatalogCache();
    sendSuccess(res, { message: 'Add-on deleted successfully' });
  } catch (error) {
    next(error);
  }
};

export const listCatalogBlocks = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const kind = typeof req.query.kind === 'string' ? (req.query.kind as CatalogBlockKind) : undefined;
    const blocks = await prisma.catalogBlock.findMany({
      where: kind ? { kind } : undefined,
      orderBy: [{ updatedAt: 'desc' }],
      include: { links: { select: { id: true, packageId: true, package: { select: { id: true, name: true } } } } },
    });
    sendSuccess(res, blocks);
  } catch (error) {
    next(error);
  }
};

export const createCatalogBlock = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const body = req.body as z.infer<typeof catalogBlockBodySchema>;
    const block = await prisma.catalogBlock.create({
      data: {
        kind: body.kind,
        name: body.name.trim(),
        title: body.title.trim(),
        items: await hostBlockItems(body.items ?? []),
        isActive: body.isActive ?? true,
      },
    });
    sendSuccess(res, block, 201);
  } catch (error) {
    next(error);
  }
};

export const updateCatalogBlock = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const id = req.params.id as string;
    const body = req.body as Partial<z.infer<typeof catalogBlockBodySchema>>;
    const existing = await prisma.catalogBlock.findUnique({
      where: { id },
      include: { links: { select: { packageId: true } } },
    });
    if (!existing) {
      sendError(res, 'BLOCK_NOT_FOUND', 'Content block not found', 404);
      return;
    }
    const block = await prisma.catalogBlock.update({
      where: { id },
      data: {
        ...(body.name !== undefined ? { name: body.name.trim() } : {}),
        ...(body.title !== undefined ? { title: body.title.trim() } : {}),
        ...(body.items !== undefined ? { items: await hostBlockItems(body.items) } : {}),
        ...(body.isActive !== undefined ? { isActive: body.isActive } : {}),
      },
    });
    for (const link of existing.links) {
      await applyBlockToPackage(link.packageId, block);
    }
    invalidateCatalogCache();
    sendSuccess(res, block);
  } catch (error) {
    next(error);
  }
};

export const deleteCatalogBlock = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const id = req.params.id as string;
    const existing = await prisma.catalogBlock.findUnique({ where: { id } });
    if (!existing) {
      sendError(res, 'BLOCK_NOT_FOUND', 'Content block not found', 404);
      return;
    }
    await prisma.catalogBlock.delete({ where: { id } });
    invalidateCatalogCache();
    sendSuccess(res, { message: 'Content block deleted successfully' });
  } catch (error) {
    next(error);
  }
};

export const getPackageLinks = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const packageId = req.params.packageId as string;
    const host = await prisma.servicePackage.findUnique({
      where: { id: packageId },
      include: {
        subPackages: { orderBy: [{ displayOrder: 'asc' }, { createdAt: 'asc' }] },
        addOnLinks: {
          orderBy: [{ displayOrder: 'asc' }, { createdAt: 'asc' }],
          include: { addOn: true },
        },
        blockLinks: {
          orderBy: [{ displayOrder: 'asc' }, { createdAt: 'asc' }],
          include: { block: true },
        },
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
    });
    if (!host) {
      sendError(res, 'PACKAGE_NOT_FOUND', 'Package not found', 404);
      return;
    }
    sendSuccess(res, host);
  } catch (error) {
    next(error);
  }
};

export const linkPackageContent = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const packageId = req.params.packageId as string;
    const { kind, contentId, optionPackageIds } = req.body as z.infer<typeof linkPackageContentSchema>['body'];
    const host = await loadHostPackage(packageId);
    if (!host) {
      sendError(res, 'PACKAGE_NOT_FOUND', 'Package not found', 404);
      return;
    }
    if (host.parentPackageId) {
      sendError(res, 'LINK_PARENT_REQUIRED', 'Link content on the main package, not on an option.', 400);
      return;
    }

    if (kind === 'ADDON') {
      const addOn = await prisma.catalogAddOn.findUnique({ where: { id: contentId } });
      if (!addOn) {
        sendError(res, 'ADDON_NOT_FOUND', 'Add-on not found', 404);
        return;
      }
      const allowed = new Set(host.subPackages.length > 0 ? host.subPackages.map((pkg) => pkg.id) : [host.id]);
      const invalid = (optionPackageIds || []).find((id) => !allowed.has(id));
      if (invalid) {
        sendError(res, 'INVALID_ADDON_OPTIONS', 'Add-on options must belong to this package.', 400);
        return;
      }
      const link = await prisma.packageAddOnLink.upsert({
        where: { packageId_addOnId: { packageId, addOnId: contentId } },
        update: { optionPackageIds: optionPackageIds || [] },
        create: { packageId, addOnId: contentId, optionPackageIds: optionPackageIds || [] },
        include: { addOn: true },
      });
      invalidateCatalogCache();
      sendSuccess(res, link, 201);
      return;
    }

    const block = await prisma.catalogBlock.findUnique({ where: { id: contentId } });
    if (!block || block.kind !== kind) {
      sendError(res, 'BLOCK_NOT_FOUND', 'Content block not found', 404);
      return;
    }
    const previous = await prisma.packageBlockLink.findMany({
      where: { packageId, block: { kind: block.kind } },
      select: { id: true },
    });
    if (previous.length > 0) {
      await prisma.packageBlockLink.deleteMany({ where: { id: { in: previous.map((item) => item.id) } } });
    }
    const link = await prisma.packageBlockLink.create({
      data: { packageId, blockId: contentId },
      include: { block: true },
    });
    await applyBlockToPackage(packageId, block);
    invalidateCatalogCache();
    sendSuccess(res, link, 201);
  } catch (error) {
    next(error);
  }
};

export const unlinkPackageContent = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const packageId = req.params.packageId as string;
    const linkId = req.params.linkId as string;
    const addOnLink = await prisma.packageAddOnLink.findFirst({ where: { id: linkId, packageId } });
    if (addOnLink) {
      await prisma.packageAddOnLink.delete({ where: { id: linkId } });
      invalidateCatalogCache();
      sendSuccess(res, { message: 'Add-on unlinked' });
      return;
    }
    const blockLink = await prisma.packageBlockLink.findFirst({ where: { id: linkId, packageId } });
    if (!blockLink) {
      sendError(res, 'LINK_NOT_FOUND', 'Link not found', 404);
      return;
    }
    await prisma.packageBlockLink.delete({ where: { id: linkId } });
    invalidateCatalogCache();
    sendSuccess(res, { message: 'Content unlinked' });
  } catch (error) {
    next(error);
  }
};
