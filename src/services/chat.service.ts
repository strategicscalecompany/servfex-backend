import { prisma } from '../config/prisma';
import { DispatchError } from './dispatch.errors';
import { chatAllowed } from './execution.service';
import { emitToBookingRoom, emitUserEvent } from '../utils/realtime';
import { notifyUsers } from './notify.service';
import { uploadToCloudinary } from '../utils/cloudinary';

const MAX_BODY = 2000;
const MAX_IMAGE_CHARS = 8_000_000;
const PHONE_RE = /(?:\+91[\s-]?)?[6-9]\d{9}/;
const HUB_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type ChatSendInput =
  | string
  | {
      body?: string;
      kind?: string;
      image?: string;
      url?: string;
      latitude?: number;
      longitude?: number;
      label?: string;
    };

export function chatPreview(body: string | null | undefined): string {
  if (!body) return '';
  const trimmed = body.trim();
  if (!trimmed.startsWith('{')) return trimmed;
  try {
    const parsed = JSON.parse(trimmed) as { t?: string; u?: string; l?: string };
    if (parsed?.t === 'img') return 'Photo';
    if (parsed?.t === 'loc') return parsed.l ? `Location: ${parsed.l}` : 'Shared location';
    if (parsed?.t === 'url') return parsed.u || 'Link';
  } catch {
    // Plain text that happens to start with "{".
  }
  return trimmed;
}

function plainChatText(body: string): string | null {
  const trimmed = body.trim();
  if (!trimmed.startsWith('{')) return trimmed;
  try {
    const parsed = JSON.parse(trimmed) as { t?: string };
    if (parsed?.t) return null;
  } catch {
    // Plain text that happens to start with "{".
  }
  return trimmed;
}

/** Digits-only payload, ignoring spaces and common phone punctuation. */
function digitOnlyPayload(text: string): string | null {
  const compact = text.replace(/[\s+\-().]/g, '');
  if (!compact || !/^\d+$/.test(compact)) return null;
  return compact;
}

function containsFullPhoneNumber(text: string): boolean {
  return PHONE_RE.test(text.replace(/\s+/g, ''));
}

/**
 * Job chat: allow a short number such as 901, then silently refuse any further
 * digit sharing that would reconstruct a longer number or phone.
 */
async function shouldSilentlyBlockNumberShare(
  bookingId: string,
  senderUserId: string,
  body: string
): Promise<boolean> {
  const text = plainChatText(body);
  if (!text) return false;
  if (containsFullPhoneNumber(text)) return true;

  const currentDigits = digitOnlyPayload(text);
  if (!currentDigits) return false;
  if (currentDigits.length > 3) return true;

  const recent = await prisma.bookingMessage.findMany({
    where: { bookingId, senderUserId },
    orderBy: { createdAt: 'desc' },
    take: 20,
    select: { body: true, createdAt: true },
  });
  const windowStart = Date.now() - 30 * 60 * 1000;
  let priorDigits = '';
  for (const row of recent) {
    if (row.createdAt.getTime() < windowStart) break;
    const priorText = plainChatText(row.body);
    if (!priorText) continue;
    const prior = digitOnlyPayload(priorText);
    if (!prior) continue;
    priorDigits = prior + priorDigits;
  }
  return priorDigits.length + currentDigits.length > 3;
}

function httpUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new DispatchError('BAD_REQUEST', 'Enter a valid http or https link', 400);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new DispatchError('BAD_REQUEST', 'Enter a valid http or https link', 400);
  }
  return parsed.toString();
}

async function resolveStoredBody(
  role: 'CUSTOMER' | 'EXPERT' | 'OPERATIONS_MANAGER',
  raw: ChatSendInput
): Promise<{ body: string; preview: string }> {
  if (typeof raw === 'string' || raw == null) {
    const body = typeof raw === 'string' ? raw.trim() : '';
    if (body.length < 1) throw new DispatchError('BAD_REQUEST', 'Message cannot be empty', 400);
    if (body.length > MAX_BODY) throw new DispatchError('BAD_REQUEST', 'Message is too long', 400);
    return { body, preview: body };
  }

  const kind = String(raw.kind || (raw.image ? 'IMAGE' : raw.url ? 'LINK' : raw.latitude != null ? 'LOCATION' : 'TEXT')).toUpperCase();

  if (kind === 'TEXT') {
    const body = String(raw.body || '').trim();
    if (body.length < 1) throw new DispatchError('BAD_REQUEST', 'Message cannot be empty', 400);
    if (body.length > MAX_BODY) throw new DispatchError('BAD_REQUEST', 'Message is too long', 400);
    return { body, preview: body };
  }

  if (role === 'OPERATIONS_MANAGER') {
    throw new DispatchError('BAD_REQUEST', 'Support chat accepts text messages only', 400);
  }

  if (kind === 'IMAGE') {
    if (role !== 'CUSTOMER' && role !== 'EXPERT') {
      throw new DispatchError('FORBIDDEN', 'Images can be shared by the customer or professional', 403);
    }
    const image = String(raw.image || '').trim();
    if (!image.startsWith('data:image/') || image.length < 32) {
      throw new DispatchError('BAD_REQUEST', 'Attach a photo to send', 400);
    }
    if (image.length > MAX_IMAGE_CHARS) {
      throw new DispatchError('BAD_REQUEST', 'Photo is too large', 400);
    }
    const hosted = await uploadToCloudinary(image, 'servfex/chat');
    if (!hosted.startsWith('http')) {
      throw new DispatchError('UPLOAD_FAILED', 'Could not upload the photo. Try again.', 502);
    }
    const body = JSON.stringify({ v: 1, t: 'img', u: hosted });
    return { body, preview: 'Photo' };
  }

  if (kind === 'LINK') {
    if (role !== 'CUSTOMER') {
      throw new DispatchError('FORBIDDEN', 'Only the customer can share a link', 403);
    }
    const url = httpUrl(String(raw.url || raw.body || ''));
    const body = JSON.stringify({ v: 1, t: 'url', u: url });
    return { body, preview: url };
  }

  if (kind === 'LOCATION') {
    if (role !== 'CUSTOMER') {
      throw new DispatchError('FORBIDDEN', 'Only the customer can share a location', 403);
    }
    const lat = Number(raw.latitude);
    const lng = Number(raw.longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
      throw new DispatchError('BAD_REQUEST', 'Share a valid current location', 400);
    }
    if (lat === 0 && lng === 0) {
      throw new DispatchError('BAD_REQUEST', 'Share a valid current location', 400);
    }
    const label = String(raw.label || 'Current location').trim().slice(0, 120) || 'Current location';
    const body = JSON.stringify({ v: 1, t: 'loc', lat, lng, l: label });
    return { body, preview: `Location: ${label}` };
  }

  throw new DispatchError('BAD_REQUEST', 'Unsupported chat message', 400);
}

export async function bookingHasOpenSupportTicket(bookingId: string): Promise<boolean> {
  const open = await prisma.escalationTicket.findFirst({
    where: {
      bookingId,
      reason: 'CUSTOMER_SUPPORT',
      status: { in: ['OPEN', 'ACKNOWLEDGED', 'IN_PROGRESS'] },
    },
    select: { id: true },
  });
  if (open) return true;
  // Fallback if reason enum write differed — match by support actions.
  const byAction = await prisma.escalationTicket.findFirst({
    where: {
      bookingId,
      status: { in: ['OPEN', 'ACKNOWLEDGED', 'IN_PROGRESS'] },
      actions: { some: { action: { in: ['CUSTOMER_OPENED_SUPPORT', 'CUSTOMER_SUPPORT_UPDATE'] } } },
    },
    select: { id: true },
  });
  return Boolean(byAction);
}

async function hubIdsForOperationsManager(userId: string): Promise<string[]> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      role: true,
      managerProfile: { select: { kind: true, vendorId: true, zone: true } },
    },
  });
  if (!user?.managerProfile) return [];
  // BUSINESS_DEVELOPMENT managers share ManagerProfile but stay out of hub support chat.
  if (user.managerProfile.kind !== 'OPERATIONS') return [];

  const ids = new Set<string>();
  if (user.managerProfile.vendorId) ids.add(user.managerProfile.vendorId);

  const parts = (user.managerProfile.zone || '')
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);

  const vendors = await prisma.vendorProfile.findMany({
    select: { id: true, companyName: true, warehouseName: true },
  });
  const byId = new Map(vendors.map((v) => [v.id, v]));
  const byName = new Map<string, string>();
  for (const v of vendors) {
    if (v.warehouseName) byName.set(v.warehouseName.trim().toLowerCase(), v.id);
    if (v.companyName) byName.set(v.companyName.trim().toLowerCase(), v.id);
  }
  for (const part of parts) {
    if (HUB_UUID_RE.test(part) && byId.has(part)) ids.add(part);
    else {
      const named = byName.get(part.toLowerCase());
      if (named) ids.add(named);
    }
  }
  return [...ids];
}

async function hubManagerUserIds(vendorId: string | null | undefined): Promise<string[]> {
  if (!vendorId) return [];
  const managers = await prisma.managerProfile.findMany({
    where: {
      kind: 'OPERATIONS',
      user: { status: 'ACTIVE', deletedAt: null },
      OR: [{ vendorId }, { zone: { contains: vendorId } }],
    },
    select: { userId: true, zone: true, vendorId: true },
  });
  const ids = new Set<string>();
  for (const m of managers) {
    if (m.vendorId === vendorId) {
      ids.add(m.userId);
      continue;
    }
    const parts = (m.zone || '')
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean);
    if (parts.includes(vendorId)) ids.add(m.userId);
  }
  return [...ids];
}

async function resolveChatAccess(userId: string, bookingId: string) {
  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    select: {
      id: true,
      bookingNumber: true,
      status: true,
      vendorId: true,
      customer: { select: { userId: true } },
      employee: { select: { userId: true } },
      vendor: { select: { userId: true } },
    },
  });
  if (!booking) throw new DispatchError('NOT_FOUND', 'Booking not found', 404);

  if (booking.customer.userId === userId) {
    return { booking, role: 'CUSTOMER' as const, isManager: false };
  }
  if (booking.employee?.userId === userId) {
    return { booking, role: 'EXPERT' as const, isManager: false };
  }
  if (booking.vendor?.userId === userId) {
    // Partner owner can monitor; send as OPERATIONS_MANAGER for schema fit.
    return { booking, role: 'OPERATIONS_MANAGER' as const, isManager: true };
  }
  if (booking.vendorId) {
    const hubs = await hubIdsForOperationsManager(userId);
    if (hubs.includes(booking.vendorId)) {
      return { booking, role: 'OPERATIONS_MANAGER' as const, isManager: true };
    }
    // Last resort: manager profile directly assigned / zone-listed for this hub.
    const direct = await prisma.managerProfile.findFirst({
      where: {
        userId,
        kind: 'OPERATIONS',
        OR: [{ vendorId: booking.vendorId }, { zone: { contains: booking.vendorId } }],
      },
      select: { id: true },
    });
    if (direct) {
      return { booking, role: 'OPERATIONS_MANAGER' as const, isManager: true };
    }
  }
  throw new DispatchError('FORBIDDEN', 'You cannot access this conversation', 403);
}

export async function listBookingMessages(userId: string, bookingId: string, limit = 50) {
  const { booking } = await resolveChatAccess(userId, bookingId);

  const take = Math.min(Math.max(limit, 1), 100);
  const [latest, supportOpen] = await Promise.all([
    prisma.bookingMessage.findMany({
      where: { bookingId },
      orderBy: { createdAt: 'desc' },
      take,
      select: {
        id: true,
        senderUserId: true,
        senderRole: true,
        body: true,
        createdAt: true,
        readAt: true,
      },
    }),
    bookingHasOpenSupportTicket(bookingId),
  ]);
  const messages = latest.slice().reverse();
  const available = chatAllowed(booking.status) || supportOpen;
  return {
    bookingId,
    status: booking.status,
    chatAvailable: available,
    supportTicket: supportOpen,
    messages,
  };
}

export async function sendBookingMessage(
  userId: string,
  bookingId: string,
  rawBody: ChatSendInput,
  opts?: { forceSupport?: boolean }
) {
  const { booking, role } = await resolveChatAccess(userId, bookingId);
  const supportOpen = opts?.forceSupport || (await bookingHasOpenSupportTicket(bookingId));
  if (!chatAllowed(booking.status) && !supportOpen) {
    throw new DispatchError('CHAT_NOT_AVAILABLE', `Chat is not available while the booking is ${booking.status}`, 409);
  }

  const stored = await resolveStoredBody(role, rawBody);
  const body = stored.body;

  // Customer ↔ professional chat: silently drop number sharing. No error toast.
  if (!opts?.forceSupport && (role === 'CUSTOMER' || role === 'EXPERT')) {
    if (await shouldSilentlyBlockNumberShare(bookingId, userId, body)) {
      return null;
    }
  }

  const message = await prisma.bookingMessage.create({
    data: {
      bookingId,
      senderUserId: userId,
      senderRole: role,
      body,
    },
    select: {
      id: true,
      senderUserId: true,
      senderRole: true,
      body: true,
      createdAt: true,
    },
  });

  await prisma.booking.update({
    where: { id: bookingId },
    data: { lastChatAt: message.createdAt },
  });

  // Job chat stays between the customer and the assigned professional.
  // Hub managers are included only while a real support ticket is open.
  const supportThread = Boolean(supportOpen) || role === 'OPERATIONS_MANAGER';
  const managerIds = supportThread ? await hubManagerUserIds(booking.vendorId) : [];
  const peers = [
    booking.customer.userId,
    booking.employee?.userId,
    ...(supportThread ? [booking.vendor?.userId, ...managerIds] : []),
  ].filter((id): id is string => Boolean(id) && id !== userId);
  const uniquePeers = [...new Set(peers)];
  const payload = {
    bookingId,
    messageId: message.id,
    senderRole: message.senderRole,
    createdAt: message.createdAt.toISOString(),
  };
  emitUserEvent('booking:chat', payload, [...uniquePeers, userId]);
  emitToBookingRoom(bookingId, 'booking:chat', payload);

  if (uniquePeers.length) {
    const title =
      message.senderRole === 'OPERATIONS_MANAGER'
        ? `Support reply #${booking.bookingNumber}`
        : `New message #${booking.bookingNumber}`;
    void notifyUsers(uniquePeers, title, stored.preview.slice(0, 80), { bookingId, type: 'booking:chat' });
  }

  return message;
}

/** Older report-issue path marked DISPUTED without opening a CUSTOMER_SUPPORT ticket. */
async function backfillMissingDisputeTickets(hubIds: string[]) {
  const disputed = await prisma.booking.findMany({
    where: {
      vendorId: { in: hubIds },
      status: 'DISPUTED',
      escalations: {
        none: {
          reason: 'CUSTOMER_SUPPORT',
          status: { in: ['OPEN', 'ACKNOWLEDGED', 'IN_PROGRESS'] },
        },
      },
    },
    take: 20,
    select: {
      id: true,
      status: true,
      disputeReason: true,
      customer: { select: { user: { select: { id: true, name: true, phone: true } } } },
      employee: { select: { id: true, user: { select: { name: true, phone: true } } } },
      serviceFormattedAddress: true,
      address: { select: { addressLine1: true, city: true } },
    },
  });

  for (const b of disputed) {
    const note = (b.disputeReason || 'Customer reported an issue on this booking').slice(0, 500);
    await prisma.escalationTicket.create({
      data: {
        bookingId: b.id,
        reason: 'CUSTOMER_SUPPORT',
        status: 'OPEN',
        customerName: b.customer?.user?.name || 'Customer',
        customerPhone: b.customer?.user?.phone || '',
        professionalName: b.employee?.user?.name || null,
        professionalPhone: b.employee?.user?.phone || null,
        professionalId: b.employee?.id || null,
        orderLocation:
          b.serviceFormattedAddress ||
          [b.address?.addressLine1, b.address?.city].filter(Boolean).join(', ') ||
          null,
        orderStatusSnapshot: b.status,
        createdBy: b.customer?.user?.id || 'SYSTEM',
        actions: {
          create: {
            actorUserId: b.customer?.user?.id || 'SYSTEM',
            action: 'CUSTOMER_OPENED_SUPPORT',
            note,
          },
        },
      },
    });
  }
}

/** Recent hub conversations for BOM inbox. */
export async function listHubChatInbox(userId: string, hubIds: string[], limit = 40) {
  if (hubIds.length === 0) return [];
  const take = Math.min(Math.max(limit, 1), 80);
  await backfillMissingDisputeTickets(hubIds);
  const bookings = await prisma.booking.findMany({
    where: {
      vendorId: { in: hubIds },
      escalations: {
        some: {
          reason: 'CUSTOMER_SUPPORT',
          status: { in: ['OPEN', 'ACKNOWLEDGED', 'IN_PROGRESS'] },
        },
      },
    },
    orderBy: [{ lastChatAt: 'desc' }, { updatedAt: 'desc' }],
    take,
    select: {
      id: true,
      bookingNumber: true,
      status: true,
      scheduledDate: true,
      scheduledTimeSlot: true,
      lastChatAt: true,
      service: { select: { name: true } },
      package: { select: { name: true } },
      customer: { select: { user: { select: { name: true, phone: true } } } },
      employee: { select: { user: { select: { name: true } } } },
      messages: {
        orderBy: { createdAt: 'desc' },
        take: 1,
        select: { body: true, createdAt: true, senderRole: true },
      },
    },
  });

  const supportOpenIds = new Set(
    (
      await prisma.escalationTicket.findMany({
        where: {
          bookingId: { in: bookings.map((b) => b.id) },
          reason: 'CUSTOMER_SUPPORT',
          status: { in: ['OPEN', 'ACKNOWLEDGED', 'IN_PROGRESS'] },
        },
        select: { bookingId: true },
      })
    ).map((t) => t.bookingId)
  );

  return bookings.map((b) => {
    const last = b.messages[0] || null;
    const supportTicket = supportOpenIds.has(b.id);
    return {
      bookingId: b.id,
      bookingNumber: b.bookingNumber,
      status: b.status,
      scheduledDate: b.scheduledDate,
      scheduledTimeSlot: b.scheduledTimeSlot,
      serviceName: b.package?.name || b.service?.name || 'Service',
      customerName: b.customer?.user?.name || '',
      customerPhone: b.customer?.user?.phone || '',
      employeeName: b.employee?.user?.name || '',
      lastChatAt: b.lastChatAt?.toISOString() || last?.createdAt?.toISOString() || null,
      lastMessage: last?.body ? chatPreview(last.body) : null,
      lastSenderRole: last?.senderRole || null,
      chatAvailable: chatAllowed(b.status) || supportTicket,
      supportTicket,
    };
  });
}
