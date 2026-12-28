import {
  AssignmentMethod,
  CatalogAssignmentPriority,
  CrewMemberRole,
  CrewMemberStatus,
  Prisma,
} from '@prisma/client';
import { prisma } from '../config/prisma';
import { TRAVEL_BUFFER_MINUTES, intervalsOverlap, ymdInBookingTz } from '../config/scheduling';
import { findEligibleEmployeeIds, findEligibleEmployeesWithPriority, resolveRequiredProfessionals } from './tag.eligibility';
import { ACTIVE_JOB_STATUSES, haversineKm, isValidCoordinate } from './dispatch.rules';
import { notifyUsers } from './notify.service';
import { countFreeEligiblePros, SLOT_TAKEN_MESSAGE } from './slot.engine';
import { employeeIdsOnApprovedLeave } from './leave.service';
import { filterPresentEmployeeIds, requiresPresentPros, resetCrewChoiceFields, seatsNeededForSlot } from './crew.presence';

type Tx = Prisma.TransactionClient;
type Db = Tx | typeof prisma;

/** One pro cannot take two overlapping jobs — loser gets SLOT_TAKEN. */
export function slotTakenError(
  message: string = SLOT_TAKEN_MESSAGE
): Error & { code: string; httpStatus: number } {
  const err = new Error(message) as Error & { code: string; httpStatus: number };
  err.code = 'SLOT_TAKEN';
  err.httpStatus = 409;
  return err;
}

function bookingOverlapsWindow(
  row: { scheduledStartAt: Date | null; scheduledEndAt: Date | null; scheduledDate: string },
  startAt: Date,
  endAt: Date,
  dayYmd: string
): boolean {
  if (row.scheduledStartAt && row.scheduledEndAt) {
    return intervalsOverlap(startAt, endAt, row.scheduledStartAt, row.scheduledEndAt, TRAVEL_BUFFER_MINUTES /* 0 */);
  }
  return row.scheduledDate === dayYmd;
}

/** One calendar scan for every candidate pro — avoids a Mumbai round-trip per employee. */
export async function busyEmployeeIdSet(
  tx: Db,
  employeeIds: string[],
  startAt: Date,
  endAt: Date,
  excludeBookingId?: string | string[]
): Promise<Set<string>> {
  const busy = new Set<string>();
  if (employeeIds.length === 0) return busy;
  const idSet = new Set(employeeIds);
  const rows = await tx.booking.findMany({
    where: {
      id: Array.isArray(excludeBookingId)
        ? { notIn: excludeBookingId }
        : excludeBookingId ? { not: excludeBookingId } : undefined,
      status: { in: ACTIVE_JOB_STATUSES },
      OR: [
        { employeeId: { in: employeeIds } },
        { helperEmployeeId: { in: employeeIds } },
        { crewMembers: { some: { employeeId: { in: employeeIds }, status: CrewMemberStatus.ASSIGNED } } },
      ],
    },
    select: {
      employeeId: true,
      helperEmployeeId: true,
      scheduledStartAt: true,
      scheduledEndAt: true,
      scheduledDate: true,
      crewMembers: {
        where: { employeeId: { in: employeeIds }, status: CrewMemberStatus.ASSIGNED },
        select: { employeeId: true },
      },
    },
  });
  const dayYmd = ymdInBookingTz(startAt);
  for (const row of rows) {
    if (!bookingOverlapsWindow(row, startAt, endAt, dayYmd)) continue;
    if (row.employeeId && idSet.has(row.employeeId)) busy.add(row.employeeId);
    if (row.helperEmployeeId && idSet.has(row.helperEmployeeId)) busy.add(row.helperEmployeeId);
    for (const crew of row.crewMembers) {
      if (idSet.has(crew.employeeId)) busy.add(crew.employeeId);
    }
  }
  return busy;
}

async function employeeBusy(
  tx: Db,
  employeeId: string,
  startAt: Date,
  endAt: Date,
  excludeBookingId?: string
): Promise<boolean> {
  const busy = await busyEmployeeIdSet(tx, [employeeId], startAt, endAt, excludeBookingId);
  return busy.has(employeeId);
}

export async function pickCrewForSlot(params: {
  tx?: Tx;
  vendorId: string;
  categoryId: string;
  subCategoryId?: string | null;
  packageId?: string | null;
  startAt: Date;
  endAt: Date;
  required: number;
  serviceLat?: number | null;
  serviceLng?: number | null;
  excludeBookingId?: string;
  preferCheckedIn?: boolean;
  /** Cart visit chain: reuse the same lead/helper when free for this window. */
  preferEmployeeIds?: string[];
}): Promise<string[]> {
  const db = params.tx || prisma;
  const eligibleMatchesRaw = await findEligibleEmployeesWithPriority({
    vendorId: params.vendorId,
    categoryId: params.categoryId,
    subCategoryId: params.subCategoryId,
    packageId: params.packageId,
    requireCheckedIn: false,
  });
  const leaveBlocked = await employeeIdsOnApprovedLeave(
    eligibleMatchesRaw.map((m) => m.employeeId),
    ymdInBookingTz(params.startAt)
  );
  let eligibleMatches = eligibleMatchesRaw.filter((m) => !leaveBlocked.has(m.employeeId));
  if (requiresPresentPros(ymdInBookingTz(params.startAt))) {
    const present = new Set(await filterPresentEmployeeIds(eligibleMatches.map((m) => m.employeeId), db));
    eligibleMatches = eligibleMatches.filter((m) => present.has(m.employeeId));
  }
  const priorityByEmployee = new Map(
    eligibleMatches.map((m) => [m.employeeId, m.priority] as const)
  );
  const eligible = eligibleMatches.map((m) => m.employeeId);
  const preferSet = new Set((params.preferEmployeeIds || []).filter(Boolean));
  const busyIds = await busyEmployeeIdSet(
    db,
    eligible,
    params.startAt,
    params.endAt,
    params.excludeBookingId
  );

  // Prefer earlier cart-group crew when they remain eligible and free.
  if (preferSet.size > 0) {
    const preferredFree: string[] = [];
    for (const id of params.preferEmployeeIds || []) {
      if (!eligible.includes(id)) continue;
      if (busyIds.has(id)) {
        continue;
      }
      preferredFree.push(id);
      if (preferredFree.length >= params.required) {
        return preferredFree.slice(0, params.required);
      }
    }
    // Partial prefer: keep them and fill the rest from scored pool below.
    if (preferredFree.length > 0 && preferredFree.length < params.required) {
      // fall through with boosted scores
    } else if (preferredFree.length === 0 && preferSet.size > 0) {
      const preferredEligible = (params.preferEmployeeIds || []).filter((id) => eligible.includes(id));
      // Eligible preferred crew are busy → SLOT_TAKEN for visit-chain continuity.
      // If preferred aren't catalog-eligible for this package, fall through to normal scoring.
      if (preferredEligible.length > 0) {
        return [];
      }
    }
  }

  const profiles = await db.employeeProfile.findMany({
    where: { id: { in: eligible } },
    select: {
      id: true,
      lastAssignedAt: true,
      completedJobs: true,
      hubCheckedInAt: true,
      isAvailable: true,
      acceptingRequests: true,
      bomUnavailableAt: true,
      lastLatitude: true,
      lastLongitude: true,
    },
  });

  const scored: Array<{ id: string; score: number; primaryRank: number }> = [];
  for (const p of profiles) {
    // BOM marked unavailable — never auto-assign.
    if (p.bomUnavailableAt) continue;
    if (busyIds.has(p.id)) {
      continue;
    }
    let score = 0;
    const catalogPriority = priorityByEmployee.get(p.id);
    // Prefer PRIMARY-matched free pros; SECONDARY only when no PRIMARY is free.
    const primaryRank =
      catalogPriority === CatalogAssignmentPriority.PRIMARY
        ? 0
        : catalogPriority === CatalogAssignmentPriority.SECONDARY
          ? 1
          : 2;
    if (preferSet.has(p.id)) score += 500;
    if (catalogPriority === CatalogAssignmentPriority.PRIMARY) score += 100;
    else if (catalogPriority === CatalogAssignmentPriority.SECONDARY) score += 20;
    // Prefer checked-in / online; still assign when offline (pro checks in later).
    if (p.hubCheckedInAt) score += 40;
    else if (params.preferCheckedIn) score -= 10;
    if (p.isAvailable && p.acceptingRequests !== false) score += 15;
    if (
      isValidCoordinate(params.serviceLat, params.serviceLng) &&
      isValidCoordinate(p.lastLatitude, p.lastLongitude)
    ) {
      const dist = haversineKm(
        params.serviceLat as number,
        params.serviceLng as number,
        p.lastLatitude as number,
        p.lastLongitude as number
      );
      score += Math.max(0, 30 - dist);
    }
    const last = p.lastAssignedAt ? p.lastAssignedAt.getTime() : 0;
    score += Math.min(20, (Date.now() - last) / (1000 * 60 * 60)); // prefer less recently assigned
    score -= Math.min(10, p.completedJobs / 50);
    scored.push({ id: p.id, score, primaryRank });
  }

  scored.sort(
    (a, b) =>
      a.primaryRank - b.primaryRank || b.score - a.score || a.id.localeCompare(b.id)
  );
  return scored.slice(0, params.required).map((s) => s.id);
}

/**
 * Confirm-time claim: pick free pros for the window or throw SLOT_TAKEN.
 * Re-checks busy so a pro already on another job cannot be double-booked.
 */
export async function claimFreeCrewOrThrow(
  params: Parameters<typeof pickCrewForSlot>[0] & { required: number }
): Promise<string[]> {
  const required = seatsNeededForSlot(params.required, ymdInBookingTz(params.startAt));
  // Same parallel pool as browse/BOM — refuse if a desk/customer job already took the seat.
  const freeSeats = await countFreeEligiblePros({
    vendorId: params.vendorId,
    categoryId: params.categoryId,
    subCategoryId: params.subCategoryId,
    packageId: params.packageId,
    startAt: params.startAt,
    endAt: params.endAt,
    excludeHoldCapacity: true,
    excludeBookingId: params.excludeBookingId,
  });
  if (freeSeats < required) {
    throw slotTakenError();
  }
  // Only the lead is assigned; the lead picks any teammates on the job day.
  const ids = await pickCrewForSlot({
    ...params,
    required: 1,
    preferEmployeeIds: params.preferEmployeeIds?.slice(0, 1),
  });
  if (ids.length < 1) {
    throw slotTakenError();
  }
  const db = params.tx || prisma;
  const busyIds = await busyEmployeeIdSet(
    db,
    ids,
    params.startAt,
    params.endAt,
    params.excludeBookingId
  );
  if (ids.some((id) => busyIds.has(id))) {
    throw slotTakenError();
  }
  return ids;
}

/** Persist crew on a booking inside an open transaction (also bumps lastAssignedAt as a soft lock). */
export async function writeCrewAssignmentInTx(
  tx: Tx,
  params: {
    bookingId: string;
    employeeIds: string[];
    assignedBy: string;
    method?: AssignmentMethod;
    oldStatus?: string;
    createStatusHistory?: boolean;
  }
): Promise<void> {
  if (params.employeeIds.length === 0) return;
  const leadId = params.employeeIds[0];
  const employeeIds = [leadId];
  const now = new Date();
  const method = params.method || AssignmentMethod.AUTO;

  const payoutRow = await tx.booking.findUnique({
    where: { id: params.bookingId },
    select: {
      id: true,
      vendorId: true,
      packageId: true,
      totalAmount: true,
      expertPayout: true,
      requiredProfessionals: true,
    },
  });
  const required = payoutRow?.vendorId && payoutRow.packageId
    ? Math.max(
        payoutRow.requiredProfessionals || 1,
        await resolveRequiredProfessionals({ vendorId: payoutRow.vendorId, packageId: payoutRow.packageId })
      )
    : payoutRow?.requiredProfessionals || 1;

  await tx.booking.update({
    where: { id: params.bookingId },
    data: {
      employeeId: leadId,
      status: 'ASSIGNED',
      assignmentMethod: method,
      assignedAt: now,
      requiredProfessionals: required,
      ...resetCrewChoiceFields(required),
    },
  });

  // Customer-app timed claims often create with null expertPayout — apply BOM Account share % here.
  if (payoutRow?.vendorId && payoutRow.packageId) {
    const existing = payoutRow.expertPayout != null ? Number(payoutRow.expertPayout) : 0;
    if (!(Number.isFinite(existing) && existing > 0)) {
      const { resolveExpertPayoutMoney } = await import('./vendor-expert-share.service');
      const money = await resolveExpertPayoutMoney(
        payoutRow.vendorId,
        payoutRow.packageId,
        payoutRow.totalAmount
      );
      if (money) {
        await tx.booking.update({
          where: { id: payoutRow.id },
          data: { expertPayout: money },
        });
      }
    }
  }

  await tx.bookingCrewMember.deleteMany({ where: { bookingId: params.bookingId } });
  await tx.bookingCrewMember.createMany({
    data: employeeIds.map((employeeId) => ({
      bookingId: params.bookingId,
      employeeId,
      role: CrewMemberRole.LEAD,
      status: CrewMemberStatus.ASSIGNED,
    })),
  });

  await tx.bookingAssignment.createMany({
    data: employeeIds.map((employeeId) => ({
      bookingId: params.bookingId,
      employeeId,
      method,
      status: 'OFFERED',
      assignedBy: params.assignedBy,
      reason: 'Timed slot auto-assign',
      offeredAt: now,
    })),
  });
  // Same-doc write serializes concurrent claims for this pro on Mongo.
  await tx.employeeProfile.updateMany({
    where: { id: { in: employeeIds } },
    data: { lastAssignedAt: now },
  });

  if (params.createStatusHistory !== false) {
    await tx.bookingStatusHistory.create({
      data: {
        bookingId: params.bookingId,
        oldStatus: (params.oldStatus as any) || 'ACCEPTED',
        newStatus: 'ASSIGNED',
        changedBy: params.assignedBy,
        changedByRole: 'SUPER_ADMIN',
        reason: 'Auto-assigned lead professional for timed slot',
      },
    });
  }
}

export async function assignCrewToBooking(params: {
  bookingId: string;
  employeeIds: string[];
  assignedBy: string;
  method?: AssignmentMethod;
  /** Timed window — reject if any selected pro is already busy. */
  startAt?: Date | null;
  endAt?: Date | null;
}) {
  if (params.employeeIds.length === 0) return null;

  const booking = await prisma.$transaction(async (tx) => {
    if (params.startAt && params.endAt) {
      for (const employeeId of params.employeeIds) {
        if (await employeeBusy(tx, employeeId, params.startAt, params.endAt, params.bookingId)) {
          throw slotTakenError();
        }
      }
    }

    await writeCrewAssignmentInTx(tx, {
      bookingId: params.bookingId,
      employeeIds: params.employeeIds,
      assignedBy: params.assignedBy,
      method: params.method,
      oldStatus: 'ACCEPTED',
    });

    return tx.booking.findUniqueOrThrow({
      where: { id: params.bookingId },
      include: {
        service: { select: { name: true } },
        employee: { include: { user: { select: { id: true, name: true } } } },
        vendor: { select: { userId: true } },
      },
    });
  });

  const pros = await prisma.employeeProfile.findMany({
    where: { id: { in: params.employeeIds } },
    select: { userId: true },
  });
  void notifyUsers(
    pros.map((p) => p.userId),
    `New timed job #${booking.bookingNumber}`,
    `${booking.service.name} assigned for ${booking.scheduledDate} (${booking.scheduledTimeSlot}).`,
    { bookingId: booking.id, type: 'booking:assignment' }
  );

  return booking;
}

/** Mark absent + optional in-app substitute when free. Offline pair is ops-only (no fetch). */
export async function markCrewAbsentAndMaybeSubstitute(params: {
  bookingId: string;
  absentEmployeeId: string;
  actorUserId: string;
  substituteEmployeeId?: string | null;
}) {
  const booking = await prisma.booking.findUnique({
    where: { id: params.bookingId },
    include: {
      service: { select: { categoryId: true, subCategoryId: true, name: true } },
      crewMembers: true,
    },
  });
  if (!booking?.vendorId || !booking.scheduledStartAt || !booking.scheduledEndAt) {
    throw new Error('Booking not found or missing timed window');
  }

  if (booking.crewChoice && ['ASSIGNED', 'ACCEPTED'].includes(booking.status)) {
    const isLead = booking.employeeId === params.absentEmployeeId;
    if (isLead && params.substituteEmployeeId) {
      const eligible = await findEligibleEmployeeIds({
        vendorId: booking.vendorId,
        categoryId: booking.service.categoryId,
        subCategoryId: booking.service.subCategoryId,
        packageId: booking.packageId,
        requireCheckedIn: true,
      });
      if (!eligible.includes(params.substituteEmployeeId)) {
        throw new Error('Substitute is not catalog-eligible or not checked in');
      }
      const subId = params.substituteEmployeeId;
      await prisma.$transaction(async (tx) => {
        if (await employeeBusy(tx, subId, booking.scheduledStartAt!, booking.scheduledEndAt!, booking.id)) {
          throw new Error('Substitute professional is not free for this interval');
        }
        await tx.booking.update({
          where: { id: booking.id },
          data: { employeeId: subId, assignmentMethod: AssignmentMethod.PROVIDER, assignedAt: new Date() },
        });
        const { resetCrewChoiceInTx } = await import('./crew.team');
        await resetCrewChoiceInTx(tx, booking.id);
      });
      return { mode: 'IN_APP_SUBSTITUTE' as const };
    }
    if (!isLead) {
      const { resetCrewChoiceInTx } = await import('./crew.team');
      await prisma.$transaction((tx) => resetCrewChoiceInTx(tx, booking.id));
      return { mode: 'OFFLINE_PAIR' as const };
    }
  }

  const now = new Date();
  await prisma.bookingCrewMember.updateMany({
    where: { bookingId: params.bookingId, employeeId: params.absentEmployeeId },
    data: { status: CrewMemberStatus.ABSENT, absentAt: now },
  });

  if (params.substituteEmployeeId) {
    // Only allow if free + eligible
    const busy = await employeeBusy(
      prisma,
      params.substituteEmployeeId,
      booking.scheduledStartAt,
      booking.scheduledEndAt,
      booking.id
    );
    if (busy) {
      throw new Error('Substitute professional is not free for this interval');
    }
    const eligible = await findEligibleEmployeeIds({
      vendorId: booking.vendorId,
      categoryId: booking.service.categoryId,
      subCategoryId: booking.service.subCategoryId,
      packageId: booking.packageId,
      requireCheckedIn: true,
    });
    if (!eligible.includes(params.substituteEmployeeId)) {
      throw new Error('Substitute is not catalog-eligible or not checked in');
    }
    if ((await employeeIdsOnApprovedLeave([params.substituteEmployeeId], booking.scheduledDate)).size > 0) {
      throw new Error('Substitute professional is on leave');
    }

    await prisma.bookingCrewMember.create({
      data: {
        bookingId: params.bookingId,
        employeeId: params.substituteEmployeeId,
        role: CrewMemberRole.MEMBER,
        status: CrewMemberStatus.ASSIGNED,
        replacedEmployeeId: params.absentEmployeeId,
        substitutedBy: params.actorUserId,
        substitutedAt: now,
        note: 'In-app silent substitute',
      },
    });

    if (booking.employeeId === params.absentEmployeeId) {
      await prisma.booking.update({
        where: { id: booking.id },
        data: { employeeId: params.substituteEmployeeId },
      });
    } else if (booking.helperEmployeeId === params.absentEmployeeId) {
      await prisma.booking.update({
        where: { id: booking.id },
        data: { helperEmployeeId: params.substituteEmployeeId, helperTaggedAt: now },
      });
    }

    const sub = await prisma.employeeProfile.findUnique({
      where: { id: params.substituteEmployeeId },
      select: { userId: true },
    });
    if (sub) {
      void notifyUsers(
        [sub.userId],
        `Crew substitute #${booking.bookingNumber}`,
        `You were added to ${booking.service.name} (${booking.scheduledTimeSlot}).`,
        { bookingId: booking.id, type: 'booking:assignment' }
      );
    }
    return { mode: 'IN_APP_SUBSTITUTE' as const };
  }

  // Offline pair: do not fetch or create anyone — booking keeps checked-in lead only.
  if (booking.employeeId === params.absentEmployeeId) {
    const remaining = booking.crewMembers.find(
      (c) => c.employeeId !== params.absentEmployeeId && c.status === CrewMemberStatus.ASSIGNED
    );
    if (remaining) {
      await prisma.booking.update({
        where: { id: booking.id },
        data: { employeeId: remaining.employeeId, helperEmployeeId: null },
      });
    }
  } else if (booking.helperEmployeeId === params.absentEmployeeId) {
    await prisma.booking.update({
      where: { id: booking.id },
      data: { helperEmployeeId: null, helperTaggedAt: null },
    });
  }

  return { mode: 'OFFLINE_PAIR' as const };
}

export async function listFreeCheckedInSubstitutes(params: {
  bookingId: string;
}): Promise<Array<{ id: string; name: string; userId: string }>> {
  const booking = await prisma.booking.findUnique({
    where: { id: params.bookingId },
    include: {
      service: { select: { categoryId: true, subCategoryId: true } },
      crewMembers: true,
    },
  });
  if (!booking?.vendorId || !booking.scheduledStartAt || !booking.scheduledEndAt) return [];

  const eligible = await findEligibleEmployeeIds({
    vendorId: booking.vendorId,
    categoryId: booking.service.categoryId,
    subCategoryId: booking.service.subCategoryId,
    packageId: booking.packageId,
    requireCheckedIn: true,
  });
  const crewIds = new Set(booking.crewMembers.map((c) => c.employeeId));
  const out: Array<{ id: string; name: string; userId: string }> = [];
  for (const id of eligible) {
    if (crewIds.has(id)) continue;
    if (await employeeBusy(prisma, id, booking.scheduledStartAt, booking.scheduledEndAt, booking.id)) {
      continue;
    }
    const emp = await prisma.employeeProfile.findUnique({
      where: { id },
      select: { id: true, userId: true, user: { select: { name: true } } },
    });
    if (emp) out.push({ id: emp.id, name: emp.user.name, userId: emp.userId });
  }
  return out;
}
