import { cloudinary } from '../utils/cloudinary';
import { isCloudinaryConfigured } from '../utils/cloudinary';
import { prisma } from '../config/prisma';
import { logger } from '../config/logger';

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function istParts(date: Date): { year: number; month: number; day: number } {
  const shifted = new Date(date.getTime() + IST_OFFSET_MS);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
  };
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** Midnight IST on the given calendar day, as a UTC Date. */
function istMidnight(year: number, month: number, day: number): Date {
  return new Date(Date.UTC(year, month - 1, day, 0, 0, 0) - IST_OFFSET_MS);
}

/**
 * Most recent month-end purge moment that has already arrived.
 * Runs at 00:00 IST on the last calendar day of the month.
 * Photos captured on or after that midnight stay until the next month-end.
 */
export function latestAttendancePhotoPurgeCutoff(now = new Date()): { cutoff: Date; cutoffYmd: string } {
  const { year, month } = istParts(now);
  const lastDay = daysInMonth(year, month);
  const thisMonthCutoff = istMidnight(year, month, lastDay);
  if (now.getTime() >= thisMonthCutoff.getTime()) {
    return {
      cutoff: thisMonthCutoff,
      cutoffYmd: `${year}-${pad2(month)}-${pad2(lastDay)}`,
    };
  }
  const prevMonth = month === 1 ? 12 : month - 1;
  const prevYear = month === 1 ? year - 1 : year;
  const prevLast = daysInMonth(prevYear, prevMonth);
  return {
    cutoff: istMidnight(prevYear, prevMonth, prevLast),
    cutoffYmd: `${prevYear}-${pad2(prevMonth)}-${pad2(prevLast)}`,
  };
}

function cloudinaryPublicIdFromUrl(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (!parsed.hostname.includes('cloudinary.com')) return null;
    const uploadAt = parsed.pathname.indexOf('/upload/');
    if (uploadAt < 0) return null;
    const segments = parsed.pathname
      .slice(uploadAt + '/upload/'.length)
      .split('/')
      .filter(Boolean);
    let index = 0;
    while (index < segments.length) {
      const segment = segments[index];
      if (/^v\d+$/.test(segment)) {
        index += 1;
        break;
      }
      if (segment.includes(',') || /^(w_|h_|c_|q_|f_|e_|b_|g_|ar_|dpr_|fl_)/.test(segment)) {
        index += 1;
        continue;
      }
      break;
    }
    const publicId = segments.slice(index).join('/').replace(/\.[a-zA-Z0-9]+$/, '');
    return publicId || null;
  } catch {
    return null;
  }
}

async function destroyHostedImages(urls: string[]): Promise<void> {
  if (!isCloudinaryConfigured()) return;
  const ids = [...new Set(urls.map(cloudinaryPublicIdFromUrl).filter((id): id is string => Boolean(id)))];
  for (let i = 0; i < ids.length; i += 8) {
    const chunk = ids.slice(i, i + 8);
    await Promise.allSettled(
      chunk.map((publicId) => cloudinary.uploader.destroy(publicId, { resource_type: 'image' }))
    );
  }
}

function collectUrls(...groups: Array<string | null | undefined | string[]>): string[] {
  const urls: string[] = [];
  for (const group of groups) {
    if (!group) continue;
    if (Array.isArray(group)) urls.push(...group.filter(Boolean));
    else if (group.trim()) urls.push(group.trim());
  }
  return urls;
}

/**
 * Remove pro check-in / check-out selfie and equipment photos captured before
 * the month-end midnight cutoff. Clears database URLs and the hosted files.
 */
export async function purgeAttendancePhotosBefore(cutoff: Date, cutoffYmd: string): Promise<number> {
  const attendanceRows = await prisma.attendanceDay.findMany({
    where: {
      dateYmd: { lt: cutoffYmd },
      OR: [
        { checkInSelfieUrl: { not: null } },
        { checkOutSelfieUrl: { not: null } },
        { NOT: { checkInEquipmentUrls: { isEmpty: true } } },
        { NOT: { checkOutEquipmentUrls: { isEmpty: true } } },
      ],
    },
    select: {
      id: true,
      checkInSelfieUrl: true,
      checkInEquipmentUrls: true,
      checkOutSelfieUrl: true,
      checkOutEquipmentUrls: true,
    },
  });

  const profiles = await prisma.employeeProfile.findMany({
    where: {
      OR: [
        {
          lastHubCheckInAt: { lt: cutoff },
          OR: [
            { lastHubCheckInSelfieUrl: { not: null } },
            { NOT: { lastHubCheckInEquipmentUrls: { isEmpty: true } } },
          ],
        },
        {
          lastHubCheckOutAt: { lt: cutoff },
          OR: [
            { lastHubCheckOutSelfieUrl: { not: null } },
            { NOT: { lastHubCheckOutEquipmentUrls: { isEmpty: true } } },
          ],
        },
      ],
    },
    select: {
      id: true,
      lastHubCheckInAt: true,
      lastHubCheckOutAt: true,
      lastHubCheckInSelfieUrl: true,
      lastHubCheckInEquipmentUrls: true,
      lastHubCheckOutSelfieUrl: true,
      lastHubCheckOutEquipmentUrls: true,
    },
  });

  const urls = [
    ...attendanceRows.flatMap((row) =>
      collectUrls(row.checkInSelfieUrl, row.checkInEquipmentUrls, row.checkOutSelfieUrl, row.checkOutEquipmentUrls)
    ),
    ...profiles.flatMap((profile) => {
      const checkInOld = !profile.lastHubCheckInAt || profile.lastHubCheckInAt < cutoff;
      const checkOutOld = !profile.lastHubCheckOutAt || profile.lastHubCheckOutAt < cutoff;
      return collectUrls(
        checkInOld ? profile.lastHubCheckInSelfieUrl : null,
        checkInOld ? profile.lastHubCheckInEquipmentUrls : [],
        checkOutOld ? profile.lastHubCheckOutSelfieUrl : null,
        checkOutOld ? profile.lastHubCheckOutEquipmentUrls : []
      );
    }),
  ];

  await destroyHostedImages(urls);

  if (attendanceRows.length > 0) {
    await prisma.attendanceDay.updateMany({
      where: { id: { in: attendanceRows.map((row) => row.id) } },
      data: {
        checkInSelfieUrl: null,
        checkInEquipmentUrls: { set: [] },
        checkOutSelfieUrl: null,
        checkOutEquipmentUrls: { set: [] },
      },
    });
  }

  for (const profile of profiles) {
    const checkInOld = !profile.lastHubCheckInAt || profile.lastHubCheckInAt < cutoff;
    const checkOutOld = !profile.lastHubCheckOutAt || profile.lastHubCheckOutAt < cutoff;
    if (!checkInOld && !checkOutOld) continue;
    await prisma.employeeProfile.update({
      where: { id: profile.id },
      data: {
        ...(checkInOld
          ? { lastHubCheckInSelfieUrl: null, lastHubCheckInEquipmentUrls: { set: [] } }
          : {}),
        ...(checkOutOld
          ? { lastHubCheckOutSelfieUrl: null, lastHubCheckOutEquipmentUrls: { set: [] } }
          : {}),
      },
    });
  }

  const cleared = attendanceRows.length + profiles.length;
  if (cleared > 0) {
    logger.info(
      { cutoff: cutoff.toISOString(), cutoffYmd, attendanceDays: attendanceRows.length, profiles: profiles.length },
      'Purged pro selfie and equipment photos'
    );
  }
  return cleared;
}
