import { Request, Response } from 'express';
import { RtcTokenBuilder, RtcRole } from 'agora-token';
import { z } from 'zod';
import { env } from '../config/env';
import { prisma } from '../config/prisma';
import { sendSuccess, sendError } from '../utils/response';
import { logger } from '../config/logger';
import { emitUserEvent, isUserSocketOnline } from '../utils/realtime';
import {
  agoraUidForRole,
  channelNameForBooking,
  evaluateCallAccess,
  isDeskCallBookingSource,
} from '../services/dispatch.rules';
import { notifyUsers } from '../services/notify.service';
import {
  clearUnansweredCallTimeout,
  notifyCallClosed,
  recordCallOutcome,
  scheduleUnansweredCallTimeout,
} from '../services/escalation.service';

/**
 * Desk bookings: professional in-app call always rings the Sales Manager for the hub.
 * Preference:
 * 1) Employee Sales Manager (expertKind=SALES_MANAGER) on this hub
 * 2) Booking creator (desk actor who created the order)
 * 3) ManagerProfile BUSINESS_DEVELOPMENT / OPERATIONS
 * 4) Vendor owner
 */
async function resolveDeskManagerUserId(booking: {
  id: string;
  vendorId: string | null;
  bookingSource: string;
}): Promise<{ userId: string; name: string; photoUrl: string | null } | null> {
  const vendorId = booking.vendorId;
  if (!vendorId) return null;

  // Prefer the exact desk creator when they are a Sales Manager on this booking.
  const created = await prisma.bookingStatusHistory.findFirst({
    where: {
      bookingId: booking.id,
      NOT: { changedBy: 'SYSTEM' },
    },
    orderBy: { createdAt: 'asc' },
    select: { changedBy: true },
  });
  if (created?.changedBy) {
    const creator = await prisma.user.findFirst({
      where: { id: created.changedBy, deletedAt: null, status: 'ACTIVE' },
      select: {
        id: true,
        name: true,
        profilePhotoUrl: true,
        employeeProfile: { select: { expertKind: true, vendorId: true } },
      },
    });
    if (creator?.employeeProfile?.expertKind === 'SALES_MANAGER') {
      return {
        userId: creator.id,
        name: creator.name || 'Sales Manager',
        photoUrl: creator.profilePhotoUrl || null,
      };
    }
  }

  // Always prefer a hub Sales Manager for desk in-app calls (even if provider created the order).
  const salesExpert = await prisma.employeeProfile.findFirst({
    where: {
      vendorId,
      expertKind: 'SALES_MANAGER',
      user: { status: 'ACTIVE', deletedAt: null },
    },
    orderBy: { createdAt: 'asc' },
    select: {
      userId: true,
      user: { select: { name: true, profilePhotoUrl: true } },
    },
  });
  if (salesExpert) {
    return {
      userId: salesExpert.userId,
      name: salesExpert.user.name || 'Sales Manager',
      photoUrl: salesExpert.user.profilePhotoUrl || null,
    };
  }

  if (created?.changedBy) {
    const creator = await prisma.user.findFirst({
      where: { id: created.changedBy, deletedAt: null, status: 'ACTIVE' },
      select: {
        id: true,
        name: true,
        profilePhotoUrl: true,
        role: true,
      },
    });
    if (
      creator &&
      (creator.role === 'OPERATIONS_MANAGER' ||
        creator.role === 'VENDOR' ||
        creator.role === 'EMPLOYEE')
    ) {
      return {
        userId: creator.id,
        name: creator.name || 'Sales Manager',
        photoUrl: creator.profilePhotoUrl || null,
      };
    }
  }

  const bdManager = await prisma.managerProfile.findFirst({
    where: {
      vendorId,
      kind: 'BUSINESS_DEVELOPMENT',
      user: { status: 'ACTIVE', deletedAt: null },
    },
    orderBy: { createdAt: 'asc' },
    select: {
      userId: true,
      user: { select: { name: true, profilePhotoUrl: true } },
    },
  });
  if (bdManager) {
    return {
      userId: bdManager.userId,
      name: bdManager.user.name || 'Sales Manager',
      photoUrl: bdManager.user.profilePhotoUrl || null,
    };
  }

  const opsManager = await prisma.managerProfile.findFirst({
    where: {
      vendorId,
      kind: 'OPERATIONS',
      user: { status: 'ACTIVE', deletedAt: null },
    },
    orderBy: { createdAt: 'asc' },
    select: {
      userId: true,
      user: { select: { name: true, profilePhotoUrl: true } },
    },
  });
  if (opsManager) {
    return {
      userId: opsManager.userId,
      name: opsManager.user.name || 'Hub Manager',
      photoUrl: opsManager.user.profilePhotoUrl || null,
    };
  }

  const vendor = await prisma.vendorProfile.findUnique({
    where: { id: vendorId },
    select: {
      userId: true,
      user: { select: { name: true, profilePhotoUrl: true, status: true, deletedAt: true } },
    },
  });
  if (vendor?.user && vendor.user.status === 'ACTIVE' && !vendor.user.deletedAt) {
    return {
      userId: vendor.userId,
      name: vendor.user.name || 'Provider',
      photoUrl: vendor.user.profilePhotoUrl || null,
    };
  }

  return null;
}

async function resolveOrderItemNames(booking: {
  cartGroupId?: string | null;
  package?: { name?: string | null } | null;
  service?: { name?: string | null } | null;
}): Promise<string[]> {
  const cartGroupId = booking.cartGroupId?.trim();
  if (cartGroupId) {
    const siblings = await prisma.booking.findMany({
      where: {
        cartGroupId,
        status: { notIn: ['CANCELLED', 'DECLINED'] },
      },
      orderBy: [{ cartGroupIndex: 'asc' }, { createdAt: 'asc' }],
      select: {
        package: { select: { name: true } },
        service: { select: { name: true } },
      },
    });
    const names = siblings
      .map((row) => (row.package?.name || row.service?.name || '').trim())
      .filter(Boolean);
    if (names.length > 0) return [...new Set(names)];
  }
  const single = (booking.package?.name || booking.service?.name || '').trim();
  return single ? [single] : [];
}

export const callTokenSchema = z.object({
  bookingId: z.string().min(1, 'Booking ID is required'),
});

export const answerCallSchema = z.object({
  callId: z.string().min(1, 'Call ID is required').optional(),
  bookingId: z.string().optional(),
});

export const endCallSchema = z.object({
  callId: z.string().min(1, 'Call ID is required').optional(),
  bookingId: z.string().optional(),
  reason: z.string().optional(),
});

/**
 * Controller to generate an Agora RTC Voice Call Token and initiate/join a booking-scoped call session.
 * Authenticates that caller is either the customer or the assigned expert, verifies booking status is eligible,
 * records call session in BookingCall, and emits incoming call event to the callee.
 */
export const generateCallToken = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    const bookingId = (req.body.bookingId || req.params.bookingId || req.params.id || req.query.bookingId) as string;

    if (!bookingId) {
      sendError(res, 'BAD_REQUEST', 'bookingId is required to generate a call token', 400);
      return;
    }

    // Reject local SQLite numeric ids — Agora calls require the Mongo booking UUID.
    const uuidLike = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    if (!uuidLike.test(String(bookingId).trim())) {
      sendError(
        res,
        'BAD_REQUEST',
        'Invalid booking id for calling. Sync the order with the server and retry with the booking UUID.',
        400
      );
      return;
    }

    if (!env.AGORA_APP_ID || !env.AGORA_APP_CERTIFICATE) {
      sendError(
        res,
        'SERVICE_UNAVAILABLE',
        'In-app calling is unavailable: Agora RTC credentials (AGORA_APP_ID / AGORA_APP_CERTIFICATE) are not configured on the server.',
        503
      );
      return;
    }

    // Lookup booking and participants
    const booking = await prisma.booking.findUnique({
      where: { id: bookingId },
      include: {
        customer: {
          include: {
            user: {
              select: { id: true, name: true, phone: true, profilePhotoUrl: true },
            },
          },
        },
        employee: {
          include: {
            user: {
              select: { id: true, name: true, phone: true, profilePhotoUrl: true },
            },
          },
        },
        helperEmployee: {
          include: {
            user: {
              select: { id: true, name: true, phone: true, profilePhotoUrl: true },
            },
          },
        },
        package: { select: { name: true } },
        service: { select: { name: true } },
      },
    });

    if (!booking) {
      sendError(res, 'NOT_FOUND', 'Booking not found', 404);
      return;
    }

    const customerUserId = booking.customer?.userId;
    const expertUserId = booking.employee?.userId;
    const helperUserId = booking.helperEmployee?.userId;
    const deskManaged = isDeskCallBookingSource(booking.bookingSource);
    const deskManager = deskManaged ? await resolveDeskManagerUserId(booking) : null;

    const decision = evaluateCallAccess({
      status: booking.status,
      customerUserId,
      expertUserId,
      helperUserId,
      deskManagerUserId: deskManager?.userId,
      isDeskManaged: deskManaged,
      userId,
    });

    if (!decision.allowed) {
      sendError(res, decision.code, decision.message, decision.httpStatus);
      return;
    }

    const { participantRole, peerUserId } = decision;
    const agoraUid = agoraUidForRole(participantRole);
    const channelName = channelNameForBooking(booking.id);

    let peerName: string;
    let peerRole: string;
    let peerPhotoUrl: string | null;
    let myName: string;

    if (deskManaged) {
      if (participantRole === 'EXPERT') {
        peerName = deskManager?.name || 'Sales Manager';
        peerRole = 'BUSINESS_DEVELOPMENT';
        peerPhotoUrl = deskManager?.photoUrl || null;
        myName = booking.employee?.user?.name || 'Assigned Expert';
      } else {
        peerName = booking.employee?.user?.name || 'Assigned Technician';
        peerRole = 'EMPLOYEE';
        peerPhotoUrl = booking.employee?.user?.profilePhotoUrl || null;
        myName = deskManager?.name || 'Sales Manager';
      }
    } else {
      const isCustomer = participantRole === 'CUSTOMER';
      peerName = isCustomer
        ? booking.employee?.user?.name || 'Assigned Technician'
        : booking.customer?.user?.name || 'Customer';
      peerRole = isCustomer ? 'EMPLOYEE' : 'CUSTOMER';
      peerPhotoUrl = isCustomer
        ? booking.employee?.user?.profilePhotoUrl || null
        : booking.customer?.user?.profilePhotoUrl || null;
      myName = isCustomer
        ? booking.customer?.user?.name || 'Customer'
        : booking.employee?.user?.name || 'Assigned Expert';
    }
    const peerPhone = '';
    const orderNames = await resolveOrderItemNames(booking);
    const orderTitle = orderNames.join(' · ');
    const calleeOnline = await isUserSocketOnline(peerUserId);
    const callerLabel = deskManaged
      ? participantRole === 'EXPERT'
        ? 'Sales Manager'
        : 'Servfex Expert'
      : participantRole === 'CUSTOMER'
        ? 'Servfex Expert'
        : 'Customer';
    const myPhotoUrl = deskManaged
      ? participantRole === 'EXPERT'
        ? booking.employee?.user?.profilePhotoUrl || null
        : deskManager?.photoUrl || null
      : participantRole === 'CUSTOMER'
        ? booking.customer?.user?.profilePhotoUrl || null
        : booking.employee?.user?.profilePhotoUrl || null;
    const incomingCallerLabel = deskManaged
      ? participantRole === 'EXPERT'
        ? 'Servfex Expert'
        : 'Sales Manager'
      : participantRole === 'CUSTOMER'
        ? 'Customer'
        : 'Servfex Expert';

    const tokenTtl = env.AGORA_TOKEN_TTL_SECONDS || 1800;
    const currentTimestamp = Math.floor(Date.now() / 1000);
    const privilegeExpiredTs = currentTimestamp + tokenTtl;

    const rtcToken = RtcTokenBuilder.buildTokenWithUid(
      env.AGORA_APP_ID,
      env.AGORA_APP_CERTIFICATE,
      channelName,
      agoraUid,
      RtcRole.PUBLISHER,
      tokenTtl,
      privilegeExpiredTs
    );

    // Look for an existing active or ringing call, or create a new call record
    let call = await prisma.bookingCall.findFirst({
      where: {
        bookingId: booking.id,
        status: { in: ['RINGING', 'ACTIVE'] },
      },
      orderBy: { startedAt: 'desc' },
    });

    if (!call) {
      call = await prisma.bookingCall.create({
        data: {
          bookingId: booking.id,
          channelName,
          callerUserId: userId,
          calleeUserId: peerUserId,
          status: 'RINGING',
        },
      });

      const ringingNow = await prisma.bookingCall.findMany({
        where: { bookingId: booking.id, status: 'RINGING' },
        orderBy: { startedAt: 'asc' },
      });
      const keeper = ringingNow[0];
      if (keeper && keeper.id !== call.id) {
        await prisma.bookingCall.update({
          where: { id: call.id },
          data: { status: 'ENDED', endedAt: new Date(), endReason: 'duplicate' },
        });
        call = keeper;
      } else {
      // Emit incoming call signaling to the callee
      emitUserEvent(
        'call:incoming',
        {
          callId: call.id,
          bookingId: booking.id,
          bookingNumber: booking.bookingNumber,
          status: 'RINGING',
          fromName: myName,
          fromPhotoUrl: myPhotoUrl,
          callerLabel: incomingCallerLabel,
          orderNames,
          orderTitle,
        },
        [peerUserId]
      );

      void notifyUsers(
        [peerUserId],
        `Incoming call from ${myName}`,
        orderTitle
          ? `${myName} is calling you about ${orderTitle}.`
          : `${myName} is calling you.`,
        {
          bookingId: booking.id,
          callId: call.id,
          type: 'call:incoming',
          fromName: myName,
          fromPhotoUrl:
            myPhotoUrl && /^https?:\/\//i.test(myPhotoUrl) && myPhotoUrl.length < 800
              ? myPhotoUrl
              : '',
          callerLabel: incomingCallerLabel,
          orderTitle,
          orderNames: orderNames.join('\n'),
        }
      );
      scheduleUnansweredCallTimeout(call.id);
      }
    }

    logger.info(
      {
        bookingId: booking.id,
        bookingNumber: booking.bookingNumber,
        userId,
        participantRole,
        agoraUid,
        channelName,
        callId: call.id,
      },
      'Generated Agora RTC call token and initialized call session'
    );

    sendSuccess(
      res,
      {
        appId: env.AGORA_APP_ID,
        channelName,
        token: rtcToken,
        uid: agoraUid,
        callId: call.id,
        bookingId: booking.id,
        bookingNumber: booking.bookingNumber,
        peerName,
        peerPhone,
        peerRole,
        peerPhotoUrl,
        orderNames,
        orderTitle,
        calleeOnline,
        callerLabel,
        expiresAt: privilegeExpiredTs,
      },
      200
    );
  } catch (err: any) {
    logger.error({ err: err.message }, 'Failed to generate Agora RTC call token');
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

/**
 * Callee device started ringing. Caller UI can switch from Calling → Ringing.
 */
export const markCallRinging = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    const callId = (req.params.callId || req.body.callId) as string;
    const bookingId = req.body.bookingId as string | undefined;

    let call = null;
    if (callId) {
      call = await prisma.bookingCall.findUnique({ where: { id: callId } });
    } else if (bookingId) {
      call = await prisma.bookingCall.findFirst({
        where: {
          bookingId,
          calleeUserId: userId,
          status: 'RINGING',
        },
        orderBy: { startedAt: 'desc' },
      });
    }

    if (!call) {
      sendError(res, 'NOT_FOUND', 'Ringing call session not found', 404);
      return;
    }

    if (call.calleeUserId !== userId) {
      sendError(res, 'FORBIDDEN', 'Only the callee can mark this call as ringing', 403);
      return;
    }

    if (call.status === 'RINGING') {
      emitUserEvent(
        'call:ringing',
        {
          callId: call.id,
          bookingId: call.bookingId,
          status: 'RINGING',
        },
        [call.callerUserId]
      );
    }

    sendSuccess(res, { ringing: call.status === 'RINGING' }, 200);
  } catch (err: any) {
    logger.error({ err: err.message }, 'Failed to mark call ringing');
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

/**
 * Callee answers the incoming call.
 * Advances call status to ACTIVE and notifies caller via socket.
 */
export const answerCall = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    const callId = (req.params.callId || req.body.callId) as string;
    const bookingId = req.body.bookingId as string | undefined;

    let call = null;
    if (callId) {
      call = await prisma.bookingCall.findUnique({
        where: { id: callId },
        include: { booking: { select: { bookingNumber: true } } },
      });
    } else if (bookingId) {
      call = await prisma.bookingCall.findFirst({
        where: {
          bookingId,
          calleeUserId: userId,
          status: 'RINGING',
        },
        orderBy: { startedAt: 'desc' },
        include: { booking: { select: { bookingNumber: true } } },
      });
    }

    if (!call) {
      sendError(res, 'NOT_FOUND', 'Active call session not found', 404);
      return;
    }

    if (call.calleeUserId !== userId && call.callerUserId !== userId) {
      sendError(res, 'FORBIDDEN', 'You are not a participant in this call', 403);
      return;
    }

    const updated = await prisma.bookingCall.update({
      where: { id: call.id },
      data: {
        status: 'ACTIVE',
        answeredAt: call.answeredAt || new Date(),
      },
    });

    clearUnansweredCallTimeout(updated.id);

    emitUserEvent(
      'call:answered',
      {
        callId: updated.id,
        bookingId: updated.bookingId,
        bookingNumber: call.booking?.bookingNumber,
        status: 'ACTIVE',
      },
      [call.callerUserId, call.calleeUserId]
    );

    sendSuccess(res, { call: updated }, 200);
  } catch (err: any) {
    logger.error({ err: err.message }, 'Failed to answer call');
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

/**
 * End or decline a call session cleanly.
 * Notifies peer via socket and records call completion timestamp.
 */
export const endCall = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    const callId = (req.params.callId || req.body.callId) as string;
    const bookingId = req.body.bookingId as string | undefined;
    const reason = (req.body.reason || 'Call ended by user') as string;

    let call = null;
    if (callId) {
      call = await prisma.bookingCall.findUnique({
        where: { id: callId },
        include: { booking: { select: { bookingNumber: true } } },
      });
    } else if (bookingId) {
      call = await prisma.bookingCall.findFirst({
        where: {
          bookingId,
          status: { in: ['RINGING', 'ACTIVE'] },
          OR: [{ callerUserId: userId }, { calleeUserId: userId }],
        },
        orderBy: { startedAt: 'desc' },
        include: { booking: { select: { bookingNumber: true } } },
      });
    }

    if (!call) {
      // Idempotent: if already ended, return success
      sendSuccess(res, { message: 'Call already ended' }, 200);
      return;
    }

    if (call.status !== 'RINGING' && call.status !== 'ACTIVE') {
      sendSuccess(res, { message: 'Call already ended', call }, 200);
      return;
    }

    if (call.callerUserId !== userId && call.calleeUserId !== userId) {
      sendError(res, 'FORBIDDEN', 'You are not a participant in this call', 403);
      return;
    }

    const reasonText = String(reason || '').toLowerCase();
    const missedRequest =
      reasonText.includes('miss') || reasonText.includes('unanswered') || reasonText.includes('timeout');
    const isDecline = call.status === 'RINGING' && call.calleeUserId === userId && !missedRequest;
    const isMissed = call.status === 'RINGING' && (call.callerUserId === userId || missedRequest);
    const newStatus = isDecline ? 'DECLINED' : isMissed ? 'MISSED' : 'ENDED';

    clearUnansweredCallTimeout(call.id);

    const updated = isMissed
      ? await recordCallOutcome(call.id, 'MISSED')
      : await prisma.bookingCall.update({
          where: { id: call.id },
          data: {
            status: newStatus,
            endedAt: new Date(),
            endReason: reason,
          },
        });

    const peerUserId = call.callerUserId === userId ? call.calleeUserId : call.callerUserId;
    notifyCallClosed(
      {
        id: updated.id,
        bookingId: updated.bookingId,
        callerUserId: call.callerUserId,
        calleeUserId: call.calleeUserId,
      },
      newStatus,
      isMissed ? 'Unanswered' : reason,
      [peerUserId]
    );

    sendSuccess(res, { call: updated }, 200);
  } catch (err: any) {
    logger.error({ err: err.message }, 'Failed to end call');
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};
