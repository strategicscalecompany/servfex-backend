import { randomUUID } from 'crypto';
import { Request, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../config/prisma';
import { generateStartOtp, customerStartOtpPayload, customerCompletionOtpPayload } from '../utils/start-otp';
import { sendSuccess, sendError } from '../utils/response';
import { emitBookingRefresh, emitBookingEvent, emitDeskCustomerAddressSaved } from '../utils/realtime';
import { AssignmentMethod, Prisma, BookingStatus } from '@prisma/client';
import { env } from '../config/env';
import {
  addSeconds,
  isValidCoordinate,
  resolveWarehouse,
  type WarehouseCandidate,
} from '../services/dispatch.rules';
import { releaseDispatchOnCancel, syncDispatchTimer } from '../services/dispatch.service';
import { issueCompletionOtp, issueStartOtp, setLocationSharing } from '../services/execution.service';
import { notifyUsers } from '../services/notify.service';
import {
  ensureCustomerReviewNotification,
  markCustomerReviewNotificationsRead,
} from '../services/review-notification.service';
import { scheduleDispatch } from '../services/dispatch.scheduler';
import { asDecimal, toMoney } from '../utils/money';
import { priceSelectedAddOns } from '../utils/booking-addons';
import { normalizeIndianMobile } from '../utils/otp.util';
import {
  confirmMobileOtp,
  findCustomerByEmail,
  findCustomerByPhone,
  hostProfilePhoto,
  isPlaceholderEmail,
  phonePlaceholderEmail,
} from '../services/customer-onboarding.service';
import { consumeSlotHold, SlotHoldError } from '../services/slot.hold';
import {
  claimFreeCrewOrThrow,
  writeCrewAssignmentInTx,
} from '../services/crew.assign';
import { findEligibleEmployeeIds, resolveRequiredProfessionals } from '../services/tag.eligibility';
import { generateAvailableSlots, resolveBookingDurationMinutes } from '../services/slot.engine';
import { assertTimedSlotCapacity, SLOT_TAKEN_MESSAGE } from '../services/slot.engine';
import { formatTimeSlotLabel } from '../config/scheduling';
import { DispatchError } from '../services/dispatch.errors';
import {
  createCustomerSupportTicket,
  getCustomerSupportBootstrap,
} from '../services/support.service';
import {
  contiguousVisitSegmentAround,
  findPreferredCrewForCartGroup,
  loadCartGroupBookings,
  loadVisitChain,
  loadVisitChainsReadOnly,
  relinkVisitChainForCartGroup,
  sumChainAmount,
  visitChainDto,
} from '../services/booking-visit-chain';
import {
  attachReservationBooking,
  bookingPayableAmount,
  quoteRedemption,
  markBookingCoinsReleased,
  releaseBookingCoins,
  releaseReservation,
  reserveCoins,
  splitCoins,
} from '../services/coins.service';
import { priceQuoteItems } from './coins.controller';

// -------------------------------------------------------------
// Validation Schemas
// -------------------------------------------------------------
export const registerCustomerSchema = z.object({
  name: z.string().min(2, 'Name must be at least 2 characters'),
  email: z.string().email('Invalid email address').optional(),
  phone: z.string().min(10, 'Phone must be at least 10 digits').optional(),
  profilePhotoUrl: z.string().url().optional(),
});

export const updateCustomerProfileSchema = z.object({
  name: z.string().min(2).optional(),
  email: z
    .string()
    .trim()
    .optional()
    .refine(
      (value) => !value || z.string().email().safeParse(value).success,
      'Please enter a valid email address'
    ),
  phone: z.string().min(10).optional(),
  otp: z.string().min(4).optional(),
  profilePhotoUrl: z
    .string()
    .min(1)
    .max(8_000_000)
    .refine(
      (value) =>
        value.startsWith('http://') ||
        value.startsWith('https://') ||
        value.startsWith('data:image/'),
      'Profile photo must be an image URL or image data'
    )
    .optional(),
  emergencyContact: z.string().optional(),
  alternateContact: z.string().optional(),
  notes: z.string().optional(),
});

export const addressSchema = z.object({
  label: z.string().default('Home'),
  addressLine1: z.string().min(3, 'Address line 1 is required'),
  addressLine2: z.string().optional(),
  landmark: z.string().optional(),
  city: z.string().min(2, 'City is required'),
  state: z.string().min(2, 'State is required'),
  postalCode: z.string().min(4, 'Postal code is required'),
  latitude: z.number().optional(),
  longitude: z.number().optional(),
  isDefault: z.boolean().default(false),
});

export const createBookingSchema = z.object({
  serviceId: z.string().uuid('Invalid service ID'),
  packageId: z
    .string()
    .optional()
    .nullable()
    .transform((val) => {
      if (!val) return null;
      const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
      return uuidRegex.test(val) ? val : null;
    }),
  addressId: z
    .string()
    .optional()
    .nullable()
    .transform((val) => {
      if (!val) return null;
      const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
      return uuidRegex.test(val) ? val : null;
    }),
  scheduledDate: z
    .string()
    .min(1)
    .transform((val) => {
      const trimmed = (val || '').trim();
      if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
        return trimmed;
      }
      const today = new Date();
      if (trimmed.toLowerCase().includes('today')) {
        return today.toISOString().split('T')[0];
      }
      if (trimmed.toLowerCase().includes('tomorrow')) {
        const tomorrow = new Date(today);
        tomorrow.setDate(today.getDate() + 1);
        return tomorrow.toISOString().split('T')[0];
      }
      const parsed = new Date(trimmed);
      if (!isNaN(parsed.getTime())) {
        return parsed.toISOString().split('T')[0];
      }
      return today.toISOString().split('T')[0];
    }),
  scheduledTimeSlot: z.string().min(1, 'Scheduled time slot is required'),
  scheduledStartAt: z.string().min(10).optional().nullable(),
  scheduledEndAt: z.string().min(10).optional().nullable(),
  quantity: z.coerce.number().int().min(1).max(9).optional().default(1),
  addOnIds: z.array(z.string().uuid()).max(20).optional().default([]),
  slotHoldId: z.string().uuid().optional().nullable(),
  slotType: z.enum(['NORMAL', 'EXPRESS']).optional(),
  paymentMethod: z.enum(['ONLINE', 'CASH', 'UPI', 'CARD', 'WALLET']).default('ONLINE'),
  notes: z.string().optional(),
  alternateContact: z.string().optional(),
  /** Multi-package checkout: same UUID on every createBooking in one cart submit. */
  cartGroupId: z.string().uuid().optional().nullable(),
  cartGroupIndex: z.number().int().min(0).optional().nullable(),
  redeemCoins: z.boolean().optional(),
  vendorId: z
    .string()
    .optional()
    .nullable()
    .transform((val) => {
      if (!val) return null;
      const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
      return uuidRegex.test(val) ? val : null;
    }),
});

export const createCartBookingsSchema = z.object({
  cartGroupId: z.string().uuid().optional().nullable(),
  redeemCoins: z.boolean().optional(),
  items: z.array(createBookingSchema).min(1).max(10),
});

export const cancelBookingSchema = z.object({
  reason: z.string().min(3, 'Cancellation reason must be provided'),
});

export const rescheduleBookingSchema = z.object({
  scheduledDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Scheduled date must be YYYY-MM-DD'),
  scheduledTimeSlot: z.string().min(3, 'Scheduled time slot is required'),
});

export const customerRescheduleBookingSchema = rescheduleBookingSchema.extend({
  scheduledStartAt: z.string().min(10, 'Scheduled start is required'),
  scheduledEndAt: z.string().min(10, 'Scheduled end is required'),
});

const CUSTOMER_RESCHEDULE_STATUSES: BookingStatus[] = ['PENDING', 'ACCEPTED', 'ASSIGNED', 'ON_HOLD'];

export const submitReviewSchema = z.object({
  rating: z.number().int().min(1).max(5),
  comment: z.string().optional(),
});

export const reportIssueSchema = z
  .object({
    reason: z.string().min(5, 'Dispute reason must be at least 5 characters').optional(),
    issueReason: z.string().min(5, 'Dispute reason must be at least 5 characters').optional(),
  })
  .refine((d) => Boolean((d.reason || d.issueReason || '').trim()), {
    message: 'Dispute reason must be at least 5 characters',
  });

function normalizeOptionalContact(raw?: string | null): string | null | undefined {
  if (raw === undefined) return undefined;
  const digits = String(raw || '').replace(/\D/g, '').slice(-10);
  if (!digits) return null;
  return digits.length === 10 ? digits : undefined;
}

function publicProfessional(employee: any) {
  if (!employee) return employee;
  const name = employee.user?.name || employee.name || 'Service professional';
  return {
    id: employee.id,
    specialization: employee.specialization || null,
    rating: employee.rating ?? null,
    user: {
      name,
      profilePhotoUrl: employee.user?.profilePhotoUrl || employee.photoUrl || null,
    },
    name,
    photoUrl: employee.user?.profilePhotoUrl || employee.photoUrl || null,
  };
}

function publicCustomer<T extends { email?: string | null; customerProfile?: { emergencyContact?: string | null } | null }>(
  user: T
) {
  return {
    ...user,
    email: isPlaceholderEmail(user.email) ? '' : user.email || '',
    emergencyContact: user.customerProfile?.emergencyContact || '',
  };
}

// -------------------------------------------------------------
// Customer Auth & Registration
// -------------------------------------------------------------

export const registerCustomer = async (req: Request, res: Response): Promise<void> => {
  try {
    const firebaseUser = req.firebaseUser;
    if (!firebaseUser) {
      sendError(res, 'UNAUTHORIZED', 'Verified Firebase authentication token required', 401);
      return;
    }

    const { name, email, phone, profilePhotoUrl } = req.body;
    const finalEmail = (email || firebaseUser.email || `customer_${firebaseUser.uid.slice(0, 8)}@servfex.user`).toLowerCase().trim();
    const finalPhone = phone || firebaseUser.phone_number || null;
    const finalName = name || firebaseUser.name || 'ServFex Customer';

    // Check if user already exists
    const existing = await prisma.user.findFirst({
      where: {
        OR: [
          { firebaseUid: firebaseUser.uid },
          { email: finalEmail },
          ...(finalPhone ? [{ phone: finalPhone }] : []),
        ],
      },
      include: { customerProfile: true },
    });

    if (existing) {
      // Super Admin / BOM cannot use the customer app via this identity.
      if (existing.role === 'SUPER_ADMIN' || existing.role === 'OPERATIONS_MANAGER') {
        sendError(
          res,
          'FORBIDDEN',
          'This identity is registered with a partner account and cannot be used for the customer app.',
          403
        );
        return;
      }

      // CUSTOMER + partner workforce (EMPLOYEE/VENDOR): link Firebase and ensure CustomerProfile.
      // Never demote EMPLOYEE/VENDOR role — partner app auth depends on it.
      const updated = await prisma.user.update({
        where: { id: existing.id },
        data: {
          firebaseUid: existing.firebaseUid || firebaseUser.uid,
          isVerified: true,
          name: existing.name || finalName,
          phone: existing.phone || finalPhone,
          profilePhotoUrl: existing.profilePhotoUrl || profilePhotoUrl || firebaseUser.picture || null,
          lastLoginAt: new Date(),
          customerProfile: {
            upsert: {
              create: { totalBookings: 0, totalSpent: '0.00' },
              update: {},
            },
          },
        },
        include: { customerProfile: true },
      });
      sendSuccess(res, { user: updated }, 200);
      return;
    }

    const newUser = await prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: {
          firebaseUid: firebaseUser.uid,
          email: finalEmail,
          phone: finalPhone,
          name: finalName,
          profilePhotoUrl: profilePhotoUrl || firebaseUser.picture || null,
          role: 'CUSTOMER',
          status: 'ACTIVE',
          isVerified: true,
          customerProfile: {
            create: {
              totalBookings: 0,
              totalSpent: '0.00',
            },
          },
        },
        include: {
          customerProfile: true,
        },
      });
      return user;
    });

    sendSuccess(res, { user: newUser }, 201);
  } catch (err: any) {
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

export const getCustomerProfile = async (req: Request, res: Response): Promise<void> => {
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
        customerProfile: true,
        addresses: {
          orderBy: [{ isDefault: 'desc' }, { createdAt: 'desc' }],
        },
      },
    });

    if (!user) {
      sendError(res, 'NOT_FOUND', 'Customer profile not found', 404);
      return;
    }

    sendSuccess(res, { customer: publicCustomer(user) }, 200);
  } catch (err: any) {
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

export const updateCustomerProfile = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    const {
      name,
      email,
      phone,
      otp,
      profilePhotoUrl,
      emergencyContact,
      alternateContact,
      notes,
    } = req.body;

    const current = await prisma.user.findUnique({
      where: { id: userId },
      include: { customerProfile: true },
    });
    if (!current) {
      sendError(res, 'NOT_FOUND', 'Customer profile not found', 404);
      return;
    }

    let nextPhone: string | undefined;
    if (phone) {
      const mobileVal = normalizeIndianMobile(phone);
      if (!mobileVal.valid || !mobileVal.clean10Digit) {
        sendError(
          res,
          'INVALID_MOBILE_NUMBER',
          mobileVal.error || 'Please enter a valid 10-digit Indian mobile number',
          400
        );
        return;
      }
      const currentDigits = (current.phone || '').replace(/\D/g, '').slice(-10);
      if (mobileVal.clean10Digit !== currentDigits) {
        if (!otp) {
          sendError(
            res,
            'OTP_REQUIRED',
            'Verify the new mobile number with the OTP we send before saving it.',
            400
          );
          return;
        }
        const verified = await confirmMobileOtp({ rawMobile: phone, otp: String(otp) });
        if (!verified.success) {
          sendError(res, verified.code, verified.message, verified.status);
          return;
        }
        const taken = await findCustomerByPhone({
          phone: verified.clean10Digit,
          displayPhone: verified.displayPhone,
          normalizedMobile: verified.normalized,
        });
        if (taken && taken.id !== userId) {
          sendError(
            res,
            'IDENTITY_IN_USE',
            'That mobile number is already linked to another ServFex account.',
            409
          );
          return;
        }
        nextPhone = verified.clean10Digit;
      }
    }

    let nextEmail: string | undefined;
    if (typeof email === 'string') {
      const trimmed = email.trim().toLowerCase();
      if (trimmed && !isPlaceholderEmail(trimmed)) {
        const taken = await findCustomerByEmail(trimmed);
        if (taken && taken.id !== userId) {
          sendError(
            res,
            'IDENTITY_IN_USE',
            'That email is already linked to another ServFex account.',
            409
          );
          return;
        }
        nextEmail = trimmed;
      }
    }

    let hostedPhotoUrl: string | undefined;
    if (profilePhotoUrl !== undefined) {
      try {
        hostedPhotoUrl = (await hostProfilePhoto(profilePhotoUrl)) || undefined;
      } catch (err: any) {
        if (err?.code === 'PAYLOAD_TOO_LARGE') {
          sendError(res, 'PAYLOAD_TOO_LARGE', err.message, 413);
          return;
        }
        throw err;
      }
      if (!hostedPhotoUrl) {
        sendError(res, 'UPLOAD_FAILED', 'Could not save your profile photo. Please try again.', 422);
        return;
      }
    }

    const nextAlternate = normalizeOptionalContact(alternateContact ?? emergencyContact);

    const updated = await prisma.$transaction(async (tx) => {
      const user = await tx.user.update({
        where: { id: userId },
        data: {
          ...(name ? { name } : {}),
          ...(nextPhone
            ? {
                phone: nextPhone,
                ...(isPlaceholderEmail(current.email)
                  ? { email: phonePlaceholderEmail(nextPhone) }
                  : {}),
              }
            : {}),
          ...(nextEmail ? { email: nextEmail } : {}),
          ...(hostedPhotoUrl !== undefined ? { profilePhotoUrl: hostedPhotoUrl } : {}),
          customerProfile: {
            upsert: {
              create: {
                emergencyContact: nextAlternate ?? null,
                notes: notes || null,
              },
              update: {
                ...(nextAlternate !== undefined ? { emergencyContact: nextAlternate } : {}),
                ...(notes !== undefined ? { notes } : {}),
              },
            },
          },
        },
        include: {
          customerProfile: true,
        },
      });
      return user;
    });

    sendSuccess(res, { customer: publicCustomer(updated) }, 200);
  } catch (err: any) {
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

// -------------------------------------------------------------
// Customer Address Book
// -------------------------------------------------------------

export const getCustomerAddresses = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    // Hide BOM desk-seeded addresses until the customer saves their own (which replaces them).
    const addresses = await prisma.userAddress.findMany({
      where: { userId, NOT: { source: 'DESK_BOM' } },
      orderBy: [{ isDefault: 'desc' }, { createdAt: 'desc' }],
    });
    sendSuccess(res, { addresses }, 200);
  } catch (err: any) {
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

export const addCustomerAddress = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    const data = req.body;

    const newAddress = await prisma.$transaction(async (tx) => {
      // Customer's first self-save replaces unused BOM desk-seeded addresses.
      // Keep desk addresses that bookings still reference (Booking.addressId is required).
      const deskAddresses = await tx.userAddress.findMany({
        where: { userId, source: 'DESK_BOM' },
        select: { id: true, bookings: { select: { id: true }, take: 1 } },
      });
      const unusedDeskIds = deskAddresses
        .filter((address) => address.bookings.length === 0)
        .map((address) => address.id);
      if (unusedDeskIds.length > 0) {
        await tx.userAddress.deleteMany({
          where: { id: { in: unusedDeskIds } },
        });
      }
      if (data.isDefault) {
        await tx.userAddress.updateMany({
          where: { userId },
          data: { isDefault: false },
        });
      }
      return tx.userAddress.create({
        data: {
          ...data,
          userId,
          source: 'CUSTOMER_APP',
        },
      });
    });

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { phone: true, email: true },
    });
    emitDeskCustomerAddressSaved({
      userId,
      phone: user?.phone,
      email: user?.email,
    });

    sendSuccess(res, { address: newAddress }, 201);
  } catch (err: any) {
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

export const updateCustomerAddress = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    const id = req.params.id as string;
    const data = req.body;

    const address = await prisma.userAddress.findFirst({
      where: { id, userId },
    });

    if (!address) {
      sendError(res, 'NOT_FOUND', 'Address not found or unauthorized', 404);
      return;
    }

    const updated = await prisma.$transaction(async (tx) => {
      if (data.isDefault) {
        await tx.userAddress.updateMany({
          where: { userId, id: { not: id } },
          data: { isDefault: false },
        });
      }
      return tx.userAddress.update({
        where: { id },
        data,
      });
    });

    sendSuccess(res, { address: updated }, 200);
  } catch (err: any) {
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

export const deleteCustomerAddress = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    const id = req.params.id as string;

    const address = await prisma.userAddress.findFirst({
      where: { id, userId },
    });

    if (!address) {
      sendError(res, 'NOT_FOUND', 'Address not found or unauthorized', 404);
      return;
    }

    await prisma.userAddress.delete({ where: { id } });
    sendSuccess(res, null, 200);
  } catch (err: any) {
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

export const setDefaultCustomerAddress = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    const id = req.params.id as string;

    const address = await prisma.userAddress.findFirst({
      where: { id, userId },
    });

    if (!address) {
      sendError(res, 'NOT_FOUND', 'Address not found or unauthorized', 404);
      return;
    }

    await prisma.$transaction([
      prisma.userAddress.updateMany({
        where: { userId },
        data: { isDefault: false },
      }),
      prisma.userAddress.update({
        where: { id },
        data: { isDefault: true },
      }),
    ]);

    sendSuccess(res, null, 200);
  } catch (err: any) {
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

// -------------------------------------------------------------
// Customer Bookings
// -------------------------------------------------------------

function calculateDistanceKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Math.round(R * c * 10) / 10;
}

function isMongoWriteConflict(err: any): boolean {
  const msg = String(err?.message || '');
  return (
    err?.code === 'P2034' ||
    err?.code === 112 ||
    Boolean(err?.errorLabels?.includes?.('TransientTransactionError')) ||
    /write conflict|transaction.*aborted|TransientTransactionError/i.test(msg)
  );
}

/**
 * Pro GPS pings write the same EmployeeProfile doc the claim transaction stamps, so Mongo can
 * abort a valid claim with a write conflict. Retry; capacity is re-checked on every attempt.
 */
async function withWriteConflictRetry<T>(run: () => Promise<T>, attempts = 4): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await run();
    } catch (err: any) {
      if (attempt >= attempts || err?.code === 'SLOT_TAKEN' || !isMongoWriteConflict(err)) throw err;
      await new Promise((r) => setTimeout(r, 150 * attempt));
    }
  }
}

const BOOKING_CREATE_INCLUDE = {
  customer: {
    include: {
      user: { select: { name: true, phone: true, email: true } },
    },
  },
  service: {
    select: { id: true, name: true, slug: true, startingPrice: true, durationText: true, iconUrl: true, imageUrl: true },
  },
  package: true,
  address: true,
  vendor: true,
  employee: {
    include: {
      user: { select: { name: true, phone: true } },
    },
  },
  statusHistory: true,
} as const;

const VENDOR_ROUTE_TTL_MS = 20_000;

async function fetchCandidateVendorsForBooking() {
  return prisma.vendorProfile.findMany({
    where: {
      isActive: true,
      kycStatus: { not: 'REJECTED' },
    },
    select: {
      id: true,
      latitude: true,
      longitude: true,
      serviceRadiusKm: true,
      location: true,
      warehouseName: true,
      companyName: true,
      user: { select: { id: true, name: true } },
      vendorServices: {
        where: { isActive: true },
        select: { serviceId: true, customPrice: true },
      },
      employees: {
        where: { isAvailable: true },
        select: { id: true },
        take: 25,
      },
    },
  });
}

let vendorRouteCache: {
  at: number;
  rows: Awaited<ReturnType<typeof fetchCandidateVendorsForBooking>>;
} | null = null;

async function loadCandidateVendorsForBooking() {
  if (vendorRouteCache && Date.now() - vendorRouteCache.at < VENDOR_ROUTE_TTL_MS) {
    return vendorRouteCache.rows;
  }
  const rows = await fetchCandidateVendorsForBooking();
  vendorRouteCache = { at: Date.now(), rows };
  return rows;
}

export const createBooking = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    const {
      serviceId,
      packageId,
      addressId,
      scheduledDate,
      scheduledTimeSlot,
      scheduledStartAt: scheduledStartAtRaw,
      scheduledEndAt: scheduledEndAtRaw,
      quantity: rawQuantity = 1,
      slotHoldId,
      slotType,
      paymentMethod,
      notes,
      vendorId,
      alternateContact,
      cartGroupId: cartGroupIdRaw,
      cartGroupIndex: cartGroupIndexRaw,
    } = req.body;
    const cartGroupId =
      typeof cartGroupIdRaw === 'string' && cartGroupIdRaw.trim() ? cartGroupIdRaw.trim() : null;
    const cartGroupIndex =
      typeof cartGroupIndexRaw === 'number' && Number.isFinite(cartGroupIndexRaw)
        ? Math.max(0, Math.floor(cartGroupIndexRaw))
        : null;

    if (Array.isArray(req.body?.addOnIds) && req.body.addOnIds.length > 0) {
      const earlyAddOns = await priceSelectedAddOns(packageId, req.body.addOnIds);
      if (earlyAddOns.error) {
        sendError(res, 'ADDON_NOT_AVAILABLE', earlyAddOns.error, 400);
        return;
      }
    }

    let consumedHold: Awaited<ReturnType<typeof consumeSlotHold>> | null = null;
    if (slotHoldId) {
      try {
        consumedHold = await consumeSlotHold(slotHoldId, userId);
      } catch (err) {
        if (err instanceof SlotHoldError) {
          sendError(res, err.code, err.message, err.httpStatus);
          return;
        }
        throw err;
      }
    }

    const timedStart = consumedHold?.scheduledStartAt
      ? consumedHold.scheduledStartAt
      : scheduledStartAtRaw
        ? new Date(scheduledStartAtRaw)
        : null;
    const timedEnd = consumedHold?.scheduledEndAt
      ? consumedHold.scheduledEndAt
      : scheduledEndAtRaw
        ? new Date(scheduledEndAtRaw)
        : null;
    const effectiveSlotLabel =
      timedStart && timedEnd ? formatTimeSlotLabel(timedStart, timedEnd) : scheduledTimeSlot;
    const effectiveDate = consumedHold?.scheduledDate || scheduledDate;
    const effectiveSlotType = consumedHold?.slotType || slotType || 'NORMAL';
    const savedAlternate = normalizeOptionalContact(alternateContact);
    const bookingNotes = [
      notes?.trim() || '',
      savedAlternate ? `Alternate contact: ${savedAlternate}` : '',
    ]
      .filter(Boolean)
      .join('\n') || null;

    // Concurrently fetch address, service, customer profile, and active providers.
    // Admin notify list is loaded after the booking is saved so checkout is not blocked.
    const [existingAddress, service, customerProfile, candidateVendors] = await Promise.all([
      addressId
        ? prisma.userAddress.findFirst({ where: { id: addressId, userId } })
        : prisma.userAddress.findFirst({ where: { userId }, orderBy: [{ isDefault: 'desc' }, { createdAt: 'desc' }] }),
      prisma.service.findFirst({
        where: { id: serviceId, isActive: true, deletedAt: null },
        include: { packages: { where: { isActive: true } } },
      }),
      prisma.customerProfile.upsert({
        where: { userId },
        create: { userId, emergencyContact: savedAlternate || null },
        update: savedAlternate ? { emergencyContact: savedAlternate } : {},
      }),
      loadCandidateVendorsForBooking(),
    ]);

    if (!service) {
      sendError(res, 'BAD_REQUEST', 'Service not found or inactive', 400);
      return;
    }

    let address = existingAddress;
    if (!address) {
      address = await prisma.userAddress.findFirst({
        where: { userId },
        orderBy: [{ isDefault: 'desc' }, { createdAt: 'desc' }],
      });
    }

    if (!address) {
      sendError(res, 'BAD_REQUEST', 'Please add your full location (house/flat, landmark, and area) before placing a booking', 400);
      return;
    }

    // Warehouse routing: find candidate hubs offering this service and determine best match
    let matchedVendor: (typeof candidateVendors)[0] | null = null;
    if (candidateVendors.length > 0) {
      const warehouseCandidates: WarehouseCandidate[] = candidateVendors.map((vendor) => ({
        id: vendor.id,
        latitude: vendor.latitude,
        longitude: vendor.longitude,
        serviceRadiusKm: vendor.serviceRadiusKm ?? 25,
        location: vendor.location || '',
        offersService: vendor.vendorServices.length === 0 || vendor.vendorServices.some((vs) => vs.serviceId === serviceId),
        availableExperts: vendor.employees.length,
      }));

      const point = isValidCoordinate(address.latitude, address.longitude)
        ? { lat: address.latitude as number, lng: address.longitude as number }
        : null;

      const resolution = resolveWarehouse(warehouseCandidates, point, address.city, vendorId);
      if (resolution) {
        matchedVendor = candidateVendors.find((v) => v.id === resolution.vendorId) || null;
      }
    }

    const assignedVendorId = matchedVendor ? matchedVendor.id : null;

    // A package that has sub-packages is a non-bookable group — only its sub-packages can be booked.
    const groupPackageIds = new Set(
      service.packages.map((pkg) => pkg.parentPackageId).filter((id): id is string => !!id)
    );
    let selectedPackage = packageId
      ? service.packages.find((pkg) => pkg.id === packageId)
      : undefined;
    if (selectedPackage && groupPackageIds.has(selectedPackage.id)) {
      sendError(
        res,
        'SUB_PACKAGE_REQUIRED',
        'Please choose one of the options (sub-packages) for this service before booking.',
        400
      );
      return;
    }
    if (!selectedPackage) {
      selectedPackage = service.packages.find((pkg) => !groupPackageIds.has(pkg.id));
    }

    let basePrice = asDecimal(service.startingPrice);
    let actualPackageId: string | null = null;
    if (selectedPackage) {
      actualPackageId = selectedPackage.id;
      basePrice = asDecimal(
        selectedPackage.discountedPrice ?? selectedPackage.originalPrice ?? service.startingPrice
      );
    }

    // Requirement options use the BOM hub discount. A service custom price must not replace every option with one amount.
    const hubAssignment = matchedVendor?.vendorServices.find((vs) => vs.serviceId === serviceId);
    if (selectedPackage?.parentPackageId) {
      const { resolveHubOptionSellPrice } = await import('../services/hub-pricing.service');
      basePrice = await resolveHubOptionSellPrice({
        vendorId: matchedVendor?.id,
        pkg: selectedPackage,
        fallback: basePrice,
      });
    } else if (hubAssignment?.customPrice != null && String(hubAssignment.customPrice).trim() !== '') {
      basePrice = asDecimal(hubAssignment.customPrice);
    }

    // Zero GST / taxes and zero extra commission markup on bookings
    const taxes = new Prisma.Decimal(0);
    const effectiveQuantity = Math.min(9, Math.max(1, Number(rawQuantity) || 1));
    basePrice = basePrice.mul(effectiveQuantity);
    const pricedAddOns = await priceSelectedAddOns(actualPackageId, req.body?.addOnIds);
    if (pricedAddOns.error) {
      sendError(res, 'ADDON_NOT_AVAILABLE', pricedAddOns.error, 400);
      return;
    }
    basePrice = basePrice.plus(pricedAddOns.total);
    const totalAmount = basePrice;
    const preparedShare = (req as Request & { servfexCoinShare?: { coins: number; discount: string } }).servfexCoinShare;
    let coinShare = preparedShare || { coins: 0, discount: '0.00' };
    let coinReserveKey: string | null = null;
    if (!preparedShare && req.body?.redeemCoins) {
      const quote = await quoteRedemption(userId, toMoney(totalAmount), true);
      if (quote.coinsToUse > 0) {
        coinReserveKey = `redeem-booking:${randomUUID()}`;
        await reserveCoins({ userId, coins: quote.coinsToUse, idempotencyKey: coinReserveKey });
        coinShare = { coins: quote.coinsToUse, discount: quote.discountAmount };
        (req as Request & { servfexCoinReserveKey?: string }).servfexCoinReserveKey = coinReserveKey;
      }
    }
    // BOM Account expert-share % (PACKAGE > SUBCATEGORY > CATEGORY) — required for CUSTOMER_APP.
    const { resolveExpertPayoutMoney } = await import('../services/vendor-expert-share.service');
    const [hubPkg, resolvedPayout, requiredProfessionals] = await Promise.all([
      assignedVendorId && selectedPackage
        ? prisma.hubPackageConfig.findUnique({
            where: {
              vendorId_packageId: {
                vendorId: assignedVendorId,
                packageId: selectedPackage.id,
              },
            },
            select: { isActive: true },
          })
        : Promise.resolve(null),
      assignedVendorId && actualPackageId
        ? resolveExpertPayoutMoney(assignedVendorId, actualPackageId, toMoney(totalAmount), {
            categoryId: service.categoryId,
            subCategoryId: service.subCategoryId,
          })
        : Promise.resolve(null),
      assignedVendorId
        ? resolveRequiredProfessionals({
            vendorId: assignedVendorId,
            packageId: actualPackageId,
          })
        : Promise.resolve(consumedHold?.requiredProfessionals || 1),
    ]);
    // Hub-radius package gate: BOM must explicitly enable the package for this hub.
    if (assignedVendorId && selectedPackage && !hubPkg?.isActive) {
      if (coinReserveKey) await releaseReservation(coinReserveKey).catch(() => undefined);
      sendError(res, 'SERVICE_UNAVAILABLE', 'Currently not available', 409);
      return;
    }
    let expertPayoutMoney: string | null = resolvedPayout;
    const bookingNumber = `SFX-${Date.now().toString().slice(-6)}-${Math.floor(100 + Math.random() * 900)}`;
    const now = new Date();
    const inRadius = Boolean(matchedVendor);
    // In-radius timed slots: claim + auto-assign crew on Book (checked-in or not).
    // Out-of-radius: immediate nearest-expert search.
    const assignmentStrategy = inRadius ? 'VENDOR_WINDOW' : 'NEAREST_EXPERT';
    const dispatchDueAt = inRadius ? null : now;
    const servicePoint = isValidCoordinate(address.latitude, address.longitude)
      ? { lat: address.latitude as number, lng: address.longitude as number }
      : null;

    // In-radius hub bookings are auto-accepted by the hub; timed slots auto-assign professionals below.
    const initialStatus = matchedVendor ? ('ACCEPTED' as const) : ('PENDING' as const);

    // Confirm-time claim: no pre-hold. Capacity is checked against real bookings only.
    if (assignedVendorId && timedStart && timedEnd) {
      try {
        await assertTimedSlotCapacity({
          vendorId: assignedVendorId,
          categoryId: service.categoryId,
          subCategoryId: service.subCategoryId,
          packageId: actualPackageId,
          startAt: timedStart,
          endAt: timedEnd,
          required: requiredProfessionals,
        });
      } catch (capErr: any) {
        if (capErr?.code === 'SLOT_TAKEN') {
          if (coinReserveKey) await releaseReservation(coinReserveKey).catch(() => undefined);
          sendError(res, 'SLOT_TAKEN', capErr.message || SLOT_TAKEN_MESSAGE, 409);
          return;
        }
        throw capErr;
      }
    }

    const timedHubClaim = Boolean(matchedVendor && timedStart && timedEnd);

    const createdBookingId = await withWriteConflictRetry(() => prisma.$transaction(async (tx) => {
      // Confirm-time: claim free pros for this window before the booking is created.
      // A pro already on an overlapping job cannot be claimed — second Book gets SLOT_TAKEN.
      // claimFreeCrewOrThrow re-checks capacity inside the transaction.
      let claimedCrewIds: string[] = [];
      if (timedHubClaim && assignedVendorId && timedStart && timedEnd) {
        const preferEmployeeIds = await findPreferredCrewForCartGroup(cartGroupId);
        claimedCrewIds = await claimFreeCrewOrThrow({
          tx,
          vendorId: assignedVendorId,
          categoryId: service.categoryId,
          subCategoryId: service.subCategoryId,
          packageId: actualPackageId,
          startAt: timedStart,
          endAt: timedEnd,
          required: requiredProfessionals,
          serviceLat: servicePoint?.lat,
          serviceLng: servicePoint?.lng,
          preferCheckedIn: false,
          preferEmployeeIds,
        });
        // Invariant: a timed slot booking is confirmed only with a lead assigned.
        if (claimedCrewIds.length < 1) {
          throw Object.assign(new Error(SLOT_TAKEN_MESSAGE), {
            code: 'SLOT_TAKEN',
            httpStatus: 409,
          });
        }
        // Lock crew docs first: pro GPS pings write EmployeeProfile every few seconds, and a
        // late in-transaction write to the same doc aborts the claim with a Mongo write conflict.
        const crewLockAt = new Date();
        await tx.employeeProfile.updateMany({
          where: { id: { in: claimedCrewIds } },
          data: { lastAssignedAt: crewLockAt },
        });
      }

      const createStatus =
        timedHubClaim && claimedCrewIds.length >= 1
          ? ('ASSIGNED' as const)
          : initialStatus;

      const booking = await tx.booking.create({
        data: {
          bookingNumber,
          customerId: customerProfile.id,
          vendorId: assignedVendorId,
          serviceId,
          packageId: actualPackageId,
          addressId: address.id,
          scheduledDate: effectiveDate,
          scheduledTimeSlot: effectiveSlotLabel,
          scheduledStartAt: timedStart,
          scheduledEndAt: timedEnd,
          quantity: effectiveQuantity,
          selectedAddOns: pricedAddOns.items,
          slotType: effectiveSlotType,
          requiredProfessionals,
          slotHoldId: consumedHold?.id || null,
          status: createStatus,
          employeeId: claimedCrewIds[0] || null,
          helperEmployeeId: claimedCrewIds[1] || null,
          helperTaggedAt: claimedCrewIds[1] ? now : null,
          assignmentMethod: claimedCrewIds.length
            ? AssignmentMethod.AUTO
            : undefined,
          assignedAt: claimedCrewIds.length ? now : null,
          dispatchDueAt,
          dispatchAttempts: 0,
          assignmentStrategy,
          outOfRadiusDispatch: !inRadius,
          providerDeadlineAt: null,
          serviceLatitude: servicePoint?.lat ?? null,
          serviceLongitude: servicePoint?.lng ?? null,
          serviceFormattedAddress: [address.addressLine1, address.landmark, address.city].filter(Boolean).join(', '),
          serviceLocationConfirmedAt: servicePoint ? now : null,
          basePrice: toMoney(basePrice),
          taxes: toMoney(taxes),
          totalAmount: toMoney(totalAmount),
          coinDiscountAmount: coinShare.discount,
          coinsRedeemed: coinShare.coins,
          coinRedemptionStatus: coinShare.coins > 0 ? 'RESERVED' : 'NONE',
          expertPayout: expertPayoutMoney,
          ...(claimedCrewIds.length >= 2 && expertPayoutMoney
            ? (() => {
                const pool = asDecimal(expertPayoutMoney);
                const helperShare = toMoney(pool.div(2));
                const leadShare = toMoney(pool.minus(asDecimal(helperShare)));
                return {
                  helperPayoutAmount: helperShare,
                  leadPayoutAmount: leadShare,
                };
              })()
            : {}),
          paymentMethod: paymentMethod || 'ONLINE',
          paymentStatus: 'PENDING',
          bookingSource: 'CUSTOMER_APP',
          qrChallengeToken: generateStartOtp(),
          qrChallengeExpiresAt: addSeconds(now, env.START_OTP_EXPIRY_MINUTES * 60),
          notes: bookingNotes,
          cartGroupId: cartGroupId || undefined,
          cartGroupIndex: cartGroupIndex ?? undefined,
          statusHistory: {
            create: {
              newStatus: createStatus === 'ASSIGNED' ? 'ACCEPTED' : createStatus,
              changedBy: userId,
              changedByRole: 'CUSTOMER',
              reason: matchedVendor
                ? `Hub auto-accepted — routed to ${matchedVendor.warehouseName || matchedVendor.companyName}. Slot ${effectiveDate} (${effectiveSlotLabel}).`
                : 'Customer is outside vendor service radiuses; nearest eligible professional search armed',
            },
          },
        },
        select: { id: true },
      });

      if (claimedCrewIds.length > 0) {
        await writeCrewAssignmentInTx(tx, {
          bookingId: booking.id,
          employeeIds: claimedCrewIds,
          assignedBy: 'SYSTEM',
          method: AssignmentMethod.AUTO,
          oldStatus: 'ACCEPTED',
          createStatusHistory: true,
        });
      }

      // Final guard: if hub matched after place-time resolve missed, stamp BOM share % now.
      if (!expertPayoutMoney && assignedVendorId && actualPackageId) {
        expertPayoutMoney = await resolveExpertPayoutMoney(
          assignedVendorId,
          actualPackageId,
          toMoney(totalAmount),
          { categoryId: service.categoryId, subCategoryId: service.subCategoryId }
        );
      }
      if (expertPayoutMoney) {
        const current = await tx.booking.findUnique({
          where: { id: booking.id },
          select: { expertPayout: true },
        });
        const have = current?.expertPayout != null ? Number(current.expertPayout) : 0;
        if (!(Number.isFinite(have) && have > 0)) {
          await tx.booking.update({
            where: { id: booking.id },
            data: { expertPayout: expertPayoutMoney },
          });
        }
      }

      await tx.customerProfile.update({
        where: { id: customerProfile.id },
        data: {
          totalBookings: { increment: 1 },
          totalSpent: toMoney(asDecimal(customerProfile.totalSpent).plus(asDecimal(bookingPayableAmount({ totalAmount: toMoney(totalAmount), coinDiscountAmount: coinShare.discount })))),
        },
      });

      return booking.id;
    }, { maxWait: 8000, timeout: 15000 }));

    const newBooking = await prisma.booking.findUniqueOrThrow({
      where: { id: createdBookingId },
      include: BOOKING_CREATE_INCLUDE,
    });

    // Only arm auto-dispatch for out-of-radius nearest-expert search.
    if (newBooking.dispatchDueAt) {
      scheduleDispatch(newBooking.id, newBooking.dispatchDueAt);
      void syncDispatchTimer(newBooking.id);
    }

    const bookingResult = newBooking;

    const deferNotify = Boolean(
      (req as Request & { servfexDeferBookingNotify?: boolean }).servfexDeferBookingNotify
    );
    const deferVisitChain = Boolean(
      (req as Request & { servfexDeferVisitChainRelink?: boolean }).servfexDeferVisitChainRelink
    );

    let bookingPayload: Record<string, unknown> = { ...bookingResult };
    if (cartGroupId && !deferVisitChain) {
      const chain = await relinkVisitChainForCartGroup(cartGroupId);
      const chainMeta = visitChainDto(chain);
      const refreshed = await prisma.booking.findUnique({
        where: { id: bookingResult.id },
        include: BOOKING_CREATE_INCLUDE,
      });
      bookingPayload = { ...(refreshed || bookingResult), ...chainMeta };
    } else if (cartGroupId) {
      bookingPayload = {
        ...bookingResult,
        cartGroupId,
        cartGroupIndex,
        visitChainPrimaryId: bookingResult.visitChainPrimaryId ?? null,
        isVisitChain: false,
        siblingBookingIds: [],
        visitChain: [],
      };
    } else {
      bookingPayload = {
        ...bookingResult,
        cartGroupId: null,
        cartGroupIndex: null,
        visitChainPrimaryId: null,
        isVisitChain: false,
        siblingBookingIds: [],
        visitChain: [],
      };
    }

    if (coinReserveKey) await attachReservationBooking(coinReserveKey, createdBookingId);
    sendSuccess(res, { booking: { ...bookingPayload, payableAmount: bookingPayableAmount(bookingResult) } }, 201);
    if (!deferNotify) {
      void publishCreatedCustomerBooking({
        userId,
        booking: bookingResult,
        serviceName: service.name,
        effectiveDate,
        effectiveSlotLabel,
        matchedVendor,
        timedHubClaim,
        admins: [],
        addressCity: address.city,
      }).catch((err) => console.error('Failed to publish created booking:', err));
    }
  } catch (err: any) {
    const reserveKey = (req as Request & { servfexCoinReserveKey?: string }).servfexCoinReserveKey;
    if (reserveKey) await releaseReservation(reserveKey).catch(() => undefined);
    if (err?.code === 'SLOT_TAKEN') {
      sendError(res, 'SLOT_TAKEN', err.message || SLOT_TAKEN_MESSAGE, 409);
      return;
    }
    // Concurrent Book claims on the same pro can abort the Mongo transaction — treat as race loss.
    const msg = String(err?.message || '');
    if (
      err?.code === 112 ||
      err?.errorLabels?.includes?.('TransientTransactionError') ||
      /write conflict|transaction.*aborted|TransientTransactionError/i.test(msg)
    ) {
      sendError(res, 'SLOT_TAKEN', SLOT_TAKEN_MESSAGE, 409);
      return;
    }
    if (err instanceof SlotHoldError) {
      sendError(res, err.code, err.message, err.httpStatus);
      return;
    }
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

type CaptureResult = { statusCode: number; body: any };

function createCaptureResponse(): { res: Response; captured: CaptureResult } {
  const captured: CaptureResult = { statusCode: 200, body: null };
  const res = {
    status(code: number) {
      captured.statusCode = code;
      return this;
    },
    json(body: any) {
      captured.body = body;
      return this;
    },
  };
  return { res: res as unknown as Response, captured };
}

async function publishCreatedCustomerBooking(params: {
  userId: string;
  booking: any;
  serviceName: string;
  effectiveDate: string;
  effectiveSlotLabel: string;
  matchedVendor: { user?: { id: string } | null; warehouseName?: string | null; companyName?: string | null } | null;
  timedHubClaim: boolean;
  admins: Array<{ id: string }>;
  addressCity?: string | null;
}): Promise<void> {
  const {
    userId,
    booking,
    serviceName,
    effectiveDate,
    effectiveSlotLabel,
    matchedVendor,
    timedHubClaim,
    addressCity,
  } = params;
  const admins =
    params.admins.length > 0
      ? params.admins
      : await prisma.user.findMany({
          where: { role: 'SUPER_ADMIN', status: 'ACTIVE', deletedAt: null },
          select: { id: true },
        });
  const bookingNumber = booking.bookingNumber as string;

  if (matchedVendor?.user && !timedHubClaim) {
    void notifyUsers(
      [matchedVendor.user.id],
      `New booking #${bookingNumber}`,
      `Hub auto-accepted ${serviceName} for ${effectiveDate} (${effectiveSlotLabel}). Assign a checked-in Working Professional.`,
      { bookingId: booking.id, type: 'booking:new' }
    );
  } else if (matchedVendor && timedHubClaim && booking.employeeId) {
    const pros = await prisma.employeeProfile.findMany({
      where: { id: { in: [booking.employeeId, booking.helperEmployeeId].filter(Boolean) as string[] } },
      select: { userId: true },
    });
    if (pros.length > 0) {
      void notifyUsers(
        pros.map((p) => p.userId),
        `New timed job #${bookingNumber}`,
        `${serviceName} assigned for ${effectiveDate} (${effectiveSlotLabel}).`,
        { bookingId: booking.id, type: 'booking:assignment' }
      );
    }
  }

  const assignedAlready = Boolean(booking.employeeId);
  const customerConfirmMsg = matchedVendor
    ? assignedAlready
      ? `Your order for ${serviceName} is confirmed for ${effectiveDate} (${effectiveSlotLabel}). A professional has been assigned.`
      : `Your order for ${serviceName} is confirmed for ${effectiveDate} (${effectiveSlotLabel}). We'll update you when professionals are assigned.`
    : `Your order for ${serviceName} is confirmed. You will be assigned a Working Professional soon.`;
  prisma.notification.create({
    data: {
      title: `Order Confirmed #${bookingNumber}`,
      message: customerConfirmMsg,
      target: 'SPECIFIC_USER',
      targetUserId: userId,
    },
  }).catch((e) => console.error('Failed to create customer notification:', e));
  void notifyUsers(
    [userId],
    `Order Confirmed #${bookingNumber}`,
    customerConfirmMsg,
    { bookingId: booking.id, type: 'booking:confirmed' }
  );

  if (admins.length > 0) {
    prisma.notification.createMany({
      data: admins.map((admin) => ({
        title: `New booking #${bookingNumber} routed to provider`,
        message: `${serviceName} on ${effectiveDate} (${effectiveSlotLabel}) in ${addressCity || 'area'}. Directly assigned to ${matchedVendor ? (matchedVendor.warehouseName || matchedVendor.companyName) : 'general queue'}.`,
        target: 'SPECIFIC_USER' as const,
        targetUserId: admin.id,
      })),
    }).catch((e) => console.error('Failed to create admin notifications:', e));
  }

  const targetUserIds = [userId];
  if (matchedVendor?.user?.id) {
    targetUserIds.push(matchedVendor.user.id);
  }

  emitBookingEvent('booking:new', {
    bookingId: booking.id,
    bookingNumber: booking.bookingNumber,
    status: booking.status,
    vendorId: booking.vendorId,
    booking,
  }, targetUserIds);

  void emitBookingRefresh(booking.id);
}

async function rollbackCartCheckoutBookings(
  userId: string,
  bookingIds: string[],
  reason: string
): Promise<void> {
  for (const id of bookingIds) {
    const booking = await prisma.booking.findUnique({
      where: { id },
      include: {
        customer: { select: { id: true, userId: true } },
        vendor: { select: { userId: true } },
        employee: { select: { userId: true } },
        helperEmployee: { select: { userId: true } },
      },
    });
    if (!booking || booking.customer.userId !== userId) continue;
    if (booking.status === 'CANCELLED') continue;
    if (['ON_THE_WAY', 'ARRIVED', 'IN_PROGRESS', 'AWAITING_CUSTOMER_CONFIRMATION', 'AWAITING_PAYMENT', 'COMPLETED'].includes(booking.status)) {
      continue;
    }

    await prisma.booking.update({
      where: { id },
      data: {
        status: 'CANCELLED',
        cancellationReason: reason,
        statusHistory: {
          create: {
            oldStatus: booking.status,
            newStatus: 'CANCELLED',
            changedBy: userId,
            changedByRole: 'CUSTOMER',
            reason,
          },
        },
      },
    });
    const profile = await prisma.customerProfile.findUnique({
      where: { id: booking.customerId },
      select: { totalBookings: true, totalSpent: true },
    });
    if (profile) {
      const nextSpent = asDecimal(profile.totalSpent).minus(booking.totalAmount);
      await prisma.customerProfile.update({
        where: { id: booking.customerId },
        data: {
          totalBookings: Math.max(0, (profile.totalBookings || 0) - 1),
          totalSpent: toMoney(nextSpent.lt(0) ? 0 : nextSpent),
        },
      });
    }
    await releaseDispatchOnCancel(id);
    await setLocationSharing(id, false);
    emitBookingEvent(
      'booking:updated',
      {
        bookingId: booking.id,
        bookingNumber: booking.bookingNumber,
        status: 'CANCELLED',
        vendorId: booking.vendorId,
      },
      [booking.vendor?.userId, booking.employee?.userId, booking.helperEmployee?.userId, userId]
    );
  }
}

export const createCartBookings = async (req: Request, res: Response): Promise<void> => {
  const userId = req.user!.userId;
  const createdIds: string[] = [];
  const createdBookings: any[] = [];
  let cartGroupForCoins: string | null = null;
  try {
    const items = Array.isArray(req.body?.items) ? req.body.items : [];
    if (items.length === 0) {
      sendError(res, 'BAD_REQUEST', 'Cart checkout needs at least one service.', 400);
      return;
    }
    const cartGroupId =
      typeof req.body?.cartGroupId === 'string' && req.body.cartGroupId.trim()
        ? req.body.cartGroupId.trim()
        : items.length > 1 || req.body?.redeemCoins
          ? randomUUID()
          : null;

    cartGroupForCoins = cartGroupId;
    const cartReserveKey = cartGroupId ? `redeem-cart:${cartGroupId}` : null;
    const coinShares: Array<{ coins: number; discount: string }> = items.map(() => ({ coins: 0, discount: '0.00' }));
    if (req.body?.redeemCoins && cartReserveKey) {
      const priced = await priceQuoteItems(
        userId,
        items[0]?.addressId,
        items.map((item: any) => ({ serviceId: item.serviceId, packageId: item.packageId, quantity: item.quantity, addOnIds: item.addOnIds }))
      );
      const quote = await quoteRedemption(userId, priced.subtotal, true);
      if (quote.coinsToUse > 0) {
        await reserveCoins({ userId, coins: quote.coinsToUse, idempotencyKey: cartReserveKey });
        const shares = splitCoins(quote.coinsToUse, priced.lines.map((line) => line.subtotal));
        shares.forEach((coins, index) => {
          coinShares[index] = { coins, discount: coins.toFixed(2) };
        });
      }
    }

    const originalBody = req.body;
    const cartReq = req as Request & {
      servfexDeferBookingNotify?: boolean;
      servfexDeferVisitChainRelink?: boolean;
    };
    cartReq.servfexDeferBookingNotify = true;
    cartReq.servfexDeferVisitChainRelink = true;
    try {
      for (let index = 0; index < items.length; index += 1) {
        req.body = {
          ...items[index],
          cartGroupId: cartGroupId || items[index]?.cartGroupId || null,
          cartGroupIndex: cartGroupId ? index : items[index]?.cartGroupIndex ?? null,
        };
        const { res: captureRes, captured } = createCaptureResponse();
        (req as Request & { servfexCoinShare?: { coins: number; discount: string } }).servfexCoinShare = coinShares[index];
        await createBooking(req, captureRes);

        const booking = captured.body?.data?.booking;
        if (captured.statusCode >= 400 || !captured.body?.success || !booking?.id) {
          if (cartReserveKey) await releaseReservation(cartReserveKey).catch(() => undefined);
          for (const id of createdIds) await markBookingCoinsReleased(id).catch(() => undefined);
          await rollbackCartCheckoutBookings(
            userId,
            createdIds,
            'Cart checkout failed — no services were booked'
          );
          const code = captured.body?.error?.code || 'CART_CHECKOUT_FAILED';
          const detail =
            captured.body?.error?.message ||
            'Checkout could not be completed, so no services were booked.';
          sendError(
            res,
            code,
            `Checkout could not be completed, so no services were booked. ${detail}`,
            captured.statusCode >= 400 ? captured.statusCode : 409
          );
          return;
        }
        createdIds.push(booking.id);
        createdBookings.push(booking);
      }
    } finally {
      req.body = originalBody;
      cartReq.servfexDeferBookingNotify = false;
      cartReq.servfexDeferVisitChainRelink = false;
    }

    if (cartReserveKey && createdBookings[0]?.id) {
      await attachReservationBooking(cartReserveKey, createdBookings[0].id).catch(() => undefined);
    }

    if (cartGroupId && createdBookings.length > 0) {
      await relinkVisitChainForCartGroup(cartGroupId);
      const group = await loadCartGroupBookings(cartGroupId);
      for (let i = 0; i < createdBookings.length; i += 1) {
        const seed = group.find((row) => row.id === createdBookings[i].id);
        if (!seed) continue;
        const pool =
          seed.status !== 'CANCELLED'
            ? group.filter((row) => row.id === seed.id || row.status !== 'CANCELLED')
            : group;
        const chain = contiguousVisitSegmentAround(pool, seed.id);
        createdBookings[i] = {
          ...createdBookings[i],
          ...visitChainDto(chain.length > 0 ? chain : [seed]),
        };
      }
    }

    sendSuccess(res, { bookings: createdBookings, cartGroupId }, 201);
    void (async () => {
      const admins = await prisma.user.findMany({
        where: { role: 'SUPER_ADMIN', status: 'ACTIVE', deletedAt: null },
        select: { id: true },
      });
      for (const booking of createdBookings) {
        await publishCreatedCustomerBooking({
          userId,
          booking,
          serviceName: booking.service?.name || 'Service',
          effectiveDate: booking.scheduledDate,
          effectiveSlotLabel: booking.scheduledTimeSlot,
          matchedVendor: booking.vendor
            ? {
                user: booking.vendor.userId ? { id: booking.vendor.userId } : null,
                warehouseName: booking.vendor.warehouseName,
                companyName: booking.vendor.companyName,
              }
            : null,
          timedHubClaim: Boolean(booking.scheduledStartAt && booking.scheduledEndAt && booking.vendorId),
          admins,
          addressCity: booking.address?.city,
        });
      }
    })().catch((err) => console.error('Failed to publish cart bookings:', err));
  } catch (err: any) {
    if (cartGroupForCoins) await releaseReservation(`redeem-cart:${cartGroupForCoins}`).catch(() => undefined);
    for (const id of createdIds) await markBookingCoinsReleased(id).catch(() => undefined);
    await rollbackCartCheckoutBookings(
      userId,
      createdIds,
      'Cart checkout failed — no services were booked'
    );
    sendError(
      res,
      err?.code || 'CART_CHECKOUT_FAILED',
      `Checkout could not be completed, so no services were booked. ${err?.message || 'Please try again.'}`,
      err?.httpStatus || 500
    );
  }
};

export const getCustomerBookings = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    const statusQuery = typeof req.query.status === 'string' ? req.query.status : undefined;
    const page = parseInt(String(req.query.page || '1'), 10) || 1;
    const limit = Math.min(Math.max(parseInt(String(req.query.limit || '50'), 10) || 50, 1), 50);
    const skip = (page - 1) * limit;

    const where: Prisma.BookingWhereInput = {
      customer: { userId },
      ...(statusQuery ? { status: statusQuery as BookingStatus } : {}),
    };

    const [bookings, total] = await Promise.all([
      prisma.booking.findMany({
        where,
        take: limit,
        skip,
        orderBy: { createdAt: 'desc' },
        include: {
          service: {
            select: { id: true, name: true, slug: true, imageUrl: true, durationText: true, iconUrl: true },
          },
          package: true,
          address: true,
          vendor: {
            select: { id: true, companyName: true, rating: true, location: true },
          },
          employee: {
            select: {
              id: true,
              specialization: true,
              rating: true,
              user: { select: { name: true, profilePhotoUrl: true } },
            },
          },
          review: true,
        },
      }),
      prisma.booking.count({ where }),
    ]);

    const chainIds = bookings
      .filter((b) => b.cartGroupId || b.visitChainPrimaryId)
      .map((b) => b.id);
    const chainsById = await loadVisitChainsReadOnly(chainIds);
    const reviewBookingIds = new Set(bookings.map((b) => b.id));
    for (const chain of chainsById.values()) {
      for (const row of chain) reviewBookingIds.add(row.id);
    }
    const existingReviews = reviewBookingIds.size
      ? await prisma.review.findMany({
          where: { bookingId: { in: [...reviewBookingIds] } },
          select: { bookingId: true },
        })
      : [];
    const reviewedBookingIds = new Set(existingReviews.map((row) => row.bookingId));

    const enriched = bookings.map((b) => {
        const chain =
          b.cartGroupId || b.visitChainPrimaryId
            ? chainsById.get(b.id) || [b as any]
            : [b as any];
        const primary =
          chain.find((c) => c.id === (b.visitChainPrimaryId || chain[0]?.id)) || chain[0] || null;
        // Only share OTP across a real contiguous visit — never borrow another day's PIN.
        const otpSource =
          chain.length >= 2 && primary
            ? {
                ...b,
                qrChallengeToken: primary.qrChallengeToken ?? b.qrChallengeToken,
                qrChallengeExpiresAt: primary.qrChallengeExpiresAt ?? b.qrChallengeExpiresAt,
                qrVerifiedAt: primary.qrVerifiedAt ?? b.qrVerifiedAt,
                completionOtpToken: primary.completionOtpToken ?? b.completionOtpToken,
                completionOtpExpiresAt: primary.completionOtpExpiresAt ?? b.completionOtpExpiresAt,
                completionOtpVerifiedAt: primary.completionOtpVerifiedAt ?? b.completionOtpVerifiedAt,
              }
            : b;
        const startOtp = customerStartOtpPayload(otpSource);
        const completionOtp = customerCompletionOtpPayload(otpSource);
        const members = chain.length >= 1 ? chain : [b as any];
        const hasReview = Boolean(b.review) || members.some((row) => reviewedBookingIds.has(row.id));
        const visitCompleted = members.every((row) => row.status === 'COMPLETED');
        const paymentDone = members.every(
          (row) => row.paymentStatus === 'PAID' || Boolean(row.cashCollectedAt)
        );
        return {
          ...b,
          employee: publicProfessional(b.employee),
          startOtp,
          completionOtp,
          qrChallengeToken: startOtp || completionOtp,
          pinType: startOtp ? ('START' as const) : completionOtp ? ('COMPLETION' as const) : null,
          ...visitChainDto(chain),
          visitChainTotalAmount: chain.length >= 2 ? sumChainAmount(chain) : bookingPayableAmount(b),
          payableAmount: bookingPayableAmount(b),
          hasReview,
          canReview: visitCompleted && paymentDone && !hasReview,
        };
    });

    for (const row of enriched) {
      if (row.canReview) void ensureCustomerReviewNotification(row.id);
    }

    sendSuccess(
      res,
      { bookings: enriched },
      200,
      {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      }
    );
  } catch (err: any) {
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

export const getCustomerBookingById = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    const id = req.params.id as string;

    const booking = await prisma.booking.findFirst({
      where: {
        id,
        customer: { userId },
      },
      include: {
        service: true,
        package: true,
        address: true,
        vendor: {
          select: { id: true, companyName: true, rating: true, location: true },
        },
        employee: {
          select: {
            id: true,
            specialization: true,
            rating: true,
            user: { select: { name: true, profilePhotoUrl: true } },
          },
        },
        statusHistory: {
          orderBy: { createdAt: 'asc' },
        },
        review: true,
      },
    });

    if (!booking) {
      sendError(res, 'NOT_FOUND', 'Booking not found', 404);
      return;
    }

    const chain = await loadVisitChain(booking.id);
    const primary =
      chain.find((c) => c.id === (booking.visitChainPrimaryId || chain[0]?.id)) || chain[0] || null;
    // Shared PIN only for a real contiguous visit — never another day's booking PIN.
    const otpSource =
      chain.length >= 2 && primary
        ? {
            ...booking,
            qrChallengeToken: primary.qrChallengeToken ?? booking.qrChallengeToken,
            qrChallengeExpiresAt: primary.qrChallengeExpiresAt ?? booking.qrChallengeExpiresAt,
            qrVerifiedAt: primary.qrVerifiedAt ?? booking.qrVerifiedAt,
            completionOtpToken: primary.completionOtpToken ?? booking.completionOtpToken,
            completionOtpExpiresAt: primary.completionOtpExpiresAt ?? booking.completionOtpExpiresAt,
            completionOtpVerifiedAt: primary.completionOtpVerifiedAt ?? booking.completionOtpVerifiedAt,
          }
        : booking;
    const startOtp = customerStartOtpPayload(otpSource);
    const completionOtp = customerCompletionOtpPayload(otpSource);
    const { attachPackageChangeFields } = await import('../services/booking-package-change.service');
    const chainIds = chain.length >= 1 ? chain.map((row) => row.id) : [booking.id];
    const chainReview = booking.review
      ? booking.review
      : await prisma.review.findFirst({ where: { bookingId: { in: chainIds } } });
    const reviewMembers = chain.length >= 1 ? chain : [booking];
    const visitCompleted = reviewMembers.every((row) => row.status === 'COMPLETED');
    const paymentDone = reviewMembers.every(
      (row) => row.paymentStatus === 'PAID' || Boolean(row.cashCollectedAt)
    );
    const bookingDto = await attachPackageChangeFields(booking.id, {
      ...booking,
      employee: publicProfessional(booking.employee),
      startOtp,
      completionOtp,
      qrChallengeToken: startOtp || completionOtp,
      pinType: startOtp ? 'START' : completionOtp ? 'COMPLETION' : null,
      ...visitChainDto(chain),
      visitChainTotalAmount: chain.length >= 2 ? sumChainAmount(chain) : bookingPayableAmount(booking),
      payableAmount: bookingPayableAmount(booking),
      review: chainReview,
      hasReview: Boolean(chainReview),
      canReview: visitCompleted && paymentDone && !chainReview,
    });
    if (visitCompleted && paymentDone && !chainReview) void ensureCustomerReviewNotification(booking.id);
    sendSuccess(res, { booking: bookingDto }, 200);
  } catch (err: any) {
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

export const respondPackageChangeSchema = z.object({
  accept: z.boolean(),
});

export const getBookingPackageChange = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    const id = req.params.id as string;
    const booking = await prisma.booking.findFirst({
      where: { id, customer: { userId } },
      select: { id: true },
    });
    if (!booking) {
      sendError(res, 'NOT_FOUND', 'Booking not found', 404);
      return;
    }
    const { getPendingPackageChange } = await import('../services/booking-package-change.service');
    const pending = await getPendingPackageChange(id);
    sendSuccess(res, { pendingPackageChange: pending }, 200);
  } catch (err: any) {
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

export const respondBookingPackageChange = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    const id = req.params.id as string;
    const { accept } = req.body as { accept: boolean };
    const { respondToPackageChange } = await import('../services/booking-package-change.service');
    const result = await respondToPackageChange({
      bookingId: id,
      customerUserId: userId,
      accept,
    });
    sendSuccess(res, result, 200);
  } catch (err: any) {
    sendError(res, err.code || 'INTERNAL_SERVER_ERROR', err.message, err.status || 500);
  }
};

export const cancelBooking = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    const id = req.params.id as string;
    const { reason } = req.body;

    const booking = await prisma.booking.findUnique({
      where: { id },
      include: {
        customer: { select: { id: true, userId: true } },
        vendor: { select: { userId: true } },
        employee: { select: { userId: true } },
      },
    });

    if (!booking || booking.customer.userId !== userId) {
      sendError(res, 'NOT_FOUND', 'Booking not found', 404);
      return;
    }

    // Idempotent cancellation: if already cancelled, return immediately
    if (booking.status === 'CANCELLED') {
      sendSuccess(res, { booking }, 200);
      return;
    }

    const nonCancellableStatuses = [
      'ON_THE_WAY',
      'ARRIVED',
      'IN_PROGRESS',
      'AWAITING_CUSTOMER_CONFIRMATION',
      'AWAITING_PAYMENT',
      'COMPLETED',
      'DECLINED',
    ];
    if (nonCancellableStatuses.includes(booking.status)) {
      sendError(
        res,
        'BAD_REQUEST',
        `Cannot cancel booking in ${booking.status} status. Service has already commenced or been finalized.`,
        400
      );
      return;
    }

    const updated = await prisma.booking.update({
      where: { id },
      data: {
        status: 'CANCELLED',
        cancellationReason: reason,
        statusHistory: {
          create: {
            oldStatus: booking.status,
            newStatus: 'CANCELLED',
            changedBy: userId,
            changedByRole: 'CUSTOMER',
            reason: `Cancelled by customer: ${reason}`,
          },
        },
      },
    });

    await releaseBookingCoins(id).catch(() => undefined);
    await releaseDispatchOnCancel(id);
    await setLocationSharing(id, false);

    // Real-time dispatch without blocking or redundant DB queries
    emitBookingEvent(
      'booking:updated',
      {
        bookingId: updated.id,
        bookingNumber: updated.bookingNumber,
        status: updated.status,
        vendorId: updated.vendorId,
      },
      [booking.vendor?.userId, booking.employee?.userId, userId]
    );

    sendSuccess(res, { booking: updated }, 200);
  } catch (err: any) {
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

export const rescheduleCustomerBooking = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    const id = req.params.id as string;
    const { scheduledDate, scheduledTimeSlot, scheduledStartAt, scheduledEndAt } = req.body as z.infer<
      typeof customerRescheduleBookingSchema
    >;

    const customerProfile = await prisma.customerProfile.findUnique({
      where: { userId },
    });
    if (!customerProfile) {
      sendError(res, 'NOT_FOUND', 'Customer profile not found', 404);
      return;
    }

    const booking = await prisma.booking.findFirst({
      where: { id, customerId: customerProfile.id },
      include: {
        service: { select: { categoryId: true, subCategoryId: true, durationText: true } },
        package: { select: { id: true, durationMinutes: true, duration: true } },
      },
    });
    if (!booking) {
      sendError(res, 'NOT_FOUND', 'Booking not found', 404);
      return;
    }
    if (!CUSTOMER_RESCHEDULE_STATUSES.includes(booking.status)) {
      sendError(res, 'CANNOT_RESCHEDULE', 'This booking can no longer be rescheduled', 400);
      return;
    }
    if (!booking.vendorId) {
      sendError(res, 'BAD_REQUEST', 'This booking is not linked to a hub yet', 400);
      return;
    }

    const chainWhere = booking.visitChainPrimaryId || booking.cartGroupId
      ? {
          customerId: customerProfile.id,
          id: { not: booking.id },
          status: { notIn: ['CANCELLED', 'DECLINED', 'COMPLETED'] as BookingStatus[] },
          OR: [
            ...(booking.visitChainPrimaryId
              ? [{ visitChainPrimaryId: booking.visitChainPrimaryId }, { id: booking.visitChainPrimaryId }]
              : []),
            ...(booking.cartGroupId ? [{ cartGroupId: booking.cartGroupId }] : []),
          ],
        }
      : null;
    if (chainWhere) {
      const siblings = await prisma.booking.count({ where: chainWhere });
      if (siblings > 0) {
        sendError(res, 'CANNOT_RESCHEDULE', 'This visit has more than one service. Ask the hub to reschedule it.', 400);
        return;
      }
    }

    const startAt = new Date(scheduledStartAt);
    const endAt = new Date(scheduledEndAt);
    if (Number.isNaN(startAt.getTime()) || Number.isNaN(endAt.getTime()) || !(endAt > startAt)) {
      sendError(res, 'BAD_REQUEST', 'Choose a valid start time', 400);
      return;
    }

    const eligiblePros = await findEligibleEmployeeIds({
      vendorId: booking.vendorId,
      categoryId: booking.service.categoryId,
      subCategoryId: booking.service.subCategoryId,
      packageId: booking.packageId,
      requireCheckedIn: false,
    });
    const requiredProfessionals = await resolveRequiredProfessionals({
      vendorId: booking.vendorId,
      packageId: booking.packageId,
      assignedCount: eligiblePros.length,
    });
    const duration = resolveBookingDurationMinutes({
      packageDurationMinutes: booking.package?.durationMinutes,
      packageDurationText: booking.package?.duration,
      serviceDurationText: booking.service.durationText,
    }) * Math.max(1, booking.quantity || 1);
    const slots = await generateAvailableSlots({
      vendorId: booking.vendorId,
      categoryId: booking.service.categoryId,
      subCategoryId: booking.service.subCategoryId,
      packageId: booking.packageId,
      durationMinutes: duration,
      dateYmd: scheduledDate,
      eligibleIds: eligiblePros,
      requiredProfessionals,
      excludeBookingId: booking.id,
    });
    const match = slots.find((slot) => slot.startAt.getTime() === startAt.getTime());
    if (!match) {
      sendError(res, 'SLOT_UNAVAILABLE', 'That time is no longer available. Pick another slot.', 409);
      return;
    }

    if (booking.employeeId) {
      const clash = await prisma.booking.findFirst({
        where: {
          id: { not: booking.id },
          status: { in: ['ASSIGNED', 'ACCEPTED', 'ON_THE_WAY', 'ARRIVED', 'IN_PROGRESS'] },
          OR: [{ employeeId: booking.employeeId }, { helperEmployeeId: booking.employeeId }],
          scheduledStartAt: { lt: match.endAt },
          scheduledEndAt: { gt: match.startAt },
        },
        select: { id: true },
      });
      if (clash) {
        sendError(res, 'SLOT_UNAVAILABLE', 'Your professional is busy at that time. Pick another slot.', 409);
        return;
      }
    }

    const nextStatus: BookingStatus = booking.status === 'ON_HOLD' ? 'PENDING' : booking.status;
    const updated = await prisma.booking.update({
      where: { id: booking.id },
      data: {
        scheduledDate: match.scheduledDate,
        scheduledTimeSlot: match.label || scheduledTimeSlot,
        scheduledStartAt: match.startAt,
        scheduledEndAt: match.endAt,
        slotType: match.slotType,
        status: nextStatus,
        missedStartNotifiedAt: null,
        scheduleExpiredNotifiedAt: null,
        statusHistory: {
          create: {
            oldStatus: booking.status,
            newStatus: nextStatus,
            changedBy: userId,
            changedByRole: 'CUSTOMER',
            reason: `Rescheduled to ${match.scheduledDate} (${match.label || scheduledTimeSlot})`,
          },
        },
      },
    });

    void emitBookingRefresh(id);
    sendSuccess(res, { booking: updated }, 200);
  } catch (err: any) {
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

export const rescheduleBooking = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    const id = req.params.id as string;
    const { scheduledDate, scheduledTimeSlot } = req.body;

    const customerProfile = await prisma.customerProfile.findUnique({
      where: { userId },
    });

    if (!customerProfile) {
      sendError(res, 'NOT_FOUND', 'Customer profile not found', 404);
      return;
    }

    const booking = await prisma.booking.findFirst({
      where: { id, customerId: customerProfile.id },
    });

    if (!booking) {
      sendError(res, 'NOT_FOUND', 'Booking not found', 404);
      return;
    }

    if (['COMPLETED', 'CANCELLED'].includes(booking.status)) {
      sendError(res, 'BAD_REQUEST', `Cannot reschedule a ${booking.status.toLowerCase()} booking`, 400);
      return;
    }

    const updated = await prisma.booking.update({
      where: { id },
      data: {
        scheduledDate,
        scheduledTimeSlot,
        statusHistory: {
          create: {
            oldStatus: booking.status,
            newStatus: booking.status,
            changedBy: userId,
            changedByRole: 'CUSTOMER',
            reason: `Rescheduled to ${scheduledDate} (${scheduledTimeSlot})`,
          },
        },
      },
    });

    void emitBookingRefresh(id);
    sendSuccess(res, { booking: updated }, 200);
  } catch (err: any) {
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

// -------------------------------------------------------------
// Customer Reviews
// -------------------------------------------------------------

export const submitCustomerReview = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    const id = req.params.id as string;
    const { rating, comment } = req.body;

    const customerProfile = await prisma.customerProfile.findUnique({
      where: { userId },
    });

    if (!customerProfile) {
      sendError(res, 'NOT_FOUND', 'Customer profile not found', 404);
      return;
    }

    const booking = await prisma.booking.findFirst({
      where: { id, customerId: customerProfile.id },
    });

    if (!booking) {
      sendError(res, 'NOT_FOUND', 'Booking not found', 404);
      return;
    }

    if (booking.status !== 'COMPLETED') {
      sendError(res, 'BAD_REQUEST', 'Reviews can only be submitted after the booking is completed', 400);
      return;
    }

    const { loadVisitChain } = await import('../services/booking-visit-chain');
    const chain = await loadVisitChain(id);
    const chainIds = chain.length >= 1 ? chain.map((row) => row.id) : [id];
    const members = chain.length >= 1 ? chain : [booking];
    if (members.some((row) => row.status !== 'COMPLETED')) {
      sendError(res, 'BAD_REQUEST', 'Reviews open after the whole booking is completed', 400);
      return;
    }
    if (members.some((row) => row.paymentStatus !== 'PAID' && !row.cashCollectedAt)) {
      sendError(res, 'BAD_REQUEST', 'Reviews open after payment is completed', 400);
      return;
    }

    const existingReview = await prisma.review.findFirst({
      where: { bookingId: { in: chainIds } },
    });

    if (existingReview) {
      sendError(res, 'BAD_REQUEST', 'A review has already been submitted for this booking', 400);
      return;
    }

    const review = await prisma.$transaction(async (tx) => {
      const rev = await tx.review.create({
        data: {
          bookingId: id,
          customerId: userId,
          serviceId: booking.serviceId,
          vendorId: booking.vendorId || null,
          employeeId: booking.employeeId || null,
          rating,
          comment: comment || null,
        },
      });

      const serviceReviews = await tx.review.findMany({
        where: { serviceId: booking.serviceId, isHidden: false },
        select: { rating: true },
      });
      const avgServiceRating =
        serviceReviews.reduce((sum, r) => sum + r.rating, 0) / (serviceReviews.length || 1);

      await tx.service.update({
        where: { id: booking.serviceId },
        data: {
          rating: parseFloat(avgServiceRating.toFixed(1)),
          reviewCount: serviceReviews.length,
        },
      });

      if (booking.vendorId) {
        const vendorReviews = await tx.review.findMany({
          where: { vendorId: booking.vendorId, isHidden: false },
          select: { rating: true },
        });
        const avgVendorRating =
          vendorReviews.reduce((sum, r) => sum + r.rating, 0) / (vendorReviews.length || 1);

        await tx.vendorProfile.update({
          where: { id: booking.vendorId },
          data: {
            rating: parseFloat(avgVendorRating.toFixed(1)),
            reviewCount: vendorReviews.length,
          },
        });
      }

      return rev;
    });

    void markCustomerReviewNotificationsRead(userId, chainIds);
    sendSuccess(res, { review }, 201);
  } catch (err: any) {
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

// -------------------------------------------------------------
// Rapido-style 4-digit PINs: start OTP before work, completion OTP after work
// -------------------------------------------------------------

export const getBookingStartOtp = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    const id = req.params.id as string;
    // Unused PINs never remint — ignore refresh=true so reopen keeps the same code BOM already has.
    const refresh = false;

    const customerProfile = await prisma.customerProfile.findUnique({
      where: { userId },
    });

    if (!customerProfile) {
      sendError(res, 'NOT_FOUND', 'Customer profile not found', 404);
      return;
    }

    const booking = await prisma.booking.findFirst({
      where: { id, customerId: customerProfile.id },
      include: { service: true },
    });

    if (!booking) {
      sendError(res, 'NOT_FOUND', 'Booking not found', 404);
      return;
    }

    if (['COMPLETED', 'CANCELLED', 'DECLINED'].includes(booking.status)) {
      sendError(res, 'BAD_REQUEST', `Cannot issue a PIN for a ${booking.status} booking`, 400);
      return;
    }

    // After start PIN is used → serve / refresh the completion PIN for end-of-job verification.
    if (booking.qrVerifiedAt) {
      if (booking.completionOtpVerifiedAt) {
        sendError(res, 'BAD_REQUEST', 'Both start and completion PINs have already been used for this booking.', 400);
        return;
      }
      if (!['IN_PROGRESS', 'AWAITING_CUSTOMER_CONFIRMATION'].includes(booking.status)) {
        sendError(res, 'BAD_REQUEST', 'Completion PIN is only available while work is in progress.', 400);
        return;
      }
      const completionToken = await issueCompletionOtp(id, refresh);
      res.setHeader('Cache-Control', 'no-store');
      sendSuccess(res, {
        bookingId: id,
        bookingNumber: booking.bookingNumber,
        serviceName: booking.service.name,
        pinType: 'COMPLETION',
        // Omit startOtp — Android JSONObject.optString turns JSON null into "null".
        completionOtp: completionToken,
        token: completionToken,
        qrChallengeToken: completionToken,
        otp: completionToken,
      });
      return;
    }

    const token = await issueStartOtp(id, refresh);

    res.setHeader('Cache-Control', 'no-store');
    sendSuccess(res, {
      bookingId: id,
      bookingNumber: booking.bookingNumber,
      serviceName: booking.service.name,
      pinType: 'START',
      startOtp: token,
      // Omit completionOtp while start PIN is active.
      token,
      qrChallengeToken: token,
      otp: token,
    });
  } catch (err: any) {
    const code = err?.code || 'INTERNAL_SERVER_ERROR';
    const status = err?.httpStatus || 500;
    sendError(res, code, err.message, status);
  }
};

/** @deprecated alias — QR start verification was replaced with a 4-digit OTP. */
export const getBookingQrToken = getBookingStartOtp;

export const confirmBookingCompletion = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    const id = req.params.id as string;

    const customerProfile = await prisma.customerProfile.findUnique({
      where: { userId },
    });

    if (!customerProfile) {
      sendError(res, 'NOT_FOUND', 'Customer profile not found', 404);
      return;
    }

    const booking = await prisma.booking.findFirst({
      where: { id, customerId: customerProfile.id },
    });

    if (!booking) {
      sendError(res, 'NOT_FOUND', 'Booking not found', 404);
      return;
    }

    if (!['AWAITING_CUSTOMER_CONFIRMATION', 'IN_PROGRESS'].includes(booking.status)) {
      sendError(
        res,
        'BAD_REQUEST',
        `Booking is in ${booking.status} state. Confirmation only available after employee requests completion.`,
        400
      );
      return;
    }

    const isPaymentSettled =
      booking.paymentStatus === 'PAID' ||
      booking.cashCollectedAt != null;

    const nextStatus: BookingStatus = isPaymentSettled ? 'COMPLETED' : 'AWAITING_PAYMENT';

    const updated = await prisma.$transaction(async (tx) => {
      const b = await tx.booking.update({
        where: { id },
        data: {
          status: nextStatus,
          customerConfirmedAt: new Date(),
          statusHistory: {
            create: {
              oldStatus: booking.status,
              newStatus: nextStatus,
              changedBy: userId,
              changedByRole: 'CUSTOMER',
              reason: 'Customer verified and confirmed service delivery completion.',
            },
          },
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

    await setLocationSharing(id, false);
    if (nextStatus === 'COMPLETED') {
      const { finalizeBookingCoins } = await import('../services/coins.service');
      await finalizeBookingCoins(id).catch(() => undefined);
      try {
        const { ensureExpertIncentivePersisted } = await import('../services/expert-incentive.service');
        await ensureExpertIncentivePersisted(updated, { forceSync: true });
      } catch {
        // Non-blocking: month attendance refresh will backfill incentives.
      }
    }
    void emitBookingRefresh(id, { reason: nextStatus === 'COMPLETED' ? 'SERVICE_COMPLETED' : 'AWAITING_PAYMENT' });
    sendSuccess(res, { booking: updated, status: nextStatus }, 200);
  } catch (err: any) {
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

export const reportBookingIssue = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    const id = req.params.id as string;
    const reasonRaw = (req.body?.reason || req.body?.issueReason || '') as string;
    const reason = String(reasonRaw).trim();

    if (!reason || reason.length < 5) {
      sendError(res, 'BAD_REQUEST', 'Detailed dispute reason required (min 5 characters)', 400);
      return;
    }

    const customerProfile = await prisma.customerProfile.findUnique({
      where: { userId },
    });

    if (!customerProfile) {
      sendError(res, 'NOT_FOUND', 'Customer profile not found', 404);
      return;
    }

    const booking = await prisma.booking.findFirst({
      where: { id, customerId: customerProfile.id },
    });

    if (!booking) {
      sendError(res, 'NOT_FOUND', 'Booking not found', 404);
      return;
    }

    // Open BOM Tickets inbox entry BEFORE flipping status (support eligibility
    // allows COMPLETED within 24h; DISPUTED alone used to skip ticket creation).
    let supportTicket: Awaited<ReturnType<typeof createCustomerSupportTicket>> | null = null;
    try {
      supportTicket = await createCustomerSupportTicket(userId, id, reason);
    } catch (ticketErr: any) {
      // Dispute must still land even if ticket create fails for other reasons.
      if (!(ticketErr instanceof DispatchError)) {
        throw ticketErr;
      }
    }

    const alreadyDisputed = booking.status === 'DISPUTED';
    const updated = alreadyDisputed
      ? await prisma.booking.update({
          where: { id },
          data: {
            disputeReason: reason,
            disputeReportedAt: booking.disputeReportedAt || new Date(),
          },
        })
      : await prisma.$transaction(async (tx) => {
          return tx.booking.update({
            where: { id },
            data: {
              status: 'DISPUTED',
              disputeReason: reason,
              disputeReportedAt: new Date(),
              statusHistory: {
                create: {
                  oldStatus: booking.status,
                  newStatus: 'DISPUTED',
                  changedBy: userId,
                  changedByRole: 'CUSTOMER',
                  reason: `Dispute reported by customer: ${reason.trim()}`,
                },
              },
            },
          });
        });

    // After status is DISPUTED, eligibility always allows ticket create (backfill).
    if (!supportTicket) {
      try {
        supportTicket = await createCustomerSupportTicket(userId, id, reason);
      } catch {
        // Non-fatal: booking is already marked DISPUTED for Super Admin desk.
      }
    }

    void emitBookingRefresh(id);
    sendSuccess(
      res,
      {
        booking: updated,
        status: 'DISPUTED',
        ticketId: supportTicket?.ticketId ?? null,
      },
      200
    );
  } catch (err: any) {
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

export const createSupportTicketSchema = z.object({
  bookingId: z.string().min(1, 'bookingId is required'),
  issue: z.string().min(5).max(2000),
});

export const getCustomerSupport = async (req: Request, res: Response): Promise<void> => {
  try {
    const latRaw = typeof req.query.lat === 'string' ? Number(req.query.lat) : NaN;
    const lngRaw = typeof req.query.lng === 'string' ? Number(req.query.lng) : NaN;
    const latitude = Number.isFinite(latRaw) ? latRaw : null;
    const longitude = Number.isFinite(lngRaw) ? lngRaw : null;
    const data = await getCustomerSupportBootstrap(req.user!.userId, latitude, longitude);
    sendSuccess(res, data, 200);
  } catch (err: any) {
    if (err instanceof DispatchError) {
      sendError(res, err.code, err.message, err.httpStatus);
      return;
    }
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

export const createCustomerSupport = async (req: Request, res: Response): Promise<void> => {
  try {
    const { bookingId, issue } = req.body as z.infer<typeof createSupportTicketSchema>;
    const data = await createCustomerSupportTicket(req.user!.userId, bookingId, issue);
    sendSuccess(res, data, 201);
  } catch (err: any) {
    if (err instanceof DispatchError) {
      sendError(res, err.code, err.message, err.httpStatus);
      return;
    }
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};
