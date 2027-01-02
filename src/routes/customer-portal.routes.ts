import { Router } from 'express';
import { authenticate, authenticateFirebaseOnly, requireRole } from '../middleware/auth';
import { validate } from '../middleware/validate';
import { generateCallToken } from '../controllers/call.controller';
import {
  registerCustomer,
  getCustomerProfile,
  updateCustomerProfile,
  getCustomerAddresses,
  addCustomerAddress,
  updateCustomerAddress,
  deleteCustomerAddress,
  setDefaultCustomerAddress,
  createBooking,
  createCartBookings,
  getCustomerBookings,
  getCustomerBookingById,
  cancelBooking,
  rescheduleCustomerBooking,
  submitCustomerReview,
  getBookingQrToken,
  getBookingStartOtp,
  confirmBookingCompletion,
  reportBookingIssue,
  getCustomerSupport,
  createCustomerSupport,
  getBookingPackageChange,
  respondBookingPackageChange,
  respondPackageChangeSchema,
  registerCustomerSchema,
  updateCustomerProfileSchema,
  addressSchema,
  createBookingSchema,
  createCartBookingsSchema,
  cancelBookingSchema,
  customerRescheduleBookingSchema,
  submitReviewSchema,
  reportIssueSchema,
  createSupportTicketSchema,
} from '../controllers/customer-portal.controller';
import {
  chatMessageSchema,
  getActiveCustomerBooking,
  getOrderMessages,
  getOrderTracking,
  postOrderMessage,
} from '../controllers/execution.controller';
import { coinQuoteSchema, getCustomerWallet, quoteCustomerCoins } from '../controllers/coins.controller';

const router = Router();

// -------------------------------------------------------------
// Onboarding & Registration (Firebase token verified, pre-DB account)
// -------------------------------------------------------------
router.post(
  '/auth/register',
  authenticateFirebaseOnly,
  validate(registerCustomerSchema),
  registerCustomer
);

// -------------------------------------------------------------
// Protected Customer Endpoints
// CUSTOMER + partner workforce (EMPLOYEE/VENDOR) with dual CustomerProfile
// -------------------------------------------------------------
router.use(authenticate);
router.use(requireRole('CUSTOMER', 'EMPLOYEE', 'VENDOR'));

// Profile
router.get('/profile', getCustomerProfile);
router.get('/coins/wallet', getCustomerWallet);
router.post('/coins/quote', validate(coinQuoteSchema), quoteCustomerCoins);
router.patch('/profile', validate(updateCustomerProfileSchema), updateCustomerProfile);

// Address Management
router.get('/addresses', getCustomerAddresses);
router.post('/addresses', validate(addressSchema), addCustomerAddress);
router.put('/addresses/:id', validate(addressSchema), updateCustomerAddress);
router.delete('/addresses/:id', deleteCustomerAddress);
router.patch('/addresses/:id/default', setDefaultCustomerAddress);

// Timed availability & slot holds
import {
  getAvailableDates,
  getAvailableSlots,
  holdSlot,
  holdSlotSchema,
} from '../controllers/scheduling.controller';

router.get('/availability/dates', getAvailableDates);
router.get('/availability/slots', getAvailableSlots);
router.post('/slots/hold', validate(holdSlotSchema), holdSlot);

// Booking Lifecycle
router.post('/bookings', validate(createBookingSchema), createBooking);
router.post('/bookings/cart', validate(createCartBookingsSchema), createCartBookings);
router.get('/bookings', getCustomerBookings);
router.get('/bookings/active', getActiveCustomerBooking);
router.get('/bookings/:id', getCustomerBookingById);
router.get('/bookings/:id/tracking', getOrderTracking);
router.get('/bookings/:id/messages', getOrderMessages);
router.post('/bookings/:id/messages', validate(chatMessageSchema), postOrderMessage);
router.get('/bookings/:id/start-otp', getBookingStartOtp);
router.get('/bookings/:id/qr-token', getBookingQrToken);
router.post('/bookings/:id/call-token', generateCallToken);
router.post('/bookings/:id/confirm-completion', confirmBookingCompletion);
router.get('/bookings/:id/package-change', getBookingPackageChange);
router.post('/bookings/:id/package-change/respond', validate(respondPackageChangeSchema), respondBookingPackageChange);
router.post('/bookings/:id/report-issue', validate(reportIssueSchema), reportBookingIssue);
router.post('/bookings/:id/cancel', validate(cancelBookingSchema), cancelBooking);
router.post('/bookings/:id/reschedule', validate(customerRescheduleBookingSchema), rescheduleCustomerBooking);

// Support (call BOM / create ticket linked to hub Tickets inbox)
router.get('/support', getCustomerSupport);
router.post('/support/tickets', validate(createSupportTicketSchema), createCustomerSupport);

// Reviews
router.post('/bookings/:id/review', validate(submitReviewSchema), submitCustomerReview);

export default router;
