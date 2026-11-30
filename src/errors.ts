export class ReleaseProofError extends Error {
  constructor(
    message: string,
    readonly code = 'OPERATION_FAILED',
    options?: ErrorOptions,
  ) {
    super(message, options)
    this.name = 'ReleaseProofError'
  }
}

export function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function string(value: unknown): value is string {
  return typeof value === 'string'
}

export function own(object: object, key: PropertyKey): boolean {
  return Object.hasOwn(object, key)
}
