import { BookingStatus } from '@prisma/client';
import { prisma } from '../config/prisma';
import { env } from '../config/env';
import { logger } from '../config/logger';
import { atLocalTime, ymdInBookingTz } from '../config/scheduling';
import { DispatchError } from './dispatch.errors';
import {
  CHATTABLE_STATUSES,
  CALLABLE_STATUSES,
  START_OTP_ELIGIBLE_STATUSES,
  TRACKABLE_STATUSES,
  addSeconds,
  haversineKm,
  isValidCoordinate,
} from './dispatch.rules';
import {
  generateCompletionOtp,
  generateStartOtp,
  isValidCompletionOtp,
  isValidStartOtp,
  normalizeCompletionOtp,
  normalizeStartOtp,
} from '../utils/start-otp';
import { buildUpiPaymentUri, formatRupeeAmount, isValidUpiId, isValidUtr, normalizeUpiId, normalizeUtr } from '../utils/upi';
import { asDecimal } from '../utils/money';
import { bookingPayableAmount, finalizeBookingCoins } from './coins.service';
import { getDrivingDirections } from './directions.service';
import { emitBookingRefresh, emitLiveLocation, emitToBookingRoom, emitUserEvent } from '../utils/realtime';
import { notifyUsers } from './notify.service';
import { ensureCustomerReviewNotification } from './review-notification.service';
import {
  assertChainBeforePhotosReady,
  assertChainCompletionPhotosReady,
  loadVisitChain,
  sumChainAmount,
  syncSharedCompletionOtpToChain,
  syncSharedStartOtpToChain,
} from './booking-visit-chain';
import { estimatePayloadBytes, resolveHostedUrl } from '../utils/cloudinary';
import {
  assertNotOnApprovedLeave,
  recordAttendanceCheckIn,
  recordAttendanceCheckOut,
} from './leave.service';

function digitsOnlyPhone(raw?: string | null): string {
  return String(raw || '').replace(/\D/g, '');
}

async function resolveHubBomPhone(vendorId: string, companyName: string): Promise<string> {
  const vendor = await prisma.vendorProfile.findUnique({
    where: { id: vendorId },
    select: {
      warehousePhone: true,
      warehouseName: true,
      user: { select: { phone: true, status: true, deletedAt: true } },
      managers: {
        where: { kind: 'OPERATIONS', user: { status: 'ACTIVE', deletedAt: null } },
        take: 1,
        orderBy: { createdAt: 'asc' },
        select: { user: { select: { phone: true } } },
      },
    },
  });
  const linkedPhone = digitsOnlyPhone(vendor?.managers[0]?.user.phone);
  if (linkedPhone) return linkedPhone;

  const ops = await prisma.managerProfile.findMany({
    where: { kind: 'OPERATIONS', user: { status: 'ACTIVE', deletedAt: null } },
    select: { zone: true, vendorId: true, user: { select: { phone: true } } },
  });
  const hints = new Set(
    [vendorId, companyName, vendor?.warehouseName || '']
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean)
  );
  for (const manager of ops) {
    if (manager.vendorId === vendorId) {
      const phone = digitsOnlyPhone(manager.user.phone);
      if (phone) return phone;
    }
    const parts = String(manager.zone || '')
      .split(',')
      .map((p) => p.trim().toLowerCase())
      .filter(Boolean);
    if (parts.some((p) => hints.has(p))) {
      const phone = digitsOnlyPhone(manager.user.phone);
      if (phone) return phone;
    }
  }

  const warehousePhone = digitsOnlyPhone(vendor?.warehousePhone);
  const ownerPhone =
    vendor?.user?.status === 'ACTIVE' && !vendor.user.deletedAt
      ? digitsOnlyPhone(vendor.user.phone)
      : '';
  return warehousePhone || ownerPhone;
}

const DEFAULT_WORK_RADIUS_METERS = 200;
const MAX_CHECK_IN_SELFIE_BYTES = 8 * 1024 * 1024;
const MIN_EQUIPMENT_PHOTOS = 10;
const MAX_EQUIPMENT_PHOTOS = 20;
const MAX_EQUIPMENT_PHOTO_BYTES = 8 * 1024 * 1024;

function requiresEquipmentHandover(expertKind: string | null | undefined): boolean {
  return String(expertKind || 'SERVICE_PROFESSIONAL') !== 'SALES_MANAGER';
}

async function resolveCheckInSelfieUrl(
  selfieImage: string,
  folder = 'servfex/check-in-selfies',
  requiredMessage = 'A check-in selfie is required'
): Promise<string> {
  const payload = String(selfieImage || '').trim();
  if (!payload) {
    throw new DispatchError('SELFIE_REQUIRED', requiredMessage, 400);
  }
  if (estimatePayloadBytes(payload) > MAX_CHECK_IN_SELFIE_BYTES) {
    throw new DispatchError('PAYLOAD_TOO_LARGE', 'Selfie must be 8MB or smaller', 413);
  }
  const hosted = await resolveHostedUrl(payload, folder);
  if (!hosted) {
    throw new DispatchError('SELFIE_UPLOAD_FAILED', 'Could not store selfie. Try again.', 502);
  }
  return hosted;
}

async function resolveEquipmentPhotoUrls(images: unknown, folder: string): Promise<string[]> {
  const list = Array.isArray(images) ? images : [];
  const cleaned = list.map((item) => String(item || '').trim()).filter(Boolean);
  if (cleaned.length < MIN_EQUIPMENT_PHOTOS) {
    throw new DispatchError(
      'EQUIPMENT_PHOTOS_REQUIRED',
      `Capture at least ${MIN_EQUIPMENT_PHOTOS} equipment photos`,
      400
    );
  }
  if (cleaned.length > MAX_EQUIPMENT_PHOTOS) {
    throw new DispatchError(
      'TOO_MANY_PHOTOS',
      `You can add up to ${MAX_EQUIPMENT_PHOTOS} equipment photos`,
      400
    );
  }
  const hosted: string[] = [];
  for (let i = 0; i < cleaned.length; i += 1) {
    const payload = cleaned[i];
    if (estimatePayloadBytes(payload) > MAX_EQUIPMENT_PHOTO_BYTES) {
      throw new DispatchError(
        'PAYLOAD_TOO_LARGE',
        `Equipment photo ${i + 1} must be 8MB or smaller`,
        413
      );
    }
    const url = await resolveHostedUrl(payload, folder);
    if (!url) {
      throw new DispatchError(
        'EQUIPMENT_UPLOAD_FAILED',
        'Could not store equipment photos. Try again.',
        502
      );
    }
    hosted.push(url);
  }
  return hosted;
}

async function resolveEquipmentIfRequired(
  expertKind: string | null | undefined,
  images: unknown,
  folder: string
): Promise<string[]> {
  if (!requiresEquipmentHandover(expertKind)) return [];
  return resolveEquipmentPhotoUrls(images, folder);
}
/** Checkout allowed anytime after check-in once jobs are done (ops may end early). */
const MIN_SHIFT_HOURS = 0;
/**
 * Hub day is 09:00–18:00 IST (not “check-in + N hours”).
 * SHIFT_HOURS is the nominal length for client display / copy.
 * Force checkout + suspend runs at 21:00 IST (not 18:30).
 */
export const CHECK_IN_START_HOUR = 9;
export const SHIFT_END_HOUR = 18;
/** Night cutoff: idle pros who miss hub checkout are force-checked-out + suspended. */
export const FORCE_CHECKOUT_HOUR = 21;
export const SHIFT_HOURS = SHIFT_END_HOUR - CHECK_IN_START_HOUR; // 9
/** Minutes after 18:00 IST until force checkout (18:00 → 21:00 = 180m). */
export const POST_SHIFT_RETURN_MINUTES = (FORCE_CHECKOUT_HOUR - SHIFT_END_HOUR) * 60;
/**
 * If a field job ends after 21:00 IST, give this short return window before punish.
 * (Not the full 18:00→21:00 window.)
 */
export const LATE_JOB_RETURN_MINUTES = 30;
/** @deprecated Use POST_SHIFT_RETURN_MINUTES; kept for older clients reading graceHours. */
export const GRACE_HOURS = POST_SHIFT_RETURN_MINUTES / 60;
export const CHECK_IN_GRACE_MINUTES = 30;
/** Not checked in by this IST hour → Absent for BOM roster (force check-in still allowed). */
export const ABSENT_CUTOFF_HOUR = 12;
export const ACTIVE_FIELD_JOB_STATUSES = ['ON_THE_WAY', 'ARRIVED', 'IN_PROGRESS'] as const;

export type CheckInWindowPhase = 'too_early' | 'open' | 'late';

export function getCheckInWindowBounds(now: Date = new Date()) {
  const ymd = ymdInBookingTz(now);
  const windowStart = atLocalTime(ymd, 0, 0);
  const windowEnd = atLocalTime(ymd, CHECK_IN_START_HOUR, CHECK_IN_GRACE_MINUTES);
  return { ymd, windowStart, windowEnd };
}

function formatIstCheckInWindowLabel(windowStart: Date, windowEnd: Date): string {
  const opts: Intl.DateTimeFormatOptions = {
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
    timeZone: 'Asia/Kolkata',
  };
  const open = windowStart.toLocaleTimeString('en-IN', opts);
  const close = windowEnd.toLocaleTimeString('en-IN', opts);
  return `${open} – ${close} IST`;
}

/**
 * Check-in window from BOM Slots.
 * Pass employeeId so Start follows that pro's assigned subcategory/package schedules
 * (earliest among theirs + 30m grace). Without employeeId → hub category Start / 09:00.
 */
export async function getCheckInWindowBoundsForHub(
  vendorId: string | null | undefined,
  now: Date = new Date(),
  employeeId?: string | null
) {
  const ymd = ymdInBookingTz(now);
  if (!vendorId) return getCheckInWindowBounds(now);
  const {
    resolveHubCheckInStart,
    resolveEmployeeCheckInStart,
  } = await import('./hub-catalog-schedule.service');
  const hub = employeeId
    ? await resolveEmployeeCheckInStart({ vendorId, employeeId })
    : await resolveHubCheckInStart(vendorId);
  const startH = Math.floor(hub.dayStartMinute / 60);
  const startM = hub.dayStartMinute % 60;
  const scheduleStart = atLocalTime(ymd, startH, startM);
  const windowStart = atLocalTime(ymd, 0, 0);
  const windowEnd = new Date(scheduleStart.getTime() + hub.checkInGraceMinutes * 60 * 1000);
  return { ymd, windowStart, windowEnd };
}

export function classifyCheckInWindow(now: Date = new Date()): CheckInWindowPhase {
  const { windowStart, windowEnd } = getCheckInWindowBounds(now);
  if (now < windowStart) return 'too_early';
  if (now <= windowEnd) return 'open';
  return 'late';
}

export async function classifyCheckInWindowForHub(
  vendorId: string | null | undefined,
  now: Date = new Date(),
  employeeId?: string | null
): Promise<CheckInWindowPhase> {
  const { windowStart, windowEnd } = await getCheckInWindowBoundsForHub(vendorId, now, employeeId);
  if (now < windowStart) return 'too_early';
  if (now <= windowEnd) return 'open';
  return 'late';
}

/** True when the pro never checked in and local IST time is past noon. */
export function isAbsentAfterNoon(
  checkedIn: boolean,
  now: Date = new Date()
): boolean {
  if (checkedIn) return false;
  const ymd = ymdInBookingTz(now);
  const noon = atLocalTime(ymd, ABSENT_CUTOFF_HOUR, 0);
  return now.getTime() >= noon.getTime();
}

/**
 * Red profile for BOM: late/absent force check-in flag, or missed post-shift return (suspended).
 * Late force check-in keeps the card red even while the pro is checked in.
 */
export function hasAttendanceRedFlag(opts: {
  lateWorkerFlaggedAt?: Date | string | null;
  isSuspended?: boolean;
}): boolean {
  return Boolean(opts.lateWorkerFlaggedAt) || Boolean(opts.isSuspended);
}

export function computeShiftTiming(
  hubCheckedInAt: Date | string | null | undefined,
  now: Date = new Date(),
  postShiftReturnDeadlineAt?: Date | string | null
) {
  if (!hubCheckedInAt) {
    return {
      workedHours: 0,
      shiftEndsAt: null as Date | null,
      graceEndsAt: null as Date | null,
      isShiftOverdue: false,
      isInGrace: false,
      needsReturnToHub: false,
      canCheckOut: false,
    };
  }
  const checkInAt = new Date(hubCheckedInAt);
  const checkInMs = checkInAt.getTime();
  const workedHours = (now.getTime() - checkInMs) / (1000 * 60 * 60);
  // Fixed hub day end 18:00 IST on the check-in calendar day (09:00–18:00).
  const shiftEndsAt = atLocalTime(ymdInBookingTz(checkInAt), SHIFT_END_HOUR, 0);
  const isShiftOverdue = now.getTime() >= shiftEndsAt.getTime();
  const deadline = postShiftReturnDeadlineAt
    ? new Date(postShiftReturnDeadlineAt)
    : isShiftOverdue
      ? new Date(shiftEndsAt.getTime() + POST_SHIFT_RETURN_MINUTES * 60 * 1000)
      : null;
  const isInGrace = Boolean(
    isShiftOverdue && deadline && now.getTime() < deadline.getTime()
  );
  return {
    workedHours: Math.round(workedHours * 10) / 10,
    shiftEndsAt,
    graceEndsAt: deadline,
    isShiftOverdue,
    isInGrace,
    needsReturnToHub: isShiftOverdue,
    // Checkout opens at hub day end (18:00 IST). Return window runs until 21:00 IST force-checkout.
    canCheckOut: isShiftOverdue,
  };
}

export function isLateWorkerFlagged(lateWorkerFlaggedAt: Date | string | null | undefined): boolean {
  return Boolean(lateWorkerFlaggedAt);
}

export async function findActiveFieldJob(employeeProfileId: string) {
  return prisma.booking.findFirst({
    where: {
      OR: [{ employeeId: employeeProfileId }, { helperEmployeeId: employeeProfileId }, { extraCrewEmployeeIds: { has: employeeProfileId } }],
      status: { in: [...ACTIVE_FIELD_JOB_STATUSES] },
    },
    select: { id: true, bookingNumber: true, status: true },
  });
}

/**
 * Start (or keep) the return-to-hub window once the pro is past 18:00 IST and idle.
 * - Idle at/after 18:00: deadline is fixed 21:00 IST (force checkout + suspend).
 * - Left an active job after 21:00: short LATE_JOB_RETURN_MINUTES window from now.
 * Applies to self check-in and BOM force check-in alike — no exemption.
 */
export async function maybeStartPostShiftReturnGrace(employeeProfileId: string, now: Date = new Date()) {
  const profile = await prisma.employeeProfile.findUnique({
    where: { id: employeeProfileId },
    select: {
      id: true,
      hubCheckedInAt: true,
      postShiftReturnDeadlineAt: true,
    },
  });
  if (!profile?.hubCheckedInAt) return null;
  if (profile.postShiftReturnDeadlineAt) return profile.postShiftReturnDeadlineAt;

  const timing = computeShiftTiming(profile.hubCheckedInAt, now);
  if (!timing.isShiftOverdue || !timing.shiftEndsAt) return null;

  const activeJob = await findActiveFieldJob(employeeProfileId);
  if (activeJob) return null;

  const fixedForceCheckoutMs =
    timing.shiftEndsAt.getTime() + POST_SHIFT_RETURN_MINUTES * 60 * 1000; // 21:00 IST
  // Still before 21:00 → lock to 21:00. Already past 21:00 (job just finished) → short return window.
  const deadline = new Date(
    now.getTime() <= fixedForceCheckoutMs
      ? fixedForceCheckoutMs
      : now.getTime() + LATE_JOB_RETURN_MINUTES * 60 * 1000
  );

  await prisma.employeeProfile.update({
    where: { id: employeeProfileId },
    data: { postShiftReturnDeadlineAt: deadline },
  });
  return deadline;
}

/**
 * Call when a booking leaves active field statuses for an assigned pro.
 * If they are already past 18:00 IST, start the return window (until 21:00 IST).
 */
export async function onEmployeeLeftActiveFieldJob(employeeProfileId: string | null | undefined) {
  if (!employeeProfileId) return;
  await maybeStartPostShiftReturnGrace(employeeProfileId);
}

const LOCATION_STATUSES: BookingStatus[] = TRACKABLE_STATUSES;

export function communicationAllowed(status: BookingStatus): boolean {
  return CALLABLE_STATUSES.includes(status);
}

export function chatAllowed(status: BookingStatus): boolean {
  return CHATTABLE_STATUSES.includes(status);
}

export function trackingAllowed(status: BookingStatus, sharingEnabled: boolean): boolean {
  return sharingEnabled && LOCATION_STATUSES.includes(status);
}

export async function loadBookingParticipants(bookingId: string) {
  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    select: {
      id: true,
      bookingNumber: true,
      status: true,
      vendorId: true,
      employeeId: true,
      locationSharingEnabled: true,
      totalAmount: true,
      etaMinutes: true,
      professionalLastLatitude: true,
      professionalLastLongitude: true,
      professionalLastLocationAt: true,
      serviceLatitude: true,
      serviceLongitude: true,
      serviceFormattedAddress: true,
      address: { select: { latitude: true, longitude: true, addressLine1: true, city: true } },
      customer: { select: { userId: true, user: { select: { id: true, name: true, phone: true } } } },
      employee: {
        select: {
          id: true,
          userId: true,
          upiId: true,
          lastLatitude: true,
          lastLongitude: true,
          lastLocationAt: true,
          user: { select: { id: true, name: true } },
        },
      },
      vendor: { select: { userId: true, companyName: true } },
    },
  });
  if (!booking) throw new DispatchError('NOT_FOUND', 'Booking not found', 404);
  return booking;
}

export function assertParticipant(
  booking: { customer: { userId: string }; employee: { userId: string } | null },
  userId: string,
  role: 'CUSTOMER' | 'EXPERT' | 'EITHER'
): 'CUSTOMER' | 'EXPERT' {
  const isCustomer = booking.customer.userId === userId;
  const isExpert = booking.employee?.userId === userId;
  if (role === 'CUSTOMER' && !isCustomer) {
    throw new DispatchError('FORBIDDEN', 'Only the booking customer can perform this action', 403);
  }
  if (role === 'EXPERT' && !isExpert) {
    throw new DispatchError('FORBIDDEN', 'Only the assigned professional can perform this action', 403);
  }
  if (role === 'EITHER' && !isCustomer && !isExpert) {
    throw new DispatchError('FORBIDDEN', 'Only the customer and assigned professional can access this booking room', 403);
  }
  return isCustomer ? 'CUSTOMER' : 'EXPERT';
}

export async function setLocationSharing(bookingId: string, enabled: boolean): Promise<void> {
  await prisma.booking.updateMany({
    where: { id: bookingId },
    data: enabled
      ? { locationSharingEnabled: true }
      : {
          locationSharingEnabled: false,
          professionalLastLatitude: null,
          professionalLastLongitude: null,
          professionalLastLocationAt: null,
        },
  });
}

export async function pingProfessionalLocation(
  userId: string,
  bookingId: string,
  latitude: number,
  longitude: number
) {
  if (!isValidCoordinate(latitude, longitude)) {
    throw new DispatchError('BAD_REQUEST', 'Valid latitude and longitude are required', 400);
  }

  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    select: {
      id: true,
      status: true,
      locationSharingEnabled: true,
      professionalLastLocationAt: true,
      vendorId: true,
      employee: { select: { id: true, userId: true } },
      customer: { select: { userId: true } },
    },
  });
  if (!booking) throw new DispatchError('NOT_FOUND', 'Order not found', 404);
  if (booking.employee?.userId !== userId) {
    throw new DispatchError('FORBIDDEN', 'Only the assigned professional can share live location', 403);
  }
  if (!trackingAllowed(booking.status, booking.locationSharingEnabled)) {
    throw new DispatchError('TRACKING_NOT_AVAILABLE', 'Live location sharing is not active for this order', 409);
  }

  const now = new Date();
  const last = booking.professionalLastLocationAt?.getTime() ?? 0;
  if (now.getTime() - last < env.LOCATION_PING_MIN_INTERVAL_MS) {
    return { throttled: true as const, latitude, longitude, updatedAt: booking.professionalLastLocationAt };
  }

  const employeeId = booking.employee.id;
  try {
    // Sequential updates (not a multi-doc transaction): concurrent GPS pings from the
    // vendor app were racing Mongo transactions and surfacing as intermittent 500s.
    await prisma.booking.update({
      where: { id: bookingId },
      data: {
        professionalLastLatitude: latitude,
        professionalLastLongitude: longitude,
        professionalLastLocationAt: now,
      },
    });
    await prisma.employeeProfile.update({
      where: { id: employeeId },
      data: { lastLatitude: latitude, lastLongitude: longitude, lastLocationAt: now },
    });
  } catch {
    // Another in-flight ping likely won — treat as soft success so live tracking stays up.
    return {
      throttled: true as const,
      latitude,
      longitude,
      updatedAt: booking.professionalLastLocationAt ?? now,
    };
  }

  const locationPayload = {
    bookingId,
    employeeProfileId: employeeId,
    vendorId: booking.vendorId || '',
    latitude,
    longitude,
    updatedAt: now.toISOString(),
    reason: 'LOCATION_UPDATED',
  };
  emitUserEvent('booking:location', { bookingId, reason: 'LOCATION_UPDATED' }, [booking.customer.userId, userId]);
  emitToBookingRoom(bookingId, 'booking:location', locationPayload);
  if (booking.vendorId) {
    void emitLiveLocation('booking:location', locationPayload);
  }

  return { throttled: false as const, latitude, longitude, updatedAt: now };
}

export async function getTrackingSnapshot(userId: string, bookingId: string) {
  const booking = await loadBookingParticipants(bookingId);
  const isCustomer = booking.customer.userId === userId;
  const isExpert = booking.employee?.userId === userId;
  const isVendor = booking.vendor?.userId === userId;
  if (!isCustomer && !isExpert && !isVendor) {
    throw new DispatchError('FORBIDDEN', 'You cannot view tracking for this booking', 403);
  }

  const customerLat = booking.serviceLatitude ?? booking.address.latitude ?? null;
  const customerLng = booking.serviceLongitude ?? booking.address.longitude ?? null;
  const proLat = booking.professionalLastLatitude ?? booking.employee?.lastLatitude ?? null;
  const proLng = booking.professionalLastLongitude ?? booking.employee?.lastLongitude ?? null;
  const sharing = trackingAllowed(booking.status, booking.locationSharingEnabled);
  let remainingDistanceKm: number | null = null;
  let etaMinutes = booking.etaMinutes;
  let encodedPolyline: string | null = null;
  let routeSource: 'GOOGLE_DIRECTIONS' | 'OSRM' | 'HAVERSINE' | null = null;

  if (sharing && isValidCoordinate(customerLat, customerLng) && isValidCoordinate(proLat, proLng)) {
    const route = await getDrivingDirections(
      proLat as number,
      proLng as number,
      customerLat as number,
      customerLng as number
    );
    remainingDistanceKm = route.remainingDistanceKm;
    etaMinutes = route.etaMinutes;
    encodedPolyline = route.encodedPolyline;
    routeSource = route.source;
  }

  return {
    bookingId: booking.id,
    bookingNumber: booking.bookingNumber,
    status: booking.status,
    sharing,
    etaMinutes,
    remainingDistanceKm,
    encodedPolyline,
    routeSource,
    customer: sharing
      ? {
          latitude: customerLat,
          longitude: customerLng,
          label: booking.serviceFormattedAddress || booking.address.addressLine1,
        }
      : { latitude: null, longitude: null, label: null },
    professional: sharing
      ? {
          name: booking.employee?.user.name || 'Service professional',
          latitude: proLat,
          longitude: proLng,
          updatedAt: booking.professionalLastLocationAt || booking.employee?.lastLocationAt || null,
        }
      : null,
  };
}

function liveFourDigitPin(token: unknown): string | null {
  const value = typeof token === 'string' ? token.trim() : '';
  return /^\d{4}$/.test(value) ? value : null;
}

/** Unused visit PIN already stored on this booking or a contiguous sibling. */
function existingStartOtpFromChain(
  focus: { qrChallengeToken?: string | null; qrVerifiedAt?: Date | null },
  chain: Array<{ qrChallengeToken?: string | null; qrVerifiedAt?: Date | null }>
): string | null {
  if (focus.qrVerifiedAt) return null;
  const primary = chain[0];
  const fromPrimary = primary && !primary.qrVerifiedAt ? liveFourDigitPin(primary.qrChallengeToken) : null;
  if (fromPrimary) return fromPrimary;
  const fromFocus = liveFourDigitPin(focus.qrChallengeToken);
  if (fromFocus) return fromFocus;
  for (const row of chain) {
    if (row.qrVerifiedAt) continue;
    const pin = liveFourDigitPin(row.qrChallengeToken);
    if (pin) return pin;
  }
  return null;
}

function existingCompletionOtpFromChain(
  chain: Array<{ completionOtpToken?: string | null; completionOtpVerifiedAt?: Date | null }>
): string | null {
  for (const row of chain) {
    if (row.completionOtpVerifiedAt) continue;
    const pin = liveFourDigitPin(row.completionOtpToken);
    if (pin) return pin;
  }
  return null;
}

export async function issueStartOtp(bookingId: string, _forceNew = false) {
  const chain = await loadVisitChain(bookingId);
  // Always anchor OTP to the booking being opened (and its contiguous visit only).
  const focus =
    chain.find((c) => c.id === bookingId) ||
    chain[0] ||
    (await prisma.booking.findUnique({ where: { id: bookingId } }));
  if (!focus) throw new DispatchError('NOT_FOUND', 'Booking not found', 404);
  if (focus.qrVerifiedAt) {
    throw new DispatchError('OTP_ALREADY_USED', 'Start OTP has already been used', 400);
  }
  // Unused PINs stay fixed until used — never remint on customer reopen / BOM refresh.
  const existing = existingStartOtpFromChain(focus, chain);
  if (existing) {
    const needsSync = chain.some((row) => !row.qrVerifiedAt && row.qrChallengeToken !== existing);
    if (needsSync) {
      const expiresAt = addSeconds(new Date(), env.START_OTP_EXPIRY_MINUTES * 60);
      await syncSharedStartOtpToChain(bookingId, existing, expiresAt);
    }
    return existing;
  }
  const token = generateStartOtp();
  const expiresAt = addSeconds(new Date(), env.START_OTP_EXPIRY_MINUTES * 60);
  await syncSharedStartOtpToChain(bookingId, token, expiresAt);
  return token;
}

export async function verifyStartOtpForExpert(userId: string, bookingId: string, rawOtp: unknown) {
  const otp = normalizeStartOtp(rawOtp);
  const chain = await loadVisitChain(bookingId);
  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    include: { employee: { select: { userId: true } }, customer: { select: { userId: true } } },
  });
  if (!booking) throw new DispatchError('NOT_FOUND', 'Order not found', 404);
  if (booking.employee?.userId !== userId) {
    throw new DispatchError('FORBIDDEN', 'Only the assigned professional can verify the start PIN', 403);
  }
  const primary = chain[0] || booking;
  if (primary.qrVerifiedAt || booking.qrVerifiedAt) {
    throw new DispatchError('OTP_ALREADY_USED', 'This service has already been OTP-verified and started', 400);
  }
  if (!START_OTP_ELIGIBLE_STATUSES.includes(booking.status)) {
    throw new DispatchError(
      'INVALID_TRANSITION',
      'Confirm arrival before entering the customer start PIN',
      409
    );
  }
  if (booking.startOtpLockedUntil && booking.startOtpLockedUntil.getTime() > Date.now()) {
    const secs = Math.max(
      1,
      Math.ceil((booking.startOtpLockedUntil.getTime() - Date.now()) / 1000)
    );
    const mm = Math.floor(secs / 60);
    const ss = String(secs % 60).padStart(2, '0');
    throw new DispatchError(
      'OTP_LOCKED',
      `Too many incorrect PIN attempts. Cool-down ${mm}:${ss} — try again after that.`,
      429
    );
  }
  if (!isValidStartOtp(otp)) {
    throw new DispatchError('INVALID_OTP', 'Enter the 4-digit start OTP shown on the customer app', 400);
  }
  // Prefer this job's token; fall back to contiguous-visit primary only when truly chained.
  const expectedToken =
    booking.qrChallengeToken ||
    (chain.length >= 2 ? primary.qrChallengeToken : null);
  if (!expectedToken) {
    throw new DispatchError('BAD_REQUEST', 'No start OTP is active. Ask the customer to open the booking.', 400);
  }
  if (expectedToken !== otp) {
    const attempts = (booking.startOtpAttempts || 0) + 1;
    const locked = attempts >= env.START_OTP_MAX_ATTEMPTS;
    const lockUntil = locked
      ? addSeconds(new Date(), env.START_OTP_LOCKOUT_MINUTES * 60)
      : null;
    await prisma.booking.update({
      where: { id: bookingId },
      data: {
        startOtpAttempts: attempts,
        startOtpLockedUntil: lockUntil,
      },
    });
    const remaining = Math.max(0, env.START_OTP_MAX_ATTEMPTS - attempts);
    const lockSecs = env.START_OTP_LOCKOUT_MINUTES * 60;
    const lockLabel = `${Math.floor(lockSecs / 60)}:${String(lockSecs % 60).padStart(2, '0')}`;
    throw new DispatchError(
      locked ? 'OTP_LOCKED' : 'INVALID_OTP',
      locked
        ? `Too many incorrect PIN attempts. Cool-down ${lockLabel} — try again after that.`
        : `Start OTP does not match. ${remaining} attempt${remaining === 1 ? '' : 's'} left before a ${env.START_OTP_LOCKOUT_MINUTES}-min cool-down.`,
      locked ? 429 : 400
    );
  }

  // PIN verified on the whole visit chain — stay ARRIVED until before photos per package.
  const now = new Date();
  const chainIds = chain.length >= 2 ? chain.map((c) => c.id) : [bookingId];
  await prisma.booking.updateMany({
    where: { id: { in: chainIds } },
    data: {
      qrVerifiedAt: now,
      qrChallengeToken: null,
      startOtpAttempts: 0,
      startOtpLockedUntil: null,
    },
  });
  for (const id of chainIds) {
    await prisma.bookingStatusHistory.create({
      data: {
        bookingId: id,
        oldStatus: booking.status,
        newStatus: booking.status,
        changedBy: userId,
        changedByRole: 'EMPLOYEE',
        reason:
          chainIds.length > 1
            ? 'Shared visit start OTP verified. Upload before photos for each package to begin work.'
            : 'Customer start OTP verified on site. Upload 4 before photos to begin work.',
      },
    });
    void emitBookingRefresh(id, { reason: 'START_PIN_VERIFIED' });
  }

  const updated = await prisma.booking.findUniqueOrThrow({ where: { id: bookingId } });
  await notifyUsers(
    [booking.customer.userId],
    `Professional on site #${booking.bookingNumber}`,
    'Your service professional verified the start PIN and is capturing before photos. Work begins shortly.',
    { bookingId, type: 'booking:pin_verified' }
  );
  return updated;
}

/**
 * After start PIN (or desk arrival) + ≥4 before photos, officially begin work (IN_PROGRESS)
 * and issue the customer completion PIN.
 */
export async function beginWorkAfterBeforePhotos(userId: string, bookingId: string) {
  const { hasRequiredBeforePhotos, MIN_BEFORE_PHOTOS, countValidBeforePhotos } = await import(
    '../config/testing-workflow'
  );

  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    include: { employee: { select: { userId: true } }, customer: { select: { userId: true } } },
  });
  if (!booking) throw new DispatchError('NOT_FOUND', 'Order not found', 404);
  if (booking.employee?.userId !== userId) {
    throw new DispatchError('FORBIDDEN', 'Only the assigned professional can start this job', 403);
  }
  if (booking.status === 'IN_PROGRESS') {
    return booking;
  }
  if (booking.status !== 'ARRIVED') {
    throw new DispatchError(
      'INVALID_TRANSITION',
      `Cannot begin work while booking is ${booking.status}. Mark arrived and verify the start PIN first.`,
      409
    );
  }

  if (!booking.qrVerifiedAt) {
    throw new DispatchError(
      'BAD_REQUEST',
      'Verify the customer start PIN before uploading before photos and starting work',
      400
    );
  }
  if (!hasRequiredBeforePhotos(booking.beforePhotoUrls)) {
    throw new DispatchError(
      'PHOTOS_REQUIRED',
      `Upload at least ${MIN_BEFORE_PHOTOS} before photographs to show site condition. Currently ${countValidBeforePhotos(booking.beforePhotoUrls)} valid photograph(s) are stored.`,
      400
    );
  }

  const chain = await loadVisitChain(bookingId);
  const completionToken = generateCompletionOtp();
  const expiresAt = addSeconds(new Date(), env.START_OTP_EXPIRY_MINUTES * 60);
  const updated = await prisma.booking.update({
    where: { id: bookingId },
    data: {
      status: 'IN_PROGRESS',
      qrVerifiedAt: booking.qrVerifiedAt || new Date(),
      qrChallengeToken: null,
      completionOtpToken: completionToken,
      completionOtpExpiresAt: expiresAt,
      completionOtpVerifiedAt: null,
      completionOtpAttempts: 0,
      statusHistory: {
        create: {
          oldStatus: booking.status,
          newStatus: 'IN_PROGRESS',
          changedBy: userId,
          changedByRole: 'EMPLOYEE',
          reason: 'Before photographs uploaded. Work officially commenced.',
        },
      },
    },
  });

  // One shared completion PIN for the contiguous visit only.
  if (chain.length >= 2) {
    await syncSharedCompletionOtpToChain(bookingId, completionToken, expiresAt);
  }

  await notifyUsers(
    [booking.customer.userId],
    `Service started #${booking.bookingNumber}`,
    'Your service professional captured before photos and started the work. A completion PIN is ready when the job ends.',
    { bookingId, type: 'booking:started' }
  );
  void emitBookingRefresh(bookingId, { reason: 'SERVICE_STARTED' });
  for (const sibling of chain) {
    if (sibling.id !== bookingId) void emitBookingRefresh(sibling.id, { reason: 'SERVICE_STARTED' });
  }
  return updated;
}

export async function issueCompletionOtp(bookingId: string, _forceNew = false) {
  const chain = await loadVisitChain(bookingId);
  const booking = chain[0] || (await prisma.booking.findUnique({ where: { id: bookingId } }));
  if (!booking) throw new DispatchError('NOT_FOUND', 'Booking not found', 404);
  if (!booking.qrVerifiedAt) {
    throw new DispatchError('BAD_REQUEST', 'Start PIN must be verified before a completion PIN is issued', 400);
  }
  if (booking.completionOtpVerifiedAt) {
    throw new DispatchError('OTP_ALREADY_USED', 'Completion PIN has already been used', 400);
  }
  const anyInProgress = chain.some((c) =>
    ['IN_PROGRESS', 'AWAITING_CUSTOMER_CONFIRMATION'].includes(c.status)
  );
  if (!anyInProgress && !['IN_PROGRESS', 'AWAITING_CUSTOMER_CONFIRMATION'].includes(booking.status)) {
    throw new DispatchError('BAD_REQUEST', `Cannot issue a completion PIN while booking is ${booking.status}`, 400);
  }
  // Unused completion PINs stay fixed until used — customer reopen must show the same code as BOM.
  const existing = existingCompletionOtpFromChain(chain) || liveFourDigitPin(booking.completionOtpToken);
  if (existing) {
    const needsSync = chain.some(
      (row) => !row.completionOtpVerifiedAt && row.completionOtpToken !== existing
    );
    if (needsSync) {
      const expiresAt = addSeconds(new Date(), env.START_OTP_EXPIRY_MINUTES * 60);
      await syncSharedCompletionOtpToChain(bookingId, existing, expiresAt);
    }
    return existing;
  }
  const token = generateCompletionOtp();
  const expiresAt = addSeconds(new Date(), env.START_OTP_EXPIRY_MINUTES * 60);
  await syncSharedCompletionOtpToChain(bookingId, token, expiresAt);
  return token;
}

/**
 * Professional enters the customer's completion PIN to finish a customer-app booking.
 * Returns true when the PIN matches (caller then advances booking status).
 */
export async function assertCompletionOtpForExpert(
  userId: string,
  bookingId: string,
  rawOtp: unknown
): Promise<void> {
  const otp = normalizeCompletionOtp(rawOtp);
  const chain = await loadVisitChain(bookingId);
  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    include: { employee: { select: { userId: true } } },
  });
  if (!booking) throw new DispatchError('NOT_FOUND', 'Order not found', 404);
  if (booking.employee?.userId !== userId) {
    throw new DispatchError('FORBIDDEN', 'Only the assigned professional can verify the completion PIN', 403);
  }
  const primary = chain[0] || booking;
  if (primary.completionOtpVerifiedAt || booking.completionOtpVerifiedAt) {
    return; // already verified in a prior attempt that didn't finish status flip
  }
  if (!isValidCompletionOtp(otp)) {
    throw new DispatchError('INVALID_OTP', 'Enter the 4-digit completion PIN shown on the customer app', 400);
  }
  let expected = primary.completionOtpToken || booking.completionOtpToken;
  if (!expected) {
    // Lazy-issue if start was verified but token missing (older bookings).
    const issued = await issueCompletionOtp(bookingId, true);
    if (issued !== otp) {
      throw new DispatchError(
        'INVALID_OTP',
        'Completion PIN refreshed. Ask the customer to open the booking and share the new code.',
        400
      );
    }
    expected = issued;
  } else if (expected !== otp) {
    const attempts = (booking.completionOtpAttempts || 0) + 1;
    await prisma.booking.update({
      where: { id: bookingId },
      data: { completionOtpAttempts: attempts },
    });
    throw new DispatchError(
      'INVALID_OTP',
      'Completion PIN does not match. Ask the customer for the 4-digit end code',
      400
    );
  }

  const chainIds = chain.length >= 2 ? chain.map((c) => c.id) : [bookingId];
  await prisma.booking.updateMany({
    where: { id: { in: chainIds } },
    data: {
      completionOtpVerifiedAt: new Date(),
      completionOtpToken: null,
      completionOtpAttempts: 0,
    },
  });
}

export async function buildPaymentQr(userId: string, bookingId: string) {
  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    include: {
      employee: {
        include: {
          user: { select: { id: true, name: true } },
          vendor: { select: { id: true, companyName: true, warehouseName: true, upiId: true } },
        },
      },
      vendor: { select: { id: true, companyName: true, warehouseName: true, upiId: true } },
      service: { select: { name: true } },
    },
  });
  if (!booking) throw new DispatchError('NOT_FOUND', 'Order not found', 404);
  if (booking.employee?.userId !== userId) {
    throw new DispatchError('FORBIDDEN', 'Only the assigned professional can generate a payment QR', 403);
  }
  if (!['IN_PROGRESS', 'AWAITING_CUSTOMER_CONFIRMATION', 'AWAITING_PAYMENT'].includes(booking.status)) {
    throw new DispatchError('BAD_REQUEST', 'Payment QR is available after the service has started', 400);
  }
  const hub = booking.vendor || booking.employee?.vendor || null;
  const upiId = normalizeUpiId(hub?.upiId);
  if (!isValidUpiId(upiId)) {
    throw new DispatchError(
      'UPI_REQUIRED',
      'Partner hub UPI is not set. Ask the Provider to save the hub UPI ID before collecting online payment',
      400
    );
  }
  const payeeName = hub?.warehouseName || hub?.companyName || 'ServFex Partner';
  const chain = await loadVisitChain(bookingId);
  const amount = chain.length >= 2 ? sumChainAmount(chain) : bookingPayableAmount(booking);
  const uri = buildUpiPaymentUri({
    upiId,
    payeeName,
    amount,
    transactionRef: booking.bookingNumber.replace(/[^a-zA-Z0-9]/g, '').slice(0, 35),
    note:
      chain.length >= 2
        ? `ServFex visit ${booking.bookingNumber} (${chain.length} services)`
        : `ServFex ${booking.service.name} ${booking.bookingNumber}`,
  });
  return {
    bookingId: booking.id,
    bookingNumber: booking.bookingNumber,
    amount,
    currency: 'INR',
    upiId,
    payeeName,
    uri,
    paymentStatus: booking.paymentStatus,
    isVisitChain: chain.length >= 2,
    siblingBookingIds: chain.length >= 2 ? chain.map((c) => c.id) : [],
    note: 'QR display is not payment confirmation. Mark paid only after verified collection or reconciliation.',
  };
}

/**
 * Authoritative payment UPI lives on the hub VendorProfile.
 * Allowed actors: hub partner (VENDOR) or an operations manager assigned to that hub.
 */
export async function saveProviderUpi(userId: string, upiIdRaw: unknown, vendorId?: string | null) {
  const upiId = normalizeUpiId(upiIdRaw);
  if (!isValidUpiId(upiId)) {
    throw new DispatchError('INVALID_UPI', 'Enter a valid UPI ID such as name@upi', 400);
  }

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      role: true,
      vendorProfile: { select: { id: true } },
      managerProfile: { select: { id: true, vendorId: true, kind: true, zone: true } },
      employeeProfile: { select: { id: true } },
    },
  });
  if (!user) throw new DispatchError('NOT_FOUND', 'User not found', 404);

  // Settlement UPI is editable only by Business Operation Manager via this portal API.
  // Super Admin edits hub UPI through /admin/vendors (create/update). Partners and pros cannot.
  if (user.role !== 'OPERATIONS_MANAGER' || !user.managerProfile) {
    throw new DispatchError(
      'FORBIDDEN',
      'Only Super Admin or Business Operation Manager can set the hub settlement UPI.',
      403
    );
  }
  if (user.managerProfile.kind && user.managerProfile.kind !== 'OPERATIONS') {
    throw new DispatchError(
      'FORBIDDEN',
      'Only Business Operation Manager can set the hub settlement UPI.',
      403
    );
  }

  const requested = (vendorId && vendorId.trim()) || user.managerProfile.vendorId || null;
  if (!requested) {
    throw new DispatchError('BAD_REQUEST', 'Select a hub before saving the partner UPI ID', 400);
  }

  // Ensure HOM is assigned to this hub (direct vendorId or zone CSV of UUIDs/names).
  const hubs = await prisma.vendorProfile.findMany({
    select: { id: true, companyName: true, warehouseName: true },
  });
  const zone = user.managerProfile.zone || '';
  const zoneParts = zone
    .split(',')
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean);
  const allowed = new Set<string>();
  if (user.managerProfile.vendorId) allowed.add(user.managerProfile.vendorId);
  for (const hub of hubs) {
    if (zoneParts.includes(hub.id.toLowerCase())) allowed.add(hub.id);
    if (hub.companyName && zoneParts.includes(hub.companyName.trim().toLowerCase())) allowed.add(hub.id);
    if (hub.warehouseName && zoneParts.includes(hub.warehouseName.trim().toLowerCase())) allowed.add(hub.id);
  }
  if (allowed.size > 0 && !allowed.has(requested)) {
    throw new DispatchError('FORBIDDEN', 'You can only set UPI for a hub assigned to you', 403);
  }

  return prisma.vendorProfile.update({
    where: { id: requested },
    data: { upiId },
    select: { id: true, upiId: true, companyName: true },
  });
}

/** @deprecated Use saveProviderUpi — payment UPI is hub-owned. */
export async function saveProfessionalUpi(userId: string, upiIdRaw: unknown) {
  return saveProviderUpi(userId, upiIdRaw);
}

export async function confirmUpiCollection(userId: string, bookingId: string, utrRaw: unknown) {
  const utr = normalizeUtr(utrRaw);
  if (!isValidUtr(utr)) {
    throw new DispatchError(
      'INVALID_UTR',
      'Enter the 12-22 character UPI transaction reference (UTR) from the payment app',
      400
    );
  }

  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    include: {
      employee: { select: { userId: true } },
      payments: { select: { id: true, transactionRef: true, status: true, method: true } },
    },
  });
  if (!booking) throw new DispatchError('NOT_FOUND', 'Order not found', 404);
  if (booking.employee?.userId !== userId) {
    throw new DispatchError('FORBIDDEN', 'Only the assigned professional can confirm UPI collection', 403);
  }
  if (!['IN_PROGRESS', 'AWAITING_CUSTOMER_CONFIRMATION', 'AWAITING_PAYMENT'].includes(booking.status)) {
    throw new DispatchError('BAD_REQUEST', 'UPI can be confirmed after the service has started', 400);
  }

  const chain = await loadVisitChain(bookingId);
  const amount = formatRupeeAmount(chain.length >= 2 ? sumChainAmount(chain) : bookingPayableAmount(booking));
  const existing = booking.payments.find(
    (p) => p.status === 'PAID' && (p.transactionRef === utr || p.method === 'UPI' || p.method === 'CASH')
  );
  if (booking.paymentStatus === 'PAID' || existing) {
    const paidIds = chain.length >= 2 ? chain.map((row) => row.id) : [bookingId];
    for (const id of paidIds) await finalizeBookingCoins(id).catch(() => undefined);
    return {
      bookingId,
      paymentStatus: 'PAID',
      amount,
      utr: existing?.transactionRef || utr,
      alreadyRecorded: true,
    };
  }

  const chainIds = chain.length >= 2 ? chain.map((c) => c.id) : [bookingId];
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      await prisma.$transaction(async (tx) => {
        await tx.payment.create({
          data: {
            bookingId,
            transactionRef: utr,
            amount,
            status: 'PAID',
            method: 'UPI',
            gatewayResponse: {
              collectorUserId: userId,
              collectionType: 'UPI_UTR',
              confirmedAt: new Date().toISOString(),
              visitChainIds: chainIds,
            },
          },
        });
        await tx.booking.updateMany({
          where: { id: { in: chainIds } },
          data: {
            paymentStatus: 'PAID',
            paymentMethod: 'UPI',
          },
        });
        for (const id of chainIds) {
          await tx.bookingStatusHistory.create({
            data: {
              bookingId: id,
              oldStatus: booking.status,
              newStatus: booking.status,
              changedBy: userId,
              changedByRole: 'EMPLOYEE',
              reason: `UPI collected and reconciled with UTR ${utr} for ₹${amount}${
                chainIds.length > 1 ? ` (visit chain ${chainIds.length} services)` : ''
              }`,
            },
          });
        }
      });
      break;
    } catch (err: any) {
      if (err?.code === 'P2034' && attempt < 4) {
        await new Promise((r) => setTimeout(r, 150 * attempt));
        continue;
      }
      if (err?.code === 'P2002') {
        const other = await prisma.payment.findUnique({ where: { transactionRef: utr }, select: { bookingId: true } });
        if (other?.bookingId === bookingId) {
          return { bookingId, paymentStatus: 'PAID', amount, utr, alreadyRecorded: true };
        }
        throw new DispatchError('DUPLICATE_UTR', 'This UTR is already recorded on another order', 409);
      }
      throw err;
    }
  }

  for (const id of chainIds) {
    await finalizeBookingCoins(id).catch(() => undefined);
    void emitBookingRefresh(id, { reason: 'UPI_PAID' });
  }
  void ensureCustomerReviewNotification(bookingId);
  return {
    bookingId,
    paymentStatus: 'PAID',
    amount,
    utr,
    alreadyRecorded: false,
    note: 'Service completion is separate from payment status.',
  };
}

export async function setProfessionalAvailability(userId: string, isAvailable: boolean, acceptingRequests?: boolean) {
  const profile = await prisma.employeeProfile.findUnique({ where: { userId } });
  if (!profile) throw new DispatchError('FORBIDDEN', 'Only service professionals can update availability', 403);
  const goingOnline = isAvailable || acceptingRequests === true;
  if (goingOnline && profile.bomUnavailableAt) {
    throw new DispatchError(
      'BOM_UNAVAILABLE',
      'Your manager marked you unavailable. Check in at the hub or ask them to restore availability.',
      409
    );
  }
  if (goingOnline && !profile.hubCheckedInAt) {
    throw new DispatchError(
      'HUB_CHECKIN_REQUIRED',
      'Check in at your hub location first. Your app stays locked until you are inside the hub work radius.',
      409
    );
  }
  return prisma.employeeProfile.update({
    where: { id: profile.id },
    data: {
      isAvailable,
      acceptingRequests: acceptingRequests ?? isAvailable,
    },
    select: { id: true, isAvailable: true, acceptingRequests: true, hubCheckedInAt: true },
  });
}

function metersBetween(lat1: number, lon1: number, lat2: number, lon2: number): number {
  return haversineKm(lat1, lon1, lat2, lon2) * 1000;
}

export async function getHubAttendanceStatus(userId: string) {
  const profile = await prisma.employeeProfile.findUnique({
    where: { userId },
    select: {
      id: true,
      workRadiusMeters: true,
      hubCheckedInAt: true,
      hubCheckedOutAt: true,
      lastHubCheckInAt: true,
      lastHubCheckOutAt: true,
      shiftOverdueNotifiedAt: true,
      lateWorkerFlaggedAt: true,
      lateCheckInRequestedAt: true,
      earlyCheckoutRequestedAt: true,
      postShiftReturnDeadlineAt: true,
      bomCheckoutUnlockedAt: true,
      forceCheckInEvidenceRequiredAt: true,
      isAvailable: true,
      acceptingRequests: true,
      user: { select: { status: true } },
      vendor: {
        select: {
          id: true,
          companyName: true,
          latitude: true,
          longitude: true,
          serviceRadiusKm: true,
          location: true,
        },
      },
    },
  });
  if (!profile) throw new DispatchError('FORBIDDEN', 'Only Working Professionals and Sales Managers can use hub attendance', 403);
  const bomPhone = await resolveHubBomPhone(profile.vendor.id, profile.vendor.companyName);
  const workRadiusMeters = profile.workRadiusMeters > 0 ? profile.workRadiusMeters : DEFAULT_WORK_RADIUS_METERS;
  const checkedIn = Boolean(profile.hubCheckedInAt);
  const checkInEvidenceRequired = checkedIn && Boolean(profile.forceCheckInEvidenceRequiredAt);
  const checkoutUnlockedByBom = checkedIn && Boolean(profile.bomCheckoutUnlockedAt);
  const timing = computeShiftTiming(profile.hubCheckedInAt, new Date(), profile.postShiftReturnDeadlineAt);
  const isLateWorker = isLateWorkerFlagged(profile.lateWorkerFlaggedAt);
  const bounds = await getCheckInWindowBoundsForHub(profile.vendor.id, new Date(), profile.id);
  const phase = await classifyCheckInWindowForHub(profile.vendor.id, new Date(), profile.id);
  const suspended = profile.user.status === 'SUSPENDED';
  return {
    checkedIn,
    checkInEvidenceRequired,
    canStartOrders: checkedIn && !suspended && !checkInEvidenceRequired && !checkoutUnlockedByBom,
    canGoOnline: checkedIn && !suspended && !checkInEvidenceRequired,
    workRadiusMeters,
    hubServiceRadiusKm: profile.vendor.serviceRadiusKm ?? 15,
    hub: {
      id: profile.vendor.id,
      name: profile.vendor.companyName,
      location: profile.vendor.location,
      latitude: profile.vendor.latitude,
      longitude: profile.vendor.longitude,
    },
    hubCheckedInAt: profile.hubCheckedInAt,
    hubCheckedOutAt: profile.hubCheckedOutAt,
    lastHubCheckInAt: profile.lastHubCheckInAt,
    lastHubCheckOutAt: profile.lastHubCheckOutAt,
    workedHours: timing.workedHours,
    minShiftHours: MIN_SHIFT_HOURS,
    shiftHours: SHIFT_HOURS,
    graceHours: GRACE_HOURS,
    postShiftReturnMinutes: POST_SHIFT_RETURN_MINUTES,
    shiftEndsAt: timing.shiftEndsAt,
    graceEndsAt: timing.graceEndsAt,
    postShiftReturnDeadlineAt: profile.postShiftReturnDeadlineAt,
    isShiftOverdue: checkedIn && timing.isShiftOverdue,
    isInGrace: checkedIn && timing.isInGrace,
    needsReturnToHub: checkedIn && timing.needsReturnToHub,
    isLateWorker: (checkedIn && isLateWorker) || Boolean(profile.lateWorkerFlaggedAt && suspended),
    canCheckOut: checkedIn && (timing.canCheckOut || Boolean(profile.bomCheckoutUnlockedAt)),
    checkoutUnlockedByBom,
    isAvailable: profile.isAvailable,
    acceptingRequests: profile.acceptingRequests,
    checkInWindowPhase: phase,
    canSelfCheckIn: !checkedIn && !suspended && phase === 'open',
    canRequestLateCheckIn:
      !checkedIn &&
      !profile.lateCheckInRequestedAt &&
      (suspended ? phase !== 'too_early' : phase === 'late'),
    checkInNeedsBomApproval: suspended,
    lateCheckInRequested: Boolean(profile.lateCheckInRequestedAt) && !checkedIn,
    lateCheckInRequestedAt: profile.lateCheckInRequestedAt,
    canRequestEarlyCheckout:
      checkedIn && !timing.canCheckOut && !profile.bomCheckoutUnlockedAt && !profile.earlyCheckoutRequestedAt,
    earlyCheckoutRequested: checkedIn && Boolean(profile.earlyCheckoutRequestedAt) && !profile.bomCheckoutUnlockedAt,
    checkInWindowLabel: formatIstCheckInWindowLabel(bounds.windowStart, bounds.windowEnd),
    bomPhone,
    isSuspended: suspended,
    isAbsent: isAbsentAfterNoon(checkedIn),
    hasAttendanceRedFlag: hasAttendanceRedFlag({
      lateWorkerFlaggedAt: profile.lateWorkerFlaggedAt,
      isSuspended: suspended,
    }),
  };
}

async function assertInsideHubRadius(
  profile: {
    workRadiusMeters: number;
    vendor: { latitude: number | null; longitude: number | null; companyName: string };
  },
  latitude: number,
  longitude: number,
  action: 'check in' | 'check out' | 'request late check-in'
) {
  const hubLat = profile.vendor.latitude;
  const hubLng = profile.vendor.longitude;
  if (!isValidCoordinate(hubLat, hubLng)) {
    throw new DispatchError('HUB_LOCATION_MISSING', 'Hub GPS is not set. Ask Super Admin / Development Manager to pin the hub.', 409);
  }
  const radiusM = profile.workRadiusMeters > 0 ? profile.workRadiusMeters : DEFAULT_WORK_RADIUS_METERS;
  const distanceM = metersBetween(latitude, longitude, hubLat as number, hubLng as number);
  if (distanceM > radiusM) {
    throw new DispatchError(
      'OUTSIDE_HUB_RADIUS',
      `You must be within ${Math.round(radiusM)} m of ${profile.vendor.companyName} to ${action}. You are about ${Math.round(distanceM)} m away.`,
      409
    );
  }
  return { radiusM, distanceM };
}

export async function hubCheckIn(
  userId: string,
  latitude: number,
  longitude: number,
  selfieImage: string,
  equipmentImages?: unknown
) {
  if (!isValidCoordinate(latitude, longitude)) {
    throw new DispatchError('BAD_REQUEST', 'Valid GPS coordinates are required for hub check-in', 400);
  }
  const statusRow = await prisma.employeeProfile.findUnique({
    where: { userId },
    select: {
      partnerSuspendedAt: true,
      terminationDueAt: true,
      user: { select: { status: true } },
    },
  });
  if (statusRow?.terminationDueAt) {
    throw new DispatchError('ACCOUNT_TERMINATING', 'Your account is in a 90-day termination period. Contact your hub partner.', 403);
  }
  if (statusRow?.partnerSuspendedAt) {
    throw new DispatchError('ACCOUNT_SUSPENDED', 'Your account is suspended by the hub. Contact your hub partner.', 403);
  }
  if (statusRow?.user.status === 'SUSPENDED') {
    return requestLateHubCheckIn(userId, latitude, longitude, selfieImage, equipmentImages);
  }
  const selfieUrl = await resolveCheckInSelfieUrl(selfieImage);
  const profile = await prisma.employeeProfile.findUnique({
    where: { userId },
    select: {
      id: true,
      vendorId: true,
      expertKind: true,
      workRadiusMeters: true,
      hubCheckedInAt: true,
      forceCheckInEvidenceRequiredAt: true,
      user: { select: { status: true } },
      vendor: { select: { id: true, latitude: true, longitude: true, companyName: true } },
    },
  });
  if (!profile) throw new DispatchError('FORBIDDEN', 'Only Working Professionals and Sales Managers can check in', 403);
  if (profile.user.status === 'SUSPENDED') {
    throw new DispatchError('ACCOUNT_SUSPENDED', 'Your account is suspended. Contact your Business Operation Manager.', 403);
  }
  if (profile.hubCheckedInAt) {
    if (profile.forceCheckInEvidenceRequiredAt) {
      return completeForceCheckInEvidence(userId, latitude, longitude, selfieImage, equipmentImages);
    }
    return getHubAttendanceStatus(userId);
  }
  await assertNotOnApprovedLeave(profile.id);

  const bounds = await getCheckInWindowBoundsForHub(profile.vendor.id, new Date(), profile.id);
  const phase = await classifyCheckInWindowForHub(profile.vendor.id, new Date(), profile.id);
  const openLabel = bounds.windowStart.toLocaleTimeString('en-IN', {
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
    timeZone: 'Asia/Kolkata',
  });
  const closeLabel = bounds.windowEnd.toLocaleTimeString('en-IN', {
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
    timeZone: 'Asia/Kolkata',
  });
  if (phase === 'too_early') {
    throw new DispatchError(
      'TOO_EARLY',
      `Hub check-in opens at ${openLabel} IST. Please wait until the window starts.`,
      409
    );
  }
  if (phase === 'late') {
    throw new DispatchError(
      'LATE_CHECK_IN_REQUIRED',
      `Self check-in closed after ${closeLabel} IST. Request a late check-in for BOM approval.`,
      409
    );
  }

  await assertInsideHubRadius(profile, latitude, longitude, 'check in');

  const equipmentUrls = await resolveEquipmentIfRequired(
    profile.expertKind,
    equipmentImages,
    'servfex/check-in-equipment'
  );

  const now = new Date();
  await prisma.employeeProfile.update({
    where: { id: profile.id },
    data: {
      hubCheckedInAt: now,
      hubCheckedOutAt: null,
      lastHubCheckInAt: now,
      lastHubCheckInSelfieUrl: selfieUrl,
      lastHubCheckInEquipmentUrls: equipmentUrls,
      lastHubCheckOutSelfieUrl: null,
      lastHubCheckOutEquipmentUrls: [],
      bomCheckoutUnlockedAt: null,
      shiftOverdueNotifiedAt: null,
      lateWorkerFlaggedAt: null,
      lateCheckInRequestedAt: null,
      postShiftReturnDeadlineAt: null,
      bomUnavailableAt: null,
      lastLatitude: latitude,
      lastLongitude: longitude,
      lastLocationAt: now,
      isAvailable: true,
      acceptingRequests: true,
    },
  });
  await recordAttendanceCheckIn({
    employeeId: profile.id,
    vendorId: profile.vendorId,
    at: now,
    wasLate: false,
    selfieUrl,
    equipmentUrls,
  });

  return getHubAttendanceStatus(userId);
}

/** After BOM force check-in, the pro submits selfie + equipment photos before starting orders. */
export async function completeForceCheckInEvidence(
  userId: string,
  latitude: number,
  longitude: number,
  selfieImage: string,
  equipmentImages?: unknown
) {
  if (!isValidCoordinate(latitude, longitude)) {
    throw new DispatchError('BAD_REQUEST', 'Valid GPS coordinates are required for hub check-in photos', 400);
  }
  const selfieUrl = await resolveCheckInSelfieUrl(selfieImage);
  const profile = await prisma.employeeProfile.findUnique({
    where: { userId },
    select: {
      id: true,
      vendorId: true,
      expertKind: true,
      workRadiusMeters: true,
      hubCheckedInAt: true,
      forceCheckInEvidenceRequiredAt: true,
      lateWorkerFlaggedAt: true,
      vendor: { select: { id: true, latitude: true, longitude: true, companyName: true } },
    },
  });
  if (!profile) throw new DispatchError('FORBIDDEN', 'Only Working Professionals and Sales Managers can check in', 403);
  if (!profile.hubCheckedInAt) {
    throw new DispatchError('NOT_CHECKED_IN', 'You are not checked in at the hub', 409);
  }
  if (!profile.forceCheckInEvidenceRequiredAt) {
    return getHubAttendanceStatus(userId);
  }

  await assertInsideHubRadius(profile, latitude, longitude, 'check in');
  const equipmentUrls = await resolveEquipmentIfRequired(
    profile.expertKind,
    equipmentImages,
    'servfex/check-in-equipment'
  );
  const now = new Date();
  await prisma.employeeProfile.update({
    where: { id: profile.id },
    data: {
      lastHubCheckInSelfieUrl: selfieUrl,
      lastHubCheckInEquipmentUrls: equipmentUrls,
      forceCheckInEvidenceRequiredAt: null,
      lastLatitude: latitude,
      lastLongitude: longitude,
      lastLocationAt: now,
      isAvailable: true,
      acceptingRequests: true,
    },
  });
  await recordAttendanceCheckIn({
    employeeId: profile.id,
    vendorId: profile.vendorId,
    at: profile.hubCheckedInAt,
    wasLate: Boolean(profile.lateWorkerFlaggedAt),
    selfieUrl,
    equipmentUrls,
  });
  return getHubAttendanceStatus(userId);
}

/** After 09:30 IST: pro requests BOM force check-in (cannot self check-in). */
export async function requestLateHubCheckIn(
  userId: string,
  latitude: number,
  longitude: number,
  selfieImage?: string,
  equipmentImages?: unknown
) {
  if (!isValidCoordinate(latitude, longitude)) {
    throw new DispatchError('BAD_REQUEST', 'Valid GPS coordinates are required for late check-in request', 400);
  }
  const selfiePayload = String(selfieImage || '').trim();
  const selfieUrl = selfiePayload ? await resolveCheckInSelfieUrl(selfiePayload) : null;
  const profile = await prisma.employeeProfile.findUnique({
    where: { userId },
    select: {
      id: true,
      expertKind: true,
      workRadiusMeters: true,
      hubCheckedInAt: true,
      lateCheckInRequestedAt: true,
      partnerSuspendedAt: true,
      terminationDueAt: true,
      user: { select: { name: true, status: true } },
      vendor: {
        select: {
          id: true,
          latitude: true,
          longitude: true,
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
  if (!profile) throw new DispatchError('FORBIDDEN', 'Only Working Professionals and Sales Managers can request late check-in', 403);
  if (profile.terminationDueAt) {
    throw new DispatchError('ACCOUNT_TERMINATING', 'Your account is in a 90-day termination period. Contact your hub partner.', 403);
  }
  if (profile.partnerSuspendedAt) {
    throw new DispatchError('ACCOUNT_SUSPENDED', 'Your account is suspended by the hub. Contact your hub partner.', 403);
  }
  const suspended = profile.user.status === 'SUSPENDED';
  if (profile.hubCheckedInAt) {
    return getHubAttendanceStatus(userId);
  }

  const lateBounds = await getCheckInWindowBoundsForHub(profile.vendor.id, new Date(), profile.id);
  const phase = await classifyCheckInWindowForHub(profile.vendor.id, new Date(), profile.id);
  const lateWindowLabel = formatIstCheckInWindowLabel(lateBounds.windowStart, lateBounds.windowEnd);
  const lateCloseLabel = lateBounds.windowEnd.toLocaleTimeString('en-IN', {
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
    timeZone: 'Asia/Kolkata',
  });
  if (phase === 'too_early') {
    const lateOpenLabel = lateBounds.windowStart.toLocaleTimeString('en-IN', {
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
      timeZone: 'Asia/Kolkata',
    });
    throw new DispatchError(
      'TOO_EARLY',
      suspended
        ? `Check-in requests open at ${lateOpenLabel} IST.`
        : `Late check-in requests open after ${lateCloseLabel} IST.`,
      409
    );
  }
  if (phase === 'open' && !suspended) {
    throw new DispatchError(
      'CHECK_IN_WINDOW_OPEN',
      `Check-in window is still open until ${lateCloseLabel} IST. Use Check in at hub.`,
      409
    );
  }

  await assertInsideHubRadius(profile, latitude, longitude, 'request late check-in');

  const equipmentUrls =
    selfieUrl || (Array.isArray(equipmentImages) && equipmentImages.length > 0)
      ? await resolveEquipmentIfRequired(
          profile.expertKind,
          equipmentImages,
          'servfex/check-in-equipment'
        )
      : [];

  const now = new Date();
  if (!profile.lateCheckInRequestedAt) {
    await prisma.employeeProfile.update({
      where: { id: profile.id },
      data: {
        lateCheckInRequestedAt: now,
        ...(selfieUrl ? { lastHubCheckInSelfieUrl: selfieUrl } : {}),
        ...(equipmentUrls.length ? { lastHubCheckInEquipmentUrls: equipmentUrls } : {}),
        lastLatitude: latitude,
        lastLongitude: longitude,
        lastLocationAt: now,
      },
    });

    const bomIds = [
      profile.vendor.userId,
      ...profile.vendor.managers.map((m) => m.userId),
    ].filter(Boolean) as string[];
    if (bomIds.length) {
      void notifyAttendanceRequest(bomIds, {
        employeeProfileId: profile.id,
        requestKind: suspended ? 'CHECK_IN' : 'LATE_CHECK_IN',
        title: suspended ? 'Check-in approval needed' : 'Late check-in request',
        message: suspended
          ? `${profile.user.name} is suspended and is requesting check-in at ${profile.vendor.companyName}. Accept or reject this request.`
          : `${profile.user.name} missed the ${lateWindowLabel} window at ${profile.vendor.companyName} and requested late check-in. Accept or reject this request.`,
      });
    }
  } else {
    await prisma.employeeProfile.update({
      where: { id: profile.id },
      data: {
        ...(selfieUrl ? { lastHubCheckInSelfieUrl: selfieUrl } : {}),
        ...(equipmentUrls.length ? { lastHubCheckInEquipmentUrls: equipmentUrls } : {}),
        lastLatitude: latitude,
        lastLongitude: longitude,
        lastLocationAt: now,
      },
    });
  }

  return getHubAttendanceStatus(userId);
}

export async function hubCheckOut(
  userId: string,
  latitude: number,
  longitude: number,
  selfieImage?: string,
  equipmentImages?: unknown
) {
  if (!isValidCoordinate(latitude, longitude)) {
    throw new DispatchError('BAD_REQUEST', 'Valid GPS coordinates are required for hub check-out', 400);
  }
  const profile = await prisma.employeeProfile.findUnique({
    where: { userId },
    select: {
      id: true,
      vendorId: true,
      expertKind: true,
      workRadiusMeters: true,
      hubCheckedInAt: true,
      postShiftReturnDeadlineAt: true,
      bomCheckoutUnlockedAt: true,
      vendor: { select: { latitude: true, longitude: true, companyName: true } },
    },
  });
  if (!profile) throw new DispatchError('FORBIDDEN', 'Only Working Professionals and Sales Managers can check out', 403);
  if (!profile.hubCheckedInAt) {
    throw new DispatchError('NOT_CHECKED_IN', 'You are not checked in at the hub', 409);
  }
  const activeJob = await findActiveFieldJob(profile.id);
  if (activeJob) {
    throw new DispatchError(
      'ACTIVE_JOB',
      `Finish booking #${activeJob.bookingNumber} before checking out.`,
      409
    );
  }
  const now = new Date();
  const timing = computeShiftTiming(profile.hubCheckedInAt, now, profile.postShiftReturnDeadlineAt);
  if (!timing.canCheckOut && !profile.bomCheckoutUnlockedAt) {
    throw new DispatchError(
      'SHIFT_NOT_ENDED',
      'Check-out opens at 18:00 IST when your shift ends. Stay online until then — even if you are at the hub.',
      409
    );
  }
  void MIN_SHIFT_HOURS;
  await assertInsideHubRadius(profile, latitude, longitude, 'check out');
  if (profile.expertKind !== 'SALES_MANAGER') {
    const pendingCashBookings = await prisma.booking.findMany({
      where: {
        employeeId: profile.id,
        status: 'COMPLETED',
        AND: [
          { OR: [{ cashSubmittedAt: null }, { cashSubmittedAt: { isSet: false } }] },
          { OR: [{ paymentMethod: 'CASH' }, { cashCollectedAmount: { not: null } }] },
        ],
      },
      select: { cashCollectedAmount: true, paymentMethod: true, totalAmount: true },
    });
    const hasPendingCash = pendingCashBookings.some((booking) => {
      if (asDecimal(booking.cashCollectedAmount).gt(0)) return true;
      return booking.paymentMethod === 'CASH' && asDecimal(booking.totalAmount).gt(0);
    });
    if (hasPendingCash) {
      throw new DispatchError(
        'CASH_SUBMIT_REQUIRED',
        'Submit pending cash to the hub before checking out.',
        409
      );
    }
  }
  const needsEquipment = requiresEquipmentHandover(profile.expertKind);
  const checkoutSelfieUrl = needsEquipment
    ? await resolveCheckInSelfieUrl(
        String(selfieImage || ''),
        'servfex/check-out-selfies',
        'A check-out selfie is required'
      )
    : null;
  const checkoutEquipmentUrls = needsEquipment
    ? await resolveEquipmentPhotoUrls(equipmentImages, 'servfex/check-out-equipment')
    : [];
  const checkedInAt = profile.hubCheckedInAt;
  await prisma.employeeProfile.update({
    where: { id: profile.id },
    data: {
      hubCheckedInAt: null,
      hubCheckedOutAt: now,
      lastHubCheckOutAt: now,
      lastHubCheckOutSelfieUrl: checkoutSelfieUrl,
      lastHubCheckOutEquipmentUrls: checkoutEquipmentUrls,
      bomCheckoutUnlockedAt: null,
      forceCheckInEvidenceRequiredAt: null,
      shiftOverdueNotifiedAt: null,
      lateWorkerFlaggedAt: null,
      lateCheckInRequestedAt: null,
      earlyCheckoutRequestedAt: null,
      postShiftReturnDeadlineAt: null,
      lastLatitude: latitude,
      lastLongitude: longitude,
      lastLocationAt: now,
      isAvailable: false,
      acceptingRequests: false,
    },
  });
  await recordAttendanceCheckOut({
    employeeId: profile.id,
    vendorId: profile.vendorId,
    checkInAt: checkedInAt,
    at: now,
    selfieUrl: checkoutSelfieUrl,
    equipmentUrls: checkoutEquipmentUrls,
  });
  return getHubAttendanceStatus(userId);
}

/**
 * Force checkout + suspend for missed post-shift return. Used by attendance sweeper.
 */
export async function forceCheckoutAndSuspend(employeeProfileId: string, reason: string) {
  const profile = await prisma.employeeProfile.findUnique({
    where: { id: employeeProfileId },
    select: {
      id: true,
      userId: true,
      vendorId: true,
      hubCheckedInAt: true,
      user: { select: { name: true } },
      vendor: {
        select: {
          userId: true,
          companyName: true,
          managers: {
            where: { kind: 'OPERATIONS' },
            select: { userId: true },
          },
        },
      },
    },
  });
  if (!profile?.hubCheckedInAt) return false;

  const now = new Date();
  const checkedInAt = profile.hubCheckedInAt;
  await prisma.$transaction([
    prisma.employeeProfile.update({
      where: { id: profile.id },
      data: {
        hubCheckedInAt: null,
        hubCheckedOutAt: now,
        lastHubCheckOutAt: now,
        shiftOverdueNotifiedAt: now,
        lateWorkerFlaggedAt: now,
        lateCheckInRequestedAt: null,
        postShiftReturnDeadlineAt: null,
        bomCheckoutUnlockedAt: null,
        forceCheckInEvidenceRequiredAt: null,
        isAvailable: false,
        acceptingRequests: false,
      },
    }),
    prisma.user.update({
      where: { id: profile.userId },
      data: { status: 'SUSPENDED' },
    }),
  ]);
  await recordAttendanceCheckOut({
    employeeId: profile.id,
    vendorId: profile.vendorId,
    checkInAt: checkedInAt,
    at: now,
    wasForceCheckout: true,
  });

  // Silent by product rule: no push/info — status is SUSPENDED and hub session cleared.
  logger.info({ employeeProfileId, reason }, 'Force checkout + suspend (silent)');
  return true;
}

/** Periodic GPS ping — allowed before check-in so HOM can force check-in when the pro is at the hub. */
export async function pingHubLocation(userId: string, latitude: number, longitude: number) {
  if (!isValidCoordinate(latitude, longitude)) {
    throw new DispatchError('BAD_REQUEST', 'Valid GPS coordinates are required', 400);
  }
  const profile = await prisma.employeeProfile.findUnique({
    where: { userId },
    select: { id: true, vendorId: true, hubCheckedInAt: true },
  });
  if (!profile) {
    throw new DispatchError('FORBIDDEN', 'Only Working Professionals and Sales Managers can ping hub location', 403);
  }
  const now = new Date();
  await prisma.employeeProfile.update({
    where: { id: profile.id },
    data: {
      lastLatitude: latitude,
      lastLongitude: longitude,
      lastLocationAt: now,
    },
  });
  if (profile.vendorId) {
    void emitLiveLocation('hub:location', {
      employeeProfileId: profile.id,
      vendorId: profile.vendorId,
      latitude,
      longitude,
      updatedAt: now.toISOString(),
    });
  }
  return {
    ok: true,
    checkedIn: Boolean(profile.hubCheckedInAt),
    lastLatitude: latitude,
    lastLongitude: longitude,
    lastLocationAt: now,
  };
}

/**
 * BOM force check-in after 09:30 IST.
 * BOM works remotely, so there is no hub-radius limit and no fresh GPS requirement.
 * Still marks lateWorkerFlaggedAt so the profile stays red for the day.
 * Also clears attendance suspension from a prior missed checkout.
 * Does NOT exempt the pro from hub-day end: after 18:00 IST they still get 30m grace,
 * then force checkout + suspend + BOM warning if they miss checkout (same as self check-in).
 */
export async function homForceHubCheckIn(actorUserId: string, employeeProfileId: string) {
  const actor = await prisma.user.findUnique({
    where: { id: actorUserId },
    select: {
      role: true,
      managerProfile: { select: { vendorId: true, zone: true } },
    },
  });
  if (!actor || actor.role !== 'OPERATIONS_MANAGER') {
    throw new DispatchError('FORBIDDEN', 'Only Business Operation Managers (BOM) can force check-in', 403);
  }

  const now = new Date();
  const profile = await prisma.employeeProfile.findUnique({
    where: { id: employeeProfileId },
    select: {
      id: true,
      userId: true,
      vendorId: true,
      hubCheckedInAt: true,
      lateCheckInRequestedAt: true,
      lastLatitude: true,
      lastLongitude: true,
      lastLocationAt: true,
      lastHubCheckInSelfieUrl: true,
      lastHubCheckInEquipmentUrls: true,
      partnerSuspendedAt: true,
      terminationDueAt: true,
      user: { select: { name: true, status: true } },
      vendor: {
        select: {
          userId: true,
          managers: { where: { kind: 'OPERATIONS' }, select: { userId: true } },
        },
      },
    },
  });
  if (!profile) throw new DispatchError('NOT_FOUND', 'Professional not found', 404);
  if (profile.terminationDueAt) {
    throw new DispatchError('ACCOUNT_TERMINATING', 'This professional is in the 90-day termination period and cannot be checked in.', 409);
  }
  if (profile.partnerSuspendedAt) {
    throw new DispatchError('ACCOUNT_SUSPENDED', 'This professional is suspended by the hub and cannot be checked in.', 409);
  }

  if (profile.hubCheckedInAt) {
    return getHubAttendanceStatus(profile.userId);
  }

  await assertHomOwnsEmployeeHub(actor.managerProfile, profile.vendorId);
  await assertNotOnApprovedLeave(profile.id, now);

  const forceBounds = await getCheckInWindowBoundsForHub(profile.vendorId, now, profile.id);
  const phase = await classifyCheckInWindowForHub(profile.vendorId, now, profile.id);
  const approvingSuspendedPro = profile.user.status === 'SUSPENDED' && phase !== 'too_early';
  if (phase !== 'late' && !approvingSuspendedPro) {
    const closeLabel = forceBounds.windowEnd.toLocaleTimeString('en-IN', {
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
      timeZone: 'Asia/Kolkata',
    });
    throw new DispatchError(
      'TOO_EARLY',
      `Force check-in is only available after ${closeLabel} IST. Ask the professional to check in themselves before then.`,
      409
    );
  }

  const hasGps = isValidCoordinate(profile.lastLatitude, profile.lastLongitude);
  const pendingRequestKind = profile.user.status === 'SUSPENDED' ? 'CHECK_IN' : 'LATE_CHECK_IN';

  await prisma.$transaction([
    prisma.employeeProfile.update({
      where: { id: profile.id },
      data: {
        hubCheckedInAt: now,
        hubCheckedOutAt: null,
        lastHubCheckInAt: now,
        shiftOverdueNotifiedAt: null,
        // Keep red profile for the rest of the shift — late / absent force check-in.
        lateWorkerFlaggedAt: now,
        lateCheckInRequestedAt: null,
        postShiftReturnDeadlineAt: null,
        bomCheckoutUnlockedAt: null,
        forceCheckInEvidenceRequiredAt: now,
        bomUnavailableAt: null,
        ...(hasGps
          ? {
              lastLatitude: profile.lastLatitude,
              lastLongitude: profile.lastLongitude,
              lastLocationAt: now,
            }
          : {}),
        isAvailable: true,
        acceptingRequests: false,
      },
    }),
    prisma.user.update({
      where: { id: profile.userId },
      data: { status: profile.partnerSuspendedAt || profile.terminationDueAt ? 'SUSPENDED' : 'ACTIVE' },
    }),
  ]);
  await recordAttendanceCheckIn({
    employeeId: profile.id,
    vendorId: profile.vendorId,
    at: now,
    wasLate: true,
    selfieUrl: null,
    equipmentUrls: [],
  });
  void notifyUsers(
    [profile.userId],
    'Force check-in approved',
    'Your BOM force-checked you in. Take a selfie and equipment photos before starting any order.',
    { type: 'attendance:force_checkin_evidence', employeeProfileId: profile.id }
  );
  if (profile.lateCheckInRequestedAt) {
    void resolveAttendanceRequest(
      [profile.vendor.userId, ...profile.vendor.managers.map((m) => m.userId)],
      {
        employeeProfileId: profile.id,
        requestKind: pendingRequestKind,
        decision: 'APPROVED',
        proName: profile.user.name,
      }
    );
  }

  return getHubAttendanceStatus(profile.userId);
}

/**
 * BOM marks a Working Professional available/unavailable for slot capacity.
 * Unavailable pros stay out of eligibility until BOM restores them or they check in.
 */
export async function setBomEmployeeAvailability(
  actorUserId: string,
  employeeProfileId: string,
  available: boolean
) {
  const actor = await prisma.user.findUnique({
    where: { id: actorUserId },
    select: {
      role: true,
      managerProfile: { select: { vendorId: true, zone: true } },
    },
  });
  if (!actor || actor.role !== 'OPERATIONS_MANAGER') {
    throw new DispatchError('FORBIDDEN', 'Only Business Operation Managers can manage pro availability', 403);
  }

  const profile = await prisma.employeeProfile.findUnique({
    where: { id: employeeProfileId },
    select: {
      id: true,
      userId: true,
      vendorId: true,
      expertKind: true,
      hubCheckedInAt: true,
      partnerSuspendedAt: true,
      terminationDueAt: true,
      user: { select: { name: true, status: true } },
    },
  });
  if (!profile) throw new DispatchError('NOT_FOUND', 'Professional not found', 404);
  if (profile.expertKind === 'SALES_MANAGER') {
    throw new DispatchError('BAD_REQUEST', 'Availability applies to Working Professionals only', 400);
  }

  await assertHomOwnsEmployeeHub(actor.managerProfile, profile.vendorId);

  const now = new Date();
  // Missed hub checkout auto-SUSPENDs the user. BOM restore must clear that too,
  // otherwise isAvailable=true but slots still exclude them (status !== ACTIVE).
  const updated = available
    ? (
        await prisma.$transaction([
          prisma.employeeProfile.update({
            where: { id: profile.id },
            data: {
              isAvailable: true,
              acceptingRequests: true,
              bomUnavailableAt: null,
            },
            select: {
              id: true,
              isAvailable: true,
              acceptingRequests: true,
              bomUnavailableAt: true,
              hubCheckedInAt: true,
              user: { select: { id: true, name: true } },
            },
          }),
          prisma.user.update({
            where: { id: profile.userId },
            data: { status: profile.partnerSuspendedAt || profile.terminationDueAt ? 'SUSPENDED' : 'ACTIVE' },
          }),
        ])
      )[0]
    : await prisma.employeeProfile.update({
        where: { id: profile.id },
        data: {
          isAvailable: false,
          acceptingRequests: false,
          bomUnavailableAt: now,
        },
        select: {
          id: true,
          isAvailable: true,
          acceptingRequests: true,
          bomUnavailableAt: true,
          hubCheckedInAt: true,
          user: { select: { id: true, name: true } },
        },
      });

  return {
    employeeId: updated.id,
    name: updated.user.name,
    available: updated.isAvailable !== false && !updated.bomUnavailableAt,
    bomUnavailable: Boolean(updated.bomUnavailableAt),
    checkedIn: Boolean(updated.hubCheckedInAt),
  };
}

/**
 * HOM unlocks check-out for a checked-in professional.
 * BOM works remotely, so this has no hub-radius limit.
 * Does not check them out — the pro must still be inside the hub radius and complete
 * the normal flow (selfie, equipment photos, pending cash).
 */
export async function homForceHubCheckOut(actorUserId: string, employeeProfileId: string) {
  const actor = await prisma.user.findUnique({
    where: { id: actorUserId },
    select: {
      role: true,
      managerProfile: { select: { vendorId: true, zone: true } },
    },
  });
  if (!actor || actor.role !== 'OPERATIONS_MANAGER') {
    throw new DispatchError('FORBIDDEN', 'Only Business Operation Managers can force check-out', 403);
  }

  const profile = await prisma.employeeProfile.findUnique({
    where: { id: employeeProfileId },
    select: {
      id: true,
      userId: true,
      vendorId: true,
      hubCheckedInAt: true,
      earlyCheckoutRequestedAt: true,
      user: { select: { name: true } },
    },
  });
  if (!profile) throw new DispatchError('NOT_FOUND', 'Professional not found', 404);
  if (!profile.hubCheckedInAt) {
    throw new DispatchError('NOT_CHECKED_IN', 'This professional is not checked in', 409);
  }

  await assertHomOwnsEmployeeHub(actor.managerProfile, profile.vendorId);

  const activeJob = await findActiveFieldJob(profile.id);
  if (activeJob) {
    throw new DispatchError(
      'ACTIVE_JOB',
      `Finish or reassign booking #${activeJob.bookingNumber} before unlocking check-out.`,
      409
    );
  }

  const requestedEarly = Boolean(profile.earlyCheckoutRequestedAt);
  await prisma.employeeProfile.update({
    where: { id: profile.id },
    data: {
      bomCheckoutUnlockedAt: new Date(),
      earlyCheckoutRequestedAt: null,
      acceptingRequests: false,
    },
  });

  void notifyUsers(
    [profile.userId],
    'Check-out unlocked',
    `Your BOM unlocked check-out. Take a selfie and equipment photos, then submit cash if needed. You cannot start orders until check-out is complete.`,
    { type: 'attendance:checkout_unlocked', employeeProfileId: profile.id }
  );
  if (requestedEarly) {
    const bomIds = await operationsUserIdsForHub(profile.vendorId);
    void resolveAttendanceRequest(bomIds, {
      employeeProfileId: profile.id,
      requestKind: 'EARLY_CHECK_OUT',
      decision: 'APPROVED',
      proName: profile.user.name,
    });
  }

  return getHubAttendanceStatus(profile.userId);
}

type AttendanceRequestKind = 'LATE_CHECK_IN' | 'CHECK_IN' | 'EARLY_CHECK_OUT';

async function operationsUserIdsForHub(vendorId: string): Promise<string[]> {
  const hub = await prisma.vendorProfile.findUnique({
    where: { id: vendorId },
    select: {
      userId: true,
      managers: { where: { kind: 'OPERATIONS' }, select: { userId: true } },
    },
  });
  if (!hub) return [];
  return [hub.userId, ...hub.managers.map((m) => m.userId)].filter(Boolean) as string[];
}

function notifyAttendanceRequest(
  userIds: string[],
  input: {
    employeeProfileId: string;
    requestKind: AttendanceRequestKind;
    title: string;
    message: string;
  }
) {
  void notifyUsers(userIds, input.title, input.message, {
    type: `attendance:${input.requestKind.toLowerCase()}_request`,
    employeeProfileId: input.employeeProfileId,
    requestKind: input.requestKind,
    ongoing: '1',
  });
}

function resolveAttendanceRequest(
  userIds: string[],
  input: {
    employeeProfileId: string;
    requestKind: AttendanceRequestKind;
    decision: 'APPROVED' | 'REJECTED';
    proName: string;
  }
) {
  const label =
    input.requestKind === 'EARLY_CHECK_OUT'
      ? 'Early check-out'
      : input.requestKind === 'CHECK_IN'
        ? 'Check-in'
        : 'Late check-in';
  const decision = input.decision === 'APPROVED' ? 'approved' : 'rejected';
  void notifyUsers(userIds, `${label} ${decision}`, `${input.proName}: ${label.toLowerCase()} request ${decision}.`, {
    type: 'attendance:request_resolved',
    employeeProfileId: input.employeeProfileId,
    requestKind: input.requestKind,
    decision: input.decision,
  });
}

/** Checked-in pro asks BOM to unlock check-out before 18:00 IST. */
export async function requestEarlyHubCheckOut(userId: string) {
  const profile = await prisma.employeeProfile.findUnique({
    where: { userId },
    select: {
      id: true,
      vendorId: true,
      hubCheckedInAt: true,
      bomCheckoutUnlockedAt: true,
      earlyCheckoutRequestedAt: true,
      postShiftReturnDeadlineAt: true,
      user: { select: { name: true } },
      vendor: { select: { companyName: true } },
    },
  });
  if (!profile) throw new DispatchError('FORBIDDEN', 'Only hub staff can request early check-out', 403);
  if (!profile.hubCheckedInAt) {
    throw new DispatchError('NOT_CHECKED_IN', 'Check in before requesting early check-out', 409);
  }
  const timing = computeShiftTiming(profile.hubCheckedInAt, new Date(), profile.postShiftReturnDeadlineAt);
  if (timing.canCheckOut || profile.bomCheckoutUnlockedAt) {
    throw new DispatchError('BAD_REQUEST', 'Check-out is already open. Use Check out at the hub.', 409);
  }
  const activeJob = await findActiveFieldJob(profile.id);
  if (activeJob) {
    throw new DispatchError(
      'ACTIVE_JOB',
      `Finish booking #${activeJob.bookingNumber} before requesting early check-out.`,
      409
    );
  }
  if (!profile.earlyCheckoutRequestedAt) {
    await prisma.employeeProfile.update({
      where: { id: profile.id },
      data: { earlyCheckoutRequestedAt: new Date() },
    });
    const bomIds = await operationsUserIdsForHub(profile.vendorId);
    notifyAttendanceRequest(bomIds, {
      employeeProfileId: profile.id,
      requestKind: 'EARLY_CHECK_OUT',
      title: 'Early check-out request',
      message: `${profile.user.name} is requesting early check-out at ${profile.vendor.companyName}. Accept or reject this request.`,
    });
  }
  return getHubAttendanceStatus(userId);
}

export async function rejectAttendanceRequest(
  actorUserId: string,
  employeeProfileId: string,
  requestKind: AttendanceRequestKind
) {
  const actor = await prisma.user.findUnique({
    where: { id: actorUserId },
    select: { role: true, managerProfile: { select: { vendorId: true, zone: true } } },
  });
  if (!actor || actor.role !== 'OPERATIONS_MANAGER') {
    throw new DispatchError('FORBIDDEN', 'Only Business Operation Managers can reject attendance requests', 403);
  }
  const profile = await prisma.employeeProfile.findUnique({
    where: { id: employeeProfileId },
    select: {
      id: true,
      userId: true,
      vendorId: true,
      hubCheckedInAt: true,
      lateCheckInRequestedAt: true,
      earlyCheckoutRequestedAt: true,
      user: { select: { name: true } },
    },
  });
  if (!profile) throw new DispatchError('NOT_FOUND', 'Professional not found', 404);
  await assertHomOwnsEmployeeHub(actor.managerProfile, profile.vendorId);

  if (requestKind === 'EARLY_CHECK_OUT') {
    if (!profile.earlyCheckoutRequestedAt) {
      return getHubAttendanceStatus(profile.userId);
    }
    await prisma.employeeProfile.update({
      where: { id: profile.id },
      data: { earlyCheckoutRequestedAt: null },
    });
    void notifyUsers(
      [profile.userId],
      'Early check-out rejected',
      'Your BOM rejected the early check-out request. Stay on shift until 18:00 IST.',
      { type: 'attendance:early_checkout_rejected', employeeProfileId: profile.id }
    );
  } else {
    if (!profile.lateCheckInRequestedAt || profile.hubCheckedInAt) {
      return getHubAttendanceStatus(profile.userId);
    }
    await prisma.employeeProfile.update({
      where: { id: profile.id },
      data: { lateCheckInRequestedAt: null },
    });
    void notifyUsers(
      [profile.userId],
      requestKind === 'CHECK_IN' ? 'Check-in rejected' : 'Late check-in rejected',
      'Your BOM rejected the check-in request.',
      { type: 'attendance:check_in_rejected', employeeProfileId: profile.id }
    );
  }

  const bomIds = await operationsUserIdsForHub(profile.vendorId);
  resolveAttendanceRequest(bomIds, {
    employeeProfileId: profile.id,
    requestKind,
    decision: 'REJECTED',
    proName: profile.user.name,
  });
  return getHubAttendanceStatus(profile.userId);
}

async function assertHomOwnsEmployeeHub(
  managerProfile: { vendorId: string | null; zone: string | null } | null | undefined,
  employeeVendorId: string
) {
  if (!managerProfile) {
    throw new DispatchError('FORBIDDEN', 'Manager hub assignment missing', 403);
  }
  const allowed = new Set<string>();
  if (managerProfile.vendorId) allowed.add(managerProfile.vendorId);
  for (const part of String(managerProfile.zone || '')
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean)) {
    if (/^[0-9a-f-]{36}$/i.test(part)) allowed.add(part);
  }
  if (allowed.size === 0 || !allowed.has(employeeVendorId)) {
    // Zone may contain hub names — resolve names to ids
    if (managerProfile.zone) {
      const names = String(managerProfile.zone)
        .split(',')
        .map((p) => p.trim())
        .filter((p) => p && !/^[0-9a-f-]{36}$/i.test(p));
      if (names.length) {
        const hubs = await prisma.vendorProfile.findMany({
          where: {
            OR: [
              { companyName: { in: names, mode: 'insensitive' } },
              { warehouseName: { in: names, mode: 'insensitive' } },
            ],
          },
          select: { id: true },
        });
        for (const h of hubs) allowed.add(h.id);
      }
    }
  }
  if (!allowed.has(employeeVendorId)) {
    throw new DispatchError('FORBIDDEN', 'This professional is not on one of your assigned hubs', 403);
  }
}
