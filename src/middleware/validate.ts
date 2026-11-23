import { Request, Response, NextFunction } from 'express';
import { ZodTypeAny } from 'zod';
import { ValidationError } from '../config/errors';

type RequestLocation = 'body' | 'query' | 'params';

export const validate = (schema: ZodTypeAny, locations: RequestLocation[] = ['body']) => {
  return (req: Request, _res: Response, next: NextFunction) => {
    try {
      for (const loc of locations) {
        const source = req[loc];
        const parsed = schema.parse(source);
        // Only `body` is safely reassignable on an Express 5 IncomingMessage —
        // `query` and `params` are getter-only properties, so writing to them
        // throws `TypeError: Cannot set property ... which has only a getter`.
        // For body we overwrite so handlers see coerced/parsed values; for
        // query/params we attach the parsed result to a sibling key
        // (`validated<Loc>`) so handlers can opt in.
        if (loc === 'body') {
          (req as any).body = parsed;
        } else {
          (req as any)[`validated${loc[0].toUpperCase()}${loc.slice(1)}`] = parsed;
        }
      }
      next();
    } catch (err: any) {
      // Surface the real zod issue message(s) instead of a generic fallback.
      // Guard defensively for non-ZodError throws (e.g. setter errors) so the
      // client still gets a useful diagnostic.
      if (err?.issues && Array.isArray(err.issues) && err.issues.length > 0) {
        const msg = err.issues
          .map((i: any) => `${(i.path ?? []).join('.') || 'field'}: ${i.message ?? 'invalid'}`)
          .join('; ');
        next(new ValidationError(msg));
      } else {
        next(new ValidationError(err?.message ?? 'Validation failed'));
      }
    }
  };
};

export const validateBody = (schema: ZodTypeAny) => validate(schema, ['body']);
export const validateQuery = (schema: ZodTypeAny) => validate(schema, ['query']);
export const validateParams = (schema: ZodTypeAny) => validate(schema, ['params']);
