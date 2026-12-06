/** Planned bookable day and attendance defaults for timed booking. */

/** All customer-facing slot wall clocks are India Standard Time (no DST). */
export const BOOKING_TIMEZONE = 'Asia/Kolkata';
/** Fixed IST offset from UTC (India does not observe DST). */
const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;

export const DAY_START_HOUR = 9; // 09:00 IST
/** Hub / bookable day ends at 18:00 IST sharp (09:00–18:00) unless hub catalog schedule overrides. */
export const DAY_END_HOUR = 18;
/**
 * Legacy finish grace past End when no hub schedule row exists.
 * Product default cutoff is DEFAULT_CUTOFF_MINUTES (End + 3h).
 */
export const DAY_END_GRACE_MINUTES = 0;
/** Default extra minutes after End that a job may still finish (BOM Slots cutoff). */
export const DEFAULT_CUTOFF_MINUTES = 180;
export const SHIFT_HOURS = DAY_END_HOUR - DAY_START_HOUR; // 9
export const CHECK_IN_GRACE_MINUTES = 30; // check-in allowed until Start+30 IST
export const DEFAULT_DAY_START_MINUTE = DAY_START_HOUR * 60;
export const DEFAULT_DAY_END_MINUTE = DAY_END_HOUR * 60;
/**
 * Customer-facing slot start grid: every 15 minutes (09:00, 09:15, 09:30, …).
 * A 1h booking at 09:15 occupies 09:15–10:15; next start may be 10:15 (no travel buffer).
 */
export const SLOT_STEP_MINUTES = 15;
/** Used for visit-chain adjacency / book-lead snap — not a travel buffer between jobs. */
export const SLOT_GAP_MINUTES = 15;
/** No travel/turnaround buffer between consecutive jobs. */
export const TRAVEL_BUFFER_MINUTES = 0;
export const SLOT_HOLD_TTL_SECONDS = 180; // 3 minutes
export const EXPRESS_LOOKAHEAD_HOURS = 2;
export const MAX_REQUIRED_PROFESSIONALS = 4;

/**
 * Parse a human duration label into minutes.
 * Ranges like "4-5 hours" / "90-120 mins" use the upper bound so slot capacity
 * never under-books vs the admin-facing label.
 */
export function parseDurationMinutes(
  durationMinutes?: number | null,
  durationText?: string | null
): number {
  if (durationMinutes != null && Number.isFinite(durationMinutes) && durationMinutes > 0) {
    return Math.round(durationMinutes);
  }
  const text = (durationText || '').toLowerCase().trim();
  if (!text) return 60;

  const hourRange = text.match(/(\d+(?:\.\d+)?)\s*-\s*(\d+(?:\.\d+)?)\s*h/);
  if (hourRange) {
    const hi = Math.max(parseFloat(hourRange[1]), parseFloat(hourRange[2]));
    return Math.round(hi * 60);
  }
  const minRange = text.match(/(\d+)\s*-\s*(\d+)\s*m/);
  if (minRange) {
    return Math.max(parseInt(minRange[1], 10), parseInt(minRange[2], 10));
  }

  const hourMatch = text.match(/(\d+(?:\.\d+)?)\s*h/);
  const minMatch = text.match(/(\d+)\s*m/);
  let mins = 0;
  if (hourMatch) mins += Math.round(parseFloat(hourMatch[1]) * 60);
  if (minMatch) mins += parseInt(minMatch[1], 10);
  return mins > 0 ? mins : 60;
}

/** Canonical minutes stored beside admin duration text (same source of truth). */
export function durationMinutesFromLabel(durationText?: string | null): number {
  return parseDurationMinutes(null, durationText || '60 mins');
}

/**
 * Resolve bookable duration for a package/service.
 * Prefer package duration text, then minutes, then service durationText.
 * Avoids the Prisma default `durationMinutes: 60` masking a real "3 hrs" / "5h" label.
 */
export function resolveBookingDurationMinutes(opts: {
  packageDurationMinutes?: number | null;
  packageDurationText?: string | null;
  serviceDurationText?: string | null;
}): number {
  const pkgText = (opts.packageDurationText || '').trim();
  const svcText = (opts.serviceDurationText || '').trim();
  const fromPkgText = parseDurationMinutes(null, pkgText || null);
  const fromSvcText = parseDurationMinutes(null, svcText || null);
  const fromMins =
    opts.packageDurationMinutes != null &&
    Number.isFinite(opts.packageDurationMinutes) &&
    opts.packageDurationMinutes > 0
      ? Math.round(opts.packageDurationMinutes)
      : 0;

  const isDefaultSixtyText = (t: string) => /^60\s*mins?$/i.test(t);

  if (pkgText && !isDefaultSixtyText(pkgText) && fromPkgText > 0) return fromPkgText;
  if (fromMins > 0) {
    if (fromMins === 60 && fromSvcText > 60) return fromSvcText;
    if (fromMins === 60 && fromPkgText > 60) return fromPkgText;
    return fromMins;
  }
  if (fromPkgText > 0) return fromPkgText;
  if (fromSvcText > 0) return fromSvcText;
  return 60;
}

/** YYYY-MM-DD for an instant in the booking timezone (Asia/Kolkata). */
export function ymdInBookingTz(date: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: BOOKING_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

/**
 * Instant when it is `hour:minute` on `dateYmd` in Asia/Kolkata.
 * Independent of the server's OS timezone (EC2 may be UTC/EU).
 */
export function atLocalTime(dateYmd: string, hour: number, minute = 0): Date {
  const [y, m, d] = dateYmd.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d, hour, minute, 0, 0) - IST_OFFSET_MS);
}

export function formatTimeSlotLabel(start: Date, end: Date): string {
  const fmt = (d: Date) =>
    d.toLocaleTimeString('en-US', {
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
      timeZone: BOOKING_TIMEZONE,
    });
  return `${fmt(start)} - ${fmt(end)}`;
}

export function intervalsOverlap(
  aStart: Date,
  aEnd: Date,
  bStart: Date,
  bEnd: Date,
  bufferMinutes = 0
): boolean {
  const bufMs = bufferMinutes * 60 * 1000;
  return aStart.getTime() < bEnd.getTime() + bufMs && bStart.getTime() < aEnd.getTime() + bufMs;
}
