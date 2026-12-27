import { logger } from '../config/logger';
import {
  latestAttendancePhotoPurgeCutoff,
  purgeAttendancePhotosBefore,
} from './attendance-photo-purge.service';

const PURGE_CHECK_INTERVAL_MS = 60_000;

let purgeTimer: NodeJS.Timeout | null = null;
let isPurging = false;
let completedCutoffMs = 0;

async function runDuePurge(): Promise<void> {
  if (isPurging) return;
  const { cutoff, cutoffYmd } = latestAttendancePhotoPurgeCutoff();
  if (cutoff.getTime() === completedCutoffMs) return;
  isPurging = true;
  try {
    await purgeAttendancePhotosBefore(cutoff, cutoffYmd);
    completedCutoffMs = cutoff.getTime();
  } catch (err) {
    logger.error({ err, cutoffYmd }, 'Failed to purge pro selfie and equipment photos');
  } finally {
    isPurging = false;
  }
}

/** Deletes pro selfie and equipment photos at 00:00 IST on the last day of each month. */
export function startAttendancePhotoPurgeWorker(): void {
  if (purgeTimer) return;
  void runDuePurge();
  purgeTimer = setInterval(() => {
    void runDuePurge();
  }, PURGE_CHECK_INTERVAL_MS);
  logger.info('Pro selfie and equipment photo purge started (00:00 IST on the last day of each month)');
}

export function stopAttendancePhotoPurgeWorker(): void {
  if (purgeTimer) {
    clearInterval(purgeTimer);
    purgeTimer = null;
  }
}
