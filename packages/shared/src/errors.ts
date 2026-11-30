export class AppError extends Error {
  constructor(
    message: string,
    public statusCode: number,
    public code: string,
    public details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export class NotFoundError extends AppError {
  constructor(resource: string, id: string) {
    super(`${resource} '${id}' not found`, 404, 'NOT_FOUND', { resource, id });
    this.name = 'NotFoundError';
  }
}

export class ConflictError extends AppError {
  constructor(message: string) {
    super(message, 409, 'CONFLICT');
    this.name = 'ConflictError';
  }
}

export class UnauthorizedError extends AppError {
  constructor(message = 'Unauthorized') {
    super(message, 401, 'UNAUTHORIZED');
    this.name = 'UnauthorizedError';
  }
}

export class ForbiddenError extends AppError {
  constructor(message = 'Forbidden') {
    super(message, 403, 'FORBIDDEN');
    this.name = 'ForbiddenError';
  }
}

export class ValidationError extends AppError {
  constructor(message: string, details?: Record<string, unknown>) {
    super(message, 400, 'VALIDATION_ERROR', details);
    this.name = 'ValidationError';
  }
}

export class InsufficientCreditsError extends AppError {
  constructor(balance: number, required: number) {
    super(
      `Insufficient credits. Current balance: ${balance}, required: ${required}.`,
      402,
      'INSUFFICIENT_CREDITS',
      { balance, required },
    );
    this.name = 'InsufficientCreditsError';
  }
}

export class ProviderError extends AppError {
  constructor(provider: string, message: string, statusCode = 502) {
    super(`Provider error (${provider}): ${message}`, statusCode, 'PROVIDER_ERROR', { provider });
    this.name = 'ProviderError';
  }
}
