import { Prisma } from '@prisma/client';
import { ZodError } from 'zod';
import { AppError, ValidationError } from '../config/errors';
import { errorResponse } from '../utils/response';

export const notFoundHandler = (req: any, _res: any, next: any) => {
  next(new AppError(404, `Route ${req.method} ${req.path} not found`, 'NOT_FOUND'));
};

/**
 * Central error handler. Every thrown error is translated into the API error
 * envelope `{ success: false, error: { code, message } }`. Unknown errors become
 * a generic 500: the raw message and stack stay in the server log only, never in
 * the response.
 */
export const errorHandler = (err: any, _req: any, res: any, _next: any) => {
  let error = err;

  if (error instanceof ZodError) {
    const messages = error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
    error = new ValidationError(messages.join('; '));
  }

  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    switch (error.code) {
      case 'P2002': {
        const target = (error.meta as any)?.target;
        const fld = Array.isArray(target) ? target.join(', ') : target;
        error = new AppError(409, `A record with the same ${fld || 'field'} already exists`, 'CONFLICT');
        break;
      }
      case 'P2025':
        error = new AppError(404, 'Record not found', 'NOT_FOUND');
        break;
      case 'P2003': {
        // A foreign-key constraint failed: the row points at a record that does
        // not exist. The raw Prisma message names the table, the column AND the
        // absolute path of the file that issued the query — none of that belongs
        // in an API response.
        error = new AppError(
          400,
          'Referenced record not found — make sure the selected relation exists',
          'FK_CONSTRAINT'
        );
        break;
      }
      default:
        error = new AppError(400, error.message, 'PRISMA_ERROR');
    }
  } else if (error instanceof Prisma.PrismaClientValidationError) {
    error = new ValidationError(error.message);
  }

  if (error instanceof AppError) {
    return res.status(error.statusCode).json(errorResponse(error));
  }

  if (error.name === 'JsonWebTokenError' || error.name === 'TokenExpiredError') {
    const e = new AppError(401, 'Invalid or expired token', 'UNAUTHORIZED');
    return res.status(e.statusCode).json(errorResponse(e));
  }

  console.error('Unexpected error:', error);
  const fallback = new AppError(500, 'Internal server error', 'INTERNAL_ERROR');
  return res.status(fallback.statusCode).json(errorResponse(fallback));
};
