import { Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { prisma } from '../config/prisma';
import { sendError, sendSuccess } from '../utils/response';
import { logAuditEvent } from '../utils/audit';
import { uploadToCloudinary } from '../utils/cloudinary';
import { toMoney } from '../utils/money';
import { invalidateCatalogCache } from './catalog.controller';

export const createAddOnSchema = z.object({
  params: z.object({ packageId: z.string().uuid() }),
  body: z.object({
    name: z.string().min(2),
    shortDescription: z.string().optional().nullable(),
    originalPrice: z.number().min(0),
    discountedPrice: z.number().min(0),
    durationMinutes: z.coerce.number().int().min(0).max(480).optional().default(0),
    imageUrl: z.string().optional().nullable(),
    optionPackageIds: z.array(z.string().uuid()).optional().default([]),
    displayOrder: z.number().int().optional().default(0),
    isActive: z.boolean().optional().default(true),
  }),
});

export const updateAddOnSchema = z.object({
  params: z.object({ id: z.string().uuid() }),
  body: z.object({
    name: z.string().min(2).optional(),
    shortDescription: z.string().optional().nullable(),
    originalPrice: z.number().min(0).optional(),
    discountedPrice: z.number().min(0).optional(),
    durationMinutes: z.coerce.number().int().min(0).max(480).optional(),
    imageUrl: z.string().optional().nullable(),
    optionPackageIds: z.array(z.string().uuid()).optional(),
    displayOrder: z.number().int().optional(),
    isActive: z.boolean().optional(),
  }),
});

export const addOnIdSchema = z.object({
  params: z.object({ id: z.string().uuid() }),
});

export const packageAddOnsSchema = z.object({
  params: z.object({ packageId: z.string().uuid() }),
});

async function loadAddOnHost(packageId: string) {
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

async function assertOptionIds(host: { id: string; subPackages: { id: string }[] }, optionPackageIds: string[]) {
  if (optionPackageIds.length === 0) return null;
  const allowed = new Set(host.subPackages.length > 0 ? host.subPackages.map((pkg) => pkg.id) : [host.id]);
  const invalid = optionPackageIds.find((id) => !allowed.has(id));
  if (invalid) {
    return 'Add-on options must belong to this package.';
  }
  return null;
}

async function hostImage(imageUrl: string | null | undefined) {
  if (imageUrl === undefined) return undefined;
  if (!imageUrl) return null;
  return uploadToCloudinary(imageUrl, 'servfex/packages/addons').catch(() => imageUrl);
}

/**
 * GET /admin/packages/:packageId/add-ons
 */
export const listPackageAddOns = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const packageId = req.params.packageId as string;
    const host = await loadAddOnHost(packageId);
    if (!host) {
      sendError(res, 'PACKAGE_NOT_FOUND', 'Package not found', 404);
      return;
    }
    const addOns = await prisma.packageAddOn.findMany({
      where: { packageId },
      orderBy: [{ displayOrder: 'asc' }, { createdAt: 'asc' }],
    });
    sendSuccess(res, addOns);
  } catch (error) {
    next(error);
  }
};

/**
 * POST /admin/packages/:packageId/add-ons
 * Create an optional extra on a main package. Live package ids stay unchanged.
 */
export const createPackageAddOn = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const packageId = req.params.packageId as string;
    const body = req.body as z.infer<typeof createAddOnSchema>['body'];
    const host = await loadAddOnHost(packageId);
    if (!host) {
      sendError(res, 'PACKAGE_NOT_FOUND', 'Package not found', 404);
      return;
    }
    if (host.parentPackageId) {
      sendError(res, 'ADDON_PARENT_REQUIRED', 'Add add-ons on the main package, not on an option.', 400);
      return;
    }

    const optionPackageIds = [...new Set(body.optionPackageIds || [])];
    const optionError = await assertOptionIds(host, optionPackageIds);
    if (optionError) {
      sendError(res, 'INVALID_ADDON_OPTIONS', optionError, 400);
      return;
    }

    const imageUrl = (await hostImage(body.imageUrl)) ?? null;
    const addOn = await prisma.packageAddOn.create({
      data: {
        packageId,
        name: body.name.trim(),
        shortDescription: body.shortDescription?.trim() || null,
        originalPrice: toMoney(body.originalPrice),
        discountedPrice: toMoney(body.discountedPrice),
        durationMinutes: body.durationMinutes ?? 0,
        imageUrl,
        optionPackageIds,
        displayOrder: body.displayOrder ?? 0,
        isActive: body.isActive ?? true,
      },
    });

    await logAuditEvent({
      superAdminId: req.user!.userId,
      action: 'PACKAGE_ADDON_CREATED',
      entityType: 'PackageAddOn',
      entityId: addOn.id,
      after: { name: addOn.name, packageId },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });

    invalidateCatalogCache();
    sendSuccess(res, addOn, 201);
  } catch (error) {
    next(error);
  }
};

/**
 * PATCH /admin/add-ons/:id
 */
export const updatePackageAddOn = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const id = req.params.id as string;
    const body = req.body as z.infer<typeof updateAddOnSchema>['body'];
    const existing = await prisma.packageAddOn.findUnique({ where: { id } });
    if (!existing) {
      sendError(res, 'ADDON_NOT_FOUND', 'Add-on not found', 404);
      return;
    }

    if (body.optionPackageIds) {
      const host = await loadAddOnHost(existing.packageId);
      if (!host) {
        sendError(res, 'PACKAGE_NOT_FOUND', 'Package not found', 404);
        return;
      }
      const optionError = await assertOptionIds(host, [...new Set(body.optionPackageIds)]);
      if (optionError) {
        sendError(res, 'INVALID_ADDON_OPTIONS', optionError, 400);
        return;
      }
    }

    const imageUrl = await hostImage(body.imageUrl);
    const addOn = await prisma.packageAddOn.update({
      where: { id },
      data: {
        ...(body.name !== undefined ? { name: body.name.trim() } : {}),
        ...(body.shortDescription !== undefined ? { shortDescription: body.shortDescription?.trim() || null } : {}),
        ...(body.originalPrice !== undefined ? { originalPrice: toMoney(body.originalPrice) } : {}),
        ...(body.discountedPrice !== undefined ? { discountedPrice: toMoney(body.discountedPrice) } : {}),
        ...(body.durationMinutes !== undefined ? { durationMinutes: body.durationMinutes } : {}),
        ...(imageUrl !== undefined ? { imageUrl } : {}),
        ...(body.optionPackageIds !== undefined ? { optionPackageIds: [...new Set(body.optionPackageIds)] } : {}),
        ...(body.displayOrder !== undefined ? { displayOrder: body.displayOrder } : {}),
        ...(body.isActive !== undefined ? { isActive: body.isActive } : {}),
      },
    });

    await logAuditEvent({
      superAdminId: req.user!.userId,
      action: 'PACKAGE_ADDON_UPDATED',
      entityType: 'PackageAddOn',
      entityId: addOn.id,
      before: { name: existing.name },
      after: { name: addOn.name },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });

    invalidateCatalogCache();
    sendSuccess(res, addOn);
  } catch (error) {
    next(error);
  }
};

/**
 * DELETE /admin/add-ons/:id
 */
export const deletePackageAddOn = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const id = req.params.id as string;
    const existing = await prisma.packageAddOn.findUnique({ where: { id } });
    if (!existing) {
      sendError(res, 'ADDON_NOT_FOUND', 'Add-on not found', 404);
      return;
    }

    await prisma.packageAddOn.delete({ where: { id } });
    await logAuditEvent({
      superAdminId: req.user!.userId,
      action: 'PACKAGE_ADDON_DELETED',
      entityType: 'PackageAddOn',
      entityId: id,
      before: { name: existing.name, packageId: existing.packageId },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });

    invalidateCatalogCache();
    sendSuccess(res, { message: 'Add-on deleted successfully' });
  } catch (error) {
    next(error);
  }
};
