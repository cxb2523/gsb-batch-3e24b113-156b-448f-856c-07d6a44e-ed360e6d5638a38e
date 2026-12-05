/**
 * Recognizable error raised when a child process / media operation is stopped
 * through an {@link AbortSignal}.
 *
 * Callers can distinguish cancellation from ordinary failures without
 * matching localized or version-specific message strings:
 *
 * ```ts
 * try {
 *   await compressMedia(params, { signal });
 * } catch (err) {
 *   if (err instanceof OperationCancelledError || err?.code === "OPERATION_CANCELLED") {
 *     // caller stopped the job: no output artifact should be trusted
 *   }
 * }
 * ```
 */
export class OperationCancelledError extends Error {
  readonly name = "OperationCancelledError";
  readonly code = "OPERATION_CANCELLED";

  constructor(message = "FFmpeg operation was cancelled by client.") {
    super(message);
    Object.setPrototypeOf(this, OperationCancelledError.prototype);
  }
}

/**
 * Returns true when `err` represents an AbortSignal-driven cancellation,
 * including errors that cross module/realm boundaries or carry the standard
 * `AbortError` name/code.
 */
export function isOperationCancelledError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (err instanceof OperationCancelledError) return true;
  if (err && typeof err === "object") {
    const e = err as { name?: string; code?: string };
    if (e.name === "OperationCancelledError" || e.name === "AbortError") return true;
    if (e.code === "OPERATION_CANCELLED" || e.code === "ABORT_ERR") return true;
  }
  if (err instanceof Error && /cancelled|aborted/i.test(err.message)) return true;
  return false;
}
