import { Request, Response } from 'express';
import { z } from 'zod';
import { logger } from '../config/logger';
import { changeBookingLead, chooseCrew, getCrewOptions, listLeadOptions } from '../services/crew.team';
import { DispatchError } from '../services/dispatch.errors';
import { sendError, sendSuccess } from '../utils/response';

export const chooseCrewSchema = z.object({
  memberIds: z.array(z.string().uuid()).max(3).default([]),
});

export const changeLeadSchema = z.object({
  employeeId: z.string().uuid(),
});

function handle(res: Response, err: any, fallback: string) {
  if (err instanceof DispatchError) {
    sendError(res, err.code, err.message, err.httpStatus);
    return;
  }
  if (err?.code === 'P2034') {
    sendError(res, 'CREW_CONFLICT', 'Team availability just changed. Please try again.', 409);
    return;
  }
  logger.error({ err }, fallback);
  sendError(res, 'INTERNAL_ERROR', fallback, 500);
}

export const getOrderCrew = async (req: Request, res: Response): Promise<void> => {
  try {
    sendSuccess(res, { crew: await getCrewOptions(req.user!.userId, req.params.id as string) });
  } catch (err) {
    handle(res, err, 'Could not load team options');
  }
};

export const getLeadOptions = async (req: Request, res: Response): Promise<void> => {
  try {
    sendSuccess(res, { lead: await listLeadOptions(req.user!.userId, req.params.id as string) });
  } catch (err) {
    handle(res, err, 'Could not load lead options');
  }
};

export const postChangeLead = async (req: Request, res: Response): Promise<void> => {
  try {
    sendSuccess(res, await changeBookingLead(req.user!.userId, req.params.id as string, req.body.employeeId));
  } catch (err) {
    handle(res, err, 'Could not change the lead');
  }
};

export const postOrderCrew = async (req: Request, res: Response): Promise<void> => {
  try {
    const crew = await chooseCrew(req.user!.userId, req.params.id as string, req.body.memberIds || []);
    sendSuccess(res, { crew });
  } catch (err) {
    handle(res, err, 'Could not save your team');
  }
};
