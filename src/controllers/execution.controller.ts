import { Request, Response } from 'express';
import { z } from 'zod';
import { sendError, sendSuccess } from '../utils/response';
import { DispatchError } from '../services/dispatch.errors';
import {
  buildPaymentQr,
  chatAllowed,
  confirmUpiCollection,
  getHubAttendanceStatus,
  getTrackingSnapshot,
  homForceHubCheckIn,
  homForceHubCheckOut,
  hubCheckIn,
  hubCheckOut,
  pingHubLocation,
  pingProfessionalLocation,
  rejectAttendanceRequest,
  requestEarlyHubCheckOut,
  requestLateHubCheckIn,
  saveProviderUpi,
  setBomEmployeeAvailability,
  setProfessionalAvailability,
} from '../services/execution.service';
import { listBookingMessages, sendBookingMessage } from '../services/chat.service';
import { listEscalationsForActor, resolveEscalation } from '../services/escalation.service';
import { prisma } from '../config/prisma';
import { emitAttendanceUpdated } from '../utils/realtime';

function handleDispatchError(res: Response, err: unknown): boolean {
  if (err instanceof DispatchError) {
    sendError(res, err.code, err.message, err.httpStatus);
    return true;
  }
  return false;
}

function paramId(req: Request): string {
  return String(req.params.id);
}

export const locationPingSchema = z.object({
  latitude: z.number(),
  longitude: z.number(),
});

/** Self check-in — selfie is required (front-camera capture from expert app). */
export const hubCheckInSchema = z.object({
  latitude: z.number(),
  longitude: z.number(),
  selfieImage: z.string().trim().min(32).max(12_000_000),
  equipmentImages: z.array(z.string().trim().min(32).max(12_000_000)).max(20).optional(),
});

/** Late / suspended check-in request — GPS only. Selfie and equipment come after BOM approval. */
export const lateHubCheckInRequestSchema = z.object({
  latitude: z.number(),
  longitude: z.number(),
  selfieImage: z.string().trim().min(32).max(12_000_000).optional(),
  equipmentImages: z.array(z.string().trim().min(32).max(12_000_000)).max(20).optional(),
});

/** Self check-out — working professionals also send a selfie and 10+ equipment photos. */
export const hubCheckOutSchema = z.object({
  latitude: z.number(),
  longitude: z.number(),
  selfieImage: z.string().trim().min(32).max(12_000_000).optional(),
  equipmentImages: z.array(z.string().trim().min(32).max(12_000_000)).max(20).optional(),
});

export const chatMessageSchema = z
  .object({
    body: z.string().max(2000).optional(),
    kind: z.enum(['TEXT', 'IMAGE', 'LOCATION', 'LINK']).optional(),
    image: z.string().min(32).max(8_000_000).optional(),
    url: z.string().trim().max(2000).optional(),
    latitude: z.number().optional(),
    longitude: z.number().optional(),
    label: z.string().trim().max(200).optional(),
  })
  .superRefine((value, ctx) => {
    const kind = value.kind || (value.image ? 'IMAGE' : value.url ? 'LINK' : value.latitude != null ? 'LOCATION' : 'TEXT');
    if (kind === 'TEXT' && !(value.body || '').trim()) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Message cannot be empty', path: ['body'] });
    }
    if (kind === 'IMAGE' && !(value.image || '').trim()) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Attach a photo to send', path: ['image'] });
    }
    if (kind === 'LINK' && !(value.url || value.body || '').trim()) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Enter a link to share', path: ['url'] });
    }
    if (kind === 'LOCATION' && (value.latitude == null || value.longitude == null)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Share a valid current location', path: ['latitude'] });
    }
  });

export const availabilitySchema = z.object({
  isAvailable: z.boolean(),
  acceptingRequests: z.boolean().optional(),
});

export const upiSchema = z.object({
  upiId: z.string().min(5).max(320),
});

export const confirmUpiSchema = z.object({
  utr: z.string().trim().min(8).max(32),
});

export const resolveEscalationSchema = z.object({
  note: z.string().min(3).max(1000),
  status: z.enum(['ACKNOWLEDGED', 'IN_PROGRESS', 'RESOLVED', 'CLOSED']).optional(),
});

export const pingOrderLocation = async (req: Request, res: Response): Promise<void> => {
  try {
    const result = await pingProfessionalLocation(
      req.user!.userId,
      paramId(req),
      Number(req.body.latitude),
      Number(req.body.longitude)
    );
    sendSuccess(res, { location: result });
  } catch (err: any) {
    if (handleDispatchError(res, err)) return;
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

export const getOrderTracking = async (req: Request, res: Response): Promise<void> => {
  try {
    const tracking = await getTrackingSnapshot(req.user!.userId, paramId(req));
    sendSuccess(res, { tracking });
  } catch (err: any) {
    if (handleDispatchError(res, err)) return;
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

export const getOrderMessages = async (req: Request, res: Response): Promise<void> => {
  try {
    const data = await listBookingMessages(req.user!.userId, paramId(req));
    sendSuccess(res, data);
  } catch (err: any) {
    if (handleDispatchError(res, err)) return;
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

export const postOrderMessage = async (req: Request, res: Response): Promise<void> => {
  try {
    const message = await sendBookingMessage(req.user!.userId, paramId(req), req.body);
    sendSuccess(res, { message, blocked: message == null }, 201);
  } catch (err: any) {
    if (handleDispatchError(res, err)) return;
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

export const confirmUpiPayment = async (req: Request, res: Response): Promise<void> => {
  try {
    const payment = await confirmUpiCollection(req.user!.userId, paramId(req), req.body.utr);
    sendSuccess(res, { payment });
  } catch (err: any) {
    if (handleDispatchError(res, err)) return;
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

export const getPaymentQr = async (req: Request, res: Response): Promise<void> => {
  try {
    const qr = await buildPaymentQr(req.user!.userId, paramId(req));
    sendSuccess(res, { qr });
  } catch (err: any) {
    if (handleDispatchError(res, err)) return;
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

export const updateMyAvailability = async (req: Request, res: Response): Promise<void> => {
  try {
    const profile = await setProfessionalAvailability(
      req.user!.userId,
      Boolean(req.body.isAvailable),
      req.body.acceptingRequests
    );
    sendSuccess(res, { profile });
  } catch (err: any) {
    if (handleDispatchError(res, err)) return;
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

export const updateMyUpi = async (req: Request, res: Response): Promise<void> => {
  try {
    const vendorId =
      typeof req.body.vendorId === 'string' && req.body.vendorId.trim()
        ? req.body.vendorId.trim()
        : typeof req.query.vendorId === 'string'
          ? req.query.vendorId
          : null;
    const profile = await saveProviderUpi(req.user!.userId, req.body.upiId, vendorId);
    sendSuccess(res, { profile });
  } catch (err: any) {
    if (handleDispatchError(res, err)) return;
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

export const getMyProfessionalProfile = async (req: Request, res: Response): Promise<void> => {
  try {
    const profile = await prisma.employeeProfile.findUnique({
      where: { userId: req.user!.userId },
      select: {
        id: true,
        isAvailable: true,
        acceptingRequests: true,
        workRadiusMeters: true,
        hubCheckedInAt: true,
        hubCheckedOutAt: true,
        lastHubCheckInAt: true,
        lastHubCheckOutAt: true,
        lastLatitude: true,
        lastLongitude: true,
        lastLocationAt: true,
        specialization: true,
        rating: true,
        completedJobs: true,
        vendor: {
          select: {
            id: true,
            companyName: true,
            warehouseName: true,
            upiId: true,
          },
        },
      },
    });
    if (!profile) {
      sendError(res, 'NOT_FOUND', 'Professional profile not found', 404);
      return;
    }
    // Payment UPI is hub-owned; expose it as providerUpiId so clients stop reading employee.upiId.
    sendSuccess(res, {
      profile: {
        ...profile,
        upiId: profile.vendor?.upiId || null,
        providerUpiId: profile.vendor?.upiId || null,
      },
    });
  } catch (err: any) {
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

export const getMyHubAttendance = async (req: Request, res: Response): Promise<void> => {
  try {
    const attendance = await getHubAttendanceStatus(req.user!.userId);
    sendSuccess(res, { attendance });
  } catch (err: any) {
    if (handleDispatchError(res, err)) return;
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

export const postHubCheckIn = async (req: Request, res: Response): Promise<void> => {
  try {
    const attendance = await hubCheckIn(
      req.user!.userId,
      Number(req.body.latitude),
      Number(req.body.longitude),
      String(req.body.selfieImage ?? ''),
      req.body.equipmentImages
    );
    emitAttendanceUpdated({ userId: req.user!.userId }, 'CHECK_IN');
    sendSuccess(res, { attendance });
  } catch (err: any) {
    if (handleDispatchError(res, err)) return;
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

export const postLateHubCheckInRequest = async (req: Request, res: Response): Promise<void> => {
  try {
    const attendance = await requestLateHubCheckIn(
      req.user!.userId,
      Number(req.body.latitude),
      Number(req.body.longitude),
      String(req.body.selfieImage ?? ''),
      req.body.equipmentImages
    );
    emitAttendanceUpdated({ userId: req.user!.userId }, 'LATE_CHECK_IN_REQUEST');
    sendSuccess(res, { attendance });
  } catch (err: any) {
    if (handleDispatchError(res, err)) return;
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

export const postEarlyHubCheckOutRequest = async (req: Request, res: Response): Promise<void> => {
  try {
    const attendance = await requestEarlyHubCheckOut(req.user!.userId);
    emitAttendanceUpdated({ userId: req.user!.userId }, 'EARLY_CHECK_OUT_REQUEST');
    sendSuccess(res, { attendance });
  } catch (err: any) {
    if (handleDispatchError(res, err)) return;
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

export const postHubCheckOut = async (req: Request, res: Response): Promise<void> => {
  try {
    const attendance = await hubCheckOut(
      req.user!.userId,
      Number(req.body.latitude),
      Number(req.body.longitude),
      req.body.selfieImage ? String(req.body.selfieImage) : undefined,
      req.body.equipmentImages
    );
    emitAttendanceUpdated({ userId: req.user!.userId }, 'CHECK_OUT');
    sendSuccess(res, { attendance });
  } catch (err: any) {
    if (handleDispatchError(res, err)) return;
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

export const postHubLocation = async (req: Request, res: Response): Promise<void> => {
  try {
    const location = await pingHubLocation(
      req.user!.userId,
      Number(req.body.latitude),
      Number(req.body.longitude)
    );
    sendSuccess(res, { location });
  } catch (err: any) {
    if (handleDispatchError(res, err)) return;
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

/** HOM force check-in after 09:30. BOM works remotely, so there is no hub-radius limit. */
export const postHomForceCheckIn = async (req: Request, res: Response): Promise<void> => {
  try {
    const attendance = await homForceHubCheckIn(req.user!.userId, paramId(req));
    emitAttendanceUpdated({ employeeProfileId: paramId(req) }, 'FORCE_CHECK_IN', req.user!.userId);
    sendSuccess(res, { attendance });
  } catch (err: any) {
    if (handleDispatchError(res, err)) return;
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

/** HOM unlocks pro check-out — does not check the professional out. */
export const rejectAttendanceRequestSchema = z.object({
  requestKind: z.enum(['LATE_CHECK_IN', 'CHECK_IN', 'EARLY_CHECK_OUT']),
});

export const postRejectAttendanceRequest = async (req: Request, res: Response): Promise<void> => {
  try {
    const attendance = await rejectAttendanceRequest(
      req.user!.userId,
      paramId(req),
      req.body.requestKind
    );
    emitAttendanceUpdated({ employeeProfileId: paramId(req) }, 'REQUEST_REJECTED', req.user!.userId);
    sendSuccess(res, { attendance });
  } catch (err: any) {
    if (handleDispatchError(res, err)) return;
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

export const postHomForceCheckOut = async (req: Request, res: Response): Promise<void> => {
  try {
    const attendance = await homForceHubCheckOut(req.user!.userId, paramId(req));
    emitAttendanceUpdated({ employeeProfileId: paramId(req) }, 'FORCE_CHECK_OUT', req.user!.userId);
    sendSuccess(res, { attendance });
  } catch (err: any) {
    if (handleDispatchError(res, err)) return;
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

export const bomAvailabilitySchema = z.object({
  available: z.boolean(),
});

/** BOM marks a pro available / unavailable for next-week slot capacity. */
export const postBomEmployeeAvailability = async (req: Request, res: Response): Promise<void> => {
  try {
    const result = await setBomEmployeeAvailability(
      req.user!.userId,
      paramId(req),
      Boolean(req.body.available)
    );
    sendSuccess(res, { employee: result });
  } catch (err: any) {
    if (handleDispatchError(res, err)) return;
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

export const listEscalations = async (req: Request, res: Response): Promise<void> => {
  try {
    const tickets = await listEscalationsForActor(req.user!.userId, typeof req.query.status === 'string' ? req.query.status : undefined);
    sendSuccess(res, { tickets });
  } catch (err: any) {
    if (handleDispatchError(res, err)) return;
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

export const resolveEscalationTicket = async (req: Request, res: Response): Promise<void> => {
  try {
    const ticket = await resolveEscalation(
      req.user!.userId,
      paramId(req),
      req.body.note,
      req.body.status || 'RESOLVED'
    );
    sendSuccess(res, { ticket });
  } catch (err: any) {
    if (handleDispatchError(res, err)) return;
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

export const getActiveCustomerBooking = async (req: Request, res: Response): Promise<void> => {
  try {
    const booking = await prisma.booking.findFirst({
      where: {
        customer: { userId: req.user!.userId },
        status: { in: ['ASSIGNED', 'ACCEPTED', 'ON_THE_WAY', 'ARRIVED', 'IN_PROGRESS'] },
      },
      orderBy: { updatedAt: 'desc' },
      include: {
        service: { select: { id: true, name: true } },
        employee: {
          select: {
            id: true,
            specialization: true,
            rating: true,
            user: { select: { name: true, profilePhotoUrl: true } },
          },
        },
      },
    });
    sendSuccess(res, {
      booking: booking
        ? {
            ...booking,
            chatAvailable: chatAllowed(booking.status),
            professional: booking.employee
              ? {
                  id: booking.employee.id,
                  name: booking.employee.user.name,
                  specialization: booking.employee.specialization,
                  rating: booking.employee.rating,
                  photoUrl: booking.employee.user.profilePhotoUrl,
                }
              : null,
          }
        : null,
    });
  } catch (err: any) {
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};
