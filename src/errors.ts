export class RunnerError extends Error {
  constructor(
    message: string,
    readonly definitive = false,
    readonly retryAfterMs?: number,
  ) {
    super(message);
  }
}
