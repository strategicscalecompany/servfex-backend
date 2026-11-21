/**
 * Hard-delete ALL booking records and related transactional data so admin + apps
 * show empty orders/bookings. Keeps users, hubs, catalog, addresses.
 *
 *   npx ts-node prisma/purge_all_bookings.ts
 */
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

async function main() {
  const before = await prisma.booking.count();
  console.log(`Bookings before purge: ${before}`);

  // Restrict relations first
  const refunds = await prisma.refund.deleteMany({});
  console.log(`Deleted refunds: ${refunds.count}`);
  const payments = await prisma.payment.deleteMany({});
  console.log(`Deleted payments: ${payments.count}`);

  // Cascade children (explicit for Mongo safety)
  const reviews = await prisma.review.deleteMany({});
  console.log(`Deleted reviews: ${reviews.count}`);
  const feedback = await prisma.employeeFeedback.deleteMany({});
  console.log(`Deleted employee feedback: ${feedback.count}`);
  const history = await prisma.bookingStatusHistory.deleteMany({});
  console.log(`Deleted status history: ${history.count}`);
  const assignments = await prisma.bookingAssignment.deleteMany({});
  console.log(`Deleted assignments: ${assignments.count}`);
  const messages = await prisma.bookingMessage.deleteMany({});
  console.log(`Deleted messages: ${messages.count}`);
  const photos = await prisma.bookingPhoto.deleteMany({});
  console.log(`Deleted photos: ${photos.count}`);
  const calls = await prisma.bookingCall.deleteMany({});
  console.log(`Deleted calls: ${calls.count}`);
  const crew = await prisma.bookingCrewMember.deleteMany({});
  console.log(`Deleted crew: ${crew.count}`);

  // Escalations reference bookings
  const escActions = await prisma.escalationAction.deleteMany({});
  console.log(`Deleted escalation actions: ${escActions.count}`);
  const escalations = await prisma.escalationTicket.deleteMany({});
  console.log(`Deleted escalations: ${escalations.count}`);

  const holds = await prisma.slotHold.deleteMany({});
  console.log(`Deleted slot holds: ${holds.count}`);

  const bookings = await prisma.booking.deleteMany({});
  console.log(`Deleted bookings: ${bookings.count}`);

  // App inbox noise + sales field visits tied to live ops
  const notifications = await prisma.notification.deleteMany({});
  console.log(`Deleted notifications: ${notifications.count}`);
  const salesVisits = await prisma.salesVisit.deleteMany({});
  console.log(`Deleted sales visits: ${salesVisits.count}`);

  // Reset customer booking counters so apps match empty history
  const customersReset = await prisma.customerProfile.updateMany({
    data: { totalBookings: 0, totalSpent: '0.00' },
  });
  console.log(`Reset customer counters: ${customersReset.count}`);

  // Clear completedJobs on pros so dashboards match empty booking history
  const employeesReset = await prisma.employeeProfile.updateMany({
    data: { completedJobs: 0, lastAssignedAt: null },
  });
  console.log(`Reset employee job counters: ${employeesReset.count}`);

  const after = await prisma.booking.count();
  const holdsLeft = await prisma.slotHold.count();
  console.log(`Bookings after: ${after}, slot holds after: ${holdsLeft}`);
  console.log('Purge complete — pull to refresh apps.');
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
