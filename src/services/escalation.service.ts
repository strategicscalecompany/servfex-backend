import { EscalationStatus } from '@prisma/client';
import { prisma } from '../config/prisma';
import { env } from '../config/env';
import { logger } from '../config/logger';
import { DispatchError } from './dispatch.errors';
import { emitUserEvent } from '../utils/realtime';
import { notifyUsers } from './notify.service';
import { sendPushToUserIds } from './push.service';

const UNANSWERED_CALL_MS = 60_000;
const unansweredTimers = new Map<string, NodeJS.Timeout>();

const OPEN_STATUSES: EscalationStatus[] = ['OPEN', 'ACKNOWLEDGED', 'IN_PROGRESS'];

async function hubManagerUserIds(vendorId: string | null | undefined): Promise<string[]> {
  if (!vendorId) {
    const managers = await prisma.user.findMany({
      where: { role: 'OPERATIONS_MANAGER', status: 'ACTIVE', deletedAt: null },
      select: { id: true },
    });
    return managers.map((m) => m.id);
  }
  const managers = await prisma.managerProfile.findMany({
    where: { vendorId, kind: 'OPERATIONS', user: { status: 'ACTIVE', deletedAt: null } },
    select: { userId: true },
  });
  return managers.map((m) => m.userId);
}

export async function createMissedCallEscalation(bookingId: string, callAttemptCount: number) {
  const existing = await prisma.escalationTicket.findFirst({
    where: { bookingId, reason: 'MISSED_CALLS', status: { in: OPEN_STATUSES } },
  });
  if (existing) {
    return prisma.escalationTicket.update({
      where: { id: existing.id },
      data: { callAttemptCount },
    });
  }

  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    include: {
      customer: { include: { user: { select: { id: true, name: true, phone: true } } } },
      employee: { include: { user: { select: { id: true, name: true, phone: true } } } },
      address: { select: { addressLine1: true, city: true } },
      vendor: { select: { userId: true } },
    },
  });
  if (!booking) return null;

  const ticket = await prisma.escalationTicket.create({
    data: {
      bookingId,
      reason: 'MISSED_CALLS',
      status: 'OPEN',
      callAttemptCount,
      customerName: booking.customer.user.name,
      customerPhone: booking.customer.user.phone || '',
      professionalName: booking.employee?.user.name || null,
      professionalPhone: booking.employee?.phone || booking.employee?.user.phone || null,
      professionalId: booking.employeeId,
      orderLocation: booking.serviceFormattedAddress || booking.address.addressLine1,
      orderStatusSnapshot: booking.status,
      createdBy: 'SYSTEM',
      actions: {
        create: {
          actorUserId: 'SYSTEM',
          action: 'CREATED',
          note: `Automatic escalation after ${callAttemptCount} unanswered professional-to-customer calls`,
        },
      },
    },
  });

  const managers = await hubManagerUserIds(booking.vendorId);
  await notifyUsers(
    managers,
    `Escalation: unanswered calls #${booking.bookingNumber}`,
    `${booking.customer.user.name} did not answer ${callAttemptCount} calls from ${booking.employee?.user.name || 'the professional'}. Contact the customer and unblock the job.`,
    { bookingId, ticketId: ticket.id, type: 'booking:escalation' }
  );
  emitUserEvent('booking:escalation', { bookingId, reason: 'MISSED_CALLS', status: 'OPEN' }, [
    ...managers,
    booking.employee?.userId,
    booking.vendor?.userId,
  ]);
  logger.info({ bookingId, ticketId: ticket.id, callAttemptCount }, 'Created missed-call escalation ticket');
  return ticket;
}

export async function recordCallOutcome(callId: string, outcome: 'MISSED' | 'ENDED' | 'DECLINED') {
  if (outcome === 'MISSED') {
    const claimed = await prisma.bookingCall.updateMany({
      where: { id: callId, status: 'RINGING' },
      data: {
        status: 'MISSED',
        endedAt: new Date(),
        endReason: 'Unanswered',
      },
    });
    const call = await prisma.bookingCall.findUnique({ where: { id: callId } });
    if (!call) {
      throw new Error('Call not found');
    }
    if (claimed.count === 0) return call;
    await recordMissedCallCount(call);
    return call;
  }

  const call = await prisma.bookingCall.update({
    where: { id: callId },
    data: {
      status: outcome,
      endedAt: new Date(),
      endReason: outcome,
    },
  });
  return call;
}

async function recordMissedCallCount(call: { id: string; bookingId: string; callerUserId: string }) {

  const booking = await prisma.booking.findUnique({
    where: { id: call.bookingId },
    select: { id: true, employee: { select: { userId: true } }, missedCallCount: true },
  });
  if (!booking?.employee) return call;
  if (call.callerUserId !== booking.employee.userId) return call;

  const missed = (booking.missedCallCount || 0) + 1;
  await prisma.booking.update({
    where: { id: booking.id },
    data: { missedCallCount: missed },
  });

  if (missed >= env.MISSED_CALL_ESCALATION_THRESHOLD) {
    await createMissedCallEscalation(booking.id, missed);
  }
  return call;
}

export function clearUnansweredCallTimeout(callId: string) {
  const timer = unansweredTimers.get(callId);
  if (timer) clearTimeout(timer);
  unansweredTimers.delete(callId);
}

export function scheduleUnansweredCallTimeout(callId: string) {
  if (!callId) return;
  clearUnansweredCallTimeout(callId);
  const timer = setTimeout(() => {
    unansweredTimers.delete(callId);
    void expireUnansweredCall(callId).catch((err) =>
      logger.warn({ err, callId }, 'Failed to expire unanswered call')
    );
  }, UNANSWERED_CALL_MS);
  timer.unref();
  unansweredTimers.set(callId, timer);
}

export function notifyCallClosed(
  call: { id: string; bookingId: string; callerUserId: string; calleeUserId: string },
  status: 'DECLINED' | 'MISSED' | 'ENDED',
  endReason: string,
  pushUserIds?: string[]
) {
  const declined = status === 'DECLINED';
  const missed = status === 'MISSED';
  emitUserEvent(
    declined ? 'call:declined' : 'call:ended',
    {
      callId: call.id,
      bookingId: call.bookingId,
      status,
      endReason,
    },
    [call.callerUserId, call.calleeUserId]
  );
  const recipients = pushUserIds ?? [call.callerUserId, call.calleeUserId];
  void sendPushToUserIds(recipients, {
    title: declined ? 'Call rejected' : missed ? 'Not answered' : 'Call ended',
    body: declined ? 'Call rejected' : missed ? 'Not answered' : 'Call ended',
    data: {
      type: declined ? 'call:declined' : 'call:ended',
      callId: call.id,
      bookingId: call.bookingId,
      status,
    },
  });
}

export async function expireUnansweredCall(callId: string): Promise<boolean> {
  clearUnansweredCallTimeout(callId);
  const call = await prisma.bookingCall.findUnique({
    where: { id: callId },
    select: {
      id: true,
      bookingId: true,
      callerUserId: true,
      calleeUserId: true,
      status: true,
    },
  });
  if (!call || call.status !== 'RINGING') return false;

  const updated = await recordCallOutcome(callId, 'MISSED');
  if (updated.status !== 'MISSED') return false;

  notifyCallClosed(call, 'MISSED', 'Unanswered');
  return true;
}

export async function sweepMissedRingingCalls(now = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - UNANSWERED_CALL_MS);
  const ringing = await prisma.bookingCall.findMany({
    where: { status: 'RINGING', startedAt: { lte: cutoff } },
    select: { id: true },
    take: 50,
  });
  let expired = 0;
  for (const call of ringing) {
    try {
      if (await expireUnansweredCall(call.id)) expired++;
    } catch (err) {
      logger.warn({ err, callId: call.id }, 'Failed to mark ringing call as missed');
    }
  }
  return expired;
}

async function resolveManagerHubIds(managerProfile: {
  vendorId?: string | null;
  zone?: string | null;
}): Promise<string[]> {
  const ids = new Set<string>();
  if (managerProfile.vendorId) ids.add(managerProfile.vendorId);
  const parts = String(managerProfile.zone || '')
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return [...ids];

  const vendors = await prisma.vendorProfile.findMany({
    select: { id: true, companyName: true, warehouseName: true },
  });
  const byId = new Map(vendors.map((v) => [v.id, v.id]));
  const byName = new Map<string, string>();
  for (const v of vendors) {
    if (v.warehouseName) byName.set(v.warehouseName.trim().toLowerCase(), v.id);
    if (v.companyName) byName.set(v.companyName.trim().toLowerCase(), v.id);
  }
  const uuidRe =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  for (const part of parts) {
    if (uuidRe.test(part) && byId.has(part)) ids.add(part);
    else {
      const match = byName.get(part.toLowerCase());
      if (match) ids.add(match);
    }
  }
  return [...ids];
}

export async function listEscalationsForActor(userId: string, status?: string) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      role: true,
      managerProfile: { select: { vendorId: true, kind: true, zone: true } },
      vendorProfile: { select: { id: true } },
      employeeProfile: { select: { id: true, vendorId: true } },
    },
  });
  if (!user) throw new DispatchError('FORBIDDEN', 'Unauthorized', 403);

  const where: any = {};
  if (status) where.status = status;
  if (user.role === 'SUPER_ADMIN') {
    // platform-wide
  } else if (user.managerProfile) {
    const hubIds = await resolveManagerHubIds(user.managerProfile);
    if (hubIds.length === 0) {
      throw new DispatchError('HUB_NOT_ASSIGNED', 'This manager is not assigned to a hub yet', 403);
    }
    where.booking = { vendorId: hubIds.length === 1 ? hubIds[0] : { in: hubIds } };
  } else if (user.vendorProfile) {
    where.booking = { vendorId: user.vendorProfile.id };
  } else if (user.employeeProfile) {
    where.professionalId = user.employeeProfile.id;
  } else {
    throw new DispatchError('FORBIDDEN', 'You cannot view escalation tickets', 403);
  }

  return prisma.escalationTicket.findMany({
    where,
    include: {
      booking: { select: { id: true, bookingNumber: true, status: true, vendorId: true } },
      actions: { orderBy: { createdAt: 'asc' } },
    },
    orderBy: { createdAt: 'desc' },
    take: 50,
  });
}

export async function resolveEscalation(
  userId: string,
  ticketId: string,
  note: string,
  nextStatus: EscalationStatus = 'RESOLVED'
) {
  const ticket = await prisma.escalationTicket.findUnique({
    where: { id: ticketId },
    include: {
      booking: {
        select: {
          id: true,
          bookingNumber: true,
          vendorId: true,
          employee: { select: { userId: true } },
        },
      },
    },
  });
  if (!ticket) throw new DispatchError('NOT_FOUND', 'Escalation ticket not found', 404);

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { role: true, managerProfile: { select: { vendorId: true } }, vendorProfile: { select: { id: true } } },
  });
  const canResolve =
    user?.role === 'SUPER_ADMIN' ||
    user?.role === 'OPERATIONS_MANAGER' ||
    (user?.vendorProfile && user.vendorProfile.id === ticket.booking.vendorId);
  if (!canResolve) throw new DispatchError('FORBIDDEN', 'Only a hub operations manager can resolve this ticket', 403);

  const updated = await prisma.escalationTicket.update({
    where: { id: ticketId },
    data: {
      status: nextStatus,
      resolvedBy: userId,
      resolvedAt: nextStatus === 'RESOLVED' || nextStatus === 'CLOSED' ? new Date() : null,
      resolutionNote: note,
      actions: {
        create: {
          actorUserId: userId,
          action: nextStatus,
          note,
        },
      },
    },
    include: { actions: true, booking: { select: { bookingNumber: true } } },
  });

  await notifyUsers(
    [ticket.booking.employee?.userId],
    `Escalation resolved #${ticket.booking.bookingNumber}`,
    note || 'The hub operations manager contacted the customer. Continue the service workflow.',
    { bookingId: ticket.bookingId, ticketId, type: 'booking:escalation' }
  );
  emitUserEvent('booking:escalation', { bookingId: ticket.bookingId, reason: 'RESOLVED', status: nextStatus }, [
    ticket.booking.employee?.userId,
    userId,
  ]);
  return updated;
}
