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

export const setHubPricingSchema = z.object({
  parentPackageId: z.string().uuid(),
  discountType: z.enum(['PERCENT', 'AMOUNT']),
  discountValue: z.coerce.number().positive(),
});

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
        discountType: rule?.discountType || null,
        discountValue: rule?.discountValue || null,
        options: [],
      };
      if (!group.discountType && rule) {
        group.discountType = rule.discountType;
        group.discountValue = rule.discountValue;
      }
      group.options.push({
        packageId: pkg.id,
        name: pkg.name || pkg.title || 'Option',
        unitCount: priced.unitCount,
        originalTotal: priced.originalTotal,
        sellTotal: priced.sellTotal,
        sellUnit: priced.sellUnit,
        percentOff: priced.percentOff,
        savedAmount: priced.savedAmount,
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
    const rule = normalizeDiscountRule(body.discountType, body.discountValue);
    if (!rule) {
      sendError(res, 'BAD_REQUEST', 'Enter a percent from 1 to 90, or an amount below the price for 1', 400);
      return;
    }

    const children = await prisma.servicePackage.findMany({
      where: { parentPackageId: body.parentPackageId, isActive: true },
      select: {
        id: true,
        originalPrice: true,
        discountedPrice: true,
        price: true,
        unitCount: true,
      },
    });
    if (children.length === 0) {
      sendError(res, 'BAD_REQUEST', 'This package has no requirement options to price', 400);
      return;
    }

    if (rule.discountType === 'AMOUNT') {
      const tooHigh = children.some((child) => {
        const unit = asDecimal(child.originalPrice || child.discountedPrice || 0).div(unitCountOf(child.unitCount));
        return asDecimal(rule.discountValue).gte(unit);
      });
      if (tooHigh) {
        sendError(res, 'BAD_REQUEST', 'Amount off must be less than the original price for 1', 400);
        return;
      }
    }

    const enabled = await prisma.hubPackageConfig.findMany({
      where: { vendorId, packageId: { in: children.map((child) => child.id) } },
      select: { packageId: true },
    });
    const enabledIds = new Set(enabled.map((row) => row.packageId));
    const targets = children.filter((child) => enabledIds.has(child.id));
    if (targets.length === 0) {
      sendError(res, 'BAD_REQUEST', 'Turn on at least one option for this hub before saving pricing', 400);
      return;
    }

    await prisma.$transaction(
      targets.map((child) =>
        prisma.hubPackageConfig.update({
          where: { vendorId_packageId: { vendorId, packageId: child.id } },
          data: {
            discountType: rule.discountType,
            discountValue: toMoney(rule.discountValue),
            updatedBy: req.user!.userId,
          },
        })
      )
    );

    invalidateCatalogCache();
    sendSuccess(res, {
      parentPackageId: body.parentPackageId,
      discountType: rule.discountType,
      discountValue: rule.discountValue,
      options: targets.map((child) => ({
        packageId: child.id,
        ...priceOption(child, rule),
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
