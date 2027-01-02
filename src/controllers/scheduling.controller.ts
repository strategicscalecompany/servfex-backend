import { Request, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../config/prisma';
import { sendError, sendSuccess } from '../utils/response';
import {
  isValidCoordinate,
  resolveWarehouse,
  type WarehouseCandidate,
} from '../services/dispatch.rules';
import {
  generateAvailableSlots,
  listBookedSlotWindows,
  listAbsentDayWindows,
  listAvailableDates,
  resolveBookingDurationMinutes,
} from '../services/slot.engine';
import {
  resolveSchedule,
  toScheduleApiPayload,
} from '../services/hub-catalog-schedule.service';
import { createSlotHold, holdToDisplay, SlotHoldError } from '../services/slot.hold';
import {
  listFreeCheckedInSubstitutes,
  markCrewAbsentAndMaybeSubstitute,
} from '../services/crew.assign';
import {
  findEligibleEmployeeIds,
  resolveRequiredProfessionals,
} from '../services/tag.eligibility';
import { SlotType } from '@prisma/client';
import { requiresPresentPros, seatsNeededForSlot } from '../services/crew.presence';

export const availabilityQuerySchema = z.object({
  serviceId: z.string().uuid(),
  packageId: z.string().uuid().optional(),
  addressId: z.string().uuid(),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  fromDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  excludeBookingId: z.string().uuid().optional(),
});

export const holdSlotSchema = z.object({
  serviceId: z.string().uuid(),
  packageId: z.string().uuid().optional().nullable(),
  addressId: z.string().uuid(),
  scheduledDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  scheduledStartAt: z.string().min(10),
  scheduledEndAt: z.string().min(10),
  slotType: z.enum(['NORMAL', 'EXPRESS']).optional(),
});

export const crewAbsentSchema = z.object({
  absentEmployeeId: z.string().uuid(),
  substituteEmployeeId: z.string().uuid().optional().nullable(),
});

/** Short TTL cache — hub routing rarely changes mid-session; avoids re-scanning all vendors. */
const hubResolveCache = new Map<string, { at: number; value: Awaited<ReturnType<typeof resolveHubForAddressUncached>> }>();
const HUB_CACHE_TTL_MS = 45_000;

async function resolveHubForAddress(serviceId: string, addressId: string, userId: string) {
  const key = `${userId}:${serviceId}:${addressId}`;
  const hit = hubResolveCache.get(key);
  if (hit && Date.now() - hit.at < HUB_CACHE_TTL_MS) return hit.value;
  const value = await resolveHubForAddressUncached(serviceId, addressId, userId);
  hubResolveCache.set(key, { at: Date.now(), value });
  if (hubResolveCache.size > 500) {
    const cutoff = Date.now() - HUB_CACHE_TTL_MS;
    for (const [k, v] of hubResolveCache) {
      if (v.at < cutoff) hubResolveCache.delete(k);
    }
  }
  return value;
}

/** Default package when none is requested: first one that is not a sub-package group parent. */
function pickDefaultBookablePackage<T extends { id: string; parentPackageId: string | null }>(
  packages: T[]
): T | undefined {
  const groupIds = new Set(packages.map((p) => p.parentPackageId).filter((id): id is string => !!id));
  return packages.find((p) => !groupIds.has(p.id));
}

async function resolveHubForAddressUncached(serviceId: string, addressId: string, userId: string) {
  // Slim queries: only the package we need + vendors that actually offer this service
  // (or have an empty catalog = general partner). Avoid loading every employee row.
  const [service, address, candidateVendors] = await Promise.all([
    prisma.service.findFirst({
      where: { id: serviceId, isActive: true, deletedAt: null },
      select: {
        id: true,
        categoryId: true,
        subCategoryId: true,
        durationText: true,
        packages: {
          where: { isActive: true },
          select: { id: true, parentPackageId: true, durationMinutes: true, duration: true, timeGapMinutes: true },
        },
      },
    }),
    prisma.userAddress.findFirst({
      where: { id: addressId, userId },
      select: {
        id: true,
        latitude: true,
        longitude: true,
        city: true,
      },
    }),
    prisma.vendorProfile.findMany({
      where: {
        isActive: true,
        kycStatus: { not: 'REJECTED' },
        OR: [
          { vendorServices: { none: {} } },
          { vendorServices: { some: { serviceId, isActive: true } } },
        ],
      },
      select: {
        id: true,
        latitude: true,
        longitude: true,
        serviceRadiusKm: true,
        location: true,
        _count: {
          select: { employees: { where: { isAvailable: true } } },
        },
      },
    }),
  ]);

  if (!service || !address) return null;

  const warehouseCandidates: WarehouseCandidate[] = candidateVendors.map((vendor) => ({
    id: vendor.id,
    latitude: vendor.latitude,
    longitude: vendor.longitude,
    serviceRadiusKm: vendor.serviceRadiusKm ?? 25,
    location: vendor.location || '',
    offersService: true,
    availableExperts: vendor._count.employees,
  }));

  const point = isValidCoordinate(address.latitude, address.longitude)
    ? { lat: address.latitude as number, lng: address.longitude as number }
    : null;
  const resolution = resolveWarehouse(warehouseCandidates, point, address.city, null);
  if (!resolution) return { service, address, vendorId: null as string | null };

  return { service, address, vendorId: resolution.vendorId };
}

export const getAvailableDates = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    const parsed = availabilityQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      sendError(res, 'BAD_REQUEST', 'Invalid query', 400);
      return;
    }
    const { serviceId, packageId, addressId, fromDate } = parsed.data;
    const resolved = await resolveHubForAddress(serviceId, addressId, userId);
    if (!resolved?.vendorId) {
      sendSuccess(res, { dates: [], message: 'No hub serves this location' });
      return;
    }
    const pkg = packageId
      ? resolved.service.packages.find((p) => p.id === packageId)
      : pickDefaultBookablePackage(resolved.service.packages);
    const duration = resolveBookingDurationMinutes({
      packageDurationMinutes: pkg?.durationMinutes,
      packageDurationText: pkg?.duration,
      serviceDurationText: resolved.service.durationText,
    });
    const today = new Date();
    const from =
      fromDate ||
      `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;

    const dates = await listAvailableDates({
      vendorId: resolved.vendorId,
      categoryId: resolved.service.categoryId,
      subCategoryId: resolved.service.subCategoryId,
      packageId: pkg?.id,
      durationMinutes: duration,
      fromDateYmd: from,
      days: 7,
    });
    sendSuccess(res, { dates, vendorId: resolved.vendorId, durationMinutes: duration });
  } catch (err) {
    console.error(err);
    sendError(res, 'INTERNAL_ERROR', 'Failed to load available dates', 500);
  }
};

export const getAvailableSlots = async (req: Request, res: Response): Promise<void> => {
  const t0 = Date.now();
  // Never let OkHttp / proxies cache empty or stale capacity.
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  try {
    const userId = req.user!.userId;
    const parsed = availabilityQuerySchema.safeParse(req.query);
    if (!parsed.success || !parsed.data.date) {
      sendError(res, 'BAD_REQUEST', 'serviceId, addressId and date are required', 400);
      return;
    }
    const { serviceId, packageId, addressId, date, excludeBookingId } = parsed.data;
    if (excludeBookingId) {
      const owned = await prisma.booking.findFirst({
        where: { id: excludeBookingId, customer: { userId } },
        select: { id: true },
      });
      if (!owned) {
        sendError(res, 'NOT_FOUND', 'Booking not found', 404);
        return;
      }
    }
    const resolved = await resolveHubForAddress(serviceId, addressId, userId);
    const tHub = Date.now();
    if (!resolved?.vendorId) {
      sendSuccess(res, { slots: [], emptyReason: 'NO_HUB' });
      return;
    }
    const pkg = packageId
      ? resolved.service.packages.find((p) => p.id === packageId)
      : pickDefaultBookablePackage(resolved.service.packages);
    const rawQty = Number(req.query.quantity);
    const qty = Number.isInteger(rawQty) && rawQty >= 1 && rawQty <= 9 ? rawQty : 1;
    const baseDuration = resolveBookingDurationMinutes({
      packageDurationMinutes: pkg?.durationMinutes,
      packageDurationText: pkg?.duration,
      serviceDurationText: resolved.service.durationText,
    });
    const duration = baseDuration * qty;
    // Eligibility once, then capacity — never parallelize generate with a second eligibility scan.
    const eligiblePros = await findEligibleEmployeeIds({
      vendorId: resolved.vendorId,
      categoryId: resolved.service.categoryId,
      subCategoryId: resolved.service.subCategoryId,
      packageId: pkg?.id,
      requireCheckedIn: false,
    });
    const requiredProfessionals = await resolveRequiredProfessionals({
      vendorId: resolved.vendorId,
      packageId: pkg?.id,
      assignedCount: eligiblePros.length,
    });
    const [slots, bookedWindows, schedule] = await Promise.all([
      generateAvailableSlots({
        vendorId: resolved.vendorId,
        categoryId: resolved.service.categoryId,
        subCategoryId: resolved.service.subCategoryId,
        packageId: pkg?.id,
        durationMinutes: duration,
        dateYmd: date,
        eligibleIds: eligiblePros,
        requiredProfessionals,
        excludeBookingId,
      }),
      listBookedSlotWindows({
        vendorId: resolved.vendorId,
        categoryId: resolved.service.categoryId,
        subCategoryId: resolved.service.subCategoryId,
        packageId: pkg?.id,
        dateYmd: date,
        eligibleIds: eligiblePros,
        excludeBookingId,
      }),
      resolveSchedule({
        vendorId: resolved.vendorId,
        categoryId: resolved.service.categoryId,
        subCategoryId: resolved.service.subCategoryId,
      }),
    ]);
    console.log(
      `[slots] date=${date} hub=${tHub - t0}ms gen=${Date.now() - tHub}ms total=${Date.now() - t0}ms n=${slots.length} booked=${bookedWindows.length} eligible=${eligiblePros.length} required=${requiredProfessionals}`
    );
    let leaveClosed = false;
    if (slots.length === 0 && eligiblePros.length > 0) {
      const { employeeIdsOnApprovedLeave } = await import('../services/leave.service');
      const onLeave = await employeeIdsOnApprovedLeave(eligiblePros, date);
      leaveClosed = onLeave.size > 0 &&
        eligiblePros.length - onLeave.size < seatsNeededForSlot(requiredProfessionals, date);
    }
    const absentWindows = eligiblePros.length > 0 && slots.length === 0
      ? await listAbsentDayWindows({
          vendorId: resolved.vendorId,
          categoryId: resolved.service.categoryId,
          subCategoryId: resolved.service.subCategoryId,
          dateYmd: date,
          durationMinutes: duration,
          available: slots,
          booked: bookedWindows,
          leaveClosed,
        })
      : [];
    const shownBooked = [...bookedWindows, ...absentWindows].sort(
      (a, b) => a.startAt.getTime() - b.startAt.getTime()
    );
    let emptyReason: string | undefined;
    if (slots.length === 0) {
      if (eligiblePros.length === 0) emptyReason = 'NO_ELIGIBLE_PROS';
      else if (shownBooked.length > 0 && (leaveClosed || requiresPresentPros(date))) emptyReason = 'DAY_BOOKED';
      else if (eligiblePros.length < requiredProfessionals) emptyReason = 'INSUFFICIENT_PROS';
      else emptyReason = 'NO_CAPACITY';
    }
    const formatDurationLabel = (mins: number): string => {
      const h = Math.floor(mins / 60);
      const m = mins % 60;
      if (h > 0 && m > 0) return `${h} ${h === 1 ? 'hr' : 'hrs'} ${m} mins`;
      if (h > 0) return `${h} ${h === 1 ? 'hr' : 'hrs'}`;
      return `${m} mins`;
    };
    const durationLabel =
      qty > 1
        ? formatDurationLabel(duration)
        : (pkg?.duration || resolved.service.durationText || '').trim() || null;
    const timeGapMinutes =
      typeof pkg?.timeGapMinutes === 'number' && pkg.timeGapMinutes >= 0
        ? pkg.timeGapMinutes
        : 15;
    const mapSlot = (s: (typeof slots)[number]) => ({
      scheduledDate: s.scheduledDate,
      scheduledStartAt: s.startAt.toISOString(),
      scheduledEndAt: s.endAt.toISOString(),
      scheduledTimeSlot: s.label,
      slotType: s.slotType,
      requiredProfessionals: s.requiredProfessionals,
      availablePros: s.availablePros,
      timeGapMinutes,
    });
    sendSuccess(res, {
      slots: slots.map(mapSlot),
      /** Real booking starts only (one per job), not every blocked 15-min start. */
      bookedSlots: shownBooked.map(mapSlot),
      vendorId: resolved.vendorId,
      durationMinutes: duration,
      timeGapMinutes,
      /** Same admin package label the Super Admin UI shows (e.g. "4-5 hours"). */
      durationLabel,
      requiredProfessionals,
      eligiblePros: eligiblePros.length,
      /** Authoritative hub window for client day boards (BOM Slots Start/End/Cutoff). */
      schedule: toScheduleApiPayload(schedule),
      ...(emptyReason ? { emptyReason } : {}),
    });
  } catch (err) {
    console.error(err);
    sendError(res, 'INTERNAL_ERROR', 'Failed to load slots', 500);
  }
};

export const holdSlot = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    const body = req.body as z.infer<typeof holdSlotSchema>;
    const resolved = await resolveHubForAddress(body.serviceId, body.addressId, userId);
    if (!resolved?.vendorId) {
      sendError(res, 'BAD_REQUEST', 'No hub serves this location', 400);
      return;
    }

    let customer = await prisma.customerProfile.findUnique({ where: { userId } });
    if (!customer) {
      customer = await prisma.customerProfile.create({ data: { userId } });
    }

    const startAt = new Date(body.scheduledStartAt);
    const endAt = new Date(body.scheduledEndAt);
    if (!(endAt > startAt)) {
      sendError(res, 'BAD_REQUEST', 'Invalid slot window', 400);
      return;
    }

    const hold = await createSlotHold({
      customerUserId: userId,
      customerId: customer.id,
      totalBookings: customer.totalBookings || 0,
      vendorId: resolved.vendorId,
      serviceId: body.serviceId,
      categoryId: resolved.service.categoryId,
      packageId: body.packageId,
      addressId: body.addressId,
      scheduledDate: body.scheduledDate,
      startAt,
      endAt,
      slotType: (body.slotType as SlotType) || SlotType.NORMAL,
    });

    sendSuccess(res, holdToDisplay(hold), 201);
  } catch (err) {
    if (err instanceof SlotHoldError) {
      sendError(res, err.code, err.message, err.httpStatus);
      return;
    }
    console.error(err);
    sendError(res, 'INTERNAL_ERROR', 'Failed to hold slot', 500);
  }
};

export const listBookingSubstituteOptions = async (req: Request, res: Response): Promise<void> => {
  try {
    const options = await listFreeCheckedInSubstitutes({ bookingId: req.params.id as string });
    sendSuccess(res, { options, offlinePairAllowed: true });
  } catch (err) {
    console.error(err);
    sendError(res, 'INTERNAL_ERROR', 'Failed to list substitutes', 500);
  }
};

export const markBookingCrewAbsent = async (req: Request, res: Response): Promise<void> => {
  try {
    const result = await markCrewAbsentAndMaybeSubstitute({
      bookingId: req.params.id as string,
      absentEmployeeId: req.body.absentEmployeeId,
      actorUserId: req.user!.userId,
      substituteEmployeeId: req.body.substituteEmployeeId,
    });
    sendSuccess(res, result);
  } catch (err: any) {
    console.error(err);
    sendError(res, 'BAD_REQUEST', err?.message || 'Failed to update crew', 400);
  }
};
