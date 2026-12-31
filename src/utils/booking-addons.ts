import { Prisma } from '@prisma/client';
import { prisma } from '../config/prisma';
import { asDecimal } from './money';

export type SelectedAddOn = {
  id: string;
  name: string;
  price: string;
  durationMinutes: number;
};

export async function priceSelectedAddOns(
  bookedPackageId: string | null | undefined,
  addOnIds: unknown
): Promise<{ items: SelectedAddOn[]; total: Prisma.Decimal; error?: string }> {
  const ids = Array.isArray(addOnIds)
    ? [...new Set(addOnIds.map((id) => String(id || '').trim()).filter(Boolean))]
    : [];
  if (ids.length === 0) return { items: [], total: new Prisma.Decimal(0) };
  if (!bookedPackageId) return { items: [], total: new Prisma.Decimal(0), error: 'Choose a package before adding extras.' };

  const booked = await prisma.servicePackage.findUnique({
    where: { id: bookedPackageId },
    select: { id: true, parentPackageId: true },
  });
  if (!booked) return { items: [], total: new Prisma.Decimal(0), error: 'Package not found.' };

  const hostId = booked.parentPackageId || booked.id;
  const [links, legacy] = await Promise.all([
    prisma.packageAddOnLink.findMany({
      where: { packageId: hostId, addOnId: { in: ids } },
      include: { addOn: true },
    }),
    prisma.packageAddOn.findMany({
      where: { packageId: hostId, id: { in: ids }, isActive: true },
    }),
  ]);

  const items: SelectedAddOn[] = [];
  for (const id of ids) {
    const link = links.find((row) => row.addOnId === id && row.addOn?.isActive !== false);
    const optionIds = Array.isArray(link?.optionPackageIds) ? link.optionPackageIds : [];
    if (link?.addOn && (optionIds.length === 0 || optionIds.includes(booked.id))) {
      items.push({
        id: link.addOn.id,
        name: link.addOn.name,
        price: asDecimal(link.addOn.discountedPrice).toFixed(2),
        durationMinutes: link.addOn.durationMinutes || 0,
      });
      continue;
    }
    const row = legacy.find((item) => item.id === id);
    const legacyOptions = Array.isArray(row?.optionPackageIds) ? row.optionPackageIds : [];
    if (row && (legacyOptions.length === 0 || legacyOptions.includes(booked.id))) {
      items.push({
        id: row.id,
        name: row.name,
        price: asDecimal(row.discountedPrice).toFixed(2),
        durationMinutes: row.durationMinutes || 0,
      });
      continue;
    }
    return { items: [], total: new Prisma.Decimal(0), error: 'One of the selected add-ons is not available for this option.' };
  }

  const total = items.reduce((sum, item) => sum.plus(asDecimal(item.price)), new Prisma.Decimal(0));
  return { items, total };
}
