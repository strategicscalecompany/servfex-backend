import { Prisma } from '@prisma/client';
import { prisma } from '../config/prisma';
import { atLocalTime, ymdInBookingTz } from '../config/scheduling';
import { asDecimal, toMoney } from '../utils/money';

type Db = Prisma.TransactionClient | typeof prisma;

/** Matches CHECK_IN_START_HOUR + CHECK_IN_GRACE_MINUTES (09:30 IST). */
const ATTENDANCE_LOCK_HOUR = 9;
const ATTENDANCE_LOCK_MINUTE = 30;

export const CREW_PENDING = 'PENDING';
export const CREW_TEAM = 'TEAM';
export const CREW_SOLO = 'SOLO';

/** After the check-in window closes, today's jobs only go to checked-in professionals. */
export function requiresPresentPros(dateYmd: string, now: Date = new Date()): boolean {
  if (!dateYmd || dateYmd !== ymdInBookingTz(now)) return false;
  return now.getTime() >= atLocalTime(dateYmd, ATTENDANCE_LOCK_HOUR, ATTENDANCE_LOCK_MINUTE).getTime();
}

export function isPresentToday(hubCheckedInAt: Date | null | undefined, now: Date = new Date()): boolean {
  return Boolean(hubCheckedInAt) && ymdInBookingTz(hubCheckedInAt as Date) === ymdInBookingTz(now);
}

export async function filterPresentEmployeeIds(ids: string[], db: Db = prisma, now: Date = new Date()): Promise<string[]> {
  if (ids.length === 0) return [];
  const rows = await db.employeeProfile.findMany({
    where: { id: { in: ids } },
    select: { id: true, hubCheckedInAt: true, bomUnavailableAt: true },
  });
  const present = new Set(
    rows.filter((r) => !r.bomUnavailableAt && isPresentToday(r.hubCheckedInAt, now)).map((r) => r.id)
  );
  return ids.filter((id) => present.has(id));
}

/** Once attendance is locked, one present lead is enough because they may go without a team. */
export function seatsNeededForSlot(required: number, dateYmd: string, now: Date = new Date()): number {
  return requiresPresentPros(dateYmd, now) ? 1 : Math.max(1, required);
}

/** Equal split; any leftover paise stay with the lead. */
export function splitCrewPayout(pool: string | null | undefined, crewSize: number) {
  const total = asDecimal(pool);
  const size = Math.max(1, crewSize);
  const share = total.div(size).toDecimalPlaces(2, Prisma.Decimal.ROUND_DOWN);
  const lead = total.minus(share.mul(size - 1));
  return { lead: toMoney(lead), member: toMoney(share) };
}

export function resetCrewChoiceFields(required: number | null | undefined) {
  return {
    crewChoice: (required || 1) > 1 ? CREW_PENDING : null,
    extraCrewEmployeeIds: [] as string[],
    helperEmployeeId: null,
    helperPayoutAmount: null,
    leadPayoutAmount: null,
    helperTaggedAt: null,
  };
}
