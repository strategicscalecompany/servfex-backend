import { AttendanceDayStatus, CatalogAssignmentPriority } from '@prisma/client';
import { prisma } from '../config/prisma';
import { atLocalTime, ymdInBookingTz } from '../config/scheduling';
import { asDecimal, toMoney } from '../utils/money';
import {
  dayBoundsFromSchedule,
  resolveSchedule,
  type ResolvedHubSchedule,
} from './hub-catalog-schedule.service';
import {
  computeExpertPayoutFromPercent,
  daysInCalendarMonth,
  maxWorkingDaysForMonth,
  maxWorkingDaysForYmd,
  resolveIncentiveShareFields,
  type ResolvedIncentiveShare,
} from './vendor-expert-share.service';

export { maxWorkingDaysForMonth, maxWorkingDaysForYmd, daysInCalendarMonth };

export function effectiveRequiredWorkingDays(
  configured: number | null | undefined,
  monthYmd: string
): number | null {
  if (configured == null || !Number.isFinite(configured) || configured < 1) return null;
  const max = maxWorkingDaysForYmd(monthYmd);
  return Math.min(Math.floor(configured), max);
}

export type PrimaryCatalogRef = {
  categoryId: string;
  subCategoryId: string | null;
  packageId: string | null;
  source: 'CATEGORY' | 'SUBCATEGORY' | 'PACKAGE';
};

export async function resolveEmployeePrimaryCatalog(
  employeeId: string
): Promise<PrimaryCatalogRef | null> {
  const [cat, sub, pkg] = await Promise.all([
    prisma.employeeCategory.findFirst({
      where: { employeeId, priority: CatalogAssignmentPriority.PRIMARY },
      select: { categoryId: true },
    }),
    prisma.employeeSubCategory.findFirst({
      where: { employeeId, priority: CatalogAssignmentPriority.PRIMARY },
      select: {
        subCategoryId: true,
        subCategory: { select: { categoryId: true } },
      },
    }),
    prisma.employeePackage.findFirst({
      where: { employeeId, priority: CatalogAssignmentPriority.PRIMARY },
      select: {
        packageId: true,
        package: {
          select: {
            service: { select: { categoryId: true, subCategoryId: true } },
          },
        },
      },
    }),
  ]);

  if (cat) {
    return {
      categoryId: cat.categoryId,
      subCategoryId: null,
      packageId: null,
      source: 'CATEGORY',
    };
  }
  if (sub?.subCategory?.categoryId) {
    return {
      categoryId: sub.subCategory.categoryId,
      subCategoryId: sub.subCategoryId,
      packageId: null,
      source: 'SUBCATEGORY',
    };
  }
  if (pkg?.package?.service?.categoryId) {
    return {
      categoryId: pkg.package.service.categoryId,
      subCategoryId: pkg.package.service.subCategoryId ?? null,
      packageId: pkg.packageId,
      source: 'PACKAGE',
    };
  }
  return null;
}

export async function resolvePrimaryHubSchedule(
  vendorId: string,
  employeeId: string
): Promise<{ schedule: ResolvedHubSchedule; primary: PrimaryCatalogRef | null }> {
  const primary = await resolveEmployeePrimaryCatalog(employeeId);
  if (!primary) {
    const { defaultHubSchedule } = await import('./hub-catalog-schedule.service');
    return { schedule: defaultHubSchedule(), primary: null };
  }
  const schedule = await resolveSchedule({
    vendorId,
    categoryId: primary.categoryId,
    subCategoryId: primary.subCategoryId,
  });
  return { schedule, primary };
}

function shiftHoursPerDay(schedule: ResolvedHubSchedule): number {
  const minutes = Math.max(0, schedule.dayEndMinute - schedule.dayStartMinute);
  return Math.round((minutes / 60) * 100) / 100;
}

/** Minutes of [checkIn, checkOut] intersecting [dayStart, finishBy]. */
export function countableLoginMinutesForDay(params: {
  dateYmd: string;
  schedule: ResolvedHubSchedule;
  checkInAt: Date | null | undefined;
  checkOutAt: Date | null | undefined;
  now?: Date;
}): number {
  const { dateYmd, schedule, checkInAt } = params;
  if (!checkInAt) return 0;
  const { dayStart, finishBy } = dayBoundsFromSchedule(dateYmd, schedule);
  const now = params.now ?? new Date();
  const checkOutAt = params.checkOutAt ?? (ymdInBookingTz(now) === dateYmd ? now : finishBy);
  const startMs = Math.max(checkInAt.getTime(), dayStart.getTime());
  const endMs = Math.min(checkOutAt.getTime(), finishBy.getTime());
  if (endMs <= startMs) return 0;
  return Math.round((endMs - startMs) / 60000);
}

export type MonthIncentiveProgress = {
  monthYmd: string;
  monthLabel: string;
  daysInMonth: number;
  maxWorkingDays: number;
  presentDays: number;
  loginHours: number;
  shiftHoursPerDay: number;
  requiredWorkingDays: number | null;
  requiredHours: number | null;
  incentivePercent: string | null;
  qualified: boolean;
  scheduleSource: string;
};

async function loadMonthAttendanceActuals(params: {
  employeeId: string;
  monthStartYmd: string;
  monthEndYmd: string;
  schedule: ResolvedHubSchedule;
}): Promise<{ presentDays: number; loginMinutes: number }> {
  const { employeeId, monthStartYmd, monthEndYmd, schedule } = params;
  const today = ymdInBookingTz();
  const endCompare = today < monthEndYmd ? today : monthEndYmd;

  const days = await prisma.attendanceDay.findMany({
    where: {
      employeeId,
      dateYmd: { gte: monthStartYmd, lte: monthEndYmd },
    },
  });
  const byYmd = new Map(days.map((d) => [d.dateYmd, d]));

  let presentDays = 0;
  let loginMinutes = 0;
  const start = atLocalTime(monthStartYmd, 0, 0);
  const end = atLocalTime(endCompare, 0, 0);
  for (let t = start.getTime(); t <= end.getTime(); t += 24 * 60 * 60 * 1000) {
    const d = ymdInBookingTz(new Date(t));
    const row = byYmd.get(d);
    if (row?.status === AttendanceDayStatus.LEAVE) continue;
    if (!(row?.checkInAt || row?.status === AttendanceDayStatus.PRESENT)) continue;
    presentDays += 1;
    loginMinutes += countableLoginMinutesForDay({
      dateYmd: d,
      schedule,
      checkInAt: row.checkInAt,
      checkOutAt: row.checkOutAt,
    });
  }
  return { presentDays, loginMinutes };
}

export async function getMonthIncentiveProgress(params: {
  employeeId: string;
  vendorId: string;
  monthYmd?: string;
  share?: ResolvedIncentiveShare | null;
}): Promise<MonthIncentiveProgress> {
  const today = ymdInBookingTz();
  const anchor =
    params.monthYmd && /^\d{4}-\d{2}-\d{2}$/.test(params.monthYmd) ? params.monthYmd : today;
  const year = Number(anchor.slice(0, 4));
  const month = Number(anchor.slice(5, 7));
  const monthDays = daysInCalendarMonth(year, month);
  const monthStartYmd = `${anchor.slice(0, 7)}-01`;
  const monthEndYmd = `${anchor.slice(0, 7)}-${String(monthDays).padStart(2, '0')}`;
  const maxWorkingDays = maxWorkingDaysForMonth(year, month);

  const { schedule, primary } = await resolvePrimaryHubSchedule(params.vendorId, params.employeeId);
  const hoursPerDay = shiftHoursPerDay(schedule);

  let share = params.share ?? null;
  if (!share && primary) {
    share = await resolveIncentiveShareFields(params.vendorId, {
      packageId: primary.packageId,
      subCategoryId: primary.subCategoryId,
      categoryId: primary.categoryId,
    });
  }

  // Default target = max working days for the month (calendarDays − 4) when partner has not set one.
  const requiredWorkingDays = effectiveRequiredWorkingDays(
    share?.requiredWorkingDays ?? maxWorkingDays,
    monthStartYmd
  );
  const requiredHours =
    requiredWorkingDays != null ? Math.round(requiredWorkingDays * hoursPerDay * 10) / 10 : null;

  const { presentDays, loginMinutes } = await loadMonthAttendanceActuals({
    employeeId: params.employeeId,
    monthStartYmd,
    monthEndYmd,
    schedule,
  });
  const loginHours = Math.round((loginMinutes / 60) * 10) / 10;

  const qualified =
    requiredWorkingDays != null &&
    requiredHours != null &&
    share?.incentivePercent != null &&
    presentDays >= requiredWorkingDays &&
    loginHours + 1e-9 >= requiredHours;

  return {
    monthYmd: monthStartYmd,
    monthLabel: anchor.slice(0, 7),
    daysInMonth: monthDays,
    maxWorkingDays,
    presentDays,
    loginHours,
    shiftHoursPerDay: hoursPerDay,
    requiredWorkingDays,
    requiredHours,
    incentivePercent: share?.incentivePercent ?? null,
    qualified,
    scheduleSource: schedule.source,
  };
}

export function computeIncentiveMoney(
  totalAmount: string | number,
  incentivePercent: string
): string {
  return computeExpertPayoutFromPercent(totalAmount, incentivePercent);
}

/**
 * Persist expertIncentive when the assigned expert meets month day+hour targets
 * for the booking package's incentive share cascade.
 */
export async function ensureExpertIncentivePersisted<T extends {
  id: string;
  vendorId?: string | null;
  packageId?: string | null;
  employeeId?: string | null;
  totalAmount?: string | number | null;
  expertIncentive?: string | number | null;
  status?: string | null;
  customerConfirmedAt?: Date | null;
  updatedAt?: Date | null;
  scheduledStartAt?: Date | null;
  scheduledDate?: string | null;
}>(
  order: T,
  opts?: { forceSync?: boolean }
): Promise<T & { expertIncentive?: string | null; incentiveQualified?: boolean }> {
  if (!order?.id || !order.vendorId || !order.packageId || !order.employeeId) {
    return {
      ...order,
      expertIncentive: order.expertIncentive != null ? String(order.expertIncentive) : null,
    };
  }

  const share = await resolveIncentiveShareFields(order.vendorId, { packageId: order.packageId });
  if (share.incentivePercent == null) {
    if (opts?.forceSync && order.expertIncentive != null && String(order.expertIncentive).trim() !== '') {
      await prisma.booking.update({
        where: { id: order.id },
        data: { expertIncentive: null },
      });
      return { ...order, expertIncentive: null as string | null, incentiveQualified: false };
    }
    return {
      ...order,
      expertIncentive:
        order.expertIncentive != null ? String(order.expertIncentive) : null,
      incentiveQualified: false,
    };
  }

  const monthAnchor =
    (order.scheduledDate && /^\d{4}-\d{2}-\d{2}$/.test(order.scheduledDate)
      ? order.scheduledDate
      : null) ||
    (order.scheduledStartAt ? ymdInBookingTz(new Date(order.scheduledStartAt)) : null) ||
    (order.customerConfirmedAt ? ymdInBookingTz(new Date(order.customerConfirmedAt)) : null) ||
    (order.updatedAt ? ymdInBookingTz(new Date(order.updatedAt)) : null) ||
    ymdInBookingTz();

  const progress = await getMonthIncentiveProgress({
    employeeId: order.employeeId,
    vendorId: order.vendorId,
    monthYmd: monthAnchor,
    share,
  });

  const money = progress.qualified
    ? computeIncentiveMoney(order.totalAmount ?? 0, share.incentivePercent)
    : null;
  const target = money != null && asDecimal(money).gt(0) ? money : null;

  const existing =
    order.expertIncentive != null && String(order.expertIncentive).trim() !== ''
      ? toMoney(order.expertIncentive)
      : null;

  const shouldWrite =
    (target == null && existing != null) ||
    (target != null && existing == null) ||
    (target != null && existing != null && !asDecimal(existing).eq(asDecimal(target))) ||
    (opts?.forceSync === true && target !== existing);

  if (!shouldWrite) {
    return {
      ...order,
      expertIncentive: existing,
      incentiveQualified: progress.qualified,
    };
  }

  await prisma.booking.update({
    where: { id: order.id },
    data: { expertIncentive: target },
  });

  return {
    ...order,
    expertIncentive: target,
    incentiveQualified: progress.qualified,
  };
}
