import { prisma } from '../config/prisma';
import { DispatchError } from './dispatch.errors';
import { getFirebaseAuth } from '../config/firebase';

const TERMINATION_DAYS = 90;

async function hubIdsForActor(userId: string) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      role: true,
      vendorProfile: { select: { id: true } },
      managerProfile: { select: { vendorId: true, kind: true, zone: true } },
    },
  });
  if (user?.role === 'VENDOR' && user.vendorProfile) return [user.vendorProfile.id];
  const manager = user?.managerProfile;
  if (user?.role !== 'OPERATIONS_MANAGER' || manager?.kind !== 'OPERATIONS') {
    throw new DispatchError('FORBIDDEN', 'Only the hub partner or BOM can manage this professional', 403);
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
  return [...hubIds];
}

async function loadManagedEmployee(actorUserId: string, employeeId: string) {
  const hubIds = await hubIdsForActor(actorUserId);
  const employee = await prisma.employeeProfile.findFirst({
    where: {
      vendorId: { in: hubIds },
      OR: [{ id: employeeId }, { userId: employeeId }],
    },
    select: {
      id: true,
      userId: true,
      vendorId: true,
      hubCheckedInAt: true,
      partnerSuspendedAt: true,
      terminationDueAt: true,
      user: { select: { name: true, status: true, firebaseUid: true, deletedAt: true } },
    },
  });
  if (!employee || employee.user.deletedAt) {
    throw new DispatchError('NOT_FOUND', 'Professional not found on your hubs', 404);
  }
  return employee;
}

function accountState(employee: {
  partnerSuspendedAt: Date | null;
  terminationDueAt: Date | null;
  user: { status: string };
}) {
  const due = employee.terminationDueAt;
  const daysLeft = due
    ? Math.max(0, Math.ceil((due.getTime() - Date.now()) / (24 * 60 * 60 * 1000)))
    : null;
  return {
    partnerSuspended: Boolean(employee.partnerSuspendedAt),
    terminationDueAt: due?.toISOString() || null,
    terminationDaysLeft: daysLeft,
    status: employee.user.status,
  };
}

async function suspendSession(employeeId: string, userId: string, checkedIn: boolean) {
  const now = new Date();
  await prisma.$transaction([
    prisma.employeeProfile.update({
      where: { id: employeeId },
      data: {
        partnerSuspendedAt: now,
        isAvailable: false,
        acceptingRequests: false,
        ...(checkedIn
          ? {
              hubCheckedInAt: null,
              hubCheckedOutAt: now,
              lastHubCheckOutAt: now,
            }
          : {}),
      },
    }),
    prisma.user.update({
      where: { id: userId },
      data: { status: 'SUSPENDED' },
    }),
  ]);
}

export async function suspendEmployee(actorUserId: string, employeeId: string) {
  const employee = await loadManagedEmployee(actorUserId, employeeId);
  if (employee.terminationDueAt) {
    throw new DispatchError('TERMINATION_PENDING', 'This professional is already in the 90-day termination period', 409);
  }
  if (employee.partnerSuspendedAt) return accountState(employee);
  await suspendSession(employee.id, employee.userId, Boolean(employee.hubCheckedInAt));
  return accountState({ ...employee, partnerSuspendedAt: new Date(), user: { status: 'SUSPENDED' } });
}

export async function unsuspendEmployee(actorUserId: string, employeeId: string) {
  const employee = await loadManagedEmployee(actorUserId, employeeId);
  if (employee.terminationDueAt) {
    throw new DispatchError('TERMINATION_PENDING', 'Cancel the termination before unsuspending', 409);
  }
  if (!employee.partnerSuspendedAt) {
    throw new DispatchError('NOT_SUSPENDED', 'This professional is not suspended by the hub', 409);
  }
  await prisma.$transaction([
    prisma.employeeProfile.update({
      where: { id: employee.id },
      data: { partnerSuspendedAt: null, isAvailable: true, acceptingRequests: true },
    }),
    prisma.user.update({
      where: { id: employee.userId },
      data: { status: 'ACTIVE' },
    }),
  ]);
  return accountState({ ...employee, partnerSuspendedAt: null, user: { status: 'ACTIVE' } });
}

export async function startEmployeeTermination(actorUserId: string, employeeId: string) {
  const employee = await loadManagedEmployee(actorUserId, employeeId);
  if (employee.terminationDueAt) return accountState(employee);
  const due = new Date(Date.now() + TERMINATION_DAYS * 24 * 60 * 60 * 1000);
  if (!employee.partnerSuspendedAt) {
    await suspendSession(employee.id, employee.userId, Boolean(employee.hubCheckedInAt));
  }
  await prisma.employeeProfile.update({
    where: { id: employee.id },
    data: { terminationDueAt: due, partnerSuspendedAt: employee.partnerSuspendedAt || new Date() },
  });
  return accountState({
    partnerSuspendedAt: employee.partnerSuspendedAt || new Date(),
    terminationDueAt: due,
    user: { status: 'SUSPENDED' },
  });
}

export async function cancelEmployeeTermination(actorUserId: string, employeeId: string) {
  const employee = await loadManagedEmployee(actorUserId, employeeId);
  if (!employee.terminationDueAt) {
    throw new DispatchError('NOT_PENDING', 'This professional is not in a termination period', 409);
  }
  await prisma.$transaction([
    prisma.employeeProfile.update({
      where: { id: employee.id },
      data: { terminationDueAt: null, partnerSuspendedAt: null, isAvailable: true, acceptingRequests: true },
    }),
    prisma.user.update({
      where: { id: employee.userId },
      data: { status: 'ACTIVE' },
    }),
  ]);
  return accountState({ partnerSuspendedAt: null, terminationDueAt: null, user: { status: 'ACTIVE' } });
}

/** Ends accounts whose 90-day termination notice has finished. */
export async function finishDueTerminations(now: Date = new Date()): Promise<number> {
  const due = await prisma.employeeProfile.findMany({
    where: { terminationDueAt: { lte: now } },
    select: {
      id: true,
      userId: true,
      user: { select: { firebaseUid: true } },
      bookings: {
        where: { status: { in: ['ASSIGNED', 'ACCEPTED', 'IN_PROGRESS', 'ON_THE_WAY', 'ARRIVED'] } },
        select: { id: true },
        take: 1,
      },
    },
    take: 50,
  });
  let finished = 0;
  for (const employee of due) {
    if (employee.bookings.length > 0) continue;
    if (employee.user.firebaseUid) {
      try {
        await getFirebaseAuth().deleteUser(employee.user.firebaseUid);
      } catch {
        // Account can still be closed if the auth user is already gone.
      }
    }
    await prisma.$transaction(async (tx) => {
      await tx.booking.updateMany({ where: { employeeId: employee.id }, data: { employeeId: null } });
      await tx.employeeProfile.delete({ where: { id: employee.id } });
      await tx.user.delete({ where: { id: employee.userId } });
    });
    finished += 1;
  }
  return finished;
}
