import { CrewMemberRole, CrewMemberStatus, Prisma } from '@prisma/client';
import { prisma } from '../config/prisma';
import { logger } from '../config/logger';
import { ymdInBookingTz } from '../config/scheduling';
import { asDecimal, sumMoney, toMoney } from '../utils/money';
import { emitBookingRefresh, emitUserEvent } from '../utils/realtime';
import { contiguousVisitSegmentAround, loadVisitChain } from './booking-visit-chain';
import { busyEmployeeIdSet, pickCrewForSlot } from './crew.assign';
import {
  CREW_PENDING,
  CREW_SOLO,
  CREW_TEAM,
  isPresentToday,
  requiresPresentPros,
  resetCrewChoiceFields,
  splitCrewPayout,
} from './crew.presence';
import { DispatchError } from './dispatch.errors';
import { employeeIdsOnApprovedLeave } from './leave.service';
import { notifyUsers } from './notify.service';
import { findEligibleEmployeeIds, resolveRequiredProfessionals } from './tag.eligibility';

type Tx = Prisma.TransactionClient;
type Db = Tx | typeof prisma;

const OPEN_STATUSES = ['ASSIGNED', 'ACCEPTED'] as const;

const TEAM_BOOKING_SELECT = {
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
  packageId: true,
  scheduledDate: true,
  scheduledStartAt: true,
  scheduledEndAt: true,
  assignmentMethod: true,
  service: { select: { name: true, categoryId: true, subCategoryId: true } },
} satisfies Prisma.BookingSelect;

type TeamBooking = Prisma.BookingGetPayload<{ select: typeof TEAM_BOOKING_SELECT }>;

function teammatesOf(b: { helperEmployeeId: string | null; extraCrewEmployeeIds?: string[] | null }): string[] {
  return [b.helperEmployeeId, ...(b.extraCrewEmployeeIds || [])].filter((id): id is string => Boolean(id));
}

async function visitIdsFor(bookingId: string, leadId: string): Promise<string[]> {
  const chain = await loadVisitChain(bookingId);
  let ids = chain.filter((c) => c.employeeId === leadId).map((c) => c.id);
  if (ids.length < 2) {
    const seed = await prisma.booking.findUnique({
      where: { id: bookingId },
      select: { customerId: true, addressId: true, scheduledDate: true },
    });
    if (seed) {
      const sameDoor = await prisma.booking.findMany({
        where: {
          customerId: seed.customerId,
          addressId: seed.addressId,
          scheduledDate: seed.scheduledDate,
          employeeId: leadId,
          status: { notIn: ['CANCELLED', 'DECLINED'] },
        },
        select: { id: true, addressId: true, employeeId: true, scheduledStartAt: true, scheduledEndAt: true, cartGroupIndex: true },
      });
      ids = contiguousVisitSegmentAround(sameDoor, bookingId).map((r) => r.id);
    }
  }
  return ids.includes(bookingId) ? ids : [bookingId, ...ids];
}

async function loadCrewJobs(db: Db, ids: string[], leadId: string): Promise<TeamBooking[]> {
  const rows = await db.booking.findMany({
    where: { id: { in: ids }, employeeId: leadId, status: { in: [...OPEN_STATUSES] } },
    select: TEAM_BOOKING_SELECT,
  });
  return rows
    .filter((r) => r.crewChoice && r.requiredProfessionals > 1)
    .sort((a, b) => (a.scheduledStartAt?.getTime() || 0) - (b.scheduledStartAt?.getTime() || 0));
}

async function ensureCrewPayouts(ids: string[], leadId: string) {
  const jobs = await loadCrewJobs(prisma, ids, leadId);
  const missing = jobs.filter((j) => !asDecimal(j.expertPayout ?? 0).gt(0));
  if (missing.length === 0) return;
  const { ensureExpertPayoutPersisted } = await import('./vendor-expert-share.service');
  for (const job of missing) await ensureExpertPayoutPersisted(job);
}

async function eligibleFor(job: TeamBooking): Promise<string[]> {
  if (!job.vendorId) return [];
  return findEligibleEmployeeIds({
    vendorId: job.vendorId,
    categoryId: job.service.categoryId,
    subCategoryId: job.service.subCategoryId,
    packageId: job.packageId,
  });
}

async function availableTeammates(db: Db, jobs: TeamBooking[], leadId: string, excludeIds: string[]) {
  const eligibleByJob = new Map<string, Set<string>>();
  const union = new Set<string>();
  for (const job of jobs) {
    const ids = (await eligibleFor(job)).filter((id) => id !== leadId);
    eligibleByJob.set(job.id, new Set(ids));
    ids.forEach((id) => union.add(id));
  }
  let candidates = [...union];
  if (candidates.length === 0) return { candidates: [], eligibleByJob };

  const now = new Date();
  const onLeave = await employeeIdsOnApprovedLeave(candidates, jobs[0].scheduledDate);
  const rows = await db.employeeProfile.findMany({
    where: { id: { in: candidates }, vendorId: jobs[0].vendorId as string, expertKind: 'SERVICE_PROFESSIONAL' },
    select: {
      id: true,
      userId: true,
      hubCheckedInAt: true,
      bomUnavailableAt: true,
      bomCheckoutUnlockedAt: true,
      user: { select: { name: true, status: true, deletedAt: true } },
    },
  });
  let present = rows.filter(
    (r) =>
      !onLeave.has(r.id) &&
      !r.bomUnavailableAt &&
      !r.bomCheckoutUnlockedAt &&
      r.user.status === 'ACTIVE' &&
      !r.user.deletedAt &&
      isPresentToday(r.hubCheckedInAt, now)
  );
  candidates = present.map((r) => r.id);
  const busy = new Set<string>();
  for (const job of jobs) {
    if (!job.scheduledStartAt || !job.scheduledEndAt) continue;
    const taken = await busyEmployeeIdSet(db, candidates, job.scheduledStartAt, job.scheduledEndAt, excludeIds);
    taken.forEach((id) => busy.add(id));
  }
  present = present.filter((r) => !busy.has(r.id));
  present.sort((a, b) => a.user.name.localeCompare(b.user.name));
  return { candidates: present, eligibleByJob };
}

async function loadLead(userId: string) {
  const lead = await prisma.employeeProfile.findUnique({
    where: { userId },
    select: { id: true, userId: true, hubCheckedInAt: true, user: { select: { name: true } } },
  });
  if (!lead) throw new DispatchError('FORBIDDEN', 'Only professionals can choose a team', 403);
  return lead;
}

async function loadOwnedBooking(bookingId: string, leadId: string) {
  const booking = await prisma.booking.findUnique({ where: { id: bookingId }, select: TEAM_BOOKING_SELECT });
  if (!booking) throw new DispatchError('NOT_FOUND', 'Order not found', 404);
  if (booking.employeeId !== leadId) {
    throw new DispatchError('NOT_ASSIGNED_TO_YOU', 'Only the lead professional can choose the team.', 403);
  }
  return booking;
}

export async function getCrewOptions(userId: string, bookingId: string) {
  const lead = await loadLead(userId);
  const booking = await loadOwnedBooking(bookingId, lead.id);
  const visitIds = await visitIdsFor(bookingId, lead.id);
  await ensureCrewPayouts(visitIds, lead.id);
  const jobs = await loadCrewJobs(prisma, visitIds, lead.id);
  if (jobs.length === 0) {
    return { required: false, choice: booking.crewChoice, maxTeammates: 0, options: [], selected: [], payoutPool: '0.00', canChoose: false };
  }
  const required = Math.max(...jobs.map((j) => j.requiredProfessionals));
  const canChoose = jobs[0].scheduledDate === ymdInBookingTz() && isPresentToday(lead.hubCheckedInAt);
  const { candidates } = canChoose
    ? await availableTeammates(prisma, jobs, lead.id, visitIds)
    : { candidates: [] };
  const selectedIds = [...new Set(jobs.flatMap(teammatesOf))];
  const selectedRows = selectedIds.length
    ? await prisma.employeeProfile.findMany({
        where: { id: { in: selectedIds } },
        select: { id: true, user: { select: { name: true } } },
      })
    : [];
  const pool = sumMoney(jobs.map((j) => j.expertPayout));
  const maxTeammates = Math.max(0, required - 1);
  const splits = Array.from({ length: maxTeammates + 1 }, (_, i) => {
    let leadTotal = new Prisma.Decimal(0);
    let memberTotal = new Prisma.Decimal(0);
    for (const job of jobs) {
      const size = Math.min(i + 1, job.requiredProfessionals);
      const split = splitCrewPayout(job.expertPayout, size);
      leadTotal = leadTotal.plus(asDecimal(split.lead));
      if (size > 1) memberTotal = memberTotal.plus(asDecimal(split.member));
    }
    return { teammates: i, leadShare: toMoney(leadTotal), teammateShare: toMoney(memberTotal) };
  });
  return {
    required: true,
    choice: jobs.some((j) => j.crewChoice === CREW_PENDING) ? CREW_PENDING : jobs[0].crewChoice,
    canChoose,
    requiredProfessionals: required,
    maxTeammates,
    payoutPool: toMoney(pool),
    splits,
    options: candidates.map((c) => ({ id: c.id, name: c.user.name })),
    selected: selectedRows.map((r) => ({ id: r.id, name: r.user.name })),
  };
}

async function writeTeam(tx: Tx, job: TeamBooking, leadId: string, memberIds: string[], now: Date) {
  const members = memberIds.slice(0, Math.max(0, job.requiredProfessionals - 1));
  const split = splitCrewPayout(job.expertPayout, members.length + 1);
  const updated = await tx.booking.updateMany({
    where: { id: job.id, employeeId: leadId, status: { in: [...OPEN_STATUSES] } },
    data: members.length
      ? {
          crewChoice: CREW_TEAM,
          helperEmployeeId: members[0],
          extraCrewEmployeeIds: members.slice(1),
          helperPayoutAmount: split.member,
          leadPayoutAmount: split.lead,
          helperTaggedAt: now,
        }
      : { ...resetCrewChoiceFields(job.requiredProfessionals), crewChoice: CREW_SOLO },
  });
  if (updated.count !== 1) {
    throw new DispatchError('ASSIGNMENT_CONFLICT', 'This booking changed. Please refresh.', 409);
  }
  await tx.bookingCrewMember.deleteMany({ where: { bookingId: job.id } });
  await tx.bookingCrewMember.createMany({
    data: [leadId, ...members].map((employeeId, idx) => ({
      bookingId: job.id,
      employeeId,
      role: idx === 0 ? CrewMemberRole.LEAD : CrewMemberRole.MEMBER,
      status: CrewMemberStatus.ASSIGNED,
    })),
  });
  return members;
}

export async function chooseCrew(userId: string, bookingId: string, memberIdsRaw: string[]) {
  const lead = await loadLead(userId);
  await loadOwnedBooking(bookingId, lead.id);
  const memberIds = [...new Set(memberIdsRaw)];
  if (memberIds.includes(lead.id)) {
    throw new DispatchError('INVALID_TEAMMATE', 'You cannot pick yourself as a teammate', 400);
  }
  const visitIds = await visitIdsFor(bookingId, lead.id);
  await ensureCrewPayouts(visitIds, lead.id);
  const now = new Date();

  const result = await prisma.$transaction(async (tx) => {
    const jobs = await loadCrewJobs(tx, visitIds, lead.id);
    if (jobs.length === 0) {
      throw new DispatchError('CREW_NOT_REQUIRED', 'This booking does not need a team choice right now.', 409);
    }
    if (jobs[0].scheduledDate !== ymdInBookingTz(now)) {
      throw new DispatchError('CREW_CHOICE_TOO_EARLY', 'You can choose your team on the day of the job.', 409);
    }
    if (!isPresentToday(lead.hubCheckedInAt, now)) {
      throw new DispatchError('HUB_CHECKIN_REQUIRED', 'Check in at the hub before choosing a team.', 409);
    }
    const maxTeammates = Math.max(...jobs.map((j) => j.requiredProfessionals)) - 1;
    if (memberIds.length > maxTeammates) {
      throw new DispatchError('TOO_MANY_TEAMMATES', `You can pick up to ${maxTeammates} teammate(s).`, 400);
    }

    if (memberIds.length) {
      // Writing the teammate rows serializes concurrent picks of the same person.
      await tx.employeeProfile.updateMany({ where: { id: { in: memberIds } }, data: { lastAssignedAt: now } });
    }
    const { candidates, eligibleByJob } = memberIds.length
      ? await availableTeammates(tx, jobs, lead.id, visitIds)
      : { candidates: [], eligibleByJob: new Map<string, Set<string>>() };
    const byId = new Map(candidates.map((c) => [c.id, c]));
    if (memberIds.some((id) => !byId.has(id))) {
      throw new DispatchError('TEAMMATE_UNAVAILABLE', 'A selected teammate is no longer available. Please choose again.', 409);
    }

    const previous = new Set(jobs.flatMap(teammatesOf));
    for (const job of jobs) {
      const eligible = eligibleByJob.get(job.id) || new Set<string>();
      const assigned = await writeTeam(tx, job, lead.id, memberIds.filter((id) => eligible.has(id)), now);
      const names = assigned.map((id) => byId.get(id)!.user.name).join(', ');
      await tx.bookingStatusHistory.create({
        data: {
          bookingId: job.id,
          oldStatus: job.status,
          newStatus: job.status,
          changedBy: userId,
          changedByRole: 'EMPLOYEE',
          reason: assigned.length ? `${lead.user.name} chose team: ${names}` : `${lead.user.name} chose to go without a team`,
        },
      });
    }
    return { jobs, picked: memberIds.map((id) => byId.get(id)!), previous: [...previous] };
  }, { maxWait: 10000, timeout: 20000 });

  const primary = result.jobs[0];
  const previousRows = result.previous.length
    ? await prisma.employeeProfile.findMany({ where: { id: { in: result.previous } }, select: { userId: true } })
    : [];
  const newlyPicked = result.picked.filter((p) => !result.previous.includes(p.id));
  if (newlyPicked.length) {
    const userIds = newlyPicked.map((p) => p.userId);
    emitUserEvent('booking:assignment', { bookingId: primary.id, reason: 'CREW_CHOSEN' }, userIds);
    void notifyUsers(
      userIds,
      `Team job #${primary.bookingNumber}`,
      `${lead.user.name} added you to ${primary.service.name}.`,
      { bookingId: primary.id, type: 'booking:assignment' }
    );
  }
  for (const job of result.jobs) {
    void emitBookingRefresh(job.id, { reason: 'CREW_CHOSEN', extraUserIds: previousRows.map((r) => r.userId) });
  }
  return getCrewOptions(userId, bookingId);
}

export async function resetCrewChoiceInTx(tx: Tx, bookingId: string) {
  const b = await tx.booking.findUnique({
    where: { id: bookingId },
    select: { employeeId: true, requiredProfessionals: true, crewChoice: true },
  });
  if (!b?.crewChoice) return;
  await tx.booking.update({ where: { id: bookingId }, data: resetCrewChoiceFields(b.requiredProfessionals) });
  await tx.bookingCrewMember.deleteMany({ where: { bookingId } });
  if (b.employeeId) {
    await tx.bookingCrewMember.create({
      data: { bookingId, employeeId: b.employeeId, role: CrewMemberRole.LEAD, status: CrewMemberStatus.ASSIGNED },
    });
  }
}

/** Blocks the journey until every crew job in the visit has a valid team choice. */
export async function assertCrewReadyForJourney(bookingId: string, userId: string) {
  const seed = await prisma.booking.findUnique({
    where: { id: bookingId },
    select: { employeeId: true, status: true, employee: { select: { userId: true } } },
  });
  if (!seed?.employeeId || seed.employee?.userId !== userId) return;
  if (!(OPEN_STATUSES as readonly string[]).includes(seed.status)) return;
  const visitIds = await visitIdsFor(bookingId, seed.employeeId);
  const jobs = await loadCrewJobs(prisma, visitIds, seed.employeeId);
  if (jobs.length === 0) return;

  const memberIds = [...new Set(jobs.flatMap(teammatesOf))];
  if (memberIds.length) {
    const rows = await prisma.employeeProfile.findMany({
      where: { id: { in: memberIds } },
      select: { id: true, userId: true, hubCheckedInAt: true },
    });
    const present = new Set(rows.filter((r) => isPresentToday(r.hubCheckedInAt)).map((r) => r.id));
    if (memberIds.some((id) => !present.has(id))) {
      await prisma.$transaction(async (tx) => {
        for (const job of jobs) await resetCrewChoiceInTx(tx, job.id);
      });
      for (const job of jobs) {
        void emitBookingRefresh(job.id, { reason: 'CREW_RESET', extraUserIds: rows.map((r) => r.userId) });
      }
      throw new DispatchError('CREW_CHOICE_REQUIRED', 'A teammate has checked out. Please choose your team again.', 409);
    }
  }
  if (jobs.some((j) => j.crewChoice === CREW_PENDING)) {
    throw new DispatchError('CREW_CHOICE_REQUIRED', 'Choose your team or go without a team before starting.', 409);
  }
}

/** Moves upcoming legacy crew bookings to the lead-chooses-team flow. */
export async function migrateLegacyCrewBookings(): Promise<number> {
  const today = ymdInBookingTz();
  const rows = await prisma.booking.findMany({
    where: {
      status: { in: [...OPEN_STATUSES] },
      scheduledDate: { gte: today },
      employeeId: { not: null },
      OR: [{ requiredProfessionals: { gt: 1 } }, { helperEmployeeId: { not: null } }],
    },
    select: { ...TEAM_BOOKING_SELECT },
  });
  let migrated = 0;
  for (const row of rows) {
    if (row.crewChoice || !row.vendorId) continue;
    const required = Math.max(
      row.requiredProfessionals || 1,
      await resolveRequiredProfessionals({ vendorId: row.vendorId, packageId: row.packageId })
    );
    if (required <= 1) continue;
    await prisma.$transaction(async (tx) => {
      await tx.booking.update({ where: { id: row.id }, data: { requiredProfessionals: required, crewChoice: CREW_PENDING } });
      await resetCrewChoiceInTx(tx, row.id);
    });
    migrated++;
  }
  if (migrated) logger.info({ migrated }, 'Migrated upcoming crew bookings to lead-selected teams');
  return migrated;
}

const shortfallNotified = new Set<string>();

/** After 09:30, hand absent leads' jobs to present pros and drop checked-out teammates. */
export async function sweepCrewPresence(now: Date = new Date()): Promise<number> {
  const today = ymdInBookingTz(now);
  if (!requiresPresentPros(today, now)) return 0;
  const jobs = await prisma.booking.findMany({
    where: { scheduledDate: today, status: { in: [...OPEN_STATUSES] }, employeeId: { not: null } },
    select: {
      ...TEAM_BOOKING_SELECT,
      employee: { select: { userId: true, hubCheckedInAt: true, user: { select: { name: true } } } },
      vendor: {
        select: {
          userId: true,
          companyName: true,
          warehouseName: true,
        },
      },
    },
    orderBy: { scheduledStartAt: 'asc' },
    take: 300,
  });

  let processed = 0;
  const handled = new Set<string>();
  for (const job of jobs) {
    if (handled.has(job.id) || !job.employeeId || !job.vendorId) continue;
    try {
      if (job.crewChoice === CREW_TEAM) {
        const members = teammatesOf(job);
        const rows = await prisma.employeeProfile.findMany({
          where: { id: { in: members } },
          select: { id: true, userId: true, hubCheckedInAt: true },
        });
        if (rows.some((r) => !isPresentToday(r.hubCheckedInAt, now))) {
          const visitIds = await visitIdsFor(job.id, job.employeeId);
          const crewJobs = await loadCrewJobs(prisma, visitIds, job.employeeId);
          await prisma.$transaction(async (tx) => {
            for (const c of crewJobs) await resetCrewChoiceInTx(tx, c.id);
          });
          crewJobs.forEach((c) => handled.add(c.id));
          void emitBookingRefresh(job.id, { reason: 'CREW_RESET', extraUserIds: rows.map((r) => r.userId) });
          if (job.employee?.userId) {
            void notifyUsers([job.employee.userId], `Choose your team again #${job.bookingNumber}`,
              'A teammate checked out. Pick another teammate or go without a team.',
              { bookingId: job.id, type: 'booking:updated' });
          }
          processed++;
          continue;
        }
      }

      if (isPresentToday(job.employee?.hubCheckedInAt, now)) continue;
      // Respect an explicit manual pick by the BOM.
      if (job.assignmentMethod !== 'AUTO') continue;
      if (!job.scheduledStartAt || !job.scheduledEndAt || job.scheduledEndAt <= now) continue;

      const visitIds = await visitIdsFor(job.id, job.employeeId);
      visitIds.forEach((id) => handled.add(id));
      const visit = await prisma.booking.findMany({
        where: { id: { in: visitIds }, employeeId: job.employeeId, status: { in: [...OPEN_STATUSES] } },
        select: TEAM_BOOKING_SELECT,
      });
      const starts = visit.map((v) => v.scheduledStartAt?.getTime() || job.scheduledStartAt!.getTime());
      const ends = visit.map((v) => v.scheduledEndAt?.getTime() || job.scheduledEndAt!.getTime());
      const startAt = new Date(Math.min(...starts));
      const endAt = new Date(Math.max(...ends));

      const eligibleSets = await Promise.all(visit.map(async (v) => new Set(await eligibleFor(v))));
      const ranked = await pickCrewForSlot({
        vendorId: job.vendorId,
        categoryId: job.service.categoryId,
        subCategoryId: job.service.subCategoryId,
        packageId: job.packageId,
        startAt,
        endAt,
        required: 20,
        excludeBookingId: job.id,
      });
      const replacement = ranked.find((id) => id !== job.employeeId && eligibleSets.every((s) => s.has(id)));

      if (!replacement) {
        const key = `${today}:${job.id}`;
        if (!shortfallNotified.has(key)) {
          shortfallNotified.add(key);
          const targets = await hubOpsUserIds(job.vendorId, job.vendor);
          if (targets.length) {
            await notifyUsers(targets, `No present professional #${job.bookingNumber}`,
              `${job.employee?.user.name || 'The assigned professional'} has not checked in and nobody else is free.`,
              { type: 'attendance:crew_shortfall', bookingId: job.id });
          }
        }
        continue;
      }

      const moved = await prisma.$transaction(async (tx) => {
        await tx.employeeProfile.update({ where: { id: replacement }, data: { lastAssignedAt: now } });
        const busy = await busyEmployeeIdSet(tx, [replacement], startAt, endAt, visitIds);
        if (busy.has(replacement)) return false;
        for (const v of visit) {
          const flipped = await tx.booking.updateMany({
            where: { id: v.id, employeeId: job.employeeId, status: { in: [...OPEN_STATUSES] } },
            data: {
              employeeId: replacement,
              status: 'ASSIGNED',
              assignedAt: now,
              acceptedAt: null,
              ...resetCrewChoiceFields(v.crewChoice ? v.requiredProfessionals : 1),
            },
          });
          if (flipped.count !== 1) throw new DispatchError('ASSIGNMENT_CONFLICT', 'Booking changed', 409);
          await tx.bookingCrewMember.deleteMany({ where: { bookingId: v.id } });
          await tx.bookingCrewMember.create({
            data: { bookingId: v.id, employeeId: replacement, role: CrewMemberRole.LEAD, status: CrewMemberStatus.ASSIGNED },
          });
          await tx.bookingAssignment.updateMany({
            where: { bookingId: v.id, status: { in: ['OFFERED', 'ACCEPTED'] } },
            data: { status: 'CANCELLED', respondedAt: now },
          });
          await tx.bookingAssignment.create({
            data: {
              bookingId: v.id, employeeId: replacement, method: 'AUTO', status: 'OFFERED',
              assignedBy: 'SYSTEM', reason: 'Reassigned to a checked-in professional', offeredAt: now,
            },
          });
          await tx.bookingStatusHistory.create({
            data: {
              bookingId: v.id, oldStatus: v.status, newStatus: 'ASSIGNED', changedBy: 'SYSTEM',
              changedByRole: 'SUPER_ADMIN', reason: 'Reassigned because the previous professional did not check in',
            },
          });
        }
        return true;
      }, { maxWait: 10000, timeout: 20000 });
      if (!moved) continue;

      const next = await prisma.employeeProfile.findUnique({ where: { id: replacement }, select: { userId: true } });
      if (next) {
        emitUserEvent('booking:assignment', { bookingId: job.id, reason: 'EXPERT_AUTO_ASSIGNED' }, [next.userId]);
        void notifyUsers([next.userId], `New job #${job.bookingNumber}`,
          `${job.service.name} was assigned to you.`, { bookingId: job.id, type: 'booking:assignment' });
      }
      for (const v of visit) {
        void emitBookingRefresh(v.id, { reason: 'EXPERT_AUTO_ASSIGNED', extraUserIds: [job.employee?.userId] });
      }
      processed++;
    } catch (err) {
      logger.warn({ err, bookingId: job.id }, 'Crew presence sweep failed for booking');
    }
  }
  return processed;
}

export async function bookingsAffectedByLeave(employeeId: string, startYmd: string, endYmd: string) {
  const today = ymdInBookingTz();
  const from = startYmd > today ? startYmd : today;
  if (endYmd < from) return [];
  return prisma.booking.findMany({
    where: {
      scheduledDate: { gte: from, lte: endYmd },
      status: { in: [...OPEN_STATUSES] },
      OR: [{ employeeId }, { helperEmployeeId: employeeId }, { extraCrewEmployeeIds: { has: employeeId } }],
    },
    select: TEAM_BOOKING_SELECT,
    orderBy: { scheduledStartAt: 'asc' },
  });
}

/** Moves a professional's upcoming jobs off their approved leave days. */
export async function releaseJobsForLeave(params: {
  employeeId: string;
  employeeName: string;
  startYmd: string;
  endYmd: string;
  actorUserId: string;
  actorRole: 'VENDOR' | 'OPERATIONS_MANAGER';
}): Promise<{ moved: number; unassigned: number }> {
  const now = new Date();
  const jobs = await bookingsAffectedByLeave(params.employeeId, params.startYmd, params.endYmd);
  const handled = new Set<string>();
  let moved = 0;
  let unassigned = 0;

  for (const job of jobs) {
    if (handled.has(job.id) || !job.employeeId) continue;
    try {
      if (job.employeeId !== params.employeeId) {
        const leadId = job.employeeId;
        const visitIds = await visitIdsFor(job.id, leadId);
        const crewJobs = await loadCrewJobs(prisma, visitIds, leadId);
        await prisma.$transaction(async (tx) => {
          if (crewJobs.length) {
            for (const c of crewJobs) await resetCrewChoiceInTx(tx, c.id);
          } else {
            await tx.booking.update({ where: { id: job.id }, data: resetCrewChoiceFields(1) });
            await tx.bookingCrewMember.deleteMany({ where: { bookingId: job.id, employeeId: params.employeeId } });
          }
        });
        crewJobs.forEach((c) => handled.add(c.id));
        handled.add(job.id);
        const lead = await prisma.employeeProfile.findUnique({ where: { id: leadId }, select: { userId: true } });
        if (lead) {
          void notifyUsers([lead.userId], `Choose your team again #${job.bookingNumber}`,
            `${params.employeeName} is on leave. Pick another teammate or go without a team.`,
            { bookingId: job.id, type: 'booking:updated' });
        }
        void emitBookingRefresh(job.id, { reason: 'CREW_RESET' });
        continue;
      }

      const visitIds = await visitIdsFor(job.id, params.employeeId);
      visitIds.forEach((id) => handled.add(id));
      const visit = await prisma.booking.findMany({
        where: { id: { in: visitIds }, employeeId: params.employeeId, status: { in: [...OPEN_STATUSES] } },
        select: TEAM_BOOKING_SELECT,
      });
      if (visit.length === 0) continue;

      let replacement: string | undefined;
      let startAt: Date | null = null;
      let endAt: Date | null = null;
      if (job.vendorId && job.scheduledStartAt && job.scheduledEndAt) {
        startAt = new Date(Math.min(...visit.map((v) => v.scheduledStartAt?.getTime() || job.scheduledStartAt!.getTime())));
        endAt = new Date(Math.max(...visit.map((v) => v.scheduledEndAt?.getTime() || job.scheduledEndAt!.getTime())));
        const eligibleSets = await Promise.all(visit.map(async (v) => new Set(await eligibleFor(v))));
        const ranked = await pickCrewForSlot({
          vendorId: job.vendorId,
          categoryId: job.service.categoryId,
          subCategoryId: job.service.subCategoryId,
          packageId: job.packageId,
          startAt,
          endAt,
          required: 20,
          excludeBookingId: job.id,
        });
        replacement = ranked.find((id) => id !== params.employeeId && eligibleSets.every((s) => s.has(id)));
      }

      const nextId = await prisma.$transaction(async (tx) => {
        let target = replacement || null;
        if (target && startAt && endAt) {
          await tx.employeeProfile.update({ where: { id: target }, data: { lastAssignedAt: now } });
          const busy = await busyEmployeeIdSet(tx, [target], startAt, endAt, visitIds);
          if (busy.has(target)) target = null;
        }
        const nextStatus = target ? 'ASSIGNED' : 'PENDING';
        for (const v of visit) {
          const flipped = await tx.booking.updateMany({
            where: { id: v.id, employeeId: params.employeeId, status: { in: [...OPEN_STATUSES] } },
            data: {
              employeeId: target,
              status: nextStatus,
              assignmentMethod: target ? 'AUTO' : null,
              assignedAt: target ? now : null,
              acceptedAt: null,
              dispatchDueAt: null,
              ...resetCrewChoiceFields(v.crewChoice ? v.requiredProfessionals : 1),
            },
          });
          if (flipped.count !== 1) throw new DispatchError('ASSIGNMENT_CONFLICT', 'Booking changed', 409);
          await tx.bookingCrewMember.deleteMany({ where: { bookingId: v.id } });
          await tx.bookingAssignment.updateMany({
            where: { bookingId: v.id, status: { in: ['OFFERED', 'ACCEPTED'] } },
            data: { status: 'CANCELLED', respondedAt: now },
          });
          if (target) {
            await tx.bookingCrewMember.create({
              data: { bookingId: v.id, employeeId: target, role: CrewMemberRole.LEAD, status: CrewMemberStatus.ASSIGNED },
            });
            await tx.bookingAssignment.create({
              data: {
                bookingId: v.id, employeeId: target, method: 'AUTO', status: 'OFFERED',
                assignedBy: 'SYSTEM', reason: 'Reassigned because the previous professional is on leave', offeredAt: now,
              },
            });
          }
          await tx.bookingStatusHistory.create({
            data: {
              bookingId: v.id, oldStatus: v.status, newStatus: nextStatus,
              changedBy: params.actorUserId, changedByRole: params.actorRole,
              reason: target
                ? `Reassigned because ${params.employeeName} is on leave`
                : `Unassigned because ${params.employeeName} is on leave and nobody else is free`,
            },
          });
        }
        return target;
      }, { maxWait: 10000, timeout: 20000 });

      if (nextId) {
        moved += visit.length;
        const next = await prisma.employeeProfile.findUnique({ where: { id: nextId }, select: { userId: true } });
        if (next) {
          emitUserEvent('booking:assignment', { bookingId: job.id, reason: 'EXPERT_AUTO_ASSIGNED' }, [next.userId]);
          void notifyUsers([next.userId], `New job #${job.bookingNumber}`,
            `${job.service.name} on ${job.scheduledDate} was assigned to you.`, { bookingId: job.id, type: 'booking:assignment' });
        }
      } else {
        unassigned += visit.length;
        if (job.vendorId) {
          const vendor = await prisma.vendorProfile.findUnique({
            where: { id: job.vendorId },
            select: { userId: true, companyName: true, warehouseName: true },
          });
          const targets = await hubOpsUserIds(job.vendorId, vendor);
          if (targets.length) {
            void notifyUsers(targets, `Needs a professional #${job.bookingNumber}`,
              `${params.employeeName} is on leave on ${job.scheduledDate} and nobody else is free. Reschedule or assign this booking.`,
              { type: 'attendance:crew_shortfall', bookingId: job.id });
          }
        }
      }
      for (const v of visit) void emitBookingRefresh(v.id, { reason: 'EXPERT_AUTO_ASSIGNED' });
    } catch (err) {
      logger.warn({ err, bookingId: job.id }, 'Could not release booking for approved leave');
    }
  }
  return { moved, unassigned };
}

const LEAD_CHANGE_STATUSES = ['ASSIGNED', 'ACCEPTED'] as const;

async function leadChangeActor(userId: string) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      role: true,
      vendorProfile: { select: { id: true } },
      managerProfile: { select: { vendorId: true, kind: true, zone: true } },
    },
  });
  if (user?.role === 'VENDOR' && user.vendorProfile) {
    return { hubIds: [user.vendorProfile.id], role: 'VENDOR' as const };
  }
  const manager = user?.managerProfile;
  if (user?.role !== 'OPERATIONS_MANAGER' || manager?.kind !== 'OPERATIONS') {
    throw new DispatchError('FORBIDDEN', 'Only the hub partner or BOM can change the lead', 403);
  }
  const hubIds = new Set<string>();
  if (manager.vendorId) hubIds.add(manager.vendorId);
  const parts = String(manager.zone || '').split(',').map((p) => p.trim().toLowerCase()).filter(Boolean);
  if (parts.length) {
    const vendors = await prisma.vendorProfile.findMany({ select: { id: true, companyName: true, warehouseName: true } });
    for (const v of vendors) {
      const keys = [v.id, v.companyName, v.warehouseName].filter(Boolean).map((k) => String(k).trim().toLowerCase());
      if (keys.some((k) => parts.includes(k))) hubIds.add(v.id);
    }
  }
  if (hubIds.size === 0) throw new DispatchError('FORBIDDEN', 'No hub assigned to you', 403);
  return { hubIds: [...hubIds], role: 'OPERATIONS_MANAGER' as const };
}

async function loadLeadChangeBooking(userId: string, bookingId: string) {
  const actor = await leadChangeActor(userId);
  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    select: {
      ...TEAM_BOOKING_SELECT,
      employee: { select: { userId: true, user: { select: { name: true } } } },
    },
  });
  if (!booking || !booking.vendorId || !actor.hubIds.includes(booking.vendorId)) {
    throw new DispatchError('NOT_FOUND', 'Order not found', 404);
  }
  if (!(LEAD_CHANGE_STATUSES as readonly string[]).includes(booking.status)) {
    throw new DispatchError('CANNOT_CHANGE_LEAD', 'The lead can be changed only before the journey starts', 409);
  }
  if (!booking.employeeId) {
    throw new DispatchError('NO_LEAD', 'Assign a lead before changing them', 409);
  }
  if (!booking.crewChoice && booking.requiredProfessionals <= 1) {
    throw new DispatchError('CREW_NOT_REQUIRED', 'This booking does not use a team lead', 409);
  }
  return { actor, booking };
}

async function leadChangeJobs(bookingId: string, leadId: string) {
  const visitIds = await visitIdsFor(bookingId, leadId);
  const jobs = await prisma.booking.findMany({
    where: { id: { in: visitIds }, employeeId: leadId, status: { in: [...LEAD_CHANGE_STATUSES] } },
    select: TEAM_BOOKING_SELECT,
  });
  return jobs.length ? jobs : [];
}

export async function listLeadOptions(userId: string, bookingId: string) {
  const { booking } = await loadLeadChangeBooking(userId, bookingId);
  const jobs = await leadChangeJobs(booking.id, booking.employeeId!);
  const scope = jobs.length ? jobs : [booking];
  let eligible: string[] | null = null;
  for (const job of scope) {
    const ids = await eligibleFor(job);
    eligible = eligible == null ? ids : eligible.filter((id) => ids.includes(id));
  }
  const ids = [...new Set(eligible || [])];
  const onLeave = await employeeIdsOnApprovedLeave(ids, booking.scheduledDate);
  const rows = ids.length
    ? await prisma.employeeProfile.findMany({
        where: { id: { in: ids }, vendorId: booking.vendorId!, expertKind: 'SERVICE_PROFESSIONAL' },
        select: {
          id: true,
          hubCheckedInAt: true,
          bomUnavailableAt: true,
          user: { select: { name: true, phone: true, status: true, deletedAt: true } },
        },
      })
    : [];
  const excludeIds = scope.map((j) => j.id);
  const busy = new Set<string>();
  for (const job of scope) {
    if (!job.scheduledStartAt || !job.scheduledEndAt) continue;
    const taken = await busyEmployeeIdSet(
      prisma,
      rows.map((r) => r.id),
      job.scheduledStartAt,
      job.scheduledEndAt,
      excludeIds
    );
    taken.forEach((id) => busy.add(id));
  }
  const options = rows
    .filter((r) => !r.bomUnavailableAt && !onLeave.has(r.id) && r.user.status === 'ACTIVE' && !r.user.deletedAt)
    .map((r) => ({
      id: r.id,
      name: r.user.name || 'Professional',
      phone: r.user.phone || '',
      isCurrent: r.id === booking.employeeId,
      isBusy: busy.has(r.id) && r.id !== booking.employeeId,
      checkedIn: isPresentToday(r.hubCheckedInAt),
    }))
    .sort((a, b) => Number(b.isCurrent) - Number(a.isCurrent) || a.name.localeCompare(b.name));
  return {
    currentEmployeeId: booking.employeeId,
    currentName: booking.employee?.user?.name || 'Lead',
    options,
  };
}

export async function changeBookingLead(userId: string, bookingId: string, employeeId: string) {
  const { actor, booking } = await loadLeadChangeBooking(userId, bookingId);
  if (employeeId === booking.employeeId) {
    return { changed: false };
  }
  const jobs = await leadChangeJobs(booking.id, booking.employeeId!);
  if (jobs.length === 0) {
    throw new DispatchError('CANNOT_CHANGE_LEAD', 'The lead can be changed only before the journey starts', 409);
  }
  const next = await prisma.employeeProfile.findFirst({
    where: { id: employeeId, vendorId: booking.vendorId! },
    select: {
      id: true,
      userId: true,
      expertKind: true,
      bomUnavailableAt: true,
      user: { select: { name: true, status: true, deletedAt: true } },
    },
  });
  if (!next || next.user.status !== 'ACTIVE' || next.user.deletedAt) {
    throw new DispatchError('EXPERT_NOT_IN_WAREHOUSE', 'That professional is not on this hub', 400);
  }
  if (next.expertKind === 'SALES_MANAGER' || next.bomUnavailableAt) {
    throw new DispatchError('EXPERT_NOT_ELIGIBLE', `${next.user.name} cannot lead this job`, 409);
  }
  const onLeave = await employeeIdsOnApprovedLeave([next.id], booking.scheduledDate);
  if (onLeave.has(next.id)) {
    throw new DispatchError('EXPERT_ON_LEAVE', `${next.user.name} is on leave on this date`, 409);
  }
  for (const job of jobs) {
    const eligible = await eligibleFor(job);
    if (!eligible.includes(next.id)) {
      throw new DispatchError('EXPERT_NOT_ELIGIBLE', `${next.user.name} is not assigned to this service`, 400);
    }
  }

  const previousLeadId = booking.employeeId!;
  const previousTeammates = [...new Set(jobs.flatMap(teammatesOf))];
  const excludeIds = jobs.map((j) => j.id);
  const now = new Date();

  await prisma.$transaction(async (tx) => {
    for (const job of jobs) {
      if (job.scheduledStartAt && job.scheduledEndAt) {
        const busy = await busyEmployeeIdSet(tx, [next.id], job.scheduledStartAt, job.scheduledEndAt, excludeIds);
        if (busy.has(next.id)) {
          throw new DispatchError('EXPERT_BUSY', `${next.user.name} already has a job overlapping this time`, 409);
        }
      }
      const moved = await tx.booking.updateMany({
        where: { id: job.id, employeeId: previousLeadId, status: { in: [...LEAD_CHANGE_STATUSES] } },
        data: {
          employeeId: next.id,
          assignedAt: now,
          ...resetCrewChoiceFields(job.requiredProfessionals),
        },
      });
      if (moved.count !== 1) {
        throw new DispatchError('ASSIGNMENT_CONFLICT', 'This booking changed. Please refresh.', 409);
      }
      await tx.bookingCrewMember.deleteMany({ where: { bookingId: job.id } });
      await tx.bookingCrewMember.create({
        data: { bookingId: job.id, employeeId: next.id, role: CrewMemberRole.LEAD, status: CrewMemberStatus.ASSIGNED },
      });
      await tx.bookingStatusHistory.create({
        data: {
          bookingId: job.id,
          oldStatus: job.status,
          newStatus: job.status,
          changedBy: userId,
          changedByRole: actor.role,
          reason: `Lead changed to ${next.user.name}. The new lead will choose a partner or go alone.`,
        },
      });
    }
  }, { maxWait: 10000, timeout: 20000 });

  const previousRows = await prisma.employeeProfile.findMany({
    where: { id: { in: [previousLeadId, ...previousTeammates] } },
    select: { userId: true },
  });
  const previousUserIds = previousRows.map((r) => r.userId).filter((id) => id !== next.userId);
  if (previousUserIds.length) {
    void notifyUsers(
      previousUserIds,
      `Lead changed #${booking.bookingNumber}`,
      `${next.user.name} is now the lead for ${booking.service.name}.`,
      { bookingId: booking.id, type: 'booking:updated' }
    );
  }
  void notifyUsers(
    [next.userId],
    `You are the lead #${booking.bookingNumber}`,
    `Choose a partner for ${booking.service.name}, or go alone.`,
    { bookingId: booking.id, type: 'booking:assignment' }
  );
  emitUserEvent('booking:assignment', { bookingId: booking.id, reason: 'LEAD_CHANGED' }, [next.userId]);
  for (const job of jobs) {
    void emitBookingRefresh(job.id, { reason: 'LEAD_CHANGED', extraUserIds: previousUserIds });
  }
  return { changed: true };
}

async function hubOpsUserIds(
  vendorId: string,
  vendor: { userId: string | null; companyName: string; warehouseName: string | null } | null
): Promise<string[]> {
  const keys = new Set([vendorId, vendor?.companyName, vendor?.warehouseName].filter(Boolean).map((v) => String(v).trim().toLowerCase()));
  const managers = await prisma.managerProfile.findMany({
    where: { kind: 'OPERATIONS', user: { deletedAt: null, status: 'ACTIVE' } },
    select: { userId: true, vendorId: true, zone: true },
  });
  const ids = managers
    .filter((m) => m.vendorId === vendorId || String(m.zone || '').split(',').some((p) => keys.has(p.trim().toLowerCase())))
    .map((m) => m.userId);
  return [...new Set([vendor?.userId, ...ids].filter((id): id is string => Boolean(id)))];
}
