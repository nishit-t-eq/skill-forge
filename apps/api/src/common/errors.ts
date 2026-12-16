import { HttpStatus } from '@nestjs/common';

/** Application error rendered as `{ error: { code, message, details } }`. */
export class AppError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }

  static notFound(what = 'Resource') {
    return new AppError(HttpStatus.NOT_FOUND, 'NOT_FOUND', `${what} not found`);
  }
  static forbidden(message = 'You do not have permission to do this') {
    return new AppError(HttpStatus.FORBIDDEN, 'FORBIDDEN', message);
  }
  static unauthorized(message = 'Sign in required', code = 'UNAUTHORIZED') {
    return new AppError(HttpStatus.UNAUTHORIZED, code, message);
  }
  static unprocessable(code: string, message: string, details?: Record<string, unknown>) {
    return new AppError(HttpStatus.UNPROCESSABLE_ENTITY, code, message, details);
  }
  static conflict(code: string, message: string, details?: Record<string, unknown>) {
    return new AppError(HttpStatus.CONFLICT, code, message, details);
  }
  static badRequest(code: string, message: string, details?: Record<string, unknown>) {
    return new AppError(HttpStatus.BAD_REQUEST, code, message, details);
  }
}
