import type {EvaPlayerErrorCode} from './types'

export interface EvaErrorOptions {
  readonly src?: string
  readonly cause?: unknown
}

export class EvaError extends Error {
  readonly name = 'EvaError' as const
  readonly code: EvaPlayerErrorCode
  readonly src?: string
  readonly cause?: unknown
  constructor(code: EvaPlayerErrorCode, message: string, options?: EvaErrorOptions) {
    super(message)
    Object.setPrototypeOf(this, new.target.prototype)
    this.code = code
    if (options?.src !== undefined) this.src = options.src
    if (options?.cause !== undefined) this.cause = options.cause
  }
}

export const isEvaError = (value: unknown): value is EvaError => value instanceof EvaError

export const toEvaError = (error: unknown, code: EvaPlayerErrorCode, src?: string): EvaError =>
  error instanceof EvaError
    ? error
    : new EvaError(code, error instanceof Error ? error.message : String(error), {src, cause: error})
