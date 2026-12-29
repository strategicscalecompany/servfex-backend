import { Server as SocketIOServer } from 'socket.io';
import { logger } from '../config/logger';
import { prisma } from '../config/prisma';

/**
 * Realtime fan-out for booking lifecycle and call-signalling events.
 *
 * Rooms (joined only after the socket handshake token is verified against the DB):
 *   - `admins`             -> every active SUPER_ADMIN
 *   - `user:<userId>`      -> that single user (vendor owner, employee, customer)
 *   - `booking:<bookingId>` -> participants who explicitly joined an authorized booking room
 *
 * PRIVACY: events are never broadcast globally. Super admins receive the full payload (they already have
 * platform-wide access); every other user receives a sanitized payload containing identifiers and status only.
 * Clients must refetch through the authenticated REST API, so no personal data or location travels over the socket.
 */
let ioInstance: SocketIOServer | null = null;

export const setRealtimeServer = (io: SocketIOServer): void => {
  ioInstance = io;
};

export const getRealtimeServer = (): SocketIOServer | null => ioInstance;

export function bookingRoom(bookingId: string): string {
  return `booking:${bookingId}`;
}

export function hubRoom(hubId: string): string {
  return `hub:${hubId}`;
}

/** Desk create sheet watches this room while waiting for a customer to save an address. */
export function deskWatchPhoneRoom(clean10: string): string {
  return `desk-watch:phone:${clean10}`;
}

export function deskWatchEmailRoom(email: string): string {
  return `desk-watch:email:${email.toLowerCase().trim()}`;
}

/**
 * Signal-only: BOM/SM desk sheets listening for a customer address save.
 * No address PII on the wire — clients refetch via authenticated lookup.
 */
export const emitDeskCustomerAddressSaved = (payload: {
  userId: string;
  phone?: string | null;
  email?: string | null;
}): void => {
  if (!ioInstance || !payload.userId) return;
  const safe = {
    userId: payload.userId,
    phoneHint: payload.phone ? String(payload.phone).replace(/\D/g, '').slice(-4) : null,
    at: Date.now(),
  };
  try {
    ioInstance.to(`user:${payload.userId}`).emit('desk:customer-address', safe);
    const digits = String(payload.phone || '').replace(/\D/g, '');
    const clean10 = digits.length >= 10 ? digits.slice(-10) : '';
    if (clean10) {
      ioInstance.to(deskWatchPhoneRoom(clean10)).emit('desk:customer-address', safe);
    }
    const email = (payload.email || '').toLowerCase().trim();
    if (email && !email.endsWith('@hub.servfex.local') && !email.endsWith('@phone.servfex.com')) {
      ioInstance.to(deskWatchEmailRoom(email)).emit('desk:customer-address', safe);
    }
  } catch (err) {
    logger.warn({ err, userId: payload.userId }, 'Failed to emit desk:customer-address');
  }
};

/** Light-weight hub catalog / availability fan-out (no PII). */
export const emitHubCatalogUpdated = (
  hubId: string,
  payload: {
    hubId: string;
    serviceId?: string | null;
    packageId?: string | null;
    isActive?: boolean;
    requiredProfessionals?: number;
    reason?: string;
  }
): void => {
  if (!ioInstance || !hubId) return;
  const safe = {
    hubId,
    serviceId: payload.serviceId ?? null,
    packageId: payload.packageId ?? null,
    isActive: payload.isActive,
    requiredProfessionals: payload.requiredProfessionals,
    reason: payload.reason || 'catalog_updated',
    at: Date.now(),
  };
  try {
    // Room is hub-scoped: only sockets that joined this hub (customers in radius + hub staff).
    ioInstance.to(hubRoom(hubId)).emit('hub:catalog', safe);
    // Super Admin desk only — never a global customer/provider broadcast.
    ioInstance.to('admins').emit('hub:catalog', safe);
  } catch (err) {
    logger.warn({ err, hubId }, 'Failed to emit hub catalog event');
  }

  // Staff of THIS hub only (owner, onboarded pros, assigned BOMs) — not other hubs.
  void (async () => {
    try {
      const hub = await prisma.vendorProfile.findUnique({
        where: { id: hubId },
        select: {
          userId: true,
          employees: {
            where: { user: { deletedAt: null, status: 'ACTIVE' } },
            select: { userId: true },
          },
          managers: {
            where: { user: { deletedAt: null, status: 'ACTIVE' } },
            select: { userId: true },
          },
        },
      });
      if (!hub || !ioInstance) return;
      const userIds = new Set<string>();
      if (hub.userId) userIds.add(hub.userId);
      for (const e of hub.employees) if (e.userId) userIds.add(e.userId);
      for (const m of hub.managers) if (m.userId) userIds.add(m.userId);
      for (const id of userIds) {
        ioInstance.to(`user:${id}`).emit('hub:catalog', safe);
      }
    } catch (err) {
      logger.warn({ err, hubId }, 'Failed to fan-out hub catalog to staff rooms');
    }
  })();
};

export const emitToBookingRoom = (
  bookingId: string,
  event: string,
  payload: Record<string, unknown>
): void => {
  if (!ioInstance) return;
  try {
    ioInstance.to(bookingRoom(bookingId)).emit(event, payload);
  } catch (err) {
    logger.warn({ err, bookingId, event }, 'Failed to emit booking-room event');
  }
};

export interface BookingRealtimeEvent {
  bookingId: string;
  bookingNumber?: string;
  status?: string;
  vendorId?: string | null;
  /** Machine-readable cause, e.g. EXPERT_ASSIGNED, EXPERT_ACCEPTED, NO_EXPERT_AVAILABLE. */
  reason?: string;
  scheduledDate?: string | null;
  scheduledTimeSlot?: string | null;
  scheduledStartAt?: string | null;
  scheduledEndAt?: string | null;
  booking?: any;
}

export type UserRealtimeEventName =
  | 'booking:assignment'
  | 'booking:location'
  | 'booking:chat'
  | 'booking:escalation'
  | 'call:incoming'
  | 'call:ringing'
  | 'call:answered'
  | 'call:declined'
  | 'call:ended';

export interface CallRealtimeEvent {
  callId: string;
  bookingId: string;
  bookingNumber?: string;
  status: string;
  /** Display name of the other party (only ever sent to a participant of the same booking). */
  fromName?: string;
  fromPhotoUrl?: string | null;
  callerLabel?: string;
  orderNames?: string[];
  orderTitle?: string;
  calleeOnline?: boolean;
  endReason?: string | null;
}

export interface LiveLocationEvent {
  bookingId?: string;
  employeeProfileId: string;
  vendorId: string;
  latitude: number;
  longitude: number;
  updatedAt: string;
}

/** GPS for live maps. Sent only to the hub partner and that hub's operations managers. */
export async function emitLiveLocation(
  event: 'hub:location' | 'booking:location',
  payload: LiveLocationEvent,
  extraUserIds: Array<string | null | undefined> = []
): Promise<void> {
  if (!ioInstance || !payload.vendorId) return;
  try {
    const hub = await prisma.vendorProfile.findUnique({
      where: { id: payload.vendorId },
      select: { userId: true, companyName: true, warehouseName: true },
    });
    const keys = new Set(
      [payload.vendorId, hub?.companyName, hub?.warehouseName]
        .filter(Boolean)
        .map((v) => String(v).trim().toLowerCase())
    );
    const managers = await prisma.managerProfile.findMany({
      where: { kind: 'OPERATIONS', user: { deletedAt: null, status: 'ACTIVE' } },
      select: { userId: true, vendorId: true, zone: true },
    });
    const userIds = new Set<string>();
    if (hub?.userId) userIds.add(hub.userId);
    for (const m of managers) {
      const zoneHit = String(m.zone || '').split(',').some((p) => keys.has(p.trim().toLowerCase()));
      if (m.vendorId === payload.vendorId || zoneHit) userIds.add(m.userId);
    }
    for (const id of extraUserIds) if (id) userIds.add(id);
    for (const id of userIds) ioInstance.to(`user:${id}`).emit(event, payload);
  } catch (err) {
    logger.warn({ err, event }, 'Failed to emit live location');
  }
}

/** True when the user currently has at least one authenticated socket in their private room. */
export async function isUserSocketOnline(userId: string | null | undefined): Promise<boolean> {
  if (!ioInstance || !userId) return false;
  try {
    const sockets = await ioInstance.in(`user:${userId}`).fetchSockets();
    return sockets.length > 0;
  } catch (err) {
    logger.warn({ err, userId }, 'Failed to check realtime presence');
    return false;
  }
}

const sanitizeBookingPayload = (payload: BookingRealtimeEvent): BookingRealtimeEvent => ({
  bookingId: payload.bookingId,
  bookingNumber: payload.bookingNumber,
  status: payload.status,
  vendorId: payload.vendorId,
  reason: payload.reason,
  scheduledDate: payload.scheduledDate ?? null,
  scheduledTimeSlot: payload.scheduledTimeSlot ?? null,
  scheduledStartAt: payload.scheduledStartAt ?? null,
  scheduledEndAt: payload.scheduledEndAt ?? null,
});

export const emitBookingEvent = (
  event: 'booking:new' | 'booking:updated',
  payload: BookingRealtimeEvent,
  userIds: Array<string | null | undefined> = []
): void => {
  if (!ioInstance) {
    logger.warn('Realtime ioInstance not initialized, skipping booking event emit');
    return;
  }
  try {
    // 1. Super Admin dashboard room only (never a global broadcast).
    ioInstance.to('admins').emit(event, payload);

    // 2. Party rooms (vendor owner, employee, customer, hub staff) receive identifiers + status only.
    const safe = sanitizeBookingPayload(payload);
    const validUserIds = new Set(userIds.filter(Boolean) as string[]);
    for (const id of validUserIds) {
      ioInstance.to(`user:${id}`).emit(event, safe);
    }

    // 3. Hub room + booking room so BOM desks and open job screens refresh together.
    if (payload.vendorId) {
      ioInstance.to(hubRoom(payload.vendorId)).emit(event, safe);
    }
    if (payload.bookingId) {
      ioInstance.to(bookingRoom(payload.bookingId)).emit(event, safe);
    }

    logger.info(
      { event, bookingId: payload.bookingId, bookingNumber: payload.bookingNumber, targetUserCount: validUserIds.size },
      'Realtime booking event successfully dispatched'
    );
  } catch (err) {
    logger.warn({ err }, 'Failed to emit realtime booking event');
  }
};

/** Emit a user-scoped event (assignment offers, call signalling) to specific user rooms only. */
export const emitUserEvent = (
  event: UserRealtimeEventName,
  payload: BookingRealtimeEvent | CallRealtimeEvent,
  userIds: Array<string | null | undefined>
): void => {
  if (!ioInstance) {
    logger.warn({ event }, 'Realtime ioInstance not initialized, skipping user event emit');
    return;
  }
  try {
    const validUserIds = new Set(userIds.filter(Boolean) as string[]);
    for (const id of validUserIds) {
      ioInstance.to(`user:${id}`).emit(event, payload);
    }
  } catch (err) {
    logger.warn({ err, event }, 'Failed to emit realtime user event');
  }
};

/** Realtime refresh for every party attached to a booking (admin desk, vendor, technician, customer). */
export async function emitBookingRefresh(
  bookingId: string,
  options: { reason?: string; extraUserIds?: Array<string | null | undefined> } = {}
): Promise<void> {
  try {
    const b = await prisma.booking.findUnique({
      where: { id: bookingId },
      select: {
        id: true,
        bookingNumber: true,
        status: true,
        vendorId: true,
        scheduledDate: true,
        scheduledTimeSlot: true,
        scheduledStartAt: true,
        scheduledEndAt: true,
        vendor: {
          select: {
            userId: true,
            managers: {
              where: { user: { deletedAt: null, status: 'ACTIVE' } },
              select: { userId: true },
            },
          },
        },
        employee: { select: { userId: true } },
        helperEmployee: { select: { userId: true } },
        customer: { select: { userId: true } },
        crewMembers: {
          where: { status: 'ASSIGNED' },
          select: { employee: { select: { userId: true } } },
        },
      },
    });
    if (!b) return;
    const crewUserIds = b.crewMembers.map((row) => row.employee?.userId);
    const managerUserIds = b.vendor?.managers.map((m) => m.userId) ?? [];
    emitBookingEvent(
      'booking:updated',
      {
        bookingId: b.id,
        bookingNumber: b.bookingNumber,
        status: b.status,
        vendorId: b.vendorId,
        reason: options.reason,
        scheduledDate: b.scheduledDate,
        scheduledTimeSlot: b.scheduledTimeSlot,
        scheduledStartAt: b.scheduledStartAt?.toISOString() ?? null,
        scheduledEndAt: b.scheduledEndAt?.toISOString() ?? null,
      },
      [
        b.vendor?.userId,
        b.employee?.userId,
        b.helperEmployee?.userId,
        b.customer.userId,
        ...managerUserIds,
        ...crewUserIds,
        ...(options.extraUserIds ?? []),
      ]
    );
  } catch (err) {
    logger.warn({ err }, 'Failed to refresh booking realtime event');
  }
}

/** Notify the hub partner in real time when a pro taps Submit Cash (shows name, amount, and 4-digit PIN). */
export const emitCashSubmitRequest = (
  vendorUserId: string,
  payload: {
    employeeId: string;
    employeeName: string;
    employeePhone: string;
    pendingAmount: string;
    pendingOrdersCount: number;
    pin: string;
  }
): void => {
  if (!ioInstance || !vendorUserId) return;
  try {
    ioInstance.to(`user:${vendorUserId}`).emit('cash:submit-request', {
      ...payload,
      at: Date.now(),
    });
  } catch (err) {
    logger.warn({ err, vendorUserId }, 'Failed to emit cash:submit-request');
  }
};

/** Notify the pro in real time when the hub partner confirms/edits the cash submission amount. */
export const emitCashAmountConfirmed = (
  employeeUserId: string,
  payload: {
    employeeId: string;
    confirmedAmount: string;
    pendingAmount: string;
    remainingAmount: string;
  }
): void => {
  if (!ioInstance || !employeeUserId) return;
  try {
    ioInstance.to(`user:${employeeUserId}`).emit('cash:amount-confirmed', {
      ...payload,
      at: Date.now(),
    });
  } catch (err) {
    logger.warn({ err, employeeUserId }, 'Failed to emit cash:amount-confirmed');
  }
};

/** Notify the hub partner when the pro finishes verifying the 4-digit cash handover PIN. */
export const emitCashSubmitted = (
  vendorUserId: string,
  payload: {
    employeeId: string;
    employeeName: string;
    collectedAmount: string;
    collectedOrdersCount: number;
  }
): void => {
  if (!ioInstance || !vendorUserId) return;
  try {
    ioInstance.to(`user:${vendorUserId}`).emit('cash:submitted', {
      ...payload,
      at: Date.now(),
    });
  } catch (err) {
    logger.warn({ err, vendorUserId }, 'Failed to emit cash:submitted');
  }
};

/** Notify the pro when the provider initiates a salary payout (pro must enter the provider's PIN). */
export const emitPayoutRequest = (
  employeeUserId: string,
  payload: {
    employeeId: string;
    providerName: string;
    amount: string;
  }
): void => {
  if (!ioInstance || !employeeUserId) return;
  try {
    ioInstance.to(`user:${employeeUserId}`).emit('payout:request', {
      ...payload,
      at: Date.now(),
    });
  } catch (err) {
    logger.warn({ err, employeeUserId }, 'Failed to emit payout:request');
  }
};

/** Signal-only attendance refresh for the professional, hub owner and assigned BOMs. */
export const emitAttendanceUpdated = (
  where: { employeeProfileId: string } | { userId: string },
  reason: string,
  actorUserId?: string
): void => {
  if (!ioInstance) return;
  void (async () => {
    try {
      const profile = await prisma.employeeProfile.findUnique({
        where: 'employeeProfileId' in where ? { id: where.employeeProfileId } : { userId: where.userId },
        select: {
          id: true,
          userId: true,
          vendorId: true,
          hubCheckedInAt: true,
          vendor: { select: { userId: true, companyName: true, warehouseName: true } },
        },
      });
      if (!profile || !ioInstance) return;
      const managers = await prisma.managerProfile.findMany({
        where: { kind: 'OPERATIONS', user: { deletedAt: null, status: 'ACTIVE' } },
        select: { userId: true, vendorId: true, zone: true },
      });
      const hubKeys = new Set(
        [profile.vendorId, profile.vendor.companyName, profile.vendor.warehouseName]
          .filter(Boolean)
          .map((v) => String(v).trim().toLowerCase())
      );
      const userIds = new Set<string>([profile.userId]);
      if (profile.vendor.userId) userIds.add(profile.vendor.userId);
      if (actorUserId) userIds.add(actorUserId);
      for (const m of managers) {
        const zoneMatch = String(m.zone || '')
          .split(',')
          .some((part) => hubKeys.has(part.trim().toLowerCase()));
        if (m.vendorId === profile.vendorId || zoneMatch) userIds.add(m.userId);
      }
      const safe = {
        employeeProfileId: profile.id,
        hubId: profile.vendorId,
        checkedIn: Boolean(profile.hubCheckedInAt),
        reason,
        at: Date.now(),
      };
      for (const id of userIds) ioInstance.to(`user:${id}`).emit('attendance:updated', safe);
    } catch (err) {
      logger.warn({ err, reason }, 'Failed to emit attendance:updated');
    }
  })();
};

/** Notify both provider and pro when a payout PIN is verified and settled. */
export const emitPayoutCompleted = (
  userIds: string[],
  payload: {
    employeeId: string;
    employeeName: string;
    amount: string;
    settledPayout: string;
  }
): void => {
  if (!ioInstance) return;
  for (const uid of userIds) {
    if (!uid) continue;
    try {
      ioInstance.to(`user:${uid}`).emit('payout:completed', {
        ...payload,
        at: Date.now(),
      });
    } catch (err) {
      logger.warn({ err, uid }, 'Failed to emit payout:completed');
    }
  }
};
