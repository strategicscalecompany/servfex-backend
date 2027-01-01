import { Request, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../config/prisma';
import { sendError, sendSuccess } from '../utils/response';
import { asDecimal, toMoney } from '../utils/money';
import { invalidateCatalogCache } from './catalog.controller';
import {
  normalizeDiscountRule,
  priceOption,
  unitCountOf,
} from '../services/hub-pricing.service';

const optionDiscountSchema = z.object({
  packageId: z.string().uuid(),
  discountType: z.enum(['PERCENT', 'AMOUNT']),
  discountValue: z.coerce.number().positive(),
});

export const setHubPricingSchema = z.union([
  z.object({
    parentPackageId: z.string().uuid(),
    discountType: z.enum(['PERCENT', 'AMOUNT']),
    discountValue: z.coerce.number().positive(),
  }),
  z.object({
    options: z.array(optionDiscountSchema).min(1),
  }),
]);

const assertBomWriter = (req: Request) => {
  if (req.user?.role !== 'OPERATIONS_MANAGER') {
    const err = new Error('Only a hub manager can change pricing') as Error & { status?: number; code?: string };
    err.status = 403;
    err.code = 'FORBIDDEN';
    throw err;
  }
};

export const vendorListHubPricing = async (req: Request, res: Response): Promise<void> => {
  try {
    const vendorId = (req as any).hubVendorId as string;
    const configs = await prisma.hubPackageConfig.findMany({
      where: { vendorId, isActive: true },
      select: {
        packageId: true,
        discountType: true,
        discountValue: true,
        package: {
          select: {
            id: true,
            name: true,
            title: true,
            parentPackageId: true,
            originalPrice: true,
            discountedPrice: true,
            price: true,
            unitCount: true,
            pricePerUnitLabel: true,
            isActive: true,
            parentPackage: { select: { id: true, name: true, title: true } },
            service: { select: { id: true, name: true } },
          },
        },
      },
    });

    const groups = new Map<string, any>();
    for (const row of configs) {
      const pkg = row.package;
      if (!pkg?.isActive || !pkg.parentPackageId) continue;
      const rule = normalizeDiscountRule(row.discountType, row.discountValue);
      const priced = priceOption(pkg, rule);
      const group = groups.get(pkg.parentPackageId) || {
        parentPackageId: pkg.parentPackageId,
        serviceName: pkg.service?.name || '',
        packageName: pkg.parentPackage?.name || pkg.parentPackage?.title || 'Package',
        unitLabel: String(pkg.pricePerUnitLabel || '').replace(/^per\s+/i, '').trim() || '1',
        originalUnitPrice: priced.originalUnit,
        options: [],
      };
      group.options.push({
        packageId: pkg.id,
        name: pkg.name || pkg.title || 'Option',
        unitCount: priced.unitCount,
        originalTotal: priced.originalTotal,
        sellTotal: priced.sellTotal,
        sellUnit: priced.sellUnit,
        percentOff: priced.percentOff,
        savedAmount: priced.savedAmount,
        discountType: rule?.discountType || null,
        discountValue: rule?.discountValue || null,
      });
      groups.set(pkg.parentPackageId, group);
    }

    const list = [...groups.values()].map((group) => {
      const options = group.options.sort((a: any, b: any) => a.unitCount - b.unitCount || String(a.name).localeCompare(String(b.name)));
      const first = options[0];
      return {
        ...group,
        originalUnitPrice: first
          ? priceOption({ originalPrice: first.originalTotal, unitCount: first.unitCount }).originalUnit
          : group.originalUnitPrice,
        options,
      };
    });
    sendSuccess(res, { groups: list });
  } catch (err) {
    console.error(err);
    sendError(res, 'INTERNAL_ERROR', 'Failed to load pricing', 500);
  }
};

export const vendorSetHubPricing = async (req: Request, res: Response): Promise<void> => {
  try {
    assertBomWriter(req);
    const vendorId = (req as any).hubVendorId as string;
    const body = req.body as z.infer<typeof setHubPricingSchema>;

    const requested = 'options' in body
      ? body.options
      : (await prisma.servicePackage.findMany({
          where: { parentPackageId: body.parentPackageId, isActive: true },
          select: { id: true },
        })).map((child) => ({
          packageId: child.id,
          discountType: body.discountType,
          discountValue: body.discountValue,
        }));

    if (requested.length === 0) {
      sendError(res, 'BAD_REQUEST', 'This package has no requirement options to price', 400);
      return;
    }

    const packages = await prisma.servicePackage.findMany({
      where: { id: { in: requested.map((row) => row.packageId) }, isActive: true },
      select: {
        id: true,
        parentPackageId: true,
        originalPrice: true,
        discountedPrice: true,
        price: true,
        unitCount: true,
      },
    });
    const byId = new Map(packages.map((pkg) => [pkg.id, pkg]));
    const enabled = await prisma.hubPackageConfig.findMany({
      where: { vendorId, packageId: { in: requested.map((row) => row.packageId) } },
      select: { packageId: true },
    });
    const enabledIds = new Set(enabled.map((row) => row.packageId));

    const updates: Array<{ packageId: string; rule: NonNullable<ReturnType<typeof normalizeDiscountRule>>; pkg: (typeof packages)[number] }> = [];
    for (const row of requested) {
      const pkg = byId.get(row.packageId);
      if (!pkg?.parentPackageId) {
        sendError(res, 'BAD_REQUEST', 'Only requirement options can be priced here', 400);
        return;
      }
      if (!enabledIds.has(pkg.id)) {
        sendError(res, 'BAD_REQUEST', 'Turn on this option for the hub before saving its price', 400);
        return;
      }
      const rule = normalizeDiscountRule(row.discountType, row.discountValue);
      if (!rule) {
        sendError(res, 'BAD_REQUEST', 'Enter a percent from 1 to 90, or an amount below the price for 1', 400);
        return;
      }
      if (rule.discountType === 'AMOUNT') {
        const unit = asDecimal(pkg.originalPrice || pkg.discountedPrice || 0).div(unitCountOf(pkg.unitCount));
        if (asDecimal(rule.discountValue).gte(unit)) {
          sendError(res, 'BAD_REQUEST', 'Amount off must be less than the original price for 1', 400);
          return;
        }
      }
      updates.push({ packageId: pkg.id, rule, pkg });
    }

    await prisma.$transaction(
      updates.map((row) =>
        prisma.hubPackageConfig.update({
          where: { vendorId_packageId: { vendorId, packageId: row.packageId } },
          data: {
            discountType: row.rule.discountType,
            discountValue: toMoney(row.rule.discountValue),
            updatedBy: req.user!.userId,
          },
        })
      )
    );

    invalidateCatalogCache();
    sendSuccess(res, {
      options: updates.map((row) => ({
        packageId: row.packageId,
        discountType: row.rule.discountType,
        discountValue: row.rule.discountValue,
        ...priceOption(row.pkg, row.rule),
      })),
    });
  } catch (err: any) {
    if (err?.status === 403) {
      sendError(res, 'FORBIDDEN', err.message, 403);
      return;
    }
    console.error(err);
    sendError(res, 'INTERNAL_ERROR', 'Failed to save pricing', 500);
  }
};
