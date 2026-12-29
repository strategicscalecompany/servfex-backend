import { Request, Response } from 'express';
import { z } from 'zod';
import { sendError, sendSuccess } from '../utils/response';
import { DispatchError } from '../services/dispatch.errors';
import {
  getEmployeeMonthAttendance,
  getMyMonthAttendance,
  listHubLeaveRequests,
  listMyLeaveRequests,
  requestLeave,
  reviewLeaveRequest,
  revokeLeaveRequest,
} from '../services/leave.service';

function handleDispatchError(res: Response, err: unknown): boolean {
  if (err instanceof DispatchError) {
    sendError(res, err.code, err.message, err.httpStatus);
    return true;
  }
  return false;
}

export const requestLeaveSchema = z.object({
  startDateYmd: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  endDateYmd: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  reason: z.string().trim().min(3).max(2000),
  proofImages: z.array(z.string().min(8)).min(1).max(6),
});

export const reviewLeaveSchema = z.object({
  decision: z.enum(['APPROVED', 'REJECTED']),
  reviewNote: z.string().trim().max(1000).optional(),
});

export const postLeaveRequest = async (req: Request, res: Response): Promise<void> => {
  try {
    const leave = await requestLeave({
      userId: req.user!.userId,
      startDateYmd: req.body.startDateYmd,
      endDateYmd: req.body.endDateYmd,
      reason: req.body.reason,
      proofImages: req.body.proofImages,
    });
    sendSuccess(res, { leave });
  } catch (err: any) {
    if (handleDispatchError(res, err)) return;
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

export const getMyLeaveRequests = async (req: Request, res: Response): Promise<void> => {
  try {
    const leaves = await listMyLeaveRequests(req.user!.userId);
    sendSuccess(res, { leaves });
  } catch (err: any) {
    if (handleDispatchError(res, err)) return;
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

export const getMyMonthAttendanceSummary = async (req: Request, res: Response): Promise<void> => {
  try {
    const month = typeof req.query.month === 'string' ? req.query.month : undefined;
    const summary = await getMyMonthAttendance(req.user!.userId, month);
    sendSuccess(res, { summary });
  } catch (err: any) {
    if (handleDispatchError(res, err)) return;
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

export const getEmployeeMonthAttendanceSummary = async (req: Request, res: Response): Promise<void> => {
  try {
    const month = typeof req.query.month === 'string' ? req.query.month : undefined;
    const summary = await getEmployeeMonthAttendance(req.user!.userId, String(req.params.id), month);
    sendSuccess(res, { summary });
  } catch (err: any) {
    if (handleDispatchError(res, err)) return;
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

export const getHubLeaveRequests = async (req: Request, res: Response): Promise<void> => {
  try {
    const status = typeof req.query.status === 'string' ? req.query.status : undefined;
    const employeeId = typeof req.query.employeeId === 'string' ? req.query.employeeId : undefined;
    const leaves = await listHubLeaveRequests(req.user!.userId, status, employeeId);
    sendSuccess(res, { leaves });
  } catch (err: any) {
    if (handleDispatchError(res, err)) return;
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

export const postRevokeLeaveRequest = async (req: Request, res: Response): Promise<void> => {
  try {
    const leave = await revokeLeaveRequest({
      managerUserId: req.user!.userId,
      leaveRequestId: String(req.params.id),
    });
    sendSuccess(res, { leave });
  } catch (err: any) {
    if (handleDispatchError(res, err)) return;
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};

export const postReviewLeaveRequest = async (req: Request, res: Response): Promise<void> => {
  try {
    const leave = await reviewLeaveRequest({
      managerUserId: req.user!.userId,
      leaveRequestId: String(req.params.id),
      decision: req.body.decision,
      reviewNote: req.body.reviewNote,
    });
    sendSuccess(res, { leave });
  } catch (err: any) {
    if (handleDispatchError(res, err)) return;
    sendError(res, 'INTERNAL_SERVER_ERROR', err.message, 500);
  }
};
