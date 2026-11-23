import { Response } from 'express';
import { AppError } from '../config/errors';

export interface SuccessResponse<T = unknown> {
  success: true;
  message?: string;
  data: T;
}

export interface PaginatedResponse<T = unknown> {
  success: true;
  message?: string;
  data: T;
  meta: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
}

export interface ErrorResponse {
  success: false;
  error: {
    code: string;
    message: string;
  };
}

export function successResponse<T = unknown>(
  res: Response,
  data: T,
  message?: string,
  statusCode = 200
): Response {
  return res.status(statusCode).json({
    success: true,
    message,
    data,
  } satisfies SuccessResponse<T>);
}

export function createdResponse<T = unknown>(
  res: Response,
  data: T,
  message?: string
): Response {
  return successResponse(res, data, message, 201);
}

export function paginatedResponse<T = unknown>(
  res: Response,
  data: T,
  meta: { page: number; limit: number; total: number }
): Response {
  const totalPages = Math.ceil(meta.total / meta.limit) || 0;
  return res.json({
    success: true,
    data,
    meta: {
      page: meta.page,
      limit: meta.limit,
      total: meta.total,
      totalPages,
    },
  } satisfies PaginatedResponse<T>);
}

export function errorResponse(error: AppError): ErrorResponse {
  return {
    success: false,
    error: {
      code: error.code || 'ERROR',
      message: error.message,
    },
  };
}
