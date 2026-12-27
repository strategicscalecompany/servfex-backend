import { prisma } from '../config/prisma';
import { logger } from '../config/logger';
import { loadVisitChain } from './booking-visit-chain';
import { notifyUsers } from './notify.service';

export const REVIEW_NOTIFICATION_TYPE = 'booking:review';

function visitReadyForReview(
  members: Array<{ status: string; paymentStatus: string; cashCollectedAt?: Date | null }>
) {
  if (members.length === 0) return false;
  const visitCompleted = members.every((row) => row.status === 'COMPLETED');
  const paymentDone = members.every((row) => row.paymentStatus === 'PAID' || Boolean(row.cashCollectedAt));
  return visitCompleted && paymentDone;
}

/** After a visit is completed and paid, leave one review notification until the customer rates it. */
export async function ensureCustomerReviewNotification(bookingId: string): Promise<void> {
  try {
    const chain = await loadVisitChain(bookingId);
    const seed = await prisma.booking.findUnique({
      where: { id: bookingId },
      select: {
        id: true,
        bookingNumber: true,
        status: true,
        paymentStatus: true,
        cashCollectedAt: true,
        visitChainPrimaryId: true,
        customer: { select: { userId: true } },
        service: { select: { name: true } },
      },
    });
    if (!seed?.customer?.userId) return;

    const members = chain.length >= 1 ? chain : [seed];
    if (!visitReadyForReview(members)) return;

    const chainIds = members.map((row) => row.id);
    const existingReview = await prisma.review.findFirst({
      where: { bookingId: { in: chainIds } },
      select: { id: true },
    });
    if (existingReview) return;

    const primaryId = seed.visitChainPrimaryId || chain[0]?.id || seed.id;
    const existingNotice = await prisma.notification.findFirst({
      where: {
        targetUserId: seed.customer.userId,
        type: REVIEW_NOTIFICATION_TYPE,
        bookingId: { in: [...new Set([primaryId, ...chainIds])] },
      },
      select: { id: true },
    });
    if (existingNotice) return;

    const bookingNumber = chain[0]?.bookingNumber || seed.bookingNumber;
    const serviceName = chain[0]?.service?.name || seed.service?.name || 'your service';
    await notifyUsers(
      [seed.customer.userId],
      'Rate your service',
      `Order #${bookingNumber} for ${serviceName} is complete. Tap to leave a review.`,
      { type: REVIEW_NOTIFICATION_TYPE, bookingId: primaryId }
    );
  } catch (err) {
    logger.warn({ err, bookingId }, 'Failed to create review notification');
  }
}

export async function markCustomerReviewNotificationsRead(userId: string, bookingIds: string[]): Promise<void> {
  const ids = [...new Set(bookingIds.filter(Boolean))];
  if (!userId || ids.length === 0) return;
  await prisma.notification.updateMany({
    where: {
      targetUserId: userId,
      type: REVIEW_NOTIFICATION_TYPE,
      bookingId: { in: ids },
      isRead: false,
    },
    data: { isRead: true },
  });
}
