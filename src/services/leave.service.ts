import { AttendanceDayStatus, LeaveRequestStatus } from '@prisma/client';
import { prisma } from '../config/prisma';
import { ymdInBookingTz, atLocalTime } from '../config/scheduling';
import { DispatchError } from './dispatch.errors';
import { estimatePayloadBytes, resolveHostedUrl } from '../utils/cloudinary';
import { notifyUsers } from './notify.service';

const MAX_PROOF_BYTES = 8 * 1024 * 1024;
const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;
const SHIFT_HOURS_PER_DAY = 9;

function assertYmd(value: string, field: string): string {
  const v = String(value || '').trim();
  if (!YMD_RE.test(v)) {
    throw new DispatchError('BAD_REQUEST', `${field} must be yyyy-MM-dd`, 400);
  }
  return v;
}

function daysInclusive(startYmd: string, endYmd: string): string[] {
  const out: string[] = [];
  const start = atLocalTime(startYmd, 0, 0);
  const end = atLocalTime(endYmd, 0, 0);
  for (let t = start.getTime(); t <= end.getTime(); t += 24 * 60 * 60 * 1000) {
    out.push(ymdInBookingTz(new Date(t)));
  }
  return out;
}

function daysInMonth(year: number, month1to12: number): number {
  return new Date(Date.UTC(year, month1to12, 0)).getUTCDate();
}

async function resolveProofUrls(proofImages: string[]): Promise<string[]> {
  const hosted: string[] = [];
  for (const raw of proofImages) {
    const payload = String(raw || '').trim();
    if (!payload) continue;
    if (estimatePayloadBytes(payload) > MAX_PROOF_BYTES) {
      throw new DispatchError('PAYLOAD_TOO_LARGE', 'Each proof file must be 8MB or smaller', 413);
    }
    const url = await resolveHostedUrl(payload, 'servfex/leave-proofs');
    if (!url) {
      throw new DispatchError('UPLOAD_FAILED', 'Could not store leave proof. Try again.', 502);
    }
    hosted.push(url);
  }
  if (hosted.length === 0) {
    throw new DispatchError('PROOF_REQUIRED', 'Upload at least one proof image or document', 400);
  }
  return hosted;
}

async function loadEmployeeForLeave(userId: string) {
  const profile = await prisma.employeeProfile.findUnique({
    where: { userId },
    select: {
      id: true,
      vendorId: true,
      user: { select: { name: true, status: true } },
      vendor: {
        select: {
          id: true,
          companyName: true,
          userId: true,
          managers: {
            where: { kind: 'OPERATIONS' },
            select: { userId: true },
          },
        },
      },
    },
  });
  if (!profile) {
    throw new DispatchError('FORBIDDEN', 'Only Working Professionals can request leave', 403);
  }
  if (profile.user.status === 'SUSPENDED') {
    throw new DispatchError('ACCOUNT_SUSPENDED', 'Your account is suspended. Contact BOM.', 403);
  }
  return profile;
}

export function serializeLeaveRequest(row: {
  id: string;
  employeeId: string;
  vendorId: string;
  startDateYmd: string;
  endDateYmd: string;
  reason: string;
  proofUrls: string[];
  status: LeaveRequestStatus;
  reviewedByUserId: string | null;
  reviewedAt: Date | null;
  reviewNote: string | null;
  createdAt: Date;
  updatedAt: Date;
  employee?: { user?: { name?: string | null; phone?: string | null } | null; phone?: string | null } | null;
}) {
  return {
    id: row.id,
    employeeId: row.employeeId,
    vendorId: row.vendorId,
    startDateYmd: row.startDateYmd,
    endDateYmd: row.endDateYmd,
    reason: row.reason,
    proofUrls: row.proofUrls,
    status: row.status,
    reviewedByUserId: row.reviewedByUserId,
    reviewedAt: row.reviewedAt,
    reviewNote: row.reviewNote,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    employeeName: row.employee?.user?.name || 'Professional',
    employeePhone: row.employee?.user?.phone || row.employee?.phone || '',
  };
}

/** Approved leave covering this IST calendar day blocks check-in and slot capacity. */
export async function findApprovedLeaveCoveringDate(employeeId: string, dateYmd: string) {
  return prisma.leaveRequest.findFirst({
    where: {
      employeeId,
      status: LeaveRequestStatus.APPROVED,
      startDateYmd: { lte: dateYmd },
      endDateYmd: { gte: dateYmd },
    },
    select: {
      id: true,
      startDateYmd: true,
      endDateYmd: true,
      reason: true,
    },
  });
}

export async function assertNotOnApprovedLeave(employeeId: string, now: Date = new Date()) {
  const today = ymdInBookingTz(now);
  const leave = await findApprovedLeaveCoveringDate(employeeId, today);
  if (leave) {
    throw new DispatchError(
      'ON_LEAVE',
      `You are on approved leave from ${leave.startDateYmd} to ${leave.endDateYmd}. Check-in opens after leave ends.`,
      403
    );
  }
}

export async function employeeIdsOnApprovedLeave(
  employeeIds: string[],
  dateYmd: string
): Promise<Set<string>> {
  if (employeeIds.length === 0) return new Set();
  const rows = await prisma.leaveRequest.findMany({
    where: {
      employeeId: { in: employeeIds },
      status: LeaveRequestStatus.APPROVED,
      startDateYmd: { lte: dateYmd },
      endDateYmd: { gte: dateYmd },
    },
    select: { employeeId: true },
  });
  return new Set(rows.map((r) => r.employeeId));
}

export async function recordAttendanceCheckIn(params: {
  employeeId: string;
  vendorId: string;
  at: Date;
  wasLate: boolean;
  selfieUrl?: string | null;
  equipmentUrls?: string[];
}) {
  const dateYmd = ymdInBookingTz(params.at);
  const photoPatch = {
    ...(params.selfieUrl ? { checkInSelfieUrl: params.selfieUrl } : {}),
    ...(params.equipmentUrls && params.equipmentUrls.length
      ? { checkInEquipmentUrls: params.equipmentUrls }
      : {}),
  };
  await prisma.attendanceDay.upsert({
    where: {
      employeeId_dateYmd: {
        employeeId: params.employeeId,
        dateYmd,
      },
    },
    create: {
      employeeId: params.employeeId,
      vendorId: params.vendorId,
      dateYmd,
      checkInAt: params.at,
      wasLate: params.wasLate,
      status: AttendanceDayStatus.PRESENT,
      workedMinutes: 0,
      ...photoPatch,
    },
    update: {
      checkInAt: params.at,
      wasLate: params.wasLate,
      status: AttendanceDayStatus.PRESENT,
      checkOutAt: null,
      workedMinutes: 0,
      wasForceCheckout: false,
      checkOutSelfieUrl: null,
      checkOutEquipmentUrls: [],
      ...photoPatch,
    },
  });
}

export async function recordAttendanceCheckOut(params: {
  employeeId: string;
  vendorId: string;
  checkInAt: Date | null;
  at: Date;
  wasForceCheckout?: boolean;
  selfieUrl?: string | null;
  equipmentUrls?: string[];
}) {
  const dateYmd = ymdInBookingTz(params.checkInAt || params.at);
  const checkInAt = params.checkInAt || params.at;
  const workedMinutes = Math.max(
    0,
    Math.round((params.at.getTime() - checkInAt.getTime()) / 60000)
  );
  await prisma.attendanceDay.upsert({
    where: {
      employeeId_dateYmd: {
        employeeId: params.employeeId,
        dateYmd,
      },
    },
    create: {
      employeeId: params.employeeId,
      vendorId: params.vendorId,
      dateYmd,
      checkInAt,
      checkOutAt: params.at,
      workedMinutes,
      wasForceCheckout: Boolean(params.wasForceCheckout),
      status: AttendanceDayStatus.PRESENT,
      ...(params.selfieUrl ? { checkOutSelfieUrl: params.selfieUrl } : {}),
      ...(params.equipmentUrls && params.equipmentUrls.length
        ? { checkOutEquipmentUrls: params.equipmentUrls }
        : {}),
    },
    update: {
      checkOutAt: params.at,
      workedMinutes,
      wasForceCheckout: Boolean(params.wasForceCheckout),
      status: AttendanceDayStatus.PRESENT,
      ...(params.selfieUrl ? { checkOutSelfieUrl: params.selfieUrl } : {}),
      ...(params.equipmentUrls && params.equipmentUrls.length
        ? { checkOutEquipmentUrls: params.equipmentUrls }
        : {}),
    },
  });
}

export async function requestLeave(params: {
  userId: string;
  startDateYmd: string;
  endDateYmd: string;
  reason: string;
  proofImages: string[];
}) {
  const startDateYmd = assertYmd(params.startDateYmd, 'startDateYmd');
  const endDateYmd = assertYmd(params.endDateYmd, 'endDateYmd');
  if (endDateYmd < startDateYmd) {
    throw new DispatchError('BAD_REQUEST', 'End date must be on or after start date', 400);
  }
  const reason = String(params.reason || '').trim();
  if (reason.length < 3) {
    throw new DispatchError('BAD_REQUEST', 'Leave reason must be at least 3 characters', 400);
  }
  if (reason.length > 2000) {
    throw new DispatchError('BAD_REQUEST', 'Leave reason is too long', 400);
  }

  const profile = await loadEmployeeForLeave(params.userId);
  const today = ymdInBookingTz(new Date());
  if (endDateYmd < today) {
    throw new DispatchError('BAD_REQUEST', 'Leave end date cannot be in the past', 400);
  }

  const overlap = await prisma.leaveRequest.findFirst({
    where: {
      employeeId: profile.id,
      status: { in: [LeaveRequestStatus.PENDING, LeaveRequestStatus.APPROVED] },
      startDateYmd: { lte: endDateYmd },
      endDateYmd: { gte: startDateYmd },
    },
    select: { id: true, status: true, startDateYmd: true, endDateYmd: true },
  });
  if (overlap) {
    throw new DispatchError(
      'LEAVE_OVERLAP',
      `You already have a ${overlap.status.toLowerCase()} leave from ${overlap.startDateYmd} to ${overlap.endDateYmd}`,
      409
    );
  }

  const proofUrls = await resolveProofUrls(params.proofImages || []);
  const created = await prisma.leaveRequest.create({
    data: {
      employeeId: profile.id,
      vendorId: profile.vendorId,
      startDateYmd,
      endDateYmd,
      reason,
      proofUrls,
      status: LeaveRequestStatus.PENDING,
    },
    include: {
      employee: { select: { phone: true, user: { select: { name: true, phone: true } } } },
    },
  });

  const bomIds = [
    profile.vendor.userId,
    ...profile.vendor.managers.map((m) => m.userId),
  ].filter(Boolean) as string[];
  if (bomIds.length) {
    void notifyUsers(
      bomIds,
      'Leave request',
      `${profile.user.name} requested leave ${startDateYmd} → ${endDateYmd}`,
      { type: 'attendance:leave_request', leaveRequestId: created.id, employeeProfileId: profile.id }
    );
  }

  return serializeLeaveRequest(created);
}

export async function listMyLeaveRequests(userId: string) {
  const profile = await loadEmployeeForLeave(userId);
  const rows = await prisma.leaveRequest.findMany({
    where: { employeeId: profile.id },
    orderBy: { createdAt: 'desc' },
    take: 50,
    include: {
      employee: { select: { phone: true, user: { select: { name: true, phone: true } } } },
    },
  });
  return rows.map(serializeLeaveRequest);
}

/** Hub partners and Operations Managers can review leave for the hubs they own or oversee. */
async function resolveLeaveReviewer(userId: string) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      role: true,
      vendorProfile: { select: { id: true } },
      managerProfile: { select: { vendorId: true, kind: true, zone: true } },
    },
  });
  if (user?.role === 'VENDOR' && user.vendorProfile) {
    return { hubIds: [user.vendorProfile.id], role: 'VENDOR' as const, label: 'Your hub partner' };
  }
  const manager = user?.managerProfile;
  if (user?.role !== 'OPERATIONS_MANAGER' || manager?.kind !== 'OPERATIONS') {
    throw new DispatchError('FORBIDDEN', 'Only hub partners and Operations Managers can review leave requests', 403);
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
  if (hubIds.size === 0) {
    throw new DispatchError('FORBIDDEN', 'No hub assigned to you', 403);
  }
  return { hubIds: [...hubIds], role: 'OPERATIONS_MANAGER' as const, label: 'BOM' };
}

export async function listHubLeaveRequests(managerUserId: string, status?: string, employeeId?: string) {
  const reviewer = await resolveLeaveReviewer(managerUserId);
  const statusFilter =
    status && Object.values(LeaveRequestStatus).includes(status as LeaveRequestStatus)
      ? (status as LeaveRequestStatus)
      : undefined;
  const rows = await prisma.leaveRequest.findMany({
    where: {
      vendorId: { in: reviewer.hubIds },
      ...(employeeId ? { employeeId } : {}),
      ...(statusFilter ? { status: statusFilter } : {}),
    },
    orderBy: { createdAt: 'desc' },
    take: 100,
    include: {
      employee: { select: { phone: true, user: { select: { name: true, phone: true } } } },
    },
  });
  const { bookingsAffectedByLeave } = await import('./crew.team');
  return Promise.all(rows.map(async (row) => {
    const affected = row.status === LeaveRequestStatus.PENDING
      ? await bookingsAffectedByLeave(row.employeeId, row.startDateYmd, row.endDateYmd)
      : [];
    return {
      ...serializeLeaveRequest(row),
      affectedBookings: affected.map((b) => ({
        id: b.id,
        bookingNumber: b.bookingNumber,
        scheduledDate: b.scheduledDate,
        serviceName: b.service.name,
      })),
    };
  }));
}

export async function getEmployeeMonthAttendance(actorUserId: string, employeeId: string, monthYmd?: string) {
  const reviewer = await resolveLeaveReviewer(actorUserId);
  const employee = await prisma.employeeProfile.findFirst({
    where: { id: employeeId, vendorId: { in: reviewer.hubIds } },
    select: { id: true, vendorId: true },
  });
  if (!employee) throw new DispatchError('NOT_FOUND', 'Professional not found on your hubs', 404);
  return buildMonthAttendance(employee, monthYmd, false);
}

/** Clears the old same-day leave block, which used to stay on after leave ended. */
export async function releaseExpiredLeaveBlocks(now: Date = new Date()): Promise<number> {
  const blocked = await prisma.employeeProfile.findMany({
    where: { bomUnavailableAt: { not: null } },
    select: { id: true, bomUnavailableAt: true },
    take: 500,
  });
  if (blocked.length === 0) return 0;
  const leaves = await prisma.leaveRequest.findMany({
    where: { employeeId: { in: blocked.map((b) => b.id) }, status: LeaveRequestStatus.APPROVED },
    select: { employeeId: true, reviewedAt: true, startDateYmd: true, endDateYmd: true },
  });
  const today = ymdInBookingTz(now);
  let released = 0;
  for (const emp of blocked) {
    const mine = leaves.filter((l) => l.employeeId === emp.id);
    const fromLeave = mine.some((l) => l.reviewedAt?.getTime() === emp.bomUnavailableAt?.getTime());
    const stillOnLeave = mine.some((l) => l.startDateYmd <= today && l.endDateYmd >= today);
    if (!fromLeave || stillOnLeave) continue;
    const res = await prisma.employeeProfile.updateMany({
      where: { id: emp.id, bomUnavailableAt: emp.bomUnavailableAt },
      data: { bomUnavailableAt: null, isAvailable: true, acceptingRequests: true },
    });
    released += res.count;
  }
  return released;
}

export async function reviewLeaveRequest(params: {
  managerUserId: string;
  leaveRequestId: string;
  decision: 'APPROVED' | 'REJECTED';
  reviewNote?: string;
}) {
  const reviewer = await resolveLeaveReviewer(params.managerUserId);

  const leave = await prisma.leaveRequest.findUnique({
    where: { id: params.leaveRequestId },
    include: {
      employee: {
        select: {
          id: true,
          userId: true,
          vendorId: true,
          phone: true,
          user: { select: { name: true, phone: true } },
        },
      },
    },
  });
  if (!leave || !reviewer.hubIds.includes(leave.vendorId)) {
    throw new DispatchError('NOT_FOUND', 'Leave request not found', 404);
  }
  if (leave.status !== LeaveRequestStatus.PENDING) {
    throw new DispatchError('INVALID_STATE', `Leave is already ${leave.status.toLowerCase()}`, 409);
  }

  const now = new Date();
  const today = ymdInBookingTz(now);
  const approved = params.decision === 'APPROVED';

  const updated = await prisma.$transaction(async (tx) => {
    const claimed = await tx.leaveRequest.updateMany({
      where: { id: leave.id, status: LeaveRequestStatus.PENDING },
      data: {
        status: approved ? LeaveRequestStatus.APPROVED : LeaveRequestStatus.REJECTED,
        reviewedByUserId: params.managerUserId,
        reviewedAt: now,
        reviewNote: String(params.reviewNote || '').trim() || null,
      },
    });
    if (claimed.count !== 1) {
      throw new DispatchError('INVALID_STATE', 'This leave request was just reviewed by someone else', 409);
    }
    const row = await tx.leaveRequest.findUniqueOrThrow({
      where: { id: leave.id },
      include: {
        employee: { select: { phone: true, user: { select: { name: true, phone: true } } } },
      },
    });

    if (approved) {
      const days = daysInclusive(leave.startDateYmd, leave.endDateYmd);
      for (const dateYmd of days) {
        await tx.attendanceDay.upsert({
          where: {
            employeeId_dateYmd: { employeeId: leave.employeeId, dateYmd },
          },
          create: {
            employeeId: leave.employeeId,
            vendorId: leave.vendorId,
            dateYmd,
            status: AttendanceDayStatus.LEAVE,
            workedMinutes: 0,
          },
          update: {
            status: AttendanceDayStatus.LEAVE,
          },
        });
      }

      // Capacity and assignment check leave by date, so only end today's session here.
      if (leave.startDateYmd <= today && leave.endDateYmd >= today) {
        await tx.employeeProfile.update({
          where: { id: leave.employeeId },
          data: {
            hubCheckedInAt: null,
            hubCheckedOutAt: now,
            lastHubCheckOutAt: now,
            lateCheckInRequestedAt: null,
            postShiftReturnDeadlineAt: null,
            forceCheckInEvidenceRequiredAt: null,
            bomCheckoutUnlockedAt: null,
          },
        });
      }
    }

    return row;
  }, { maxWait: 10000, timeout: 30000 });

  void notifyUsers(
    [leave.employee.userId],
    approved ? 'Leave approved' : 'Leave rejected',
    approved
      ? `${reviewer.label} approved your leave ${leave.startDateYmd} → ${leave.endDateYmd}. Slots are closed and check-in is blocked for that period.`
      : `${reviewer.label} rejected your leave ${leave.startDateYmd} → ${leave.endDateYmd}.`,
    { type: 'attendance:leave_review', leaveRequestId: leave.id, status: params.decision }
  );

  let released = { moved: 0, unassigned: 0 };
  if (approved) {
    const { releaseJobsForLeave } = await import('./crew.team');
    released = await releaseJobsForLeave({
      employeeId: leave.employeeId,
      employeeName: leave.employee.user.name,
      startYmd: leave.startDateYmd,
      endYmd: leave.endDateYmd,
      actorUserId: params.managerUserId,
      actorRole: reviewer.role,
    }).catch((err) => {
      console.error('Failed to release jobs for approved leave', err);
      return released;
    });
  }

  return { ...serializeLeaveRequest(updated), movedBookings: released.moved, unassignedBookings: released.unassigned };
}

/**
 * Cancels an approved leave that still covers today or a future day.
 * Slot capacity reads APPROVED leave by date, so cancelling it puts the professional back in the pool.
 * Bookings already moved during approval stay where they are.
 */
export async function revokeLeaveRequest(params: {
  managerUserId: string;
  leaveRequestId: string;
}) {
  const reviewer = await resolveLeaveReviewer(params.managerUserId);
  const leave = await prisma.leaveRequest.findUnique({
    where: { id: params.leaveRequestId },
    include: {
      employee: {
        select: {
          id: true,
          userId: true,
          user: { select: { name: true } },
        },
      },
    },
  });
  if (!leave || !reviewer.hubIds.includes(leave.vendorId)) {
    throw new DispatchError('NOT_FOUND', 'Leave request not found', 404);
  }
  if (leave.status !== LeaveRequestStatus.APPROVED) {
    throw new DispatchError('INVALID_STATE', 'Only approved leave can be revoked', 409);
  }

  const now = new Date();
  const today = ymdInBookingTz(now);
  if (leave.endDateYmd < today) {
    throw new DispatchError('LEAVE_ENDED', 'This leave has already ended', 409);
  }

  const updated = await prisma.$transaction(async (tx) => {
    const claimed = await tx.leaveRequest.updateMany({
      where: { id: leave.id, status: LeaveRequestStatus.APPROVED },
      data: { status: LeaveRequestStatus.CANCELLED },
    });
    if (claimed.count !== 1) {
      throw new DispatchError('INVALID_STATE', 'This leave was just updated by someone else', 409);
    }

    const fromYmd = leave.startDateYmd > today ? leave.startDateYmd : today;
    const days = await tx.attendanceDay.findMany({
      where: {
        employeeId: leave.employeeId,
        dateYmd: { gte: fromYmd, lte: leave.endDateYmd },
        status: AttendanceDayStatus.LEAVE,
      },
      select: { id: true, checkInAt: true },
    });
    for (const day of days) {
      if (day.checkInAt) {
        await tx.attendanceDay.update({
          where: { id: day.id },
          data: { status: AttendanceDayStatus.PRESENT },
        });
      } else {
        await tx.attendanceDay.delete({ where: { id: day.id } });
      }
    }

    return tx.leaveRequest.findUniqueOrThrow({
      where: { id: leave.id },
      include: {
        employee: { select: { phone: true, user: { select: { name: true, phone: true } } } },
      },
    });
  }, { maxWait: 10000, timeout: 30000 });

  void notifyUsers(
    [leave.employee.userId],
    'Leave revoked',
    `${reviewer.label} revoked your leave ${leave.startDateYmd} → ${leave.endDateYmd}. You can check in, and slots for those dates are open again.`,
    { type: 'attendance:leave_review', leaveRequestId: leave.id, status: 'CANCELLED' }
  );

  return serializeLeaveRequest(updated);
}

export async function getMyMonthAttendance(userId: string, monthYmd?: string) {
  const profile = await loadEmployeeForLeave(userId);
  return buildMonthAttendance(profile, monthYmd, true);
}

async function buildMonthAttendance(
  profile: { id: string; vendorId: string },
  monthYmd: string | undefined,
  backfillIncentives: boolean
) {
  const today = ymdInBookingTz(new Date());
  const anchor = monthYmd && YMD_RE.test(monthYmd) ? monthYmd : today;
  const year = Number(anchor.slice(0, 4));
  const month = Number(anchor.slice(5, 7));
  const monthDays = daysInMonth(year, month);
  const monthPrefix = `${anchor.slice(0, 7)}-`;
  const monthStartYmd = `${anchor.slice(0, 7)}-01`;
  const monthEndYmd = `${anchor.slice(0, 7)}-${String(monthDays).padStart(2, '0')}`;

  const [days, approvedLeaves] = await Promise.all([
    prisma.attendanceDay.findMany({
      where: {
        employeeId: profile.id,
        dateYmd: { gte: monthStartYmd, lte: monthEndYmd },
      },
    }),
    prisma.leaveRequest.findMany({
      where: {
        employeeId: profile.id,
        status: LeaveRequestStatus.APPROVED,
        startDateYmd: { lte: monthEndYmd },
        endDateYmd: { gte: monthStartYmd },
      },
      select: { startDateYmd: true, endDateYmd: true },
    }),
  ]);

  const leaveDays = new Set<string>();
  for (const leave of approvedLeaves) {
    for (const d of daysInclusive(
      leave.startDateYmd < monthStartYmd ? monthStartYmd : leave.startDateYmd,
      leave.endDateYmd > monthEndYmd ? monthEndYmd : leave.endDateYmd
    )) {
      leaveDays.add(d);
    }
  }

  const byYmd = new Map(days.map((d) => [d.dateYmd, d]));
  let presentDays = 0;
  let lateCheckIns = 0;
  let loginMinutes = 0;
  let leaveDayCount = 0;

  const endCompare = today < monthEndYmd ? today : monthEndYmd;
  for (const d of daysInclusive(monthStartYmd, endCompare)) {
    if (leaveDays.has(d) || byYmd.get(d)?.status === AttendanceDayStatus.LEAVE) {
      leaveDayCount += 1;
      continue;
    }
    const row = byYmd.get(d);
    if (row?.checkInAt || row?.status === AttendanceDayStatus.PRESENT) {
      presentDays += 1;
      if (row.wasLate) lateCheckIns += 1;
      loginMinutes += row.workedMinutes || 0;
      // Still checked in today without checkout — count elapsed so far.
      if (!row.checkOutAt && row.checkInAt && d === today) {
        loginMinutes += Math.max(
          0,
          Math.round((Date.now() - new Date(row.checkInAt).getTime()) / 60000) - (row.workedMinutes || 0)
        );
      }
    }
  }

  // Absent = elapsed calendar days this month that are not present and not leave.
  const elapsedDays = daysInclusive(monthStartYmd, endCompare).length;
  const absentDays = Math.max(0, elapsedDays - presentDays - leaveDayCount);
  const totalShiftHours = monthDays * SHIFT_HOURS_PER_DAY;
  const loginHours = Math.round((loginMinutes / 60) * 10) / 10;

  const dayCells: Array<{
    day: number;
    dateYmd: string;
    status: 'PRESENT' | 'ABSENT' | 'LEAVE' | 'FUTURE';
  }> = [];
  for (const d of daysInclusive(monthStartYmd, monthEndYmd)) {
    const dayNum = Number(d.slice(8, 10));
    if (d > today) {
      dayCells.push({ day: dayNum, dateYmd: d, status: !backfillIncentives && leaveDays.has(d) ? 'LEAVE' : 'FUTURE' });
      continue;
    }
    if (leaveDays.has(d) || byYmd.get(d)?.status === AttendanceDayStatus.LEAVE) {
      dayCells.push({ day: dayNum, dateYmd: d, status: 'LEAVE' });
      continue;
    }
    const row = byYmd.get(d);
    if (row?.checkInAt || row?.status === AttendanceDayStatus.PRESENT) {
      dayCells.push({ day: dayNum, dateYmd: d, status: 'PRESENT' });
    } else {
      dayCells.push({ day: dayNum, dateYmd: d, status: 'ABSENT' });
    }
  }

  const {
    getMonthIncentiveProgress,
    ensureExpertIncentivePersisted,
  } = await import('./expert-incentive.service');
  const incentive = await getMonthIncentiveProgress({
    employeeId: profile.id,
    vendorId: profile.vendorId,
    monthYmd: monthStartYmd,
  });

  // When the expert qualifies, backfill incentive on this month's completed jobs.
  if (backfillIncentives && incentive.qualified && incentive.incentivePercent != null) {
    const monthStart = atLocalTime(monthStartYmd, 0, 0);
    const monthEndExclusive = atLocalTime(
      ymdInBookingTz(new Date(atLocalTime(monthEndYmd, 0, 0).getTime() + 24 * 60 * 60 * 1000)),
      0,
      0
    );
    const completed = await prisma.booking.findMany({
      where: {
        employeeId: profile.id,
        vendorId: profile.vendorId,
        status: 'COMPLETED',
        OR: [
          { scheduledDate: { gte: monthStartYmd, lte: monthEndYmd } },
          { updatedAt: { gte: monthStart, lt: monthEndExclusive } },
        ],
      },
      select: {
        id: true,
        vendorId: true,
        packageId: true,
        employeeId: true,
        totalAmount: true,
        expertIncentive: true,
        status: true,
        scheduledDate: true,
        scheduledStartAt: true,
        customerConfirmedAt: true,
        updatedAt: true,
      },
      take: 200,
    });
    await Promise.all(
      completed.map((row) => ensureExpertIncentivePersisted(row, { forceSync: true }))
    );
  }

  return {
    monthYmd: monthStartYmd,
    monthLabel: `${anchor.slice(0, 7)}`,
    daysInMonth: monthDays,
    presentDays,
    absentDays,
    leaveDays: leaveDayCount,
    lateCheckIns,
    loginHours,
    totalShiftHours,
    presentLabel: `${presentDays} / ${monthDays}`,
    loginHoursLabel: `${loginHours} / ${totalShiftHours}`,
    shiftHoursPerDay: incentive.shiftHoursPerDay || SHIFT_HOURS_PER_DAY,
    checkInStartHour: 9,
    maxWorkingDays: incentive.maxWorkingDays,
    requiredWorkingDays: incentive.requiredWorkingDays,
    requiredHours: incentive.requiredHours,
    incentivePercent: incentive.incentivePercent,
    incentiveLoginHours: incentive.loginHours,
    incentivePresentDays: incentive.presentDays,
    incentiveQualified: incentive.qualified,
    scheduleSource: incentive.scheduleSource,
    dayCells,
  };
}

