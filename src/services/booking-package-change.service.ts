import { Prisma } from '@prisma/client';
import { prisma } from '../config/prisma';
import { sumMoney, toMoney } from '../utils/money';
import { emitBookingRefresh } from '../utils/realtime';

export type PackageChangeMode = 'REPLACE' | 'ADD';

export type ProposedPackageItem = {
  packageId: string;
  serviceId: string;
  name: string;
  unitPrice: string;
};

function packageDisplayName(pkg: {
  name?: string | null;
  title?: string | null;
}): string {
  return (pkg.name || pkg.title || 'Service package').trim();
}

function packageUnitPrice(pkg: {
  discountedPrice?: string | null;
  originalPrice?: string | null;
  price?: string | null;
}): string {
  const raw = pkg.discountedPrice || pkg.originalPrice || pkg.price || '0';
  return toMoney(raw);
}

export function serializeLineItem(row: {
  id: string;
  packageId: string;
  serviceId: string;
  name: string;
  unitPrice: string;
  kind: string;
}) {
  return {
    id: row.id,
    packageId: row.packageId,
    serviceId: row.serviceId,
    name: row.name,
    unitPrice: row.unitPrice,
    kind: row.kind,
  };
}

export function serializePendingChange(req: {
  id: string;
  mode: string;
  status: string;
  oldTotal: string;
  newTotal: string;
  proposedItems: unknown;
  createdAt: Date;
} | null) {
  if (!req || req.status !== 'PENDING') return null;
  const items = Array.isArray(req.proposedItems) ? req.proposedItems : [];
  return {
    id: req.id,
    mode: req.mode,
    status: req.status,
    oldTotal: req.oldTotal,
    newTotal: req.newTotal,
    proposedItems: items,
    createdAt: req.createdAt.toISOString(),
  };
}

export async function listPackageOptionsForBooking(bookingId: string) {
  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    select: {
      id: true,
      vendorId: true,
      packageId: true,
      service: { select: { id: true, categoryId: true } },
    },
  });
  if (!booking?.vendorId || !booking.service?.categoryId) return [];

  const categoryId = booking.service.categoryId;
  const hubPkgs = await prisma.hubPackageConfig.findMany({
    where: {
      vendorId: booking.vendorId,
      isActive: true,
      package: {
        isActive: true,
        service: {
          isActive: true,
          deletedAt: null,
          categoryId,
        },
      },
    },
    select: {
      packageId: true,
      package: {
        select: {
          id: true,
          name: true,
          title: true,
          discountedPrice: true,
          originalPrice: true,
          price: true,
          duration: true,
          serviceId: true,
          service: { select: { id: true, name: true } },
        },
      },
    },
    orderBy: { updatedAt: 'desc' },
  });

  return hubPkgs
    .filter((row) => row.package)
    .map((row) => {
      const pkg = row.package!;
      return {
        packageId: pkg.id,
        serviceId: pkg.serviceId,
        serviceName: pkg.service?.name || '',
        name: packageDisplayName(pkg),
        unitPrice: packageUnitPrice(pkg),
        duration: pkg.duration,
        isCurrent: pkg.id === booking.packageId,
      };
    });
}

async function resolveProposedItems(
  packageIds: string[],
  vendorId: string,
  categoryId: string
): Promise<ProposedPackageItem[]> {
  const uniqueIds = [...new Set(packageIds.filter(Boolean))];
  if (uniqueIds.length === 0) {
    throw Object.assign(new Error('Select at least one package'), { code: 'BAD_REQUEST', status: 400 });
  }

  const hubRows = await prisma.hubPackageConfig.findMany({
    where: {
      vendorId,
      isActive: true,
      packageId: { in: uniqueIds },
      package: {
        isActive: true,
        service: { isActive: true, deletedAt: null, categoryId },
      },
    },
    select: {
      package: {
        select: {
          id: true,
          name: true,
          title: true,
          discountedPrice: true,
          originalPrice: true,
          price: true,
          serviceId: true,
        },
      },
    },
  });

  if (hubRows.length !== uniqueIds.length) {
    throw Object.assign(
      new Error('One or more packages are not available for this hub category'),
      { code: 'SERVICE_NOT_ASSIGNED', status: 400 }
    );
  }

  const byId = new Map(hubRows.map((r) => [r.package!.id, r.package!]));
  return uniqueIds.map((id) => {
    const pkg = byId.get(id)!;
    return {
      packageId: pkg.id,
      serviceId: pkg.serviceId,
      name: packageDisplayName(pkg),
      unitPrice: packageUnitPrice(pkg),
    };
  });
}

export async function proposePackageChange(params: {
  bookingId: string;
  actorUserId: string;
  employeeId: string;
  mode: PackageChangeMode;
  packageIds: string[];
}) {
  const booking = await prisma.booking.findUnique({
    where: { id: params.bookingId },
    select: {
      id: true,
      status: true,
      vendorId: true,
      employeeId: true,
      packageId: true,
      serviceId: true,
      basePrice: true,
      totalAmount: true,
      qrVerifiedAt: true,
      service: { select: { id: true, name: true, categoryId: true } },
      package: {
        select: {
          id: true,
          name: true,
          title: true,
          discountedPrice: true,
          originalPrice: true,
          price: true,
        },
      },
      lineItems: {
        select: {
          id: true,
          packageId: true,
          serviceId: true,
          name: true,
          unitPrice: true,
          kind: true,
        },
      },
    },
  });

  if (!booking) {
    throw Object.assign(new Error('Booking not found'), { code: 'NOT_FOUND', status: 404 });
  }
  if (booking.employeeId !== params.employeeId) {
    throw Object.assign(new Error('Only the assigned professional can change packages'), {
      code: 'FORBIDDEN',
      status: 403,
    });
  }
  if (booking.status !== 'ARRIVED' || booking.qrVerifiedAt) {
    throw Object.assign(
      new Error('Package changes are only allowed after arriving at the customer location and before entering the start PIN'),
      {
        code: 'INVALID_STATUS',
        status: 400,
      }
    );
  }
  if (!booking.vendorId || !booking.service?.categoryId) {
    throw Object.assign(new Error('Booking hub or category is missing'), { code: 'BAD_REQUEST', status: 400 });
  }

  const pending = await prisma.bookingPackageChangeRequest.findFirst({
    where: { bookingId: booking.id, status: 'PENDING' },
    select: { id: true },
  });
  if (pending) {
    throw Object.assign(new Error('A package change is already waiting for customer approval'), {
      code: 'CONFLICT',
      status: 409,
    });
  }

  const proposed = await resolveProposedItems(
    params.packageIds,
    booking.vendorId,
    booking.service.categoryId
  );

  if (params.mode === 'REPLACE') {
    if (proposed.length !== 1) {
      throw Object.assign(new Error('Replace requires exactly one package'), {
        code: 'BAD_REQUEST',
        status: 400,
      });
    }
    if (proposed[0].packageId === booking.packageId) {
      throw Object.assign(new Error('Select a different package to replace the current one'), {
        code: 'BAD_REQUEST',
        status: 400,
      });
    }
  } else {
    const existingIds = new Set(
      (booking.lineItems.length
        ? booking.lineItems.map((l) => l.packageId)
        : [booking.packageId].filter(Boolean)) as string[]
    );
    if (proposed.some((p) => existingIds.has(p.packageId))) {
      throw Object.assign(new Error('That package is already on this order'), {
        code: 'BAD_REQUEST',
        status: 400,
      });
    }
  }

  const oldLines =
    booking.lineItems.length > 0
      ? booking.lineItems.map((l) => ({
          packageId: l.packageId,
          serviceId: l.serviceId,
          name: l.name,
          unitPrice: l.unitPrice,
          kind: l.kind,
        }))
      : [
          {
            packageId: booking.packageId || '',
            serviceId: booking.serviceId,
            name: packageDisplayName(booking.package || { name: booking.service.name }),
            unitPrice: toMoney(booking.basePrice || booking.totalAmount),
            kind: 'PRIMARY' as const,
          },
        ];

  const oldTotal = toMoney(
    booking.lineItems.length > 0
      ? sumMoney(booking.lineItems.map((l) => l.unitPrice))
      : booking.totalAmount
  );

  let newTotal: string;
  if (params.mode === 'REPLACE') {
    newTotal = proposed[0].unitPrice;
  } else {
    newTotal = toMoney(sumMoney([...oldLines.map((l) => l.unitPrice), ...proposed.map((p) => p.unitPrice)]));
  }

  const request = await prisma.bookingPackageChangeRequest.create({
    data: {
      bookingId: booking.id,
      proposedByUserId: params.actorUserId,
      mode: params.mode,
      status: 'PENDING',
      oldTotal,
      newTotal,
      oldSnapshot: {
        packageId: booking.packageId,
        serviceId: booking.serviceId,
        basePrice: booking.basePrice,
        totalAmount: booking.totalAmount,
        lines: oldLines,
      } as Prisma.InputJsonValue,
      proposedItems: proposed as unknown as Prisma.InputJsonValue,
    },
  });

  await emitBookingRefresh(booking.id, { reason: 'PACKAGE_CHANGE_REQUESTED' });

  return {
    request: serializePendingChange(request),
  };
}

export async function getPendingPackageChange(bookingId: string) {
  const req = await prisma.bookingPackageChangeRequest.findFirst({
    where: { bookingId, status: 'PENDING' },
    orderBy: { createdAt: 'desc' },
  });
  return serializePendingChange(req);
}

export async function respondToPackageChange(params: {
  bookingId: string;
  customerUserId: string;
  accept: boolean;
}) {
  const booking = await prisma.booking.findUnique({
    where: { id: params.bookingId },
    select: {
      id: true,
      status: true,
      customer: { select: { userId: true } },
      packageId: true,
      serviceId: true,
      basePrice: true,
      totalAmount: true,
      package: { select: { id: true, name: true, title: true } },
      service: { select: { name: true } },
      lineItems: true,
    },
  });
  if (!booking) {
    throw Object.assign(new Error('Booking not found'), { code: 'NOT_FOUND', status: 404 });
  }
  if (booking.customer.userId !== params.customerUserId) {
    throw Object.assign(new Error('Not your booking'), { code: 'FORBIDDEN', status: 403 });
  }

  const pending = await prisma.bookingPackageChangeRequest.findFirst({
    where: { bookingId: booking.id, status: 'PENDING' },
    orderBy: { createdAt: 'desc' },
  });
  if (!pending) {
    throw Object.assign(new Error('No pending package change request'), {
      code: 'NOT_FOUND',
      status: 404,
    });
  }

  if (!params.accept) {
    await prisma.bookingPackageChangeRequest.update({
      where: { id: pending.id },
      data: { status: 'REJECTED', respondedAt: new Date() },
    });
    await emitBookingRefresh(booking.id, { reason: 'PACKAGE_CHANGE_REJECTED' });
    return { accepted: false, message: 'Package change rejected. Original job unchanged.' };
  }

  const proposed = (Array.isArray(pending.proposedItems) ? pending.proposedItems : []) as ProposedPackageItem[];
  if (proposed.length === 0) {
    throw Object.assign(new Error('Invalid package change payload'), { code: 'BAD_REQUEST', status: 400 });
  }

  await prisma.$transaction(async (tx) => {
    if (pending.mode === 'REPLACE') {
      const primary = proposed[0];
      await tx.bookingLineItem.deleteMany({ where: { bookingId: booking.id } });
      await tx.bookingLineItem.create({
        data: {
          bookingId: booking.id,
          packageId: primary.packageId,
          serviceId: primary.serviceId,
          name: primary.name,
          unitPrice: toMoney(primary.unitPrice),
          kind: 'PRIMARY',
        },
      });
      await tx.booking.update({
        where: { id: booking.id },
        data: {
          packageId: primary.packageId,
          serviceId: primary.serviceId,
          basePrice: toMoney(primary.unitPrice),
          extraCharges: toMoney(0),
          totalAmount: toMoney(primary.unitPrice),
          statusHistory: {
            create: {
              newStatus: booking.status,
              changedBy: params.customerUserId,
              changedByRole: 'CUSTOMER',
              reason: `PACKAGE_REPLACED:${primary.name}`,
            },
          },
        },
      });
    } else {
      // Ensure PRIMARY line exists for current package
      const hasPrimary = booking.lineItems.some((l) => l.kind === 'PRIMARY');
      if (!hasPrimary) {
        await tx.bookingLineItem.create({
          data: {
            bookingId: booking.id,
            packageId: booking.packageId || proposed[0].packageId,
            serviceId: booking.serviceId,
            name: packageDisplayName(booking.package || { name: booking.service.name }),
            unitPrice: toMoney(booking.basePrice || booking.totalAmount),
            kind: 'PRIMARY',
          },
        });
      }
      for (const item of proposed) {
        await tx.bookingLineItem.create({
          data: {
            bookingId: booking.id,
            packageId: item.packageId,
            serviceId: item.serviceId,
            name: item.name,
            unitPrice: toMoney(item.unitPrice),
            kind: 'ADDON',
          },
        });
      }
      const allLines = await tx.bookingLineItem.findMany({
        where: { bookingId: booking.id },
        select: { unitPrice: true, kind: true },
      });
      const primaryLine = allLines.find((l) => l.kind === 'PRIMARY');
      const total = toMoney(sumMoney(allLines.map((l) => l.unitPrice)));
      const addonSum = toMoney(
        sumMoney(allLines.filter((l) => l.kind === 'ADDON').map((l) => l.unitPrice))
      );
      await tx.booking.update({
        where: { id: booking.id },
        data: {
          basePrice: toMoney(primaryLine?.unitPrice || booking.basePrice),
          extraCharges: addonSum,
          totalAmount: total,
          statusHistory: {
            create: {
              newStatus: booking.status,
              changedBy: params.customerUserId,
              changedByRole: 'CUSTOMER',
              reason: `PACKAGE_ADDED:${proposed.map((p) => p.name).join(', ')}`,
            },
          },
        },
      });
    }

    await tx.bookingPackageChangeRequest.update({
      where: { id: pending.id },
      data: { status: 'ACCEPTED', respondedAt: new Date() },
    });
  });

  await emitBookingRefresh(booking.id, { reason: 'PACKAGE_CHANGE_ACCEPTED' });
  return { accepted: true, message: 'Package change applied to this order.' };
}

/** Attach lineItems + pendingPackageChange onto an order DTO. */
export async function attachPackageChangeFields(bookingId: string, order: Record<string, unknown>) {
  const [lines, pending] = await Promise.all([
    prisma.bookingLineItem.findMany({
      where: { bookingId },
      orderBy: { createdAt: 'asc' },
    }),
    prisma.bookingPackageChangeRequest.findFirst({
      where: { bookingId, status: 'PENDING' },
      orderBy: { createdAt: 'desc' },
    }),
  ]);
  return {
    ...order,
    lineItems: lines.map(serializeLineItem),
    pendingPackageChange: serializePendingChange(pending),
  };
}
