import type { BookingStatus } from '@prisma/client';

/**
 * Pure (side-effect free, DB-free) decision rules for warehouse routing, expert selection,
 * call authorization and location visibility. Everything here is deterministic so it can be
 * unit-tested without a database or a clock.
 */

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Statuses in which an expert is considered to be "busy" with a job. */
export const ACTIVE_JOB_STATUSES: BookingStatus[] = ['ASSIGNED', 'ACCEPTED', 'ON_THE_WAY', 'ARRIVED', 'IN_PROGRESS'];

/** Workload rule: an expert may hold at most this many open jobs (offers included). */
export const MAX_ACTIVE_JOBS_PER_EXPERT = 1;

/** After this many failed auto-assign attempts the booking is escalated to super admins. */
export const ESCALATE_AFTER_ATTEMPTS = 6;

/** After this many failed auto-assign attempts the worker stops retrying and leaves the booking to the admin desk. */
export const MAX_AUTO_ASSIGN_ATTEMPTS = 20;

/** Statuses in which the assigned expert may see the customer's exact pinned location. */
export const EXACT_LOCATION_STATUSES: BookingStatus[] = [
  'ASSIGNED',
  'ACCEPTED',
  'ON_THE_WAY',
  'ARRIVED',
  'IN_PROGRESS',
  'AWAITING_CUSTOMER_CONFIRMATION',
  'AWAITING_PAYMENT',
  'DISPUTED',
];

/** Statuses in which the customer and the assigned expert may open a private call. */
export const CALLABLE_STATUSES: BookingStatus[] = [
  'ASSIGNED',
  'ACCEPTED',
  'ON_THE_WAY',
  'ARRIVED',
  'IN_PROGRESS',
];

/** Same window as calling: in-app chat is order-scoped and revoked after completion/cancel. */
export const CHATTABLE_STATUSES: BookingStatus[] = [
  'ASSIGNED',
  'ACCEPTED',
  'ON_THE_WAY',
  'ARRIVED',
  'IN_PROGRESS',
];

/** Live GPS is only shared while the assigned professional is actively executing. */
export const TRACKABLE_STATUSES: BookingStatus[] = [
  'ASSIGNED',
  'ACCEPTED',
  'ON_THE_WAY',
  'ARRIVED',
  'IN_PROGRESS',
];

/** Start PIN may only be verified after the professional has arrived. */
export const START_OTP_ELIGIBLE_STATUSES: BookingStatus[] = ['ARRIVED'];

/** A ringing call that is not answered within this window is marked MISSED. */
export const CALL_RING_TIMEOUT_SECONDS = 60;

export const DIRECT_ASSIGNMENT_SOURCES = ['PHONE_HUB', 'SALES_MANAGER', 'EXPERT_TEAM'] as const;

export function usesDirectExpertAssignment(source: string | null | undefined): boolean {
  return DIRECT_ASSIGNMENT_SOURCES.includes(source as (typeof DIRECT_ASSIGNMENT_SOURCES)[number]);
}

export function usesCustomerAssignmentWorkflow(source: string | null | undefined): boolean {
  return source === 'CUSTOMER_APP' || !source;
}

// ---------------------------------------------------------------------------
// Coordinates
// ---------------------------------------------------------------------------

export function isValidCoordinate(lat: unknown, lng: unknown): boolean {
  if (typeof lat !== 'number' || typeof lng !== 'number') return false;
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return false;
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return false;
  // (0,0) is the "null island" default emitted by unset GPS fixes; never a real service address here.
  if (lat === 0 && lng === 0) return false;
  return true;
}

export function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Math.round(R * c * 10) / 10;
}

/** Rounds to 2 decimals (~1.1 km) so a non-assigned party only learns the neighbourhood. */
export function approximateCoordinate(value: number | null | undefined): number | null {
  if (value == null) return null;
  return Math.round(value * 100) / 100;
}

export function addSeconds(date: Date, seconds: number): Date {
  return new Date(date.getTime() + seconds * 1000);
}

// ---------------------------------------------------------------------------
// Warehouse resolution
// ---------------------------------------------------------------------------

export interface WarehouseCandidate {
  id: string;
  latitude: number | null;
  longitude: number | null;
  serviceRadiusKm: number;
  location: string;
  /** Vendor catalog offers the service (or has an empty catalog = general partner, matching existing behaviour). */
  offersService: boolean;
  availableExperts: number;
}

export interface WarehouseResolution {
  vendorId: string;
  distanceKm: number | null;
  matchedBy: 'RADIUS' | 'CITY_TEXT';
}

type QualifiedWarehouse = WarehouseResolution & { availableExperts: number };

/**
 * Deterministically picks the warehouse (vendor hub) responsible for a service location.
 *
 *  1. Only vendors that offer the service are considered.
 *  2. A vendor with coordinates qualifies when the service point lies inside its `serviceRadiusKm`.
 *  3. A vendor WITHOUT coordinates may qualify through a city/location text match (legacy data only).
 *  4. A customer-preferred vendor is honoured only when it qualifies (the client never dictates routing).
 *  5. Overlapping areas: nearest hub wins; ties -> most available experts -> lowest id.
 *     Radius matches always outrank text matches.
 *
 * Returns null when nobody serves the location: the caller must NOT fall back to an unrelated vendor.
 */
export function resolveWarehouse(
  candidates: WarehouseCandidate[],
  point: { lat: number; lng: number } | null,
  city: string | null,
  preferredVendorId?: string | null
): WarehouseResolution | null {
  const normalizedCity = (city || '').toLowerCase().trim();

  const qualified: QualifiedWarehouse[] = [];
  for (const c of candidates) {
    if (!c.offersService) continue;

    const hasCoords = c.latitude != null && c.longitude != null;

    if (hasCoords && point) {
      const distanceKm = haversineKm(point.lat, point.lng, c.latitude as number, c.longitude as number);
      if (distanceKm <= c.serviceRadiusKm) {
        qualified.push({ vendorId: c.id, distanceKm, matchedBy: 'RADIUS', availableExperts: c.availableExperts });
      }
      continue;
    }

    if (!hasCoords) {
      const loc = (c.location || '').toLowerCase().trim();
      if (normalizedCity && loc && (loc.includes(normalizedCity) || normalizedCity.includes(loc))) {
        qualified.push({ vendorId: c.id, distanceKm: null, matchedBy: 'CITY_TEXT', availableExperts: c.availableExperts });
      }
    }
  }

  if (qualified.length === 0) return null;

  if (preferredVendorId) {
    const preferred = qualified.find((q) => q.vendorId === preferredVendorId);
    if (preferred) return stripExperts(preferred);
  }

  qualified.sort((a, b) => {
    if (a.matchedBy !== b.matchedBy) return a.matchedBy === 'RADIUS' ? -1 : 1;
    if (a.distanceKm != null && b.distanceKm != null && a.distanceKm !== b.distanceKm) {
      return a.distanceKm - b.distanceKm;
    }
    if (a.availableExperts !== b.availableExperts) return b.availableExperts - a.availableExperts;
    return a.vendorId < b.vendorId ? -1 : a.vendorId > b.vendorId ? 1 : 0;
  });

  return stripExperts(qualified[0]);
}

function stripExperts(q: QualifiedWarehouse): WarehouseResolution {
  return { vendorId: q.vendorId, distanceKm: q.distanceKm, matchedBy: q.matchedBy };
}

// ---------------------------------------------------------------------------
// Expert selection
// ---------------------------------------------------------------------------

export interface ExpertCandidate {
  id: string;
  userId: string;
  isAvailable: boolean;
  userActive: boolean;
  lastAssignedAt: Date | null;
  completedJobs: number;
  activeJobs: number;
  /** Already rejected / let this booking's offer expire. */
  excludedForBooking: boolean;
  acceptingRequests?: boolean;
  vendorActive?: boolean;
  /** Prefer checked-in when ranking; not required for auto-assign. */
  hubCheckedIn?: boolean;
}

/**
 * Auto-assign pool: active hub WPs who are not already busy on another job.
 * Check-in / Online is preferred in ranking but not required — pros get the job,
 * then check in at the hub and execute.
 */
export function isExpertEligible(e: ExpertCandidate, maxActiveJobs = MAX_ACTIVE_JOBS_PER_EXPERT): boolean {
  if (!e.userActive) return false;
  if (e.vendorActive === false) return false;
  if (e.excludedForBooking) return false;
  return e.activeJobs < maxActiveJobs;
}

/** True when the WP can receive a *new* assignment (check-in not required). */
export function isExpertAssignableNow(e: {
  isAvailable?: boolean | null;
  acceptingRequests?: boolean | null;
  bomUnavailableAt?: Date | string | null;
  hubCheckedInAt?: Date | string | null;
  user?: { status?: string | null; deletedAt?: Date | string | null } | null;
}): boolean {
  if (e.user && (e.user.status !== 'ACTIVE' || e.user.deletedAt)) return false;
  // BOM-forced unavailable: keep live jobs, but never assign newly.
  if (e.bomUnavailableAt) return false;
  return true;
}

export interface ScoredExpertCandidate extends ExpertCandidate {
  vendorId: string;
  offersService: boolean;
  distanceKm: number | null;
  etaMinutes: number | null;
  score: number;
}

export interface ExpertScoringOptions {
  maxDistanceKm: number;
  speedKmh: number;
}

export function estimateEtaMinutes(distanceKm: number | null | undefined, speedKmh: number): number | null {
  if (distanceKm == null || !Number.isFinite(distanceKm) || speedKmh <= 0) return null;
  return Math.max(1, Math.round((distanceKm / speedKmh) * 60));
}

/**
 * Higher is better. Distance is the largest factor, but an unavailable or occupied
 * professional never wins because they are filtered out before scoring.
 */
export function scoreExpertCandidate(
  candidate: Omit<ScoredExpertCandidate, 'score' | 'etaMinutes'> & { etaMinutes?: number | null },
  options: ExpertScoringOptions
): number {
  const maxDistance = Math.max(options.maxDistanceKm, 0.1);
  const distanceScore =
    candidate.distanceKm == null ? 8 : (1 - Math.min(candidate.distanceKm / maxDistance, 1)) * 40;
  const availabilityScore = candidate.isAvailable && candidate.acceptingRequests !== false ? 25 : 0;
  const checkedInScore = candidate.hubCheckedIn ? 15 : 0;
  const workloadScore = (1 - Math.min(candidate.activeJobs / Math.max(MAX_ACTIVE_JOBS_PER_EXPERT, 1), 1)) * 15;
  const vendorScore = candidate.vendorActive === false ? 0 : 10;
  const serviceScore = candidate.offersService ? 5 : 0;
  const eta = candidate.etaMinutes ?? estimateEtaMinutes(candidate.distanceKm, options.speedKmh);
  const etaScore = eta == null ? 2 : (1 - Math.min(eta / 90, 1)) * 5;
  return Math.round(
    (distanceScore + availabilityScore + checkedInScore + workloadScore + vendorScore + serviceScore + etaScore) *
      10
  ) / 10;
}

export function rankExpertsByScore(
  candidates: Array<Omit<ScoredExpertCandidate, 'score' | 'etaMinutes'> & { etaMinutes?: number | null }>,
  options: ExpertScoringOptions,
  maxActiveJobs = MAX_ACTIVE_JOBS_PER_EXPERT
): ScoredExpertCandidate[] {
  return candidates
    .filter((c) => isExpertEligible(c, maxActiveJobs) && c.offersService)
    .map((c) => {
      const etaMinutes = c.etaMinutes ?? estimateEtaMinutes(c.distanceKm, options.speedKmh);
      return { ...c, etaMinutes, score: scoreExpertCandidate({ ...c, etaMinutes }, options) };
    })
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (a.distanceKm != null && b.distanceKm != null && a.distanceKm !== b.distanceKm) {
        return a.distanceKm - b.distanceKm;
      }
      const at = a.lastAssignedAt ? a.lastAssignedAt.getTime() : Number.NEGATIVE_INFINITY;
      const bt = b.lastAssignedAt ? b.lastAssignedAt.getTime() : Number.NEGATIVE_INFINITY;
      if (at !== bt) return at < bt ? -1 : 1;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
}

/**
 * Fair, deterministic ordering of eligible experts:
 * least recently assigned first (never-assigned first) -> fewest lifetime jobs -> lowest id.
 */
export function rankEligibleExperts(
  candidates: ExpertCandidate[],
  maxActiveJobs = MAX_ACTIVE_JOBS_PER_EXPERT
): ExpertCandidate[] {
  return candidates
    .filter((c) => isExpertEligible(c, maxActiveJobs))
    .sort((a, b) => {
      // Prefer checked-in / online, then fair rotation.
      const aReady = (a.hubCheckedIn ? 2 : 0) + (a.isAvailable && a.acceptingRequests !== false ? 1 : 0);
      const bReady = (b.hubCheckedIn ? 2 : 0) + (b.isAvailable && b.acceptingRequests !== false ? 1 : 0);
      if (aReady !== bReady) return bReady - aReady;
      const at = a.lastAssignedAt ? a.lastAssignedAt.getTime() : Number.NEGATIVE_INFINITY;
      const bt = b.lastAssignedAt ? b.lastAssignedAt.getTime() : Number.NEGATIVE_INFINITY;
      if (at !== bt) return at < bt ? -1 : 1;
      if (a.completedJobs !== b.completedJobs) return a.completedJobs - b.completedJobs;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
}

// ---------------------------------------------------------------------------
// Expert travel-status transitions
// ---------------------------------------------------------------------------

/** Start journey is allowed from ASSIGNED (no Accept step) or ACCEPTED. */
const EXPERT_TRAVEL_TRANSITIONS: Partial<Record<BookingStatus, BookingStatus>> = {
  ASSIGNED: 'ON_THE_WAY',
  ACCEPTED: 'ON_THE_WAY',
  ON_THE_WAY: 'ARRIVED',
};

export function isValidExpertTravelTransition(from: BookingStatus, to: BookingStatus): boolean {
  return EXPERT_TRAVEL_TRANSITIONS[from] === to;
}

// ---------------------------------------------------------------------------
// Location visibility
// ---------------------------------------------------------------------------

export type LocationViewerRole = 'CUSTOMER_OWNER' | 'VENDOR_OWNER' | 'ASSIGNED_EXPERT' | 'OTHER_EXPERT' | 'SUPER_ADMIN';

/**
 * Exact pinned coordinates are only visible to: the owning customer, the owning vendor (provider),
 * super admins and - once the booking is accepted - the assigned expert. Anyone else (e.g. other
 * experts of the same warehouse looking at the pool, or the assigned expert before acceptance) only
 * sees the neighbourhood.
 */
export function canSeeExactLocation(viewer: LocationViewerRole, status: BookingStatus): boolean {
  switch (viewer) {
    case 'CUSTOMER_OWNER':
    case 'VENDOR_OWNER':
    case 'SUPER_ADMIN':
      return true;
    case 'ASSIGNED_EXPERT':
      return EXACT_LOCATION_STATUSES.includes(status);
    default:
      return false;
  }
}

// ---------------------------------------------------------------------------
// Call authorization
// ---------------------------------------------------------------------------

export type CallParticipantRole = 'CUSTOMER' | 'EXPERT' | 'DESK_MANAGER';

/** Desk / field-created bookings — professional in-app calls go to Sales Manager (not the customer). */
export const DESK_CALL_SOURCES: string[] = ['SALES_MANAGER', 'PHONE_HUB', 'EXPERT_TEAM'];

export function isDeskCallBookingSource(source: string | null | undefined): boolean {
  return !!source && DESK_CALL_SOURCES.includes(source);
}

export interface CallAccessInput {
  status: BookingStatus;
  customerUserId: string | null | undefined;
  expertUserId: string | null | undefined;
  /** Teammate / helper on the booking — may also call the customer. */
  helperUserId?: string | null | undefined;
  /** Sales Manager / desk assigner userId for desk-created bookings. */
  deskManagerUserId?: string | null | undefined;
  isDeskManaged?: boolean;
  userId: string;
}

export type CallAccessDecision =
  | { allowed: true; participantRole: CallParticipantRole; peerUserId: string }
  | { allowed: false; code: 'FORBIDDEN' | 'CALL_NOT_AVAILABLE'; message: string; httpStatus: number };

/**
 * Customer-app bookings: customer ↔ assigned expert.
 * Desk bookings (Sales Manager / Provider / Hub OM created): expert ↔ Sales Manager only.
 */
export function evaluateCallAccess(input: CallAccessInput): CallAccessDecision {
  const {
    status,
    customerUserId,
    expertUserId,
    helperUserId,
    deskManagerUserId,
    isDeskManaged,
    userId,
  } = input;

  if (!CALLABLE_STATUSES.includes(status)) {
    return {
      allowed: false,
      code: 'CALL_NOT_AVAILABLE',
      message: `Calling is not available while the booking is ${status}`,
      httpStatus: 409,
    };
  }

  if (isDeskManaged) {
    if (!expertUserId || !deskManagerUserId) {
      return {
        allowed: false,
        code: 'CALL_NOT_AVAILABLE',
        message: !expertUserId
          ? 'No professional is assigned to this desk booking yet'
          : 'No Sales Manager / hub Partner is available to receive this call. Assign a Sales Manager or ensure the Partner account is active.',
        httpStatus: 409,
      };
    }
    const isExpert = expertUserId === userId || (!!helperUserId && helperUserId === userId);
    const isDeskManager = deskManagerUserId === userId;
    if (!isExpert && !isDeskManager) {
      return {
        allowed: false,
        code: 'FORBIDDEN',
        message: 'Only the assigned professional and the Sales Manager can call each other on this desk booking',
        httpStatus: 403,
      };
    }
    return isExpert
      ? { allowed: true, participantRole: 'EXPERT', peerUserId: deskManagerUserId }
      : { allowed: true, participantRole: 'DESK_MANAGER', peerUserId: expertUserId };
  }

  const isCustomer = !!customerUserId && customerUserId === userId;
  const isExpert = !!expertUserId && expertUserId === userId;
  const isHelper = !!helperUserId && helperUserId === userId;

  if (!isCustomer && !isExpert && !isHelper) {
    return {
      allowed: false,
      code: 'FORBIDDEN',
      message: 'Only the booking customer and the assigned expert can call each other for this booking',
      httpStatus: 403,
    };
  }

  if ((!expertUserId && !helperUserId) || !customerUserId) {
    return {
      allowed: false,
      code: 'CALL_NOT_AVAILABLE',
      message: 'No expert has accepted this booking yet',
      httpStatus: 409,
    };
  }

  if (isCustomer) {
    // Prefer lead expert; fall back to helper if lead missing.
    const peer = expertUserId || helperUserId!;
    return { allowed: true, participantRole: 'CUSTOMER', peerUserId: peer };
  }

  return { allowed: true, participantRole: 'EXPERT', peerUserId: customerUserId };
}

/** Fixed per-role Agora UIDs: a channel has exactly two participants, so no hashing / collisions. */
export function agoraUidForRole(role: CallParticipantRole): number {
  if (role === 'CUSTOMER') return 1001;
  if (role === 'DESK_MANAGER') return 3003;
  return 2002;
}

/** Booking-scoped channel name: <= 64 chars, ASCII alphanumerics + underscore only. */
export function channelNameForBooking(bookingId: string): string {
  const clean = bookingId.replace(/[^a-zA-Z0-9]/g, '');
  return `sfx_${clean}`.substring(0, 64);
}
