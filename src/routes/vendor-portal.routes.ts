import { Router } from 'express';
import { changeLeadSchema, chooseCrewSchema, getLeadOptions, getOrderCrew, postChangeLead, postOrderCrew } from '../controllers/crew-team.controller';
import { authenticate, requireRole } from '../middleware/auth';
import { validate } from '../middleware/validate';
import { generateCallToken } from '../controllers/call.controller';
import { getHubCoinUsage } from '../controllers/coins.controller';
import {
  createCustomerLead,
  createCustomerLeadSchema,
  listCustomerLeads,
  rejectCustomerLead,
} from '../controllers/customer-lead.controller';
import {
  registerVendor,
  getVendorProfile,
  updateVendorProfile,
  getVendorDocuments,
  uploadVendorDocument,
  getVendorServices,
  addVendorService,
  updateVendorService,
  deleteVendorService,
  getVendorOrders,
  getVendorOrderById,
  updateOrderStatus,
  verifyOrderQr,
  verifyOrderOtp,
  createHubBooking,
  getDeskContext,
  lookupDeskCustomer,
  getOrderPackageOptions,
  proposeOrderPackageChange,
  proposePackageChangeSchema,
  getManagerDashboard,
  getManagerHubBoard,
  getManagerChatInbox,
  searchDeskServices,
  getDeskPackageSlots,
  completeOrder,
  submitCustomerReviewByPro,
  customerReviewSchema,
  uploadOrderBeforePhotos,
  uploadOrderCompletionPhotos,
  uploadOrderPaymentProof,
  getVendorWorkflowConfig,
  recordCashCollection,
  assignEmployeeToOrder,
  createVendorInquiry,
  getVendorEmployees,
  getEmployeeDayBoard,
  createVendorEmployee,
  updateVendorEmployee,
  deleteVendorEmployee,
  postSuspendEmployee,
  postUnsuspendEmployee,
  postTerminateEmployee,
  postCancelEmployeeTermination,
  getVendorReviews,
  submitVendorFeedback,
  getVendorFeedback,
  getHubOrderAvailableSlots,
  rescheduleHubOrder,
  listRescheduleExperts,
  cancelHubOrder,
  cancelHubOrderSchema,
  holdHubOrder,
  editHubOrderPackages,
  hubEditOrderPackagesSchema,
  registerVendorSchema,
  updateVendorProfileSchema,
  uploadDocumentSchema,
  vendorServiceSchema,
  updateVendorServiceSchema,
  updateOrderStatusSchema,
  verifyOrderQrSchema,
  createHubBookingSchema,
  hubRescheduleBookingSchema,
  uploadBeforePhotosSchema,
  uploadCompletionPhotosSchema,
  uploadPaymentProofSchema,
  recordCashSchema,
  assignEmployeeOrderSchema,
  createEmployeeSchema,
  updateEmployeeSchema,
  vendorInquirySchema,
  feedbackSchema,
  sendCustomerOffer,
  sendCustomerOfferSchema,
  getVendorExpertShares,
  upsertVendorExpertShare,
  upsertExpertShareSchema,
  getOrderSuggestedExpertPayout,
  createPayoutAdjustment,
  createEmployeeStandalonePayoutAdjustment,
  createPayoutAdjustmentSchema,
  getEmployeeLedger,
  getMyPendingCash,
  getHubCashFlow,
  requestCashSubmit,
  confirmCashSubmitAmount,
  confirmCashSubmitAmountSchema,
  verifyCashSubmit,
  verifyCashSubmitSchema,
  collectEmployeeCash,
  collectEmployeeCashSchema,
  getHubPayouts,
  initiateEmployeePayout,
  settleEmployeePayout,
  verifyEmployeePayout,
} from '../controllers/vendor-portal.controller';
import {
  availabilitySchema,
  chatMessageSchema,
  confirmUpiPayment,
  confirmUpiSchema,
  getMyHubAttendance,
  getMyProfessionalProfile,
  getOrderMessages,
  getOrderTracking,
  getPaymentQr,
  listEscalations,
  hubCheckInSchema,
  lateHubCheckInRequestSchema,
  hubCheckOutSchema,
  locationPingSchema,
  pingOrderLocation,
  bomAvailabilitySchema,
  postBomEmployeeAvailability,
  postEarlyHubCheckOutRequest,
  postHomForceCheckIn,
  postHomForceCheckOut,
  postHubCheckIn,
  postHubCheckOut,
  postHubLocation,
  postLateHubCheckInRequest,
  postRejectAttendanceRequest,
  rejectAttendanceRequestSchema,
  postOrderMessage,
  resolveEscalationSchema,
  resolveEscalationTicket,
  updateMyAvailability,
  updateMyUpi,
  upiSchema,
} from '../controllers/execution.controller';
import {
  createSalesVisit,
  createSalesVisitSchema,
  deleteSalesVisit,
  getSalesVisitById,
  listSalesVisits,
  updateSalesVisit,
  updateSalesVisitSchema,
} from '../controllers/sales-visit.controller';
import { requireHubContext } from '../middleware/hubContext';
import {
  getEmployeeMonthAttendanceSummary,
  getHubLeaveRequests,
  getMyLeaveRequests,
  getMyMonthAttendanceSummary,
  postLeaveRequest,
  postReviewLeaveRequest,
  postRevokeLeaveRequest,
  requestLeaveSchema,
  reviewLeaveSchema,
} from '../controllers/leave.controller';
import {
  vendorListHubCategories,
  vendorListHubCatalogTree,
  vendorListHubSlotSchedules,
  vendorUpsertHubSlotSchedule,
  vendorGetEmployeeCatalog,
  vendorSetEmployeeCatalog,
  vendorGetCatalogAssignments,
  vendorSetCatalogAssignments,
  vendorListHubPackages,
  vendorSetHubPackageCrew,
  vendorSetHubPackageAvailability,
  vendorSetHubServiceAvailability,
  setEmployeeCatalogSchema,
  setCatalogAssignmentsSchema,
  setHubPackageCrewSchema,
  setHubPackageAvailabilitySchema,
  setHubServiceAvailabilitySchema,
  upsertHubSlotScheduleSchema,
} from '../controllers/tag.controller';
import {
  setHubPricingSchema,
  vendorListHubPricing,
  vendorSetHubPricing,
} from '../controllers/hub-pricing.controller';
import {
  listBookingSubstituteOptions,
  markBookingCrewAbsent,
  crewAbsentSchema,
} from '../controllers/scheduling.controller';

const router = Router();

// -------------------------------------------------------------
// Unprotected Onboarding Endpoint
// -------------------------------------------------------------
router.post('/auth/register', validate(registerVendorSchema), registerVendor);

// -------------------------------------------------------------
// Protected Vendor Endpoints (Roles: VENDOR, EMPLOYEE)
// -------------------------------------------------------------
router.use(authenticate);
router.use(requireRole('VENDOR', 'EMPLOYEE', 'OPERATIONS_MANAGER', 'BUSINESS_DEVELOPMENT'));

// Profile
router.get('/profile', getVendorProfile);
router.patch('/profile', validate(updateVendorProfileSchema), updateVendorProfile);

// Partner Vendor Account — expert payout shares (VENDOR only; enforced in controller)
router.get('/account/expert-shares', getVendorExpertShares);
router.put('/account/expert-shares', validate(upsertExpertShareSchema), upsertVendorExpertShare);
router.get('/orders/:id/suggested-expert-payout', getOrderSuggestedExpertPayout);
router.post(
  '/orders/:id/payout-adjustments',
  validate(createPayoutAdjustmentSchema),
  createPayoutAdjustment
);
router.post(
  '/employees/:employeeId/payout-adjustments',
  validate(createPayoutAdjustmentSchema),
  createEmployeeStandalonePayoutAdjustment
);
router.get('/workflow-config', getVendorWorkflowConfig);
router.get('/desk/context', getDeskContext);
router.get('/desk/customer-lookup', lookupDeskCustomer);
router.get('/desk/services', searchDeskServices);
router.get('/desk/package-slots', getDeskPackageSlots);
router.get('/manager/dashboard', getManagerDashboard);
router.get('/manager/hub-board', getManagerHubBoard);
router.get('/manager/chat-inbox', getManagerChatInbox);

// KYC Documents
router.get('/documents', getVendorDocuments);
router.post('/documents', validate(uploadDocumentSchema), uploadVendorDocument);

// Service Offerings
router.get('/services', getVendorServices);
router.post('/services', validate(vendorServiceSchema), addVendorService);
router.patch('/services/:id', validate(updateVendorServiceSchema), updateVendorService);
router.delete('/services/:id', deleteVendorService);

// Order Dispatch & Management
router.get('/coins/usage', getHubCoinUsage);
router.get('/orders', getVendorOrders);
router.post('/orders', validate(vendorInquirySchema), createVendorInquiry);
router.post('/hub-bookings', validate(createHubBookingSchema), createHubBooking);
router.get('/leads', listCustomerLeads);
router.post('/leads', validate(createCustomerLeadSchema), createCustomerLead);
router.post('/leads/:id/reject', requireRole('OPERATIONS_MANAGER'), rejectCustomerLead);
router.get('/orders/:id', getVendorOrderById);
router.get('/orders/:id/available-slots', getHubOrderAvailableSlots);
router.post('/orders/:id/reschedule', validate(hubRescheduleBookingSchema), rescheduleHubOrder);
router.get('/orders/:id/reschedule-experts', listRescheduleExperts);
router.post('/orders/:id/cancel', validate(cancelHubOrderSchema), cancelHubOrder);
router.post('/orders/:id/hold', requireRole('OPERATIONS_MANAGER'), holdHubOrder);
router.post('/orders/:id/edit-packages', validate(hubEditOrderPackagesSchema), editHubOrderPackages);
router.get('/orders/:id/crew', getOrderCrew);
router.post('/orders/:id/crew', validate(chooseCrewSchema), postOrderCrew);
router.get('/orders/:id/lead-options', requireRole('OPERATIONS_MANAGER', 'VENDOR'), getLeadOptions);
router.post('/orders/:id/change-lead', requireRole('OPERATIONS_MANAGER', 'VENDOR'), validate(changeLeadSchema), postChangeLead);
router.patch('/orders/:id/status', validate(updateOrderStatusSchema), updateOrderStatus);
router.post('/orders/:id/status', validate(updateOrderStatusSchema), updateOrderStatus);
router.post('/orders/:id/verify-otp', validate(verifyOrderQrSchema), verifyOrderOtp);
router.post('/orders/:id/verify-qr', validate(verifyOrderQrSchema), verifyOrderQr);
router.post('/orders/:id/complete', completeOrder);
router.post('/orders/:id/customer-review', validate(customerReviewSchema), submitCustomerReviewByPro);
router.get('/orders/:id/package-options', getOrderPackageOptions);
router.post('/orders/:id/package-change', validate(proposePackageChangeSchema), proposeOrderPackageChange);
router.post('/orders/:id/before-photos', validate(uploadBeforePhotosSchema), uploadOrderBeforePhotos);
router.post('/orders/:id/completion-photos', validate(uploadCompletionPhotosSchema), uploadOrderCompletionPhotos);
router.post('/orders/:id/payment-proof', validate(uploadPaymentProofSchema), uploadOrderPaymentProof);
router.post('/orders/:id/call-token', generateCallToken);
router.post('/orders/:id/record-cash', validate(recordCashSchema), recordCashCollection);
router.post('/orders/:id/assign', validate(assignEmployeeOrderSchema), assignEmployeeToOrder);
router.post('/orders/:id/location', validate(locationPingSchema), pingOrderLocation);
router.get('/orders/:id/tracking', getOrderTracking);
router.get('/orders/:id/messages', getOrderMessages);
router.post('/orders/:id/messages', validate(chatMessageSchema), postOrderMessage);
router.get('/orders/:id/payment-qr', getPaymentQr);
router.post('/orders/:id/confirm-upi', validate(confirmUpiSchema), confirmUpiPayment);
router.get('/me/professional', getMyProfessionalProfile);
router.get('/me/hub-attendance', getMyHubAttendance);
router.post('/me/hub-check-in', validate(hubCheckInSchema), postHubCheckIn);
router.post('/me/hub-check-in/late-request', validate(lateHubCheckInRequestSchema), postLateHubCheckInRequest);
router.post('/me/hub-check-out/early-request', postEarlyHubCheckOutRequest);
router.post('/me/hub-check-out', validate(hubCheckOutSchema), postHubCheckOut);
router.post('/me/hub-location', validate(locationPingSchema), postHubLocation);
router.get('/me/month-attendance', getMyMonthAttendanceSummary);
router.get('/me/leave-requests', getMyLeaveRequests);
router.post('/me/leave-requests', validate(requestLeaveSchema), postLeaveRequest);
router.get('/leave-requests', requireRole('OPERATIONS_MANAGER', 'VENDOR'), getHubLeaveRequests);
router.get(
  '/employees/:id/month-attendance',
  requireRole('OPERATIONS_MANAGER', 'VENDOR'),
  getEmployeeMonthAttendanceSummary
);
router.post(
  '/leave-requests/:id/review',
  requireRole('OPERATIONS_MANAGER', 'VENDOR'),
  validate(reviewLeaveSchema),
  postReviewLeaveRequest
);
router.post(
  '/leave-requests/:id/revoke',
  requireRole('OPERATIONS_MANAGER', 'VENDOR'),
  postRevokeLeaveRequest
);
router.patch('/me/availability', validate(availabilitySchema), updateMyAvailability);
router.patch('/me/upi', validate(upiSchema), updateMyUpi);
router.get('/escalations', listEscalations);
router.post('/escalations/:id/resolve', validate(resolveEscalationSchema), resolveEscalationTicket);

// Employee / Technician Management
router.get('/employees', getVendorEmployees);
router.post('/employees', validate(createEmployeeSchema), createVendorEmployee);
router.patch('/employees/:id', validate(updateEmployeeSchema), updateVendorEmployee);
router.delete('/employees/:id', deleteVendorEmployee);
router.post('/employees/:id/suspend', requireRole('OPERATIONS_MANAGER', 'VENDOR'), postSuspendEmployee);
router.post('/employees/:id/unsuspend', requireRole('OPERATIONS_MANAGER', 'VENDOR'), postUnsuspendEmployee);
router.post('/employees/:id/terminate', requireRole('OPERATIONS_MANAGER', 'VENDOR'), postTerminateEmployee);
router.post('/employees/:id/cancel-termination', requireRole('OPERATIONS_MANAGER', 'VENDOR'), postCancelEmployeeTermination);
router.get('/employees/:id/day-board', getEmployeeDayBoard);
router.get('/employees/:id/ledger', getEmployeeLedger);

// Cash Flow (Pro Submit Cash + Partner Cash Collection with 4-digit PIN)
router.get('/cash-flow/my-pending', getMyPendingCash);
router.post('/cash-flow/request-submit', requestCashSubmit);
router.post(
  '/cash-flow/:employeeId/confirm-amount',
  validate(confirmCashSubmitAmountSchema),
  confirmCashSubmitAmount
);
router.post(
  '/cash-flow/verify-submit',
  validate(verifyCashSubmitSchema),
  verifyCashSubmit
);
router.get('/cash-flow', getHubCashFlow);
router.post(
  '/cash-flow/:employeeId/collect',
  validate(collectEmployeeCashSchema),
  collectEmployeeCash
);
// Provider → Pro Payouts (PIN verified by Pro)
router.get('/payouts', getHubPayouts);
router.post('/payouts/:employeeId/initiate', initiateEmployeePayout);
router.post('/payouts/:employeeId/settle', settleEmployeePayout);
router.post('/payouts/verify', verifyEmployeePayout);
router.post('/employees/:id/force-check-in', postHomForceCheckIn);
router.post('/employees/:id/force-check-out', postHomForceCheckOut);
router.post(
  '/employees/:id/reject-attendance-request',
  requireRole('OPERATIONS_MANAGER'),
  validate(rejectAttendanceRequestSchema),
  postRejectAttendanceRequest
);
router.post(
  '/employees/:id/bom-availability',
  requireRole('OPERATIONS_MANAGER'),
  validate(bomAvailabilitySchema),
  postBomEmployeeAvailability
);

// Sales Manager visits (temporary testing workflow)
router.get('/visits', listSalesVisits);
router.post('/visits', validate(createSalesVisitSchema), createSalesVisit);
router.get('/visits/:id', getSalesVisitById);
router.patch('/visits/:id', validate(updateSalesVisitSchema), updateSalesVisit);
router.delete('/visits/:id', deleteSalesVisit);

// Reviews & Feedback
router.get('/reviews', getVendorReviews);
router.post('/feedback', validate(feedbackSchema), submitVendorFeedback);
router.get('/feedback', getVendorFeedback);

// Customer offers (partner marketing push)
router.post('/offers', validate(sendCustomerOfferSchema), sendCustomerOffer);

// Professional catalog assignments, hub package crew size, day-of crew recovery
router.get('/hub-categories', requireHubContext, vendorListHubCategories);
router.get('/hub-catalog', requireHubContext, vendorListHubCatalogTree);
router.get('/manager/hub-slot-schedules', requireHubContext, vendorListHubSlotSchedules);
router.put(
  '/manager/hub-slot-schedules',
  requireRole('OPERATIONS_MANAGER'),
  requireHubContext,
  validate(upsertHubSlotScheduleSchema),
  vendorUpsertHubSlotSchedule
);
router.get('/employees/:id/catalog', requireHubContext, vendorGetEmployeeCatalog);
router.put(
  '/employees/:id/catalog',
  requireRole('OPERATIONS_MANAGER'),
  requireHubContext,
  validate(setEmployeeCatalogSchema),
  vendorSetEmployeeCatalog
);
router.get('/catalog-assignments', requireHubContext, vendorGetCatalogAssignments);
router.put(
  '/catalog-assignments',
  requireRole('OPERATIONS_MANAGER'),
  requireHubContext,
  validate(setCatalogAssignmentsSchema),
  vendorSetCatalogAssignments
);
router.get('/hub-packages', requireHubContext, vendorListHubPackages);
router.get('/hub-pricing', requireHubContext, vendorListHubPricing);
router.put(
  '/hub-pricing',
  requireRole('OPERATIONS_MANAGER'),
  requireHubContext,
  validate(setHubPricingSchema),
  vendorSetHubPricing
);
router.put(
  '/hub-packages/crew',
  requireRole('OPERATIONS_MANAGER'),
  requireHubContext,
  validate(setHubPackageCrewSchema),
  vendorSetHubPackageCrew
);
router.put(
  '/hub-packages/availability',
  requireRole('OPERATIONS_MANAGER'),
  requireHubContext,
  validate(setHubPackageAvailabilitySchema),
  vendorSetHubPackageAvailability
);
router.put(
  '/hub-services/availability',
  requireRole('OPERATIONS_MANAGER'),
  requireHubContext,
  validate(setHubServiceAvailabilitySchema),
  vendorSetHubServiceAvailability
);
router.get('/orders/:id/substitute-options', requireHubContext, listBookingSubstituteOptions);
router.post('/orders/:id/crew-absent', requireHubContext, validate(crewAbsentSchema), markBookingCrewAbsent);

export default router;
