import { Request, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../config/prisma';
import { sendSuccess, sendError } from '../utils/response';
import { getRealtimeServer, hubRoom } from '../utils/realtime';

export const createCustomerLeadSchema = z.object({
  customerName: z.string().trim().min(2, 'Enter the customer name').max(120),
  customerPhone: z.string().trim().min(10, 'Enter the customer mobile number').max(20),
  vendorId: z.string().uuid().optional(),
});

function cleanPhone(raw: string): string {
  const digits = String(raw || '').replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10) : digits;
}

function creatorRoleLabel(actor: {
  isManager: boolean;
  isVendor?: boolean;
  expertKind?: string | null;
}): string {
  if (actor.isManager) return 'BOM';
  if (actor.isVendor) return 'Provider';
  if (actor.expertKind === 'SALES_MANAGER') return 'Sales Manager';
  return 'Expert';
}

async function resolveLeadActor(userId: string) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      name: true,
      role: true,
      employeeProfile: { select: { id: true, vendorId: true, expertKind: true } },
      managerProfile: { select: { id: true, vendorId: true, kind: true, zone: true } },
      vendorProfile: { select: { id: true } },
    },
  });
  const isManager = user?.role === 'OPERATIONS_MANAGER';
  const isEmployee = user?.role === 'EMPLOYEE' && Boolean(user.employeeProfile);
  const isVendor = user?.role === 'VENDOR' && Boolean(user.vendorProfile);
  return {
    user,
    isManager,
    isEmployee,
    isVendor,
    expertKind: user?.employeeProfile?.expertKind || null,
    employeeVendorId: user?.employeeProfile?.vendorId || null,
    vendorHubId: user?.vendorProfile?.id || null,
    managerVendorId: user?.managerProfile?.vendorId || null,
    managerZone: user?.managerProfile?.zone || '',
  };
}

async function hubIdsForLeadActor(
  actor: Awaited<ReturnType<typeof resolveLeadActor>>,
  requestedVendorId?: string | null
): Promise<string[]> {
  if (actor.isEmployee && actor.employeeVendorId) {
    return [actor.employeeVendorId];
  }
  if (actor.isVendor && actor.vendorHubId) {
    return [actor.vendorHubId];
  }
  if (!actor.isManager) return [];

  const tokens = [
    ...String(actor.managerVendorId || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    ...String(actor.managerZone || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  ];
  const vendors = await prisma.vendorProfile.findMany({
    select: { id: true, companyName: true, warehouseName: true },
  });
  const ids = vendors
    .filter((hub) => {
      if (actor.managerVendorId && hub.id === actor.managerVendorId) return true;
      return tokens.some((token) => {
        const lower = token.toLowerCase();
        return (
          hub.id === token ||
          hub.companyName.trim().toLowerCase() === lower ||
          String(hub.warehouseName || '')
            .trim()
            .toLowerCase() === lower
        );
      });
    })
    .map((hub) => hub.id);
  const requested = String(requestedVendorId || '').trim();
  if (requested) {
    return ids.includes(requested) ? [requested] : ids;
  }
  return ids;
}

function serializeLead(row: {
  id: string;
  vendorId: string;
  customerName: string;
  customerPhone: string;
  status: string;
  createdByUserId: string;
  createdByName: string;
  createdByRole: string;
  convertedBookingId: string | null;
  convertedBookingNumber: string | null;
  convertedAt: Date | null;
  rejectedAt: Date | null;
  createdAt: Date;
}) {
  return {
    id: row.id,
    vendorId: row.vendorId,
    customerName: row.customerName,
    customerPhone: row.customerPhone,
    status: row.status,
    createdByUserId: row.createdByUserId,
    createdByName: row.createdByName,
    createdByRole: row.createdByRole,
    convertedBookingId: row.convertedBookingId,
    convertedBookingNumber: row.convertedBookingNumber,
    convertedAt: row.convertedAt?.toISOString() ?? null,
    rejectedAt: row.rejectedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

async function notifyLeadChanged(vendorId: string, leadId: string, reason: string) {
  const payload = { leadId, vendorId, reason, at: Date.now() };
  try {
    getRealtimeServer()?.to(hubRoom(vendorId)).emit('lead:changed', payload);
  } catch {
    // Socket fan-out is best-effort; clients also refetch on open.
  }
  const managers = await prisma.managerProfile.findMany({
    where: { kind: 'OPERATIONS', user: { deletedAt: null, status: 'ACTIVE' } },
    select: { userId: true, vendorId: true },
  });
  const targets = managers
    .filter((m) => {
      const raw = String(m.vendorId || '');
      return raw.split(/[,\s]+/).includes(vendorId) || raw === vendorId;
    })
    .map((m) => m.userId);
  const io = getRealtimeServer();
  if (io) {
    for (const userId of targets) {
      io.to(`user:${userId}`).emit('lead:changed', payload);
    }
  }
}

export async function assertLeadConvertible(opts: {
  leadId: string;
  vendorId: string;
  isManager: boolean;
}): Promise<void> {
  const leadId = String(opts.leadId || '').trim();
  if (!leadId) return;
  if (!opts.isManager) {
    throw Object.assign(new Error('Only a Business Operation Manager can convert a lead'), {
      code: 'FORBIDDEN',
      status: 403,
    });
  }
  const lead = await prisma.customerLead.findUnique({ where: { id: leadId } });
  if (!lead) {
    throw Object.assign(new Error('Lead not found'), { code: 'NOT_FOUND', status: 404 });
  }
  if (lead.vendorId !== opts.vendorId) {
    throw Object.assign(new Error('This lead belongs to another hub'), { code: 'FORBIDDEN', status: 403 });
  }
  if (lead.status === 'REJECTED') {
    throw Object.assign(new Error('This lead was rejected'), { code: 'LEAD_REJECTED', status: 409 });
  }
}

export async function attachConvertedLead(opts: {
  leadId: string;
  bookingId: string;
  bookingNumber: string;
  vendorId: string;
  actorUserId: string;
  isManager: boolean;
}): Promise<void> {
  const leadId = String(opts.leadId || '').trim();
  if (!leadId) return;
  if (!opts.isManager) {
    throw Object.assign(new Error('Only a Business Operation Manager can convert a lead'), {
      code: 'FORBIDDEN',
      status: 403,
    });
  }

  const lead = await prisma.customerLead.findUnique({ where: { id: leadId } });
  if (!lead) {
    throw Object.assign(new Error('Lead not found'), { code: 'NOT_FOUND', status: 404 });
  }
  if (lead.vendorId !== opts.vendorId) {
    throw Object.assign(new Error('This lead belongs to another hub'), { code: 'FORBIDDEN', status: 403 });
  }
  if (lead.status === 'REJECTED') {
    throw Object.assign(new Error('This lead was rejected'), { code: 'LEAD_REJECTED', status: 409 });
  }
  if (lead.status === 'CONVERTED' && lead.convertedBookingId && lead.convertedBookingId !== opts.bookingId) {
    return;
  }

  await prisma.customerLead.update({
    where: { id: lead.id },
    data: {
      status: 'CONVERTED',
      convertedBookingId: lead.convertedBookingId || opts.bookingId,
      convertedBookingNumber: lead.convertedBookingNumber || opts.bookingNumber,
      convertedAt: lead.convertedAt || new Date(),
    },
  });

  await prisma.booking.update({
    where: { id: opts.bookingId },
    data: {
      convertedFromLead: true,
      sourceLeadId: lead.id,
      leadCreatorName: lead.createdByName,
      leadCreatorRole: lead.createdByRole,
    },
  });

  await notifyLeadChanged(lead.vendorId, lead.id, 'converted');
}

export const createCustomerLead = async (req: Request, res: Response): Promise<void> => {
  try {
    const actor = await resolveLeadActor(req.user!.userId);
    if (!actor.user || (!actor.isManager && !actor.isEmployee && !actor.isVendor)) {
      sendError(res, 'FORBIDDEN', 'Only hub staff can create a lead', 403);
      return;
    }

    const customerName = String(req.body.customerName || '').trim();
    const customerPhone = cleanPhone(req.body.customerPhone);
    if (customerPhone.length !== 10 || !/^[6-9]/.test(customerPhone)) {
      sendError(res, 'BAD_REQUEST', 'Enter a valid 10-digit Indian mobile number', 400);
      return;
    }

    const headerHub =
      (typeof req.headers['x-hub-vendor-id'] === 'string' && req.headers['x-hub-vendor-id']) || '';
    const requestedVendorId = String(req.body.vendorId || headerHub || '').trim();
    const hubIds = await hubIdsForLeadActor(actor, requestedVendorId || null);
    const vendorId = hubIds[0];
    if (!vendorId) {
      sendError(res, 'HUB_NOT_ASSIGNED', 'You are not assigned to a fulfillment hub', 403);
      return;
    }

    const lead = await prisma.customerLead.create({
      data: {
        vendorId,
        customerName,
        customerPhone,
        createdByUserId: actor.user.id,
        createdByName: actor.user.name,
        createdByRole: creatorRoleLabel(actor),
      },
    });

    await notifyLeadChanged(vendorId, lead.id, 'created');
    sendSuccess(res, { lead: serializeLead(lead) }, 201);
  } catch (err: any) {
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

export const listCustomerLeads = async (req: Request, res: Response): Promise<void> => {
  try {
    const actor = await resolveLeadActor(req.user!.userId);
    if (!actor.user || (!actor.isManager && !actor.isEmployee && !actor.isVendor)) {
      sendError(res, 'FORBIDDEN', 'Only hub staff can view leads', 403);
      return;
    }

    const statusRaw = typeof req.query.status === 'string' ? req.query.status.trim().toUpperCase() : '';
    const status =
      statusRaw === 'OPEN' || statusRaw === 'CONVERTED' || statusRaw === 'REJECTED' ? statusRaw : undefined;
    const headerHub =
      (typeof req.headers['x-hub-vendor-id'] === 'string' && req.headers['x-hub-vendor-id']) || '';
    const queryHub = typeof req.query.vendorId === 'string' ? req.query.vendorId.trim() : '';

    let where: Record<string, unknown> = {};
    if (actor.isManager || actor.isVendor) {
      const hubIds = await hubIdsForLeadActor(actor, queryHub || headerHub || null);
      if (hubIds.length === 0) {
        sendError(res, 'HUB_NOT_ASSIGNED', 'This account is not linked to a local provider hub yet', 403);
        return;
      }
      where.vendorId = hubIds.length === 1 ? hubIds[0] : { in: hubIds };
    } else {
      where.createdByUserId = actor.user.id;
    }
    if (status) where.status = status;

    const leads = await prisma.customerLead.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: 300,
    });
    sendSuccess(res, { leads: leads.map(serializeLead) });
  } catch (err: any) {
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

export const rejectCustomerLead = async (req: Request, res: Response): Promise<void> => {
  try {
    const actor = await resolveLeadActor(req.user!.userId);
    if (!actor.user || !actor.isManager) {
      sendError(res, 'FORBIDDEN', 'Only a Business Operation Manager can reject a lead', 403);
      return;
    }

    const lead = await prisma.customerLead.findUnique({ where: { id: String(req.params.id || '') } });
    if (!lead) {
      sendError(res, 'NOT_FOUND', 'Lead not found', 404);
      return;
    }
    const hubIds = await hubIdsForLeadActor(actor, null);
    if (!hubIds.includes(lead.vendorId)) {
      sendError(res, 'FORBIDDEN', 'You can only reject leads for a hub you are assigned to', 403);
      return;
    }
    if (lead.status === 'CONVERTED') {
      sendError(res, 'LEAD_CONVERTED', 'This lead is already converted to an order', 409);
      return;
    }
    if (lead.status === 'REJECTED') {
      sendSuccess(res, { lead: serializeLead(lead) });
      return;
    }

    const updated = await prisma.customerLead.update({
      where: { id: lead.id },
      data: {
        status: 'REJECTED',
        rejectedAt: new Date(),
        rejectedByUserId: actor.user.id,
      },
    });
    await notifyLeadChanged(lead.vendorId, lead.id, 'rejected');
    sendSuccess(res, { lead: serializeLead(updated) });
  } catch (err: any) {
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};
