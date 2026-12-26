import { BookingStatus } from '@prisma/client';
import { prisma } from '../config/prisma';
import {
  CHECK_IN_GRACE_MINUTES,
  DEFAULT_CUTOFF_MINUTES,
  DEFAULT_DAY_END_MINUTE,
  DEFAULT_DAY_START_MINUTE,
  atLocalTime,
  ymdInBookingTz,
} from '../config/scheduling';

export type ResolvedHubSchedule = {
  dayStartMinute: number;
  dayEndMinute: number;
  cutoffMinutes: number;
  checkInGraceMinutes: number;
  source: 'subcategory' | 'category' | 'default';
};

const OPEN_BOOKING_STATUSES: BookingStatus[] = [
  'PENDING',
  'ACCEPTED',
  'ASSIGNED',
  'ON_HOLD',
  'ON_THE_WAY',
  'ARRIVED',
  'IN_PROGRESS',
  'AWAITING_CUSTOMER_CONFIRMATION',
  'AWAITING_PAYMENT',
  'DISPUTED',
];

export function defaultHubSchedule(): ResolvedHubSchedule {
  return {
    dayStartMinute: DEFAULT_DAY_START_MINUTE,
    dayEndMinute: DEFAULT_DAY_END_MINUTE,
    cutoffMinutes: DEFAULT_CUTOFF_MINUTES,
    checkInGraceMinutes: CHECK_IN_GRACE_MINUTES,
    source: 'default',
  };
}

/** Client board bounds — apps must not hardcode 09:00–18:00. */
export function toScheduleApiPayload(schedule: ResolvedHubSchedule) {
  return {
    dayStartMinute: schedule.dayStartMinute,
    dayEndMinute: schedule.dayEndMinute,
    cutoffMinutes: schedule.cutoffMinutes,
    checkInGraceMinutes: schedule.checkInGraceMinutes,
    source: schedule.source,
  };
}

function normalizeSubKey(subCategoryId?: string | null): string {
  return (subCategoryId || '').trim();
}

function rowToResolved(
  row: {
    dayStartMinute: number;
    dayEndMinute: number;
    cutoffMinutes: number;
    checkInGraceMinutes: number;
  },
  source: 'subcategory' | 'category'
): ResolvedHubSchedule {
  return {
    dayStartMinute: row.dayStartMinute,
    dayEndMinute: row.dayEndMinute,
    cutoffMinutes: row.cutoffMinutes,
    checkInGraceMinutes: row.checkInGraceMinutes > 0 ? row.checkInGraceMinutes : CHECK_IN_GRACE_MINUTES,
    source,
  };
}

const SCHEDULE_TTL_MS = 30_000;
const scheduleCache = new Map<string, { at: number; schedule: ResolvedHubSchedule }>();

/** Subcategory override → category → product defaults (09:00 / 18:00 / +3h). */
export async function resolveSchedule(params: {
  vendorId: string;
  categoryId: string;
  subCategoryId?: string | null;
}): Promise<ResolvedHubSchedule> {
  const vendorId = params.vendorId;
  const categoryId = params.categoryId;
  if (!vendorId || !categoryId) return defaultHubSchedule();

  const subKey = normalizeSubKey(params.subCategoryId);
  const cacheKey = `${vendorId}|${categoryId}|${subKey}`;
  const cached = scheduleCache.get(cacheKey);
  if (cached && Date.now() - cached.at < SCHEDULE_TTL_MS) return cached.schedule;

  const keys = subKey
    ? [
        { vendorId, categoryId, subCategoryId: subKey },
        { vendorId, categoryId, subCategoryId: '' },
      ]
    : [{ vendorId, categoryId, subCategoryId: '' }];

  const rows = await prisma.hubCatalogSchedule.findMany({
    where: {
      isActive: true,
      OR: keys,
    },
    select: {
      subCategoryId: true,
      dayStartMinute: true,
      dayEndMinute: true,
      cutoffMinutes: true,
      checkInGraceMinutes: true,
    },
  });

  let schedule = defaultHubSchedule();
  if (subKey) {
    const sub = rows.find((r) => r.subCategoryId === subKey);
    if (sub) schedule = rowToResolved(sub, 'subcategory');
  }
  if (schedule.source === 'default') {
    const cat = rows.find((r) => r.subCategoryId === '');
    if (cat) schedule = rowToResolved(cat, 'category');
  }
  scheduleCache.set(cacheKey, { at: Date.now(), schedule });
  if (scheduleCache.size > 400) {
    const cutoff = Date.now() - SCHEDULE_TTL_MS;
    for (const [k, v] of scheduleCache) {
      if (v.at < cutoff) scheduleCache.delete(k);
    }
  }
  return schedule;
}

export type DayBounds = {
  dayStart: Date;
  dayEnd: Date;
  finishBy: Date;
  schedule: ResolvedHubSchedule;
};

export function dayBoundsFromSchedule(dateYmd: string, schedule: ResolvedHubSchedule): DayBounds {
  const startH = Math.floor(schedule.dayStartMinute / 60);
  const startM = schedule.dayStartMinute % 60;
  const endH = Math.floor(schedule.dayEndMinute / 60);
  const endM = schedule.dayEndMinute % 60;
  const dayStart = atLocalTime(dateYmd, startH, startM);
  const dayEnd = atLocalTime(dateYmd, endH, endM);
  const finishBy = new Date(dayEnd.getTime() + schedule.cutoffMinutes * 60 * 1000);
  return { dayStart, dayEnd, finishBy, schedule };
}

export async function resolveDayBounds(params: {
  vendorId: string;
  categoryId: string;
  subCategoryId?: string | null;
  dateYmd: string;
}): Promise<DayBounds> {
  const schedule = await resolveSchedule(params);
  return dayBoundsFromSchedule(params.dateYmd, schedule);
}

/** Earliest category-level Start on the hub (BOM overview / no catalog); else default 09:00. */
export async function resolveHubCheckInStart(vendorId: string): Promise<{
  dayStartMinute: number;
  checkInGraceMinutes: number;
}> {
  if (!vendorId) {
    return {
      dayStartMinute: DEFAULT_DAY_START_MINUTE,
      checkInGraceMinutes: CHECK_IN_GRACE_MINUTES,
    };
  }
  const rows = await prisma.hubCatalogSchedule.findMany({
    where: { vendorId, isActive: true, subCategoryId: '' },
    select: { dayStartMinute: true, checkInGraceMinutes: true },
  });
  if (rows.length === 0) {
    return {
      dayStartMinute: DEFAULT_DAY_START_MINUTE,
      checkInGraceMinutes: CHECK_IN_GRACE_MINUTES,
    };
  }
  let best = rows[0];
  for (const r of rows) {
    if (r.dayStartMinute < best.dayStartMinute) best = r;
  }
  return {
    dayStartMinute: best.dayStartMinute,
    checkInGraceMinutes:
      best.checkInGraceMinutes > 0 ? best.checkInGraceMinutes : CHECK_IN_GRACE_MINUTES,
  };
}

/**
 * Expert check-in = earliest Start among catalogs they are assigned to
 * (subcategory override → category → default), grace always +30 from that Start.
 * No catalog assignment → hub category Start (same as resolveHubCheckInStart).
 */
export async function resolveEmployeeCheckInStart(params: {
  vendorId: string;
  employeeId: string;
}): Promise<{
  dayStartMinute: number;
  checkInGraceMinutes: number;
  source: 'employee_catalog' | 'hub' | 'default';
}> {
  const { vendorId, employeeId } = params;
  if (!vendorId || !employeeId) {
    return { ...defaultHubSchedule(), source: 'default' };
  }

  const [subRows, pkgRows] = await Promise.all([
    prisma.employeeSubCategory.findMany({
      where: { employeeId },
      select: {
        subCategoryId: true,
        subCategory: { select: { categoryId: true } },
      },
    }),
    prisma.employeePackage.findMany({
      where: { employeeId },
      select: {
        package: {
          select: {
            service: { select: { categoryId: true, subCategoryId: true } },
          },
        },
      },
    }),
  ]);

  const keys = new Map<string, { categoryId: string; subCategoryId: string | null }>();
  for (const row of subRows) {
    const categoryId = row.subCategory?.categoryId;
    if (!categoryId) continue;
    const subCategoryId = row.subCategoryId || null;
    keys.set(`${categoryId}::${subCategoryId || ''}`, { categoryId, subCategoryId });
  }
  for (const row of pkgRows) {
    const service = row.package?.service;
    if (!service?.categoryId) continue;
    const categoryId = service.categoryId;
    const subCategoryId = service.subCategoryId || null;
    keys.set(`${categoryId}::${subCategoryId || ''}`, { categoryId, subCategoryId });
  }

  if (keys.size === 0) {
    const hub = await resolveHubCheckInStart(vendorId);
    return { ...hub, source: 'hub' };
  }

  let best: ResolvedHubSchedule | null = null;
  for (const key of keys.values()) {
    const resolved = await resolveSchedule({
      vendorId,
      categoryId: key.categoryId,
      subCategoryId: key.subCategoryId,
    });
    if (!best || resolved.dayStartMinute < best.dayStartMinute) {
      best = resolved;
    }
  }

  if (!best) {
    const hub = await resolveHubCheckInStart(vendorId);
    return { ...hub, source: 'hub' };
  }

  return {
    dayStartMinute: best.dayStartMinute,
    checkInGraceMinutes:
      best.checkInGraceMinutes > 0 ? best.checkInGraceMinutes : CHECK_IN_GRACE_MINUTES,
    source: 'employee_catalog',
  };
}

export async function countFutureOpenBookingsForCatalog(params: {
  vendorId: string;
  categoryId: string;
  subCategoryId?: string | null;
}): Promise<number> {
  const today = ymdInBookingTz();
  const subKey = normalizeSubKey(params.subCategoryId);
  return prisma.booking.count({
    where: {
      vendorId: params.vendorId,
      status: { in: OPEN_BOOKING_STATUSES },
      scheduledDate: { gte: today },
      service: {
        categoryId: params.categoryId,
        ...(subKey ? { subCategoryId: subKey } : {}),
      },
    },
  });
}

export function minutesToHhMm(total: number): string {
  const h = Math.floor(total / 60);
  const m = total % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

export function parseHhMmToMinutes(raw: string): number | null {
  const t = (raw || '').trim();
  const m = t.match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const h = parseInt(m[1], 10);
  const min = parseInt(m[2], 10);
  if (!Number.isFinite(h) || !Number.isFinite(min) || h < 0 || h > 23 || min < 0 || min > 59) {
    return null;
  }
  return h * 60 + min;
}

const ALLOWED_CUTOFFS = new Set([30, 60, 90, 120, 180, 240, 300, 360]);

export function normalizeCutoffMinutes(raw: number): number | null {
  if (!Number.isFinite(raw)) return null;
  const n = Math.round(raw);
  if (ALLOWED_CUTOFFS.has(n)) return n;
  if (n > 0 && n <= 360) return n;
  return null;
}

export { ALLOWED_CUTOFFS };
