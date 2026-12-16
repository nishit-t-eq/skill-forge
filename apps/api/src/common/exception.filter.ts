import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus } from '@nestjs/common';
import type { Request, Response } from 'express';
import type { ZodError } from 'zod';
import { AppError } from './errors';

@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse<Response>();
    const req = ctx.getRequest<Request>();

    let status = HttpStatus.INTERNAL_SERVER_ERROR;
    let body: { code: string; message: string; details?: unknown };

    if (exception instanceof AppError) {
      status = exception.status;
      body = { code: exception.code, message: exception.message, details: exception.details };
    } else if (isZodError(exception)) {
      status = HttpStatus.BAD_REQUEST;
      body = {
        code: 'VALIDATION_FAILED',
        message: 'Request is not valid',
        details: exception.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      };
    } else if (exception instanceof HttpException) {
      status = exception.getStatus();
      body = { code: HttpStatus[status] ?? 'ERROR', message: exception.message };
      if (status >= 500) req.log?.error({ err: exception }, 'server error');
    } else {
      body = { code: 'INTERNAL', message: 'Something went wrong. Please try again.' };
      req.log?.error({ err: exception }, 'unhandled error');
    }
    res.status(status).json({ error: { ...body, requestId: req.id } });
  }
}

/** Duck-typed so errors from any copy of zod (shared package or API) are recognised. */
function isZodError(err: unknown): err is ZodError {
  return err instanceof Error && err.name === 'ZodError' && Array.isArray((err as ZodError).issues);
}
