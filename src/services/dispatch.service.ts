import { Prisma, BookingStatus, AssignmentMethod } from '@prisma/client';
import { prisma } from '../config/prisma';
import { env } from '../config/env';
import { logger } from '../config/logger';
import { emitBookingRefresh, emitUserEvent } from '../utils/realtime';
import { cancelDispatchTimer, scheduleDispatch } from './dispatch.scheduler';
import {
  ACTIVE_JOB_STATUSES,
  ESCALATE_AFTER_ATTEMPTS,
  MAX_ACTIVE_JOBS_PER_EXPERT,
  MAX_AUTO_ASSIGN_ATTEMPTS,
  addSeconds,
  haversineKm,
  isValidCoordinate,
  isValidExpertTravelTransition,
  isExpertAssignableNow,
  rankEligibleExperts,
  rankExpertsByScore,
  usesCustomerAssignmentWorkflow,
  usesDirectExpertAssignment,
  type ExpertCandidate,
  type ScoredExpertCandidate,
} from './dispatch.rules';
import { isTestingWorkflowEnabled } from '../config/testing-workflow';
import { asDecimal, toMoney } from '../utils/money';
import { notifyUsers } from './notify.service';
import { DispatchError } from './dispatch.errors';
import { isValidUpiId, normalizeUpiId } from '../utils/upi';
import { isBookingScheduleDayExpired } from './booking-sla.service';
import {
  findEligibleEmployeeIds,
  isEmployeeEligibleForCatalog,
  resolveRequiredProfessionals,
} from './tag.eligibility';
import { isPresentToday, requiresPresentPros, resetCrewChoiceFields } from './crew.presence';
import { employeeIdsOnApprovedLeave, findApprovedLeaveCoveringDate } from './leave.service';

export { DispatchError };

type Tx = Prisma.TransactionClient;

const TX_OPTIONS = { maxWait: 10000, timeout: 20000 };

// ---------------------------------------------------------------------------
// Transaction occupancy (the atomicity primitive behind "only one expert wins")
// ---------------------------------------------------------------------------

/**
 * Pins the booking document in the current Mongo transaction snapshot, then callers RE-READ and
 * apply conditional updateMany so only one concurrent actor can win the pre-transition state.
 * `skipLocked` is retained for call-site compatibility; Mongo has no SKIP LOCKED, so a missing
 * document returns false and a present document returns true.
 */
export async function lockBooking(tx: Tx, bookingId: string, _skipLocked = false): Promise<boolean> {
  const booking = await tx.booking.findUnique({
    where: { id: bookingId },
    select: { id: true },
  });
  return Boolean(booking);
}

async function lockEmployee(tx: Tx, employeeId: string): Promise<void> {
  await tx.employeeProfile.findUnique({
    where: { id: employeeId },
    select: { id: true },
  });
}

// ---------------------------------------------------------------------------
// Workload
// ---------------------------------------------------------------------------

/**
 * Open jobs an expert already holds as lead or teammate that OVERLAP this window.
 * Must use start/end times — matching only the slot label string allowed overlaps like
 * "10:00 AM - 11:00 AM" vs "10:45 AM - 11:45 AM" on the same pro.
 */
async function countActiveJobsInSlot(
  tx: Tx,
  employeeId: string,
  slot: {
    scheduledDate: string;
    scheduledTimeSlot: string;
    scheduledStartAt?: Date | null;
    scheduledEndAt?: Date | null;
    excludeBookingId: string;
  }
): Promise<number> {
  const baseWhere: Prisma.BookingWhereInput = {
    id: { not: slot.excludeBookingId },
    status: { in: ACTIVE_JOB_STATUSES },
    OR: [{ employeeId }, { helperEmployeeId: employeeId }, { extraCrewEmployeeIds: { has: employeeId } }],
  };

  if (slot.scheduledStartAt && slot.scheduledEndAt) {
    return tx.booking.count({
      where: {
        ...baseWhere,
        scheduledStartAt: { lt: slot.scheduledEndAt },
        scheduledEndAt: { gt: slot.scheduledStartAt },
      },
    });
  }

  // Legacy rows without timed windows — fall back to exact label match.
  return tx.booking.count({
    where: {
      ...baseWhere,
      scheduledDate: slot.scheduledDate,
      scheduledTimeSlot: slot.scheduledTimeSlot,
    },
  });
}

const CLEAR_HELPER_FIELDS = {
  helperEmployeeId: null,
  helperPayoutAmount: null,
  leadPayoutAmount: null,
  helperTaggedAt: null,
} as const;

export interface AcceptHelperInput {
  helperEmployeeId: string;
  helperPayoutAmount: number | string;
  leadPayoutAmount?: number | string | null;
}

function resolveTeammateSplit(
  poolRaw: string | null | undefined,
  helperAmountRaw: number | string,
  leadAmountRaw?: number | string | null
): { helper: string; lead: string } {
  const pool = asDecimal(poolRaw);
  const helper = asDecimal(helperAmountRaw);
  if (helper.lessThan(0)) {
    throw new DispatchError('INVALID_PAYOUT_SPLIT', 'Teammate share cannot be negative', 400);
  }
  const lead =
    leadAmountRaw != null && String(leadAmountRaw).trim() !== ''
      ? asDecimal(leadAmountRaw)
      : pool.minus(helper);
  if (lead.lessThan(0)) {
    throw new DispatchError('INVALID_PAYOUT_SPLIT', 'Lead share cannot be negative', 400);
  }
  if (pool.greaterThan(0) && !helper.plus(lead).equals(pool)) {
    throw new DispatchError(
      'INVALID_PAYOUT_SPLIT',
      `Lead and teammate shares must add up to ₹${toMoney(pool)}`,
      400
    );
  }
  return { helper: toMoney(helper), lead: toMoney(lead) };
}

async function loadBusyByExpert(
  tx: Tx,
  expertIds: string[],
  booking: {
    id: string;
    scheduledDate: string;
    scheduledTimeSlot: string;
    scheduledStartAt?: Date | null;
    scheduledEndAt?: Date | null;
  }
): Promise<Map<string, number>> {
  const busyByExpert = new Map<string, number>();
  if (expertIds.length === 0) return busyByExpert;

  const timeWindow =
    booking.scheduledStartAt && booking.scheduledEndAt
      ? {
          scheduledStartAt: { lt: booking.scheduledEndAt },
          scheduledEndAt: { gt: booking.scheduledStartAt },
        }
      : {
          scheduledDate: booking.scheduledDate,
          scheduledTimeSlot: booking.scheduledTimeSlot,
        };

  const rows = await tx.booking.findMany({
    where: {
      id: { not: booking.id },
      status: { in: ACTIVE_JOB_STATUSES },
      ...timeWindow,
      OR: [
        { employeeId: { in: expertIds } },
        { helperEmployeeId: { in: expertIds } },
        { extraCrewEmployeeIds: { hasSome: expertIds } },
      ],
    },
    select: { employeeId: true, helperEmployeeId: true, extraCrewEmployeeIds: true },
  });

  const expertSet = new Set(expertIds);
  for (const row of rows) {
    if (row.employeeId && expertSet.has(row.employeeId)) {
      busyByExpert.set(row.employeeId, (busyByExpert.get(row.employeeId) ?? 0) + 1);
    }
    if (row.helperEmployeeId && expertSet.has(row.helperEmployeeId)) {
      busyByExpert.set(row.helperEmployeeId, (busyByExpert.get(row.helperEmployeeId) ?? 0) + 1);
    }
    for (const extraId of row.extraCrewEmployeeIds || []) {
      if (expertSet.has(extraId)) busyByExpert.set(extraId, (busyByExpert.get(extraId) ?? 0) + 1);
    }
  }
  return busyByExpert;
}

// ---------------------------------------------------------------------------
// Post-commit side effects (sockets never fire for a transaction that rolled back)
// ---------------------------------------------------------------------------

interface Effects {
  refreshBookingId?: string;
  reason?: string;
  offerToUserId?: string | null;
  extraUserIds?: Array<string | null | undefined>;
  /** Post-commit in-app + FCM pushes (never fire if the transaction rolled back). */
  pushNotices?: Array<{
    userIds: Array<string | null | undefined>;
    title: string;
    message: string;
    data?: Record<string, string>;
  }>;
}

/** Human-readable arrival promise for customer notifications (minutes → hours/date). */
export function formatEtaForCustomer(minutes: number): string {
  const eta = Math.max(1, Math.round(minutes));
  if (eta < 60) {
    return `in about ${eta} minute${eta === 1 ? '' : 's'}`;
  }
  if (eta < 24 * 60) {
    const hours = Math.max(1, Math.round(eta / 60));
    return `in about ${hours} hour${hours === 1 ? '' : 's'}`;
  }
  const arrival = new Date(Date.now() + eta * 60_000);
  const when = arrival.toLocaleDateString('en-IN', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    year: arrival.getFullYear() !== new Date().getFullYear() ? 'numeric' : undefined,
  });
  return `on ${when}`;
}

/**
 * Arms (or cancels) the precise in-process timer from the PERSISTED due time. The database is the source of
 * truth; this only reduces latency. If it is lost (restart), the sweeper picks the booking up.
 */
export async function syncDispatchTimer(bookingId: string): Promise<void> {
  try {
    const b = await prisma.booking.findUnique({
      where: { id: bookingId },
      select: { status: true, dispatchDueAt: true },
    });
    if (b && b.dispatchDueAt && (b.status === 'PENDING' || b.status === 'ASSIGNED')) {
      scheduleDispatch(bookingId, b.dispatchDueAt);
    } else {
      cancelDispatchTimer(bookingId);
    }
  } catch (err) {
    logger.warn({ err, bookingId }, 'Failed to sync dispatch timer (sweeper will cover it)');
  }
}

async function runEffects(effects: Effects): Promise<void> {
  for (const notice of effects.pushNotices ?? []) {
    void notifyUsers(notice.userIds, notice.title, notice.message, notice.data);
  }
  if (!effects.refreshBookingId) return;
  await syncDispatchTimer(effects.refreshBookingId);
  if (effects.offerToUserId) {
    emitUserEvent(
      'booking:assignment',
      { bookingId: effects.refreshBookingId, reason: effects.reason },
      [effects.offerToUserId]
    );
    void notifyUsers(
      [effects.offerToUserId],
      'New order assigned',
      'You have a new service request. Open ServFex to accept or reject it.',
      { bookingId: effects.refreshBookingId, type: 'booking:assignment' }
    );
  }
  await emitBookingRefresh(effects.refreshBookingId, {
    reason: effects.reason,
    extraUserIds: [effects.offerToUserId, ...(effects.extraUserIds ?? [])],
  });
}

async function notifyAdmins(tx: Tx, title: string, message: string): Promise<void> {
  const admins = await tx.user.findMany({
    where: { role: 'SUPER_ADMIN', status: 'ACTIVE', deletedAt: null },
    select: { id: true },
  });
  if (admins.length === 0) return;
  await tx.notification.createMany({
    data: admins.map((a) => ({ title, message, target: 'SPECIFIC_USER' as const, targetUserId: a.id })),
  });
}

async function recordHistory(
  tx: Tx,
  bookingId: string,
  oldStatus: BookingStatus | null,
  newStatus: BookingStatus,
  changedBy: string,
  changedByRole: 'CUSTOMER' | 'VENDOR' | 'EMPLOYEE' | 'SUPER_ADMIN',
  reason: string
): Promise<void> {
  await tx.bookingStatusHistory.create({
    data: { bookingId, oldStatus, newStatus, changedBy, changedByRole, reason },
  });
}

const BOOKING_FOR_DISPATCH = {
  id: true,
  bookingNumber: true,
  status: true,
  vendorId: true,
  employeeId: true,
  helperEmployeeId: true,
  extraCrewEmployeeIds: true,
  crewChoice: true,
  requiredProfessionals: true,
  expertPayout: true,
  totalAmount: true,
  scheduledDate: true,
  scheduledTimeSlot: true,
  scheduledStartAt: true,
  scheduledEndAt: true,
  dispatchDueAt: true,
  dispatchAttempts: true,
  assignmentMethod: true,
  assignmentStrategy: true,
  outOfRadiusDispatch: true,
  bookingSource: true,
  serviceId: true,
  packageId: true,
  serviceLatitude: true,
  serviceLongitude: true,
  address: { select: { latitude: true, longitude: true, city: true, addressLine1: true } },
  service: { select: { name: true, categoryId: true, subCategoryId: true } },
  customer: { select: { userId: true } },
  vendor: { select: { userId: true, companyName: true, warehouseName: true } },
} satisfies Prisma.BookingSelect;

export type DispatchBooking = Prisma.BookingGetPayload<{ select: typeof BOOKING_FOR_DISPATCH }>;

export async function readBookingForDispatch(tx: Tx, bookingId: string): Promise<DispatchBooking | null> {
  return tx.booking.findUnique({ where: { id: bookingId }, select: BOOKING_FOR_DISPATCH });
}

// ---------------------------------------------------------------------------
// Offering a booking to ONE expert (shared by manual + automatic assignment)
// ---------------------------------------------------------------------------

export interface OfferParams {
  booking: DispatchBooking;
  employee: { id: string; userId: string; userName: string };
  method: 'PROVIDER' | 'AUTO';
  assignedBy: string; // userId or 'SYSTEM'
  changedByRole: 'VENDOR' | 'SUPER_ADMIN';
  reason: string;
  now: Date;
  expertPayout?: Prisma.Decimal | null;
  dispatchNote?: string | null;
  /** Provider assign can skip the professional Accept step and land on ACCEPTED + Start. */
  autoAccept?: boolean;
  etaMinutes?: number | null;
}

/**
 * Must be called with the booking row already locked. The conditional updateMany is the second line of
 * defence: it only succeeds while the booking is still claimable, so even a bug elsewhere cannot make two
 * experts win the same booking. AUTO may only claim a booking that is still PENDING (it can never override
 * a provider's assignment); PROVIDER may also re-assign an ASSIGNED-but-not-yet-accepted booking.
 */
export async function offerToExpertInTx(tx: Tx, p: OfferParams): Promise<void> {
  const { booking, employee, now } = p;
  const confirmedEta =
    typeof p.etaMinutes === 'number' && Number.isFinite(p.etaMinutes)
      ? Math.max(1, Math.min(Math.round(p.etaMinutes), 43_200))
      : null;

  await lockEmployee(tx, employee.id);

  const leave = await findApprovedLeaveCoveringDate(employee.id, booking.scheduledDate);
  if (leave) {
    throw new DispatchError(
      'EXPERT_ON_LEAVE',
      `${employee.userName} is on leave from ${leave.startDateYmd} to ${leave.endDateYmd}`,
      409
    );
  }

  const clash = await countActiveJobsInSlot(tx, employee.id, {
    scheduledDate: booking.scheduledDate,
    scheduledTimeSlot: booking.scheduledTimeSlot,
    scheduledStartAt: booking.scheduledStartAt,
    scheduledEndAt: booking.scheduledEndAt,
    excludeBookingId: booking.id,
  });
  if (clash >= MAX_ACTIVE_JOBS_PER_EXPERT) {
    throw new DispatchError(
      'EXPERT_BUSY',
      `${employee.userName} already has a job overlapping this time`,
      409
    );
  }

  // Always land on ASSIGNED. Professional starts when ready (no Accept / no auto-accept).
  const nextStatus = 'ASSIGNED' as const;
  const required = booking.vendorId && booking.packageId
    ? Math.max(
        booking.requiredProfessionals || 1,
        await resolveRequiredProfessionals({ vendorId: booking.vendorId, packageId: booking.packageId })
      )
    : booking.requiredProfessionals || 1;
  const claimed = await tx.booking.updateMany({
    where: {
      id: booking.id,
      // Hub may auto-accept first (ACCEPTED); provider can still assign from there.
      status: p.method === 'AUTO' ? 'PENDING' : { in: ['PENDING', 'ACCEPTED', 'ASSIGNED'] },
    },
    data: {
      employeeId: employee.id,
      status: nextStatus,
      assignmentMethod: p.method,
      assignedAt: now,
      dispatchDueAt: null,
      locationSharingEnabled: true,
      ...(confirmedEta ? { etaMinutes: confirmedEta, etaConfirmedAt: now } : {}),
      requiredProfessionals: required,
      ...resetCrewChoiceFields(required),
      ...(booking.vendorId ? { vendorId: booking.vendorId } : {}),
      ...(p.expertPayout ? { expertPayout: toMoney(p.expertPayout) } : {}),
      ...(p.dispatchNote ? { notes: p.dispatchNote } : {}),
    },
  });
  if (claimed.count !== 1) {
    throw new DispatchError('ASSIGNMENT_CONFLICT', 'This booking was just assigned by someone else', 409);
  }

  if (required > 1 || booking.crewChoice) {
    await tx.bookingCrewMember.deleteMany({ where: { bookingId: booking.id } });
    await tx.bookingCrewMember.create({
      data: { bookingId: booking.id, employeeId: employee.id, role: 'LEAD', status: 'ASSIGNED' },
    });
  }

  // Invalidate any earlier outstanding offer (re-assignment) and record the new one.
  await tx.bookingAssignment.updateMany({
    where: { bookingId: booking.id, status: 'OFFERED' },
    data: { status: 'CANCELLED', respondedAt: now },
  });
  await tx.bookingAssignment.create({
    data: {
      bookingId: booking.id,
      employeeId: employee.id,
      method: p.method,
      status: 'OFFERED',
      assignedBy: p.assignedBy,
      reason: p.reason,
      offeredAt: now,
    },
  });
  await tx.employeeProfile.update({ where: { id: employee.id }, data: { lastAssignedAt: now } });
  await recordHistory(tx, booking.id, booking.status, nextStatus, p.assignedBy, p.changedByRole, p.reason);

  await notifyOffer(tx, p);
}

async function notifyOffer(tx: Tx, p: OfferParams): Promise<void> {
  const { booking, employee } = p;
  const hub = booking.vendor?.warehouseName || booking.vendor?.companyName || 'your hub';
  const etaLabel =
    typeof p.etaMinutes === 'number' && p.etaMinutes >= 60
      ? p.etaMinutes >= 1440
        ? ` Arrive in about ${Math.round(p.etaMinutes / 1440)} day(s).`
        : ` Arrive in about ${Math.round(p.etaMinutes / 60)} hour(s).`
      : '';

  await tx.notification.create({
    data: {
      title: `New Job Assignment #${booking.bookingNumber}`,
      message: `You have been assigned ${booking.service.name} from ${hub}.${etaLabel} Open the job and start when you are ready.`,
      target: 'SPECIFIC_USER',
      targetUserId: employee.userId,
    },
  });
  const slotLabel =
    booking.scheduledDate && booking.scheduledTimeSlot
      ? ` Slot: ${booking.scheduledDate} (${booking.scheduledTimeSlot}).`
      : '';
  await tx.notification.create({
    data: {
      title: `Working Professional assigned #${booking.bookingNumber}`,
      message: `${employee.userName} is assigned to your ${booking.service.name} booking.${slotLabel}${etaLabel} We'll keep you updated when they visit.`,
      target: 'SPECIFIC_USER',
      targetUserId: booking.customer.userId,
    },
  });
  if (p.method === 'AUTO' && booking.vendor?.userId) {
    await tx.notification.create({
      data: {
        title: `Auto-assigned #${booking.bookingNumber}`,
        message: `No expert was assigned within ${env.PROVIDER_RESPONSE_WINDOW_SECONDS}s, so ${employee.userName} was auto-assigned.`,
        target: 'SPECIFIC_USER',
        targetUserId: booking.vendor.userId,
      },
    });
  }
}

// ---------------------------------------------------------------------------
// Automatic assignment
// ---------------------------------------------------------------------------

type AutoAssignOutcome = 'ASSIGNED' | 'NO_EXPERT' | 'EXHAUSTED';

function bookingServicePoint(booking: DispatchBooking): { lat: number; lng: number } | null {
  const lat = booking.serviceLatitude ?? booking.address?.latitude ?? null;
  const lng = booking.serviceLongitude ?? booking.address?.longitude ?? null;
  return isValidCoordinate(lat, lng) ? { lat: lat as number, lng: lng as number } : null;
}

async function loadExpertCandidates(
  tx: Tx,
  booking: DispatchBooking
): Promise<{ candidates: ExpertCandidate[]; nameById: Map<string, string> }> {
  if (!booking.vendorId) {
    return { candidates: [], nameById: new Map() };
  }

  // Auto-assign only catalog-tagged pros for this booking's category/sub/package.
  const catalogEligibleIds = booking.service?.categoryId
    ? await findEligibleEmployeeIds({
        vendorId: booking.vendorId,
        categoryId: booking.service.categoryId,
        subCategoryId: booking.service.subCategoryId,
        packageId: booking.packageId,
      })
    : [];
  if (booking.service?.categoryId && catalogEligibleIds.length === 0) {
    return { candidates: [], nameById: new Map() };
  }
  const catalogSet =
    booking.service?.categoryId != null ? new Set(catalogEligibleIds) : null;

  const experts = await tx.employeeProfile.findMany({
    where: {
      vendorId: booking.vendorId,
      ...(isTestingWorkflowEnabled() ? { expertKind: 'SERVICE_PROFESSIONAL' } : {}),
      ...(catalogSet ? { id: { in: [...catalogSet] } } : {}),
    },
    select: {
      id: true,
      userId: true,
      isAvailable: true,
      acceptingRequests: true,
      hubCheckedInAt: true,
      bomUnavailableAt: true,
      lastAssignedAt: true,
      completedJobs: true,
      expertKind: true,
      user: { select: { name: true, status: true, deletedAt: true } },
      vendor: { select: { isActive: true } },
    },
  });

  const onLeave = await employeeIdsOnApprovedLeave(experts.map((e) => e.id), booking.scheduledDate);
  const assignableExperts = experts.filter((e) => !e.bomUnavailableAt && !onLeave.has(e.id));
  const expertIds = assignableExperts.map((e) => e.id);
  const [busyByExpert, previous] = await Promise.all([
    loadBusyByExpert(tx, expertIds, booking),
    tx.bookingAssignment.findMany({
      where: { bookingId: booking.id, status: { in: ['REJECTED', 'EXPIRED'] } },
      select: { employeeId: true },
    }),
  ]);
  const excluded = new Set(previous.map((a) => a.employeeId));

  const candidates: ExpertCandidate[] = assignableExperts.map((e) => ({
    id: e.id,
    userId: e.userId,
    isAvailable: e.isAvailable,
    acceptingRequests: e.acceptingRequests,
    hubCheckedIn: Boolean(e.hubCheckedInAt),
    vendorActive: e.vendor?.isActive !== false,
    userActive: e.user.status === 'ACTIVE' && e.user.deletedAt === null,
    lastAssignedAt: e.lastAssignedAt,
    completedJobs: e.completedJobs,
    activeJobs: busyByExpert.get(e.id) ?? 0,
    excludedForBooking: excluded.has(e.id),
  }));

  return { candidates, nameById: new Map(experts.map((e) => [e.id, e.user.name])) };
}

async function loadNearbyScoredExperts(
  tx: Tx,
  booking: DispatchBooking
): Promise<{ ranked: ScoredExpertCandidate[]; nameById: Map<string, string> }> {
  const point = bookingServicePoint(booking);
  const maxKm = env.OUT_OF_RADIUS_MAX_DISTANCE_KM;
  const vendors = await tx.vendorProfile.findMany({
    where: { isActive: true, kycStatus: { not: 'REJECTED' } },
    select: {
      id: true,
      isActive: true,
      latitude: true,
      longitude: true,
      vendorServices: { where: { isActive: true }, select: { serviceId: true } },
      employees: {
        where: {
          expertKind: 'SERVICE_PROFESSIONAL',
        },
        select: {
          id: true,
          userId: true,
          isAvailable: true,
          acceptingRequests: true,
          hubCheckedInAt: true,
          bomUnavailableAt: true,
          lastAssignedAt: true,
          completedJobs: true,
          lastLatitude: true,
          lastLongitude: true,
          lastLocationAt: true,
          user: { select: { name: true, status: true, deletedAt: true } },
        },
      },
    },
  });

  const expertIds = vendors.flatMap((v) =>
    v.employees.filter((e) => !e.bomUnavailableAt).map((e) => e.id)
  );
  const [busyByExpert, previous] = await Promise.all([
    loadBusyByExpert(tx, expertIds, booking),
    tx.bookingAssignment.findMany({
      where: { bookingId: booking.id, status: { in: ['REJECTED', 'EXPIRED'] } },
      select: { employeeId: true },
    }),
  ]);
  const excluded = new Set(previous.map((a) => a.employeeId));
  const onLeave = await employeeIdsOnApprovedLeave(expertIds, booking.scheduledDate);
  const nameById = new Map<string, string>();
  const scoredInput: Array<Omit<ScoredExpertCandidate, 'score' | 'etaMinutes'> & { etaMinutes?: number | null }> = [];

  for (const vendor of vendors) {
    const offersService =
      vendor.vendorServices.length === 0 || vendor.vendorServices.some((vs) => vs.serviceId === booking.serviceId);
    if (!offersService) continue;
    for (const expert of vendor.employees) {
      if (expert.bomUnavailableAt || onLeave.has(expert.id)) continue;
      nameById.set(expert.id, expert.user.name);
      const originLat = expert.lastLatitude ?? vendor.latitude;
      const originLng = expert.lastLongitude ?? vendor.longitude;
      const distanceKm =
        point && isValidCoordinate(originLat, originLng)
          ? haversineKm(point.lat, point.lng, originLat as number, originLng as number)
          : null;
      if (distanceKm != null && distanceKm > maxKm) continue;
      scoredInput.push({
        id: expert.id,
        userId: expert.userId,
        vendorId: vendor.id,
        isAvailable: expert.isAvailable,
        acceptingRequests: expert.acceptingRequests,
        hubCheckedIn: Boolean(expert.hubCheckedInAt),
        vendorActive: vendor.isActive,
        userActive: expert.user.status === 'ACTIVE' && expert.user.deletedAt === null,
        lastAssignedAt: expert.lastAssignedAt,
        completedJobs: expert.completedJobs,
        activeJobs: busyByExpert.get(expert.id) ?? 0,
        excludedForBooking: excluded.has(expert.id),
        offersService,
        distanceKm,
      });
    }
  }

  return {
    ranked: rankExpertsByScore(scoredInput, {
      maxDistanceKm: maxKm,
      speedKmh: env.AVG_TRAVEL_SPEED_KMH,
    }),
    nameById,
  };
}

async function resolvePayoutDecimalForBooking(
  booking: Pick<DispatchBooking, 'vendorId' | 'packageId' | 'totalAmount' | 'expertPayout'>
): Promise<Prisma.Decimal | null> {
  if (booking.expertPayout != null && asDecimal(booking.expertPayout).gt(0)) {
    return new Prisma.Decimal(toMoney(booking.expertPayout));
  }
  const { resolveExpertPayoutMoney } = await import('./vendor-expert-share.service');
  const money = await resolveExpertPayoutMoney(
    booking.vendorId,
    booking.packageId,
    booking.totalAmount
  );
  return money ? new Prisma.Decimal(money) : null;
}

async function offerAutoPick(
  tx: Tx,
  booking: DispatchBooking,
  pick: { id: string; userId: string },
  nameById: Map<string, string>,
  now: Date,
  reason: string
): Promise<boolean> {
  if (requiresPresentPros(booking.scheduledDate, now)) {
    const row = await tx.employeeProfile.findUnique({ where: { id: pick.id }, select: { hubCheckedInAt: true } });
    if (!isPresentToday(row?.hubCheckedInAt, now)) return false;
  }
  try {
    const expertPayout = await resolvePayoutDecimalForBooking(booking);
    await offerToExpertInTx(tx, {
      booking,
      employee: { id: pick.id, userId: pick.userId, userName: nameById.get(pick.id) ?? 'Expert' },
      method: 'AUTO',
      assignedBy: 'SYSTEM',
      changedByRole: 'SUPER_ADMIN',
      reason,
      now,
      expertPayout,
    });
    await tx.booking.update({
      where: { id: booking.id },
      data: { dispatchAttempts: 0 },
    });
    return true;
  } catch (err) {
    if (err instanceof DispatchError && (err.code === 'EXPERT_BUSY' || err.code === 'EXPERT_ON_LEAVE' || err.code === 'ASSIGNMENT_CONFLICT')) {
      return false;
    }
    throw err;
  }
}

async function autoAssignInTx(tx: Tx, booking: DispatchBooking, now: Date): Promise<AutoAssignOutcome> {
  const windowReason = `Auto-assigned after ${env.PROVIDER_RESPONSE_WINDOW_SECONDS}s without provider action`;
  const nearbyReason = booking.outOfRadiusDispatch
    ? 'Auto-assigned nearest eligible professional (customer outside vendor service radius)'
    : 'Auto-assigned nearest eligible professional after hub pool was empty';

  if (booking.vendorId && !booking.outOfRadiusDispatch) {
    const { candidates, nameById } = await loadExpertCandidates(tx, booking);
    for (const pick of rankEligibleExperts(candidates)) {
      const won = await offerAutoPick(tx, booking, pick, nameById, now, windowReason);
      if (won) return 'ASSIGNED';
    }
  }

  const { ranked, nameById } = await loadNearbyScoredExperts(tx, booking);
  for (const pick of ranked) {
    const won = await offerAutoPick(
      tx,
      { ...booking, vendorId: booking.vendorId || pick.vendorId },
      pick,
      nameById,
      now,
      nearbyReason
    );
    if (won) {
      if (!booking.vendorId) {
        await tx.booking.update({
          where: { id: booking.id },
          data: { vendorId: pick.vendorId, outOfRadiusDispatch: true, assignmentStrategy: 'NEAREST_EXPERT' },
        });
      }
      return 'ASSIGNED';
    }
  }

  return booking.dispatchAttempts + 1 >= MAX_AUTO_ASSIGN_ATTEMPTS ? 'EXHAUSTED' : 'NO_EXPERT';
}

async function handleNoExpertInTx(
  tx: Tx,
  booking: DispatchBooking,
  now: Date,
  outcome: AutoAssignOutcome
): Promise<void> {
  const attempts = booking.dispatchAttempts + 1;
  const exhausted = outcome === 'EXHAUSTED';

  await tx.booking.update({
    where: { id: booking.id },
    data: {
      status: 'PENDING',
      dispatchAttempts: attempts,
      // Exhausted bookings stop being polled and wait for the admin desk.
      dispatchDueAt: exhausted ? null : addSeconds(now, env.AUTO_ASSIGN_RETRY_SECONDS),
    },
  });

  if (attempts === 1) {
    // First failure only, so repeated retries / duplicate events never spam anyone.
    await tx.notification.create({
      data: {
        title: `Finding an expert #${booking.bookingNumber}`,
        message: 'All experts nearby are busy right now. We are still looking and will assign one as soon as possible.',
        target: 'SPECIFIC_USER',
        targetUserId: booking.customer.userId,
      },
    });
    if (booking.vendor?.userId) {
      await tx.notification.create({
        data: {
          title: `No expert available #${booking.bookingNumber}`,
          message: `No eligible expert in your hub is free for ${booking.service.name} (${booking.scheduledDate}, ${booking.scheduledTimeSlot}). Free up an expert or assign manually.`,
          target: 'SPECIFIC_USER',
          targetUserId: booking.vendor.userId,
        },
      });
    }
  }

  if (attempts === ESCALATE_AFTER_ATTEMPTS || exhausted) {
    await notifyAdmins(
      tx,
      `Escalation: unassigned booking #${booking.bookingNumber}`,
      exhausted
        ? `Auto-assignment gave up after ${attempts} attempts. Manual intervention required.`
        : `No expert has been available for ${attempts} attempts. Please intervene.`
    );
  }
}

// ---------------------------------------------------------------------------
// Idempotent dispatch tick (the ONLY entry point used by the timer and the sweeper)
// ---------------------------------------------------------------------------

export type DispatchResult =
  | 'SKIPPED_NOT_FOUND'
  | 'SKIPPED_LOCKED'
  | 'SKIPPED_NOT_DUE'
  | 'SKIPPED_STATE_CHANGED'
  | 'SKIPPED_TESTING_WORKFLOW'
  | 'SKIPPED_DIRECT_ASSIGNMENT'
  | 'AUTO_ASSIGNED'
  | 'NO_EXPERT'
  | 'OFFER_EXPIRED';

/**
 * Re-checks everything on the server under a row lock, so it is safe to call any number of times,
 * concurrently, from any process, after a restart, or for a booking that was already handled:
 *  - PENDING + due            -> try auto-assignment (provider did nothing within the window)
 *  - ASSIGNED + offer expired -> expire the offer and immediately try the next expert
 *  - anything else            -> no-op (provider/expert already progressed it, or it was cancelled)
 */
export async function processBookingDispatch(
  bookingId: string,
  clock: () => Date = () => new Date()
): Promise<DispatchResult> {
  let result: DispatchResult = 'SKIPPED_STATE_CHANGED';
  const effects: Effects = {};

  await prisma.$transaction(async (tx) => {
    const locked = await lockBooking(tx, bookingId, true);
    if (!locked) {
      const exists = await tx.booking.count({ where: { id: bookingId } });
      result = exists ? 'SKIPPED_LOCKED' : 'SKIPPED_NOT_FOUND';
      return;
    }

    const now = clock();
    const booking = await readBookingForDispatch(tx, bookingId);
    if (!booking) {
      result = 'SKIPPED_NOT_FOUND';
      return;
    }
    if (!booking.dispatchDueAt || booking.dispatchDueAt.getTime() > now.getTime()) {
      result = 'SKIPPED_NOT_DUE';
      return;
    }
    if (
      booking.assignmentStrategy === 'DIRECT_EXPERT' ||
      booking.assignmentStrategy === 'VENDOR_WINDOW' ||
      usesDirectExpertAssignment(booking.bookingSource) ||
      !usesCustomerAssignmentWorkflow(booking.bookingSource)
    ) {
      // Desk/hub jobs are not offer-rotated — but unassigned PENDING orphans must be healed
      // (claim was swallowed historically; expert reject also clears employee).
      if (
        booking.status === 'PENDING' &&
        !booking.employeeId &&
        booking.vendorId &&
        booking.scheduledStartAt &&
        booking.scheduledEndAt &&
        booking.service?.categoryId
      ) {
        try {
          const { resolveRequiredProfessionals } = await import('./tag.eligibility');
          const { claimFreeCrewOrThrow, writeCrewAssignmentInTx } = await import('./crew.assign');
          const required = await resolveRequiredProfessionals({
            vendorId: booking.vendorId,
            packageId: booking.packageId,
          });
          const ids = await claimFreeCrewOrThrow({
            tx,
            vendorId: booking.vendorId,
            categoryId: booking.service.categoryId,
            subCategoryId: booking.service.subCategoryId,
            packageId: booking.packageId,
            startAt: booking.scheduledStartAt,
            endAt: booking.scheduledEndAt,
            required,
            preferCheckedIn: false,
            excludeBookingId: bookingId,
          });
          if (ids.length > 0) {
            await writeCrewAssignmentInTx(tx, {
              bookingId,
              employeeIds: ids,
              assignedBy: 'SYSTEM',
              oldStatus: 'PENDING',
            });
            await tx.booking.updateMany({
              where: { id: bookingId },
              data: { dispatchDueAt: null, providerDeadlineAt: null },
            });
            const assigned = await tx.booking.findUnique({
              where: { id: bookingId },
              select: { employee: { select: { userId: true } } },
            });
            effects.offerToUserId = assigned?.employee?.userId ?? null;
            effects.reason = 'EXPERT_AUTO_ASSIGNED';
            effects.refreshBookingId = bookingId;
            result = 'AUTO_ASSIGNED';
            return;
          }
        } catch (claimErr: any) {
          if (claimErr?.code !== 'SLOT_TAKEN') throw claimErr;
          logger.warn(
            { bookingId, source: booking.bookingSource },
            'Unassigned desk PENDING — no free tagged pro to claim'
          );
        }
      }
      await tx.booking.updateMany({
        where: { id: bookingId },
        data: { dispatchDueAt: null, providerDeadlineAt: null },
      });
      logger.info({ bookingId, source: booking.bookingSource, strategy: booking.assignmentStrategy }, 'Auto-dispatch skipped for hub/manual assignment booking');
      result = 'SKIPPED_DIRECT_ASSIGNMENT';
      return;
    }
    if (isTestingWorkflowEnabled() && booking.bookingSource === 'SALES_MANAGER') {
      await tx.booking.updateMany({
        where: { id: bookingId, bookingSource: 'SALES_MANAGER' },
        data: { dispatchDueAt: null },
      });
      logger.info({ bookingId }, 'Auto-dispatch skipped for Sales Manager booking (Provider assigns)');
      result = 'SKIPPED_TESTING_WORKFLOW';
      return;
    }
    if (booking.status !== 'PENDING' && booking.status !== 'ASSIGNED') {
      result = 'SKIPPED_STATE_CHANGED';
      return;
    }

    let working: DispatchBooking = booking;
    let expired = false;

    if (booking.status === 'ASSIGNED') {
      // Offer expired without a response: free the expert and continue with the rest of the pool.
      await tx.bookingAssignment.updateMany({
        where: { bookingId, status: 'OFFERED' },
        data: { status: 'EXPIRED', respondedAt: now },
      });
      await tx.booking.update({
        where: { id: bookingId },
        data: { status: 'PENDING', employeeId: null, assignmentMethod: null, dispatchDueAt: now },
      });
      await recordHistory(
        tx, bookingId, 'ASSIGNED', 'PENDING', 'SYSTEM', 'SUPER_ADMIN',
        'Expert did not respond in time; offer expired'
      );
      effects.extraUserIds = [booking.vendor?.userId];
      expired = true;
      working = { ...booking, status: 'PENDING', employeeId: null, assignmentMethod: null };
    }

    const outcome = await autoAssignInTx(tx, working, now);
    if (outcome === 'ASSIGNED') {
      const assigned = await tx.booking.findUnique({
        where: { id: bookingId },
        select: { employee: { select: { userId: true } } },
      });
      effects.offerToUserId = assigned?.employee?.userId ?? null;
      effects.reason = 'EXPERT_AUTO_ASSIGNED';
      result = 'AUTO_ASSIGNED';
    } else {
      await handleNoExpertInTx(tx, working, now, outcome);
      effects.reason = 'NO_EXPERT_AVAILABLE';
      result = expired ? 'OFFER_EXPIRED' : 'NO_EXPERT';
    }
    effects.refreshBookingId = bookingId;
  }, TX_OPTIONS);

  await runEffects(effects);
  return result;
}

// ---------------------------------------------------------------------------
// Provider (manual) assignment
// ---------------------------------------------------------------------------

export interface ManualAssignInput {
  bookingId: string;
  vendorId: string;
  vendorUserId: string;
  employeeIdOrUserId: string;
  expertPayout?: number | null;
  note?: string | null;
  /** Arrival promise set by the provider (hours/days → minutes). Auto-accepts the expert. */
  etaMinutes?: number | null;
}

/**
 * Provider picks a specific expert from ITS OWN hub. Loses cleanly (409 ASSIGNMENT_CONFLICT) when the
 * auto-assign worker got there first. Sets arrival ETA (hours/days) but leaves the job ASSIGNED —
 * the professional starts when ready (no Accept step).
 */
export async function assignExpertManually(input: ManualAssignInput) {
  const now = new Date();
  const effects: Effects = { refreshBookingId: input.bookingId, reason: 'EXPERT_ASSIGNED' };
  // Provider UI must send ETA; desk/immediate assigns default to 2 hours.
  const confirmedEta =
    typeof input.etaMinutes === 'number' && Number.isFinite(input.etaMinutes)
      ? Math.max(60, Math.min(Math.round(input.etaMinutes), 43_200))
      : 120;

  const updated = await prisma.$transaction(async (tx) => {
    await lockBooking(tx, input.bookingId);
    const booking = await readBookingForDispatch(tx, input.bookingId);
    if (!booking || booking.vendorId !== input.vendorId) {
      throw new DispatchError('NOT_FOUND', 'Order not found', 404);
    }
    if (booking.status !== 'PENDING' && booking.status !== 'ACCEPTED' && booking.status !== 'ASSIGNED') {
      throw new DispatchError(
        'ASSIGNMENT_CONFLICT',
        `Booking is already ${booking.status} and can no longer be assigned`,
        409
      );
    }

    const employee = await tx.employeeProfile.findFirst({
      where: {
        vendorId: input.vendorId,
        OR: [{ id: input.employeeIdOrUserId }, { userId: input.employeeIdOrUserId }],
      },
      include: { user: { select: { name: true, status: true, deletedAt: true } } },
    });
    if (!employee) {
      throw new DispatchError('EXPERT_NOT_IN_WAREHOUSE', 'Expert does not belong to your hub', 400);
    }
    if (isTestingWorkflowEnabled() && employee.expertKind === 'SALES_MANAGER') {
      throw new DispatchError(
        'EXPERT_NOT_ELIGIBLE',
        `${employee.user.name} is a Sales Manager and cannot be assigned a service job`,
        400
      );
    }
    if (!isExpertAssignableNow(employee)) {
      throw new DispatchError(
        'EXPERT_OFFLINE',
        `${employee.user.name} cannot be assigned this order right now.`,
        409
      );
    }

    // Catalog gate: only pros BOM tagged for this category / sub / package.
    if (booking.service?.categoryId) {
      const eligible = await isEmployeeEligibleForCatalog({
        employeeId: employee.id,
        vendorId: input.vendorId,
        categoryId: booking.service.categoryId,
        subCategoryId: booking.service.subCategoryId,
        packageId: booking.packageId,
      });
      if (!eligible) {
        throw new DispatchError(
          'EXPERT_NOT_ELIGIBLE',
          `${employee.user.name} is not assigned to this service category or package`,
          400
        );
      }
    }

    const note = (input.note || '').trim();
    const explicitPayout =
      input.expertPayout != null && Number(input.expertPayout) > 0
        ? new Prisma.Decimal(Number(input.expertPayout).toFixed(2))
        : null;
    const expertPayout = explicitPayout ?? (await resolvePayoutDecimalForBooking(booking));
    await offerToExpertInTx(tx, {
      booking,
      employee: { id: employee.id, userId: employee.userId, userName: employee.user.name },
      method: 'PROVIDER',
      assignedBy: input.vendorUserId,
      changedByRole: 'VENDOR',
      reason: note || `Assigned ${employee.user.name} by provider`,
      now,
      expertPayout,
      dispatchNote: note ? `[Dispatch Note]: ${note}` : null,
      autoAccept: false,
      etaMinutes: confirmedEta,
    });

    effects.offerToUserId = employee.userId;
    return tx.booking.findUnique({
      where: { id: input.bookingId },
      include: {
        employee: { include: { user: { select: { name: true, phone: true } } } },
        service: true,
        customer: { include: { user: true } },
      },
    });
  }, TX_OPTIONS);

  await runEffects(effects);
  return updated;
}

// ---------------------------------------------------------------------------
// Expert acceptance
// ---------------------------------------------------------------------------

async function loadExpertContext(tx: Tx, userId: string) {
  const profile = await tx.employeeProfile.findUnique({
    where: { userId },
    include: {
      user: { select: { name: true } },
      vendor: { select: { id: true, upiId: true, companyName: true } },
    },
  });
  if (!profile) throw new DispatchError('FORBIDDEN', 'Only experts can respond to assignments', 403);
  if (isTestingWorkflowEnabled() && profile.expertKind === 'SALES_MANAGER') {
    throw new DispatchError('FORBIDDEN', 'Sales Managers cannot accept or complete service jobs', 403);
  }
  return profile;
}

function assertExpertCanStartOrders(expert: {
  hubCheckedInAt: Date | null;
  forceCheckInEvidenceRequiredAt: Date | null;
  bomCheckoutUnlockedAt: Date | null;
}) {
  if (!expert.hubCheckedInAt) {
    throw new DispatchError('HUB_CHECKIN_REQUIRED', 'Check in at the hub before starting an order.', 409);
  }
  if (expert.forceCheckInEvidenceRequiredAt) {
    throw new DispatchError(
      'CHECKIN_EVIDENCE_REQUIRED',
      'Take a selfie and equipment photos after the BOM force check-in before starting any order.',
      409
    );
  }
  if (expert.bomCheckoutUnlockedAt) {
    throw new DispatchError(
      'CHECKOUT_EVIDENCE_REQUIRED',
      'Complete check-out selfie and equipment photos before starting another order.',
      409
    );
  }
}

/**
 * Only the CURRENTLY assigned expert may accept, only while the booking is ASSIGNED. A stale offer
 * (re-assigned, expired, cancelled) is refused with 409 instead of silently succeeding.
 * Repeating the call after success is idempotent (returns success, no duplicate events).
 */
export async function acceptAssignment(
  userId: string,
  bookingId: string,
  etaMinutes?: number | null,
  helper?: AcceptHelperInput | null
) {
  const now = new Date();
  const effects: Effects = { refreshBookingId: bookingId, reason: 'EXPERT_ACCEPTED' };
  const confirmedEta =
    typeof etaMinutes === 'number' && Number.isFinite(etaMinutes)
      ? Math.max(1, Math.min(Math.round(etaMinutes), 43_200)) // max 30 days
      : null;

  const result = await prisma.$transaction(async (tx) => {
    const expert = await loadExpertContext(tx, userId);
    assertExpertCanStartOrders(expert);
    await lockBooking(tx, bookingId);
    const booking = await readBookingForDispatch(tx, bookingId);
    if (!booking) throw new DispatchError('NOT_FOUND', 'Order not found', 404);

    if (booking.status === 'ACCEPTED' && booking.employeeId === expert.id) {
      return { alreadyAccepted: true as const, customerUserId: null as string | null, eta: null as number | null, serviceName: '', expertName: '', bookingNumber: '', teammateName: null as string | null };
    }

    // Provider-assigned offer OR unassigned customer/hub job the professional can claim + accept.
    const isAssignedOffer = booking.status === 'ASSIGNED' && booking.employeeId === expert.id;
    const isUnassignedHubClaim =
      booking.status === 'PENDING' &&
      !booking.employeeId &&
      Boolean(booking.vendorId) &&
      booking.vendorId === expert.vendorId;

    if (!isAssignedOffer && !isUnassignedHubClaim) {
      if (booking.employeeId && booking.employeeId !== expert.id) {
        throw new DispatchError(
          'NOT_ASSIGNED_TO_YOU',
          'This booking is not assigned to you (it may have been reassigned or taken).',
          409
        );
      }
      throw new DispatchError(
        'BOOKING_NOT_ACCEPTABLE',
        `Booking is ${booking.status} and cannot be accepted`,
        409
      );
    }

    if (isUnassignedHubClaim) {
      const expertRow = await tx.employeeProfile.findUnique({
        where: { id: expert.id },
        include: { user: { select: { name: true, status: true, deletedAt: true } } },
      });
      if (!expertRow || !isExpertAssignableNow(expertRow)) {
        throw new DispatchError(
          'EXPERT_OFFLINE',
          'You cannot accept this order right now.',
          409
        );
      }
      if (booking.service?.categoryId && booking.vendorId) {
        const eligible = await isEmployeeEligibleForCatalog({
          employeeId: expert.id,
          vendorId: booking.vendorId,
          categoryId: booking.service.categoryId,
          subCategoryId: booking.service.subCategoryId,
          packageId: booking.packageId,
        });
        if (!eligible) {
          throw new DispatchError(
            'EXPERT_NOT_ELIGIBLE',
            'You are not assigned to this service category or package',
            400
          );
        }
      }
      const clash = await countActiveJobsInSlot(tx, expert.id, {
        scheduledDate: booking.scheduledDate,
        scheduledTimeSlot: booking.scheduledTimeSlot,
        scheduledStartAt: booking.scheduledStartAt,
        scheduledEndAt: booking.scheduledEndAt,
        excludeBookingId: booking.id,
      });
      if (clash >= MAX_ACTIVE_JOBS_PER_EXPERT) {
        throw new DispatchError('EXPERT_BUSY', 'You already have a job overlapping this time', 409);
      }
    }

    let helperTag: {
      helperEmployeeId: string;
      helperUserId: string;
      helperName: string;
      helperPayoutAmount: string;
      leadPayoutAmount: string;
    } | null = null;

    if (helper?.helperEmployeeId && booking.crewChoice) {
      throw new DispatchError('CREW_CHOICE_REQUIRED', 'Choose your team from the job screen.', 409);
    }
    if (helper?.helperEmployeeId) {
      if (helper.helperEmployeeId === expert.id) {
        throw new DispatchError('INVALID_TEAMMATE', 'You cannot tag yourself as the teammate', 400);
      }
      const teammate = await tx.employeeProfile.findUnique({
        where: { id: helper.helperEmployeeId },
        include: { user: { select: { id: true, name: true, status: true, deletedAt: true } } },
      });
      if (!teammate || teammate.vendorId !== expert.vendorId) {
        throw new DispatchError('INVALID_TEAMMATE', 'Teammate must belong to the same partner hub', 400);
      }
      if (isTestingWorkflowEnabled() && teammate.expertKind === 'SALES_MANAGER') {
        throw new DispatchError('INVALID_TEAMMATE', 'A Sales Manager cannot be tagged as a teammate', 400);
      }
      if (!isExpertAssignableNow(teammate)) {
        throw new DispatchError(
          'TEAMMATE_UNAVAILABLE',
          `${teammate.user.name} is currently unavailable`,
          409
        );
      }
      await lockEmployee(tx, teammate.id);
      const clash = await countActiveJobsInSlot(tx, teammate.id, {
        scheduledDate: booking.scheduledDate,
        scheduledTimeSlot: booking.scheduledTimeSlot,
        scheduledStartAt: booking.scheduledStartAt,
        scheduledEndAt: booking.scheduledEndAt,
        excludeBookingId: booking.id,
      });
      if (clash >= MAX_ACTIVE_JOBS_PER_EXPERT) {
        throw new DispatchError(
          'EXPERT_BUSY',
          `${teammate.user.name} already has a job overlapping this time`,
          409
        );
      }
      const pool = booking.expertPayout || booking.totalAmount;
      const split = resolveTeammateSplit(pool, helper.helperPayoutAmount, helper.leadPayoutAmount);
      helperTag = {
        helperEmployeeId: teammate.id,
        helperUserId: teammate.userId,
        helperName: teammate.user.name,
        helperPayoutAmount: split.helper,
        leadPayoutAmount: split.lead,
      };
    }

    const flipped = await tx.booking.updateMany({
      where: isAssignedOffer
        ? { id: bookingId, status: 'ASSIGNED', employeeId: expert.id }
        : { id: bookingId, status: 'PENDING', employeeId: null, vendorId: expert.vendorId },
      data: {
        status: 'ACCEPTED',
        employeeId: expert.id,
        acceptedAt: now,
        ...(isUnassignedHubClaim
          ? { assignedAt: now, assignmentMethod: 'PROVIDER' as const }
          : {}),
        dispatchDueAt: null,
        dispatchAttempts: 0,
        locationSharingEnabled: true,
        ...(confirmedEta ? { etaMinutes: confirmedEta, etaConfirmedAt: now } : {}),
        ...(helperTag
          ? {
              helperEmployeeId: helperTag.helperEmployeeId,
              helperPayoutAmount: helperTag.helperPayoutAmount,
              leadPayoutAmount: helperTag.leadPayoutAmount,
              helperTaggedAt: now,
            }
          : booking.crewChoice ? {} : CLEAR_HELPER_FIELDS),
      },
    });
    if (flipped.count !== 1) {
      throw new DispatchError('ASSIGNMENT_CONFLICT', 'Assignment changed while accepting. Please refresh.', 409);
    }

    if (isUnassignedHubClaim) {
      await tx.bookingAssignment.create({
        data: {
          bookingId,
          employeeId: expert.id,
          method: 'PROVIDER',
          status: 'ACCEPTED',
          assignedBy: userId,
          reason: 'Professional self-accepted customer hub order',
          offeredAt: now,
          respondedAt: now,
        },
      });
      await tx.employeeProfile.update({ where: { id: expert.id }, data: { lastAssignedAt: now } });
    } else {
      await tx.bookingAssignment.updateMany({
        where: { bookingId, employeeId: expert.id, status: 'OFFERED' },
        data: { status: 'ACCEPTED', respondedAt: now },
      });
    }

    const teammateHistory = helperTag
      ? ` with teammate ${helperTag.helperName} (split ₹${helperTag.leadPayoutAmount} / ₹${helperTag.helperPayoutAmount})`
      : '';
    await recordHistory(
      tx,
      bookingId,
      booking.status,
      'ACCEPTED',
      userId,
      'EMPLOYEE',
      `Order accepted by ${expert.user.name}${teammateHistory}`
    );

    if (helperTag) {
      effects.extraUserIds = [helperTag.helperUserId];
    }

    return {
      alreadyAccepted: false as const,
      customerUserId: booking.customer.userId,
      vendorUserId: booking.vendor?.userId ?? null,
      eta: confirmedEta,
      serviceName: booking.service.name,
      expertName: expert.user.name,
      bookingNumber: booking.bookingNumber,
      teammateName: helperTag?.helperName ?? null,
      helperUserId: helperTag?.helperUserId ?? null,
      helperPayout: helperTag?.helperPayoutAmount ?? null,
      leadPayout: helperTag?.leadPayoutAmount ?? null,
    };
  }, TX_OPTIONS);

  if (result.alreadyAccepted) {
    effects.refreshBookingId = undefined;
  } else {
    const etaPhrase = result.eta
      ? ` They will arrive ${formatEtaForCustomer(result.eta)}.`
      : ' They will share live arrival updates in the app.';
    const teammateCustomerText = result.teammateName
      ? ` They are bringing teammate ${result.teammateName}.`
      : '';
    effects.pushNotices = [
      {
        userIds: [result.customerUserId],
        title: 'Professional accepted your booking',
        message: `${result.expertName} accepted your ${result.serviceName} booking.${etaPhrase}${teammateCustomerText}`,
        data: {
          bookingId,
          type: 'booking:accepted',
          ...(result.eta ? { etaMinutes: String(result.eta) } : {}),
        },
      },
    ];
    if (result.vendorUserId) {
      const vendorTeammateText = result.teammateName
        ? ` Teammate ${result.teammateName} is tagged. Split: lead ₹${result.leadPayout} / teammate ₹${result.helperPayout}.`
        : '';
      effects.pushNotices.push({
        userIds: [result.vendorUserId],
        title: `Job Accepted #${result.bookingNumber}`,
        message: `Expert ${result.expertName} has accepted order #${result.bookingNumber} (${result.serviceName}).${vendorTeammateText}`,
        data: { bookingId, type: 'booking:accepted' },
      });
    }
    if (result.helperUserId && result.teammateName) {
      effects.pushNotices.push({
        userIds: [result.helperUserId],
        title: `Tagged as teammate #${result.bookingNumber}`,
        message: `${result.expertName} tagged you on ${result.serviceName}. Your agreed share is ₹${result.helperPayout}. Job control stays with ${result.expertName}.`,
        data: { bookingId, type: 'booking:teammate' },
      });
    }
  }
  void runEffects(effects);
  cancelDispatchTimer(bookingId);
  return result;
}

// ---------------------------------------------------------------------------
// Expert rejection
// ---------------------------------------------------------------------------

/**
 * Expert declines the offer. The booking returns to the pool and is re-dispatched immediately
 * (excluding the rejecting expert). Repeating the call is idempotent.
 */
export async function rejectAssignment(userId: string, bookingId: string, reason?: string | null) {
  const now = new Date();
  const effects: Effects = { refreshBookingId: bookingId, reason: 'EXPERT_REJECTED' };

  const outcome = await prisma.$transaction(async (tx) => {
    const expert = await loadExpertContext(tx, userId);
    await lockBooking(tx, bookingId);
    const booking = await readBookingForDispatch(tx, bookingId);
    if (!booking) throw new DispatchError('NOT_FOUND', 'Order not found', 404);

    if (booking.employeeId !== expert.id) {
      // Already released (earlier call, expiry or reassignment): nothing to do, nothing leaked.
      return { released: false };
    }
    if (booking.status !== 'ASSIGNED') {
      throw new DispatchError(
        'BOOKING_NOT_REJECTABLE',
        `Booking is already ${booking.status}. Ask your provider to unassign you.`,
        409
      );
    }

    await tx.bookingAssignment.updateMany({
      where: { bookingId, employeeId: expert.id, status: 'OFFERED' },
      data: { status: 'REJECTED', respondedAt: now, reason: reason?.trim() || 'Rejected by expert' },
    });
    // Always arm dispatchDueAt so processBookingDispatch can immediately claim a replacement
    // (desk DIRECT_EXPERT used to clear due and leave permanent unassigned PENDING).
    await tx.booking.update({
      where: { id: bookingId },
      data: {
        status: 'PENDING',
        employeeId: null,
        assignmentMethod: null,
        locationSharingEnabled: false,
        dispatchDueAt: now,
        dispatchAttempts: 0,
        ...CLEAR_HELPER_FIELDS,
        ...(booking.crewChoice ? resetCrewChoiceFields(booking.requiredProfessionals) : {}),
      },
    });
    if (booking.crewChoice) {
      await tx.bookingCrewMember.deleteMany({ where: { bookingId } });
    }
    await recordHistory(
      tx, bookingId, 'ASSIGNED', 'PENDING', userId, 'EMPLOYEE',
      `Rejected by ${expert.user.name}${reason ? `: ${reason.trim()}` : ''}`
    );
    if (booking.vendor?.userId) {
      await tx.notification.create({
        data: {
          title: `Expert declined #${booking.bookingNumber}`,
          message: `${expert.user.name} declined the job. We are finding another expert automatically; you can also assign one manually.`,
          target: 'SPECIFIC_USER',
          targetUserId: booking.vendor.userId,
        },
      });
    }
    return { released: true };
  }, TX_OPTIONS);

  if (!outcome.released) return outcome;

  void runEffects(effects);
  // Re-claim / re-offer right away (includes desk DIRECT_EXPERT orphan heal).
  processBookingDispatch(bookingId).catch((err) =>
    logger.warn({ err, bookingId }, 'Immediate re-dispatch after rejection failed (sweeper will retry)')
  );
  return outcome;
}

// ---------------------------------------------------------------------------
// Expert travel status (ON_THE_WAY / ARRIVED)
// ---------------------------------------------------------------------------

// No arrival radius: the expert may mark ARRIVED from anywhere.
// The customer start PIN is then requested to confirm on-site service.

const ARRIVE_MIN_TRAVEL_MS = 10 * 60 * 1000;

/** ASSIGNED|ACCEPTED -> ON_THE_WAY -> ARRIVED, only by the assigned expert. Repeats are idempotent. */
export async function advanceTravelStatus(
  userId: string,
  bookingId: string,
  target: 'ON_THE_WAY' | 'ARRIVED',
  coords?: { latitude?: number | null; longitude?: number | null } | null
) {
  const now = new Date();
  const effects: Effects = {
    refreshBookingId: bookingId,
    reason: target === 'ON_THE_WAY' ? 'EXPERT_ON_THE_WAY' : 'EXPERT_ARRIVED',
  };

  const result = await prisma.$transaction(async (tx) => {
    const expert = await loadExpertContext(tx, userId);
    if (target === 'ON_THE_WAY') assertExpertCanStartOrders(expert);
    await lockBooking(tx, bookingId);
    const booking = await readBookingForDispatch(tx, bookingId);
    if (!booking) throw new DispatchError('NOT_FOUND', 'Order not found', 404);
    if (booking.employeeId !== expert.id) {
      throw new DispatchError('NOT_ASSIGNED_TO_YOU', 'This booking is not assigned to you.', 403);
    }
    if (booking.status === target) return { changed: false };
    if (!isValidExpertTravelTransition(booking.status, target)) {
      throw new DispatchError(
        'INVALID_TRANSITION',
        `Cannot move booking from ${booking.status} to ${target}`,
        409
      );
    }

    // Past the scheduled IST calendar day: pro cannot start — BOM must reschedule first.
    if (target === 'ON_THE_WAY' && isBookingScheduleDayExpired(booking.scheduledDate, now)) {
      throw new DispatchError(
        'SCHEDULE_EXPIRED',
        `This job was scheduled for ${booking.scheduledDate} and can no longer be started. Ask Operations to reschedule it to a new slot.`,
        409
      );
    }

    // Hub / partner UPI is required before starting the journey (professionals do not own settlement UPI).
    if (target === 'ON_THE_WAY' && !isValidUpiId(normalizeUpiId(expert.vendor?.upiId))) {
      throw new DispatchError(
        'UPI_REQUIRED',
        'Partner hub UPI is not set. Ask the Provider to save the hub UPI ID before starting the journey',
        400
      );
    }

    // Minimum travel time: ARRIVED is only allowed 10 minutes after ON_THE_WAY.
    if (target === 'ARRIVED') {
      const travel = await tx.booking.findUnique({
        where: { id: bookingId },
        select: { onTheWayAt: true },
      });
      const remainingMs = travel?.onTheWayAt
        ? travel.onTheWayAt.getTime() + ARRIVE_MIN_TRAVEL_MS - now.getTime()
        : 0;
      if (remainingMs > 0) {
        const mins = Math.ceil(remainingMs / 60000);
        throw new DispatchError(
          'ARRIVE_TOO_EARLY',
          `You can mark arrived 10 minutes after starting the journey. Try again in ${mins} minute${mins === 1 ? '' : 's'}.`,
          409
        );
      }
    }

    // No arrival radius: expert can mark ARRIVED from anywhere.
    // coords (if sent) are accepted for tracking but never gate this transition.
    // After ARRIVED the expert is prompted for the customer's 4-digit start PIN.
    void coords;

    const startingFromAssigned = target === 'ON_THE_WAY' && booking.status === 'ASSIGNED';
    await tx.booking.update({
      where: { id: bookingId },
      data:
        target === 'ON_THE_WAY'
          ? {
              status: target,
              onTheWayAt: now,
              ...(startingFromAssigned
                ? {
                    acceptedAt: now,
                    locationSharingEnabled: true,
                  }
                : {}),
            }
          : { status: target, arrivedAt: now },
    });
    if (startingFromAssigned) {
      await tx.bookingAssignment.updateMany({
        where: { bookingId, employeeId: expert.id, status: 'OFFERED' },
        data: { status: 'ACCEPTED', respondedAt: now },
      });
    }
    await recordHistory(
      tx, bookingId, booking.status, target, userId, 'EMPLOYEE',
      target === 'ON_THE_WAY' ? `${expert.user.name} is on the way` : `${expert.user.name} has arrived`
    );
    const isDeskBooking =
      booking.bookingSource === 'SALES_MANAGER' || booking.bookingSource === 'PHONE_HUB';

    if (!isDeskBooking) {
      await tx.notification.create({
        data: {
          title: target === 'ON_THE_WAY' ? `Expert is on the way #${booking.bookingNumber}` : `Expert has arrived #${booking.bookingNumber}`,
          message:
            target === 'ON_THE_WAY'
              ? `${expert.user.name} is heading to your location.`
              : 'Your service professional has arrived. Please be available to start your service.',
          target: 'SPECIFIC_USER',
          targetUserId: booking.customer.userId,
        },
      });
    }

    // Desk bookings: notify the Sales Manager / Business Operation Manager who created or assigned the job.
    if (isDeskBooking && target === 'ARRIVED') {
      const creatorHistory = await tx.bookingStatusHistory.findFirst({
        where: { bookingId },
        orderBy: { createdAt: 'asc' },
        select: { changedBy: true },
      });
      const notifyIds = new Set<string>();
      if (creatorHistory?.changedBy && creatorHistory.changedBy !== 'SYSTEM') {
        notifyIds.add(creatorHistory.changedBy);
      }
      if (booking.vendor?.userId) notifyIds.add(booking.vendor.userId);
      for (const targetUserId of notifyIds) {
        await tx.notification.create({
          data: {
            title: `Working Professional reached #${booking.bookingNumber}`,
            message: `${expert.user.name} has reached the customer location. Call the customer to receive them and begin the service.`,
            target: 'SPECIFIC_USER',
            targetUserId,
          },
        });
      }
    }

    return {
      changed: true,
      customerUserId: booking.customer.userId,
      bookingNumber: booking.bookingNumber,
      expertName: expert.user.name,
      isDeskBooking,
    };
  }, TX_OPTIONS);

  if (!result.changed) return result;

  // Customer must open THIS booking's PIN — push deep-link + mint start OTP on this id only.
  if (!result.isDeskBooking && result.customerUserId) {
    effects.pushNotices = [
      {
        userIds: [result.customerUserId],
        title:
          target === 'ON_THE_WAY'
            ? `Expert is on the way #${result.bookingNumber}`
            : `Expert has arrived #${result.bookingNumber}`,
        message:
          target === 'ON_THE_WAY'
            ? `${result.expertName} is heading to your location. Open this booking for live tracking.`
            : 'Your professional has arrived. Open this booking and share the 4-digit start PIN.',
        data: {
          bookingId,
          type: target === 'ON_THE_WAY' ? 'booking:on_the_way' : 'booking:arrived',
        },
      },
    ];
  }
  if (target === 'ON_THE_WAY' || target === 'ARRIVED') {
    try {
      const { issueStartOtp } = await import('./execution.service');
      await issueStartOtp(bookingId, false);
    } catch {
      // Non-fatal — customer refresh can still issue the PIN for this booking.
    }
  }

  void runEffects(effects);
  return result;
}

/** Called after a customer/admin cancellation so no stale timer or offer survives. */
export async function releaseDispatchOnCancel(bookingId: string): Promise<void> {
  cancelDispatchTimer(bookingId);
  const now = new Date();
  await prisma.$transaction(async (tx) => {
    await lockBooking(tx, bookingId);
    await tx.bookingAssignment.updateMany({
      where: { bookingId, status: 'OFFERED' },
      data: { status: 'CANCELLED', respondedAt: now },
    });
    await tx.booking.updateMany({
      where: { id: bookingId, status: { in: ['CANCELLED', 'DECLINED', 'COMPLETED'] } },
      data: {
        dispatchDueAt: null,
        locationSharingEnabled: false,
        professionalLastLatitude: null,
        professionalLastLongitude: null,
        professionalLastLocationAt: null,
      },
    });
  }, TX_OPTIONS);
}

/**
 * After BOM reschedules a missed/expired job: clear the previous assignment and auto-pick
 * an eligible checked-in professional for the new slot (hub pool first).
 */
export async function autoReassignAfterStaleHubReschedule(
  bookingId: string,
  actorUserId: string
): Promise<{ assigned: boolean; employeeUserId: string | null }> {
  const effects: Effects = { refreshBookingId: bookingId, reason: 'EXPERT_AUTO_ASSIGNED' };
  let assigned = false;
  let employeeUserId: string | null = null;

  await prisma.$transaction(async (tx) => {
    await lockBooking(tx, bookingId);
    const booking = await readBookingForDispatch(tx, bookingId);
    if (!booking) return;
    if (!['PENDING', 'ACCEPTED', 'ASSIGNED'].includes(booking.status)) return;

    const now = new Date();
    const previousEmployeeId = booking.employeeId;

    await tx.bookingAssignment.updateMany({
      where: { bookingId, status: { in: ['OFFERED', 'ACCEPTED'] } },
      data: { status: 'CANCELLED', respondedAt: now },
    });

    await tx.booking.update({
      where: { id: bookingId },
      data: {
        status: 'PENDING',
        employeeId: null,
        helperEmployeeId: null,
        ...(booking.crewChoice ? resetCrewChoiceFields(booking.requiredProfessionals) : {}),
        assignmentMethod: null,
        assignedAt: null,
        acceptedAt: null,
        onTheWayAt: null,
        arrivedAt: null,
        etaMinutes: null,
        etaConfirmedAt: null,
        dispatchAttempts: 0,
        dispatchDueAt: null,
        locationSharingEnabled: false,
        professionalLastLatitude: null,
        professionalLastLongitude: null,
        professionalLastLocationAt: null,
      },
    });

    if (booking.crewChoice) {
      await tx.bookingCrewMember.deleteMany({ where: { bookingId } });
    }

    if (booking.status !== 'PENDING' || previousEmployeeId) {
      await recordHistory(
        tx,
        bookingId,
        booking.status,
        'PENDING',
        actorUserId,
        'VENDOR',
        'Cleared assignment after BOM reschedule of missed/expired job; auto-assigning'
      );
    }

    const working = await readBookingForDispatch(tx, bookingId);
    if (!working) return;

    const outcome = await autoAssignInTx(tx, working, now);
    if (outcome === 'ASSIGNED') {
      assigned = true;
      const row = await tx.booking.findUnique({
        where: { id: bookingId },
        select: { employee: { select: { userId: true } } },
      });
      employeeUserId = row?.employee?.userId ?? null;
      effects.offerToUserId = employeeUserId;
      effects.reason = 'EXPERT_AUTO_ASSIGNED';
    } else if (previousEmployeeId) {
      // Restore prior lead only when they are still available for new slots.
      const previous = await tx.employeeProfile.findUnique({
        where: { id: previousEmployeeId },
        select: { bomUnavailableAt: true, userId: true },
      });
      if (previous && !previous.bomUnavailableAt && !(await findApprovedLeaveCoveringDate(previousEmployeeId, booking.scheduledDate))) {
        await tx.booking.update({
          where: { id: bookingId },
          data: {
            status: 'ASSIGNED',
            employeeId: previousEmployeeId,
            assignmentMethod: AssignmentMethod.PROVIDER,
            assignedAt: now,
            dispatchDueAt: null,
          },
        });
        await recordHistory(
          tx,
          bookingId,
          'PENDING',
          'ASSIGNED',
          actorUserId,
          'VENDOR',
          'Restored previous professional — no free alternate after reschedule'
        );
        assigned = true;
        employeeUserId = previous.userId ?? null;
        effects.offerToUserId = employeeUserId;
        effects.reason = 'EXPERT_AUTO_ASSIGNED';
      } else {
        await tx.booking.update({
          where: { id: bookingId },
          data: { dispatchDueAt: now },
        });
        effects.reason = 'NO_EXPERT_AVAILABLE';
        await recordHistory(
          tx,
          bookingId,
          'PENDING',
          'PENDING',
          'SYSTEM',
          'SUPER_ADMIN',
          previous?.bomUnavailableAt
            ? 'Previous professional is BOM-unavailable — left unassigned after reschedule'
            : 'No eligible professional after BOM reschedule — armed auto-claim'
        );
      }
    } else {
      // Still unassigned: arm dispatch so DIRECT_EXPERT heal / customer dispatch can claim.
      await tx.booking.update({
        where: { id: bookingId },
        data: { dispatchDueAt: now },
      });
      effects.reason = 'NO_EXPERT_AVAILABLE';
      await recordHistory(
        tx,
        bookingId,
        'PENDING',
        'PENDING',
        'SYSTEM',
        'SUPER_ADMIN',
        'No eligible professional after BOM reschedule — armed auto-claim'
      );
    }
  }, TX_OPTIONS);

  await runEffects(effects);
  return { assigned, employeeUserId };
}

