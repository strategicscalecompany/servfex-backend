import { randomUUID } from 'crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '../config/prisma';
import { CREW_TEAM, splitCrewPayout } from './crew.presence';
import {
  formatTimeSlotLabel,
  resolveBookingDurationMinutes,
} from '../config/scheduling';
import { sumMoney, toMoney } from '../utils/money';
import { emitBookingRefresh } from '../utils/realtime';
import {
  loadVisitChain,
  relinkVisitChainForCartGroup,
  sumChainAmount,
} from './booking-visit-chain';
import {
  computeExpertPayoutFromPercent,
  resolveExpertPercent,
} from './vendor-expert-share.service';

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
    const chain = await loadVisitChain(booking.id);
    const existingIds = new Set(
      [
        ...(booking.lineItems.length
          ? booking.lineItems.map((l) => l.packageId)
          : [booking.packageId].filter(Boolean)),
        ...chain.map((row) => row.packageId),
      ].filter(Boolean) as string[]
    );
    if (proposed.some((p) => existingIds.has(p.packageId))) {
      throw Object.assign(new Error('That package is already on this visit'), {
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

  const chainForTotals = await loadVisitChain(booking.id);
  const visitTotal =
    chainForTotals.length >= 2 ? sumChainAmount(chainForTotals) : toMoney(booking.totalAmount);
  const oldTotal = toMoney(
    params.mode === 'ADD'
      ? visitTotal
      : booking.lineItems.length > 0
        ? sumMoney(booking.lineItems.map((l) => l.unitPrice))
        : booking.totalAmount
  );

  let newTotal: string;
  if (params.mode === 'REPLACE') {
    const replaced = toMoney(proposed[0].unitPrice);
    newTotal =
      chainForTotals.length >= 2
        ? toMoney(
            sumMoney(
              chainForTotals.map((row) => (row.id === booking.id ? replaced : row.totalAmount))
            )
          )
        : replaced;
  } else {
    newTotal = toMoney(sumMoney([visitTotal, ...proposed.map((p) => p.unitPrice)]));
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

  const addedBookingIds: string[] = [];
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
      const createdIds = await createAddedVisitBookings({
        tx,
        sourceBookingId: booking.id,
        proposed,
        customerUserId: params.customerUserId,
      });
      addedBookingIds.push(...createdIds);
    }

    await tx.bookingPackageChangeRequest.update({
      where: { id: pending.id },
      data: { status: 'ACCEPTED', respondedAt: new Date() },
    });
  });

  if (pending.mode === 'REPLACE') {
    await syncBookingPayout(booking.id);
  }
  if (addedBookingIds.length > 0) {
    const linked = await prisma.booking.findUnique({
      where: { id: booking.id },
      select: { cartGroupId: true },
    });
    if (linked?.cartGroupId) {
      await relinkVisitChainForCartGroup(linked.cartGroupId);
    }
  }
  for (const addedId of addedBookingIds) {
    await syncBookingPayout(addedId);
    await emitBookingRefresh(addedId, { reason: 'PACKAGE_CHANGE_ACCEPTED' });
  }

  await emitBookingRefresh(booking.id, { reason: 'PACKAGE_CHANGE_ACCEPTED' });
  return { accepted: true, message: 'Package change applied to this order.' };
}

async function syncBookingPayout(bookingId: string): Promise<void> {
  const row = await prisma.booking.findUnique({
    where: { id: bookingId },
    select: {
      id: true, vendorId: true, packageId: true, totalAmount: true,
      crewChoice: true, helperEmployeeId: true, extraCrewEmployeeIds: true,
    },
  });
  if (!row) return;
  const resolved = await resolveExpertPercent(row.vendorId, row.packageId);
  if (resolved.expertPercent == null) return;
  const expertPayout = computeExpertPayoutFromPercent(row.totalAmount, resolved.expertPercent);
  const split = row.crewChoice === CREW_TEAM && row.helperEmployeeId
    ? splitCrewPayout(expertPayout, 2 + (row.extraCrewEmployeeIds?.length || 0))
    : null;
  await prisma.booking.update({
    where: { id: bookingId },
    data: {
      expertPayout,
      ...(split ? { leadPayoutAmount: split.lead, helperPayoutAmount: split.member } : {}),
    },
  });
}

async function createAddedVisitBookings(params: {
  tx: Prisma.TransactionClient;
  sourceBookingId: string;
  proposed: ProposedPackageItem[];
  customerUserId: string;
}): Promise<string[]> {
  const source = await params.tx.booking.findUnique({
    where: { id: params.sourceBookingId },
    include: {
      package: { select: { duration: true, durationMinutes: true } },
      service: { select: { durationText: true } },
      crewMembers: {
        select: { employeeId: true, role: true, status: true },
      },
    },
  });
  if (!source) {
    throw Object.assign(new Error('Booking not found'), { code: 'NOT_FOUND', status: 404 });
  }

  const chain = await loadVisitChain(source.id);
  const last = chain[chain.length - 1] || source;
  let cursorEnd = last.scheduledEndAt || source.scheduledEndAt;
  if (!source.scheduledStartAt || !source.scheduledEndAt) {
    const sourceDuration = resolveBookingDurationMinutes({
      packageDurationMinutes: source.package?.durationMinutes,
      packageDurationText: source.package?.duration,
      serviceDurationText: source.service?.durationText,
    });
    const start = source.scheduledStartAt || new Date();
    const end = source.scheduledEndAt || new Date(start.getTime() + sourceDuration * 60_000);
    await params.tx.booking.update({
      where: { id: source.id },
      data: {
        scheduledStartAt: start,
        scheduledEndAt: end,
        scheduledTimeSlot: formatTimeSlotLabel(start, end),
      },
    });
    cursorEnd = cursorEnd || end;
  }
  let nextStart: Date = cursorEnd || new Date();

  const cartGroupId = source.cartGroupId || randomUUID();
  const primaryId = source.visitChainPrimaryId || source.id;
  await params.tx.booking.update({
    where: { id: source.id },
    data: {
      cartGroupId,
      visitChainPrimaryId: primaryId,
    },
  });

  const createdIds: string[] = [];
  let nextIndex =
    Math.max(source.cartGroupIndex ?? 0, ...chain.map((row) => row.cartGroupIndex ?? 0), 0) + 1;

  for (const item of params.proposed) {
    const pkg = await params.tx.servicePackage.findUnique({
      where: { id: item.packageId },
      select: {
        duration: true,
        durationMinutes: true,
        service: { select: { durationText: true } },
      },
    });
    const duration = resolveBookingDurationMinutes({
      packageDurationMinutes: pkg?.durationMinutes,
      packageDurationText: pkg?.duration,
      serviceDurationText: pkg?.service?.durationText,
    });
    const start = nextStart;
    const end = new Date(start.getTime() + duration * 60_000);
    const bookingNumber = `SFX-${Date.now().toString().slice(-6)}-${Math.floor(100 + Math.random() * 900)}`;
    const created = await params.tx.booking.create({
      data: {
        bookingNumber,
        customerId: source.customerId,
        serviceId: item.serviceId,
        packageId: item.packageId,
        addressId: source.addressId,
        vendorId: source.vendorId,
        employeeId: source.employeeId,
        helperEmployeeId: source.helperEmployeeId,
        helperPayoutAmount: source.helperPayoutAmount,
        leadPayoutAmount: source.leadPayoutAmount,
        crewChoice: source.crewChoice,
        extraCrewEmployeeIds: source.extraCrewEmployeeIds || [],
        scheduledDate: source.scheduledDate,
        scheduledTimeSlot: formatTimeSlotLabel(start, end),
        scheduledStartAt: start,
        scheduledEndAt: end,
        slotType: source.slotType,
        requiredProfessionals: source.requiredProfessionals || 1,
        status: source.status,
        basePrice: toMoney(item.unitPrice),
        taxes: toMoney(0),
        discountAmount: toMoney(0),
        extraCharges: toMoney(0),
        totalAmount: toMoney(item.unitPrice),
        paymentStatus: 'PENDING',
        paymentMethod: source.paymentMethod,
        bookingSource: source.bookingSource,
        notes: source.notes,
        qrChallengeToken: source.qrChallengeToken,
        qrChallengeExpiresAt: source.qrChallengeExpiresAt,
        serviceLatitude: source.serviceLatitude,
        serviceLongitude: source.serviceLongitude,
        serviceFormattedAddress: source.serviceFormattedAddress,
        serviceLocationNote: source.serviceLocationNote,
        onTheWayAt: source.onTheWayAt,
        arrivedAt: source.arrivedAt || new Date(),
        assignedAt: source.assignedAt,
        acceptedAt: source.acceptedAt,
        assignmentMethod: source.assignmentMethod,
        cartGroupId,
        cartGroupIndex: nextIndex,
        visitChainPrimaryId: primaryId,
        lineItems: {
          create: {
            packageId: item.packageId,
            serviceId: item.serviceId,
            name: item.name,
            unitPrice: toMoney(item.unitPrice),
            kind: 'PRIMARY',
          },
        },
        statusHistory: {
          create: {
            newStatus: source.status,
            changedBy: params.customerUserId,
            changedByRole: 'CUSTOMER',
            reason: `PACKAGE_ADDED:${item.name}`,
          },
        },
      },
    });
    if (source.crewMembers.length > 0) {
      await params.tx.bookingCrewMember.createMany({
        data: source.crewMembers.map((member) => ({
          bookingId: created.id,
          employeeId: member.employeeId,
          role: member.role,
          status: member.status,
        })),
      });
    } else if (source.employeeId) {
      await params.tx.bookingCrewMember.create({
        data: {
          bookingId: created.id,
          employeeId: source.employeeId,
          role: 'LEAD',
          status: 'ASSIGNED',
        },
      });
    }
    createdIds.push(created.id);
    nextStart = end;
    nextIndex += 1;
  }

  return createdIds;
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
