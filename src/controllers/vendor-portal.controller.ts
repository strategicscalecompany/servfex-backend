import { Request, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../config/prisma';
import { sendSuccess, sendError } from '../utils/response';
import {
  emitBookingRefresh,
  emitBookingEvent,
  emitUserEvent,
  emitCashSubmitRequest,
  emitCashAmountConfirmed,
  emitCashSubmitted,
  emitPayoutRequest,
  emitPayoutCompleted,
} from '../utils/realtime';
import {
  Prisma,
  BookingStatus,
  DocumentType,
  SlotHoldStatus,
  AssignmentMethod,
  CrewMemberRole,
  CrewMemberStatus,
} from '@prisma/client';
import { hashPassword } from '../utils/password';
import { generateAccessToken, generateRefreshToken } from '../utils/token';
import { sendProviderWelcomeEmail, sendExpertWelcomeEmail } from '../services/email.service';
import { getFirebaseAuth } from '../config/firebase';
import {
  acceptAssignment,
  advanceTravelStatus,
  assignExpertManually,
  autoReassignAfterStaleHubReschedule,
  DispatchError,
  rejectAssignment,
  releaseDispatchOnCancel,
} from '../services/dispatch.service';
import {
  isBookingScheduleDayExpired,
  isJobPastGrace,
  JOB_OVERRUN_GRACE_MINUTES,
} from '../services/booking-sla.service';
import {
  canSeeExactLocation,
  approximateCoordinate,
  LocationViewerRole,
} from '../services/dispatch.rules';
import {
  customerCompletionOtpPayload,
  customerStartOtpPayload,
  generateStartOtp,
  stripStartOtp,
} from '../utils/start-otp';
import {
  beginWorkAfterBeforePhotos,
  computeShiftTiming,
  hasAttendanceRedFlag,
  isAbsentAfterNoon,
  onEmployeeLeftActiveFieldJob,
  setLocationSharing,
  verifyStartOtpForExpert,
} from '../services/execution.service';
import { isValidUpiId, normalizeUpiId } from '../utils/upi';
import { asDecimal, sumMoney, toMoney, toMoneyOrNull } from '../utils/money';
import { sendPushToUserIds } from '../services/push.service';
import { notifyUsers } from '../services/notify.service';
import { ensureCustomerReviewNotification } from '../services/review-notification.service';
import { env } from '../config/env';
import { normalizeIndianMobile } from '../utils/otp.util';
import { phonePlaceholderEmail } from '../services/customer-onboarding.service';
import { estimatePayloadBytes, MAX_DOCUMENT_BYTES, resolveHostedUrl } from '../utils/cloudinary';
import { contiguousVisitSegmentAround } from '../services/booking-visit-chain';
import { bookingPayableAmount, finalizeBookingCoins, releaseBookingCoins } from '../services/coins.service';
import { invalidateCatalogCache } from './catalog.controller';
import {
  BEFORE_PHOTO_ELIGIBLE_STATUSES,
  COMPLETABLE_JOB_STATUSES,
  countValidBeforePhotos,
  countValidCompletionPhotos,
  getTestingWorkflowSnapshot,
  hasRequiredBeforePhotos,
  hasRequiredCompletionPhotos,
  isTestingWorkflowEnabled,
  MIN_BEFORE_PHOTOS,
  MIN_COMPLETION_PHOTOS,
  uniqueHostedImageUrls,
} from '../config/testing-workflow';
import {
  assertTimedSlotCapacity,
  generateAvailableSlots,
  listBookedSlotWindows,
  SLOT_TAKEN_MESSAGE,
} from '../services/slot.engine';
import {
  resolveSchedule,
  toScheduleApiPayload,
} from '../services/hub-catalog-schedule.service';
import {
  claimFreeCrewOrThrow,
  writeCrewAssignmentInTx,
} from '../services/crew.assign';
import {
  atLocalTime,
  formatTimeSlotLabel,
  resolveBookingDurationMinutes,
  ymdInBookingTz,
} from '../config/scheduling';
import {
  computeIncentiveMoney,
  getMonthIncentiveProgress,
} from '../services/expert-incentive.service';
import { randomUUID } from 'crypto';

const HUB_RESCHEDULE_STATUSES: BookingStatus[] = [
  'PENDING',
  'ACCEPTED',
  'ASSIGNED',
  'ON_HOLD',
  'ON_THE_WAY',
];

/** BOM can park these jobs without a slot until Schedule (reschedule UI). */
const HUB_HOLDABLE_STATUSES: BookingStatus[] = [
  'PENDING',
  'ACCEPTED',
  'ASSIGNED',
  'ON_THE_WAY',
];

// -------------------------------------------------------------
// Validation Schemas
// -------------------------------------------------------------
export const registerVendorSchema = z.object({
  companyName: z.string().min(2, 'Company name is required'),
  location: z.string().min(2, 'Location is required'),
  name: z.string().min(2, 'Contact person name is required'),
  email: z.string().email().optional(),
  phone: z.string().min(10).optional(),
  password: z.string().min(6).optional(),
  businessLicense: z.string().optional(),
  taxId: z.string().optional(),
  bio: z.string().optional(),
  latitude: z.number().optional(),
  longitude: z.number().optional(),
});

export const updateVendorProfileSchema = z.object({
  companyName: z.string().min(2).optional(),
  location: z.string().min(2).optional(),
  bio: z.string().optional(),
  phone: z.string().optional(),
  specialization: z.string().optional(),
  latitude: z.number().optional(),
  longitude: z.number().optional(),
  isActive: z.boolean().optional(),
  isAvailable: z.boolean().optional(),
  acceptingRequests: z.boolean().optional(),
});

export const uploadDocumentSchema = z.object({
  type: z.enum(['GOVERNMENT_ID', 'TRADE_LICENSE', 'TAX_DOCUMENT', 'CERTIFICATE', 'OTHER']),
  title: z.string().min(2, 'Document title is required'),
  fileUrl: z.string().min(5, 'File URL or document data is required'),
});

export const vendorServiceSchema = z.object({
  serviceId: z.string().optional(),
  title: z.string().optional(),
  category: z.string().optional(),
  description: z.string().optional(),
  customPrice: z.number().positive().optional(),
  price: z.number().positive().optional(),
  availability: z.string().default('Mon-Sat: 09:00 - 18:00'),
  isActive: z.boolean().default(true),
});

export const vendorInquirySchema = z.object({
  serviceId: z.string().optional(),
  preferredDate: z.string().optional(),
  message: z.string().optional(),
  budget: z.string().optional(),
  customerName: z.string().optional(),
  customerPhone: z.string().optional(),
});

export const feedbackSchema = z.object({
  rating: z.number().int().min(1).max(5).default(5),
  comment: z.string().optional(),
  feedbackType: z.string().default('General Experience'),
  employeeId: z.string().optional(),
});

export const updateVendorServiceSchema = z.object({
  customPrice: z.number().positive().optional(),
  availability: z.string().optional(),
  isActive: z.boolean().optional(),
});

export const updateOrderStatusSchema = z.object({
  status: z.enum([
    'ACCEPTED',
    'ASSIGNED',
    'ON_THE_WAY',
    'ARRIVED',
    'IN_PROGRESS',
    'AWAITING_CUSTOMER_CONFIRMATION',
    'COMPLETED',
    'DECLINED',
  ]),
  note: z.string().optional(),
  // Up to 30 days when professional schedules multi-day arrival (minutes / hours / calendar date).
  etaMinutes: z.preprocess(
    (val) => (val === '' || val === null || val === undefined ? undefined : val),
    z.coerce
      .number({ invalid_type_error: 'ETA must be a number of minutes' })
      .int()
      .min(1, 'ETA must be at least 1 minute')
      .max(43_200, 'ETA cannot exceed 30 days')
      .optional()
  ),
  // Live GPS used when marking ARRIVED (Rapido-style doorstep geofence).
  latitude: z.coerce.number().min(-90).max(90).optional(),
  longitude: z.coerce.number().min(-180).max(180).optional(),
  helperEmployeeId: z.string().uuid().optional().nullable(),
  helperPayoutAmount: z.number().min(0).optional(),
  leadPayoutAmount: z.number().min(0).optional(),
});

export const verifyOrderQrSchema = z
  .object({
    token: z.string().optional(),
    qrToken: z.string().optional(),
    otp: z.string().optional(),
    startOtp: z.string().optional(),
  })
  .refine((data) => Boolean(data.otp || data.startOtp || data.token || data.qrToken), {
    message: '4-digit start OTP is required',
    path: ['otp'],
  });

export const createHubBookingSchema = z
  .object({
    customerName: z.string().min(2),
    /** At least one of phone or email is required (both OK). */
    customerPhone: z.union([z.string(), z.literal('')]).optional(),
    customerEmail: z.union([z.string().email(), z.literal('')]).optional(),
    serviceId: z.union([z.string().uuid(), z.literal('')]).optional(),
    serviceName: z.string().min(2).optional(),
    /** Package chosen from this hub's enabled catalog. */
    packageId: z.union([z.string().uuid(), z.literal('')]).optional(),
    scheduledDate: z.string().min(1).optional(),
    scheduledTimeSlot: z.string().min(1).optional(),
    scheduledStartAt: z.string().optional(),
    scheduledEndAt: z.string().optional(),
    slotType: z.enum(['NORMAL', 'EXPRESS']).optional(),
    /** Same id on every package in one desk checkout so they group as one visit chain. */
    cartGroupId: z.string().uuid().optional(),
    cartGroupIndex: z.number().int().min(0).optional(),
    /** Existing saved address from desk lookup — preferred over creating a duplicate. */
    addressId: z.union([z.string().uuid(), z.literal('')]).optional(),
    addressLine1: z.string().optional(),
    city: z.string().optional(),
    landmark: z.string().optional(),
    mapsUrl: z.string().optional(),
    /** Optional: typed manual addresses stamp hub coords when missing. */
    latitude: z.number().optional(),
    longitude: z.number().optional(),
    notes: z.string().optional(),
    source: z.enum(['PHONE_HUB', 'EXPERT_TEAM', 'SALES_MANAGER']).optional(),
    vendorId: z.string().uuid().optional(),
    /** When set, BOM is converting this open lead into the new hub booking. */
    leadId: z.string().uuid().optional(),
    employeeId: z.union([z.string().uuid(), z.literal('')]).optional(),
    idempotencyKey: z.string().min(8).max(80).optional(),
  })
  .refine((data) => Boolean(data.serviceId || data.serviceName), {
    message: 'Select a matching service or type a new service name to publish',
    path: ['serviceName'],
  })
  .refine(
    (data) => {
      const phoneDigits = String(data.customerPhone || '').replace(/\D/g, '');
      const email = String(data.customerEmail || '').trim();
      return phoneDigits.length >= 10 || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
    },
    {
      message: 'Enter customer mobile number or email (at least one is required)',
      path: ['customerPhone'],
    }
  )
  .refine(
    (data) => {
      const hasAddressId = Boolean(String(data.addressId || '').trim());
      const hasLine = String(data.addressLine1 || '').trim().length >= 3;
      return hasAddressId || hasLine;
    },
    {
      message: 'Select a saved address or enter plot / location details',
      path: ['addressLine1'],
    }
  );

export const hubRescheduleBookingSchema = z.object({
  scheduledDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Scheduled date must be YYYY-MM-DD'),
  scheduledTimeSlot: z.string().min(3, 'Scheduled time slot is required'),
  scheduledStartAt: z.string().min(1, 'scheduledStartAt is required'),
  scheduledEndAt: z.string().min(1, 'scheduledEndAt is required'),
  /** Optional: BOM-chosen professional (eligible for the booking's package catalog). */
  employeeId: z.string().min(1).optional(),
});

export const cancelHubOrderSchema = z.object({
  reason: z.string().trim().min(3, 'Cancellation reason is required').max(500),
});

export const hubEditOrderPackagesSchema = z
  .object({
    customerName: z.string().trim().min(2).max(120).optional(),
    customerPhone: z.string().trim().max(20).optional(),
    addressLine1: z.string().trim().min(3).max(300).optional(),
    city: z.string().trim().max(100).optional(),
    landmark: z.string().trim().max(200).optional(),
    /** Cancel these sibling (or this) bookings in the visit. */
    removeBookingIds: z.array(z.string().uuid()).max(8).optional(),
    /** Replace the primary booking's package. */
    replacePackageId: z.string().uuid().optional(),
    /** Add sibling packages (same customer/address; back-to-back slots; visit chain). */
    addPackageIds: z.array(z.string().uuid()).max(8).optional(),
  })
  .refine(
    (d) =>
      Boolean(d.customerName) ||
      Boolean(d.customerPhone) ||
      Boolean(d.addressLine1) ||
      Boolean(d.city) ||
      Boolean(d.landmark) ||
      Boolean(d.replacePackageId) ||
      (Array.isArray(d.removeBookingIds) && d.removeBookingIds.length > 0) ||
      (Array.isArray(d.addPackageIds) && d.addPackageIds.length > 0),
    { message: 'No changes to save', path: ['customerName'] }
  );

const HUB_EDITABLE_STATUSES: BookingStatus[] = ['PENDING', 'ACCEPTED', 'ASSIGNED', 'ON_HOLD'];
const HUB_CANCELABLE_STATUSES: BookingStatus[] = [
  'PENDING',
  'ACCEPTED',
  'ASSIGNED',
  'ON_HOLD',
  'ON_THE_WAY',
  'ARRIVED',
  'IN_PROGRESS',
  'AWAITING_CUSTOMER_CONFIRMATION',
  'AWAITING_PAYMENT',
];

export const uploadCompletionPhotosSchema = z.object({
  image: z.string().min(8).optional(),
  images: z.array(z.string().min(8)).max(12).optional(),
});

export const uploadBeforePhotosSchema = uploadCompletionPhotosSchema;

export const recordCashSchema = z.object({
  amount: z.number().nonnegative().optional(),
  notes: z.string().optional(),
});

export const uploadPaymentProofSchema = z.object({
  image: z.string().min(8),
});

export const assignEmployeeOrderSchema = z.object({
  employeeId: z.string().optional().nullable(),
  expertPayout: z.number().positive().optional(),
  payout: z.number().positive().optional(),
  note: z.string().optional(),
  instructions: z.string().optional(),
  // Provider sets arrival promise at assign time (hours/days → minutes). Required when assigning a WP.
  etaMinutes: z.preprocess(
    (val) => (val === '' || val === null || val === undefined ? undefined : val),
    z.coerce
      .number({ invalid_type_error: 'ETA must be a number of minutes' })
      .int()
      .min(60, 'ETA must be at least 1 hour')
      .max(43_200, 'ETA cannot exceed 30 days')
      .optional()
  ),
});

export const upsertExpertShareSchema = z.object({
  scopeType: z.enum(['CATEGORY', 'SUBCATEGORY', 'PACKAGE']),
  scopeId: z.string().min(1, 'scopeId is required'),
  expertPercent: z
    .union([z.string(), z.number(), z.null()])
    .optional()
    .nullable(),
  requiredWorkingDays: z
    .union([z.string(), z.number(), z.null()])
    .optional()
    .nullable(),
  incentivePercent: z
    .union([z.string(), z.number(), z.null()])
    .optional()
    .nullable(),
});

const expertKindSchema = z
  .enum(['SALES_MANAGER', 'SERVICE_PROFESSIONAL', 'SALES', 'SERVICE', 'SALES MANAGER', 'SERVICE PROFESSIONAL'])
  .optional();

function normalizeExpertKind(value?: string | null): 'SALES_MANAGER' | 'SERVICE_PROFESSIONAL' {
  const raw = (value || '').toUpperCase().replace(/[\s-]+/g, '_').trim();
  if (raw === 'SALES_MANAGER' || raw === 'SALES') return 'SALES_MANAGER';
  return 'SERVICE_PROFESSIONAL';
}

export const createEmployeeSchema = z.object({
  name: z.string().min(2, 'Employee name is required'),
  email: z.string().email('Valid employee email required'),
  phone: z.string().min(10, 'Valid employee phone required'),
  specialization: z.string().min(2, 'Specialization is required'),
  password: z.string().min(4).optional(),
  expertKind: expertKindSchema,
});

export const updateEmployeeSchema = z.object({
  name: z.string().min(2).optional(),
  phone: z.string().min(10).optional(),
  specialization: z.string().min(2).optional(),
  isAvailable: z.boolean().optional(),
  acceptingRequests: z.boolean().optional(),
  expertKind: expertKindSchema,
});

const ORDER_LIST_INCLUDE = {
  customer: {
    select: {
      id: true,
      userId: true,
      user: { select: { name: true, phone: true, profilePhotoUrl: true } },
    },
  },
  service: {
    select: {
      id: true,
      name: true,
      startingPrice: true,
      durationText: true,
      imageUrl: true,
      categoryId: true,
      subCategoryId: true,
      category: { select: { id: true, name: true } },
      subCategory: { select: { id: true, name: true } },
    },
  },
  package: {
    select: {
      id: true,
      name: true,
      discountedPrice: true,
      originalPrice: true,
      duration: true,
      durationMinutes: true,
    },
  },
  address: {
    select: {
      id: true,
      addressLine1: true,
      addressLine2: true,
      city: true,
      state: true,
      postalCode: true,
      landmark: true,
      latitude: true,
      longitude: true,
    },
  },
  employee: {
    select: {
      id: true,
      userId: true,
      user: { select: { name: true, phone: true } },
    },
  },
  helperEmployee: {
    select: {
      id: true,
      userId: true,
      user: { select: { name: true, phone: true } },
    },
  },
  vendor: {
    select: {
      id: true,
      userId: true,
      companyName: true,
      warehousePhone: true,
      latitude: true,
      longitude: true,
      serviceRadiusKm: true,
      user: { select: { phone: true, name: true } },
      managers: {
        where: { kind: 'OPERATIONS' },
        take: 3,
        select: { user: { select: { phone: true, name: true } } },
      },
    },
  },
  payoutAdjustments: {
    select: { id: true, type: true, amount: true, remark: true, createdAt: true },
    orderBy: { createdAt: 'desc' },
  },
} as const;

/**
 * Slimmer list include for order lists / cold-start.
 * Detail/create keep ORDER_LIST_INCLUDE. Drop nested category trees, service media,
 * and vendor geo — list UIs only need names, address lines, and contact basics.
 */
const ORDER_LIST_INCLUDE_SLIM = {
  customer: {
    select: {
      id: true,
      userId: true,
      user: { select: { name: true, phone: true } },
    },
  },
  service: {
    select: {
      id: true,
      name: true,
      categoryId: true,
      subCategoryId: true,
    },
  },
  package: {
    select: {
      id: true,
      name: true,
      discountedPrice: true,
      originalPrice: true,
      durationMinutes: true,
    },
  },
  address: {
    select: {
      id: true,
      addressLine1: true,
      addressLine2: true,
      city: true,
      state: true,
      postalCode: true,
      landmark: true,
      latitude: true,
      longitude: true,
    },
  },
  employee: {
    select: {
      id: true,
      userId: true,
      user: { select: { name: true, phone: true } },
    },
  },
  helperEmployee: {
    select: {
      id: true,
      userId: true,
      user: { select: { name: true, phone: true } },
    },
  },
  vendor: {
    select: {
      id: true,
      userId: true,
      companyName: true,
      warehousePhone: true,
      user: { select: { phone: true, name: true } },
    },
  },
} as const;

const SAFE_USER_SELECT = { id: true, name: true, phone: true, email: true, profilePhotoUrl: true } as const;

// -------------------------------------------------------------
// Vendor Auth & Onboarding
// -------------------------------------------------------------

export const registerVendor = async (req: Request, res: Response): Promise<void> => {
  try {
    const firebaseUser = req.firebaseUser;
    const { companyName, location, name, email, phone, password, businessLicense, taxId, bio, latitude, longitude } =
      req.body;

    const finalEmail = (email || firebaseUser?.email || '').toLowerCase().trim();
    if (!finalEmail) {
      sendError(res, 'BAD_REQUEST', 'Email is required for vendor registration', 400);
      return;
    }

    const finalPhone = phone || firebaseUser?.phone_number || null;
    const finalName = name || firebaseUser?.name || companyName;

    const existing = await prisma.user.findFirst({
      where: {
        OR: [
          ...(firebaseUser?.uid ? [{ firebaseUid: firebaseUser.uid }] : []),
          { email: finalEmail },
          ...(finalPhone ? [{ phone: finalPhone }] : []),
        ],
      },
      include: { vendorProfile: true, managerProfile: true, employeeProfile: true },
    });

    if (existing) {
      // Auth account exists but hub profile was wiped — recreate VendorProfile so login/fetch works.
      if (!existing.vendorProfile) {
        const repaired = await prisma.$transaction(async (tx) => {
          if (existing.managerProfile) {
            await tx.managerProfile.delete({ where: { id: existing.managerProfile.id } });
          }
          if (existing.employeeProfile) {
            await tx.employeeProfile.delete({ where: { id: existing.employeeProfile.id } });
          }

          await tx.user.update({
            where: { id: existing.id },
            data: {
              role: 'VENDOR',
              status: 'ACTIVE',
              isVerified: true,
              ...(firebaseUser?.uid && !existing.firebaseUid ? { firebaseUid: firebaseUser.uid } : {}),
            },
          });

          await tx.vendorProfile.create({
            data: {
              userId: existing.id,
              companyName: companyName || existing.name || finalEmail.split('@')[0],
              location: location || 'Main Hub',
              businessLicense: businessLicense || null,
              taxId: taxId || null,
              bio: bio || null,
              latitude: latitude || null,
              longitude: longitude || null,
              kycStatus: 'APPROVED',
              rating: 5.0,
              reviewCount: 0,
              commissionRate: toMoney(15),
              isActive: true,
            },
          });

          return tx.user.findUniqueOrThrow({
            where: { id: existing.id },
            include: { vendorProfile: true },
          });
        });

        const token = generateAccessToken({ userId: repaired.id, role: repaired.role, email: repaired.email });
        const refreshToken = generateRefreshToken({ userId: repaired.id, role: repaired.role, email: repaired.email });
        sendSuccess(res, { user: repaired, token, refreshToken }, 200);
        return;
      }

      if (!existing.firebaseUid && firebaseUser?.uid) {
        const updated = await prisma.user.update({
          where: { id: existing.id },
          data: { firebaseUid: firebaseUser.uid, isVerified: true },
          include: { vendorProfile: true },
        });
        const token = generateAccessToken({ userId: updated.id, role: updated.role, email: updated.email });
        sendSuccess(res, { user: updated, token }, 200);
        return;
      }
      const token = generateAccessToken({ userId: existing.id, role: existing.role, email: existing.email });
      sendSuccess(res, { user: existing, token }, 200);
      return;
    }

    let passwordHash = null;
    if (password) {
      passwordHash = await hashPassword(password);
    }

    const newVendor = await prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: {
          firebaseUid: firebaseUser?.uid || null,
          email: finalEmail,
          phone: finalPhone,
          passwordHash,
          name: finalName,
          role: 'VENDOR',
          status: 'ACTIVE',
          isVerified: true,
          vendorProfile: {
            create: {
              companyName,
              location,
              businessLicense: businessLicense || null,
              taxId: taxId || null,
              bio: bio || null,
              latitude: latitude || null,
              longitude: longitude || null,
              kycStatus: 'APPROVED',
              rating: 5.0,
              reviewCount: 0,
              commissionRate: toMoney(15),
              isActive: true,
            },
          },
        },
        include: {
          vendorProfile: true,
        },
      });
      return user;
    });

    const token = generateAccessToken({ userId: newVendor.id, role: newVendor.role, email: newVendor.email });
    const refreshToken = generateRefreshToken({ userId: newVendor.id, role: newVendor.role, email: newVendor.email });

    // Send ServFex Provider Welcome Email with Hub details and credentials
    sendProviderWelcomeEmail({
      toEmail: finalEmail,
      name: finalName,
      companyName,
      location,
      warehouseName: null,
      warehouseLocation: location,
      warehousePhone: finalPhone || null,
      phone: finalPhone || null,
      password: password || 'Registered via App (Use your designated password or Google Sign-In)',
    }).catch((emailErr) => {
      console.warn('[VendorPortal] Notice sending provider welcome email:', emailErr?.message || emailErr);
    });

    sendSuccess(res, { user: newVendor, token, refreshToken }, 201);
  } catch (err: any) {
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

export const getVendorProfile = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        phone: true,
        name: true,
        role: true,
        status: true,
        profilePhotoUrl: true,
        createdAt: true,
        vendorProfile: {
          include: {
            _count: {
              select: {
                employees: true,
                vendorServices: true,
                bookings: true,
                reviews: true,
              },
            },
          },
        },
        employeeProfile: {
          include: {
            vendor: true,
          },
        },
      },
    });

    if (!user) {
      sendError(res, 'NOT_FOUND', 'User profile not found', 404);
      return;
    }

    if (user.vendorProfile) {
      sendSuccess(res, { vendor: user }, 200);
      return;
    }

    if (user.employeeProfile) {
      sendSuccess(res, {
        vendor: {
          ...user,
          companyName: user.employeeProfile.vendor.companyName,
          location: user.employeeProfile.vendor.location,
          rating: user.employeeProfile.rating,
          specialization: user.employeeProfile.specialization,
          expertKind: user.employeeProfile.expertKind,
          // Hub settlement UPI for QR / display (not the professional's personal UPI).
          upiId: user.employeeProfile.vendor.upiId || null,
          providerUpiId: user.employeeProfile.vendor.upiId || null,
        },
        expertKind: user.employeeProfile.expertKind,
        workflow: getTestingWorkflowSnapshot(),
      }, 200);
      return;
    }

    const managerUser = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        phone: true,
        name: true,
        role: true,
        status: true,
        profilePhotoUrl: true,
        createdAt: true,
        managerProfile: {
          include: {
            vendor: true,
          },
        },
      },
    });

    if (managerUser?.managerProfile) {
      sendSuccess(res, {
        vendor: {
          ...managerUser,
          companyName: managerUser.managerProfile.vendor?.companyName || managerUser.name,
          location: managerUser.managerProfile.city,
          managerKind: managerUser.managerProfile.kind,
          zone: managerUser.managerProfile.zone,
        },
        managerProfile: managerUser.managerProfile,
      }, 200);
      return;
    }

    sendError(res, 'NOT_FOUND', 'Neither vendor, employee, nor manager profile found', 404);
  } catch (err: any) {
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

export const updateVendorProfile = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    const { companyName, location, bio, phone, specialization, isAvailable, latitude, longitude, isActive } = req.body;

    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: { vendorProfile: true, employeeProfile: true, managerProfile: true },
    });

    if (!user) {
      sendError(res, 'NOT_FOUND', 'User not found', 404);
      return;
    }

    if (user.vendorProfile) {
      if (req.body.upiId !== undefined) {
        sendError(
          res,
          'FORBIDDEN',
          'Partners cannot set hub settlement UPI. Ask Super Admin or Business Operation Manager.',
          403
        );
        return;
      }
      const updated = await prisma.vendorProfile.update({
        where: { id: user.vendorProfile.id },
        data: {
          ...(companyName ? { companyName } : {}),
          ...(location ? { location } : {}),
          ...(bio !== undefined ? { bio } : {}),
          ...(latitude !== undefined ? { latitude } : {}),
          ...(longitude !== undefined ? { longitude } : {}),
          ...(isActive !== undefined ? { isActive } : {}),
        },
      });
      sendSuccess(res, { vendorProfile: updated }, 200);
      return;
    }

    if (user.employeeProfile) {
      // Professionals cannot set settlement UPI — hub partner UPI is authoritative.
      if (req.body.upiId !== undefined) {
        sendError(
          res,
          'FORBIDDEN',
          'Professionals cannot set payment UPI. The Partner hub UPI is used for all collections.',
          403
        );
        return;
      }
      const updated = await prisma.$transaction(async (tx) => {
        if (phone) {
          await tx.user.update({
            where: { id: userId },
            data: { phone },
          });
        }
        return tx.employeeProfile.update({
          where: { id: user.employeeProfile!.id },
          data: {
            ...(phone ? { phone } : {}),
            ...(specialization ? { specialization } : {}),
            ...(isAvailable !== undefined ? { isAvailable } : {}),
            ...(req.body.acceptingRequests !== undefined ? { acceptingRequests: req.body.acceptingRequests } : {}),
          },
        });
      });
      sendSuccess(res, { employeeProfile: updated }, 200);
      return;
    }

    sendError(res, 'NOT_FOUND', 'Vendor or Employee profile not found', 404);
  } catch (err: any) {
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

// -------------------------------------------------------------
// Vendor KYC Documents
// -------------------------------------------------------------

export const getVendorDocuments = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    const documents = await prisma.document.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
    });
    sendSuccess(res, { documents }, 200);
  } catch (err: any) {
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

export const uploadVendorDocument = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    const { type, title, fileUrl } = req.body;

    if (estimatePayloadBytes(fileUrl) > MAX_DOCUMENT_BYTES) {
      sendError(res, 'PAYLOAD_TOO_LARGE', 'This document exceeds the 500MB limit.', 413);
      return;
    }

    const hostedUrl = await resolveHostedUrl(fileUrl, 'servfex/documents');
    if (!hostedUrl) {
      sendError(res, 'DOCUMENT_UPLOAD_FAILED', 'Could not store this document. Try a smaller file or a different format.', 400);
      return;
    }

    const document = await prisma.document.create({
      data: {
        userId,
        type: type as DocumentType,
        title,
        fileUrl: hostedUrl,
        verificationStatus: 'PENDING',
      },
    });

    sendSuccess(res, { document }, 201);
  } catch (err: any) {
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

// -------------------------------------------------------------
// Vendor Services Catalog
// -------------------------------------------------------------

export const getVendorServices = async (req: Request, res: Response): Promise<void> => {
  try {
    const actor = await resolvePortalActor(req.user!.userId);
    let hubIds: string[];
    try {
      ({ hubIds } = await scopedHubIdsForActor(actor, readRequestedHubVendorId(req)));
    } catch (scopeErr: any) {
      sendError(res, scopeErr.code || 'FORBIDDEN', scopeErr.message, scopeErr.status || 403);
      return;
    }
    const vendorId = hubIds[0] || actor.vendorId || null;
    if (!vendorId && hubIds.length === 0) {
      sendError(res, 'NOT_FOUND', 'Vendor, employee, or hub manager profile not found', 404);
      return;
    }

    const services = await prisma.vendorService.findMany({
      where: {
        vendorId: hubIds.length > 1 ? { in: hubIds } : vendorId!,
        isActive: true,
        service: {
          isActive: true,
          deletedAt: null,
        },
      },
      include: {
        service: {
          include: { category: true, subCategory: true, packages: true },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    sendSuccess(res, { services }, 200);
  } catch (err: any) {
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

export const addVendorService = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    const { serviceId, title, category, description, customPrice, price, availability, isActive } = req.body;

    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: { vendorProfile: true, employeeProfile: true },
    });

    const vendorId = user?.vendorProfile?.id || user?.employeeProfile?.vendorId;
    if (!vendorId) {
      sendError(res, 'NOT_FOUND', 'Vendor or Employee profile not found', 404);
      return;
    }

    let targetServiceId = serviceId;
    if (!targetServiceId) {
      // Find category by name or first active category
      const targetCat = await prisma.serviceCategory.findFirst({
        where: category ? { name: { contains: category, mode: 'insensitive' } } : { isActive: true },
      }) || await prisma.serviceCategory.findFirst();

      const newService = await prisma.service.create({
        data: {
          categoryId: targetCat!.id,
          name: title || 'Custom Service',
          slug: `custom-${Date.now()}`,
          description: description || 'Custom service offering',
          startingPrice: toMoney(price || customPrice || 499),
          priceUnit: 'per service',
          durationText: '60 mins',
          rating: 5.0,
          reviewCount: 0,
        },
      });
      targetServiceId = newService.id;
    }

    const finalPrice = customPrice !== undefined ? customPrice : price;

    const vendorService = await prisma.vendorService.upsert({
      where: {
        vendorId_serviceId: {
          vendorId,
          serviceId: targetServiceId,
        },
      },
      update: {
        customPrice: finalPrice !== undefined ? toMoneyOrNull(finalPrice) : null,
        availability: availability || 'Mon-Sat: 09:00 - 18:00',
        isActive: isActive !== undefined ? isActive : true,
      },
      create: {
        vendorId,
        serviceId: targetServiceId,
        customPrice: finalPrice !== undefined ? toMoneyOrNull(finalPrice) : null,
        availability: availability || 'Mon-Sat: 09:00 - 18:00',
        isActive: isActive !== undefined ? isActive : true,
      },
      include: {
        service: true,
      },
    });

    invalidateCatalogCache();
    sendSuccess(res, { service: vendorService }, 201);
  } catch (err: any) {
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

export const updateVendorService = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    const id = req.params.id as string;
    const { customPrice, price, availability, isActive } = req.body;

    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: { vendorProfile: true, employeeProfile: true },
    });

    const vendorId = user?.vendorProfile?.id || user?.employeeProfile?.vendorId;
    if (!vendorId) {
      sendError(res, 'NOT_FOUND', 'Vendor profile not found', 404);
      return;
    }

    const vendorService = await prisma.vendorService.findFirst({
      where: { id, vendorId },
    });

    if (!vendorService) {
      sendError(res, 'NOT_FOUND', 'Vendor service not found', 404);
      return;
    }

    const finalPrice = customPrice !== undefined ? customPrice : price;

    const updated = await prisma.vendorService.update({
      where: { id },
      data: {
        ...(finalPrice !== undefined ? { customPrice: finalPrice ? toMoney(finalPrice) : null } : {}),
        ...(availability !== undefined ? { availability } : {}),
        ...(isActive !== undefined ? { isActive } : {}),
      },
      include: { service: true },
    });

    invalidateCatalogCache();
    sendSuccess(res, { service: updated }, 200);
  } catch (err: any) {
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

export const deleteVendorService = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    const id = req.params.id as string;

    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: { vendorProfile: true, employeeProfile: true },
    });

    const vendorId = user?.vendorProfile?.id || user?.employeeProfile?.vendorId;
    if (!vendorId) {
      sendError(res, 'NOT_FOUND', 'Vendor profile not found', 404);
      return;
    }

    await prisma.vendorService.deleteMany({
      where: { id, vendorId },
    });

    invalidateCatalogCache();
    sendSuccess(res, null, 200);
  } catch (err: any) {
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

// -------------------------------------------------------------
// Vendor Orders & Dispatch
// -------------------------------------------------------------

const hubSelect = {
  id: true,
  companyName: true,
  warehouseName: true,
  location: true,
  warehouseLocation: true,
  userId: true,
} as const;

const HUB_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export async function resolvePortalActor(userId: string) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      role: true,
      name: true,
      vendorProfile: { select: hubSelect },
      employeeProfile: {
        select: {
          id: true,
          vendorId: true,
          expertKind: true,
          vendor: { select: hubSelect },
        },
      },
      managerProfile: {
        select: {
          id: true,
          vendorId: true,
          zone: true,
          city: true,
          shiftHours: true,
          vendor: { select: hubSelect },
        },
      },
    },
  });
  const vendorId =
    user?.vendorProfile?.id || user?.employeeProfile?.vendorId || user?.managerProfile?.vendorId || null;
  return {
    user,
    vendorId,
    isVendor: !!user?.vendorProfile,
    isManager: user?.role === 'OPERATIONS_MANAGER',
    employeeId: user?.employeeProfile?.id,
    expertKind: user?.employeeProfile?.expertKind || null,
    isSalesManager: user?.employeeProfile?.expertKind === 'SALES_MANAGER',
  };
}

function formatHubOption(hub: {
  id: string;
  companyName: string;
  warehouseName?: string | null;
  location: string;
  warehouseLocation?: string | null;
}) {
  return {
    id: hub.id,
    name: hub.warehouseName || hub.companyName,
    location: hub.warehouseLocation || hub.location,
  };
}

/** Resolve hub IDs for this actor, optionally scoped to one assigned hub (`vendorId` query). */
export async function scopedHubIdsForActor(
  actor: Awaited<ReturnType<typeof resolvePortalActor>>,
  requestedVendorId?: string | null
): Promise<{ hubs: ReturnType<typeof formatHubOption>[]; hubIds: string[] }> {
  const hubs = await assignedHubsForActor(actor);
  const requested = (requestedVendorId || '').trim();
  if (requested) {
    if (!hubs.some((h) => h.id === requested)) {
      throw Object.assign(new Error('You can only view a hub you are assigned to'), {
        code: 'FORBIDDEN',
        status: 403,
      });
    }
    return { hubs: hubs.filter((h) => h.id === requested), hubIds: [requested] };
  }
  return { hubs, hubIds: hubs.map((h) => h.id) };
}

function readRequestedHubVendorId(req: { query?: any; headers?: any }): string | null {
  const fromQuery = typeof req.query?.vendorId === 'string' ? req.query.vendorId.trim() : '';
  if (fromQuery) return fromQuery;
  const header =
    (typeof req.headers?.['x-hub-vendor-id'] === 'string' && req.headers['x-hub-vendor-id']) ||
    (typeof req.headers?.['X-Hub-Vendor-Id'] === 'string' && req.headers['X-Hub-Vendor-Id']) ||
    '';
  return String(header).trim() || null;
}

/** Resolve all hubs for the portal actor (HOM multi-hub via vendorId + zone CSV names/UUIDs). */
export async function assignedHubsForActor(actor: Awaited<ReturnType<typeof resolvePortalActor>>) {
  const hubs = new Map<string, ReturnType<typeof formatHubOption>>();
  const push = (
    hub?: {
      id: string;
      companyName: string;
      warehouseName?: string | null;
      location: string;
      warehouseLocation?: string | null;
    } | null
  ) => {
    if (!hub) return;
    hubs.set(hub.id, formatHubOption(hub));
  };
  push(actor.user?.vendorProfile || null);
  push(actor.user?.employeeProfile?.vendor || null);
  push(actor.user?.managerProfile?.vendor || null);

  if (actor.isManager) {
    const zone = actor.user?.managerProfile?.zone || '';
    const parts = zone
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean);
    if (parts.length > 0 || actor.user?.managerProfile?.vendorId) {
      const vendors = await prisma.vendorProfile.findMany({ select: hubSelect });
      const byId = new Map(vendors.map((v) => [v.id, v]));
      const byName = new Map<string, (typeof vendors)[number]>();
      for (const v of vendors) {
        if (v.warehouseName) byName.set(v.warehouseName.trim().toLowerCase(), v);
        if (v.companyName) byName.set(v.companyName.trim().toLowerCase(), v);
      }
      if (actor.user?.managerProfile?.vendorId) {
        push(byId.get(actor.user.managerProfile.vendorId) || null);
      }
      for (const part of parts) {
        if (HUB_UUID_RE.test(part)) {
          push(byId.get(part) || null);
        } else {
          push(byName.get(part.toLowerCase()) || null);
        }
      }
    }
  }

  return Array.from(hubs.values());
}

/** Resolve a hub-assigned catalog service + effective sell price (customPrice or catalog base). */
async function resolveAssignedHubService(
  serviceId: string | undefined,
  serviceName: string | undefined,
  vendorId: string
): Promise<{
  service: {
    id: string;
    name: string;
    startingPrice: string;
    categoryId: string;
    subCategoryId: string | null;
  };
  price: string;
} | null> {
  const toEffective = (row: {
    customPrice: string | null;
    service: {
      id: string;
      name: string;
      startingPrice: string;
      categoryId: string;
      subCategoryId: string | null;
    };
  }) => ({
    service: {
      id: row.service.id,
      name: row.service.name,
      startingPrice: row.service.startingPrice,
      categoryId: row.service.categoryId,
      subCategoryId: row.service.subCategoryId,
    },
    price:
      row.customPrice && String(row.customPrice).trim() !== ''
        ? toMoney(row.customPrice)
        : toMoney(row.service.startingPrice),
  });

  if (serviceId) {
    const assigned = await prisma.vendorService.findFirst({
      where: {
        vendorId,
        serviceId,
        isActive: true,
        service: { isActive: true, deletedAt: null },
      },
      include: {
        service: {
          select: {
            id: true,
            name: true,
            startingPrice: true,
            categoryId: true,
            subCategoryId: true,
          },
        },
      },
    });
    if (assigned?.service) return toEffective(assigned);
  }

  const trimmedName = (serviceName || '').trim();
  if (!trimmedName) return null;

  const assignedByName = await prisma.vendorService.findFirst({
    where: {
      vendorId,
      isActive: true,
      service: {
        isActive: true,
        deletedAt: null,
        name: { equals: trimmedName, mode: 'insensitive' },
      },
    },
    include: {
      service: {
        select: {
          id: true,
          name: true,
          startingPrice: true,
          categoryId: true,
          subCategoryId: true,
        },
      },
    },
  });

  return assignedByName?.service ? toEffective(assignedByName) : null;
}

function cityFromAddress(addressLine1: string, city?: string): string {
  if (city && city.trim().length >= 2) return city.trim();
  const parts = addressLine1.split(',').map((part) => part.trim()).filter(Boolean);
  return parts.length >= 2 ? parts[parts.length - 2] : parts[0] || 'Hyderabad';
}

export const getVendorWorkflowConfig = async (_req: Request, res: Response): Promise<void> => {
  sendSuccess(res, { workflow: getTestingWorkflowSnapshot() }, 200);
};

export const lookupDeskCustomer = async (req: Request, res: Response): Promise<void> => {
  try {
    const actor = await resolvePortalActor(req.user!.userId);
    if (!actor.user || !(actor.isManager || actor.isSalesManager)) {
      sendError(res, 'FORBIDDEN', 'Only a Business Operation Manager or Sales Manager can look up customers', 403);
      return;
    }

    const phoneRaw = String(req.query.phone || '').trim();
    const emailRaw = String(req.query.email || '').trim().toLowerCase();
    const phoneNorm = phoneRaw ? normalizeIndianMobile(phoneRaw) : null;
    const clean10 = phoneNorm?.valid ? phoneNorm.clean10Digit! : '';
    const realEmail =
      emailRaw && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailRaw) && !emailRaw.endsWith('@hub.servfex.local')
        ? emailRaw
        : '';

    if (!clean10 && !realEmail) {
      sendSuccess(res, { found: false }, 200);
      return;
    }

    const addressSelect = {
      id: true,
      label: true,
      addressLine1: true,
      addressLine2: true,
      city: true,
      landmark: true,
      latitude: true,
      longitude: true,
      source: true,
      isDefault: true,
    } as const;

    let customer: {
      id: string;
      name: string;
      phone: string | null;
      email: string;
      addresses: Array<{
        id: string;
        label: string;
        addressLine1: string;
        addressLine2: string | null;
        city: string;
        landmark: string | null;
        latitude: number | null;
        longitude: number | null;
        source: string;
        isDefault: boolean;
      }>;
    } | null = null;

    if (clean10) {
      customer = await prisma.user.findFirst({
        where: {
          deletedAt: null,
          role: 'CUSTOMER',
          OR: [{ phone: clean10 }, { phone: `91${clean10}` }, { phone: `+91${clean10}` }],
        },
        select: {
          id: true,
          name: true,
          phone: true,
          email: true,
          addresses: {
            select: addressSelect,
            orderBy: [{ isDefault: 'desc' }, { createdAt: 'desc' }],
          },
        },
      });
    }

    if (!customer && realEmail) {
      customer = await prisma.user.findFirst({
        where: {
          deletedAt: null,
          role: 'CUSTOMER',
          email: realEmail,
        },
        select: {
          id: true,
          name: true,
          phone: true,
          email: true,
          addresses: {
            select: addressSelect,
            orderBy: [{ isDefault: 'desc' }, { createdAt: 'desc' }],
          },
        },
      });
    }

    if (!customer) {
      sendSuccess(res, { found: false }, 200);
      return;
    }

    sendSuccess(
      res,
      {
        found: true,
        userId: customer.id,
        name: customer.name,
        phone: customer.phone,
        email: customer.email,
        addresses: customer.addresses.map((a) => ({
          id: a.id,
          label: a.label,
          addressLine1: a.addressLine1,
          addressLine2: a.addressLine2,
          city: a.city,
          landmark: a.landmark,
          latitude: a.latitude,
          longitude: a.longitude,
          source: a.source,
          isDefault: a.isDefault,
        })),
      },
      200
    );
  } catch (err: any) {
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

export const getDeskContext = async (req: Request, res: Response): Promise<void> => {
  try {
    const actor = await resolvePortalActor(req.user!.userId);
    const canOpenDesk = actor.isManager || actor.isSalesManager;
    if (!actor.user || !canOpenDesk) {
      sendError(
        res,
        'FORBIDDEN',
        'Only a Business Operation Manager or Sales Manager can open the desk order form',
        403
      );
      return;
    }

    const hubs = await assignedHubsForActor(actor);
    let technicians: Array<{
      id: string;
      name: string;
      phone: string;
      vendorId: string;
      ongoingOrderCount: number;
      isOnline: boolean;
      isAvailable: boolean;
      acceptingRequests: boolean;
    }> = [];

    // `?hubsOnly=1` skips the technician + ongoing-booking queries (the booking form only needs hubs).
    const hubsOnly = String(req.query.hubsOnly || '') === '1';
    if (!hubsOnly && (actor.isSalesManager || actor.isManager) && actor.vendorId) {
      const technicianHubIds = actor.isManager ? hubs.map((h) => h.id) : [actor.vendorId];
      const employees = await prisma.employeeProfile.findMany({
        where: {
          vendorId: { in: technicianHubIds },
          expertKind: 'SERVICE_PROFESSIONAL',
          user: { status: 'ACTIVE', deletedAt: null },
        },
        include: {
          user: { select: { name: true, phone: true } },
        },
        orderBy: { createdAt: 'desc' },
      });

      const ongoingStatuses = [
        'ACCEPTED',
        'ASSIGNED',
        'ON_THE_WAY',
        'ARRIVED',
        'IN_PROGRESS',
        'AWAITING_CUSTOMER_CONFIRMATION',
        'AWAITING_PAYMENT',
      ] as const;
      const employeeIds = employees.map((emp) => emp.id);
      const ongoingCounts = new Map<string, number>();
      if (employeeIds.length > 0) {
        const ongoingBookings = await prisma.booking.findMany({
          where: {
            status: { in: [...ongoingStatuses] },
            OR: [{ employeeId: { in: employeeIds } }, { helperEmployeeId: { in: employeeIds } }, { extraCrewEmployeeIds: { hasSome: employeeIds } }],
          },
          select: { employeeId: true, helperEmployeeId: true, extraCrewEmployeeIds: true },
        });
        for (const booking of ongoingBookings) {
          if (booking.employeeId && employeeIds.includes(booking.employeeId)) {
            ongoingCounts.set(booking.employeeId, (ongoingCounts.get(booking.employeeId) || 0) + 1);
          }
          if (
            booking.helperEmployeeId &&
            employeeIds.includes(booking.helperEmployeeId) &&
            booking.helperEmployeeId !== booking.employeeId
          ) {
            ongoingCounts.set(
              booking.helperEmployeeId,
              (ongoingCounts.get(booking.helperEmployeeId) || 0) + 1
            );
          }
          for (const extraId of booking.extraCrewEmployeeIds || []) {
            if (employeeIds.includes(extraId)) ongoingCounts.set(extraId, (ongoingCounts.get(extraId) || 0) + 1);
          }
        }
      }

      technicians = employees.map((emp) => {
        const isAvailable = emp.isAvailable !== false;
        const acceptingRequests = emp.acceptingRequests !== false;
        const checkedIn = Boolean(emp.hubCheckedInAt);
        return {
          id: emp.id,
          name: emp.user.name,
          phone: emp.phone || emp.user.phone || '',
          vendorId: emp.vendorId,
          ongoingOrderCount: ongoingCounts.get(emp.id) || 0,
          isAvailable,
          acceptingRequests,
          // Assignable only when checked in at hub AND online
          isOnline: checkedIn && isAvailable && acceptingRequests,
          checkedIn,
          isLateWorker: checkedIn && Boolean(emp.lateWorkerFlaggedAt),
          lastLatitude: emp.lastLatitude ?? null,
          lastLongitude: emp.lastLongitude ?? null,
          lastLocationAt: emp.lastLocationAt ?? null,
        };
      });
    }

    sendSuccess(res, {
      role: actor.isSalesManager
        ? 'SALES_MANAGER'
        : actor.isManager
          ? 'OPERATIONS_MANAGER'
          : 'EMPLOYEE',
      hubs,
      technicians,
      canAssignHub: actor.isManager,
      canAssignTechnician: actor.isSalesManager || actor.isManager,
    });
  } catch (err: any) {
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

/** Rolling 30-day hub metrics for Business Operation Manager (BOM) portal dashboard. */
export const getManagerDashboard = async (req: Request, res: Response): Promise<void> => {
  try {
    const actor = await resolvePortalActor(req.user!.userId);
    if (!actor.isManager) {
      sendError(res, 'FORBIDDEN', 'Only Business Operation Managers can open this dashboard', 403);
      return;
    }

    // Resolve hubs once — reuse for metrics + dropdown (no second full vendor scan).
    const allAssignedHubs = await assignedHubsForActor(actor);
    const requestedHubId = readRequestedHubVendorId(req);
    let hubIds: string[];
    if (requestedHubId) {
      if (!allAssignedHubs.some((h) => h.id === requestedHubId)) {
        sendError(res, 'FORBIDDEN', 'You can only view a hub you are assigned to', 403);
        return;
      }
      hubIds = [requestedHubId];
    } else {
      hubIds = allAssignedHubs.map((h) => h.id);
    }
    if (hubIds.length === 0) {
      sendError(res, 'HUB_NOT_ASSIGNED', 'This manager is not assigned to a local provider hub yet', 403);
      return;
    }

    const since = new Date();
    since.setDate(since.getDate() - 30);

    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);

    const earningsWhere = {
      vendorId: { in: hubIds },
      createdAt: { gte: since },
      OR: [{ status: 'COMPLETED' as const }, { paymentStatus: 'PAID' as const }],
    };

    const [
      employeeCount,
      servicesCount,
      thirtyDaysJobs,
      earningsMoney,
      openBookingsCount,
      complaintsCount,
      unresolvedComplaints,
      crewToday,
    ] = await Promise.all([
        prisma.employeeProfile.count({
          where: { vendorId: { in: hubIds }, user: { deletedAt: null } },
        }),
        prisma.vendorService.count({
          where: { vendorId: { in: hubIds }, isActive: true, service: { isActive: true, deletedAt: null } },
        }),
        prisma.booking.count({
          where: { vendorId: { in: hubIds }, createdAt: { gte: since } },
        }),
        // Prefer Mongo aggregate over loading every earnings row into Node.
        (async () => {
          try {
            const raw = (await prisma.$runCommandRaw({
              aggregate: 'Booking',
              pipeline: [
                {
                  $match: {
                    vendorId: { $in: hubIds },
                    createdAt: { $gte: since },
                    $or: [{ status: 'COMPLETED' }, { paymentStatus: 'PAID' }],
                  },
                },
                {
                  $group: {
                    _id: null,
                    total: {
                      $sum: {
                        $convert: {
                          input: '$totalAmount',
                          to: 'double',
                          onError: 0,
                          onNull: 0,
                        },
                      },
                    },
                  },
                },
              ],
              cursor: {},
            })) as { cursor?: { firstBatch?: Array<{ total?: number }> } };
            const total = raw?.cursor?.firstBatch?.[0]?.total;
            if (typeof total === 'number' && Number.isFinite(total)) {
              return toMoney(total);
            }
          } catch {
            // Fall through to select-only findMany + Decimal sum.
          }
          const earningsRows = await prisma.booking.findMany({
            where: earningsWhere,
            select: { totalAmount: true },
          });
          return toMoney(sumMoney(earningsRows.map((b) => b.totalAmount)));
        })(),
        prisma.booking.count({
          where: {
            vendorId: { in: hubIds },
            status: { notIn: ['COMPLETED', 'CANCELLED'] },
          },
        }),
        prisma.escalationTicket.count({
          where: {
            createdAt: { gte: since },
            booking: { vendorId: { in: hubIds } },
          },
        }),
        prisma.escalationTicket.count({
          where: {
            createdAt: { gte: since },
            status: { in: ['OPEN', 'ACKNOWLEDGED', 'IN_PROGRESS'] },
            booking: { vendorId: { in: hubIds } },
          },
        }),
        prisma.employeeProfile.findMany({
          where: {
            vendorId: { in: hubIds },
            user: { deletedAt: null },
            OR: [
              { hubCheckedInAt: { not: null } },
              { lastHubCheckInAt: { gte: startOfToday } },
              { lastHubCheckOutAt: { gte: startOfToday } },
              { lateCheckInRequestedAt: { gte: startOfToday } },
              { lateWorkerFlaggedAt: { gte: startOfToday } },
            ],
          },
          select: {
            id: true,
            hubCheckedInAt: true,
            hubCheckedOutAt: true,
            lastHubCheckInAt: true,
            lastHubCheckOutAt: true,
            lateWorkerFlaggedAt: true,
            lateCheckInRequestedAt: true,
            earlyCheckoutRequestedAt: true,
            bomCheckoutUnlockedAt: true,
            postShiftReturnDeadlineAt: true,
            completedJobs: true,
            user: { select: { name: true, phone: true, status: true } },
          },
          orderBy: { hubCheckedInAt: 'desc' },
        }),
      ]);

    const earnings = earningsMoney;
    const resolved = Math.max(0, complaintsCount - unresolvedComplaints);
    const slaRate =
      complaintsCount === 0
        ? 100
        : Number(asDecimal(resolved).div(complaintsCount).times(100).toFixed(1));

    const completedTodayByEmployee = new Map<string, number>();
    const completedToday = await prisma.booking.findMany({
      where: {
        vendorId: { in: hubIds },
        status: 'COMPLETED',
        scheduledDate: ymdInBookingTz(),
      },
      select: { employeeId: true, helperEmployeeId: true, extraCrewEmployeeIds: true },
    });
    // Pros who finished jobs today belong on the crew list even without a hub check-in today.
    const knownCrewIds = new Set(crewToday.map((c) => c.id));
    const workedTodayIds = [
      ...new Set(
        completedToday.flatMap((b) => [b.employeeId, b.helperEmployeeId, ...(b.extraCrewEmployeeIds || [])]).filter((id): id is string => Boolean(id))
      ),
    ].filter((id) => !knownCrewIds.has(id));
    if (workedTodayIds.length > 0) {
      const extraCrew = await prisma.employeeProfile.findMany({
        where: { id: { in: workedTodayIds }, user: { deletedAt: null } },
        select: {
          id: true,
          hubCheckedInAt: true,
          hubCheckedOutAt: true,
          lastHubCheckInAt: true,
          lastHubCheckOutAt: true,
          lateWorkerFlaggedAt: true,
          lateCheckInRequestedAt: true,
          earlyCheckoutRequestedAt: true,
          bomCheckoutUnlockedAt: true,
          postShiftReturnDeadlineAt: true,
          completedJobs: true,
          user: { select: { name: true, phone: true, status: true } },
        },
      });
      crewToday.push(...extraCrew);
    }
    const crewIds = crewToday.map((c) => c.id);
    if (crewIds.length > 0) {
      for (const b of completedToday) {
        if (b.employeeId && crewIds.includes(b.employeeId)) {
          completedTodayByEmployee.set(
            b.employeeId,
            (completedTodayByEmployee.get(b.employeeId) || 0) + 1
          );
        }
        if (
          b.helperEmployeeId &&
          crewIds.includes(b.helperEmployeeId) &&
          b.helperEmployeeId !== b.employeeId
        ) {
          completedTodayByEmployee.set(
            b.helperEmployeeId,
            (completedTodayByEmployee.get(b.helperEmployeeId) || 0) + 1
          );
        }
        for (const extraId of b.extraCrewEmployeeIds || []) {
          if (crewIds.includes(extraId)) {
            completedTodayByEmployee.set(extraId, (completedTodayByEmployee.get(extraId) || 0) + 1);
          }
        }
      }
    }

    const activeToday = crewToday.map((emp) => {
      const checkedIn = Boolean(emp.hubCheckedInAt);
      const timing = computeShiftTiming(
        emp.hubCheckedInAt || emp.lastHubCheckInAt,
        new Date(),
        emp.postShiftReturnDeadlineAt
      );
      let workedHours = timing.workedHours;
      if (!checkedIn && emp.lastHubCheckInAt && emp.lastHubCheckOutAt) {
        const inMs = new Date(emp.lastHubCheckInAt).getTime();
        const outMs = new Date(emp.lastHubCheckOutAt).getTime();
        if (outMs > inMs && new Date(emp.lastHubCheckInAt) >= startOfToday) {
          workedHours = Math.round(((outMs - inMs) / (1000 * 60 * 60)) * 10) / 10;
        }
      }
      const suspended = emp.user.status === 'SUSPENDED';
      return {
        employeeId: emp.id,
        name: emp.user.name,
        phone: emp.user.phone || '',
        checkedIn,
        checkedOut: !checkedIn && Boolean(emp.lastHubCheckOutAt && emp.lastHubCheckOutAt >= startOfToday),
        workedHours,
        completedOrdersToday: completedTodayByEmployee.get(emp.id) || 0,
        hubCheckedInAt: emp.hubCheckedInAt,
        lastHubCheckOutAt: emp.lastHubCheckOutAt,
        isLateWorker: Boolean(emp.lateWorkerFlaggedAt),
        lateCheckInRequested: Boolean(emp.lateCheckInRequestedAt) && !checkedIn,
        earlyCheckoutRequested:
          Boolean(emp.earlyCheckoutRequestedAt) && checkedIn && !emp.bomCheckoutUnlockedAt,
        isSuspended: suspended,
        isAbsent: isAbsentAfterNoon(checkedIn),
        hasAttendanceRedFlag: hasAttendanceRedFlag({
          lateWorkerFlaggedAt: emp.lateWorkerFlaggedAt,
          isSuspended: suspended,
        }),
      };
    });

    sendSuccess(res, {
      role: 'OPERATIONS_MANAGER',
      portalLabel: 'Business Operation Manager',
      periodDays: 30,
      hubs: allAssignedHubs,
      activeHubId: hubIds.length === 1 ? hubIds[0] : null,
      manager: {
        name: actor.user?.name || '',
        city: actor.user?.managerProfile?.city || '',
        zone: actor.user?.managerProfile?.zone || '',
        shiftHours: actor.user?.managerProfile?.shiftHours || '',
      },
      metrics: {
        techniciansCount: employeeCount,
        employeesCount: employeeCount,
        servicesCount,
        thirtyDaysJobs,
        openBookingsCount,
        thirtyDaysEarnings: earnings,
        complaintsCount,
        unresolvedComplaints,
        slaRate,
        activeTodayCount: activeToday.filter((a) => a.checkedIn).length,
        activeToday,
      },
    });
  } catch (err: any) {
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

function addDaysYmd(ymd: string, days: number): string {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

function periodBoundsIst(period: string, fromYmd?: string | null, toYmd?: string | null): {
  from: string;
  to: string;
} {
  const today = ymdInBookingTz();
  const p = (period || 'today').toLowerCase();
  if (p === 'custom' && fromYmd && toYmd && /^\d{4}-\d{2}-\d{2}$/.test(fromYmd) && /^\d{4}-\d{2}-\d{2}$/.test(toYmd)) {
    return fromYmd <= toYmd ? { from: fromYmd, to: toYmd } : { from: toYmd, to: fromYmd };
  }
  if (p === 'tomorrow') {
    const tomorrow = addDaysYmd(today, 1);
    return { from: tomorrow, to: tomorrow };
  }
  // BOM Attention: long lookback for schedule-expired open jobs.
  if (p === 'attention') return { from: addDaysYmd(today, -730), to: today };
  if (p === 'week') return { from: addDaysYmd(today, -6), to: today };
  if (p === 'month') {
    const [y, m] = today.split('-').map(Number);
    const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const mm = String(m).padStart(2, '0');
    const dd = String(lastDay).padStart(2, '0');
    // Whole calendar month (not only month-to-date) so later scheduled jobs still appear.
    return { from: `${y}-${mm}-01`, to: `${y}-${mm}-${dd}` };
  }
  return { from: today, to: today };
}

function summarizeHubPeriod(
  rows: Array<{
    status: string;
    paymentStatus: string;
    totalAmount: string;
    expertPayout?: string | null;
    helperPayoutAmount?: string | null;
    leadPayoutAmount?: string | null;
  }>
) {
  const completed = rows.filter((b) => b.status === 'COMPLETED').length;
  const cancelled = rows.filter((b) => b.status === 'CANCELLED' || b.status === 'DECLINED').length;
  const pending = Math.max(0, rows.length - completed - cancelled);
  return {
    orders: rows.length,
    booked: rows.length,
    completedOrders: completed,
    pendingOrders: pending,
    cancelledOrders: cancelled,
  };
}

/**
 * BOM hub board: searchable/filterable bookings + period stats.
 * GET /vendor/manager/hub-board?q=&period=today|tomorrow|week|month|custom&from=&to=
 */
/**
 * BOM chat inbox — recent hub order conversations.
 * GET /vendor/manager/chat-inbox
 */
export const getManagerChatInbox = async (req: Request, res: Response): Promise<void> => {
  try {
    const actor = await resolvePortalActor(req.user!.userId);
    if (!actor.isManager && !actor.isVendor) {
      sendError(res, 'FORBIDDEN', 'Only hub managers can open the chat inbox', 403);
      return;
    }
    let hubIds: string[];
    try {
      ({ hubIds } = await scopedHubIdsForActor(actor, readRequestedHubVendorId(req)));
    } catch (scopeErr: any) {
      sendError(res, scopeErr.code || 'FORBIDDEN', scopeErr.message, scopeErr.status || 403);
      return;
    }
    if (hubIds.length === 0) {
      sendError(res, 'HUB_NOT_ASSIGNED', 'This manager is not assigned to a local provider hub yet', 403);
      return;
    }
    const { listHubChatInbox } = await import('../services/chat.service');
    const conversations = await listHubChatInbox(req.user!.userId, hubIds);
    sendSuccess(res, { conversations }, 200);
  } catch (err: any) {
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

export const getManagerHubBoard = async (req: Request, res: Response): Promise<void> => {
  try {
    const actor = await resolvePortalActor(req.user!.userId);
    if (!actor.isManager && !actor.isVendor) {
      sendError(res, 'FORBIDDEN', 'Only hub managers can open the hub board', 403);
      return;
    }

    let hubIds: string[];
    try {
      ({ hubIds } = await scopedHubIdsForActor(actor, readRequestedHubVendorId(req)));
    } catch (scopeErr: any) {
      sendError(res, scopeErr.code || 'FORBIDDEN', scopeErr.message, scopeErr.status || 403);
      return;
    }
    if (hubIds.length === 0) {
      sendError(res, 'HUB_NOT_ASSIGNED', 'This manager is not assigned to a local provider hub yet', 403);
      return;
    }

    const qRaw = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    const period = typeof req.query.period === 'string' ? req.query.period : 'today';
    const fromQ = typeof req.query.from === 'string' ? req.query.from.trim() : null;
    const toQ = typeof req.query.to === 'string' ? req.query.to.trim() : null;
    const { from, to } = periodBoundsIst(period, fromQ, toQ);
    const today = ymdInBookingTz();
    const weekBounds = periodBoundsIst('week');
    const monthBounds = periodBoundsIst('month');

    const hubBoardSelect = {
      id: true,
      bookingNumber: true,
      status: true,
      paymentStatus: true,
      scheduledDate: true,
      scheduledTimeSlot: true,
      scheduledStartAt: true,
      scheduledEndAt: true,
      createdAt: true,
      updatedAt: true,
      totalAmount: true,
      expertPayout: true,
      helperPayoutAmount: true,
      leadPayoutAmount: true,
      qrChallengeToken: true,
      qrVerifiedAt: true,
      completionOtpToken: true,
      completionOtpVerifiedAt: true,
      onTheWayAt: true,
      arrivedAt: true,
      service: {
        select: {
          name: true,
          category: { select: { name: true } },
          subCategory: { select: { name: true } },
        },
      },
      package: { select: { name: true } },
      cartGroupId: true,
      visitChainPrimaryId: true,
      cartGroupIndex: true,
      serviceFormattedAddress: true,
      address: {
        select: {
          addressLine1: true,
          addressLine2: true,
          city: true,
          postalCode: true,
        },
      },
      customer: {
        select: {
          user: { select: { name: true, phone: true, email: true } },
        },
      },
      employee: {
        select: {
          user: { select: { name: true } },
        },
      },
    } as const;

    const inRange = (ymd: string, a: string, b: string) => Boolean(ymd) && ymd >= a && ymd <= b;
    const dayKey = (b: { scheduledDate?: string | null; createdAt?: Date | null }) => {
      const scheduled = (b.scheduledDate || '').trim();
      if (/^\d{4}-\d{2}-\d{2}$/.test(scheduled)) return scheduled;
      if (b.createdAt) return ymdInBookingTz(new Date(b.createdAt));
      return '';
    };

    const blankOrHoldDate = { in: ['', 'On hold'] as string[] };
    const periodListOr = [
      { scheduledDate: { gte: from, lte: to } },
      {
        AND: [
          { scheduledDate: blankOrHoldDate },
          {
            createdAt: {
              gte: new Date(`${from}T00:00:00.000Z`),
              lte: new Date(`${to}T23:59:59.999Z`),
            },
          },
        ],
      },
    ];
    // Cover calendar month (legacy cards) + active period (incl. tomorrow / custom outside month).
    const statsFrom = from < monthBounds.from ? from : monthBounds.from;
    const statsTo = to > monthBounds.to ? to : monthBounds.to;
    const statsOr = [
      { scheduledDate: { gte: statsFrom, lte: statsTo } },
      {
        AND: [
          { scheduledDate: blankOrHoldDate },
          {
            createdAt: {
              gte: new Date(`${statsFrom}T00:00:00.000Z`),
              lte: new Date(`${statsTo}T23:59:59.999Z`),
            },
          },
        ],
      },
      // Placed tile: created in period even when scheduled elsewhere.
      {
        createdAt: {
          gte: new Date(`${from}T00:00:00.000Z`),
          lte: new Date(`${to}T23:59:59.999Z`),
        },
      },
    ];

    const isAttention = (period || '').toLowerCase() === 'attention';
    // Attention = pre-start jobs that still need a new slot. Never completed / disputed / cancelled / in-field.
    const attentionStatuses = ['PENDING', 'ACCEPTED', 'ASSIGNED', 'ON_HOLD'] as const;
    const attentionWhere = {
      status: { in: [...attentionStatuses] },
      scheduledDate: { gte: from, lte: today },
    };

    // List: date-window + joins (≤120). Search/attention: broader scan. Stats: light window, no joins.
    const [bookings, statsSource] = await Promise.all([
      prisma.booking.findMany({
        where: {
          vendorId: { in: hubIds },
          ...(qRaw ? {} : isAttention ? attentionWhere : { OR: periodListOr }),
        },
        select: hubBoardSelect,
        orderBy: [{ scheduledDate: 'desc' }, { updatedAt: 'desc' }, { createdAt: 'desc' }],
        take: qRaw || isAttention ? 400 : 120,
      }),
      prisma.booking.findMany({
        where: {
          vendorId: { in: hubIds },
          OR: statsOr,
        },
        select: {
          status: true,
          paymentStatus: true,
          totalAmount: true,
          scheduledDate: true,
          createdAt: true,
        },
        take: 500,
      }),
    ]);

    const todayRows = statsSource.filter((b) => dayKey(b) === today);
    const weekRows = statsSource.filter((b) => inRange(dayKey(b), weekBounds.from, weekBounds.to));
    const monthRows = statsSource.filter((b) => inRange(dayKey(b), monthBounds.from, monthBounds.to));

    // Period-scoped dashboard tiles (schedule-day window except Bookings=createdAt):
    // Bookings = placed today; Ongoing = in field; Scheduled = assigned/accepted/on-hold;
    // Completed / Pending / Cancelled = exact status buckets (Pending ≠ "everything open").
    const createdDayKey = (b: { createdAt?: Date | null }) =>
      b.createdAt ? ymdInBookingTz(new Date(b.createdAt)) : '';
    const periodScheduledRows = statsSource.filter((b) => {
      const scheduled = (b.scheduledDate || '').trim();
      if (!scheduled || scheduled === 'On hold') return false;
      return inRange(scheduled, from, to);
    });
    const periodPlacedCount = statsSource.filter((b) => inRange(createdDayKey(b), from, to)).length;
    const statusOf = (b: { status?: string | null }) => String(b.status || '').toUpperCase();
    const ongoingStatuses = new Set([
      'ON_THE_WAY',
      'ARRIVED',
      'IN_PROGRESS',
      'AWAITING_CUSTOMER_CONFIRMATION',
      'AWAITING_PAYMENT',
    ]);
    const scheduledToDoStatuses = new Set(['ACCEPTED', 'ASSIGNED', 'ON_HOLD']);
    const periodOngoingCount = periodScheduledRows.filter((b) =>
      ongoingStatuses.has(statusOf(b))
    ).length;
    const periodScheduledToDoCount = periodScheduledRows.filter((b) =>
      scheduledToDoStatuses.has(statusOf(b))
    ).length;
    const periodCompletedCount = periodScheduledRows.filter((b) => statusOf(b) === 'COMPLETED').length;
    const periodPendingCount = periodScheduledRows.filter((b) => statusOf(b) === 'PENDING').length;
    const periodCancelledCount = periodScheduledRows.filter(
      (b) => statusOf(b) === 'CANCELLED' || statusOf(b) === 'DECLINED'
    ).length;
    const periodStats = {
      placed: periodPlacedCount,
      ongoing: periodOngoingCount,
      scheduled: periodScheduledToDoCount,
      completedOrders: periodCompletedCount,
      pendingOrders: periodPendingCount,
      cancelledOrders: periodCancelledCount,
      all: periodScheduledRows.length,
    };

    const normalizeBookingKey = (value: string) =>
      value
        .toLowerCase()
        .replace(/^#/, '')
        .replace(/\s+/g, '')
        .replace(/^sfx-?/i, 'sfx-');

    const matchesQuery = (
      b: {
        id: string;
        bookingNumber: string;
        customer?: { user?: { name?: string | null; phone?: string | null; email?: string | null } | null } | null;
      },
      raw: string
    ) => {
      const q = raw.toLowerCase().trim();
      if (!q) return true;
      const qDigits = raw.replace(/\D/g, '');
      const qKey = normalizeBookingKey(raw);
      const bookingNo = normalizeBookingKey(b.bookingNumber || '');
      const name = (b.customer?.user?.name || '').toLowerCase();
      const email = (b.customer?.user?.email || '').toLowerCase();
      const phone = (b.customer?.user?.phone || '').replace(/\D/g, '');
      const idHit =
        bookingNo.includes(qKey) ||
        b.id.toLowerCase().includes(q) ||
        (qKey.length >= 4 && bookingNo.includes(qKey.replace(/^sfx-/, '')));
      const nameHit = name.includes(q);
      const emailHit = email.includes(q);
      const phoneHit =
        qDigits.length >= 3 &&
        (phone.includes(qDigits) ||
          (qDigits.length >= 10 && phone.endsWith(qDigits.slice(-10))) ||
          (phone.length >= 10 && qDigits.endsWith(phone.slice(-10))));
      return idHit || nameHit || emailHit || phoneHit;
    };

    // Period chips filter the result list; search ignores the chip and scans the hub.
    // Attention: already scoped in DB to open + past schedule day; keep rows with expired day.
    let filtered = qRaw
      ? bookings.filter((b) => matchesQuery(b, qRaw))
      : isAttention
        ? bookings.filter((b) => {
            const day = dayKey(b);
            const st = String(b.status || '').toUpperCase();
            return (
              Boolean(day) &&
              day <= today &&
              (attentionStatuses as readonly string[]).includes(st)
            );
          })
        : bookings.filter((b) => inRange(dayKey(b), from, to));

    filtered.sort((a, b) => {
      const da = `${dayKey(a)}|${a.scheduledTimeSlot || ''}`;
      const db = `${dayKey(b)}|${b.scheduledTimeSlot || ''}`;
      return db.localeCompare(da);
    });

    const hubTerminalOrSettled = new Set([
      'COMPLETED',
      'CANCELLED',
      'DECLINED',
      'DISPUTED',
    ]);
    const hubOpenField = new Set([
      'ON_THE_WAY',
      'ARRIVED',
      'IN_PROGRESS',
      'AWAITING_CUSTOMER_CONFIRMATION',
      'AWAITING_PAYMENT',
    ]);
    const mapRow = (b: (typeof bookings)[number]) => {
      const st = String(b.status || '').toUpperCase();
      const settled = hubTerminalOrSettled.has(st);
      const scheduled = String(b.scheduledDate || '').trim();
      // Hold parks with a blank date. Never treat createdAt as the schedule day —
      // that rewrites ON_HOLD rows as Needs reschedule after midnight.
      const hasScheduleDay = /^\d{4}-\d{2}-\d{2}$/.test(scheduled);
      const day = hasScheduleDay ? scheduled : '';
      const pastGrace =
        !settled &&
        hubOpenField.has(st) &&
        hasScheduleDay &&
        isJobPastGrace(
          {
            scheduledDate: day,
            scheduledTimeSlot: b.scheduledTimeSlot,
            scheduledStartAt: b.scheduledStartAt,
            scheduledEndAt: b.scheduledEndAt,
          },
          new Date()
        );
      return {
        id: b.id,
        bookingNumber: b.bookingNumber,
        status: b.status,
        scheduledDate: day,
        scheduledTimeSlot: b.scheduledTimeSlot,
        serviceName: b.package?.name || b.service?.name || 'Service',
        packageName: b.package?.name || '',
        categoryName: b.service?.category?.name || '',
        subCategoryName: b.service?.subCategory?.name || b.service?.name || '',
        customerName: b.customer?.user?.name || '',
        customerPhone: b.customer?.user?.phone || '',
        customerEmail: b.customer?.user?.email || '',
        customerAddress:
          b.serviceFormattedAddress ||
          [b.address?.addressLine1, b.address?.addressLine2, b.address?.city, b.address?.postalCode]
            .map((part) => String(part || '').trim())
            .filter(Boolean)
            .join(', '),
        cartGroupId: b.cartGroupId || '',
        visitChainPrimaryId: b.visitChainPrimaryId || '',
        totalAmount: b.totalAmount,
        employeeName: b.employee?.user?.name || '',
        ...managerOngoingPins(b),
        onTheWayAt: b.onTheWayAt,
        arrivedAt: b.arrivedAt,
        workStartedAt: b.qrVerifiedAt,
        pastJobGrace: Boolean(pastGrace),
        scheduleDayExpired:
          settled || st === 'ON_HOLD' || !hasScheduleDay
            ? false
            : isBookingScheduleDayExpired(day),
      };
    };

    // Short private cache helps soft/SWR GETs; clients still FORCE_NETWORK on pull.
    res.setHeader('Cache-Control', 'private, max-age=15');
    sendSuccess(res, {
      period,
      from,
      to,
      query: qRaw,
      hubIds,
      loaded: bookings.length,
      bookings: filtered.slice(0, 100).map(mapRow),
      bookingCount: filtered.length,
      periodStats,
      stats: {
        today: summarizeHubPeriod(todayRows),
        week: summarizeHubPeriod(weekRows),
        month: summarizeHubPeriod(monthRows),
      },
    });
  } catch (err: any) {
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

export const searchDeskServices = async (req: Request, res: Response): Promise<void> => {
  try {
    const actor = await resolvePortalActor(req.user!.userId);
    if (!actor.user || (!actor.isManager && !actor.isVendor && !actor.user.employeeProfile)) {
      sendError(res, 'FORBIDDEN', 'Only a hub manager, provider, or expert can search desk services', 403);
      return;
    }

    const term = String(req.query.q || '').trim();
    if (term.length < 1) {
      sendSuccess(res, { services: [] });
      return;
    }

    const hubs = await assignedHubsForActor(actor);
    const requestedVendorId = String(req.query.vendorId || '').trim();
    let hubIds = hubs.map((hub) => hub.id);

    if (requestedVendorId) {
      if (!hubs.some((hub) => hub.id === requestedVendorId)) {
        sendError(res, 'FORBIDDEN', 'You can only search services for a hub you are assigned to', 403);
        return;
      }
      hubIds = [requestedVendorId];
    } else if (actor.vendorId) {
      hubIds = [actor.vendorId];
    }

    if (hubIds.length === 0) {
      sendSuccess(res, { services: [] });
      return;
    }

    // Two-step filter (Mongo-safe): name match first, then require VendorService assignment.
    const nameMatches = await prisma.service.findMany({
      where: {
        isActive: true,
        deletedAt: null,
        name: { contains: term, mode: 'insensitive' },
      },
      select: { id: true, name: true, startingPrice: true },
      take: 50,
    });
    if (nameMatches.length === 0) {
      sendSuccess(res, { services: [] });
      return;
    }

    const nameMatchIds = nameMatches.map((service) => service.id);
    const assignments = await prisma.vendorService.findMany({
      where: {
        vendorId: { in: hubIds },
        isActive: true,
        serviceId: { in: nameMatchIds },
      },
      select: { serviceId: true, customPrice: true },
    });
    const assignmentByServiceId = new Map(assignments.map((row) => [row.serviceId, row]));

    const services = nameMatches
      .filter((service) => assignmentByServiceId.has(service.id))
      .sort((a, b) => a.name.localeCompare(b.name))
      .slice(0, 20)
      .map((service) => {
        const assignment = assignmentByServiceId.get(service.id);
        const startingPrice =
          assignment?.customPrice && String(assignment.customPrice).trim() !== ''
            ? toMoney(assignment.customPrice)
            : toMoney(service.startingPrice);
        return {
          id: service.id,
          name: service.name,
          startingPrice,
          catalogStartingPrice: toMoney(service.startingPrice),
          customPrice: assignment?.customPrice ? toMoney(assignment.customPrice) : null,
        };
      });

    sendSuccess(res, { services });
  } catch (err: any) {
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

/** Free slots for one hub-enabled package before a desk booking exists. */
export const getDeskPackageSlots = async (req: Request, res: Response): Promise<void> => {
  try {
    const actor = await resolvePortalActor(req.user!.userId);
    if (!actor.user || (!actor.isManager && !actor.isSalesManager && !actor.isVendor)) {
      sendError(res, 'FORBIDDEN', 'Only a hub manager or sales manager can load desk slots', 403);
      return;
    }

    const packageId = String(req.query.packageId || '').trim();
    const date = String(req.query.date || '').trim();
    if (!packageId) {
      sendError(res, 'BAD_REQUEST', 'packageId is required', 400);
      return;
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      sendError(res, 'BAD_REQUEST', 'date must be YYYY-MM-DD', 400);
      return;
    }

    const hubs = await assignedHubsForActor(actor);
    const requestedVendorId = String(req.query.vendorId || '').trim();
    let vendorId = actor.vendorId as string | undefined;
    if (actor.isManager) {
      if (requestedVendorId) {
        if (!hubs.some((hub) => hub.id === requestedVendorId)) {
          sendError(res, 'FORBIDDEN', 'You can only load slots for a hub you are assigned to', 403);
          return;
        }
        vendorId = requestedVendorId;
      } else {
        vendorId = hubs[0]?.id;
      }
    }
    if (!vendorId) {
      sendError(res, 'HUB_NOT_ASSIGNED', 'You are not assigned to a fulfillment hub', 403);
      return;
    }

    const pkg = await prisma.servicePackage.findFirst({
      where: {
        id: packageId,
        isActive: true,
        hubPackageConfigs: { some: { vendorId, isActive: true } },
        service: {
          isActive: true,
          OR: [{ deletedAt: null }, { deletedAt: { isSet: false } }],
        },
      },
      select: {
        id: true,
        durationMinutes: true,
        duration: true,
        service: {
          select: {
            categoryId: true,
            subCategoryId: true,
            durationText: true,
          },
        },
      },
    });
    if (!pkg?.service?.categoryId) {
      sendError(res, 'SERVICE_NOT_ASSIGNED', 'That package is not enabled for this hub', 400);
      return;
    }

    const rawQty = Number(req.query.quantity);
    const qty = Number.isInteger(rawQty) && rawQty >= 1 && rawQty <= 9 ? rawQty : 1;
    const baseDurationMinutes = resolveBookingDurationMinutes({
      packageDurationMinutes: pkg.durationMinutes,
      packageDurationText: pkg.duration,
      serviceDurationText: pkg.service.durationText,
    });
    const durationMinutes = baseDurationMinutes * qty;
    const [slots, bookedWindows, schedule] = await Promise.all([
      generateAvailableSlots({
        vendorId,
        categoryId: pkg.service.categoryId,
        subCategoryId: pkg.service.subCategoryId,
        packageId: pkg.id,
        durationMinutes,
        dateYmd: date,
      }),
      listBookedSlotWindows({
        vendorId,
        categoryId: pkg.service.categoryId,
        subCategoryId: pkg.service.subCategoryId,
        packageId: pkg.id,
        dateYmd: date,
      }),
      resolveSchedule({
        vendorId,
        categoryId: pkg.service.categoryId,
        subCategoryId: pkg.service.subCategoryId,
      }),
    ]);

    const mapSlot = (s: (typeof slots)[number]) => ({
      scheduledDate: s.scheduledDate,
      scheduledStartAt: s.startAt.toISOString(),
      scheduledEndAt: s.endAt.toISOString(),
      scheduledTimeSlot: s.label,
      slotType: s.slotType,
      requiredProfessionals: s.requiredProfessionals,
      availablePros: s.availablePros,
    });

    sendSuccess(res, {
      slots: slots.map(mapSlot),
      /** Same Booked list the customer app uses — includes BOM PHONE_HUB jobs. */
      bookedSlots: bookedWindows.map(mapSlot),
      vendorId,
      packageId: pkg.id,
      durationMinutes,
      durationLabel: (pkg.duration || pkg.service.durationText || '').trim() || null,
      schedule: toScheduleApiPayload(schedule),
    });
  } catch (err: any) {
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

function resolveHubManagerPhone(order: any): string {
  const managers = order?.vendor?.managers || [];
  for (const mgr of managers) {
    const phone = String(mgr?.user?.phone || '').trim();
    if (phone) return phone;
  }
  const warehousePhone = String(order?.vendor?.warehousePhone || '').trim();
  if (warehousePhone) return warehousePhone;
  return String(order?.vendor?.user?.phone || '').trim();
}

/** Per-pro payout share on a booking (lead vs helper when split, else full expertPayout). */
function resolveProBookingPayout(
  b: {
    employeeId?: string | null;
    helperEmployeeId?: string | null;
    extraCrewEmployeeIds?: string[] | null;
    expertPayout?: string | null;
    leadPayoutAmount?: string | null;
    helperPayoutAmount?: string | null;
    crewChoice?: string | null;
  },
  empId: string
): Prisma.Decimal {
  const isHelper = Boolean(
    b.helperEmployeeId &&
      b.employeeId !== empId &&
      (b.helperEmployeeId === empId || (b.extraCrewEmployeeIds || []).includes(empId))
  );
  const hasSplit = Boolean(b.helperEmployeeId && b.helperEmployeeId !== b.employeeId);
  if (isHelper) {
    return asDecimal(b.helperPayoutAmount ?? 0);
  }
  if (hasSplit && b.leadPayoutAmount != null && (b.crewChoice === 'TEAM' || asDecimal(b.leadPayoutAmount).gt(0))) {
    return asDecimal(b.leadPayoutAmount);
  }
  return asDecimal(b.expertPayout ?? 0);
}

const MANAGER_ONGOING_STATUSES = new Set([
  'ON_THE_WAY',
  'ARRIVED',
  'IN_PROGRESS',
  'AWAITING_CUSTOMER_CONFIRMATION',
  'AWAITING_PAYMENT',
]);

function managerOngoingPins(booking: {
  status?: string | null;
  qrChallengeToken?: string | null;
  qrVerifiedAt?: Date | null;
  completionOtpToken?: string | null;
  completionOtpVerifiedAt?: Date | null;
}) {
  const status = String(booking.status || '').toUpperCase();
  if (!MANAGER_ONGOING_STATUSES.has(status)) return {};
  return {
    startOtp: customerStartOtpPayload(booking),
    completionOtp: customerCompletionOtpPayload(booking),
  };
}

async function withExtraCrew<T extends { extraCrewEmployeeIds?: string[] | null }>(orders: T[]): Promise<T[]> {
  const ids = [...new Set(orders.flatMap((o) => o.extraCrewEmployeeIds || []))];
  if (ids.length === 0) return orders;
  const rows = await prisma.employeeProfile.findMany({
    where: { id: { in: ids } },
    select: { id: true, userId: true, user: { select: { name: true, phone: true } } },
  });
  const byId = new Map(rows.map((r) => [r.id, r]));
  return orders.map((o) => {
    const extraCrew = (o.extraCrewEmployeeIds || []).map((id) => byId.get(id)).filter(Boolean);
    return extraCrew.length ? { ...o, extraCrew } : o;
  });
}

function visitCrewChoiceOf(rows: Array<{ crewChoice?: string | null }>): string | null {
  const choices = rows.map((r) => r.crewChoice).filter((c): c is string => Boolean(c));
  if (choices.includes('PENDING')) return 'PENDING';
  if (choices.includes('TEAM')) return 'TEAM';
  return choices[0] || null;
}

function sanitizeOrderForViewer(order: any, viewer: { isVendor: boolean; employeeId?: string; isManager?: boolean }) {
  if (!order) return order;
  const withoutOtp = stripStartOtp(order);
  const hubManagerPhone = resolveHubManagerPhone(order);
  const isAssigned =
    !!viewer.employeeId &&
    (order.employeeId === viewer.employeeId || order.helperEmployeeId === viewer.employeeId || (order.extraCrewEmployeeIds || []).includes(viewer.employeeId));
  const role: LocationViewerRole = viewer.isVendor || viewer.isManager
    ? 'VENDOR_OWNER'
    : isAssigned
      ? 'ASSIGNED_EXPERT'
      : 'OTHER_EXPERT';

  const exactAllowed = canSeeExactLocation(role, order.status);
  const hideCustomerContact = !viewer.isVendor && !viewer.isManager;
  const extraCrewViewer =
    !viewer.isVendor && !viewer.isManager && viewer.employeeId
      ? (order.extraCrew || []).find((m: any) => m?.id === viewer.employeeId)
      : null;
  const proShareOverride =
    !viewer.isVendor && !viewer.isManager && isAssigned && viewer.employeeId && order.helperEmployeeId
      ? {
          expertPayout: toMoney(resolveProBookingPayout(order, viewer.employeeId)),
          // Present additional crew members through the existing teammate view.
          ...(extraCrewViewer
            ? { helperEmployeeId: extraCrewViewer.id, helperEmployee: extraCrewViewer }
            : {}),
        }
      : {};

  const sanitizedCustomer = hideCustomerContact && order.customer
    ? {
        ...order.customer,
        user: order.customer.user
          ? {
              ...order.customer.user,
              phone: null,
              email: null,
            }
          : order.customer.user,
      }
    : order.customer;

  const openFieldStatuses = [
    'ON_THE_WAY',
    'ARRIVED',
    'IN_PROGRESS',
    'AWAITING_CUSTOMER_CONFIRMATION',
    'AWAITING_PAYMENT',
  ];
  const pastJobGrace =
    openFieldStatuses.includes(String(order.status || '')) &&
    order.scheduledDate &&
    isJobPastGrace({
      scheduledDate: String(order.scheduledDate),
      scheduledTimeSlot: order.scheduledTimeSlot,
      scheduledStartAt: order.scheduledStartAt ? new Date(order.scheduledStartAt) : null,
      scheduledEndAt: order.scheduledEndAt ? new Date(order.scheduledEndAt) : null,
    });
  const scheduleFlags = {
    missedStartNotifiedAt: order.missedStartNotifiedAt ?? null,
    scheduleExpiredNotifiedAt: order.scheduleExpiredNotifiedAt ?? null,
    jobOverrunNotifiedAt: order.jobOverrunNotifiedAt ?? null,
    scheduleDayExpired: order.scheduledDate
      ? isBookingScheduleDayExpired(String(order.scheduledDate))
      : false,
    pastJobGrace: Boolean(pastJobGrace),
    graceMinutes: JOB_OVERRUN_GRACE_MINUTES,
  };

  if (exactAllowed) {
    return stripStartOtp({ ...withoutOtp, ...proShareOverride, customer: sanitizedCustomer, hubManagerPhone, ...scheduleFlags });
  }

  const sanitizedAddress = order.address
    ? {
        ...order.address,
        addressLine1: order.address.city ? `Area near ${order.address.city}` : 'Service Area',
        addressLine2: null,
        landmark: null,
        latitude: approximateCoordinate(order.address.latitude),
        longitude: approximateCoordinate(order.address.longitude),
      }
    : order.address;

  return stripStartOtp({
    ...withoutOtp,
    ...proShareOverride,
    address: sanitizedAddress,
    customer: sanitizedCustomer,
    serviceLatitude: approximateCoordinate(order.serviceLatitude),
    serviceLongitude: approximateCoordinate(order.serviceLongitude),
    hubManagerPhone,
    ...scheduleFlags,
  });
}

export const getVendorOrders = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    const statusQuery = typeof req.query.status === 'string' ? req.query.status : undefined;
    const page = parseInt(String(req.query.page || '1'), 10) || 1;

    const actor = await resolvePortalActor(userId);
    const { user, isVendor, isManager, employeeId, isSalesManager } = actor;
    // Experts need every assigned booking (any scheduled date) — allow a higher page size.
    const isExpertViewer = Boolean(user?.employeeProfile && !isVendor && !isManager && !isSalesManager);
    const isHubViewer = isVendor || isManager;
    const maxLimit = isExpertViewer || isHubViewer ? 500 : 100;
    const defaultLimit = isExpertViewer ? 500 : 20;
    const limit = Math.min(
      Math.max(parseInt(String(req.query.limit || String(defaultLimit)), 10) || defaultLimit, 1),
      maxLimit
    );
    const skip = (page - 1) * limit;

    let where: any = {};
    if (isVendor || isManager) {
      let hubIds: string[];
      try {
        ({ hubIds } = await scopedHubIdsForActor(actor, readRequestedHubVendorId(req)));
      } catch (scopeErr: any) {
        sendError(res, scopeErr.code || 'FORBIDDEN', scopeErr.message, scopeErr.status || 403);
        return;
      }
      if (hubIds.length === 0) {
        sendError(res, 'HUB_NOT_ASSIGNED', 'This manager is not assigned to a local provider hub yet', 403);
        return;
      }
      where.vendorId = hubIds.length === 1 ? hubIds[0] : { in: hubIds };
    } else if (user?.employeeProfile) {
      if (isTestingWorkflowEnabled() && isSalesManager) {
        where = {
          vendorId: user.employeeProfile.vendorId,
          bookingSource: 'SALES_MANAGER',
        };
      } else {
        // All jobs assigned to this expert — no scheduledDate window.
        const assignedOr = [
          { employeeId: user.employeeProfile.id },
          { helperEmployeeId: user.employeeProfile.id },
          { extraCrewEmployeeIds: { has: user.employeeProfile.id } },
        ];
        if (!statusQuery) {
          where.AND = [
            { OR: assignedOr },
            {
              status: {
                notIn: ['CANCELLED', 'DECLINED'] as BookingStatus[],
              },
            },
          ];
        } else {
          where.OR = assignedOr;
          where.status = statusQuery as BookingStatus;
        }
      }
    } else {
      sendError(res, 'NOT_FOUND', 'Vendor or Employee profile not found', 404);
      return;
    }

    // Vendor / manager / sales-manager: optional status filter (employee handled above).
    if (statusQuery && (isVendor || isManager || (isSalesManager && isTestingWorkflowEnabled()))) {
      where.status = statusQuery as BookingStatus;
    }

    // Hub lists keep the newest window (today's jobs must never fall off a capped page), returned oldest-first.
    // ON_HOLD rows store blank scheduledDate, so scheduledDate-desc + take drops them.
    // Open jobs whose day already passed also sort behind future dates and fall off the same cap.
    let fetched;
    if (isHubViewer) {
      const windowRows = await prisma.booking.findMany({
        where,
        take: limit,
        skip,
        orderBy: [{ scheduledDate: 'desc' }, { createdAt: 'desc' }],
        include: ORDER_LIST_INCLUDE_SLIM,
      });
      let pinnedRows: typeof windowRows = [];
      if (isManager && !statusQuery && page === 1) {
        const today = ymdInBookingTz();
        pinnedRows = await prisma.booking.findMany({
          where: {
            ...where,
            OR: [
              { status: 'ON_HOLD' },
              {
                status: { in: ['PENDING', 'ACCEPTED', 'ASSIGNED'] as BookingStatus[] },
                scheduledDate: { gte: '1970-01-01', lt: today },
              },
            ],
          },
          take: 500,
          orderBy: [{ updatedAt: 'desc' }],
          include: ORDER_LIST_INCLUDE_SLIM,
        });
      }
      const byId = new Map<string, (typeof windowRows)[number]>();
      for (const row of pinnedRows) byId.set(row.id, row);
      for (const row of windowRows) {
        if (!byId.has(row.id)) byId.set(row.id, row);
      }
      fetched = Array.from(byId.values()).sort((a, b) => {
        const da = String(a.scheduledDate || '');
        const db = String(b.scheduledDate || '');
        if (da !== db) return da.localeCompare(db);
        return new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
      });
    } else {
      fetched = await prisma.booking.findMany({
        where,
        take: limit,
        skip,
        orderBy: [{ scheduledDate: 'asc' }, { createdAt: 'asc' }],
        include: ORDER_LIST_INCLUDE_SLIM,
      });
    }
    const orders = await withExtraCrew(fetched);

    const viewer = {
      isVendor,
      isManager,
      employeeId,
    };
    // List path skips payout persistence (detail/create still write). Avoids N+1 on cold start.
    const sanitizedOrders = await Promise.all(
      orders.map(async (o) => {
        const base = sanitizeOrderForViewer(o as any, viewer);
        const primaryId = (o as { visitChainPrimaryId?: string | null }).visitChainPrimaryId || null;
        const cartGroupId = (o as { cartGroupId?: string | null }).cartGroupId || null;
        type ChainRow = {
          id: string;
          addressId: string;
          employeeId: string | null;
          scheduledStartAt: Date | null;
          scheduledEndAt: Date | null;
          cartGroupIndex: number | null;
        };
        const asChainRow = (x: (typeof orders)[number]): ChainRow => ({
          id: x.id,
          addressId: x.addressId,
          employeeId: x.employeeId,
          scheduledStartAt: x.scheduledStartAt,
          scheduledEndAt: x.scheduledEndAt,
          cartGroupIndex: (x as { cartGroupIndex?: number | null }).cartGroupIndex ?? null,
        });
        // Contiguous back-to-back only (e.g. 3pm+4pm). Same cart / same day ≠ one visit.
        const siblingsByPrimary = primaryId
          ? contiguousVisitSegmentAround(
              orders
                .filter(
                  (x) =>
                    (x as { visitChainPrimaryId?: string | null }).visitChainPrimaryId === primaryId
                )
                .map(asChainRow),
              o.id
            ).map((x) => x.id)
          : [];
        const siblingsByCart =
          cartGroupId && siblingsByPrimary.length < 2
            ? contiguousVisitSegmentAround(
                orders
                  .filter((x) => (x as { cartGroupId?: string | null }).cartGroupId === cartGroupId)
                  .map(asChainRow),
                o.id
              ).map((x) => x.id)
            : [];
        const siblingsByDoorstep =
          siblingsByPrimary.length < 2 && siblingsByCart.length < 2
            ? contiguousVisitSegmentAround(
                orders
                  .filter(
                    (x) =>
                      x.customerId === o.customerId &&
                      x.addressId === o.addressId &&
                      ((x.employeeId && o.employeeId && x.employeeId === o.employeeId) ||
                        (!x.employeeId && !o.employeeId))
                  )
                  .map(asChainRow),
                o.id
              ).map((x) => x.id)
            : [];
        const siblingBookingIds =
          siblingsByPrimary.length >= 2
            ? siblingsByPrimary
            : siblingsByCart.length >= 2
              ? siblingsByCart
              : siblingsByDoorstep.length >= 2
                ? siblingsByDoorstep
                : [];
        return {
          ...base,
          payableAmount: bookingPayableAmount(base),
          ...(isManager ? managerOngoingPins(o) : {}),
          customerId: o.customerId,
          addressId: o.addressId,
          cartGroupId,
          cartGroupIndex: (o as { cartGroupIndex?: number | null }).cartGroupIndex ?? null,
          visitChainPrimaryId: primaryId,
          isVisitChain: siblingBookingIds.length >= 2,
          siblingBookingIds,
          visitCrewChoice: visitCrewChoiceOf(
            siblingBookingIds.length >= 2
              ? orders.filter((x) => siblingBookingIds.includes(x.id) && x.employeeId === o.employeeId)
              : [o]
          ),
        };
      })
    );

    sendSuccess(
      res,
      { orders: sanitizedOrders },
      200,
      {
        total: skip + orders.length,
        page,
        limit,
        totalPages: orders.length < limit ? page : page + 1,
      }
    );
  } catch (err: any) {
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

export const getVendorOrderById = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    const id = req.params.id as string;

    const actor = await resolvePortalActor(userId);
    const { user, isVendor, isManager, employeeId, isSalesManager } = actor;

    let where: any = { id };
    if (isVendor || isManager) {
      const hubIds = (await assignedHubsForActor(actor)).map((hub) => hub.id);
      if (hubIds.length === 0) {
        sendError(res, 'HUB_NOT_ASSIGNED', 'This manager is not assigned to a local provider hub yet', 403);
        return;
      }
      where.vendorId = hubIds.length === 1 ? hubIds[0] : { in: hubIds };
    } else if (user?.employeeProfile) {
      if (isTestingWorkflowEnabled() && isSalesManager) {
        where.vendorId = user.employeeProfile.vendorId;
        where.bookingSource = 'SALES_MANAGER';
      } else {
        where.OR = [
          { employeeId: user.employeeProfile.id },
          { helperEmployeeId: user.employeeProfile.id },
          { extraCrewEmployeeIds: { has: user.employeeProfile.id } },
          { vendorId: user.employeeProfile.vendorId },
        ];
      }
    } else {
      sendError(res, 'NOT_FOUND', 'Vendor or Employee profile not found', 404);
      return;
    }

    const order = await prisma.booking.findFirst({
      where,
      include: ORDER_LIST_INCLUDE,
    });

    if (!order) {
      sendError(res, 'NOT_FOUND', 'Order not found', 404);
      return;
    }

    const { ensureExpertPayoutPersisted } = await import('../services/vendor-expert-share.service');
    const { ensureExpertIncentivePersisted } = await import('../services/expert-incentive.service');
    // BOM/Partner detail must follow Account expert-share % (not a stale full-fare payout).
    const forcePayoutSync = Boolean(isManager || isVendor);
    let orderWithPayout = await ensureExpertPayoutPersisted(order, {
      forceSync: forcePayoutSync,
    });
    orderWithPayout = await ensureExpertIncentivePersisted(orderWithPayout, {
      forceSync: forcePayoutSync,
    });

    const viewer = {
      isVendor,
      isManager,
      employeeId,
    };
    const { loadVisitChain, visitChainDto, sumChainAmount } = await import('../services/booking-visit-chain');
    let chain = await loadVisitChain(order.id);

    // Visit chains: reconcile every sibling so detail total matches Account % routing.
    if (forcePayoutSync && chain.length >= 2) {
      chain = await Promise.all(
        chain.map(async (sibling) => {
          let synced = await ensureExpertPayoutPersisted(sibling, { forceSync: true });
          synced = await ensureExpertIncentivePersisted(synced, { forceSync: true });
          return {
            ...sibling,
            expertPayout:
              synced.expertPayout != null ? String(synced.expertPayout) : sibling.expertPayout,
            expertIncentive:
              synced.expertIncentive != null
                ? String(synced.expertIncentive)
                : sibling.expertIncentive ?? null,
          };
        })
      );
      const primarySynced = chain.find((c) => c.id === order.id) || chain[0];
      if (primarySynced) {
        orderWithPayout = {
          ...orderWithPayout,
          expertPayout: primarySynced.expertPayout ?? orderWithPayout.expertPayout,
          expertIncentive:
            primarySynced.expertIncentive ?? (orderWithPayout as any).expertIncentive ?? null,
        };
      }
    }

    let visitChainExpertPayout =
      chain.length >= 2
        ? toMoney(sumMoney(chain.map((c) => c.expertPayout ?? 0)))
        : null;
    if (chain.length >= 2 && !isVendor && !isManager && employeeId && chain.some((c) => c.crewChoice === 'TEAM')) {
      const shareRows = await prisma.booking.findMany({
        where: { id: { in: chain.map((c) => c.id) } },
        select: {
          employeeId: true, helperEmployeeId: true, extraCrewEmployeeIds: true, crewChoice: true,
          expertPayout: true, leadPayoutAmount: true, helperPayoutAmount: true,
        },
      });
      visitChainExpertPayout = toMoney(sumMoney(
        shareRows
          .filter((r) => r.employeeId === employeeId || r.helperEmployeeId === employeeId || (r.extraCrewEmployeeIds || []).includes(employeeId))
          .map((r) => resolveProBookingPayout(r, employeeId))
      ));
    }
    const visitChainExpertIncentive =
      chain.length >= 2
        ? toMoney(sumMoney(chain.map((c) => (c as any).expertIncentive ?? 0)))
        : null;

    let visitCrewRows: Array<{ id: string; crewChoice?: string | null }> =
      chain.length >= 2 ? chain.filter((c) => c.employeeId === order.employeeId) : [order];
    if (
      chain.length < 2 &&
      order.employeeId &&
      (['ASSIGNED', 'ACCEPTED'].includes(order.status) ||
        ((viewer.isVendor || viewer.isManager) && !['CANCELLED', 'DECLINED'].includes(order.status)))
    ) {
      const sameDoor = await prisma.booking.findMany({
        where: {
          customerId: order.customerId,
          addressId: order.addressId,
          scheduledDate: order.scheduledDate,
          employeeId: order.employeeId,
          status: { notIn: ['CANCELLED', 'DECLINED'] },
        },
        select: {
          id: true, addressId: true, employeeId: true, scheduledStartAt: true,
          scheduledEndAt: true, cartGroupIndex: true, crewChoice: true,
        },
      });
      visitCrewRows = contiguousVisitSegmentAround(sameDoor, order.id);
    }
    const visitCrewChoice = visitCrewChoiceOf(visitCrewRows);
    let visitCrew: { teammates: string[]; leadShare: string; teammateShare: string } | null = null;
    const teamIds = visitCrewRows.filter((r) => r.crewChoice === 'TEAM').map((r) => r.id);
    if (teamIds.length > 0 && (viewer.isVendor || viewer.isManager)) {
      const teamRows = await prisma.booking.findMany({
        where: { id: { in: teamIds } },
        select: { helperEmployeeId: true, extraCrewEmployeeIds: true, leadPayoutAmount: true, helperPayoutAmount: true },
      });
      const memberIds = [...new Set(teamRows.flatMap((r) => [r.helperEmployeeId, ...(r.extraCrewEmployeeIds || [])]))]
        .filter((m): m is string => Boolean(m));
      const members = await prisma.employeeProfile.findMany({
        where: { id: { in: memberIds } },
        select: { id: true, user: { select: { name: true } } },
      });
      const nameById = new Map(members.map((m) => [m.id, m.user?.name || 'Professional']));
      visitCrew = {
        teammates: memberIds.map((m) => nameById.get(m) || 'Professional'),
        leadShare: toMoney(sumMoney(teamRows.map((r) => r.leadPayoutAmount ?? 0))),
        teammateShare: toMoney(sumMoney(teamRows.map((r) => r.helperPayoutAmount ?? 0))),
      };
    }
    const [orderWithCrew] = await withExtraCrew([orderWithPayout as any]);
    const sanitizedOrder = sanitizeOrderForViewer(orderWithCrew, viewer);

    // BOM / hub partner: ensure PINs exist so detail always shows start / completion codes.
    let managerPins: {
      startOtp: string | null;
      completionOtp: string | null;
      pinType: 'START' | 'COMPLETION' | null;
    } = { startOtp: null, completionOtp: null, pinType: null };
    if (isManager || isVendor) {
      const pinPrimary = chain[0] || order;
      const pinTerminal = ['COMPLETED', 'CANCELLED', 'DECLINED'].includes(order.status);
      let startOtp: string | null = null;
      let completionOtp: string | null = null;
      // Same issue path as the customer app: reuse the unused PIN until it is used,
      // so BOM never shows a stale code that the expert's verify call would reject.
      if (!pinTerminal) {
        try {
          const { issueStartOtp, issueCompletionOtp } = await import('../services/execution.service');
          if (!pinPrimary.qrVerifiedAt && !order.qrVerifiedAt) {
            startOtp = await issueStartOtp(order.id, false);
          } else if (!pinPrimary.completionOtpVerifiedAt && !order.completionOtpVerifiedAt) {
            completionOtp = await issueCompletionOtp(order.id, false);
          }
          chain = await loadVisitChain(order.id);
        } catch {
          const refreshed = chain[0] || pinPrimary;
          startOtp = customerStartOtpPayload(refreshed);
          completionOtp = customerCompletionOtpPayload(refreshed);
        }
      }
      managerPins = {
        startOtp,
        completionOtp,
        pinType: startOtp ? ('START' as const) : completionOtp ? ('COMPLETION' as const) : null,
      };
    }

    const { attachPackageChangeFields } = await import('../services/booking-package-change.service');
    const orderWithPackages = await attachPackageChangeFields(order.id, {
      ...sanitizedOrder,
      ...visitChainDto(chain),
      visitChainTotalAmount: chain.length >= 2 ? sumChainAmount(chain) : bookingPayableAmount(sanitizedOrder),
      payableAmount: bookingPayableAmount(sanitizedOrder),
      visitChainExpertPayout,
      visitChainExpertIncentive,
      visitCrewChoice,
      visitCrew,
      ...managerPins,
      expertSharePercent: orderWithPayout.expertSharePercent ?? null,
      expertShareInheritedFrom: orderWithPayout.expertShareInheritedFrom ?? null,
      incentiveQualified: (orderWithPayout as any).incentiveQualified ?? null,
      canReviewCustomer:
        chain.length > 0 &&
        chain.every((row) => row.status === 'COMPLETED') &&
        chain.every((row) => row.paymentStatus === 'PAID' || Boolean(row.cashCollectedAt)) &&
        !chain.some((row) => Boolean(row.proCustomerReviewedAt)) &&
        Boolean(employeeId) &&
        (order.employeeId === employeeId || order.helperEmployeeId === employeeId || (order.extraCrewEmployeeIds || []).includes(employeeId as string)),
    });

    sendSuccess(res, { order: orderWithPackages }, 200);
  } catch (err: any) {
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

export const proposePackageChangeSchema = z.object({
  mode: z.enum(['REPLACE', 'ADD']),
  packageIds: z.array(z.string().uuid()).min(1).max(8),
});

export const getOrderPackageOptions = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    const id = req.params.id as string;
    const actor = await resolvePortalActor(userId);
    if (!actor.employeeId && !actor.isManager && !actor.isVendor) {
      sendError(res, 'FORBIDDEN', 'Only hub staff can list package options', 403);
      return;
    }
    const booking = await prisma.booking.findFirst({
      where: {
        id,
        ...(actor.employeeId
          ? {
              OR: [
                { employeeId: actor.employeeId },
                { helperEmployeeId: actor.employeeId },
                { extraCrewEmployeeIds: { has: actor.employeeId } },
                ...(actor.vendorId ? [{ vendorId: actor.vendorId }] : []),
              ],
            }
          : actor.vendorId
            ? { vendorId: actor.vendorId }
            : {}),
      },
      select: { id: true },
    });
    if (!booking) {
      sendError(res, 'NOT_FOUND', 'Order not found', 404);
      return;
    }
    const { listPackageOptionsForBooking } = await import('../services/booking-package-change.service');
    const packages = await listPackageOptionsForBooking(id);
    sendSuccess(res, { packages }, 200);
  } catch (err: any) {
    sendError(res, err.code || 'INTERNAL_SERVER_ERROR', err.message, err.status || 500);
  }
};

export const proposeOrderPackageChange = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    const id = req.params.id as string;
    const { mode, packageIds } = req.body as { mode: 'REPLACE' | 'ADD'; packageIds: string[] };
    const actor = await resolvePortalActor(userId);
    if (!actor.employeeId || actor.isSalesManager) {
      sendError(res, 'FORBIDDEN', 'Only the assigned service professional can propose a package change', 403);
      return;
    }
    const { proposePackageChange } = await import('../services/booking-package-change.service');
    const result = await proposePackageChange({
      bookingId: id,
      actorUserId: userId,
      employeeId: actor.employeeId,
      mode,
      packageIds,
    });
    sendSuccess(res, result, 200);
  } catch (err: any) {
    sendError(res, err.code || 'INTERNAL_SERVER_ERROR', err.message, err.status || 500);
  }
};

export const updateOrderStatus = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    const id = req.params.id as string;
    const { status, note, etaMinutes, helperEmployeeId, helperPayoutAmount, leadPayoutAmount, latitude, longitude } =
      req.body;

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        role: true,
        name: true,
        vendorProfile: { select: { id: true } },
        employeeProfile: { select: { id: true, vendorId: true, expertKind: true } },
      },
    });

    let booking;
    if (user?.vendorProfile) {
      booking = await prisma.booking.findFirst({
        where: { id, vendorId: user.vendorProfile.id },
      });
    } else if (user?.employeeProfile) {
      booking = await prisma.booking.findFirst({
        where: {
          id,
          OR: [
            { employeeId: user.employeeProfile.id },
            { vendorId: user.employeeProfile.vendorId },
          ],
        },
      });
    }

    if (!booking) {
      sendError(res, 'NOT_FOUND', 'Order not found or unauthorized', 404);
      return;
    }

    if (user?.employeeProfile) {
      if (isTestingWorkflowEnabled() && user.employeeProfile.expertKind === 'SALES_MANAGER') {
        sendError(res, 'FORBIDDEN', 'Sales Managers cannot accept or complete service jobs', 403);
        return;
      }
      if (status === 'COMPLETED' || status === 'AWAITING_CUSTOMER_CONFIRMATION') {
        sendError(res, 'INVALID_TRANSITION', 'Swipe to complete and upload at least 4 photographs', 400);
        return;
      }
      if (status === 'IN_PROGRESS') {
        // All sources (including desk SALES_MANAGER / PHONE_HUB) must verify start PIN
        // then upload before photos — beginWorkAfterBeforePhotos runs from the photo upload path.
        sendError(
          res,
          'INVALID_TRANSITION',
          'Verify the start OTP, then upload 4 before photographs to begin work',
          400
        );
        return;
      }
      if (status === 'ACCEPTED') {
        await acceptAssignment(
          userId,
          id,
          etaMinutes,
          helperEmployeeId
            ? {
                helperEmployeeId,
                helperPayoutAmount: helperPayoutAmount ?? 0,
                leadPayoutAmount,
              }
            : null
        );
        const order = await prisma.booking.findUnique({
          where: { id },
          include: ORDER_LIST_INCLUDE,
        });
        sendSuccess(res, { order }, 200);
        return;
      }
      if (status === 'REJECTED' || status === 'DECLINED') {
        await rejectAssignment(userId, id, note);
        const order = await prisma.booking.findUnique({
          where: { id },
          include: ORDER_LIST_INCLUDE,
        });
        sendSuccess(res, { order }, 200);
        return;
      }
      if (status === 'ON_THE_WAY' || status === 'ARRIVED') {
        const { assertCrewReadyForJourney } = await import('../services/crew.team');
        await assertCrewReadyForJourney(id, userId);
        await advanceTravelStatus(userId, id, status, { latitude, longitude });
        // Mirror journey status across same-pro back-to-back visit chain.
        try {
          const { loadVisitChain } = await import('../services/booking-visit-chain');
          const chain = await loadVisitChain(id);
          if (chain.length >= 2) {
            for (const sibling of chain) {
              if (sibling.id === id) continue;
              if (sibling.status === status) continue;
              if (
                (status === 'ON_THE_WAY' && ['ASSIGNED', 'ACCEPTED', 'PENDING'].includes(sibling.status)) ||
                (status === 'ARRIVED' && ['ON_THE_WAY', 'ASSIGNED', 'ACCEPTED'].includes(sibling.status))
              ) {
                try {
                  await advanceTravelStatus(userId, sibling.id, status, { latitude, longitude });
                } catch {
                  // Sibling may already be ahead; ignore.
                }
              }
            }
          }
        } catch {
          // Non-fatal — primary travel update already succeeded.
        }
        const order = await prisma.booking.findUnique({
          where: { id },
          include: ORDER_LIST_INCLUDE,
        });
        sendSuccess(res, { order }, 200);
        return;
      }
    }

    const updated = await prisma.$transaction(async (tx) => {
      const current = await tx.booking.findUnique({
        where: { id },
        include: ORDER_LIST_INCLUDE,
      });
      if (!current) throw new Error('Order not found');

      if (
        user?.employeeProfile &&
        status === 'ACCEPTED' &&
        current.status === 'ACCEPTED' &&
        current.employeeId &&
        current.employeeId !== user.employeeProfile.id
      ) {
        throw new Error(`This order was already accepted by ${current.employee?.user?.name || 'another technician'}.`);
      }

      const updateData: any = {
        status: status as BookingStatus,
        statusHistory: {
          create: {
            oldStatus: current.status,
            newStatus: status as BookingStatus,
            changedBy: userId,
            changedByRole: (user?.role as any) || 'VENDOR',
            reason: note || (status === 'ACCEPTED' && user?.employeeProfile ? `Order accepted by ${user.name}` : `Status updated to ${status}`),
          },
        },
      };

      if (user?.employeeProfile && (status === 'ACCEPTED' || status === 'IN_PROGRESS' || status === 'ON_THE_WAY')) {
        updateData.employeeId = user.employeeProfile.id;
      }

      const b = await tx.booking.update({
        where: { id },
        data: updateData,
        include: ORDER_LIST_INCLUDE,
      });

      // If employee accepted the order, notify Vendor & Customer
      if (status === 'ACCEPTED' && user?.employeeProfile) {
        if (current.vendor?.userId) {
          await tx.notification.create({
            data: {
              title: `Job Accepted #${b.bookingNumber}`,
              message: `Expert ${user.name} has accepted order #${b.bookingNumber} (${current.service.name}).`,
              target: 'SPECIFIC_USER',
              targetUserId: current.vendor.userId,
            },
          });
        }
        if (current.customer?.userId) {
          await tx.notification.create({
            data: {
              title: `Service Confirmed #${b.bookingNumber}`,
              message: `Expert ${user.name} has accepted your booking for ${current.service.name}.`,
              target: 'SPECIFIC_USER',
              targetUserId: current.customer.userId,
            },
          });
        }
      }

      if (status === 'COMPLETED' && (b.employeeId || current.employeeId)) {
        await tx.employeeProfile.update({
          where: { id: (b.employeeId || current.employeeId)! },
          data: {
            completedJobs: { increment: 1 },
          },
        });
      }

      return b;
    }, { maxWait: 10000, timeout: 20000 });

    if (['AWAITING_CUSTOMER_CONFIRMATION', 'AWAITING_PAYMENT', 'COMPLETED', 'CANCELLED'].includes(status)) {
      void onEmployeeLeftActiveFieldJob(updated.employeeId);
      void onEmployeeLeftActiveFieldJob(updated.helperEmployeeId);
      for (const extraId of updated.extraCrewEmployeeIds || []) void onEmployeeLeftActiveFieldJob(extraId);
    }
    void emitBookingRefresh(id);
    sendSuccess(res, { order: updated }, 200);
  } catch (err: any) {
    if (err instanceof DispatchError) {
      sendError(res, err.code, err.message, err.httpStatus);
      return;
    }
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

export const verifyOrderOtp = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    const id = req.params.id as string;
    const token = req.body.otp || req.body.startOtp || req.body.token || req.body.qrToken;
    await verifyStartOtpForExpert(userId, id, token);
    const updated = await prisma.booking.findUnique({
      where: { id },
      include: ORDER_LIST_INCLUDE,
    });
    sendSuccess(
      res,
      {
        order: updated ? stripStartOtp(updated) : updated,
        message: 'OTP verified. Upload at least 4 before photographs to start work.',
        pinVerified: true,
        requiresBeforePhotos: true,
        requiredBeforePhotos: MIN_BEFORE_PHOTOS,
        beforePhotoCount: countValidBeforePhotos(updated?.beforePhotoUrls),
      },
      200
    );
  } catch (err: any) {
    if (err instanceof DispatchError) {
      sendError(res, err.code, err.message, err.httpStatus);
      return;
    }
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

/** @deprecated alias — QR start verification was replaced with a 4-digit OTP. */
export const verifyOrderQr = verifyOrderOtp;

export const uploadOrderBeforePhotos = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    const id = req.params.id as string;
    const payloads: string[] = [];
    if (typeof req.body?.image === 'string') payloads.push(req.body.image);
    if (Array.isArray(req.body?.images)) payloads.push(...req.body.images.filter((v: unknown) => typeof v === 'string'));

    if (payloads.length === 0) {
      sendError(res, 'BAD_REQUEST', 'At least one before photograph is required', 400);
      return;
    }

    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: { employeeProfile: true },
    });
    if (!user?.employeeProfile) {
      sendError(res, 'FORBIDDEN', 'Only the assigned Service Professional can upload before photographs', 403);
      return;
    }
    if (isTestingWorkflowEnabled() && user.employeeProfile.expertKind === 'SALES_MANAGER') {
      sendError(res, 'FORBIDDEN', 'Sales Managers cannot upload service before photographs', 403);
      return;
    }

    const booking = await prisma.booking.findFirst({
      where: { id, employeeId: user.employeeProfile.id },
    });
    if (!booking) {
      sendError(res, 'NOT_FOUND', 'Order not found or not assigned to you', 404);
      return;
    }
    if (!(BEFORE_PHOTO_ELIGIBLE_STATUSES as readonly string[]).includes(booking.status)) {
      sendError(
        res,
        'BAD_REQUEST',
        `Cannot upload before photographs while the job is ${booking.status}. Mark arrived and verify the start PIN first.`,
        400
      );
      return;
    }

    if (!booking.qrVerifiedAt) {
      sendError(res, 'BAD_REQUEST', 'Verify the customer start PIN before uploading before photographs', 400);
      return;
    }

    const hosted: string[] = [];
    for (const payload of payloads) {
      if (estimatePayloadBytes(payload) > MAX_DOCUMENT_BYTES) {
        sendError(res, 'PAYLOAD_TOO_LARGE', 'Each photograph must be 500MB or smaller', 413);
        return;
      }
      const url = await resolveHostedUrl(payload, 'servfex/before');
      if (url) hosted.push(url);
    }
    if (hosted.length === 0) {
      sendError(res, 'IMAGE_UPLOAD_FAILED', 'Photographs could not be hosted. Retry the upload.', 400);
      return;
    }

    const merged = uniqueHostedImageUrls([...(booking.beforePhotoUrls || []), ...hosted]);
    const updated = await prisma.booking.update({
      where: { id },
      data: { beforePhotoUrls: merged },
      select: {
        id: true,
        status: true,
        beforePhotoUrls: true,
      },
    });
    await prisma.bookingPhoto.createMany({
      data: hosted.map((url) => ({
        bookingId: id,
        employeeId: user.employeeProfile!.id,
        url,
        category: 'BEFORE' as const,
      })),
    });

    let workStarted = false;
    let orderStatus = updated.status;
    if (hasRequiredBeforePhotos(updated.beforePhotoUrls) && updated.status === 'ARRIVED') {
      try {
        const started = await beginWorkAfterBeforePhotos(userId, id);
        workStarted = true;
        orderStatus = started.status;
      } catch (err: any) {
        if (!(err instanceof DispatchError && err.code === 'PHOTOS_REQUIRED')) {
          throw err;
        }
      }
    }

    void emitBookingRefresh(id, { reason: workStarted ? 'SERVICE_STARTED' : 'BEFORE_PHOTOS_UPLOADED' });

    sendSuccess(
      res,
      {
        orderId: updated.id,
        photoUrls: updated.beforePhotoUrls,
        count: countValidBeforePhotos(updated.beforePhotoUrls),
        required: MIN_BEFORE_PHOTOS,
        readyToStart: hasRequiredBeforePhotos(updated.beforePhotoUrls),
        workStarted,
        status: orderStatus,
      },
      200
    );
  } catch (err: any) {
    if (err instanceof DispatchError) {
      sendError(res, err.code, err.message, err.httpStatus);
      return;
    }
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

export const uploadOrderCompletionPhotos = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    const id = req.params.id as string;
    const payloads: string[] = [];
    if (typeof req.body?.image === 'string') payloads.push(req.body.image);
    if (Array.isArray(req.body?.images)) payloads.push(...req.body.images.filter((v: unknown) => typeof v === 'string'));

    if (payloads.length === 0) {
      sendError(res, 'BAD_REQUEST', 'At least one image is required', 400);
      return;
    }

    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: { employeeProfile: true },
    });
    if (!user?.employeeProfile) {
      sendError(res, 'FORBIDDEN', 'Only the assigned Service Professional can upload completion photographs', 403);
      return;
    }
    if (isTestingWorkflowEnabled() && user.employeeProfile.expertKind === 'SALES_MANAGER') {
      sendError(res, 'FORBIDDEN', 'Sales Managers cannot upload service completion photographs', 403);
      return;
    }

    const booking = await prisma.booking.findFirst({
      where: { id, employeeId: user.employeeProfile.id },
    });
    if (!booking) {
      sendError(res, 'NOT_FOUND', 'Order not found or not assigned to you', 404);
      return;
    }
    if (!(COMPLETABLE_JOB_STATUSES as readonly string[]).includes(booking.status)) {
      sendError(res, 'BAD_REQUEST', `Cannot upload completion photographs while the job is ${booking.status}`, 400);
      return;
    }

    const hosted: string[] = [];
    for (const payload of payloads) {
      if (estimatePayloadBytes(payload) > MAX_DOCUMENT_BYTES) {
        sendError(res, 'PAYLOAD_TOO_LARGE', 'Each photograph must be 500MB or smaller', 413);
        return;
      }
      const url = await resolveHostedUrl(payload, 'servfex/completions');
      if (url) hosted.push(url);
    }
    if (hosted.length === 0) {
      sendError(res, 'IMAGE_UPLOAD_FAILED', 'Photographs could not be hosted. Retry the upload.', 400);
      return;
    }

    const merged = uniqueHostedImageUrls([...(booking.completionPhotoUrls || []), ...hosted]);
    const updated = await prisma.booking.update({
      where: { id },
      data: { completionPhotoUrls: merged },
      select: {
        id: true,
        status: true,
        completionPhotoUrls: true,
      },
    });
    await prisma.bookingPhoto.createMany({
      data: hosted.map((url) => ({
        bookingId: id,
        employeeId: user.employeeProfile!.id,
        url,
        category: 'COMPLETION' as const,
      })),
    });
    void emitBookingRefresh(id, { reason: 'PHOTOS_UPLOADED' });

    sendSuccess(res, {
      orderId: updated.id,
      photoUrls: updated.completionPhotoUrls,
      count: countValidCompletionPhotos(updated.completionPhotoUrls),
      required: MIN_COMPLETION_PHOTOS,
      readyToComplete: hasRequiredCompletionPhotos(updated.completionPhotoUrls),
    }, 200);
  } catch (err: any) {
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

export const uploadOrderPaymentProof = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    const id = req.params.id as string;
    const image = typeof req.body?.image === 'string' ? req.body.image.trim() : '';
    if (!image) {
      sendError(res, 'BAD_REQUEST', 'A payment proof image is required', 400);
      return;
    }

    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: { employeeProfile: true },
    });
    if (!user?.employeeProfile) {
      sendError(res, 'FORBIDDEN', 'Only the assigned Service Professional can upload payment proof', 403);
      return;
    }

    const booking = await prisma.booking.findFirst({
      where: { id, employeeId: user.employeeProfile.id },
    });
    if (!booking) {
      sendError(res, 'NOT_FOUND', 'Order not found or not assigned to you', 404);
      return;
    }
    if (!(COMPLETABLE_JOB_STATUSES as readonly string[]).includes(booking.status)) {
      sendError(res, 'BAD_REQUEST', `Cannot upload payment proof while the job is ${booking.status}`, 400);
      return;
    }
    if (estimatePayloadBytes(image) > MAX_DOCUMENT_BYTES) {
      sendError(res, 'PAYLOAD_TOO_LARGE', 'Payment proof must be 500MB or smaller', 413);
      return;
    }

    const url = await resolveHostedUrl(image, 'servfex/payment-proof');
    if (!url) {
      sendError(res, 'IMAGE_UPLOAD_FAILED', 'Payment proof could not be hosted. Retry the upload.', 400);
      return;
    }

    const { loadVisitChain } = await import('../services/booking-visit-chain');
    const visitChain = await loadVisitChain(id);
    const chainIds = visitChain.length >= 2 ? visitChain.map((member) => member.id) : [id];
    await prisma.booking.updateMany({
      where: { id: { in: chainIds } },
      data: { paymentProofUrl: url },
    });

    sendSuccess(res, { orderId: id, paymentProofUrl: url }, 200);
  } catch (err: any) {
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

export const completeOrder = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    const id = req.params.id as string;
    const { note, completionNotes, completionOtp, completionPin, otp } = req.body || {};
    const completionReason = note || completionNotes;
    const completionPinRaw = completionOtp || completionPin || otp;

    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: { vendorProfile: true, employeeProfile: true },
    });

    if (isTestingWorkflowEnabled() && user?.employeeProfile?.expertKind === 'SALES_MANAGER') {
      sendError(res, 'FORBIDDEN', 'Sales Managers cannot complete service jobs', 403);
      return;
    }

    let booking;
    if (user?.vendorProfile && !isTestingWorkflowEnabled()) {
      booking = await prisma.booking.findFirst({
        where: { id, vendorId: user.vendorProfile.id },
      });
    } else if (user?.employeeProfile) {
      booking = await prisma.booking.findFirst({
        where: { id, employeeId: user.employeeProfile.id },
      });
    }

    if (!booking) {
      sendError(res, 'NOT_FOUND', 'Order not found or unauthorized', 404);
      return;
    }

    if (
      booking.status === 'AWAITING_CUSTOMER_CONFIRMATION' ||
      booking.status === 'AWAITING_PAYMENT' ||
      booking.status === 'COMPLETED'
    ) {
      sendSuccess(res, {
        order: booking,
        message: 'Completion already submitted.',
        alreadyCompleted: true,
      }, 200);
      return;
    }

    if (!(COMPLETABLE_JOB_STATUSES as readonly string[]).includes(booking.status)) {
      sendError(res, 'BAD_REQUEST', `Cannot complete order in ${booking.status} status.`, 400);
      return;
    }

    if (booking.status !== 'IN_PROGRESS') {
      sendError(res, 'BAD_REQUEST', `Cannot complete order in ${booking.status} status. Job must be IN_PROGRESS.`, 400);
      return;
    }
    if (!booking.qrVerifiedAt) {
      sendError(res, 'BAD_REQUEST', 'Cannot complete order without verified start OTP', 400);
      return;
    }

    const deskManaged =
      booking.bookingSource === 'SALES_MANAGER' || booking.bookingSource === 'PHONE_HUB';

    const {
      assertChainBeforePhotosReady,
      assertChainCompletionPhotosReady,
      loadVisitChain,
    } = await import('../services/booking-visit-chain');
    const visitChain = await loadVisitChain(id);
    const chainIds = visitChain.length >= 2 ? visitChain.map((c) => c.id) : [id];

    // All jobs (including desk) require the customer's completion PIN (app or BOM fallback).
    try {
      const { assertCompletionOtpForExpert } = await import('../services/execution.service');
      await assertCompletionOtpForExpert(userId, id, completionPinRaw);
    } catch (pinErr: any) {
      const code = pinErr?.code || 'INVALID_OTP';
      const status = pinErr?.httpStatus || 400;
      sendError(res, code, pinErr?.message || 'Invalid completion PIN', status);
      return;
    }

    try {
      assertChainBeforePhotosReady(visitChain);
      assertChainCompletionPhotosReady(visitChain);
    } catch (photoErr: any) {
      sendError(
        res,
        photoErr?.code || 'COMPLETION_PHOTOS_REQUIRED',
        photoErr?.message ||
          `Upload at least ${MIN_COMPLETION_PHOTOS} completion photographs before finishing this job.`,
        photoErr?.httpStatus || 400
      );
      return;
    }

    const doneStatuses = new Set(['AWAITING_CUSTOMER_CONFIRMATION', 'AWAITING_PAYMENT', 'COMPLETED']);
    const finishVisit = async (db: Prisma.TransactionClient) => {
      const members = await db.booking.findMany({ where: { id: { in: chainIds } } });
      if (members.length === 0) throw Object.assign(new Error('Order not found'), { code: 'NOT_FOUND' });
      for (const current of members) {
        if (doneStatuses.has(current.status)) continue;
        if (!(COMPLETABLE_JOB_STATUSES as readonly string[]).includes(current.status)) {
          throw Object.assign(new Error(`Cannot complete order in ${current.status} status.`), { code: 'BAD_REQUEST' });
        }
        if (current.status !== 'IN_PROGRESS' && chainIds.length === 1) {
          throw Object.assign(new Error(`Cannot complete order in ${current.status} status.`), { code: 'BAD_REQUEST' });
        }
        // Visit chain: later packages may still be ARRIVED after before photos for package 1 only —
        // require every member IN_PROGRESS before shared close.
        if (chainIds.length > 1 && current.status !== 'IN_PROGRESS') {
          throw Object.assign(
            new Error(
              `Complete before photos and start work on #${current.bookingNumber} before closing this visit.`
            ),
            { code: 'BAD_REQUEST' }
          );
        }
        if (!current.qrVerifiedAt) {
          throw Object.assign(new Error('Cannot complete order without verified start OTP'), { code: 'BAD_REQUEST' });
        }
        if (!hasRequiredCompletionPhotos(current.completionPhotoUrls)) {
          throw Object.assign(
            new Error(
              `Upload at least ${MIN_COMPLETION_PHOTOS} completion photographs for #${current.bookingNumber} before finishing.`
            ),
            { code: 'COMPLETION_PHOTOS_REQUIRED' }
          );
        }
      }

      // Completion PIN is the customer's authorization — mark COMPLETED instantly (no approval gate).
      const nextStatus: BookingStatus = 'COMPLETED';
      const now = new Date();
      let flippedCount = 0;
      for (const current of members) {
        if (doneStatuses.has(current.status)) continue;
        const flipped = await db.booking.updateMany({
          where: {
            id: current.id,
            status: { in: [...COMPLETABLE_JOB_STATUSES] as BookingStatus[] },
          },
          data: {
            status: nextStatus,
            completionRequestedAt: now,
            customerConfirmedAt: now,
            ...(deskManaged
              ? {
                  paymentStatus: 'PAID',
                  qrVerifiedAt: current.qrVerifiedAt || now,
                }
              : {}),
          },
        });
        if (flipped.count !== 1) {
          const fresh = await db.booking.findUnique({
            where: { id: current.id },
            select: { status: true },
          });
          if (fresh && doneStatuses.has(fresh.status)) continue;
          throw Object.assign(new Error('Completion changed while submitting. Please refresh.'), {
            code: 'ASSIGNMENT_CONFLICT',
          });
        }
        flippedCount += 1;
        await db.bookingStatusHistory.create({
          data: {
            bookingId: current.id,
            oldStatus: current.status,
            newStatus: nextStatus,
            changedBy: userId,
            changedByRole: (user?.role as any) || 'EMPLOYEE',
            reason:
              completionReason ||
              (deskManaged
                ? 'Working Professional completed desk-assigned job and confirmed on-site UPI collection.'
                : chainIds.length > 1
                  ? 'Technician completed visit-chain services with customer completion PIN.'
                  : 'Technician completed service delivery with customer completion PIN.'),
          },
        });
      }
      if (booking.employeeId && flippedCount > 0) {
        await db.employeeProfile.update({
          where: { id: booking.employeeId },
          data: { completedJobs: { increment: flippedCount } },
        });
      }
    };

    const chainFullyCompleted = async () => {
      const rows = await prisma.booking.findMany({
        where: { id: { in: chainIds } },
        select: { status: true },
      });
      return rows.length === chainIds.length && rows.every((row) => doneStatuses.has(row.status));
    };

    try {
      try {
        await prisma.$transaction((tx) => finishVisit(tx), { maxWait: 8_000, timeout: 12_000 });
      } catch (txErr: any) {
        const timedOut =
          txErr?.code === 'P2028' ||
          txErr?.code === 'P2034' ||
          /transaction/i.test(String(txErr?.message || ''));
        if (!timedOut) throw txErr;
        if (!(await chainFullyCompleted())) {
          await finishVisit(prisma as unknown as Prisma.TransactionClient);
        }
      }
    } catch (err: any) {
      if (err.code === 'COMPLETION_PHOTOS_REQUIRED' || err.code === 'BAD_REQUEST' || err.code === 'ASSIGNMENT_CONFLICT' || err.code === 'NOT_FOUND') {
        sendError(res, err.code, err.message, err.code === 'ASSIGNMENT_CONFLICT' ? 409 : err.code === 'NOT_FOUND' ? 404 : 400);
        return;
      }
      if (await chainFullyCompleted()) {
        // A timed-out write can still land. Treat a finished visit as success.
      } else if (err.code === 'P2028' || err.code === 'P2034' || /transaction/i.test(String(err.message || ''))) {
        sendError(res, 'TIMEOUT', 'Photos are saved. Job completion timed out — tap Finish again.', 503);
        return;
      } else {
        sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
        return;
      }
    }

    const updated = await prisma.booking.findUnique({
      where: { id },
      include: {
        customer: { include: { user: { select: SAFE_USER_SELECT } } },
        service: { select: { id: true, name: true } },
        address: true,
        employee: { include: { user: { select: { name: true, phone: true } } } },
      },
    });

    await setLocationSharing(id, false);
    void onEmployeeLeftActiveFieldJob(updated?.employeeId);
    void onEmployeeLeftActiveFieldJob(updated?.helperEmployeeId);
    for (const extraId of updated?.extraCrewEmployeeIds || []) void onEmployeeLeftActiveFieldJob(extraId);
    const paidMembers = await prisma.booking.findMany({
      where: { id: { in: chainIds }, OR: [{ paymentStatus: 'PAID' }, { cashCollectedAt: { not: null } }] },
      select: { id: true },
    });
    for (const member of paidMembers) {
      await finalizeBookingCoins(member.id).catch(() => undefined);
    }
    for (const memberId of chainIds) {
      void emitBookingRefresh(memberId, { reason: 'SERVICE_COMPLETED' });
    }
    void ensureCustomerReviewNotification(id);
    sendSuccess(
      res,
      {
        order: updated,
        siblingBookingIds: chainIds,
        message: deskManaged
          ? 'Job completed. Payment confirmed by the Working Professional.'
          : 'Job completed. Customer completion PIN verified.',
      },
      200
    );
  } catch (err: any) {
    if (err.code === 'COMPLETION_PHOTOS_REQUIRED' || err.code === 'BAD_REQUEST' || err.code === 'ASSIGNMENT_CONFLICT') {
      sendError(res, err.code, err.message, err.code === 'ASSIGNMENT_CONFLICT' ? 409 : 400);
      return;
    }
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

export const recordCashCollection = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    const id = req.params.id as string;
    const { amount } = req.body || {};

    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: { vendorProfile: true, employeeProfile: true },
    });

    let booking;
    if (user?.vendorProfile) {
      booking = await prisma.booking.findFirst({
        where: { id, vendorId: user.vendorProfile.id },
      });
    } else if (user?.employeeProfile) {
      booking = await prisma.booking.findFirst({
        where: {
          id,
          OR: [
            { employeeId: user.employeeProfile.id },
            { vendorId: user.employeeProfile.vendorId },
          ],
        },
      });
    }

    if (!booking) {
      sendError(res, 'NOT_FOUND', 'Order not found or unauthorized', 404);
      return;
    }
    if (booking.paymentMethod === 'ONLINE' && booking.paymentStatus === 'PAID') {
      sendError(res, 'BAD_REQUEST', 'This order was prepaid online. Do not collect cash from the customer.', 400);
      return;
    }

    if (booking.paymentStatus === 'PAID' && booking.cashCollectedAt != null) {
      sendSuccess(
        res,
        { order: booking, message: 'Cash payment already recorded.', alreadyRecorded: true },
        200
      );
      return;
    }

    const { loadVisitChain, sumChainAmount } = await import('../services/booking-visit-chain');
    const visitChain = await loadVisitChain(id);
    const chainIds = visitChain.length >= 2 ? visitChain.map((c) => c.id) : [id];
    const expectedAmount = visitChain.length >= 2 ? sumChainAmount(visitChain) : bookingPayableAmount(booking);
    const positiveAmount = typeof amount === 'number' && Number.isFinite(amount) && amount > 0 ? amount : undefined;
    const collectedAmount = toMoney(positiveAmount ?? expectedAmount);
    const isConfirmedByCustomer = booking.customerConfirmedAt != null;
    const nextStatus: BookingStatus = isConfirmedByCustomer ? 'COMPLETED' : booking.status;
    const now = new Date();

    const updated = await prisma.$transaction(async (tx) => {
      await tx.booking.updateMany({
        where: { id: { in: chainIds } },
        data: {
          cashCollectedAmount: collectedAmount,
          cashCollectedAt: now,
          paymentStatus: 'PAID',
          paymentMethod: 'CASH',
          ...(isConfirmedByCustomer ? { status: nextStatus } : {}),
        },
      });
      for (const memberId of chainIds) {
        const member = visitChain.find((c) => c.id === memberId) || booking;
        await tx.bookingStatusHistory.create({
          data: {
            bookingId: memberId,
            oldStatus: member.status as BookingStatus,
            newStatus: nextStatus,
            changedBy: userId,
            changedByRole: (user?.role as any) || 'EMPLOYEE',
            reason: `Cash collected on site: ₹${collectedAmount}${
              chainIds.length > 1 ? ` (visit chain ${chainIds.length} services)` : ''
            }`,
          },
        });
      }
      const b = await tx.booking.findUniqueOrThrow({ where: { id } });

      await tx.payment.create({
        data: {
          bookingId: id,
          transactionRef: `CASH-${id.slice(0, 8)}-${Date.now().toString().slice(-4)}`,
          amount: collectedAmount,
          status: 'PAID',
          method: 'CASH',
          gatewayResponse: { collectorUserId: userId, collectionType: 'DIRECT_CASH' },
        },
      });

      if (nextStatus === 'COMPLETED' && booking.employeeId) {
        await tx.employeeProfile.update({
          where: { id: booking.employeeId },
          data: { completedJobs: { increment: 1 } },
        });
      }

      return b;
    });

    for (const memberId of chainIds) {
      await finalizeBookingCoins(memberId).catch(() => undefined);
      void emitBookingRefresh(memberId, { reason: 'CASH_PAID' });
    }
    void ensureCustomerReviewNotification(id);
    sendSuccess(res, { order: updated, message: 'Cash collection recorded successfully.' }, 200);
  } catch (err: any) {
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

export const assignEmployeeToOrder = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    const id = req.params.id as string;
    const { employeeId, expertPayout, payout, note, instructions, etaMinutes } = req.body;

    const actor = await resolvePortalActor(userId);
    const vendorId = actor.vendorId;
    if (!vendorId || (!actor.isVendor && !actor.isManager)) {
      sendError(res, 'FORBIDDEN', 'Only the hub partner or operations manager can assign this order', 403);
      return;
    }

    const vendorProfile = await prisma.vendorProfile.findUnique({
      where: { id: vendorId },
      include: { user: true },
    });

    if (!vendorProfile) {
      sendError(res, 'NOT_FOUND', 'Vendor profile not found', 404);
      return;
    }

    if (isTestingWorkflowEnabled() && !employeeId) {
      sendError(res, 'BAD_REQUEST', 'Select a Service Professional to assign this booking', 400);
      return;
    }

    let employee: any = null;
    if (employeeId) {
      employee = await prisma.employeeProfile.findFirst({
        where: {
          OR: [
            { id: employeeId, vendorId: vendorProfile.id },
            { userId: employeeId, vendorId: vendorProfile.id },
          ],
        },
        include: { user: true },
      });

      if (!employee) {
        sendError(res, 'BAD_REQUEST', 'Technician/Employee does not belong to your company', 400);
        return;
      }
      if (isTestingWorkflowEnabled() && employee.expertKind === 'SALES_MANAGER') {
        sendError(res, 'EXPERT_NOT_ELIGIBLE', 'A Sales Manager cannot be assigned a service job', 400);
        return;
      }
    }

    const booking = await prisma.booking.findFirst({
      where: {
        id,
        vendorId: vendorProfile.id,
      },
      include: {
        service: true,
        customer: { include: { user: true } },
      },
    });

    if (!booking) {
      sendError(res, 'NOT_FOUND', 'Order not found', 404);
      return;
    }

    if (employee) {
      const { isEmployeeEligibleForCatalog } = await import('../services/tag.eligibility');
      const eligible = await isEmployeeEligibleForCatalog({
        employeeId: employee.id,
        vendorId: vendorProfile.id,
        categoryId: booking.service.categoryId,
        subCategoryId: booking.service.subCategoryId,
        packageId: booking.packageId,
      });
      if (!eligible) {
        sendError(
          res,
          'EXPERT_NOT_ELIGIBLE',
          'This professional is not assigned to this subcategory or package',
          400
        );
        return;
      }
    }

    let resolvedPayout: number | null =
      expertPayout != null && Number(expertPayout) > 0
        ? Number(expertPayout)
        : payout != null && Number(payout) > 0
          ? Number(payout)
          : null;

    // When partner omits payout, derive from Account expert-share cascade (if configured).
    if (resolvedPayout == null && booking.packageId) {
      const { resolveExpertPercent, computeExpertPayoutFromPercent } = await import(
        '../services/vendor-expert-share.service'
      );
      const resolved = await resolveExpertPercent(vendorProfile.id, booking.packageId);
      if (resolved.expertPercent != null) {
        resolvedPayout = Number(
          computeExpertPayoutFromPercent(booking.totalAmount, resolved.expertPercent)
        );
      }
    }

    const resolvedInstructions = (instructions || note || '').trim();

    if (employeeId) {
      const resolvedEta =
        typeof etaMinutes === 'number' && Number.isFinite(etaMinutes)
          ? Math.max(60, Math.min(Math.round(etaMinutes), 43_200))
          : null;
      if (resolvedEta == null) {
        sendError(
          res,
          'ETA_REQUIRED',
          'Set how long until the professional should arrive (hours or days) before assigning',
          400
        );
        return;
      }
      const updated = await assignExpertManually({
        bookingId: id,
        vendorId: vendorProfile.id,
        vendorUserId: userId,
        employeeIdOrUserId: employeeId,
        expertPayout: resolvedPayout != null && resolvedPayout > 0 ? resolvedPayout : null,
        note: resolvedInstructions || null,
        etaMinutes: resolvedEta,
      });
      sendSuccess(res, { order: updated }, 200);
      return;
    }

    const updated = await prisma.$transaction(async (tx) => {
      const updateData: any = {
        vendorId: vendorProfile.id,
        employeeId: null,
        status: 'ASSIGNED',
        statusHistory: {
          create: {
            oldStatus: booking.status,
            newStatus: 'ASSIGNED',
            changedBy: userId,
            changedByRole: 'VENDOR',
            reason: resolvedInstructions || `Dispatched to hub team with payout ₹${resolvedPayout || 'standard'}`,
          },
        },
      };

      if (resolvedPayout != null && resolvedPayout > 0) {
        updateData.expertPayout = toMoney(resolvedPayout);
      }

      if (resolvedInstructions) {
        updateData.notes = booking.notes
          ? `${booking.notes} | [Dispatch Note]: ${resolvedInstructions}`
          : `[Dispatch Note]: ${resolvedInstructions}`;
      }

      const b = await tx.booking.update({
        where: { id },
        data: updateData,
        include: {
          employee: {
            include: { user: { select: { name: true, phone: true } } },
          },
          service: true,
          customer: { include: { user: true } },
        },
      });

      const hubLabel = vendorProfile.warehouseName || vendorProfile.companyName;
      const payoutText = resolvedPayout ? ` ₹${Number(resolvedPayout).toFixed(2)}` : '';

      const hubExperts = await tx.employeeProfile.findMany({
        where: { vendorId: vendorProfile.id, isAvailable: true },
        include: { user: true },
      });

      for (const exp of hubExperts) {
        await tx.notification.create({
          data: {
            title: `New Hub Order Available #${b.bookingNumber}`,
            message: `New booking for ${booking.service.name} at ${hubLabel}. Expert Fare:${payoutText}. Tap to review and accept!`,
            target: 'SPECIFIC_USER',
            targetUserId: exp.userId,
          },
        });
      }

      return b;
    }, { maxWait: 10000, timeout: 20000 });

    void emitBookingRefresh(id);

    sendSuccess(res, { order: updated }, 200);
  } catch (err: any) {
    if (err instanceof DispatchError) {
      sendError(res, err.code, err.message, err.httpStatus);
      return;
    }
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

// -------------------------------------------------------------
// Vendor Employees / Technicians
// -------------------------------------------------------------

export const getVendorEmployees = async (req: Request, res: Response): Promise<void> => {
  try {
    const actor = await resolvePortalActor(req.user!.userId);
    let hubIds: string[];
    try {
      ({ hubIds } = await scopedHubIdsForActor(actor, readRequestedHubVendorId(req)));
    } catch (scopeErr: any) {
      sendError(res, scopeErr.code || 'FORBIDDEN', scopeErr.message, scopeErr.status || 403);
      return;
    }
    const vendorId = hubIds[0] || actor.vendorId;
    if (!vendorId || hubIds.length === 0) {
      sendError(res, 'NOT_FOUND', 'Vendor profile not found', 404);
      return;
    }

    const eligibleOnly = String(req.query.eligibleForAssignment || '') === 'true';
    const catalogPackageId = String(req.query.packageId || '').trim() || null;
    const catalogCategoryId = String(req.query.categoryId || '').trim() || null;
    const catalogSubCategoryId = String(req.query.subCategoryId || '').trim() || null;
    const vendor = await prisma.vendorProfile.findUnique({
      where: { id: vendorId },
      select: { id: true, companyName: true, warehouseName: true },
    });

    let catalogEligibleIds: string[] | null = null;
    if (eligibleOnly && (catalogPackageId || catalogCategoryId || catalogSubCategoryId)) {
      const { findEligibleEmployeeIds } = await import('../services/tag.eligibility');
      catalogEligibleIds = await findEligibleEmployeeIds({
        vendorId,
        categoryId: catalogCategoryId,
        subCategoryId: catalogSubCategoryId,
        packageId: catalogPackageId,
      });
    }

    const employees = await prisma.employeeProfile.findMany({
      where: {
        vendorId: hubIds.length === 1 ? vendorId : { in: hubIds },
        ...(catalogEligibleIds ? { id: { in: catalogEligibleIds } } : {}),
        ...(isTestingWorkflowEnabled() && eligibleOnly
          ? {
              expertKind: 'SERVICE_PROFESSIONAL',
              // Only hub-checked-in, online Working Professionals can be assigned orders
              hubCheckedInAt: { not: null },
              isAvailable: true,
              acceptingRequests: true,
            }
          : {}),
      },
      include: {
        user: {
          select: { id: true, name: true, email: true, phone: true, profilePhotoUrl: true, status: true },
        },
        _count: { select: { bookings: true, reviews: true } },
      },
      orderBy: { createdAt: 'desc' },
    });

    // Business Operation Managers assigned to this hub (kept separate from field employees).
    // Match by ManagerProfile.vendorId and by zone CSV hub names / hub UUIDs — same rules as admin getManagers.
    const allVendors = await prisma.vendorProfile.findMany({
      select: { id: true, companyName: true, warehouseName: true },
    });
    const vendorById = new Map(allVendors.map((v) => [v.id, v]));
    const vendorIdByHubName = new Map<string, string>();
    for (const v of allVendors) {
      if (v.warehouseName) vendorIdByHubName.set(v.warehouseName.trim().toLowerCase(), v.id);
      if (v.companyName) vendorIdByHubName.set(v.companyName.trim().toLowerCase(), v.id);
    }
    const uuidRe =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

    const managerProfiles = await prisma.managerProfile.findMany({
      where: {
        kind: 'OPERATIONS',
        user: { role: 'OPERATIONS_MANAGER', deletedAt: null },
      },
      include: {
        user: {
          select: {
            id: true,
            name: true,
            email: true,
            phone: true,
            profilePhotoUrl: true,
            status: true,
            createdAt: true,
          },
        },
        vendor: { select: { id: true } },
      },
      orderBy: { createdAt: 'desc' },
    });

    const resolveManagerHubIds = (mgr: (typeof managerProfiles)[number]): string[] => {
      const ids = new Set<string>();
      if (mgr.vendorId) ids.add(mgr.vendorId);
      if (mgr.vendor?.id) ids.add(mgr.vendor.id);
      for (const part of String(mgr.zone || '')
        .split(',')
        .map((p) => p.trim())
        .filter(Boolean)) {
        if (uuidRe.test(part) && vendorById.has(part)) {
          ids.add(part);
          continue;
        }
        const byName = vendorIdByHubName.get(part.toLowerCase());
        if (byName) ids.add(byName);
      }
      return [...ids];
    };

    const houseOfMasters = managerProfiles
      .filter((mgr) => resolveManagerHubIds(mgr).includes(vendorId))
      .map((mgr) => ({
        id: mgr.id,
        userId: mgr.userId,
        kind: mgr.kind,
        zone: mgr.zone,
        city: mgr.city,
        shiftHours: mgr.shiftHours,
        vendorId: mgr.vendorId || vendorId,
        user: mgr.user,
        portalLabel: 'Business Operation Manager',
      }));

    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);

    // Same windows/rules as the pro's own ledger: IST scheduledDate, today / last 7 / last 30 days.
    const statsToday = ymdInBookingTz();
    const [sy, sm, sd] = statsToday.split('-').map(Number);
    const ymdDaysAgo = (n: number) => new Date(Date.UTC(sy, sm - 1, sd - n)).toISOString().slice(0, 10);
    const statsWeekFrom = ymdDaysAgo(6);
    const statsMonthFrom = ymdDaysAgo(29);
    const employeeIds = employees.map((e) => e.id);
    const statsRows =
      employeeIds.length > 0
        ? await prisma.booking.findMany({
            where: {
              status: 'COMPLETED',
              scheduledDate: { gte: statsMonthFrom, lte: statsToday },
              OR: [{ employeeId: { in: employeeIds } }, { helperEmployeeId: { in: employeeIds } }, { extraCrewEmployeeIds: { hasSome: employeeIds } }],
            },
            select: {
              employeeId: true,
              helperEmployeeId: true,
              extraCrewEmployeeIds: true,
              crewChoice: true,
              scheduledDate: true,
              expertPayout: true,
              leadPayoutAmount: true,
              helperPayoutAmount: true,
            },
          })
        : [];
    type PeriodStats = { orders: number; earnings: Prisma.Decimal };
    const emptyStats = (): Record<'today' | 'week' | 'month', PeriodStats> => ({
      today: { orders: 0, earnings: asDecimal(0) },
      week: { orders: 0, earnings: asDecimal(0) },
      month: { orders: 0, earnings: asDecimal(0) },
    });
    const statsByEmployee = new Map<string, ReturnType<typeof emptyStats>>();
    const addStat = (empId: string, date: string, payout: Prisma.Decimal) => {
      const s = statsByEmployee.get(empId) || emptyStats();
      const buckets: PeriodStats[] = [s.month];
      if (date >= statsWeekFrom) buckets.push(s.week);
      if (date === statsToday) buckets.push(s.today);
      for (const bucket of buckets) {
        bucket.orders += 1;
        bucket.earnings = bucket.earnings.plus(payout);
      }
      statsByEmployee.set(empId, s);
    };
    for (const b of statsRows) {
      if (b.employeeId) addStat(b.employeeId, b.scheduledDate, resolveProBookingPayout(b, b.employeeId));
      if (b.helperEmployeeId && b.helperEmployeeId !== b.employeeId) {
        addStat(b.helperEmployeeId, b.scheduledDate, resolveProBookingPayout(b, b.helperEmployeeId));
        for (const extraId of b.extraCrewEmployeeIds || []) {
          addStat(extraId, b.scheduledDate, resolveProBookingPayout(b, extraId));
        }
      }
    }

    sendSuccess(
      res,
      {
        employees: employees.map((emp) => {
          const stats = statsByEmployee.get(emp.id) || emptyStats();
          const checkedIn = Boolean(emp.hubCheckedInAt);
          const checkedOutToday =
            !checkedIn &&
            Boolean(emp.lastHubCheckOutAt && new Date(emp.lastHubCheckOutAt) >= startOfToday);
          const timing = computeShiftTiming(
            emp.hubCheckedInAt || emp.lastHubCheckInAt,
            new Date(),
            emp.postShiftReturnDeadlineAt
          );
          const suspended = emp.user?.status === 'SUSPENDED';
          return {
            ...emp,
            checkedIn,
            checkedOutToday,
            workedHours: timing.workedHours,
            assignable:
              checkedIn &&
              !suspended &&
              emp.isAvailable !== false &&
              emp.acceptingRequests !== false,
            isLateWorker: Boolean(emp.lateWorkerFlaggedAt),
            lateCheckInRequested: Boolean(emp.lateCheckInRequestedAt) && !checkedIn,
            earlyCheckoutRequested: Boolean(emp.earlyCheckoutRequestedAt) && checkedIn && !emp.bomCheckoutUnlockedAt,
            isSuspended: suspended,
            partnerSuspended: Boolean((emp as { partnerSuspendedAt?: Date | null }).partnerSuspendedAt),
            terminationDueAt: (emp as { terminationDueAt?: Date | null }).terminationDueAt || null,
            terminationDaysLeft: (emp as { terminationDueAt?: Date | null }).terminationDueAt
              ? Math.max(0, Math.ceil((((emp as { terminationDueAt?: Date | null }).terminationDueAt as Date).getTime() - Date.now()) / 86400000))
              : null,
            isAbsent: isAbsentAfterNoon(checkedIn),
            hasAttendanceRedFlag: hasAttendanceRedFlag({
              lateWorkerFlaggedAt: emp.lateWorkerFlaggedAt,
              isSuspended: suspended,
            }),
            bomUnavailable: Boolean((emp as { bomUnavailableAt?: Date | null }).bomUnavailableAt),
            isAvailable: emp.isAvailable !== false,
            lastLatitude: emp.lastLatitude ?? null,
            lastLongitude: emp.lastLongitude ?? null,
            lastLocationAt: emp.lastLocationAt ?? null,
            ordersToday: stats.today.orders,
            ordersWeek: stats.week.orders,
            ordersMonth: stats.month.orders,
            earningsToday: toMoney(stats.today.earnings),
            earningsWeek: toMoney(stats.week.earnings),
            earningsMonth: toMoney(stats.month.earnings),
          };
        }),
        houseOfMasters,
      },
      200
    );
  } catch (err: any) {
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

/** HOM professional detail: active job + today/tomorrow assignments + live GPS. */
export const getEmployeeDayBoard = async (req: Request, res: Response): Promise<void> => {
  try {
    const actor = await resolvePortalActor(req.user!.userId);
    if (!actor.isManager && !actor.isVendor) {
      sendError(res, 'FORBIDDEN', 'Only hub partner or operations manager can open the day board', 403);
      return;
    }

    const employeeId = String(req.params.id || '').trim();
    const hubs = await assignedHubsForActor(actor);
    const hubIds = hubs.map((h) => h.id);
    if (hubIds.length === 0) {
      sendError(res, 'HUB_NOT_ASSIGNED', 'No hub assigned', 403);
      return;
    }

    const emp = await prisma.employeeProfile.findFirst({
      where: { id: employeeId, vendorId: { in: hubIds } },
      include: {
        user: { select: { id: true, name: true, phone: true, email: true, status: true } },
        vendor: { select: { id: true, companyName: true, warehouseName: true } },
      },
    });
    if (!emp) {
      sendError(res, 'NOT_FOUND', 'Professional not found on your hubs', 404);
      return;
    }

    const now = new Date();
    const todayKey = ymdInBookingTz(now);
    // Tomorrow / yesterday in IST from today's YMD (avoid server-local calendar drift).
    const [ty, tm, td] = todayKey.split('-').map(Number);
    const tomorrowUtc = new Date(Date.UTC(ty, tm - 1, td + 1));
    const tomorrowKey = tomorrowUtc.toISOString().slice(0, 10);
    const startOfToday = new Date(
      Date.UTC(ty, tm - 1, td, 0, 0, 0, 0) - (5 * 60 + 30) * 60 * 1000
    );

    /** Open / in-flight — never drop day-after+ by limiting to today/tomorrow only. */
    const openStatuses = [
      'PENDING',
      'ASSIGNED',
      'ACCEPTED',
      'ON_THE_WAY',
      'ARRIVED',
      'IN_PROGRESS',
      'AWAITING_CUSTOMER_CONFIRMATION',
      'AWAITING_PAYMENT',
    ] as const;

    const bookingInclude = {
      service: { select: { name: true } },
      package: { select: { name: true } },
      address: {
        select: {
          addressLine1: true,
          city: true,
          latitude: true,
          longitude: true,
        },
      },
      customer: { include: { user: { select: { name: true, phone: true } } } },
    } as const;

    const assignedToEmp = {
      OR: [{ employeeId: emp.id }, { helperEmployeeId: emp.id }, { extraCrewEmployeeIds: { has: emp.id } }],
    };

    const [openBookings, completedBookings, activeLive] = await Promise.all([
      prisma.booking.findMany({
        where: {
          ...assignedToEmp,
          status: { in: [...openStatuses] },
        },
        include: bookingInclude,
        orderBy: [{ scheduledDate: 'asc' }, { createdAt: 'asc' }],
        take: 500,
      }),
      // All completed jobs for this expert — no scheduledDate window.
      prisma.booking.findMany({
        where: {
          ...assignedToEmp,
          status: 'COMPLETED',
        },
        include: bookingInclude,
        orderBy: [{ scheduledDate: 'desc' }, { updatedAt: 'desc' }],
        take: 500,
      }),
      prisma.booking.findFirst({
        where: {
          ...assignedToEmp,
          status: {
            in: ['ON_THE_WAY', 'ARRIVED', 'IN_PROGRESS', 'AWAITING_CUSTOMER_CONFIRMATION'],
          },
        },
        include: bookingInclude,
        orderBy: { updatedAt: 'desc' },
      }),
    ]);

    type BoardBooking = (typeof openBookings)[number] | NonNullable<typeof activeLive>;
    const mapOrder = (b: BoardBooking) => {
      const destLat =
        (typeof b.serviceLatitude === 'number' && b.serviceLatitude !== 0
          ? b.serviceLatitude
          : null) ??
        (typeof b.address?.latitude === 'number' && b.address.latitude !== 0
          ? b.address.latitude
          : null);
      const destLng =
        (typeof b.serviceLongitude === 'number' && b.serviceLongitude !== 0
          ? b.serviceLongitude
          : null) ??
        (typeof b.address?.longitude === 'number' && b.address.longitude !== 0
          ? b.address.longitude
          : null);
      const pastJobGrace = isJobPastGrace(
        {
          scheduledDate: b.scheduledDate,
          scheduledTimeSlot: b.scheduledTimeSlot,
          scheduledStartAt: b.scheduledStartAt,
          scheduledEndAt: b.scheduledEndAt,
        },
        now
      );
      const openField = [
        'ON_THE_WAY',
        'ARRIVED',
        'IN_PROGRESS',
        'AWAITING_CUSTOMER_CONFIRMATION',
        'AWAITING_PAYMENT',
      ].includes(b.status);
      return {
        id: b.id,
        bookingNumber: b.bookingNumber,
        status: b.status,
        scheduledDate: b.scheduledDate,
        scheduledTimeSlot: b.scheduledTimeSlot,
        scheduledEndAt: b.scheduledEndAt?.toISOString() ?? null,
        serviceName: b.package?.name || b.service?.name || 'Service',
        addressLine1: b.address?.addressLine1 || '',
        city: b.address?.city || '',
        customerName: b.customer?.user?.name || '',
        customerPhone: b.customer?.user?.phone || '',
        totalAmount: b.totalAmount,
        customerLatitude: destLat,
        customerLongitude: destLng,
        pastJobGrace: openField && pastJobGrace,
        scheduleDayExpired: isBookingScheduleDayExpired(b.scheduledDate, now),
        jobOverrunNotifiedAt: b.jobOverrunNotifiedAt?.toISOString() ?? null,
        graceMinutes: JOB_OVERRUN_GRACE_MINUTES,
      };
    };

    const overdue = openBookings
      .filter((b) => {
        const d = (b.scheduledDate || '').trim();
        return !d || d < todayKey;
      })
      .map(mapOrder);
    const today = openBookings.filter((b) => b.scheduledDate === todayKey).map(mapOrder);
    const tomorrow = openBookings.filter((b) => b.scheduledDate === tomorrowKey).map(mapOrder);
    const upcoming = openBookings
      .filter((b) => {
        const d = (b.scheduledDate || '').trim();
        return d > tomorrowKey;
      })
      .map(mapOrder);
    const completed = completedBookings.map(mapOrder);
    // Compat: flat list for older clients — open (date asc) then all completed (date desc).
    const recentOrders = [...overdue, ...today, ...tomorrow, ...upcoming, ...completed];
    // Never treat a past-grace job as the live "active" Ongoing job (map/route + label).
    const isLiveActive = (b: {
      status: string;
      scheduledDate: string;
      scheduledTimeSlot: string;
      scheduledStartAt: Date | null;
      scheduledEndAt: Date | null;
    }) =>
      ['ON_THE_WAY', 'ARRIVED', 'IN_PROGRESS', 'AWAITING_CUSTOMER_CONFIRMATION'].includes(b.status) &&
      !isJobPastGrace(b, now);

    const activeRaw =
      (activeLive && isLiveActive(activeLive) ? activeLive : null) ||
      openBookings.find((b) => isLiveActive(b)) ||
      null;

    const timing = computeShiftTiming(emp.hubCheckedInAt, now, emp.postShiftReturnDeadlineAt);
    const checkedIn = Boolean(emp.hubCheckedInAt);
    const checkedOutToday =
      !checkedIn && Boolean(emp.lastHubCheckOutAt && new Date(emp.lastHubCheckOutAt) >= startOfToday);
    const suspended = emp.user.status === 'SUSPENDED';

    sendSuccess(res, {
      employee: {
        id: emp.id,
        userId: emp.userId,
        name: emp.user.name,
        phone: emp.user.phone || emp.phone || '',
        email: emp.user.email || '',
        specialization: emp.specialization,
        hubName: emp.vendor.warehouseName || emp.vendor.companyName,
        checkedIn,
        checkedOutToday,
        isLateWorker: Boolean(emp.lateWorkerFlaggedAt),
        lateCheckInRequested: Boolean(emp.lateCheckInRequestedAt) && !checkedIn,
        earlyCheckoutRequested: Boolean(emp.earlyCheckoutRequestedAt) && checkedIn && !emp.bomCheckoutUnlockedAt,
        isSuspended: suspended,
        isAbsent: isAbsentAfterNoon(checkedIn),
        hasAttendanceRedFlag: hasAttendanceRedFlag({
          lateWorkerFlaggedAt: emp.lateWorkerFlaggedAt,
          isSuspended: suspended,
        }),
        workedHours: timing.workedHours,
        lastLatitude: emp.lastLatitude,
        lastLongitude: emp.lastLongitude,
        lastLocationAt: emp.lastLocationAt,
        hubCheckedInAt: emp.hubCheckedInAt,
        lastHubCheckOutAt: emp.lastHubCheckOutAt,
        postShiftReturnDeadlineAt: emp.postShiftReturnDeadlineAt,
      },
      activeOrder: activeRaw ? mapOrder(activeRaw) : null,
      overdueOrders: overdue,
      todayOrders: today,
      tomorrowOrders: tomorrow,
      upcomingOrders: upcoming,
      yesterdayCompletedOrders: completed,
      completedOrders: completed,
      recentOrders,
    });
  } catch (err: any) {
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

export const createVendorEmployee = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    const { name, email, phone, specialization, password, expertKind } = req.body;
    const resolvedExpertKind = normalizeExpertKind(expertKind);

    const actor = await resolvePortalActor(userId);
    // BOM monitors employees but does not onboard; only hub partner (VENDOR) can create pros.
    if (!actor.vendorId || !actor.isVendor) {
      sendError(res, 'FORBIDDEN', 'Only the hub partner can onboard professionals', 403);
      return;
    }

    const vendorProfile =
      actor.user?.vendorProfile ||
      actor.user?.managerProfile?.vendor ||
      (await prisma.vendorProfile.findUnique({ where: { id: actor.vendorId } }));

    if (!vendorProfile) {
      sendError(res, 'NOT_FOUND', 'Hub profile not found', 404);
      return;
    }

    const cleanEmail = email.toLowerCase().trim();
    const phoneNorm = normalizeIndianMobile(String(phone || '').trim());
    // Customer-app login stores / matches the 10-digit local mobile (not 91…).
    const cleanPhone =
      phoneNorm.valid && phoneNorm.clean10Digit
        ? phoneNorm.clean10Digit
        : String(phone || '').replace(/\D/g, '').slice(-10) || String(phone || '').trim();

    const phoneOr: Array<{ phone: string }> = [{ phone: cleanPhone }];
    if (cleanPhone.length === 10) {
      phoneOr.push({ phone: `91${cleanPhone}` }, { phone: `+91${cleanPhone}` });
    }

    const existingUser = await prisma.user.findFirst({
      where: {
        OR: [{ email: cleanEmail }, ...phoneOr],
      },
      include: {
        employeeProfile: true,
        vendorProfile: true,
        managerProfile: true,
        customerProfile: true,
      },
    });

    const assignedPassword = password || `Expert@${Math.floor(1000 + Math.random() * 9000)}`;
    const passwordHash = await hashPassword(assignedPassword);
    const hubCompanyName =
      ('companyName' in vendorProfile && vendorProfile.companyName) || 'ServFex Hub';
    const hubLocation = ('location' in vendorProfile && vendorProfile.location) || '';

    const sendWelcome = (toEmail: string, toName: string, toPhone: string) => {
      sendExpertWelcomeEmail({
        toEmail,
        name: toName,
        providerName: hubCompanyName,
        providerCompany: hubCompanyName,
        location: hubLocation,
        specialization,
        phone: toPhone,
        password: assignedPassword,
      }).catch((emailErr) => {
        console.warn('[Expert] Notice sending expert welcome email:', emailErr?.message || emailErr);
      });
    };

    // Convert an existing CUSTOMER (same phone/email) into a Working Professional.
    // Keeps CustomerProfile so they can still use the customer app (dual identity).
    if (existingUser) {
      if (existingUser.employeeProfile) {
        sendError(
          res,
          'USER_EXISTS',
          existingUser.employeeProfile.vendorId === actor.vendorId
            ? 'This person is already onboarded as a professional on your hub'
            : 'This email or phone is already registered as a professional on another hub',
          409,
        );
        return;
      }

      if (
        existingUser.vendorProfile ||
        existingUser.managerProfile ||
        existingUser.role === 'VENDOR' ||
        existingUser.role === 'OPERATIONS_MANAGER' ||
        existingUser.role === 'SUPER_ADMIN'
      ) {
        sendError(
          res,
          'USER_EXISTS',
          'This email or phone belongs to a partner or manager account and cannot be onboarded as a professional',
          409,
        );
        return;
      }

      if (existingUser.role !== 'CUSTOMER' && existingUser.role !== 'EMPLOYEE') {
        sendError(res, 'USER_EXISTS', 'A user with this email or phone already exists', 409);
        return;
      }

      const isPlaceholderEmail =
        !existingUser.email ||
        existingUser.email.endsWith('@hub.servfex.local') ||
        existingUser.email.endsWith('@phone.servfex.com') ||
        existingUser.email.includes('@servfex.phone');

      if (!isPlaceholderEmail && existingUser.email !== cleanEmail) {
        sendError(
          res,
          'USER_EXISTS',
          `This phone is already registered to customer account ${existingUser.email}. Use that email to onboard, or contact support.`,
          409,
        );
        return;
      }

      if (existingUser.email !== cleanEmail) {
        const emailTaken = await prisma.user.findFirst({
          where: { email: cleanEmail, id: { not: existingUser.id } },
        });
        if (emailTaken) {
          sendError(res, 'USER_EXISTS', 'This email is already used by another account', 409);
          return;
        }
      }

      const phoneTaken = await prisma.user.findFirst({
        where: {
          id: { not: existingUser.id },
          OR: phoneOr,
        },
      });
      if (phoneTaken) {
        sendError(res, 'USER_EXISTS', 'This phone is already used by another account', 409);
        return;
      }

      const nextEmail = isPlaceholderEmail || existingUser.email === cleanEmail ? cleanEmail : existingUser.email;

      const employee = await prisma.$transaction(async (tx) => {
        await tx.user.update({
          where: { id: existingUser.id },
          data: {
            name: name || existingUser.name,
            email: nextEmail,
            phone: cleanPhone,
            passwordHash,
            role: 'EMPLOYEE',
            status: 'ACTIVE',
            isVerified: true,
            deletedAt: null,
          },
        });

        await tx.employeeProfile.create({
          data: {
            userId: existingUser.id,
            vendorId: actor.vendorId!,
            specialization,
            expertKind: resolvedExpertKind,
            rating: 5.0,
            completedJobs: 0,
            phone: cleanPhone,
            isAvailable: true,
          },
        });

        return tx.user.findUniqueOrThrow({
          where: { id: existingUser.id },
          include: { employeeProfile: true },
        });
      });

      sendWelcome(nextEmail, name || existingUser.name, cleanPhone);
      sendSuccess(res, { employee, convertedFromCustomer: true }, 201);
      return;
    }

    const employee = await prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: {
          name,
          email: cleanEmail,
          phone: cleanPhone,
          passwordHash,
          role: 'EMPLOYEE',
          status: 'ACTIVE',
          isVerified: true,
          employeeProfile: {
            create: {
              vendorId: actor.vendorId!,
              specialization,
              expertKind: resolvedExpertKind,
              rating: 5.0,
              completedJobs: 0,
              phone: cleanPhone,
              isAvailable: true,
            },
          },
        },
        include: {
          employeeProfile: true,
        },
      });
      return user;
    });

    // Send ServFex Expert Welcome Email with Provider details & credentials
    sendWelcome(cleanEmail, name, cleanPhone);

    sendSuccess(res, { employee }, 201);
  } catch (err: any) {
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

export const updateVendorEmployee = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    const id = req.params.id as string;
    const { name, phone, specialization, isAvailable, acceptingRequests, expertKind } = req.body;

    const vendorProfile = await prisma.vendorProfile.findUnique({
      where: { userId },
    });

    if (!vendorProfile) {
      sendError(res, 'NOT_FOUND', 'Vendor profile not found', 404);
      return;
    }

    const employee = await prisma.employeeProfile.findFirst({
      where: { id, vendorId: vendorProfile.id },
    });

    if (!employee) {
      sendError(res, 'NOT_FOUND', 'Employee not found', 404);
      return;
    }

    const updated = await prisma.$transaction(async (tx) => {
      if (name || phone) {
        await tx.user.update({
          where: { id: employee.userId },
          data: {
            ...(name ? { name } : {}),
            ...(phone ? { phone } : {}),
          },
        });
      }

      return tx.employeeProfile.update({
        where: { id },
        data: {
          ...(phone ? { phone } : {}),
          ...(specialization ? { specialization } : {}),
          ...(isAvailable !== undefined ? { isAvailable } : {}),
          ...(acceptingRequests !== undefined ? { acceptingRequests } : {}),
          ...(expertKind ? { expertKind: normalizeExpertKind(expertKind) } : {}),
        },
        include: { user: true },
      });
    });

    sendSuccess(res, { employee: updated }, 200);
  } catch (err: any) {
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

async function employeeAccountAction(
  req: Request,
  res: Response,
  action: (actorUserId: string, employeeId: string) => Promise<unknown>
) {
  try {
    const account = await action(req.user!.userId, String(req.params.id));
    sendSuccess(res, { account });
  } catch (err: any) {
    if (err?.code && err?.httpStatus) {
      sendError(res, err.code, err.message, err.httpStatus);
      return;
    }
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
}

export const postSuspendEmployee = (req: Request, res: Response) =>
  employeeAccountAction(req, res, async (actor, id) => {
    const { suspendEmployee } = await import('../services/employee-account.service');
    return suspendEmployee(actor, id);
  });

export const postUnsuspendEmployee = (req: Request, res: Response) =>
  employeeAccountAction(req, res, async (actor, id) => {
    const { unsuspendEmployee } = await import('../services/employee-account.service');
    return unsuspendEmployee(actor, id);
  });

export const postTerminateEmployee = (req: Request, res: Response) =>
  employeeAccountAction(req, res, async (actor, id) => {
    const { startEmployeeTermination } = await import('../services/employee-account.service');
    return startEmployeeTermination(actor, id);
  });

export const postCancelEmployeeTermination = (req: Request, res: Response) =>
  employeeAccountAction(req, res, async (actor, id) => {
    const { cancelEmployeeTermination } = await import('../services/employee-account.service');
    return cancelEmployeeTermination(actor, id);
  });

export const deleteVendorEmployee = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    const id = req.params.id as string;

    const vendorProfile = await prisma.vendorProfile.findUnique({
      where: { userId },
    });

    if (!vendorProfile) {
      sendError(res, 'NOT_FOUND', 'Vendor profile not found', 404);
      return;
    }

    const employee = await prisma.employeeProfile.findFirst({
      where: {
        OR: [{ id }, { userId: id }],
        vendorId: vendorProfile.id,
      },
      include: {
        user: true,
        bookings: {
          where: {
            status: { in: ['ASSIGNED', 'IN_PROGRESS', 'ACCEPTED'] as any },
          },
        },
      },
    });

    if (!employee) {
      sendError(res, 'NOT_FOUND', 'Technician/Employee not found or unauthorized', 404);
      return;
    }

    if (employee.bookings.length > 0) {
      sendError(
        res,
        'BAD_REQUEST',
        `Cannot delete expert while they have ${employee.bookings.length} active order(s). Please complete or reassign active orders first.`,
        400
      );
      return;
    }

    if (employee.user.firebaseUid) {
      try {
        await getFirebaseAuth().deleteUser(employee.user.firebaseUid);
      } catch (fbErr: any) {
        console.warn('[Vendor Portal] Notice deleting firebase user:', fbErr?.message || fbErr);
      }
    }

    await prisma.$transaction(async (tx) => {
      await tx.booking.updateMany({
        where: { employeeId: employee.id },
        data: { employeeId: null },
      });

      await tx.employeeProfile.delete({
        where: { id: employee.id },
      });

      await tx.user.delete({
        where: { id: employee.userId },
      });
    });

    sendSuccess(res, { message: 'Expert removed successfully' }, 200);
  } catch (err: any) {
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

// -------------------------------------------------------------
// Vendor Reviews & Feedback
// -------------------------------------------------------------

export const getVendorReviews = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: { vendorProfile: true, employeeProfile: true },
    });

    let where: any = { isHidden: false };
    if (user?.vendorProfile) {
      where.vendorId = user.vendorProfile.id;
    } else if (user?.employeeProfile) {
      where.OR = [
        { employeeId: user.employeeProfile.id },
        { vendorId: user.employeeProfile.vendorId },
      ];
    } else {
      sendError(res, 'NOT_FOUND', 'Vendor or Employee profile not found', 404);
      return;
    }

    const reviews = await prisma.review.findMany({
      where,
      include: {
        customer: { select: { name: true, profilePhotoUrl: true } },
        service: { select: { name: true } },
      },
      orderBy: { createdAt: 'desc' },
    });

    sendSuccess(res, { reviews }, 200);
  } catch (err: any) {
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

export const createVendorInquiry = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    const { serviceId, preferredDate, message, budget } = req.body;

    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: { vendorProfile: true, employeeProfile: true },
    });

    const vendorId = user?.vendorProfile?.id || user?.employeeProfile?.vendorId;
    if (!vendorId) {
      sendError(res, 'NOT_FOUND', 'Vendor or Employee profile not found', 404);
      return;
    }

    let service = serviceId ? await prisma.service.findUnique({ where: { id: serviceId } }) : null;
    if (!service) {
      service = await prisma.service.findFirst({ where: { isActive: true } });
    }

    if (!service) {
      sendError(res, 'NOT_FOUND', 'No active services available', 404);
      return;
    }

    const customerUser = await prisma.user.findFirst({
      where: { role: 'CUSTOMER' },
      include: { customerProfile: true, addresses: true },
    });

    const address = customerUser?.addresses[0] || (await prisma.userAddress.findFirst());
    if (!customerUser?.customerProfile || !address) {
      sendError(res, 'NOT_FOUND', 'Default customer profile or address missing', 404);
      return;
    }

    const bookingCount = await prisma.booking.count();
    const bookingNumber = `#SFX-${100000 + bookingCount + 1}`;

    const newBooking = await prisma.booking.create({
      data: {
        bookingNumber,
        customerId: customerUser.customerProfile.id,
        serviceId: service.id,
        addressId: address.id,
        vendorId,
        employeeId: user?.employeeProfile ? user.employeeProfile.id : null,
        scheduledDate: preferredDate || new Date().toISOString().split('T')[0],
        scheduledTimeSlot: '10:00 AM - 12:00 PM',
        status: 'PENDING',
        basePrice: toMoney(service.startingPrice),
        taxes: toMoney(0),
        discountAmount: toMoney(0),
        extraCharges: toMoney(0),
        totalAmount: budget
          ? toMoney(parseFloat(budget.replace(/[^0-9.]/g, '')) || Number(service.startingPrice))
          : toMoney(service.startingPrice),
        notes: message || null,
        bookingSource: user?.employeeProfile ? 'EXPERT_TEAM' : 'EXPERT_TEAM',
        qrChallengeToken: generateStartOtp(),
        statusHistory: {
          create: {
            newStatus: 'PENDING',
            changedBy: userId,
            changedByRole: user?.role as any || 'VENDOR',
            reason: 'Inquiry / Booking order initiated',
          },
        },
      },
      include: {
        customer: { include: { user: true } },
        service: true,
        address: true,
      },
    });

    emitBookingEvent(
      'booking:new',
      {
        bookingId: newBooking.id,
        bookingNumber: newBooking.bookingNumber,
        status: newBooking.status,
        vendorId: newBooking.vendorId,
      },
      [customerUser?.id, userId]
    );

    sendSuccess(res, { order: stripStartOtp(newBooking) }, 201);
  } catch (err: any) {
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

function isDeskWriteConflict(err: any): boolean {
  const msg = String(err?.message || '');
  return (
    err?.code === 'P2034' ||
    err?.code === 112 ||
    Boolean(err?.errorLabels?.includes?.('TransientTransactionError')) ||
    /write conflict|deadlock|transaction.*aborted|TransientTransactionError/i.test(msg)
  );
}

/** Pro GPS pings write the same EmployeeProfile row the desk claim stamps. Retry the aborted transaction. */
async function retryDeskWriteConflict<T>(run: () => Promise<T>, attempts = 4): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await run();
    } catch (err: any) {
      if (
        attempt >= attempts ||
        err?.code === 'SLOT_TAKEN' ||
        err?.code === 'EXPERT_BUSY' ||
        err?.code === 'EXPERT_REQUIRED' ||
        err?.code === 'ASSIGNMENT_FAILED' ||
        !isDeskWriteConflict(err)
      ) {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, 150 * attempt));
    }
  }
}

export const createHubBooking = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    const {
      customerName,
      customerPhone,
      customerEmail,
      serviceId,
      serviceName,
      packageId,
      scheduledDate,
      scheduledTimeSlot,
      scheduledStartAt,
      scheduledEndAt,
      slotType,
      cartGroupId,
      cartGroupIndex,
      addressId: requestedAddressId,
      addressLine1,
      city,
      landmark,
      mapsUrl,
      latitude,
      longitude,
      notes,
      source,
      vendorId: requestedVendorId,
      employeeId,
      leadId,
    } = req.body;

    const actor = await resolvePortalActor(userId);
    const { user, isManager, isSalesManager } = actor;
    // Desk/hub orders: BOM + Sales Manager only (not Partner Vendor, BD, or Pros).
    const canCreateDesk = isManager || isSalesManager;
    if (!actor.user || !canCreateDesk) {
      sendError(
        res,
        'FORBIDDEN',
        'Only a Business Operation Manager or Sales Manager can create a desk booking',
        403
      );
      return;
    }

    if (source === 'SALES_MANAGER' && !isSalesManager && !isManager) {
      sendError(res, 'FORBIDDEN', 'Only a Sales Manager can create Sales Manager bookings', 403);
      return;
    }

    const hubs = await assignedHubsForActor(actor);
    if (hubs.length === 0) {
      sendError(res, 'HUB_NOT_ASSIGNED', 'You are not assigned to a fulfillment hub', 403);
      return;
    }

    let targetVendorId = actor.vendorId as string;
    if (isManager) {
      if (requestedVendorId) {
        if (!hubs.some((hub) => hub.id === requestedVendorId)) {
          sendError(res, 'FORBIDDEN', 'You can only assign this order to a hub you are assigned to', 403);
          return;
        }
        targetVendorId = requestedVendorId;
      } else {
        targetVendorId = hubs[0].id;
      }
    } else if (requestedVendorId && requestedVendorId !== actor.vendorId) {
      sendError(res, 'FORBIDDEN', 'You can only create orders for your own hub', 403);
      return;
    }

    if (leadId) {
      try {
        const { assertLeadConvertible } = await import('./customer-lead.controller');
        await assertLeadConvertible({
          leadId: String(leadId),
          vendorId: targetVendorId,
          isManager,
        });
      } catch (leadErr: any) {
        sendError(res, leadErr.code || 'BAD_REQUEST', leadErr.message, leadErr.status || 400);
        return;
      }
    }

    const assigned = await resolveAssignedHubService(serviceId || undefined, serviceName, targetVendorId);
    if (!assigned) {
      sendError(
        res,
        'SERVICE_NOT_ASSIGNED',
        'Select a service that Super Admin has assigned to this hub',
        400
      );
      return;
    }
    const { service, price: hubSellPrice } = assigned;

    let bookedPackageId: string | null = null;
    let bookedPrice = hubSellPrice;
    const requestedPackageId = String(packageId || '').trim();
    if (requestedPackageId) {
      const pkg = await prisma.servicePackage.findFirst({
        where: {
          id: requestedPackageId,
          serviceId: service.id,
          isActive: true,
          hubPackageConfigs: { some: { vendorId: targetVendorId, isActive: true } },
        },
        select: {
          id: true,
          parentPackageId: true,
          discountedPrice: true,
          originalPrice: true,
          price: true,
          unitCount: true,
        },
      });
      if (!pkg) {
        sendError(
          res,
          'SERVICE_NOT_ASSIGNED',
          'That package is not enabled for this hub',
          400
        );
        return;
      }
      bookedPackageId = pkg.id;
      const catalogPrice = toMoney(pkg.discountedPrice || pkg.price || pkg.originalPrice || hubSellPrice);
      if (pkg.parentPackageId) {
        const { resolveHubOptionSellPrice } = await import('../services/hub-pricing.service');
        bookedPrice = toMoney(await resolveHubOptionSellPrice({
          vendorId: targetVendorId,
          pkg,
          fallback: asDecimal(catalogPrice),
        }));
      } else {
        bookedPrice = catalogPrice;
      }
    }

    // Optional employeeId: must be a hub WP catalog-tagged for this package/category.
    let technicianToAssign: { id: string; userId: string } | null = null;
    if (employeeId) {
      const technician = await prisma.employeeProfile.findFirst({
        where: {
          vendorId: targetVendorId,
          expertKind: 'SERVICE_PROFESSIONAL',
          OR: [{ id: employeeId }, { userId: employeeId }],
        },
        select: {
          id: true,
          userId: true,
          isAvailable: true,
          acceptingRequests: true,
          hubCheckedInAt: true,
          user: { select: { name: true } },
        },
      });
      if (!technician) {
        sendError(res, 'FORBIDDEN', 'You can only assign this order to a Working Professional in your hub', 403);
        return;
      }
      const { isEmployeeEligibleForCatalog } = await import('../services/tag.eligibility');
      const eligible = await isEmployeeEligibleForCatalog({
        employeeId: technician.id,
        vendorId: targetVendorId,
        categoryId: service.categoryId,
        subCategoryId: service.subCategoryId,
        packageId: bookedPackageId,
      });
      if (!eligible) {
        sendError(
          res,
          'EXPERT_NOT_ELIGIBLE',
          `${technician.user.name || 'This professional'} is not assigned to this service category or package`,
          400
        );
        return;
      }
      // Assign even if not checked in / online — pro sees the order, then checks in to work.
      technicianToAssign = { id: technician.id, userId: technician.userId };
    }

    const today = new Date().toISOString().slice(0, 10);
    const slotDate = scheduledDate || today;
    const slotTime = scheduledTimeSlot || '10:00 AM - 12:00 PM';

    // At least one of phone / email (schema refine). Provision a real customer account
    // so they can install the app, log in with the same contact, and see order + PINs.
    const phoneRaw = String(customerPhone || '').trim();
    const emailRaw = String(customerEmail || '').trim().toLowerCase();
    const phoneNorm = phoneRaw ? normalizeIndianMobile(phoneRaw) : null;
    // Customer-app login stores / matches the 10-digit local mobile (not 91…).
    const clean10 = phoneNorm?.valid ? phoneNorm.clean10Digit! : '';
    const cleanPhone = clean10 || null;
    const realEmail =
      emailRaw && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailRaw) && !emailRaw.endsWith('@hub.servfex.local')
        ? emailRaw
        : null;
    if (!cleanPhone && !realEmail) {
      sendError(res, 'BAD_REQUEST', 'Enter customer mobile number or email (at least one is required)', 400);
      return;
    }
    const accountEmail = realEmail || phonePlaceholderEmail(clean10 || String(Date.now()).slice(-10));

    const customerUser = await prisma.$transaction(async (tx) => {
      const orClauses: Array<{ phone?: string; email?: string }> = [];
      if (cleanPhone) {
        orClauses.push({ phone: cleanPhone });
        orClauses.push({ phone: `91${cleanPhone}` });
        orClauses.push({ phone: `+91${cleanPhone}` });
      }
      if (realEmail) orClauses.push({ email: realEmail });
      orClauses.push({ email: accountEmail });

      const existing = await tx.user.findFirst({
        where: {
          deletedAt: null,
          role: 'CUSTOMER',
          OR: orClauses,
        },
        include: { customerProfile: true, addresses: true },
      });

      if (existing) {
        if (!existing.customerProfile) {
          await tx.customerProfile.create({ data: { userId: existing.id } });
        }
        // Backfill missing contact so app login with either channel works.
        const placeholderEmail =
          !existing.email ||
          existing.email.endsWith('@hub.servfex.local') ||
          existing.email.endsWith('@phone.servfex.com') ||
          existing.email.includes('@servfex.phone');
        await tx.user.update({
          where: { id: existing.id },
          data: {
            name: existing.name?.trim() ? existing.name : customerName,
            ...(cleanPhone && !existing.phone ? { phone: cleanPhone } : {}),
            ...(realEmail && placeholderEmail ? { email: realEmail } : {}),
          },
        });
        return tx.user.findUniqueOrThrow({
          where: { id: existing.id },
          include: { customerProfile: true, addresses: true },
        });
      }

      return tx.user.create({
        data: {
          name: customerName,
          email: accountEmail,
          phone: cleanPhone,
          role: 'CUSTOMER',
          status: 'ACTIVE',
          isVerified: false,
          customerProfile: { create: {} },
        },
        include: { customerProfile: true, addresses: true },
      });
    });

    const recentDuplicate = await prisma.booking.findFirst({
      where: {
        vendorId: targetVendorId,
        customerId: customerUser.customerProfile!.id,
        serviceId: service.id,
        scheduledDate: slotDate,
        createdAt: { gte: new Date(Date.now() - 2 * 60 * 1000) },
        status: { notIn: ['CANCELLED', 'DECLINED'] },
      },
      orderBy: { createdAt: 'desc' },
    });
    if (recentDuplicate) {
      if (leadId) {
        try {
          const { attachConvertedLead } = await import('./customer-lead.controller');
          await attachConvertedLead({
            leadId: String(leadId),
            bookingId: recentDuplicate.id,
            bookingNumber: recentDuplicate.bookingNumber,
            vendorId: targetVendorId,
            actorUserId: userId,
            isManager,
          });
        } catch (leadErr: any) {
          sendError(res, leadErr.code || 'BAD_REQUEST', leadErr.message, leadErr.status || 400);
          return;
        }
      }
      sendSuccess(res, { order: stripStartOtp(recentDuplicate), duplicate: true }, 200);
      return;
    }

    const bookingSource =
      isSalesManager || source === 'SALES_MANAGER'
        ? 'SALES_MANAGER'
        : source === 'EXPERT_TEAM'
          ? 'EXPERT_TEAM'
          : 'PHONE_HUB';
    const addressSource = bookingSource === 'SALES_MANAGER' ? 'DESK_SALES' : 'DESK_BOM';

    // Desk bookings are always treated as in-radius — never fail for coverage / pinpoint.
    const hubCoords = await prisma.vendorProfile.findUnique({
      where: { id: targetVendorId },
      select: { latitude: true, longitude: true },
    });
    const stampLat =
      Number.isFinite(Number(latitude)) && Number(latitude) !== 0
        ? Number(latitude)
        : Number.isFinite(Number(hubCoords?.latitude))
          ? Number(hubCoords!.latitude)
          : 17.385;
    const stampLng =
      Number.isFinite(Number(longitude)) && Number(longitude) !== 0
        ? Number(longitude)
        : Number.isFinite(Number(hubCoords?.longitude))
          ? Number(hubCoords!.longitude)
          : 78.4867;

    let address: {
      id: string;
      addressLine1: string;
      city: string;
      latitude: number | null;
      longitude: number | null;
    };

    const existingAddressId = String(requestedAddressId || '').trim();
    if (existingAddressId) {
      const linked = await prisma.userAddress.findFirst({
        where: { id: existingAddressId, userId: customerUser.id },
        select: { id: true, addressLine1: true, city: true, latitude: true, longitude: true },
      });
      if (!linked) {
        sendError(res, 'BAD_REQUEST', 'Selected address was not found for this customer', 400);
        return;
      }
      address = linked;
    } else {
      const line = String(addressLine1 || '').trim();
      if (line.length < 3) {
        sendError(res, 'BAD_REQUEST', 'Enter plot / location details for the customer address', 400);
        return;
      }
      const resolvedCity = cityFromAddress(line, city);
      address = await prisma.userAddress.create({
        data: {
          userId: customerUser.id,
          label: 'Service Address',
          addressLine1: line,
          city: resolvedCity,
          state: resolvedCity,
          postalCode: '000000',
          landmark: landmark || mapsUrl || null,
          latitude: stampLat,
          longitude: stampLng,
          isDefault: customerUser.addresses.length === 0,
          source: addressSource as any,
        },
      });
    }

    const serviceLat =
      Number.isFinite(Number(address.latitude)) && Number(address.latitude) !== 0
        ? Number(address.latitude)
        : stampLat;
    const serviceLng =
      Number.isFinite(Number(address.longitude)) && Number(address.longitude) !== 0
        ? Number(address.longitude)
        : stampLng;
    const serviceFormatted =
      String(address.addressLine1 || addressLine1 || '').trim() || 'Desk service address';

    const bookingNumber = `SFX-${Date.now().toString().slice(-6)}-${Math.floor(100 + Math.random() * 900)}`;

    let timedStart: Date | null = null;
    let timedEnd: Date | null = null;
    if (scheduledStartAt && scheduledEndAt) {
      timedStart = new Date(String(scheduledStartAt));
      timedEnd = new Date(String(scheduledEndAt));
      if (Number.isNaN(timedStart.getTime()) || Number.isNaN(timedEnd.getTime()) || !(timedEnd > timedStart)) {
        sendError(res, 'BAD_REQUEST', 'Selected slot window is invalid', 400);
        return;
      }
    }

    // Same capacity pool as customer Book — if the app already took this window, desk cannot.
    if (timedStart && timedEnd && service.categoryId) {
      try {
        const { resolveRequiredProfessionals } = await import('../services/tag.eligibility');
        const required = await resolveRequiredProfessionals({
          vendorId: targetVendorId,
          packageId: bookedPackageId,
        });
        await assertTimedSlotCapacity({
          vendorId: targetVendorId,
          categoryId: service.categoryId,
          subCategoryId: service.subCategoryId,
          packageId: bookedPackageId,
          startAt: timedStart,
          endAt: timedEnd,
          required,
        });
      } catch (capErr: any) {
        if (capErr?.code === 'SLOT_TAKEN') {
          sendError(
            res,
            'SLOT_TAKEN',
            'That slot was just taken by a customer or another desk booking. Pick another free start.',
            409
          );
          return;
        }
        throw capErr;
      }
    }

    const { resolveExpertPayoutMoney } = await import('../services/vendor-expert-share.service');
    const deskExpertPayout = await resolveExpertPayoutMoney(
      targetVendorId,
      bookedPackageId,
      bookedPrice
    );

    // Atomic create+claim: desk jobs never persist as unassigned PENDING
    // (DIRECT_EXPERT skips offer-rotation, so orphans would sit forever).
    const deskCreateInclude = {
      customer: { include: { user: { select: { name: true, phone: true } } } },
      service: true,
      address: true,
      employee: { include: { user: { select: { name: true, phone: true } } } },
    } as const;

    const createReason =
      bookingSource === 'SALES_MANAGER'
        ? 'Sales Manager created this customer booking'
        : bookingSource === 'PHONE_HUB'
          ? 'Phone / hub desk booking created by Operations Manager'
          : 'Expert team created this booking after a customer visit';

    let finalBooking: any;
    try {
      if (!technicianToAssign && !(timedStart && timedEnd && service.categoryId)) {
        sendError(
          res,
          'EXPERT_REQUIRED',
          'Select a professional or a timed slot so a free tagged expert can be auto-assigned.',
          400
        );
        return;
      }

      // Heavy catalog/eligibility work stays OUTSIDE the interactive tx (Mongo Atlas latency
      // was blowing the default 5s timeout and surfacing raw Prisma errors on Place order).
      let requiredCrew = 1;
      if (!technicianToAssign && timedStart && timedEnd && service.categoryId) {
        const { resolveRequiredProfessionals } = await import('../services/tag.eligibility');
        requiredCrew = await resolveRequiredProfessionals({
          vendorId: targetVendorId,
          packageId: bookedPackageId,
        });
      }

      if (technicianToAssign) {
        const { findApprovedLeaveCoveringDate } = await import('../services/leave.service');
        const leave = await findApprovedLeaveCoveringDate(
          technicianToAssign.id,
          timedStart ? ymdInBookingTz(timedStart) : String(slotDate || ymdInBookingTz())
        );
        if (leave) {
          sendError(res, 'EXPERT_ON_LEAVE', `Selected professional is on leave from ${leave.startDateYmd} to ${leave.endDateYmd}`, 409);
          return;
        }
      }
      if (technicianToAssign && timedStart && timedEnd) {
        const clash = await prisma.booking.findFirst({
          where: {
            status: {
              in: ['PENDING', 'ACCEPTED', 'ASSIGNED', 'ON_THE_WAY', 'ARRIVED', 'IN_PROGRESS'],
            },
            OR: [
              { employeeId: technicianToAssign.id },
              { helperEmployeeId: technicianToAssign.id },
              { extraCrewEmployeeIds: { has: technicianToAssign.id } },
              {
                crewMembers: {
                  some: { employeeId: technicianToAssign.id, status: CrewMemberStatus.ASSIGNED },
                },
              },
            ],
            scheduledStartAt: { lt: timedEnd },
            scheduledEndAt: { gt: timedStart },
          },
          select: { id: true, bookingNumber: true },
        });
        if (clash) {
          sendError(
            res,
            'EXPERT_BUSY',
            `Selected professional already has overlapping booking ${clash.bookingNumber || ''}`.trim(),
            409
          );
          return;
        }
      }

      const createdId = await retryDeskWriteConflict(() => prisma.$transaction(
        async (tx) => {
          let crewIds: string[] = [];
          let method: AssignmentMethod = AssignmentMethod.AUTO;

          if (technicianToAssign) {
            crewIds = [technicianToAssign.id];
            method = AssignmentMethod.PROVIDER;
          } else {
            crewIds = await claimFreeCrewOrThrow({
              tx,
              vendorId: targetVendorId,
              categoryId: service.categoryId!,
              subCategoryId: service.subCategoryId,
              packageId: bookedPackageId,
              startAt: timedStart!,
              endAt: timedEnd!,
              required: requiredCrew,
              preferCheckedIn: false,
            });
            if (crewIds.length < 1) {
              throw Object.assign(
                new Error(
                  'No free professional tagged for this service in that slot. Pick another slot or choose an expert.'
                ),
                { code: 'SLOT_TAKEN', httpStatus: 409 }
              );
            }
          }

          // Stamp the pro first. A later GPS ping on the same row can abort the claim.
          if (crewIds.length > 0) {
            await tx.employeeProfile.updateMany({
              where: { id: { in: crewIds } },
              data: { lastAssignedAt: new Date() },
            });
          }

          const booking = await tx.booking.create({
            data: {
              bookingNumber,
              customerId: customerUser.customerProfile!.id,
              serviceId: service.id,
              packageId: bookedPackageId,
              addressId: address.id,
              vendorId: targetVendorId,
              scheduledDate: slotDate,
              scheduledTimeSlot: slotTime,
              scheduledStartAt: timedStart,
              scheduledEndAt: timedEnd,
              slotType: slotType === 'EXPRESS' ? 'EXPRESS' : 'NORMAL',
              ...(cartGroupId ? { cartGroupId: String(cartGroupId) } : {}),
              ...(typeof cartGroupIndex === 'number' ? { cartGroupIndex } : {}),
              status: 'ASSIGNED',
              employeeId: crewIds[0],
              helperEmployeeId: crewIds[1] || null,
              helperTaggedAt: crewIds[1] ? new Date() : null,
              assignmentMethod: method,
              assignedAt: new Date(),
              basePrice: bookedPrice,
              taxes: toMoney(0),
              totalAmount: bookedPrice,
              expertPayout: deskExpertPayout,
              notes: notes || null,
              bookingSource,
              assignmentStrategy: 'DIRECT_EXPERT',
              dispatchDueAt: null,
              outOfRadiusDispatch: false,
              serviceLatitude: serviceLat,
              serviceLongitude: serviceLng,
              serviceFormattedAddress: serviceFormatted,
              serviceLocationNote: mapsUrl || null,
              serviceLocationConfirmedAt: new Date(),
              qrChallengeToken: generateStartOtp(),
              qrChallengeExpiresAt: new Date(Date.now() + env.START_OTP_EXPIRY_MINUTES * 60 * 1000),
              statusHistory: {
                create: {
                  newStatus: 'ASSIGNED',
                  changedBy: userId,
                  changedByRole: (user?.role as any) || 'OPERATIONS_MANAGER',
                  reason: createReason,
                },
              },
            },
          });

          await writeCrewAssignmentInTx(tx, {
            bookingId: booking.id,
            employeeIds: crewIds,
            assignedBy: userId,
            method,
            oldStatus: 'ASSIGNED',
            createStatusHistory: false,
          });

          return booking.id;
        },
        { maxWait: 15_000, timeout: 45_000 }
      ));

      finalBooking = await prisma.booking.findUniqueOrThrow({
        where: { id: createdId },
        include: deskCreateInclude,
      });
    } catch (createErr: any) {
      if (
        createErr?.code === 'SLOT_TAKEN' ||
        createErr?.code === 'EXPERT_BUSY' ||
        createErr?.code === 'EXPERT_REQUIRED' ||
        createErr?.code === 'ASSIGNMENT_FAILED'
      ) {
        sendError(
          res,
          createErr.code,
          createErr.message ||
            'No free professional tagged for this service in that slot. Pick another slot or choose an expert.',
          createErr.httpStatus || 409
        );
        return;
      }
      if (createErr instanceof DispatchError) {
        sendError(res, createErr.code, createErr.message, createErr.httpStatus);
        return;
      }
      const msg = String(createErr?.message || '');
      if (
        createErr?.code === 'P2028' ||
        /transaction already closed|expired transaction|interactive transaction timeout/i.test(msg)
      ) {
        sendError(
          res,
          'ASSIGNMENT_TIMEOUT',
          'Booking timed out while assigning a professional. Please try Place order again.',
          503
        );
        return;
      }
      if (isDeskWriteConflict(createErr)) {
        sendError(
          res,
          'ASSIGNMENT_CONFLICT',
          'The professional was updated at the same moment. Please try Place order again.',
          503
        );
        return;
      }
      throw createErr;
    }

    if (!finalBooking?.employeeId) {
      if (finalBooking?.id) {
        await prisma.booking.delete({ where: { id: finalBooking.id } }).catch(() => undefined);
      }
      sendError(
        res,
        'ASSIGNMENT_FAILED',
        'Booking could not be assigned to a professional. Try another slot or expert.',
        409
      );
      return;
    }

    const vendorOwner = await prisma.vendorProfile.findUnique({
      where: { id: targetVendorId },
      select: { userId: true },
    });
    const technicianUserId = finalBooking.employee?.userId || technicianToAssign?.userId || null;

    let hubProfessionalUserIds: string[] = [];
    if (!technicianUserId) {
      const hubProfessionals = await prisma.employeeProfile.findMany({
        where: {
          vendorId: targetVendorId,
          expertKind: 'SERVICE_PROFESSIONAL',
          user: { status: 'ACTIVE', deletedAt: null },
        },
        select: { userId: true },
      });
      hubProfessionalUserIds = hubProfessionals.map((emp) => emp.userId);
    }

    const realtimeTargets = [
      customerUser.id,
      userId,
      vendorOwner?.userId,
      technicianUserId,
      ...hubProfessionalUserIds,
    ].filter(Boolean) as string[];

    emitBookingEvent(
      'booking:new',
      {
        bookingId: finalBooking.id,
        bookingNumber: finalBooking.bookingNumber,
        status: finalBooking.status,
        vendorId: finalBooking.vendorId,
        reason: technicianUserId ? 'DESK_ORDER_ASSIGNED' : 'DESK_ORDER_CREATED',
      },
      realtimeTargets
    );
    if (technicianUserId) {
      emitUserEvent('booking:assignment', { bookingId: finalBooking.id, reason: 'DESK_ASSIGNED' }, [technicianUserId]);
    }

    const pushTargets = [...new Set(
      [vendorOwner?.userId, technicianUserId, ...hubProfessionalUserIds].filter(Boolean) as string[]
    )];
    void prisma.notification
      .createMany({
        data: pushTargets.map((targetUserId) => ({
          title: `New order #${finalBooking.bookingNumber}`,
          message: `${service.name} for ${customerName} is ready now.`,
          target: 'SPECIFIC_USER' as const,
          targetUserId,
        })),
      })
      .catch((err) => console.warn('[DeskBooking] notification write failed', err?.message || err));
    void sendPushToUserIds(pushTargets, {
      title: `New order #${finalBooking.bookingNumber}`,
      body: `${service.name} for ${customerName}. Open ServFex now.`,
      data: { bookingId: finalBooking.id, type: 'booking:new' },
    }).catch((err) => console.warn('[DeskBooking] push failed', err?.message || err));

    if (leadId && finalBooking?.id) {
      try {
        const { attachConvertedLead } = await import('./customer-lead.controller');
        await attachConvertedLead({
          leadId: String(leadId),
          bookingId: finalBooking.id,
          bookingNumber: finalBooking.bookingNumber,
          vendorId: targetVendorId,
          actorUserId: userId,
          isManager,
        });
      } catch (leadErr: any) {
        sendError(res, leadErr.code || 'BAD_REQUEST', leadErr.message, leadErr.status || 400);
        return;
      }
    }

    sendSuccess(res, { order: stripStartOtp(finalBooking) }, 201);
  } catch (err: any) {
    if (err instanceof DispatchError) {
      sendError(res, err.code, err.message, err.httpStatus);
      return;
    }
    if (isDeskWriteConflict(err)) {
      sendError(
        res,
        'ASSIGNMENT_CONFLICT',
        'The professional was updated at the same moment. Please try Place order again.',
        503
      );
      return;
    }
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

export const customerReviewSchema = z.object({
  rating: z.number().int().min(1).max(5),
  comment: z.string().max(500).optional(),
});

export const submitCustomerReviewByPro = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    const id = req.params.id as string;
    const rating = Number(req.body?.rating);
    const comment = typeof req.body?.comment === 'string' ? req.body.comment.trim() : '';

    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: { employeeProfile: true },
    });
    if (!user?.employeeProfile) {
      sendError(res, 'FORBIDDEN', 'Only the assigned professional can review the customer', 403);
      return;
    }

    const booking = await prisma.booking.findFirst({
      where: {
        id,
        OR: [
          { employeeId: user.employeeProfile.id },
          { helperEmployeeId: user.employeeProfile.id },
          { extraCrewEmployeeIds: { has: user.employeeProfile.id } },
        ],
      },
    });
    if (!booking) {
      sendError(res, 'NOT_FOUND', 'Order not found or not assigned to you', 404);
      return;
    }

    const { loadVisitChain } = await import('../services/booking-visit-chain');
    const chain = await loadVisitChain(id);
    const members = chain.length >= 1 ? chain : [booking];
    if (members.some((row) => row.status !== 'COMPLETED')) {
      sendError(res, 'BAD_REQUEST', 'Customer review opens after the whole booking is completed', 400);
      return;
    }
    const unpaid = members.some((row) => row.paymentStatus !== 'PAID' && !row.cashCollectedAt);
    if (unpaid) {
      sendError(res, 'BAD_REQUEST', 'Customer review opens after payment is completed', 400);
      return;
    }
    if (members.some((row) => (row as any).proCustomerReviewedAt)) {
      sendError(res, 'BAD_REQUEST', 'You have already reviewed this customer for this booking', 400);
      return;
    }

    const reviewedAt = new Date();
    await prisma.booking.updateMany({
      where: { id: { in: members.map((row) => row.id) } },
      data: {
        proCustomerRating: rating,
        proCustomerComment: comment || null,
        proCustomerReviewedAt: reviewedAt,
      },
    });

    sendSuccess(res, {
      rating,
      comment: comment || null,
      reviewedAt: reviewedAt.toISOString(),
    }, 201);
  } catch (err: any) {
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

export const submitVendorFeedback = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    const { rating, comment, feedbackType, employeeId } = req.body;

    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: { vendorProfile: true, employeeProfile: true },
    });

    let targetEmployeeId = employeeId;
    if (!targetEmployeeId) {
      if (user?.employeeProfile) {
        targetEmployeeId = user.employeeProfile.id;
      } else if (user?.vendorProfile) {
        const emp = await prisma.employeeProfile.findFirst({
          where: { vendorId: user.vendorProfile.id },
        });
        targetEmployeeId = emp?.id;
      }
    }

    if (!targetEmployeeId) {
      const emp = await prisma.employeeProfile.findFirst();
      targetEmployeeId = emp?.id;
    }

    if (!targetEmployeeId) {
      sendError(res, 'BAD_REQUEST', 'No employee found for feedback target', 400);
      return;
    }

    const feedback = await prisma.employeeFeedback.create({
      data: {
        employeeId: targetEmployeeId,
        userId,
        rating: rating || 5,
        comment: comment || '',
        feedbackType: feedbackType || 'General Experience',
      },
      include: {
        employee: { include: { user: true } },
        user: true,
      },
    });

    sendSuccess(res, { feedback }, 201);
  } catch (err: any) {
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

export const getVendorFeedback = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: { vendorProfile: true, employeeProfile: true },
    });

    let where: any = {};
    if (user?.employeeProfile) {
      where = { employeeId: user.employeeProfile.id };
    } else if (user?.vendorProfile) {
      where = { employee: { vendorId: user.vendorProfile.id } };
    }

    const feedback = await prisma.employeeFeedback.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      include: {
        employee: { include: { user: true } },
        user: true,
      },
    });

    sendSuccess(res, { feedback }, 200);
  } catch (err: any) {
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

const MAX_OFFER_CAMPAIGNS_PER_DAY = 5;

export const sendCustomerOfferSchema = z.object({
  title: z.string().min(3, 'Offer title is required').max(80),
  message: z.string().min(8, 'Offer message is required').max(280),
  serviceId: z.string().uuid().optional(),
});

/**
 * Partner (VENDOR) sends a promotional offer to their customers.
 * Falls back to all active customers if the partner has no booking history yet.
 */
export const sendCustomerOffer = async (req: Request, res: Response): Promise<void> => {
  try {
    if (req.user!.role !== 'VENDOR') {
      sendError(res, 'FORBIDDEN', 'Only the partner account can send customer offers', 403);
      return;
    }

    const userId = req.user!.userId;
    const { title, message, serviceId } = req.body as {
      title: string;
      message: string;
      serviceId?: string;
    };

    const vendorProfile = await prisma.vendorProfile.findUnique({
      where: { userId },
      include: { user: true },
    });

    if (!vendorProfile) {
      sendError(res, 'NOT_FOUND', 'Vendor profile not found', 404);
      return;
    }

    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const recentCampaigns = await prisma.offerCampaign.count({
      where: {
        vendorUserId: userId,
        createdAt: { gte: since },
      },
    });

    if (recentCampaigns >= MAX_OFFER_CAMPAIGNS_PER_DAY) {
      sendError(
        res,
        'RATE_LIMITED',
        `You can send up to ${MAX_OFFER_CAMPAIGNS_PER_DAY} customer offers per day`,
        429
      );
      return;
    }

    let catalogServiceId: string | null = null;
    if (serviceId) {
      const vendorService = await prisma.vendorService.findFirst({
        where: {
          vendorId: vendorProfile.id,
          OR: [{ id: serviceId }, { serviceId }],
        },
        select: { serviceId: true },
      });
      if (vendorService) {
        catalogServiceId = vendorService.serviceId;
      } else {
        const catalogService = await prisma.service.findFirst({
          where: { id: serviceId, deletedAt: null },
          select: { id: true },
        });
        if (!catalogService) {
          sendError(res, 'BAD_REQUEST', 'Selected service was not found', 400);
          return;
        }
        catalogServiceId = catalogService.id;
      }
    }

    const bookings = await prisma.booking.findMany({
      where: { vendorId: vendorProfile.id },
      select: {
        customer: { select: { userId: true } },
      },
    });

    let recipientIds = [
      ...new Set(
        bookings
          .map((booking) => booking.customer?.userId)
          .filter((id): id is string => Boolean(id))
      ),
    ];

    if (recipientIds.length === 0) {
      const customers = await prisma.user.findMany({
        where: {
          role: 'CUSTOMER',
          status: 'ACTIVE',
          deletedAt: null,
        },
        select: { id: true },
        take: 5000,
      });
      recipientIds = customers.map((customer) => customer.id);
    }

    if (recipientIds.length === 0) {
      sendError(res, 'NOT_FOUND', 'No customers are available to receive this offer yet', 404);
      return;
    }

    const senderName = vendorProfile.companyName || vendorProfile.user.name || 'ServFex Partner';

    await prisma.notification.createMany({
      data: recipientIds.map((targetUserId) => ({
        title,
        message,
        target: 'SPECIFIC_USER' as const,
        targetUserId,
        type: 'OFFER',
        senderUserId: userId,
        senderName,
        serviceId: catalogServiceId,
      })),
    });

    const campaign = await prisma.offerCampaign.create({
      data: {
        vendorUserId: userId,
        vendorId: vendorProfile.id,
        title,
        message,
        serviceId: catalogServiceId,
        recipientCount: recipientIds.length,
      },
    });

    const delivered = await sendPushToUserIds(recipientIds, {
      title,
      body: message,
      data: {
        type: 'OFFER',
        serviceId: catalogServiceId || '',
        senderName,
        campaignId: campaign.id,
      },
    });

    sendSuccess(
      res,
      {
        campaignId: campaign.id,
        recipientCount: recipientIds.length,
        delivered,
      },
      201
    );
  } catch (err: any) {
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

async function findHubScopedBookingForManager(params: {
  bookingId: string;
  userId: string;
  req: Request;
}) {
  const actor = await resolvePortalActor(params.userId);
  if (!actor.isVendor && !actor.isManager) {
    return { error: { code: 'FORBIDDEN', message: 'Only hub managers can manage booking slots', status: 403 } as const };
  }

  let hubIds: string[];
  try {
    ({ hubIds } = await scopedHubIdsForActor(actor, readRequestedHubVendorId(params.req)));
  } catch (scopeErr: any) {
    return {
      error: {
        code: scopeErr.code || 'FORBIDDEN',
        message: scopeErr.message,
        status: scopeErr.status || 403,
      } as const,
    };
  }
  if (hubIds.length === 0) {
    return {
      error: {
        code: 'HUB_NOT_ASSIGNED',
        message: 'This manager is not assigned to a local provider hub yet',
        status: 403,
      } as const,
    };
  }

  const booking = await prisma.booking.findFirst({
    where: {
      id: params.bookingId,
      vendorId: hubIds.length === 1 ? hubIds[0] : { in: hubIds },
    },
    include: {
      service: {
        select: {
          id: true,
          name: true,
          durationText: true,
          categoryId: true,
          subCategoryId: true,
        },
      },
      package: {
        select: {
          id: true,
          name: true,
          duration: true,
          durationMinutes: true,
        },
      },
      employee: { select: { id: true, userId: true } },
      helperEmployee: { select: { id: true, userId: true } },
      crewMembers: {
        where: { status: 'ASSIGNED' },
        select: { employee: { select: { userId: true } } },
      },
    },
  });

  if (!booking) {
    return { error: { code: 'NOT_FOUND', message: 'Order not found', status: 404 } as const };
  }

  return { booking, actor };
}

export const cancelHubOrder = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    const id = req.params.id as string;
    const { reason } = req.body as z.infer<typeof cancelHubOrderSchema>;
    const scoped = await findHubScopedBookingForManager({ bookingId: id, userId, req });
    if ('error' in scoped && scoped.error) {
      sendError(res, scoped.error.code, scoped.error.message, scoped.error.status);
      return;
    }
    const booking = scoped.booking!;

    if (booking.status === 'CANCELLED') {
      sendSuccess(res, { order: booking, alreadyCancelled: true }, 200);
      return;
    }
    if (booking.status === 'COMPLETED') {
      sendError(res, 'CANNOT_CANCEL', 'Completed bookings cannot be cancelled', 400);
      return;
    }
    if (!HUB_CANCELABLE_STATUSES.includes(booking.status)) {
      sendError(
        res,
        'CANNOT_CANCEL',
        `Cannot cancel a booking that is ${booking.status.toLowerCase().replace(/_/g, ' ')}`,
        400
      );
      return;
    }

    const { loadVisitChain } = await import('../services/booking-visit-chain');
    const chain = await loadVisitChain(id);
    const members = chain.length >= 1 ? chain : [booking];
    const targets = members.filter((row) => HUB_CANCELABLE_STATUSES.includes(row.status as BookingStatus));
    if (!targets.some((row) => row.id === booking.id)) {
      sendError(res, 'CANNOT_CANCEL', 'This booking can no longer be cancelled', 400);
      return;
    }

    const cancelReason = reason.trim();
    if (cancelReason.length < 3) {
      sendError(res, 'BAD_REQUEST', 'Cancellation reason is required', 400);
      return;
    }
    const changedByRole = (scoped.actor?.user?.role as any) || 'OPERATIONS_MANAGER';
    const updated = await prisma.$transaction(async (tx) => {
      for (const row of targets) {
        await tx.booking.update({
          where: { id: row.id },
          data: {
            status: 'CANCELLED',
            cancellationReason: cancelReason,
            statusHistory: {
              create: {
                oldStatus: row.status as BookingStatus,
                newStatus: 'CANCELLED',
                changedBy: userId,
                changedByRole,
                reason: cancelReason,
              },
            },
          },
        });
      }
      return tx.booking.findUniqueOrThrow({
        where: { id },
        include: ORDER_LIST_INCLUDE,
      });
    });

    for (const row of targets) {
      await releaseBookingCoins(row.id).catch(() => undefined);
      await releaseDispatchOnCancel(row.id);
      void emitBookingRefresh(row.id, { reason: 'CANCELLED' });
    }
    sendSuccess(
      res,
      {
        order: sanitizeOrderForViewer(updated, {
          isVendor: !!scoped.actor?.isVendor,
          isManager: !!scoped.actor?.isManager,
        }),
      },
      200
    );
  } catch (err: any) {
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

/**
 * BOM Hold: park a hub booking with no calendar slot until Schedule (same UI as Reschedule).
 * Clears the timed window + assignment so capacity frees immediately. Status → ON_HOLD.
 */
export const holdHubOrder = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    const id = req.params.id as string;
    const scoped = await findHubScopedBookingForManager({ bookingId: id, userId, req });
    if ('error' in scoped && scoped.error) {
      sendError(res, scoped.error.code, scoped.error.message, scoped.error.status);
      return;
    }
    const booking = scoped.booking!;

    if (booking.status === 'ON_HOLD') {
      const already = await prisma.booking.findUnique({
        where: { id },
        include: ORDER_LIST_INCLUDE,
      });
      sendSuccess(
        res,
        {
          order: sanitizeOrderForViewer(already || booking, {
            isVendor: !!scoped.actor?.isVendor,
            isManager: !!scoped.actor?.isManager,
          }),
          alreadyHeld: true,
        },
        200
      );
      return;
    }

    if (!HUB_HOLDABLE_STATUSES.includes(booking.status)) {
      sendError(
        res,
        'CANNOT_HOLD',
        `Cannot hold a booking that is ${booking.status.toLowerCase().replace(/_/g, ' ')}`,
        400
      );
      return;
    }

    const previousSlot = `${booking.scheduledDate} (${booking.scheduledTimeSlot})`;
    const updated = await prisma.$transaction(async (tx) => {
      if (booking.slotHoldId) {
        await tx.slotHold.updateMany({
          where: { id: booking.slotHoldId, status: SlotHoldStatus.ACTIVE },
          data: { status: SlotHoldStatus.RELEASED },
        });
      }

      await tx.bookingCrewMember.deleteMany({ where: { bookingId: id } });
      await tx.bookingAssignment.updateMany({
        where: { bookingId: id, status: 'OFFERED' },
        data: { status: 'CANCELLED', respondedAt: new Date() },
      });

      return tx.booking.update({
        where: { id },
        data: {
          status: 'ON_HOLD',
          scheduledDate: '',
          scheduledTimeSlot: 'On hold',
          scheduledStartAt: null,
          scheduledEndAt: null,
          slotHoldId: null,
          employeeId: null,
          helperEmployeeId: null,
          ...(booking.crewChoice
            ? { crewChoice: 'PENDING', extraCrewEmployeeIds: [], helperPayoutAmount: null, leadPayoutAmount: null, helperTaggedAt: null }
            : {}),
          assignedAt: null,
          assignmentMethod: null,
          acceptedAt: null,
          onTheWayAt: null,
          arrivedAt: null,
          dispatchDueAt: null,
          providerDeadlineAt: null,
          missedStartNotifiedAt: null,
          scheduleExpiredNotifiedAt: null,
          jobOverrunNotifiedAt: null,
          locationSharingEnabled: false,
          professionalLastLatitude: null,
          professionalLastLongitude: null,
          professionalLastLocationAt: null,
          statusHistory: {
            create: {
              oldStatus: booking.status,
              newStatus: 'ON_HOLD',
              changedBy: userId,
              changedByRole: (scoped.actor?.user?.role as any) || 'OPERATIONS_MANAGER',
              reason: `Held by Operations Manager — slot released from ${previousSlot}`,
            },
          },
        },
        include: ORDER_LIST_INCLUDE,
      });
    });

    void emitBookingRefresh(id, { reason: 'HELD' });

    const pushTargets = Array.from(
      new Set(
        [
          booking.employee?.userId,
          booking.helperEmployee?.userId,
          ...(booking.crewMembers?.map((c) => c.employee?.userId) ?? []),
        ].filter(Boolean) as string[]
      )
    );
    if (pushTargets.length > 0) {
      void notifyUsers(
        pushTargets,
        'Booking on hold',
        `${updated.bookingNumber || 'Job'} was put on hold — no slot until the Operations Manager schedules it`,
        {
          type: 'BOOKING_HELD',
          bookingId: id,
          bookingNumber: updated.bookingNumber || '',
        }
      );
    }

    sendSuccess(
      res,
      {
        order: sanitizeOrderForViewer(updated, {
          isVendor: !!scoped.actor?.isVendor,
          isManager: !!scoped.actor?.isManager,
        }),
      },
      200
    );
  } catch (err: any) {
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

export const editHubOrderPackages = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    const id = req.params.id as string;
    const body = req.body as z.infer<typeof hubEditOrderPackagesSchema>;
    const {
      customerName,
      customerPhone,
      addressLine1,
      city,
      landmark,
      removeBookingIds,
      replacePackageId,
      addPackageIds,
    } = body;
    const scoped = await findHubScopedBookingForManager({ bookingId: id, userId, req });
    if ('error' in scoped && scoped.error) {
      sendError(res, scoped.error.code, scoped.error.message, scoped.error.status);
      return;
    }
    const booking = scoped.booking!;
    if (!booking.vendorId) {
      sendError(res, 'BAD_REQUEST', 'Booking is not linked to a hub', 400);
      return;
    }
    if (!HUB_EDITABLE_STATUSES.includes(booking.status)) {
      sendError(
        res,
        'CANNOT_EDIT',
        `Cannot edit once the booking is ${booking.status.toLowerCase().replace(/_/g, ' ')}`,
        400
      );
      return;
    }

    const vendorId = booking.vendorId;
    const full = await prisma.booking.findUnique({
      where: { id },
      include: {
        ...ORDER_LIST_INCLUDE,
        customer: { select: { id: true, userId: true } },
      },
    });
    if (!full) {
      sendError(res, 'NOT_FOUND', 'Order not found', 404);
      return;
    }

    let primary = full;
    const createdIds: string[] = [];
    const removedIds: string[] = [];

    // Customer / address details
    if (customerName || customerPhone) {
      const customerUserId = full.customer?.userId;
      if (customerUserId) {
        const phoneDigits = String(customerPhone || '')
          .replace(/\D/g, '')
          .slice(-10);
        await prisma.user.update({
          where: { id: customerUserId },
          data: {
            ...(customerName ? { name: customerName.trim() } : {}),
            ...(phoneDigits.length >= 10 ? { phone: phoneDigits } : {}),
          },
        });
      }
    }
    if (addressLine1 || city || landmark) {
      if (full.addressId) {
        await prisma.userAddress.update({
          where: { id: full.addressId },
          data: {
            ...(addressLine1 ? { addressLine1: addressLine1.trim() } : {}),
            ...(city ? { city: city.trim() } : {}),
            ...(landmark !== undefined ? { landmark: landmark?.trim() || null } : {}),
          },
        });
      }
    }

    // Remove packages = cancel sibling (or this) booking(s) in the same cart/visit.
    const toRemove = [...new Set((removeBookingIds || []).filter(Boolean))];
    if (toRemove.length > 0) {
      const { loadVisitChain } = await import('../services/booking-visit-chain');
      const chain = await loadVisitChain(id);
      const chainIds = new Set(chain.map((c) => c.id));
      chainIds.add(id);
      const liveInChain = chain.filter((c) => !['CANCELLED', 'DECLINED'].includes(c.status));
      const removingAll =
        liveInChain.length > 0 && liveInChain.every((c) => toRemove.includes(c.id));
      if (removingAll || (liveInChain.length <= 1 && toRemove.includes(id))) {
        sendError(
          res,
          'CANNOT_REMOVE_LAST',
          'Cannot remove the last package. Use Cancel on the booking instead.',
          400
        );
        return;
      }
      for (const rid of toRemove) {
        if (!chainIds.has(rid)) continue;
        const row = await prisma.booking.findUnique({ where: { id: rid }, select: { status: true } });
        if (!row || ['CANCELLED', 'DECLINED', 'COMPLETED'].includes(row.status)) continue;
        if (!HUB_EDITABLE_STATUSES.includes(row.status as BookingStatus)) continue;
        await prisma.booking.update({
          where: { id: rid },
          data: {
            status: 'CANCELLED',
            cancellationReason: 'Package removed by Operations Manager',
            statusHistory: {
              create: {
                oldStatus: row.status,
                newStatus: 'CANCELLED',
                changedBy: userId,
                changedByRole: (scoped.actor?.user?.role as any) || 'OPERATIONS_MANAGER',
                reason: 'Package removed from visit by Operations',
              },
            },
          },
        });
        await releaseDispatchOnCancel(rid);
        removedIds.push(rid);
      }
      // If the opened booking was removed, continue edits against first remaining sibling.
      if (removedIds.includes(id)) {
        const remaining = (await loadVisitChain(id)).find(
          (c) => !['CANCELLED', 'DECLINED'].includes(c.status) && !removedIds.includes(c.id)
        );
        if (!remaining) {
          sendSuccess(
            res,
            { order: null, removedBookingIds: removedIds, createdBookingIds: [] },
            200
          );
          return;
        }
        const next = await prisma.booking.findUnique({
          where: { id: remaining.id },
          include: {
            ...ORDER_LIST_INCLUDE,
            customer: { select: { id: true, userId: true } },
          },
        });
        if (next) primary = next;
      }
    }

    if (replacePackageId && replacePackageId !== primary.packageId) {
      const pkg = await prisma.servicePackage.findFirst({
        where: {
          id: replacePackageId,
          isActive: true,
          hubPackageConfigs: { some: { vendorId, isActive: true } },
        },
        select: {
          id: true,
          name: true,
          parentPackageId: true,
          discountedPrice: true,
          originalPrice: true,
          price: true,
          unitCount: true,
          duration: true,
          durationMinutes: true,
          serviceId: true,
          service: {
            select: {
              id: true,
              name: true,
              durationText: true,
              categoryId: true,
              subCategoryId: true,
            },
          },
        },
      });
      if (!pkg?.service) {
        sendError(res, 'SERVICE_NOT_ASSIGNED', 'That package is not enabled for this hub', 400);
        return;
      }
      const catalogPrice = toMoney(pkg.discountedPrice || pkg.price || pkg.originalPrice || 0);
      const price = pkg.parentPackageId
        ? toMoney(await (await import('../services/hub-pricing.service')).resolveHubOptionSellPrice({
            vendorId,
            pkg,
            fallback: asDecimal(catalogPrice),
          }))
        : catalogPrice;
      const durationMinutes = resolveBookingDurationMinutes({
        packageDurationMinutes: pkg.durationMinutes,
        packageDurationText: pkg.duration,
        serviceDurationText: pkg.service.durationText,
      });
      const startAt = primary.scheduledStartAt ? new Date(primary.scheduledStartAt) : null;
      const endAt =
        startAt && Number.isFinite(startAt.getTime())
          ? new Date(startAt.getTime() + durationMinutes * 60_000)
          : primary.scheduledEndAt
            ? new Date(primary.scheduledEndAt)
            : null;
      if (startAt && endAt && pkg.service.categoryId) {
        try {
          const { resolveRequiredProfessionals } = await import('../services/tag.eligibility');
          const required = await resolveRequiredProfessionals({
            vendorId,
            packageId: pkg.id,
          });
          await assertTimedSlotCapacity({
            vendorId,
            categoryId: pkg.service.categoryId,
            subCategoryId: pkg.service.subCategoryId,
            packageId: pkg.id,
            startAt,
            endAt,
            required,
            excludeBookingId: primary.id,
          });
        } catch (capErr: any) {
          if (capErr?.code === 'SLOT_TAKEN') {
            sendError(
              res,
              'SLOT_TAKEN',
              'New package duration does not fit this slot. Reschedule or pick another package.',
              409
            );
            return;
          }
          throw capErr;
        }
      }

      primary = await prisma.booking.update({
        where: { id: primary.id },
        data: {
          serviceId: pkg.serviceId,
          packageId: pkg.id,
          basePrice: price,
          totalAmount: price,
          ...(startAt && endAt
            ? {
                scheduledStartAt: startAt,
                scheduledEndAt: endAt,
                scheduledTimeSlot: formatTimeSlotLabel(startAt, endAt),
              }
            : {}),
          statusHistory: {
            create: {
              oldStatus: primary.status,
              newStatus: primary.status,
              changedBy: userId,
              changedByRole: (scoped.actor?.user?.role as any) || 'OPERATIONS_MANAGER',
              reason: `Package replaced with ${pkg.name}`,
            },
          },
        },
        include: {
          ...ORDER_LIST_INCLUDE,
          customer: { select: { id: true, userId: true } },
        },
      });
    }

    const toAdd = [...new Set((addPackageIds || []).filter((pid) => pid && pid !== primary.packageId))];
    if (toAdd.length > 0) {
      let cartGroupId = primary.cartGroupId || randomUUID();
      if (!primary.cartGroupId) {
        await prisma.booking.update({
          where: { id: primary.id },
          data: { cartGroupId, cartGroupIndex: primary.cartGroupIndex ?? 0 },
        });
      }
      const existingSiblings = await prisma.booking.count({
        where: {
          cartGroupId,
          status: { notIn: ['CANCELLED', 'DECLINED'] },
        },
      });
      let nextIndex = Math.max(existingSiblings, (primary.cartGroupIndex ?? 0) + 1);
      let cursor =
        primary.scheduledEndAt && Number.isFinite(new Date(primary.scheduledEndAt).getTime())
          ? new Date(primary.scheduledEndAt)
          : primary.scheduledStartAt
            ? new Date(primary.scheduledStartAt)
            : null;

      for (const packageId of toAdd) {
        const pkg = await prisma.servicePackage.findFirst({
          where: {
            id: packageId,
            isActive: true,
            hubPackageConfigs: { some: { vendorId, isActive: true } },
          },
          select: {
            id: true,
            name: true,
            parentPackageId: true,
            discountedPrice: true,
            originalPrice: true,
            price: true,
            unitCount: true,
            duration: true,
            durationMinutes: true,
            serviceId: true,
            service: {
              select: {
                id: true,
                name: true,
                durationText: true,
                categoryId: true,
                subCategoryId: true,
              },
            },
          },
        });
        if (!pkg?.service?.categoryId) {
          sendError(res, 'SERVICE_NOT_ASSIGNED', `Package ${packageId} is not enabled for this hub`, 400);
          return;
        }
        const durationMinutes = resolveBookingDurationMinutes({
          packageDurationMinutes: pkg.durationMinutes,
          packageDurationText: pkg.duration,
          serviceDurationText: pkg.service.durationText,
        });
        const startAt = cursor ? new Date(cursor) : null;
        const endAt = startAt
          ? new Date(startAt.getTime() + durationMinutes * 60_000)
          : null;
        if (!startAt || !endAt) {
          sendError(res, 'BAD_REQUEST', 'Primary booking has no timed slot to attach packages to', 400);
          return;
        }
        try {
          const { resolveRequiredProfessionals } = await import('../services/tag.eligibility');
          const required = await resolveRequiredProfessionals({
            vendorId,
            packageId: pkg.id,
          });
          await assertTimedSlotCapacity({
            vendorId,
            categoryId: pkg.service.categoryId,
            subCategoryId: pkg.service.subCategoryId,
            packageId: pkg.id,
            startAt,
            endAt,
            required,
          });
        } catch (capErr: any) {
          if (capErr?.code === 'SLOT_TAKEN') {
            sendError(
              res,
              'SLOT_TAKEN',
              `No free capacity for ${pkg.name} right after the current job. Reschedule first.`,
              409
            );
            return;
          }
          throw capErr;
        }

        const catalogPrice = toMoney(pkg.discountedPrice || pkg.price || pkg.originalPrice || 0);
        const price = pkg.parentPackageId
          ? toMoney(await (await import('../services/hub-pricing.service')).resolveHubOptionSellPrice({
              vendorId,
              pkg,
              fallback: asDecimal(catalogPrice),
            }))
          : catalogPrice;
        const bookingNumber = `SFX-${Date.now().toString().slice(-6)}-${Math.floor(100 + Math.random() * 900)}`;

        // Visit-chain siblings must be assigned — never create unassigned PENDING.
        let siblingEmployeeId = primary.employeeId || null;
        if (!siblingEmployeeId) {
          try {
            const { resolveRequiredProfessionals } = await import('../services/tag.eligibility');
            const required = await resolveRequiredProfessionals({
              vendorId,
              packageId: pkg.id,
            });
            const claimed = await prisma.$transaction(async (tx) => {
              return claimFreeCrewOrThrow({
                tx,
                vendorId,
                categoryId: pkg.service.categoryId!,
                subCategoryId: pkg.service.subCategoryId,
                packageId: pkg.id,
                startAt,
                endAt,
                required,
                preferCheckedIn: false,
              });
            });
            siblingEmployeeId = claimed[0] || null;
          } catch (claimErr: any) {
            if (claimErr?.code === 'SLOT_TAKEN') {
              sendError(
                res,
                'SLOT_TAKEN',
                `No free professional for ${pkg.name} in the next window. Reschedule or assign an expert first.`,
                409
              );
              return;
            }
            throw claimErr;
          }
        }
        if (!siblingEmployeeId) {
          sendError(
            res,
            'ASSIGNMENT_FAILED',
            `Could not assign a professional for ${pkg.name}. Assign the primary booking first.`,
            409
          );
          return;
        }

        const { resolveRequiredProfessionals: resolveSiblingCrew } = await import('../services/tag.eligibility');
        const siblingCrew = await resolveSiblingCrew({ vendorId, packageId: pkg.id });
        const sibling = await prisma.booking.create({
          data: {
            bookingNumber,
            requiredProfessionals: siblingCrew,
            crewChoice: siblingCrew > 1 ? 'PENDING' : null,
            customerId: primary.customerId,
            serviceId: pkg.serviceId,
            packageId: pkg.id,
            addressId: primary.addressId,
            vendorId,
            scheduledDate: primary.scheduledDate,
            scheduledTimeSlot: formatTimeSlotLabel(startAt, endAt),
            scheduledStartAt: startAt,
            scheduledEndAt: endAt,
            slotType: primary.slotType || 'NORMAL',
            cartGroupId,
            cartGroupIndex: nextIndex,
            status: 'ASSIGNED',
            basePrice: price,
            taxes: toMoney(0),
            totalAmount: price,
            bookingSource: primary.bookingSource || 'PHONE_HUB',
            assignmentStrategy: 'DIRECT_EXPERT',
            outOfRadiusDispatch: false,
            serviceLatitude: primary.serviceLatitude,
            serviceLongitude: primary.serviceLongitude,
            serviceFormattedAddress: primary.serviceFormattedAddress,
            serviceLocationNote: primary.serviceLocationNote,
            serviceLocationConfirmedAt: primary.serviceLocationConfirmedAt || new Date(),
            qrChallengeToken: generateStartOtp(),
            qrChallengeExpiresAt: new Date(Date.now() + env.START_OTP_EXPIRY_MINUTES * 60 * 1000),
            employeeId: siblingEmployeeId,
            assignedAt: new Date(),
            assignmentMethod: AssignmentMethod.AUTO,
            statusHistory: {
              create: {
                newStatus: 'ASSIGNED',
                changedBy: userId,
                changedByRole: (scoped.actor?.user?.role as any) || 'OPERATIONS_MANAGER',
                reason: `Added package ${pkg.name} to visit chain by Operations`,
              },
            },
          },
        });
        await prisma.bookingCrewMember.create({
          data: {
            bookingId: sibling.id,
            employeeId: siblingEmployeeId,
            role: CrewMemberRole.LEAD,
            status: CrewMemberStatus.ASSIGNED,
          },
        });
        createdIds.push(sibling.id);
        nextIndex += 1;
        cursor = endAt;
      }
    }

    void emitBookingRefresh(primary.id, { reason: 'HUB_EDIT_PACKAGES' });
    for (const sid of createdIds) {
      void emitBookingRefresh(sid, { reason: 'HUB_EDIT_PACKAGES' });
    }
    for (const rid of removedIds) {
      void emitBookingRefresh(rid, { reason: 'HUB_EDIT_PACKAGES_REMOVED' });
    }

    const fresh = await prisma.booking.findUnique({
      where: { id: primary.id },
      include: ORDER_LIST_INCLUDE,
    });
    sendSuccess(
      res,
      {
        order: sanitizeOrderForViewer(fresh || primary, {
          isVendor: !!scoped.actor?.isVendor,
          isManager: !!scoped.actor?.isManager,
        }),
        createdBookingIds: createdIds,
        removedBookingIds: removedIds,
      },
      200
    );
  } catch (err: any) {
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

export const getHubOrderAvailableSlots = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    const id = req.params.id as string;
    const date = String(req.query.date || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      sendError(res, 'BAD_REQUEST', 'date must be YYYY-MM-DD', 400);
      return;
    }

    const scoped = await findHubScopedBookingForManager({ bookingId: id, userId, req });
    if ('error' in scoped && scoped.error) {
      sendError(res, scoped.error.code, scoped.error.message, scoped.error.status);
      return;
    }
    const booking = scoped.booking!;
    if (!booking.vendorId) {
      sendError(res, 'BAD_REQUEST', 'Booking is not linked to a hub', 400);
      return;
    }
    if (!booking.service?.categoryId) {
      sendError(res, 'BAD_REQUEST', 'Booking service is missing category metadata for slots', 400);
      return;
    }

    const durationMinutes = resolveBookingDurationMinutes({
      packageDurationMinutes: booking.package?.durationMinutes,
      packageDurationText: booking.package?.duration,
      serviceDurationText: booking.service.durationText,
    });

    const [slots, bookedWindows, schedule] = await Promise.all([
      generateAvailableSlots({
        vendorId: booking.vendorId,
        categoryId: booking.service.categoryId,
        subCategoryId: booking.service.subCategoryId,
        packageId: booking.packageId,
        durationMinutes,
        dateYmd: date,
        excludeBookingId: booking.id,
      }),
      listBookedSlotWindows({
        vendorId: booking.vendorId,
        categoryId: booking.service.categoryId,
        subCategoryId: booking.service.subCategoryId,
        packageId: booking.packageId,
        dateYmd: date,
        excludeBookingId: booking.id,
      }),
      resolveSchedule({
        vendorId: booking.vendorId,
        categoryId: booking.service.categoryId,
        subCategoryId: booking.service.subCategoryId,
      }),
    ]);

    const mapSlot = (s: (typeof slots)[number]) => ({
      scheduledDate: s.scheduledDate,
      scheduledStartAt: s.startAt.toISOString(),
      scheduledEndAt: s.endAt.toISOString(),
      scheduledTimeSlot: s.label,
      slotType: s.slotType,
      requiredProfessionals: s.requiredProfessionals,
      availablePros: s.availablePros,
    });

    sendSuccess(res, {
      slots: slots.map(mapSlot),
      /** Real booking starts only (one per job), not every blocked 15-min start. */
      bookedSlots: bookedWindows.map(mapSlot),
      vendorId: booking.vendorId,
      durationMinutes,
      /** Same admin package label the customer slot picker shows (e.g. "2 hrs"). */
      durationLabel:
        (booking.package?.duration || booking.service.durationText || '').trim() || null,
      bookingId: booking.id,
      schedule: toScheduleApiPayload(schedule),
    });
  } catch (err: any) {
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

export const rescheduleHubOrder = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    const id = req.params.id as string;
    const { scheduledDate, scheduledTimeSlot, scheduledStartAt, scheduledEndAt, employeeId } = req.body as z.infer<
      typeof hubRescheduleBookingSchema
    >;

    const scoped = await findHubScopedBookingForManager({ bookingId: id, userId, req });
    if ('error' in scoped && scoped.error) {
      sendError(res, scoped.error.code, scoped.error.message, scoped.error.status);
      return;
    }
    const booking = scoped.booking!;

    if (!HUB_RESCHEDULE_STATUSES.includes(booking.status)) {
      sendError(
        res,
        'CANNOT_RESCHEDULE',
        `Cannot reschedule a ${booking.status.toLowerCase()} booking`,
        400
      );
      return;
    }

    const startAt = new Date(scheduledStartAt);
    const endAt = new Date(scheduledEndAt);
    if (Number.isNaN(startAt.getTime())) {
      sendError(res, 'BAD_REQUEST', 'scheduledStartAt must be a valid ISO datetime', 400);
      return;
    }
    if (Number.isNaN(endAt.getTime())) {
      sendError(res, 'BAD_REQUEST', 'scheduledEndAt must be a valid ISO datetime', 400);
      return;
    }
    if (!(endAt > startAt)) {
      sendError(res, 'BAD_REQUEST', 'scheduledEndAt must be after scheduledStartAt', 400);
      return;
    }

    if (!booking.vendorId) {
      sendError(res, 'BAD_REQUEST', 'Booking is not linked to a hub', 400);
      return;
    }

    // Optional BOM-chosen professional: validate up front so nothing is changed on a bad pick.
    const REASSIGNABLE_STATUSES = ['PENDING', 'ACCEPTED', 'ASSIGNED', 'ON_HOLD'];
    const fromHold = booking.status === 'ON_HOLD';
    let chosenEmployee: { id: string; userId: string } | null = null;
    const unavailableMsg = (name: string) =>
      `${name} is marked unavailable. Choose another available expert or put the booking on hold.`;
    if (employeeId) {
      const emp = await prisma.employeeProfile.findFirst({
        where: {
          vendorId: booking.vendorId,
          OR: [{ id: employeeId }, { userId: employeeId }],
        },
        include: { user: { select: { name: true, status: true, deletedAt: true } } },
      });
      if (!emp) {
        sendError(res, 'EXPERT_NOT_IN_WAREHOUSE', 'Expert does not belong to this hub', 400);
        return;
      }
      // BOM-unavailable: never assign or keep on a new slot (live jobs stay until Hold/reassign).
      if ((emp as { bomUnavailableAt?: Date | null }).bomUnavailableAt) {
        sendError(
          res,
          'EXPERT_UNAVAILABLE',
          unavailableMsg(emp.user.name || 'This professional'),
          409
        );
        return;
      }
      if (emp.id !== booking.employeeId) {
        if (!REASSIGNABLE_STATUSES.includes(booking.status)) {
          sendError(
            res,
            'CANNOT_REASSIGN',
            `The professional cannot be changed once the booking is ${booking.status.toLowerCase().replace(/_/g, ' ')}`,
            400
          );
          return;
        }
        if (emp.expertKind === 'SALES_MANAGER') {
          sendError(res, 'EXPERT_NOT_ELIGIBLE', 'A Sales Manager cannot be assigned a service job', 400);
          return;
        }
        if (emp.user.status !== 'ACTIVE' || emp.user.deletedAt) {
          sendError(res, 'EXPERT_OFFLINE', `${emp.user.name} cannot be assigned right now`, 409);
          return;
        }
        const { isEmployeeEligibleForCatalog } = await import('../services/tag.eligibility');
        const eligible = await isEmployeeEligibleForCatalog({
          employeeId: emp.id,
          vendorId: booking.vendorId,
          categoryId: booking.service?.categoryId,
          subCategoryId: booking.service?.subCategoryId,
          packageId: booking.packageId,
        });
        if (!eligible) {
          sendError(
            res,
            'EXPERT_NOT_ELIGIBLE',
            'This professional is not assigned to this subcategory or package',
            400
          );
          return;
        }
      }
      chosenEmployee = { id: emp.id, userId: emp.userId };
    }
    const isExpertChange = Boolean(chosenEmployee && chosenEmployee.id !== booking.employeeId);

    // Re-check the chosen window is still free in the slot engine (excluding this booking).
    if (booking.service?.categoryId) {
      const durationMinutes = resolveBookingDurationMinutes({
        packageDurationMinutes: booking.package?.durationMinutes,
        packageDurationText: booking.package?.duration,
        serviceDurationText: booking.service.durationText,
      });
      const freeSlots = await generateAvailableSlots({
        vendorId: booking.vendorId,
        categoryId: booking.service.categoryId,
        subCategoryId: booking.service.subCategoryId,
        packageId: booking.packageId,
        durationMinutes,
        dateYmd: scheduledDate,
        excludeBookingId: booking.id,
      });
      const stillFree = freeSlots.some(
        (s) =>
          (s.startAt.getTime() === startAt.getTime() && s.endAt.getTime() === endAt.getTime()) ||
          (s.scheduledDate === scheduledDate && s.label === scheduledTimeSlot)
      );
      if (!stillFree) {
        sendError(
          res,
          'SLOT_UNAVAILABLE',
          'That slot was just taken. Pick another free slot.',
          409
        );
        return;
      }
    }

    const todayYmd = ymdInBookingTz();
    const wasStale =
      fromHold ||
      isBookingScheduleDayExpired(booking.scheduledDate) ||
      Boolean((booking as { missedStartNotifiedAt?: Date | null }).missedStartNotifiedAt) ||
      Boolean((booking as { scheduleExpiredNotifiedAt?: Date | null }).scheduleExpiredNotifiedAt) ||
      (Boolean(booking.scheduledDate) && booking.scheduledDate < todayYmd);

    // Omitting employeeId keeps the current assignee. Block that when they are BOM-unavailable
    // unless stale/hold path will clear + auto-claim (and must not restore them later).
    if (!chosenEmployee && booking.employeeId && !wasStale) {
      const current = await prisma.employeeProfile.findUnique({
        where: { id: booking.employeeId },
        select: { bomUnavailableAt: true, user: { select: { name: true } } },
      });
      if (current?.bomUnavailableAt) {
        sendError(
          res,
          'EXPERT_UNAVAILABLE',
          unavailableMsg(current.user?.name || 'The assigned professional'),
          409
        );
        return;
      }
    }

    const keptEmployeeId = chosenEmployee?.id || (!wasStale ? booking.employeeId : null);
    if (keptEmployeeId) {
      const { findApprovedLeaveCoveringDate } = await import('../services/leave.service');
      const leave = await findApprovedLeaveCoveringDate(keptEmployeeId, scheduledDate);
      if (leave) {
        sendError(
          res,
          'EXPERT_ON_LEAVE',
          `This professional is on leave from ${leave.startDateYmd} to ${leave.endDateYmd}. Choose another professional.`,
          409
        );
        return;
      }
    }

    // Keep-assignment path only: when we will auto-reassign (stale/missed/hold), skip this check.
    // Also skipped when BOM is swapping the professional (the new pro is checked at assign time).
    if (!wasStale && !isExpertChange && (booking.employeeId || booking.helperEmployeeId)) {
      const keptHelperId = booking.crewChoice ? null : booking.helperEmployeeId;
      const conflict = await prisma.booking.findFirst({
        where: {
          id: { not: id },
          OR: [
            ...(booking.employeeId ? [{ employeeId: booking.employeeId }] : []),
            ...(keptHelperId ? [{ helperEmployeeId: keptHelperId }] : []),
            ...(booking.employeeId ? [{ helperEmployeeId: booking.employeeId }, { extraCrewEmployeeIds: { has: booking.employeeId } }] : []),
            ...(keptHelperId ? [{ employeeId: keptHelperId }] : []),
          ],
          status: { in: HUB_RESCHEDULE_STATUSES },
          AND: [
            {
              OR: [
                {
                  scheduledStartAt: { lt: endAt },
                  scheduledEndAt: { gt: startAt },
                },
                {
                  scheduledStartAt: null,
                  scheduledDate,
                  scheduledTimeSlot,
                },
              ],
            },
          ],
        },
        select: { id: true, bookingNumber: true },
      });
      if (conflict) {
        sendError(
          res,
          'CONCURRENT_BOOKING_CONFLICT',
          `The assigned technician already has a booking overlapping ${scheduledDate} ${scheduledTimeSlot}`,
          409
        );
        return;
      }
    }

    const previousSlot = `${booking.scheduledDate} (${booking.scheduledTimeSlot})`;

    const updated = await prisma.$transaction(async (tx) => {
      // Drop any leftover ACTIVE hold — capacity now comes from the booking row itself.
      if (booking.slotHoldId) {
        await tx.slotHold.updateMany({
          where: {
            id: booking.slotHoldId,
            status: SlotHoldStatus.ACTIVE,
          },
          data: { status: SlotHoldStatus.RELEASED },
        });
      }

      const nextStatus: BookingStatus = fromHold ? 'PENDING' : booking.status;
      if (booking.crewChoice && REASSIGNABLE_STATUSES.includes(booking.status)) {
        const { resetCrewChoiceInTx } = await import('../services/crew.team');
        await resetCrewChoiceInTx(tx, id);
      }
      const b = await tx.booking.update({
        where: { id },
        data: {
          scheduledDate,
          scheduledTimeSlot,
          scheduledStartAt: startAt,
          scheduledEndAt: endAt,
          slotHoldId: null,
          status: nextStatus,
          // Fresh window — clear SLA flags so the sweeper can fire again if needed.
          missedStartNotifiedAt: null,
          scheduleExpiredNotifiedAt: null,
          jobOverrunNotifiedAt: null,
          statusHistory: {
            create: {
              oldStatus: booking.status,
              newStatus: nextStatus,
              changedBy: userId,
              changedByRole: (scoped.actor?.user?.role as any) || 'OPERATIONS_MANAGER',
              reason: fromHold
                ? `Scheduled from hold to ${scheduledDate} (${scheduledTimeSlot})`
                : wasStale
                  ? `Rescheduled missed/expired job from ${previousSlot} to ${scheduledDate} (${scheduledTimeSlot})`
                  : `Rescheduled from ${previousSlot} to ${scheduledDate} (${scheduledTimeSlot})`,
            },
          },
        },
        include: ORDER_LIST_INCLUDE,
      });
      return b;
    });

    let autoAssignNote: string | null = null;
    // BOM picked a professional: assign them to the new slot (explicit pick wins over auto-assign).
    const assignChosen =
      chosenEmployee != null &&
      REASSIGNABLE_STATUSES.includes(booking.status) &&
      (isExpertChange || wasStale || fromHold);
    let expertReassigned = false;
    if (assignChosen && chosenEmployee) {
      try {
        const etaMinutes = Math.max(
          60,
          Math.min(Math.round((startAt.getTime() - Date.now()) / 60000), 43_200)
        );
        await assignExpertManually({
          bookingId: id,
          vendorId: booking.vendorId,
          vendorUserId: userId,
          employeeIdOrUserId: chosenEmployee.id,
          expertPayout: null,
          note: null,
          etaMinutes,
        });
        expertReassigned = isExpertChange;
      } catch (assignErr: any) {
        if (!(assignErr instanceof DispatchError)) throw assignErr;
        // Unassigned desk orphans: never keep the moved slot without an expert.
        if (!booking.employeeId) {
          await prisma.booking.update({
            where: { id },
            data: {
              scheduledDate: booking.scheduledDate,
              scheduledTimeSlot: booking.scheduledTimeSlot,
              scheduledStartAt: booking.scheduledStartAt,
              scheduledEndAt: booking.scheduledEndAt,
              slotHoldId: booking.slotHoldId,
              missedStartNotifiedAt: (booking as any).missedStartNotifiedAt ?? null,
              scheduleExpiredNotifiedAt: (booking as any).scheduleExpiredNotifiedAt ?? null,
              jobOverrunNotifiedAt: (booking as any).jobOverrunNotifiedAt ?? null,
            },
          });
          sendError(res, assignErr.code, assignErr.message, assignErr.httpStatus || 409);
          return;
        }
        autoAssignNote = `Rescheduled, but the professional could not be assigned: ${assignErr.message}`;
      }
    }
    if (
      !chosenEmployee &&
      wasStale &&
      ['PENDING', 'ACCEPTED', 'ASSIGNED', 'ON_HOLD'].includes(booking.status)
    ) {
      const result = await autoReassignAfterStaleHubReschedule(id, userId);
      autoAssignNote = result.assigned
        ? 'A professional is assigned to the new slot.'
        : 'No free professional for the new slot.';
      if (result.employeeUserId) {
        void notifyUsers(
          [result.employeeUserId],
          'New job assigned',
          `${updated.bookingNumber || 'Job'} ${fromHold ? 'scheduled' : 'rescheduled'} to ${scheduledDate} · ${scheduledTimeSlot} and assigned to you`,
          {
            type: 'BOOKING_ASSIGNED',
            bookingId: id,
            bookingNumber: updated.bookingNumber || '',
            scheduledDate,
            scheduledTimeSlot,
            reason: fromHold ? 'SCHEDULED_FROM_HOLD' : 'RESCHEDULED_AUTO_ASSIGN',
          }
        );
      }
    }

    // Never leave reschedule parked without an expert — claim or roll the schedule back.
    if (
      !chosenEmployee &&
      booking.service?.categoryId &&
      ['PENDING', 'ACCEPTED', 'ASSIGNED', 'ON_HOLD'].includes(booking.status)
    ) {
      const stillUnassigned = await prisma.booking.findUnique({
        where: { id },
        select: { employeeId: true },
      });
      if (!stillUnassigned?.employeeId) {
        try {
          const { resolveRequiredProfessionals } = await import('../services/tag.eligibility');
          const required = await resolveRequiredProfessionals({
            vendorId: booking.vendorId,
            packageId: booking.packageId,
          });
          const claimed = await prisma.$transaction(async (tx) => {
            const ids = await claimFreeCrewOrThrow({
              tx,
              vendorId: booking.vendorId!,
              categoryId: booking.service!.categoryId!,
              subCategoryId: booking.service?.subCategoryId,
              packageId: booking.packageId,
              startAt,
              endAt,
              required,
              preferCheckedIn: false,
              excludeBookingId: id,
            });
            await writeCrewAssignmentInTx(tx, {
              bookingId: id,
              employeeIds: ids,
              assignedBy: userId,
              oldStatus: booking.status,
            });
            return ids;
          });
          if (claimed.length > 0) {
            autoAssignNote =
              'Unassigned booking auto-claimed a free tagged professional for the new slot.';
          }
        } catch (claimErr: any) {
          // Roll schedule back — do not leave a moved-but-still-unassigned PENDING.
          await prisma.booking.update({
            where: { id },
            data: {
              scheduledDate: booking.scheduledDate,
              scheduledTimeSlot: booking.scheduledTimeSlot,
              scheduledStartAt: booking.scheduledStartAt,
              scheduledEndAt: booking.scheduledEndAt,
              slotHoldId: booking.slotHoldId,
              missedStartNotifiedAt: (booking as any).missedStartNotifiedAt ?? null,
              scheduleExpiredNotifiedAt: (booking as any).scheduleExpiredNotifiedAt ?? null,
              jobOverrunNotifiedAt: (booking as any).jobOverrunNotifiedAt ?? null,
            },
          });
          if (claimErr?.code === 'SLOT_TAKEN') {
            sendError(
              res,
              'SLOT_TAKEN',
              claimErr.message ||
                'No free professional tagged for this service in that slot. Pick another slot or choose an expert.',
              409
            );
            return;
          }
          throw claimErr;
        }
      }
    }

    // Fan-out so BOM desks, assigned pro/helper/crew, partner, and customer all refresh.
    void emitBookingRefresh(id, { reason: wasStale ? 'RESCHEDULED_AUTO_ASSIGN' : 'RESCHEDULED' });

    const fresh = await prisma.booking.findUnique({
      where: { id },
      include: ORDER_LIST_INCLUDE,
    });
    const orderOut = fresh || updated;

    const pushTargets = Array.from(
      new Set(
        [
          orderOut.employee?.userId,
          orderOut.helperEmployee?.userId,
          ...(booking.crewMembers?.map((c) => c.employee?.userId) ?? []),
          // Also nudge the previous pro when they were unassigned after a stale reschedule.
          ...(wasStale || expertReassigned
            ? [booking.employee?.userId, booking.helperEmployee?.userId]
            : []),
        ].filter(Boolean) as string[]
      )
    );
    if (pushTargets.length > 0) {
      void notifyUsers(
        pushTargets,
        'Booking rescheduled',
        `${orderOut.bookingNumber || 'Job'} moved to ${scheduledDate} · ${scheduledTimeSlot}${
          autoAssignNote ? ` — ${autoAssignNote}` : ''
        }`,
        {
          type: 'BOOKING_RESCHEDULED',
          bookingId: id,
          bookingNumber: orderOut.bookingNumber || '',
          scheduledDate,
          scheduledTimeSlot,
          reason: wasStale ? 'RESCHEDULED_AUTO_ASSIGN' : 'RESCHEDULED',
        }
      );
    }

    sendSuccess(
      res,
      {
        order: sanitizeOrderForViewer(orderOut, {
          isVendor: !!scoped.actor?.isVendor,
          isManager: !!scoped.actor?.isManager,
        }),
        autoAssignNote,
      },
      200
    );
  } catch (err: any) {
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

/**
 * Experts BOM can pick while rescheduling: hub pros assigned to this booking's package catalog
 * (direct package / subcategory / category). Available current assignee is listed as `isCurrent`;
 * BOM-unavailable pros are never listed (live assignment stays until Hold/reassign).
 * Optional `startAt` / `endAt` (ISO) flag pros already busy in that window.
 */
export const listRescheduleExperts = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    const id = req.params.id as string;
    const scoped = await findHubScopedBookingForManager({ bookingId: id, userId, req });
    if ('error' in scoped && scoped.error) {
      sendError(res, scoped.error.code, scoped.error.message, scoped.error.status);
      return;
    }
    const booking = scoped.booking!;
    const canChange = ['PENDING', 'ACCEPTED', 'ASSIGNED'].includes(booking.status);

    if (!booking.vendorId) {
      sendSuccess(
        res,
        { experts: [], currentEmployeeId: null, canChange: false, currentUnavailable: false },
        200
      );
      return;
    }

    const { findEligibleEmployeeIds } = await import('../services/tag.eligibility');
    const eligibleIds = booking.service?.categoryId
      ? await findEligibleEmployeeIds({
          vendorId: booking.vendorId,
          categoryId: booking.service.categoryId,
          subCategoryId: booking.service.subCategoryId,
          packageId: booking.packageId,
        })
      : [];
    const ids = new Set<string>(eligibleIds);

    // Only force-add current assignee when they are still available for new slots.
    let currentUnavailable = false;
    if (booking.employeeId) {
      const current = await prisma.employeeProfile.findUnique({
        where: { id: booking.employeeId },
        select: { bomUnavailableAt: true },
      });
      currentUnavailable = Boolean(current?.bomUnavailableAt);
      if (!currentUnavailable) {
        ids.add(booking.employeeId);
      }
    }

    const employees =
      ids.size === 0
        ? []
        : await prisma.employeeProfile.findMany({
            where: {
              id: { in: [...ids] },
              vendorId: booking.vendorId,
              // Keep available current assignee even if expertKind differs;
              // other candidates must be service professionals.
              OR: [
                { expertKind: 'SERVICE_PROFESSIONAL' },
                ...(!currentUnavailable && booking.employeeId
                  ? [{ id: booking.employeeId }]
                  : []),
              ],
            },
            include: {
              user: { select: { name: true, phone: true, profilePhotoUrl: true, status: true, deletedAt: true } },
            },
          });

    // Busy flags for the proposed window (other live bookings of the same pro).
    const startAt = req.query.startAt ? new Date(String(req.query.startAt)) : null;
    const endAt = req.query.endAt ? new Date(String(req.query.endAt)) : null;
    const busyByEmployee = new Map<string, string>();
    if (startAt && endAt && !Number.isNaN(startAt.getTime()) && !Number.isNaN(endAt.getTime()) && employees.length > 0) {
      const empIds = employees.map((e) => e.id);
      const clashes = await prisma.booking.findMany({
        where: {
          id: { not: id },
          status: { in: HUB_RESCHEDULE_STATUSES },
          scheduledStartAt: { lt: endAt },
          scheduledEndAt: { gt: startAt },
          OR: [{ employeeId: { in: empIds } }, { helperEmployeeId: { in: empIds } }, { extraCrewEmployeeIds: { hasSome: empIds } }],
        },
        select: { employeeId: true, helperEmployeeId: true, extraCrewEmployeeIds: true, bookingNumber: true },
      });
      for (const c of clashes) {
        for (const eid of [c.employeeId, c.helperEmployeeId, ...(c.extraCrewEmployeeIds || [])]) {
          if (eid && empIds.includes(eid) && !busyByEmployee.has(eid)) {
            busyByEmployee.set(eid, c.bookingNumber || 'another booking');
          }
        }
      }
    }

    const { employeeIdsOnApprovedLeave } = await import('../services/leave.service');
    const leaveDay = startAt && !Number.isNaN(startAt.getTime()) ? ymdInBookingTz(startAt) : booking.scheduledDate;
    const onLeave = await employeeIdsOnApprovedLeave(employees.map((e) => e.id), leaveDay);
    if (booking.employeeId && onLeave.has(booking.employeeId)) currentUnavailable = true;

    const visibleCurrentId = currentUnavailable ? null : booking.employeeId || null;
    const experts = employees
      .filter((e) => !(e as { bomUnavailableAt?: Date | null }).bomUnavailableAt && !onLeave.has(e.id))
      .filter((e) => e.id === visibleCurrentId || (e.user.status === 'ACTIVE' && !e.user.deletedAt))
      .map((e) => ({
        id: e.id,
        userId: e.userId,
        name: e.user.name || 'Professional',
        phone: e.user.phone || '',
        profilePhotoUrl: e.user.profilePhotoUrl || '',
        isCurrent: e.id === visibleCurrentId,
        isBusy: busyByEmployee.has(e.id),
        busyBookingNumber: busyByEmployee.get(e.id) || '',
        checkedIn: Boolean(e.hubCheckedInAt),
      }))
      .sort((a, b) => Number(b.isCurrent) - Number(a.isCurrent) || a.name.localeCompare(b.name));

    sendSuccess(
      res,
      {
        experts,
        currentEmployeeId: visibleCurrentId,
        canChange,
        currentUnavailable,
      },
      200
    );
  } catch (err: any) {
    sendError(res, err.code || 'INTERNAL_SERVER_ERROR', err.message, err.status || 500);
  }
};

// -------------------------------------------------------------
// Partner Vendor Account — expert payout shares
// -------------------------------------------------------------

export const getVendorExpertShares = async (req: Request, res: Response): Promise<void> => {
  try {
    const actor = await resolvePortalActor(req.user!.userId);
    if (!actor.isVendor || !actor.vendorId) {
      sendError(res, 'FORBIDDEN', 'Only the hub partner can manage expert payout shares', 403);
      return;
    }
    const { getExpertShareTree } = await import('../services/vendor-expert-share.service');
    const tree = await getExpertShareTree(actor.vendorId);
    sendSuccess(res, tree, 200);
  } catch (err: any) {
    sendError(res, err.code || 'INTERNAL_SERVER_ERROR', err.message, err.status || 500);
  }
};

export const upsertVendorExpertShare = async (req: Request, res: Response): Promise<void> => {
  try {
    const actor = await resolvePortalActor(req.user!.userId);
    if (!actor.isVendor || !actor.vendorId) {
      sendError(res, 'FORBIDDEN', 'Only the hub partner can manage expert payout shares', 403);
      return;
    }
    const { scopeType, scopeId, expertPercent, requiredWorkingDays, incentivePercent } =
      req.body as {
        scopeType: 'CATEGORY' | 'SUBCATEGORY' | 'PACKAGE';
        scopeId: string;
        expertPercent?: string | number | null;
        requiredWorkingDays?: string | number | null;
        incentivePercent?: string | number | null;
      };
    const { upsertExpertShare } = await import('../services/vendor-expert-share.service');
    const result = await upsertExpertShare({
      vendorId: actor.vendorId,
      scopeType,
      scopeId,
      expertPercent,
      requiredWorkingDays,
      incentivePercent,
    });
    const { getExpertShareTree } = await import('../services/vendor-expert-share.service');
    const tree = await getExpertShareTree(actor.vendorId);
    sendSuccess(res, { ...result, ...tree }, 200);
  } catch (err: any) {
    sendError(res, err.code || 'INTERNAL_SERVER_ERROR', err.message, err.status || 500);
  }
};

/** Resolve suggested expert payout for an order from Account share cascade (for assign UI prefill). */
export const getOrderSuggestedExpertPayout = async (req: Request, res: Response): Promise<void> => {
  try {
    const actor = await resolvePortalActor(req.user!.userId);
    const vendorId = actor.vendorId;
    if (!vendorId || (!actor.isVendor && !actor.isManager)) {
      sendError(res, 'FORBIDDEN', 'Only the hub partner or operations manager can view payout suggestions', 403);
      return;
    }
    const id = req.params.id as string;
    const booking = await prisma.booking.findFirst({
      where: { id, vendorId },
      select: { id: true, packageId: true, totalAmount: true },
    });
    if (!booking) {
      sendError(res, 'NOT_FOUND', 'Order not found', 404);
      return;
    }
    const {
      resolveExpertPercent,
      computeExpertPayoutFromPercent,
    } = await import('../services/vendor-expert-share.service');
    const resolved = await resolveExpertPercent(vendorId, booking.packageId);
    if (resolved.expertPercent == null) {
      sendSuccess(
        res,
        {
          expertPercent: null,
          inheritedFrom: null,
          suggestedPayout: null,
          totalAmount: toMoney(booking.totalAmount),
        },
        200
      );
      return;
    }
    const suggestedPayout = computeExpertPayoutFromPercent(
      booking.totalAmount,
      resolved.expertPercent
    );
    sendSuccess(
      res,
      {
        expertPercent: resolved.expertPercent,
        inheritedFrom: resolved.inheritedFrom,
        suggestedPayout,
        totalAmount: toMoney(booking.totalAmount),
      },
      200
    );
  } catch (err: any) {
    sendError(res, err.code || 'INTERNAL_SERVER_ERROR', err.message, err.status || 500);
  }
};

export const createPayoutAdjustmentSchema = z.object({
  type: z.enum(['ADD', 'DEDUCT']),
  amount: z.coerce.number().positive().max(1_000_000),
  remark: z.string().trim().min(3).max(300),
});

const PAYOUT_ADJUSTMENT_SELECT = {
  id: true,
  type: true,
  amount: true,
  remark: true,
  payoutBefore: true,
  payoutAfter: true,
  createdAt: true,
} as const;

/** Partner Add/Deduct on a completed booking's expert payout (POST /vendor/orders/:id/payout-adjustments). */
export const createPayoutAdjustment = async (req: Request, res: Response): Promise<void> => {
  try {
    const actor = await resolvePortalActor(req.user!.userId);
    if (!actor.isVendor) {
      sendError(res, 'FORBIDDEN', 'Only the hub partner can adjust expert payouts', 403);
      return;
    }
    let hubIds: string[];
    try {
      ({ hubIds } = await scopedHubIdsForActor(actor, readRequestedHubVendorId(req)));
    } catch (scopeErr: any) {
      sendError(res, scopeErr.code || 'FORBIDDEN', scopeErr.message, scopeErr.status || 403);
      return;
    }
    if (hubIds.length === 0) {
      sendError(res, 'HUB_NOT_ASSIGNED', 'No partner hub found for this account', 403);
      return;
    }

    const id = req.params.id as string;
    const { type, amount, remark } = req.body as z.infer<typeof createPayoutAdjustmentSchema>;
    const delta = new Prisma.Decimal(Number(amount).toFixed(2));

    const result = await prisma.$transaction(async (tx) => {
      const booking = await tx.booking.findFirst({
        where: { id, vendorId: { in: hubIds } },
        select: {
          id: true,
          status: true,
          vendorId: true,
          employeeId: true,
          expertPayout: true,
          expertPayoutAdjustment: true,
          crewChoice: true,
          leadPayoutAmount: true,
        },
      });
      if (!booking) {
        throw Object.assign(new Error('Order not found'), { code: 'NOT_FOUND', status: 404 });
      }
      if (booking.status !== 'COMPLETED') {
        throw Object.assign(new Error('Only completed orders can be adjusted'), {
          code: 'ORDER_NOT_COMPLETED',
          status: 409,
        });
      }
      if (!booking.employeeId) {
        throw Object.assign(new Error('This order has no assigned professional'), {
          code: 'NO_EXPERT_ASSIGNED',
          status: 409,
        });
      }

      const before = asDecimal(booking.expertPayout);
      const signed = type === 'DEDUCT' ? delta.negated() : delta;
      const after = before.plus(signed);
      if (after.lt(0)) {
        throw Object.assign(
          new Error(`Deduction exceeds the current payout of ₹${toMoney(before)}`),
          { code: 'PAYOUT_BELOW_ZERO', status: 400 }
        );
      }
      const netAdjustment = asDecimal(booking.expertPayoutAdjustment).plus(signed);

      // Guard against a concurrent adjustment changing the payout between read and write.
      const updated = await tx.booking.updateMany({
        where: { id: booking.id, expertPayout: booking.expertPayout },
        data: {
          expertPayout: toMoney(after),
          expertPayoutAdjustment: toMoney(netAdjustment),
          ...(booking.crewChoice === 'TEAM' && booking.leadPayoutAmount != null
            ? { leadPayoutAmount: toMoney(asDecimal(booking.leadPayoutAmount).plus(signed)) }
            : {}),
        },
      });
      if (updated.count !== 1) {
        throw Object.assign(new Error('Payout changed while saving. Please retry.'), {
          code: 'CONFLICT',
          status: 409,
        });
      }

      const adjustment = await tx.payoutAdjustment.create({
        data: {
          bookingId: booking.id,
          employeeId: booking.employeeId,
          vendorId: booking.vendorId!,
          type,
          amount: toMoney(delta),
          remark,
          payoutBefore: toMoney(before),
          payoutAfter: toMoney(after),
          createdByUserId: req.user!.userId,
        },
        select: PAYOUT_ADJUSTMENT_SELECT,
      });

      return { adjustment, expertPayout: toMoney(after), expertPayoutAdjustment: toMoney(netAdjustment) };
    });

    void emitBookingRefresh(id, { reason: 'PAYOUT_ADJUSTED' });
    sendSuccess(res, { orderId: id, ...result }, 201);
  } catch (err: any) {
    sendError(res, err.code || 'INTERNAL_SERVER_ERROR', err.message, err.status || 500);
  }
};

function isYmd(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

/** Partner employee ledger: today stats + completed orders in range (GET /vendor/employees/:id/ledger). */
/** Partner standalone Add/Deduct on an employee's payout without selecting an order (POST /vendor/employees/:employeeId/payout-adjustments). */
export const createEmployeeStandalonePayoutAdjustment = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const actor = await resolvePortalActor(req.user!.userId);
    if (!actor.isVendor) {
      sendError(res, 'FORBIDDEN', 'Only the hub partner can adjust expert payouts', 403);
      return;
    }
    const { hubIds } = await scopedHubIdsForActor(actor, readRequestedHubVendorId(req));
    if (hubIds.length === 0) {
      sendError(res, 'HUB_NOT_ASSIGNED', 'No partner hub found for this account', 403);
      return;
    }
    const employeeId = String(req.params.employeeId || '').trim();
    const emp = await prisma.employeeProfile.findFirst({
      where: { id: employeeId, vendorId: { in: hubIds } },
      select: { id: true, vendorId: true },
    });
    if (!emp) {
      sendError(res, 'NOT_FOUND', 'Employee not found in your hub', 404);
      return;
    }
    const { type, amount, remark } = req.body as z.infer<typeof createPayoutAdjustmentSchema>;
    const delta = new Prisma.Decimal(Number(amount).toFixed(2));
    const adjustment = await prisma.payoutAdjustment.create({
      data: {
        bookingId: null,
        employeeId: emp.id,
        vendorId: emp.vendorId,
        type,
        amount: toMoney(delta),
        remark,
        payoutBefore: '0.00',
        payoutAfter: '0.00',
        createdByUserId: req.user!.userId,
      },
      select: PAYOUT_ADJUSTMENT_SELECT,
    });
    sendSuccess(res, { adjustment }, 201);
  } catch (err: any) {
    sendError(res, err.code || 'INTERNAL_SERVER_ERROR', err.message, err.status || 500);
  }
};

const CARRY_ADD_REMARK = 'Previous month pending payout';
const CARRY_DEDUCT_REMARK = 'Pending payout transferred to next month';

function monthPrefixOf(ymd: string): string {
  return ymd.slice(0, 7);
}

function monthWindow(prefix: string): { from: string; to: string } {
  const year = Number(prefix.slice(0, 4));
  const month = Number(prefix.slice(5, 7));
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return { from: `${prefix}-01`, to: `${prefix}-${String(last).padStart(2, '0')}` };
}

function shiftMonthPrefix(prefix: string, delta: number): string {
  const year = Number(prefix.slice(0, 4));
  const month = Number(prefix.slice(5, 7));
  const shifted = new Date(Date.UTC(year, month - 1 + delta, 1));
  return `${shifted.getUTCFullYear()}-${String(shifted.getUTCMonth() + 1).padStart(2, '0')}`;
}

type MonthPayoutBlock = {
  from: string;
  to: string;
  earnings: string;
  incentive: string;
  cashUsed: string;
  settledPayout: string;
  pendingPayment: string;
  partnerPendingPayment: string;
  latestPayout: { amount: string; paidAt: string } | null;
};

async function computeMonthPayoutBlock(
  employeeId: string,
  vendorId: string,
  monthPrefix: string,
  settlements: Array<{ amount: string; createdAt: Date }>,
  standalone: Array<{ type: string; amount: string; remark: string; createdAt: Date }>
): Promise<MonthPayoutBlock> {
  const { from, to } = monthWindow(monthPrefix);
  const completed = await prisma.booking.findMany({
    where: {
      status: 'COMPLETED',
      scheduledDate: { gte: from, lte: to },
      OR: [{ employeeId }, { helperEmployeeId: employeeId }, { extraCrewEmployeeIds: { has: employeeId } }],
    },
    select: {
      employeeId: true,
      helperEmployeeId: true,
      extraCrewEmployeeIds: true,
      crewChoice: true,
      expertPayout: true,
      leadPayoutAmount: true,
      helperPayoutAmount: true,
      totalAmount: true,
      packageId: true,
    },
  });
  const standaloneMonth = standalone.filter((row) => {
    const day = ymdInBookingTz(row.createdAt);
    return day >= from && day <= to;
  });
  const signedStandalone = standaloneMonth.reduce(
    (acc, row) => acc.plus(row.type === 'DEDUCT' ? asDecimal(row.amount).negated() : asDecimal(row.amount)),
    asDecimal(0)
  );
  const orderIncome = sumMoney(completed.map((row) => resolveProBookingPayout(row, employeeId)));
  const earnings = orderIncome.plus(signedStandalone);

  let incentive = asDecimal(0);
  const progress = await getMonthIncentiveProgress({
    employeeId,
    vendorId,
    monthYmd: from,
  });
  if (progress.qualified && progress.incentivePercent) {
    for (const row of completed) {
      if (row.employeeId !== employeeId) continue;
      incentive = incentive.plus(computeIncentiveMoney(row.totalAmount ?? 0, progress.incentivePercent));
    }
  }

  const cashRows = await prisma.booking.findMany({
    where: {
      employeeId,
      status: 'COMPLETED',
      AND: [
        CASH_NOT_SUBMITTED,
        { OR: [{ paymentMethod: 'CASH' }, { cashCollectedAmount: { not: null } }] },
      ],
    },
    select: {
      id: true,
      paymentMethod: true,
      cashCollectedAmount: true,
      cashCollectedAt: true,
      totalAmount: true,
    },
  });
  const cashMap = resolveCashAmountsById(cashRows);
  const cashUsed = sumMoney([...cashMap.values()]);
  const monthSettled = sumMoney(
    settlements
      .filter((row) => {
        const day = ymdInBookingTz(row.createdAt);
        return day >= from && day <= to;
      })
      .map((row) => row.amount)
  );
  const partnerPending = Prisma.Decimal.max(asDecimal(0), earnings.minus(monthSettled).minus(cashUsed));
  const pending = Prisma.Decimal.max(asDecimal(0), earnings.plus(incentive).minus(monthSettled).minus(cashUsed));
  const latest = settlements[0] ?? null;

  return {
    from,
    to,
    earnings: toMoney(earnings),
    incentive: toMoney(incentive),
    cashUsed: toMoney(cashUsed),
    settledPayout: toMoney(monthSettled),
    pendingPayment: toMoney(pending),
    partnerPendingPayment: toMoney(partnerPending),
    latestPayout: latest
      ? { amount: toMoney(latest.amount), paidAt: latest.createdAt.toISOString() }
      : null,
  };
}

async function ensurePreviousMonthPayoutCarry(
  employeeId: string,
  vendorId: string,
  actorUserId: string
): Promise<void> {
  const currentPrefix = monthPrefixOf(ymdInBookingTz());
  const previousPrefix = shiftMonthPrefix(currentPrefix, -1);
  const currentWindow = monthWindow(currentPrefix);
  const previousWindow = monthWindow(previousPrefix);

  const existing = await prisma.payoutAdjustment.findFirst({
    where: {
      employeeId,
      bookingId: null,
      type: 'ADD',
      remark: CARRY_ADD_REMARK,
      createdAt: {
        gte: atLocalTime(currentWindow.from, 0, 0),
        lt: atLocalTime(monthWindow(shiftMonthPrefix(currentPrefix, 1)).from, 0, 0),
      },
    },
    select: { id: true },
  });
  if (existing) return;

  const [settlements, standalone] = await Promise.all([
    prisma.proPayoutSettlement.findMany({
      where: { employeeId },
      select: { amount: true, createdAt: true },
      orderBy: { createdAt: 'desc' },
    }),
    prisma.payoutAdjustment.findMany({
      where: { employeeId, OR: [{ bookingId: null }, { bookingId: { isSet: false } }] },
      select: { type: true, amount: true, remark: true, createdAt: true },
    }),
  ]);
  const previous = await computeMonthPayoutBlock(employeeId, vendorId, previousPrefix, settlements, standalone);
  const carry = asDecimal(previous.pendingPayment);
  if (!carry.gt(0)) return;

  const again = await prisma.payoutAdjustment.findFirst({
    where: {
      employeeId,
      bookingId: null,
      type: 'ADD',
      remark: CARRY_ADD_REMARK,
      createdAt: {
        gte: atLocalTime(currentWindow.from, 0, 0),
        lt: atLocalTime(monthWindow(shiftMonthPrefix(currentPrefix, 1)).from, 0, 0),
      },
    },
    select: { id: true },
  });
  if (again) return;

  const amount = toMoney(carry);
  await prisma.$transaction([
    prisma.payoutAdjustment.create({
      data: {
        bookingId: null,
        employeeId,
        vendorId,
        type: 'DEDUCT',
        amount,
        remark: CARRY_DEDUCT_REMARK,
        payoutBefore: '0.00',
        payoutAfter: '0.00',
        createdByUserId: actorUserId,
        createdAt: atLocalTime(previousWindow.to, 12, 0),
      },
    }),
    prisma.payoutAdjustment.create({
      data: {
        bookingId: null,
        employeeId,
        vendorId,
        type: 'ADD',
        amount,
        remark: CARRY_ADD_REMARK,
        payoutBefore: '0.00',
        payoutAfter: '0.00',
        createdByUserId: actorUserId,
        createdAt: atLocalTime(currentWindow.from, 12, 0),
      },
    }),
  ]);
}

export const getEmployeeLedger = async (req: Request, res: Response): Promise<void> => {
  try {
    const actor = await resolvePortalActor(req.user!.userId);
    const requestedId = req.params.id as string;
    const isSelfPro = requestedId === 'me' && Boolean(actor.employeeId);
    if (!isSelfPro && !actor.isVendor && !actor.isManager) {
      sendError(res, 'FORBIDDEN', 'Only the hub partner or operations manager can view the employee ledger', 403);
      return;
    }

    let employeeId = requestedId;
    let hubIds: string[] | null = null;
    if (isSelfPro) {
      employeeId = actor.employeeId!;
    } else {
      try {
        ({ hubIds } = await scopedHubIdsForActor(actor, readRequestedHubVendorId(req)));
      } catch (scopeErr: any) {
        sendError(res, scopeErr.code || 'FORBIDDEN', scopeErr.message, scopeErr.status || 403);
        return;
      }
    }

    const employee = await prisma.employeeProfile.findFirst({
      where: hubIds ? { id: employeeId, vendorId: { in: hubIds } } : { id: employeeId },
      select: { id: true, vendorId: true, user: { select: { name: true, phone: true, email: true } } },
    });
    if (!employee) {
      sendError(res, 'NOT_FOUND', 'Employee not found in your hub', 404);
      return;
    }

    await ensurePreviousMonthPayoutCarry(employee.id, employee.vendorId, req.user!.userId);

    const today = ymdInBookingTz();
    let from = isYmd(req.query.from) ? req.query.from : today;
    let to = isYmd(req.query.to) ? req.query.to : today;
    if (from > to) [from, to] = [to, from];

    const completed = await prisma.booking.findMany({
      where: {
        ...(hubIds ? { vendorId: { in: hubIds } } : {}),
        status: 'COMPLETED',
        AND: [
          { OR: [{ employeeId }, { helperEmployeeId: employeeId }, { extraCrewEmployeeIds: { has: employeeId } }] },
          { OR: [{ scheduledDate: { gte: from, lte: to } }, { scheduledDate: today }] },
        ],
      },
      select: {
        id: true,
        bookingNumber: true,
        employeeId: true,
        helperEmployeeId: true,
        extraCrewEmployeeIds: true,
        crewChoice: true,
        scheduledDate: true,
        scheduledTimeSlot: true,
        updatedAt: true,
        createdAt: true,
        totalAmount: true,
        expertPayout: true,
        leadPayoutAmount: true,
        helperPayoutAmount: true,
        expertPayoutAdjustment: true,
        service: { select: { name: true } },
        package: { select: { name: true } },
        customer: { select: { user: { select: { name: true } } } },
        payoutAdjustments: { select: PAYOUT_ADJUSTMENT_SELECT, orderBy: { createdAt: 'desc' } },
      },
      orderBy: [{ scheduledDate: 'desc' }, { createdAt: 'desc' }],
    });

    const todayRows = completed.filter((b) => b.scheduledDate === today);
    const rangeRows = completed.filter((b) => b.scheduledDate >= from && b.scheduledDate <= to);
    const [settlements, standaloneRaw] = await Promise.all([
      prisma.proPayoutSettlement.findMany({
        where: { employeeId },
        select: { id: true, amount: true, createdAt: true },
        orderBy: { createdAt: 'desc' },
      }),
      prisma.payoutAdjustment.findMany({
        where: { employeeId, OR: [{ bookingId: null }, { bookingId: { isSet: false } }] },
        select: PAYOUT_ADJUSTMENT_SELECT,
        orderBy: { createdAt: 'desc' },
      }),
    ]);
    const settledPayoutTotal = sumMoney(settlements.map((s) => s.amount));
    const standaloneToday = standaloneRaw.filter((a) => ymdInBookingTz(a.createdAt) === today);
    const standaloneRange = standaloneRaw.filter((a) => {
      const d = ymdInBookingTz(a.createdAt);
      return d >= from && d <= to;
    });
    const signedAdjSum = (list: Array<{ type: string; amount: string }>) =>
      list.reduce(
        (acc, a) => acc.plus(a.type === 'DEDUCT' ? asDecimal(a.amount).negated() : asDecimal(a.amount)),
        asDecimal(0)
      );
    const monthPayout = await computeMonthPayoutBlock(
      employeeId,
      employee.vendorId,
      monthPrefixOf(today),
      settlements,
      standaloneRaw
    );

    sendSuccess(
      res,
      {
        employee: {
          id: employee.id,
          name: employee.user?.name || '',
          phone: employee.user?.phone || '',
          email: employee.user?.email || '',
        },
        settledPayout: toMoney(settledPayoutTotal),
        settlements: settlements.map((s) => ({
          id: s.id,
          amount: toMoney(s.amount),
          paidAt: s.createdAt.toISOString(),
        })),
        today: {
          date: today,
          income: toMoney(
            sumMoney(todayRows.map((b) => resolveProBookingPayout(b, employeeId))).plus(signedAdjSum(standaloneToday))
          ),
          completedOrders: todayRows.length,
        },
        range: {
          from,
          to,
          income: toMoney(
            sumMoney(rangeRows.map((b) => resolveProBookingPayout(b, employeeId))).plus(signedAdjSum(standaloneRange))
          ),
          completedOrders: rangeRows.length,
        },
        standaloneAdjustments: standaloneRange,
        monthPayout,
        orders: rangeRows.map((b) => ({
          id: b.id,
          bookingNumber: b.bookingNumber,
          serviceName: b.package?.name || b.service?.name || 'Service',
          customerName: b.customer?.user?.name || '',
          scheduledDate: b.scheduledDate,
          scheduledTimeSlot: b.scheduledTimeSlot,
          completedAt: (b.updatedAt || b.createdAt).toISOString(),
          totalAmount: toMoney(b.totalAmount),
          expertPayout: toMoney(resolveProBookingPayout(b, employeeId)),
          expertPayoutAdjustment: toMoney(b.expertPayoutAdjustment),
          payoutAdjustments: b.payoutAdjustments,
        })),
      },
      200
    );
  } catch (err: any) {
    sendError(res, err.code || 'INTERNAL_SERVER_ERROR', err.message, err.status || 500);
  }
};

function resolveBookingCashAmount(b: {
  paymentMethod?: string | null;
  cashCollectedAmount?: string | null;
  totalAmount?: string | null;
}): Prisma.Decimal {
  const collected = asDecimal(b.cashCollectedAmount);
  if (collected.gt(0)) return collected;
  if (b.paymentMethod === 'CASH') return asDecimal(b.totalAmount);
  return asDecimal(0);
}

/** Mongo: never-submitted bookings have no cashSubmittedAt field, which `null` alone does not match. */
const CASH_NOT_SUBMITTED = {
  OR: [{ cashSubmittedAt: null }, { cashSubmittedAt: { isSet: false } }],
} satisfies Prisma.BookingWhereInput;

type CashBookingRow = {
  id: string;
  paymentMethod?: string | null;
  cashCollectedAmount?: string | null;
  cashCollectedAt?: Date | null;
  totalAmount?: string | null;
};

/**
 * Visit-chain cash is stamped on every sibling with the combined amount and one timestamp.
 * Split it back per booking (or count it once) so the visit is not counted N times.
 */
function resolveCashAmountsById(rows: CashBookingRow[]): Map<string, Prisma.Decimal> {
  const out = new Map<string, Prisma.Decimal>();
  const groups = new Map<string, CashBookingRow[]>();
  for (const b of rows) {
    const collected = asDecimal(b.cashCollectedAmount);
    if (b.cashCollectedAt && collected.gt(0)) {
      const key = `${b.cashCollectedAt.getTime()}|${collected.toFixed(2)}`;
      const list = groups.get(key) || [];
      list.push(b);
      groups.set(key, list);
    } else {
      out.set(b.id, resolveBookingCashAmount(b));
    }
  }
  for (const members of groups.values()) {
    if (members.length === 1) {
      out.set(members[0].id, resolveBookingCashAmount(members[0]));
      continue;
    }
    const collected = asDecimal(members[0].cashCollectedAmount);
    const totalsSum = sumMoney(members.map((m) => asDecimal(m.totalAmount)));
    if (totalsSum.eq(collected)) {
      for (const m of members) out.set(m.id, asDecimal(m.totalAmount));
    } else {
      members.forEach((m, idx) => out.set(m.id, idx === 0 ? collected : asDecimal(0)));
    }
  }
  return out;
}

/** Pro: pending cash to submit to hub + 4-digit PIN (GET /vendor/cash-flow/my-pending). */
export const getMyPendingCash = async (req: Request, res: Response): Promise<void> => {
  try {
    const actor = await resolvePortalActor(req.user!.userId);
    if (!actor.employeeId) {
      sendError(res, 'FORBIDDEN', 'Only field professionals can view their pending cash', 403);
      return;
    }

    const bookings = await prisma.booking.findMany({
      where: {
        employeeId: actor.employeeId,
        status: 'COMPLETED',
        AND: [
          CASH_NOT_SUBMITTED,
          { OR: [{ paymentMethod: 'CASH' }, { cashCollectedAmount: { not: null } }] },
        ],
      },
      select: {
        id: true,
        bookingNumber: true,
        scheduledDate: true,
        paymentMethod: true,
        cashCollectedAmount: true,
        cashCollectedAt: true,
        totalAmount: true,
        service: { select: { name: true } },
        package: { select: { name: true } },
      },
      orderBy: [{ scheduledDate: 'desc' }, { createdAt: 'desc' }],
    });

    const amounts = resolveCashAmountsById(bookings);
    const cashOrders = bookings
      .map((b) => ({ b, amt: amounts.get(b.id) ?? asDecimal(0) }))
      .filter(({ amt }) => amt.gt(0));

    const pendingAmount = sumMoney(cashOrders.map(({ amt }) => amt));

    sendSuccess(
      res,
      {
        pendingAmount: toMoney(pendingAmount),
        pin: null,
        orders: cashOrders.map(({ b, amt }) => ({
          id: b.id,
          bookingNumber: b.bookingNumber,
          serviceName: b.package?.name || b.service?.name || 'Service',
          scheduledDate: b.scheduledDate,
          cashAmount: toMoney(amt),
        })),
      },
      200
    );
  } catch (err: any) {
    sendError(res, err.code || 'INTERNAL_SERVER_ERROR', err.message, err.status || 500);
  }
};

/** Partner: list all hub employees and their unsubmitted cash (GET /vendor/cash-flow). */
export const getHubCashFlow = async (req: Request, res: Response): Promise<void> => {
  try {
    const actor = await resolvePortalActor(req.user!.userId);
    if (!actor.isVendor && !actor.isManager) {
      sendError(res, 'FORBIDDEN', 'Only the hub partner can view cash flow', 403);
      return;
    }
    let hubIds: string[];
    try {
      ({ hubIds } = await scopedHubIdsForActor(actor, readRequestedHubVendorId(req)));
    } catch (scopeErr: any) {
      sendError(res, scopeErr.code || 'FORBIDDEN', scopeErr.message, scopeErr.status || 403);
      return;
    }

    const [employees, pendingBookings] = await Promise.all([
      prisma.employeeProfile.findMany({
        where: { vendorId: { in: hubIds } },
        select: {
          id: true,
          cashSubmitPin: true,
          user: { select: { name: true, phone: true } },
        },
        orderBy: { createdAt: 'desc' },
      }),
      prisma.booking.findMany({
        where: {
          vendorId: { in: hubIds },
          status: 'COMPLETED',
          employeeId: { not: null },
          AND: [
            CASH_NOT_SUBMITTED,
            { OR: [{ paymentMethod: 'CASH' }, { cashCollectedAmount: { not: null } }] },
          ],
        },
        select: {
          id: true,
          employeeId: true,
          paymentMethod: true,
          cashCollectedAmount: true,
          cashCollectedAt: true,
          totalAmount: true,
        },
      }),
    ]);

    const hubAmounts = resolveCashAmountsById(pendingBookings);
    const byEmp = new Map<string, { amount: Prisma.Decimal; count: number }>();
    for (const b of pendingBookings) {
      if (!b.employeeId) continue;
      const amt = hubAmounts.get(b.id) ?? asDecimal(0);
      if (!amt.gt(0)) continue;
      const prev = byEmp.get(b.employeeId) || { amount: asDecimal(0), count: 0 };
      byEmp.set(b.employeeId, { amount: prev.amount.plus(amt), count: prev.count + 1 });
    }

    let totalPending = asDecimal(0);
    const items = employees.map((emp) => {
      const entry = byEmp.get(emp.id) || { amount: asDecimal(0), count: 0 };
      totalPending = totalPending.plus(entry.amount);
      return {
        employeeId: emp.id,
        name: emp.user?.name || '',
        phone: emp.user?.phone || '',
        pendingAmount: toMoney(entry.amount),
        pendingOrdersCount: entry.count,
        activePin: entry.amount.gt(0) ? parseCashSubmitState(emp.cashSubmitPin)?.pin || null : null,
      };
    });

    items.sort((a, b) => Number(b.pendingAmount) - Number(a.pendingAmount));

    sendSuccess(
      res,
      {
        totalCashPending: toMoney(totalPending),
        employees: items,
      },
      200
    );
  } catch (err: any) {
    sendError(res, err.code || 'INTERNAL_SERVER_ERROR', err.message, err.status || 500);
  }
};

/** Encodes optional provider-confirmed partial amount alongside the 4-digit PIN (e.g. "4764|2000.00"). */
function parseCashSubmitState(raw: string | null | undefined): {
  pin: string;
  confirmedAmount: Prisma.Decimal | null;
} | null {
  if (!raw) return null;
  const [pinPart, amtPart] = String(raw).split('|');
  if (!pinPart || !/^\d{4}$/.test(pinPart)) return null;
  if (amtPart && /^\d+(\.\d{1,2})?$/.test(amtPart)) {
    const dec = asDecimal(amtPart);
    if (dec.gt(0)) return { pin: pinPart, confirmedAmount: dec };
  }
  return { pin: pinPart, confirmedAmount: null };
}

function encodeCashSubmitState(pin: string, confirmedAmount?: Prisma.Decimal | null): string {
  return confirmedAmount && confirmedAmount.gt(0) ? `${pin}|${toMoney(confirmedAmount)}` : pin;
}

function isCashWriteConflict(err: any): boolean {
  const msg = String(err?.message || '');
  return (
    err?.code === 'P2034' ||
    err?.code === 112 ||
    /write conflict|deadlock|TransientTransactionError/i.test(msg)
  );
}

async function retryCashWriteConflict<T>(run: () => Promise<T>, attempts = 4): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await run();
    } catch (err: any) {
      if (attempt >= attempts || !isCashWriteConflict(err)) throw err;
      await new Promise((r) => setTimeout(r, 150 * attempt));
    }
  }
}

export const confirmCashSubmitAmountSchema = z.object({
  amount: z.union([z.number(), z.string()]).transform((v) => Number(v)).refine(
    (n) => Number.isFinite(n) && n > 0,
    'Amount must be greater than 0'
  ),
});

/**
 * Partner: confirm or reduce the cash handover amount before sharing the 4-digit PIN with the pro
 * (POST /vendor/cash-flow/:employeeId/confirm-amount). Emits the confirmed amount to the pro in real time.
 */
export const confirmCashSubmitAmount = async (req: Request, res: Response): Promise<void> => {
  try {
    const actor = await resolvePortalActor(req.user!.userId);
    if (!actor.isVendor) {
      sendError(res, 'FORBIDDEN', 'Only the hub partner can confirm cash submission amount', 403);
      return;
    }
    let hubIds: string[];
    try {
      ({ hubIds } = await scopedHubIdsForActor(actor, readRequestedHubVendorId(req)));
    } catch (scopeErr: any) {
      sendError(res, scopeErr.code || 'FORBIDDEN', scopeErr.message, scopeErr.status || 403);
      return;
    }

    const employeeId = req.params.employeeId as string;
    const { amount } = req.body as z.infer<typeof confirmCashSubmitAmountSchema>;
    const confirmedDec = asDecimal(amount.toFixed(2));

    const [emp, bookings] = await Promise.all([
      prisma.employeeProfile.findFirst({
        where: { id: employeeId, vendorId: { in: hubIds } },
        select: { id: true, userId: true, cashSubmitPin: true },
      }),
      prisma.booking.findMany({
        where: {
          employeeId,
          vendorId: { in: hubIds },
          status: 'COMPLETED',
          AND: [
            CASH_NOT_SUBMITTED,
            { OR: [{ paymentMethod: 'CASH' }, { cashCollectedAmount: { not: null } }] },
          ],
        },
        select: {
          id: true,
          paymentMethod: true,
          cashCollectedAmount: true,
          cashCollectedAt: true,
          totalAmount: true,
        },
      }),
    ]);

    if (!emp) {
      sendError(res, 'NOT_FOUND', 'Employee not found in your hub', 404);
      return;
    }

    const amounts = resolveCashAmountsById(bookings);
    const pendingTotal = sumMoney(
      bookings.map((b) => amounts.get(b.id) ?? asDecimal(0)).filter((a) => a.gt(0))
    );
    if (!pendingTotal.gt(0)) {
      sendError(res, 'NO_PENDING_CASH', 'No pending cash for this employee', 409);
      return;
    }
    if (confirmedDec.gt(pendingTotal)) {
      sendError(
        res,
        'AMOUNT_EXCEEDS_PENDING',
        `Amount cannot exceed pending cash (₹${toMoney(pendingTotal)})`,
        400
      );
      return;
    }

    const existing = parseCashSubmitState(emp.cashSubmitPin);
    const pin = existing?.pin || String(Math.floor(1000 + Math.random() * 9000));
    await retryCashWriteConflict(() =>
      prisma.employeeProfile.update({
        where: { id: emp.id },
        data: { cashSubmitPin: encodeCashSubmitState(pin, confirmedDec) },
      })
    );

    const remainingDec = pendingTotal.minus(confirmedDec);
    if (emp.userId) {
      emitCashAmountConfirmed(emp.userId, {
        employeeId: emp.id,
        confirmedAmount: toMoney(confirmedDec),
        pendingAmount: toMoney(pendingTotal),
        remainingAmount: toMoney(remainingDec.gt(0) ? remainingDec : asDecimal(0)),
      });
    }

    sendSuccess(
      res,
      {
        employeeId: emp.id,
        pin,
        confirmedAmount: toMoney(confirmedDec),
        pendingAmount: toMoney(pendingTotal),
        remainingAmount: toMoney(remainingDec.gt(0) ? remainingDec : asDecimal(0)),
      },
      200
    );
  } catch (err: any) {
    sendError(res, err.code || 'INTERNAL_SERVER_ERROR', err.message, err.status || 500);
  }
};

export const verifyCashSubmitSchema = z.object({
  pin: z.string().trim().regex(/^\d{4}$/, 'PIN must be a 4-digit number'),
});

/**
 * Pro: request to submit pending cash to hub partner (POST /vendor/cash-flow/request-submit).
 * Generates a fresh 4-digit PIN and pushes a real-time popup (name, amount, PIN) to the hub partner.
 */
export const requestCashSubmit = async (req: Request, res: Response): Promise<void> => {
  try {
    const actor = await resolvePortalActor(req.user!.userId);
    if (!actor.employeeId) {
      sendError(res, 'FORBIDDEN', 'Only field professionals can submit cash', 403);
      return;
    }

    const [emp, bookings] = await Promise.all([
      prisma.employeeProfile.findUnique({
        where: { id: actor.employeeId },
        select: {
          id: true,
          user: { select: { name: true, phone: true } },
          vendor: { select: { userId: true } },
        },
      }),
      prisma.booking.findMany({
        where: {
          employeeId: actor.employeeId,
          status: 'COMPLETED',
          AND: [
            CASH_NOT_SUBMITTED,
            { OR: [{ paymentMethod: 'CASH' }, { cashCollectedAmount: { not: null } }] },
          ],
        },
        select: {
          id: true,
          paymentMethod: true,
          cashCollectedAmount: true,
          cashCollectedAt: true,
          totalAmount: true,
        },
      }),
    ]);

    if (!emp) {
      sendError(res, 'NOT_FOUND', 'Professional profile not found', 404);
      return;
    }

    const amounts = resolveCashAmountsById(bookings);
    const cashOrders = bookings
      .map((b) => ({ id: b.id, amt: amounts.get(b.id) ?? asDecimal(0) }))
      .filter(({ amt }) => amt.gt(0));

    if (cashOrders.length === 0) {
      sendError(res, 'NO_PENDING_CASH', 'No pending cash to submit', 409);
      return;
    }

    const pendingAmount = toMoney(sumMoney(cashOrders.map((x) => x.amt)));
    const pin = String(Math.floor(1000 + Math.random() * 9000));

    await retryCashWriteConflict(() =>
      prisma.employeeProfile.update({
        where: { id: emp.id },
        data: { cashSubmitPin: pin },
      })
    );

    if (emp.vendor?.userId) {
      const employeeName = emp.user?.name || 'Professional';
      emitCashSubmitRequest(emp.vendor.userId, {
        employeeId: emp.id,
        employeeName,
        employeePhone: emp.user?.phone || '',
        pendingAmount,
        pendingOrdersCount: cashOrders.length,
        pin,
      });
      // Socket only reaches an open app. Push so the provider is notified while the app is closed.
      void sendPushToUserIds([emp.vendor.userId], {
        title: 'Cash submission request',
        body: `${employeeName} is ready to submit ₹${pendingAmount}. Open ServFex to confirm the amount.`,
        data: {
          type: 'cash:submit-request',
          employeeId: emp.id,
          employeeName,
          employeePhone: emp.user?.phone || '',
          pendingAmount,
          pendingOrdersCount: String(cashOrders.length),
          pin,
        },
      }).catch((err) => console.warn('[CashSubmit] provider push failed', err?.message || err));
    }

    sendSuccess(
      res,
      {
        pendingAmount,
        pendingOrdersCount: cashOrders.length,
        requested: true,
      },
      200
    );
  } catch (err: any) {
    sendError(res, err.code || 'INTERNAL_SERVER_ERROR', err.message, err.status || 500);
  }
};

/**
 * Pro: verify the 4-digit PIN shown on the hub partner's screen to complete cash submission
 * (POST /vendor/cash-flow/verify-submit).
 */
export const verifyCashSubmit = async (req: Request, res: Response): Promise<void> => {
  try {
    const actor = await resolvePortalActor(req.user!.userId);
    if (!actor.employeeId) {
      sendError(res, 'FORBIDDEN', 'Only field professionals can verify cash submission', 403);
      return;
    }

    const { pin } = req.body as z.infer<typeof verifyCashSubmitSchema>;

    const result = await retryCashWriteConflict(() =>
      prisma.$transaction(async (tx) => {
      const emp = await tx.employeeProfile.findUnique({
        where: { id: actor.employeeId! },
        select: {
          id: true,
          cashSubmitPin: true,
          user: { select: { name: true } },
          vendor: { select: { userId: true } },
        },
      });
      if (!emp) {
        throw Object.assign(new Error('Professional profile not found'), {
          code: 'NOT_FOUND',
          status: 404,
        });
      }
      const parsedPin = parseCashSubmitState(emp.cashSubmitPin);
      if (!parsedPin || parsedPin.pin !== pin) {
        throw Object.assign(
          new Error("Invalid 4-digit PIN. Ask the Provider for the PIN shown on their screen."),
          { code: 'INVALID_PIN', status: 400 }
        );
      }

      const pendingBookings = await tx.booking.findMany({
        where: {
          employeeId: emp.id,
          status: 'COMPLETED',
          AND: [
            CASH_NOT_SUBMITTED,
            { OR: [{ paymentMethod: 'CASH' }, { cashCollectedAmount: { not: null } }] },
          ],
        },
        select: {
          id: true,
          vendorId: true,
          paymentMethod: true,
          cashCollectedAmount: true,
          cashCollectedAt: true,
          totalAmount: true,
          expertPayout: true,
          expertPayoutAdjustment: true,
          crewChoice: true,
          leadPayoutAmount: true,
        },
        orderBy: [{ createdAt: 'desc' }],
      });

      const collectAmounts = resolveCashAmountsById(pendingBookings);
      const toCollect = pendingBookings
        .map((b) => ({ b, amt: collectAmounts.get(b.id) ?? asDecimal(0) }))
        .filter(({ amt }) => amt.gt(0));

      if (toCollect.length === 0) {
        throw Object.assign(new Error('No pending cash to submit'), {
          code: 'NO_PENDING_CASH',
          status: 409,
        });
      }

      const totalPending = sumMoney(toCollect.map((x) => x.amt));
      const targetAmount =
        parsedPin.confirmedAmount && parsedPin.confirmedAmount.lt(totalPending)
          ? parsedPin.confirmedAmount
          : totalPending;
      const shortfall = totalPending.minus(targetAmount);

      const now = new Date();
      // Mark all pending cash bookings as submitted; any shortfall is deducted from the pro's
      // earnings via a DEDUCT PayoutAdjustment so it flows into salary, earnings, and ledger.
      await tx.booking.updateMany({
        where: { id: { in: pendingBookings.map((b) => b.id) }, ...CASH_NOT_SUBMITTED },
        data: {
          cashSubmittedAt: now,
          cashSubmittedByUserId: req.user!.userId,
        },
      });

      if (shortfall.gt(0)) {
        const anchor = toCollect[0].b;
        const before = asDecimal(anchor.expertPayout ?? 0);
        const after = before.minus(shortfall);
        const netAdjustment = asDecimal(anchor.expertPayoutAdjustment ?? 0).minus(shortfall);

        await tx.booking.update({
          where: { id: anchor.id },
          data: {
            expertPayout: toMoney(after),
            expertPayoutAdjustment: toMoney(netAdjustment),
            ...(anchor.crewChoice === 'TEAM' && anchor.leadPayoutAmount != null
              ? { leadPayoutAmount: toMoney(asDecimal(anchor.leadPayoutAmount).minus(shortfall)) }
              : {}),
          },
        });

        if (anchor.vendorId) {
          await tx.payoutAdjustment.create({
            data: {
              bookingId: anchor.id,
              employeeId: emp.id,
              vendorId: anchor.vendorId,
              type: 'DEDUCT',
              amount: toMoney(shortfall),
              remark: `Cash handover shortfall (submitted ₹${toMoney(targetAmount)} of ₹${toMoney(totalPending)})`,
              payoutBefore: toMoney(before),
              payoutAfter: toMoney(after),
              createdByUserId: req.user!.userId,
            },
          });
        }
      }

      return {
        employeeId: emp.id,
        employeeName: emp.user?.name || 'Professional',
        vendorUserId: emp.vendor?.userId || null,
        collectedAmount: toMoney(targetAmount),
        shortfallDeducted: shortfall.gt(0) ? toMoney(shortfall) : '0.00',
        collectedOrdersCount: toCollect.length,
      };
    })
    );

    // Clear the one-time PIN outside the transaction so concurrent pro GPS pings
    // updating EmployeeProfile cannot abort the handover with a Mongo write conflict.
    prisma.employeeProfile
      .update({
        where: { id: result.employeeId },
        data: { cashSubmitPin: null },
      })
      .catch(() => {});

    if (result.vendorUserId) {
      emitCashSubmitted(result.vendorUserId, {
        employeeId: result.employeeId,
        employeeName: result.employeeName,
        collectedAmount: result.collectedAmount,
        collectedOrdersCount: result.collectedOrdersCount,
      });
    }

    sendSuccess(
      res,
      {
        employeeId: result.employeeId,
        collectedAmount: result.collectedAmount,
        collectedOrdersCount: result.collectedOrdersCount,
      },
      200
    );
  } catch (err: any) {
    sendError(res, err.code || 'INTERNAL_SERVER_ERROR', err.message, err.status || 500);
  }
};

export const collectEmployeeCashSchema = z.object({
  pin: z.string().trim().regex(/^\d{4}$/, 'PIN must be a 4-digit number'),
});

/** Partner: verify pro's 4-digit PIN and mark pending cash collected (POST /vendor/cash-flow/:employeeId/collect). */
export const collectEmployeeCash = async (req: Request, res: Response): Promise<void> => {
  try {
    const actor = await resolvePortalActor(req.user!.userId);
    if (!actor.isVendor) {
      sendError(res, 'FORBIDDEN', 'Only the hub partner can collect cash', 403);
      return;
    }
    let hubIds: string[];
    try {
      ({ hubIds } = await scopedHubIdsForActor(actor, readRequestedHubVendorId(req)));
    } catch (scopeErr: any) {
      sendError(res, scopeErr.code || 'FORBIDDEN', scopeErr.message, scopeErr.status || 403);
      return;
    }

    const employeeId = req.params.employeeId as string;
    const { pin } = req.body as z.infer<typeof collectEmployeeCashSchema>;

    const result = await prisma.$transaction(async (tx) => {
      const emp = await tx.employeeProfile.findFirst({
        where: { id: employeeId, vendorId: { in: hubIds } },
        select: { id: true, cashSubmitPin: true },
      });
      if (!emp) {
        throw Object.assign(new Error('Employee not found in your hub'), {
          code: 'NOT_FOUND',
          status: 404,
        });
      }
      if (!emp.cashSubmitPin || emp.cashSubmitPin !== pin) {
        throw Object.assign(new Error('Invalid 4-digit PIN. Check the PIN on the professional\'s Revenue page.'), {
          code: 'INVALID_PIN',
          status: 400,
        });
      }

      const pendingBookings = await tx.booking.findMany({
        where: {
          employeeId,
          vendorId: { in: hubIds },
          status: 'COMPLETED',
          AND: [
            CASH_NOT_SUBMITTED,
            { OR: [{ paymentMethod: 'CASH' }, { cashCollectedAmount: { not: null } }] },
          ],
        },
        select: {
          id: true,
          paymentMethod: true,
          cashCollectedAmount: true,
          cashCollectedAt: true,
          totalAmount: true,
        },
      });

      const collectAmounts = resolveCashAmountsById(pendingBookings);
      const toCollect = pendingBookings
        .map((b) => ({ id: b.id, amt: collectAmounts.get(b.id) ?? asDecimal(0) }))
        .filter(({ amt }) => amt.gt(0));

      if (toCollect.length === 0) {
        throw Object.assign(new Error('No pending cash to collect for this employee'), {
          code: 'NO_PENDING_CASH',
          status: 409,
        });
      }

      const now = new Date();
      await tx.booking.updateMany({
        where: { id: { in: pendingBookings.map((b) => b.id) }, ...CASH_NOT_SUBMITTED },
        data: {
          cashSubmittedAt: now,
          cashSubmittedByUserId: req.user!.userId,
        },
      });

      return {
        employeeId,
        collectedAmount: toMoney(sumMoney(toCollect.map((x) => x.amt))),
        collectedOrdersCount: toCollect.length,
      };
    });

    prisma.employeeProfile
      .update({
        where: { id: employeeId },
        data: { cashSubmitPin: null },
      })
      .catch(() => {});

    sendSuccess(res, result, 200);
  } catch (err: any) {
    sendError(res, err.code || 'INTERNAL_SERVER_ERROR', err.message, err.status || 500);
  }
};

/** Helper: compute an employee's all-time totalEarnings, cashUsed (unsubmitted + shortfalls), settledPayout, pendingPayout. */
async function computeEmployeePayoutSummary(employeeId: string, hubIds: string[]) {
  const [completed, unsubmittedCash, settlements, standaloneAdjs] = await Promise.all([
    prisma.booking.findMany({
      where: {
        vendorId: { in: hubIds },
        status: 'COMPLETED',
        OR: [{ employeeId }, { helperEmployeeId: employeeId }, { extraCrewEmployeeIds: { has: employeeId } }],
      },
      select: {
        employeeId: true,
        helperEmployeeId: true,
        extraCrewEmployeeIds: true,
        crewChoice: true,
        expertPayout: true,
        leadPayoutAmount: true,
        helperPayoutAmount: true,
        updatedAt: true,
        payoutAdjustments: { select: { type: true, amount: true, remark: true } },
      },
    }),
    prisma.booking.findMany({
      where: {
        employeeId,
        vendorId: { in: hubIds },
        status: 'COMPLETED',
        AND: [
          CASH_NOT_SUBMITTED,
          { OR: [{ paymentMethod: 'CASH' }, { cashCollectedAmount: { not: null } }] },
        ],
      },
      select: { id: true, paymentMethod: true, cashCollectedAmount: true, cashCollectedAt: true, totalAmount: true },
    }),
    prisma.proPayoutSettlement.findMany({
      where: { employeeId },
      select: { amount: true, createdAt: true },
      orderBy: { createdAt: 'desc' },
    }),
    prisma.payoutAdjustment.findMany({
      where: { employeeId, OR: [{ bookingId: null }, { bookingId: { isSet: false } }] },
      select: { type: true, amount: true, createdAt: true },
    }),
  ]);

  const currentMonthPrefix = ymdInBookingTz(new Date()).slice(0, 7);
  let netIncome = asDecimal(0);
  let shortfallTotal = asDecimal(0);
  let monthNetIncome = asDecimal(0);
  let monthShortfall = asDecimal(0);
  for (const b of completed) {
    const share = resolveProBookingPayout(b, employeeId);
    netIncome = netIncome.plus(share);
    const bYmd = ymdInBookingTz(b.updatedAt || new Date());
    const inThisMonth = bYmd.startsWith(currentMonthPrefix);
    if (inThisMonth) monthNetIncome = monthNetIncome.plus(share);
    for (const adj of b.payoutAdjustments) {
      if (adj.type === 'DEDUCT' && /^Cash handover shortfall/i.test((adj.remark || '').trim())) {
        const amt = asDecimal(adj.amount);
        shortfallTotal = shortfallTotal.plus(amt);
        if (inThisMonth) monthShortfall = monthShortfall.plus(amt);
      }
    }
  }
  for (const adj of standaloneAdjs) {
    const signed = adj.type === 'DEDUCT' ? asDecimal(adj.amount).negated() : asDecimal(adj.amount);
    netIncome = netIncome.plus(signed);
    if (ymdInBookingTz(adj.createdAt).startsWith(currentMonthPrefix)) {
      monthNetIncome = monthNetIncome.plus(signed);
    }
  }
  const cashMap = resolveCashAmountsById(unsubmittedCash);
  const unsubmittedTotal = sumMoney([...cashMap.values()]);
  const totalEarnings = netIncome.plus(shortfallTotal);
  const monthEarnings = monthNetIncome.plus(monthShortfall);
  const cashUsed = unsubmittedTotal.plus(shortfallTotal);
  const settledPayout = sumMoney(settlements.map((s) => s.amount));
  const pendingPayout = Prisma.Decimal.max(asDecimal(0), totalEarnings.minus(settledPayout).minus(cashUsed));
  const lastSettlement = settlements.length > 0 ? settlements[0] : null;

  return {
    totalEarnings,
    monthEarnings,
    cashUsed,
    settledPayout,
    pendingPayout,
    lastPayoutAmount: lastSettlement ? lastSettlement.amount : null,
    lastPayoutAt: lastSettlement ? lastSettlement.createdAt.toISOString() : null,
  };
}

/** Provider: list hub employees and their pending payout to be paid (GET /vendor/payouts). */
export const getHubPayouts = async (req: Request, res: Response): Promise<void> => {
  try {
    const actor = await resolvePortalActor(req.user!.userId);
    if (!actor.isVendor && !actor.isManager) {
      sendError(res, 'FORBIDDEN', 'Only hub partner or operations manager can view payouts', 403);
      return;
    }
    const { hubIds } = await scopedHubIdsForActor(actor, readRequestedHubVendorId(req));
    if (hubIds.length === 0) {
      sendError(res, 'HUB_NOT_ASSIGNED', 'No hub assigned', 403);
      return;
    }

    const employees = await prisma.employeeProfile.findMany({
      where: { vendorId: { in: hubIds }, user: { deletedAt: null } },
      select: {
        id: true,
        userId: true,
        payoutConfirmPin: true,
        user: { select: { name: true, phone: true } },
      },
      orderBy: { createdAt: 'desc' },
    });

    const rows = await Promise.all(
      employees.map(async (emp) => {
        const s = await computeEmployeePayoutSummary(emp.id, hubIds);
        const parsed = parseCashSubmitState(emp.payoutConfirmPin);
        return {
          employeeId: emp.id,
          name: emp.user?.name || 'Technician',
          phone: emp.user?.phone || '',
          totalEarnings: toMoney(s.totalEarnings),
          monthEarnings: toMoney(s.monthEarnings),
          cashUsed: toMoney(s.cashUsed),
          settledPayout: toMoney(s.settledPayout),
          pendingPayout: toMoney(s.pendingPayout),
          lastPayoutAmount: s.lastPayoutAmount,
          lastPayoutAt: s.lastPayoutAt,
          activePin: parsed?.pin || null,
          activeAmount: parsed?.confirmedAmount || null,
        };
      })
    );

    rows.sort((a, b) => Number(b.pendingPayout) - Number(a.pendingPayout));
    const totalPending = sumMoney(rows.map((r) => r.pendingPayout));
    sendSuccess(res, { totalPending: toMoney(totalPending), employees: rows }, 200);
  } catch (err: any) {
    sendError(res, err.code || 'INTERNAL_SERVER_ERROR', err.message, err.status || 500);
  }
};

/** Provider: tap Pay on an employee -> generates 4-digit PIN and sends popup to Pro (POST /vendor/payouts/:employeeId/initiate). */
export const initiateEmployeePayout = async (req: Request, res: Response): Promise<void> => {
  try {
    const actor = await resolvePortalActor(req.user!.userId);
    if (!actor.isVendor && !actor.isManager) {
      sendError(res, 'FORBIDDEN', 'Only hub partner or operations manager can initiate payouts', 403);
      return;
    }
    const { hubIds } = await scopedHubIdsForActor(actor, readRequestedHubVendorId(req));
    const employeeId = String(req.params.employeeId || '').trim();
    const emp = await prisma.employeeProfile.findFirst({
      where: { id: employeeId, vendorId: { in: hubIds } },
      select: { id: true, userId: true, vendorId: true, user: { select: { name: true } } },
    });
    if (!emp) {
      sendError(res, 'NOT_FOUND', 'Employee not found in your hub', 404);
      return;
    }

    const summary = await computeEmployeePayoutSummary(emp.id, hubIds);
    const rawAmount = req.body?.amount;
    const payAmt = rawAmount !== undefined && rawAmount !== null && String(rawAmount).trim() !== ''
      ? asDecimal(String(rawAmount))
      : summary.pendingPayout;
    if (payAmt.lte(0)) {
      sendError(res, 'BAD_REQUEST', 'No pending payout to pay', 400);
      return;
    }
    if (payAmt.gt(summary.pendingPayout.plus(0.01))) {
      sendError(res, 'BAD_REQUEST', `Amount cannot exceed pending payout (₹${toMoney(summary.pendingPayout)})`, 400);
      return;
    }

    const pin = String(Math.floor(1000 + Math.random() * 9000));
    const amountStr = toMoney(payAmt);
    await retryCashWriteConflict(() =>
      prisma.employeeProfile.update({
        where: { id: emp.id },
        data: { payoutConfirmPin: encodeCashSubmitState(pin, payAmt) },
      })
    );

    const providerName = actor.user?.name || 'Provider';
    emitPayoutRequest(emp.userId, {
      employeeId: emp.id,
      providerName,
      amount: amountStr,
    });

    sendSuccess(
      res,
      {
        employeeId: emp.id,
        employeeName: emp.user?.name || 'Technician',
        amount: amountStr,
        pin,
      },
      200
    );
  } catch (err: any) {
    sendError(res, err.code || 'INTERNAL_SERVER_ERROR', err.message, err.status || 500);
  }
};

/** Pro: enter the 4-digit PIN from Provider to confirm payout received (POST /vendor/payouts/verify). */
export const verifyEmployeePayout = async (req: Request, res: Response): Promise<void> => {
  try {
    const actor = await resolvePortalActor(req.user!.userId);
    if (!actor.employeeId) {
      sendError(res, 'FORBIDDEN', 'Only field professionals can verify payouts', 403);
      return;
    }
    const pin = String(req.body?.pin || '').trim();
    if (!/^\d{4}$/.test(pin)) {
      sendError(res, 'BAD_REQUEST', 'Enter a valid 4-digit PIN', 400);
      return;
    }

    const emp = await prisma.employeeProfile.findUnique({
      where: { id: actor.employeeId },
      select: {
        id: true,
        userId: true,
        vendorId: true,
        payoutConfirmPin: true,
        user: { select: { name: true } },
        vendor: { select: { userId: true } },
      },
    });
    if (!emp) {
      sendError(res, 'NOT_FOUND', 'Employee profile not found', 404);
      return;
    }

    const state = parseCashSubmitState(emp.payoutConfirmPin);
    if (!state || state.pin !== pin || !state.confirmedAmount) {
      sendError(res, 'INVALID_PIN', 'Incorrect payout PIN. Check with your provider.', 400);
      return;
    }

    const paidAmount = toMoney(state.confirmedAmount);
    await prisma.proPayoutSettlement.create({
      data: {
        vendorId: emp.vendorId,
        employeeId: emp.id,
        amount: paidAmount,
        paidByUserId: emp.vendor?.userId || emp.userId,
      },
    });

    prisma.employeeProfile
      .update({ where: { id: emp.id }, data: { payoutConfirmPin: null } })
      .catch(() => {});

    const allSettlements = await prisma.proPayoutSettlement.findMany({
      where: { employeeId: emp.id },
      select: { amount: true },
    });
    const settledPayout = toMoney(sumMoney(allSettlements.map((s) => s.amount)));

    emitPayoutCompleted([emp.userId, emp.vendor?.userId || ''], {
      employeeId: emp.id,
      employeeName: emp.user?.name || 'Technician',
      amount: paidAmount,
      settledPayout,
    });

    sendSuccess(res, { employeeId: emp.id, paidAmount, settledPayout }, 200);
  } catch (err: any) {
    sendError(res, err.code || 'INTERNAL_SERVER_ERROR', err.message, err.status || 500);
  }
};

/** Provider: directly settle a full or partial payout with mandatory proof image (POST /vendor/payouts/:employeeId/settle). */
export const settleEmployeePayout = async (req: Request, res: Response): Promise<void> => {
  try {
    const actor = await resolvePortalActor(req.user!.userId);
    if (!actor.isVendor && !actor.isManager) {
      sendError(res, 'FORBIDDEN', 'Only hub partner or operations manager can settle payouts', 403);
      return;
    }
    const { hubIds } = await scopedHubIdsForActor(actor, readRequestedHubVendorId(req));
    const employeeId = String(req.params.employeeId || '').trim();
    const emp = await prisma.employeeProfile.findFirst({
      where: { id: employeeId, vendorId: { in: hubIds } },
      select: { id: true, userId: true, vendorId: true, user: { select: { name: true } } },
    });
    if (!emp) {
      sendError(res, 'NOT_FOUND', 'Employee not found in your hub', 404);
      return;
    }

    const proofImage = String(req.body?.proofImage || '').trim();
    if (!proofImage) {
      sendError(res, 'BAD_REQUEST', 'Payment proof image is required', 400);
      return;
    }

    const summary = await computeEmployeePayoutSummary(emp.id, hubIds);
    const rawAmount = req.body?.amount;
    const payAmt = rawAmount !== undefined && rawAmount !== null && String(rawAmount).trim() !== ''
      ? asDecimal(String(rawAmount))
      : summary.pendingPayout;
    if (payAmt.lte(0)) {
      sendError(res, 'BAD_REQUEST', 'Amount must be greater than 0', 400);
      return;
    }
    if (payAmt.gt(summary.pendingPayout.plus(0.01))) {
      sendError(res, 'BAD_REQUEST', `Amount cannot exceed current payout balance (₹${toMoney(summary.pendingPayout)})`, 400);
      return;
    }

    const amountStr = toMoney(payAmt);
    const created = await prisma.proPayoutSettlement.create({
      data: {
        vendorId: emp.vendorId,
        employeeId: emp.id,
        amount: amountStr,
        proofImage,
        paidByUserId: req.user!.userId,
      },
      select: { id: true, createdAt: true },
    });

    const allSettlements = await prisma.proPayoutSettlement.findMany({
      where: { employeeId: emp.id },
      select: { amount: true },
    });
    const settledPayout = toMoney(sumMoney(allSettlements.map((s) => s.amount)));

    emitPayoutCompleted([emp.userId, req.user!.userId], {
      employeeId: emp.id,
      employeeName: emp.user?.name || 'Technician',
      amount: amountStr,
      settledPayout,
    });

    void notifyUsers(
      [emp.userId],
      'Payout Received',
      `₹${amountStr} has been settled to your account.`,
      { type: 'PAYOUT_SETTLED', amount: amountStr, settledPayout }
    );

    sendSuccess(
      res,
      {
        settlementId: created.id,
        employeeId: emp.id,
        amount: amountStr,
        settledPayout,
        paidAt: created.createdAt.toISOString(),
      },
      200
    );
  } catch (err: any) {
    sendError(res, err.code || 'INTERNAL_SERVER_ERROR', err.message, err.status || 500);
  }
};
