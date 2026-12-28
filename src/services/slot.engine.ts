import { BookingStatus, SlotHoldStatus, SlotType } from '@prisma/client';
import { prisma } from '../config/prisma';
import {
  EXPRESS_LOOKAHEAD_HOURS,
  SHIFT_HOURS,
  SLOT_STEP_MINUTES,
  TRAVEL_BUFFER_MINUTES,
  formatTimeSlotLabel,
  intervalsOverlap,
  parseDurationMinutes,
  resolveBookingDurationMinutes,
  ymdInBookingTz,
} from '../config/scheduling';
import { findEligibleEmployeeIds, resolveRequiredProfessionals } from './tag.eligibility';
import { employeeIdsOnApprovedLeave } from './leave.service';
import { ACTIVE_JOB_STATUSES } from './dispatch.rules';
import { resolveDayBounds } from './hub-catalog-schedule.service';
import { CREW_PENDING, filterPresentEmployeeIds, requiresPresentPros, seatsNeededForSlot } from './crew.presence';

export interface SlotCandidate {
  scheduledDate: string;
  startAt: Date;
  endAt: Date;
  label: string;
  slotType: SlotType;
  requiredProfessionals: number;
  availablePros: number;
}

const BUSY_STATUSES: BookingStatus[] = [
  ...ACTIVE_JOB_STATUSES,
  'AWAITING_CUSTOMER_CONFIRMATION',
  'AWAITING_PAYMENT',
];

/** Hub jobs that hold a calendar window for Booked UI + parallel capacity (includes PENDING desk holds). */
const HUB_SLOT_BOOKED_STATUSES: BookingStatus[] = [
  'PENDING',
  'ACCEPTED',
  ...BUSY_STATUSES,
];

async function loadBusyIntervals(
  employeeIds: string[],
  dayStart: Date,
  dayEnd: Date,
  excludeBookingId?: string | null
): Promise<Map<string, Array<{ start: Date; end: Date }>>> {
  const map = new Map<string, Array<{ start: Date; end: Date }>>();
  if (employeeIds.length === 0) return map;
  for (const id of employeeIds) map.set(id, []);

  // Use booking TZ (IST), not UTC from toISOString — otherwise overnight/edge dates miss busy rows.
  const dayYmd = ymdInBookingTz(dayStart);
  const overlapOr = [
    {
      scheduledStartAt: { lt: dayEnd },
      scheduledEndAt: { gt: dayStart },
    },
    {
      scheduledStartAt: null,
      scheduledDate: dayYmd,
    },
  ] as const;
  const excludeId = excludeBookingId?.trim() || null;

  // Split primary-role vs crew queries — nested crewMembers.some is slow on Mongo.
  const [bookings, crewRows] = await Promise.all([
    prisma.booking.findMany({
      where: {
        status: { in: BUSY_STATUSES },
        ...(excludeId ? { id: { not: excludeId } } : {}),
        OR: [{ employeeId: { in: employeeIds } }, { helperEmployeeId: { in: employeeIds } }],
        AND: [{ OR: [...overlapOr] }],
      },
      select: {
        employeeId: true,
        helperEmployeeId: true,
        scheduledStartAt: true,
        scheduledEndAt: true,
        package: { select: { timeGapMinutes: true } },
      },
    }),
    prisma.bookingCrewMember.findMany({
      where: {
        employeeId: { in: employeeIds },
        status: 'ASSIGNED',
        booking: {
          status: { in: BUSY_STATUSES },
          ...(excludeId ? { id: { not: excludeId } } : {}),
          OR: [...overlapOr],
        },
      },
      select: {
        employeeId: true,
        booking: {
          select: {
            scheduledStartAt: true,
            scheduledEndAt: true,
            package: { select: { timeGapMinutes: true } },
          },
        },
      },
    }),
  ]);

  const pushBusy = (
    id: string | null | undefined,
    start: Date | null,
    end: Date | null,
    timeGapMinutes = 0
  ) => {
    if (!id || !map.has(id)) return;
    const gapMs = Math.max(0, timeGapMinutes || 0) * 60 * 1000;
    map.get(id)!.push({
      start: start || dayStart,
      end: end ? new Date(end.getTime() + gapMs) : dayEnd,
    });
  };

  for (const b of bookings) {
    const gap = b.package?.timeGapMinutes || 15;
    pushBusy(b.employeeId, b.scheduledStartAt, b.scheduledEndAt, gap);
    pushBusy(b.helperEmployeeId, b.scheduledStartAt, b.scheduledEndAt, gap);
  }
  for (const row of crewRows) {
    pushBusy(
      row.employeeId,
      row.booking.scheduledStartAt,
      row.booking.scheduledEndAt,
      row.booking.package?.timeGapMinutes || 15
    );
  }

  return map;
}

function isFree(
  intervals: Array<{ start: Date; end: Date }>,
  start: Date,
  end: Date
): boolean {
  return !intervals.some((iv) =>
    intervalsOverlap(start, end, iv.start, iv.end, TRAVEL_BUFFER_MINUTES)
  );
}

/**
 * Pro can cover [start,end] when not busy on overlapping bookings.
 * Slot capacity is hub available pros — not gated by hub check-in.
 */
function canCoverSlot(params: {
  intervals: Array<{ start: Date; end: Date }>;
  startAt: Date;
  endAt: Date;
}): boolean {
  return isFree(params.intervals, params.startAt, params.endAt);
}

function hubCatalogMatchOr(params: {
  categoryId: string;
  subCategoryId?: string | null;
  packageId?: string | null;
}): Array<Record<string, unknown>> {
  // BOM PHONE_HUB jobs and customer app bookings in the same subcategory share one
  // capacity + Booked list. Sibling subcategories have their own pros and must not
  // block each other, so match the subcategory (or category-without-sub) only.
  const catalogOr: Array<Record<string, unknown>> = params.subCategoryId
    ? [{ service: { subCategoryId: params.subCategoryId } }]
    : [
        {
          service: {
            categoryId: params.categoryId,
            OR: [{ subCategoryId: null }, { subCategoryId: { isSet: false } }],
          },
        },
      ];
  if (params.packageId) {
    catalogOr.push({ packageId: params.packageId });
  }
  return catalogOr;
}

/** Hub catalog jobs that occupy a calendar window (BOM desk + customer share this pool). */
async function loadHubCatalogBookings(params: {
  vendorId: string;
  categoryId: string;
  subCategoryId?: string | null;
  packageId?: string | null;
  dayStart: Date;
  dayEnd: Date;
  dateYmd: string;
  excludeBookingId?: string | null;
}): Promise<
  Array<{
    id: string;
    status: BookingStatus;
    scheduledDate: string;
    scheduledTimeSlot: string | null;
    scheduledStartAt: Date | null;
    scheduledEndAt: Date | null;
    employeeId: string | null;
    helperEmployeeId: string | null;
    crewMembers: Array<{ employeeId: string }>;
    crewChoice: string | null;
    requiredProfessionals: number;
    package: { timeGapMinutes: number } | null;
  }>
> {
  return prisma.booking.findMany({
    where: {
      vendorId: params.vendorId,
      status: { in: HUB_SLOT_BOOKED_STATUSES },
      ...(params.excludeBookingId ? { id: { not: params.excludeBookingId } } : {}),
      AND: [
        { OR: hubCatalogMatchOr(params) },
        {
          OR: [
            {
              scheduledStartAt: { lt: params.dayEnd },
              scheduledEndAt: { gt: params.dayStart },
            },
            { scheduledStartAt: null, scheduledDate: params.dateYmd },
          ],
        },
      ],
    },
    select: {
      id: true,
      status: true,
      scheduledDate: true,
      scheduledTimeSlot: true,
      scheduledStartAt: true,
      scheduledEndAt: true,
      employeeId: true,
      helperEmployeeId: true,
      crewMembers: { where: { status: 'ASSIGNED' }, select: { employeeId: true } },
      crewChoice: true,
      requiredProfessionals: true,
      package: { select: { timeGapMinutes: true } },
    },
  });
}

type HubCatalogWindow = {
  start: Date;
  end: Date;
  status: BookingStatus;
  crewIds: string[];
  reservedCrewSeats: number;
};

/**
 * Overlapping catalog jobs that still need a seat from this eligible pool.
 * Jobs already on an eligible pro's busy calendar are counted in freePros;
 * jobs crewed only by pros outside the pool do not consume this pool.
 */
function countPoolSeatsTaken(
  windows: HubCatalogWindow[],
  eligibleSet: Set<string>,
  startAt: Date,
  endAt: Date
): number {
  let taken = 0;
  for (const w of windows) {
    if (!(startAt.getTime() < w.end.getTime() && endAt.getTime() > w.start.getTime())) continue;
    if (w.crewIds.length === 0) {
      taken++;
      continue;
    }
    if (!w.crewIds.some((id) => eligibleSet.has(id))) continue;
    if (!BUSY_STATUSES.includes(w.status)) taken++;
    taken += w.reservedCrewSeats;
  }
  return taken;
}

async function loadHubCatalogWindows(params: {
  vendorId: string;
  categoryId: string;
  subCategoryId?: string | null;
  packageId?: string | null;
  dayStart: Date;
  dayEnd: Date;
  dateYmd: string;
  excludeBookingId?: string | null;
}): Promise<HubCatalogWindow[]> {
  const rows = await loadHubCatalogBookings(params);
  const reserveCrew = !requiresPresentPros(params.dateYmd);
  return rows
    .filter((b) => b.scheduledStartAt && b.scheduledEndAt)
    .map((b) => {
      const gapMs = Math.max(0, b.package?.timeGapMinutes || 15) * 60 * 1000;
      const crewIds = [
        ...new Set(
          [b.employeeId, b.helperEmployeeId, ...b.crewMembers.map((c) => c.employeeId)].filter(
            (id): id is string => !!id
          )
        ),
      ];
      return {
        start: b.scheduledStartAt as Date,
        end: new Date((b.scheduledEndAt as Date).getTime() + gapMs),
        status: b.status,
        crewIds,
        reservedCrewSeats:
          reserveCrew && b.crewChoice === CREW_PENDING
            ? Math.max(0, (b.requiredProfessionals || 1) - crewIds.length)
            : 0,
      };
    });
}

/**
 * Free parallel seats for a window — shared by customer Book and BOM desk.
 * Eligible pros free on calendar − overlapping catalog jobs that still need a pool seat.
 */
export async function countFreeEligiblePros(params: {
  vendorId: string;
  categoryId: string;
  subCategoryId?: string | null;
  packageId?: string | null;
  startAt: Date;
  endAt: Date;
  /** Ignored for customer slots — capacity uses available hub pros only. */
  requireCheckedIn?: boolean;
  excludeHoldCapacity?: boolean;
  excludeBookingId?: string | null;
}): Promise<number> {
  const dateYmd = ymdInBookingTz(params.startAt);
  let eligibleIds = await findEligibleEmployeeIds({
    vendorId: params.vendorId,
    categoryId: params.categoryId,
    subCategoryId: params.subCategoryId,
    packageId: params.packageId,
    requireCheckedIn: false,
  });
  const onLeave = await employeeIdsOnApprovedLeave(eligibleIds, dateYmd);
  if (onLeave.size > 0) {
    eligibleIds = eligibleIds.filter((id) => !onLeave.has(id));
  }
  if (requiresPresentPros(dateYmd)) {
    eligibleIds = await filterPresentEmployeeIds(eligibleIds);
  }
  if (eligibleIds.length === 0) return 0;
  const { dayStart: windowStart, finishBy: windowEnd } = await resolveDayBounds({
    vendorId: params.vendorId,
    categoryId: params.categoryId,
    subCategoryId: params.subCategoryId,
    dateYmd,
  });
  const [busy, catalogWindows] = await Promise.all([
    loadBusyIntervals(eligibleIds, windowStart, windowEnd, params.excludeBookingId),
    loadHubCatalogWindows({
      vendorId: params.vendorId,
      categoryId: params.categoryId,
      subCategoryId: params.subCategoryId,
      packageId: params.packageId,
      dayStart: windowStart,
      dayEnd: windowEnd,
      dateYmd,
      excludeBookingId: params.excludeBookingId,
    }),
  ]);

  let freePros = 0;
  for (const id of eligibleIds) {
    if (
      canCoverSlot({
        intervals: busy.get(id) || [],
        startAt: params.startAt,
        endAt: params.endAt,
      })
    ) {
      freePros++;
    }
  }

  const seatsTaken = countPoolSeatsTaken(
    catalogWindows,
    new Set(eligibleIds),
    params.startAt,
    params.endAt
  );
  let free = Math.max(0, freePros - seatsTaken);

  // Customer browse/confirm no longer reserves via pre-holds. Hold subtraction is opt-in only.
  if (params.excludeHoldCapacity === false) {
    const holdRows = await prisma.slotHold.findMany({
      where: {
        vendorId: params.vendorId,
        status: SlotHoldStatus.ACTIVE,
        expiresAt: { gt: new Date() },
        scheduledStartAt: { lt: params.endAt },
        scheduledEndAt: { gt: params.startAt },
      },
      select: { requiredProfessionals: true },
    });
    const reserved = holdRows.reduce((s, h) => s + (h.requiredProfessionals || 1), 0);
    free = Math.max(0, free - reserved);
  }

  return free;
}

const SLOT_TAKEN_MESSAGE =
  'Sorry, this slot was booked by someone else a fraction of a second before. Please select another slot as soon as possible before someone else gets it.';

/**
 * Confirm-time capacity: free eligible pros only.
 * Timed bookings must be assigned crew at Book — unassigned ACCEPTED jobs do not hold seats.
 */
export async function assertTimedSlotCapacity(params: {
  vendorId: string;
  categoryId: string;
  subCategoryId?: string | null;
  packageId?: string | null;
  startAt: Date;
  endAt: Date;
  required: number;
  excludeBookingId?: string | null;
}): Promise<void> {
  const required = seatsNeededForSlot(params.required, ymdInBookingTz(params.startAt));
  const free = await countFreeEligiblePros({
    vendorId: params.vendorId,
    categoryId: params.categoryId,
    subCategoryId: params.subCategoryId,
    packageId: params.packageId,
    startAt: params.startAt,
    endAt: params.endAt,
    excludeHoldCapacity: true,
    excludeBookingId: params.excludeBookingId,
  });

  if (free < required) {
    const err = new Error(SLOT_TAKEN_MESSAGE) as Error & { code: string; httpStatus: number };
    err.code = 'SLOT_TAKEN';
    err.httpStatus = 409;
    throw err;
  }
}

export { SLOT_TAKEN_MESSAGE };

export async function generateAvailableSlots(params: {
  vendorId: string;
  categoryId: string;
  subCategoryId?: string | null;
  packageId?: string | null;
  durationMinutes: number;
  dateYmd: string;
  now?: Date;
  /** When rescheduling, ignore this booking so its current slot does not block capacity. */
  excludeBookingId?: string | null;
  /** Preloaded by the HTTP handler to avoid a second eligibility round-trip. */
  eligibleIds?: string[];
  requiredProfessionals?: number;
}): Promise<SlotCandidate[]> {
  const now = params.now ?? new Date();
  const { dayStart, dayEnd, finishBy, schedule } = await resolveDayBounds({
    vendorId: params.vendorId,
    categoryId: params.categoryId,
    subCategoryId: params.subCategoryId,
    dateYmd: params.dateYmd,
  });
  const durationMs = Math.max(1, params.durationMinutes) * 60 * 1000;
  const shiftSpanHours = Math.max(
    1,
    (schedule.dayEndMinute - schedule.dayStartMinute + schedule.cutoffMinutes) / 60
  );

  // Compare against India calendar day — not the EC2/UTC machine clock's local date.
  const isToday = ymdInBookingTz(now) === params.dateYmd;

  // Capacity = hub pros assigned to the catalog (not check-in / not user.status gated).
  // BOM unavailable (isAvailable/acceptingRequests false) drops a pro until restore or check-in.
  const busyHorizon = isToday
    ? new Date(
        Math.max(finishBy.getTime(), now.getTime()) +
          Math.max(SHIFT_HOURS, shiftSpanHours) * 60 * 60 * 1000
      )
    : finishBy;

  let eligibleIds =
    params.eligibleIds ??
    (await findEligibleEmployeeIds({
      vendorId: params.vendorId,
      categoryId: params.categoryId,
      subCategoryId: params.subCategoryId,
      packageId: params.packageId,
      requireCheckedIn: false,
    }));
  // Approved leave closes the pro's slots for that calendar day.
  const onLeave = await employeeIdsOnApprovedLeave(eligibleIds, params.dateYmd);
  if (onLeave.size > 0) {
    eligibleIds = eligibleIds.filter((id) => !onLeave.has(id));
  }
  const required = Math.max(
    1,
    typeof params.requiredProfessionals === 'number'
      ? params.requiredProfessionals
      : await resolveRequiredProfessionals({
          vendorId: params.vendorId,
          packageId: params.packageId,
          assignedCount: eligibleIds.length,
        })
  );
  const presentOnly = requiresPresentPros(params.dateYmd, now);
  if (presentOnly) {
    eligibleIds = await filterPresentEmployeeIds(eligibleIds, prisma, now);
  }
  const seatsNeeded = presentOnly ? 1 : required;

  // Capacity = eligible pros free on calendar, minus same-subcategory jobs in that window
  // not yet on an eligible pro's calendar (BOM desk + customer share this pool).
  const [busy, completedEarly, catalogWindows] = await Promise.all([
    loadBusyIntervals(eligibleIds, dayStart, busyHorizon, params.excludeBookingId),
    isToday
      ? prisma.booking.findMany({
          where: {
            vendorId: params.vendorId,
            status: { in: ['COMPLETED', 'AWAITING_CUSTOMER_CONFIRMATION', 'AWAITING_PAYMENT'] },
            scheduledDate: params.dateYmd,
            scheduledEndAt: { gt: now },
            customerConfirmedAt: { not: null },
          },
          select: {
            scheduledEndAt: true,
            employeeId: true,
          },
          take: 50,
        })
      : Promise.resolve(
          [] as Array<{ scheduledEndAt: Date | null; employeeId: string | null }>
        ),
    loadHubCatalogWindows({
      vendorId: params.vendorId,
      categoryId: params.categoryId,
      subCategoryId: params.subCategoryId,
      packageId: params.packageId,
      dayStart,
      dayEnd: busyHorizon,
      dateYmd: params.dateYmd,
      excludeBookingId: params.excludeBookingId,
    }),
  ]);

  const eligibleSet = new Set(eligibleIds);
  const countFreeForWindow = (startAt: Date, endAt: Date): number => {
    let freePros = 0;
    for (const id of eligibleIds) {
      if (
        canCoverSlot({
          intervals: busy.get(id) || [],
          startAt,
          endAt,
        })
      ) {
        freePros++;
      }
    }
    const seatsTaken = countPoolSeatsTaken(catalogWindows, eligibleSet, startAt, endAt);
    return Math.max(0, freePros - seatsTaken);
  };

  const slots: SlotCandidate[] = [];
  // Fixed 15-minute start grid, not duration-spaced packing.
  // Starts may fall after End when Cutoff still allows finishBy (End + cutoff).
  const stepMs = SLOT_STEP_MINUTES * 60 * 1000;
  const lastStartMs = finishBy.getTime() - durationMs;
  let loopStartMs = dayStart.getTime();
  if (isToday) {
    // Next 15-minute clock start after now.
    // 1:00 or 1:01 → 1:15. Exactly 1:15 → 1:30 (that start has already begun).
    let next = Math.ceil(now.getTime() / stepMs) * stepMs;
    if (next <= now.getTime()) next += stepMs;
    loopStartMs = Math.max(dayStart.getTime(), next);
  }
  const lastStartCapMs = lastStartMs;

  for (let t = loopStartMs; t <= lastStartCapMs; t += stepMs) {
    const startAt = new Date(t);
    const endAt = new Date(t + durationMs);
    if (endAt.getTime() > finishBy.getTime()) continue;
    if (isToday && startAt.getTime() <= now.getTime()) continue;
    const freeCount = countFreeForWindow(startAt, endAt);
    if (freeCount >= seatsNeeded) {
      slots.push({
        scheduledDate: params.dateYmd,
        startAt,
        endAt,
        label: formatTimeSlotLabel(startAt, endAt),
        slotType: SlotType.NORMAL,
        requiredProfessionals: required,
        availablePros: freeCount,
      });
    }
  }

  // Express: reuse already-loaded busy/hold state — no per-slot DB round-trips.
  if (isToday && completedEarly.length > 0) {
    const lookaheadEnd = new Date(now.getTime() + EXPRESS_LOOKAHEAD_HOURS * 60 * 60 * 1000);
    for (const job of completedEarly) {
      if (!job.scheduledEndAt || !job.employeeId) continue;
      const freeStart = now;
      const freeEnd = job.scheduledEndAt;
      if (freeEnd.getTime() - freeStart.getTime() < durationMs) continue;
      if (freeStart >= lookaheadEnd) continue;

      const startAt = new Date(
        Math.ceil(freeStart.getTime() / (SLOT_STEP_MINUTES * 60 * 1000)) *
          (SLOT_STEP_MINUTES * 60 * 1000)
      );
      const endAt = new Date(startAt.getTime() + durationMs);
      if (endAt > freeEnd) continue;
      if (endAt.getTime() > finishBy.getTime()) continue;
      if (startAt.getTime() > lastStartCapMs) continue;

      const freeCount = countFreeForWindow(startAt, endAt);
      if (freeCount >= seatsNeeded) {
        slots.push({
          scheduledDate: params.dateYmd,
          startAt,
          endAt,
          label: formatTimeSlotLabel(startAt, endAt),
          slotType: SlotType.EXPRESS,
          requiredProfessionals: required,
          availablePros: freeCount,
        });
      }
    }
  }

  // Deduplicate by start time preferring EXPRESS label when both exist
  const byStart = new Map<number, SlotCandidate>();
  for (const s of slots) {
    const key = s.startAt.getTime();
    const existing = byStart.get(key);
    if (!existing || (s.slotType === SlotType.EXPRESS && existing.slotType !== SlotType.EXPRESS)) {
      byStart.set(key, s);
    }
  }
  return [...byStart.values()].sort((a, b) => a.startAt.getTime() - b.startAt.getTime());
}

/**
 * Real hub jobs for this catalog on this day — one row per booking start.
 * Same query BOM desk + customer capacity use (PHONE_HUB / app / any source).
 */
export async function listBookedSlotWindows(params: {
  vendorId: string;
  categoryId: string;
  subCategoryId?: string | null;
  packageId?: string | null;
  dateYmd: string;
  excludeBookingId?: string | null;
  eligibleIds?: string[];
}): Promise<SlotCandidate[]> {
  const { dayStart, finishBy: dayEnd } = await resolveDayBounds({
    vendorId: params.vendorId,
    categoryId: params.categoryId,
    subCategoryId: params.subCategoryId,
    dateYmd: params.dateYmd,
  });
  const bookings = await loadHubCatalogBookings({
    vendorId: params.vendorId,
    categoryId: params.categoryId,
    subCategoryId: params.subCategoryId,
    packageId: params.packageId,
    dayStart,
    dayEnd,
    dateYmd: params.dateYmd,
    excludeBookingId: params.excludeBookingId,
  });

  const out: SlotCandidate[] = [];
  for (const b of bookings) {
    if (!b.scheduledStartAt || !b.scheduledEndAt) continue;
    if (ymdInBookingTz(b.scheduledStartAt) !== params.dateYmd && b.scheduledDate !== params.dateYmd) {
      continue;
    }
    out.push({
      scheduledDate: b.scheduledDate || params.dateYmd,
      startAt: b.scheduledStartAt,
      endAt: b.scheduledEndAt,
      label: b.scheduledTimeSlot || formatTimeSlotLabel(b.scheduledStartAt, b.scheduledEndAt),
      slotType: SlotType.NORMAL,
      requiredProfessionals: 1,
      availablePros: 0,
    });
  }
  return out.sort((a, b) => a.startAt.getTime() - b.startAt.getTime());
}

/** Same-day windows with no present professional, shown to customers as Booked. */
export async function listAbsentDayWindows(params: {
  vendorId: string;
  categoryId: string;
  subCategoryId?: string | null;
  dateYmd: string;
  durationMinutes: number;
  available: SlotCandidate[];
  booked: SlotCandidate[];
  now?: Date;
  leaveClosed?: boolean;
}): Promise<SlotCandidate[]> {
  const now = params.now ?? new Date();
  if (!params.leaveClosed && !requiresPresentPros(params.dateYmd, now)) return [];
  const today = ymdInBookingTz(now);
  if (params.dateYmd < today) return [];
  const { dayStart, finishBy } = await resolveDayBounds({
    vendorId: params.vendorId,
    categoryId: params.categoryId,
    subCategoryId: params.subCategoryId,
    dateYmd: params.dateYmd,
  });
  const stepMs = SLOT_STEP_MINUTES * 60 * 1000;
  const durationMs = Math.max(1, params.durationMinutes) * 60 * 1000;
  const blockMs = Math.max(stepMs, Math.ceil(durationMs / stepMs) * stepMs);
  let t = dayStart.getTime();
  if (params.dateYmd === today) {
    let next = Math.ceil(now.getTime() / stepMs) * stepMs;
    if (next <= now.getTime()) next += stepMs;
    t = Math.max(t, next);
  }

  const openStarts = params.available.map((s) => s.startAt.getTime());
  const out: SlotCandidate[] = [];
  while (t + durationMs <= finishBy.getTime()) {
    const blockEnd = t + blockMs;
    const hasOpen = openStarts.some((s) => s >= t && s < blockEnd);
    const hasBooked = params.booked.some((b) => b.startAt.getTime() < blockEnd && b.endAt.getTime() > t);
    if (!hasOpen && !hasBooked) {
      const startAt = new Date(t);
      const endAt = new Date(t + durationMs);
      out.push({
        scheduledDate: params.dateYmd,
        startAt,
        endAt,
        label: formatTimeSlotLabel(startAt, endAt),
        slotType: SlotType.NORMAL,
        requiredProfessionals: 1,
        availablePros: 0,
      });
    }
    t = blockEnd;
  }
  return out;
}

export async function listAvailableDates(params: {
  vendorId: string;
  categoryId: string;
  subCategoryId?: string | null;
  packageId?: string | null;
  durationMinutes: number;
  fromDateYmd: string;
  days?: number;
}): Promise<string[]> {
  const days = params.days ?? 7;
  const [y, m, d] = params.fromDateYmd.split('-').map(Number);
  const eligibleIds = await findEligibleEmployeeIds({
    vendorId: params.vendorId,
    categoryId: params.categoryId,
    subCategoryId: params.subCategoryId,
    packageId: params.packageId,
    requireCheckedIn: false,
  });
  const requiredProfessionals = await resolveRequiredProfessionals({
    vendorId: params.vendorId,
    packageId: params.packageId,
    assignedCount: eligibleIds.length,
  });

  const ymds: string[] = [];
  for (let i = 0; i < days; i++) {
    const dt = new Date(y, m - 1, d + i);
    ymds.push(
      `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`
    );
  }

  const perDay = await Promise.all(
    ymds.map((ymd) =>
      generateAvailableSlots({
        vendorId: params.vendorId,
        categoryId: params.categoryId,
        subCategoryId: params.subCategoryId,
        packageId: params.packageId,
        durationMinutes: params.durationMinutes,
        dateYmd: ymd,
        eligibleIds,
        requiredProfessionals,
      })
    )
  );
  return ymds.filter((_, i) => perDay[i].length > 0);
}

export { parseDurationMinutes, resolveBookingDurationMinutes };
