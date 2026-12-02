import { PostyardApiError, PostyardConnectionError } from "@postyard-mail/sdk";

/** Documented in the README: scripts rely on these numbers. */
export const EXIT = {
  ok: 0,
  unexpected: 1,
  usage: 2,
  auth: 3,
  forbidden: 4,
  notFound: 5,
  rejected: 6,
  limited: 7,
  unavailable: 8,
  cancelled: 9,
} as const;

/** An error of the command line itself. */
export class CliError extends Error {
  readonly code: string;
  readonly exitCode: number;

  constructor(code: string, message: string, exitCode: number) {
    super(message);
    this.code = code;
    this.exitCode = exitCode;
  }
}

export const usageError = (message: string) => new CliError("usage", message, EXIT.usage);
export const cancelled = () => new CliError("cancelled", "cancelled", EXIT.cancelled);

/** What `--json` prints on stderr. The fields are always all there. */
export interface ErrorReport {
  code: string;
  message: string;
  status: number | null;
  request_id: string | null;
  retry_after: number | null;
  idempotency_key: string | null;
}

export function describe(error: unknown): { report: ErrorReport; exitCode: number } {
  const report: ErrorReport = {
    code: "unexpected",
    message: error instanceof Error ? error.message : String(error),
    status: null,
    request_id: null,
    retry_after: null,
    idempotency_key: null,
  };
  if (error instanceof CliError) return { report: { ...report, code: error.code }, exitCode: error.exitCode };
  if (error instanceof PostyardApiError) {
    return {
      report: {
        ...report,
        code: error.code,
        status: error.status,
        request_id: error.requestId,
        retry_after: error.retryAfter,
        idempotency_key: error.idempotencyKey ?? null,
      },
      exitCode: exitCodeFor(error.status),
    };
  }
  if (error instanceof PostyardConnectionError) {
    return {
      report: { ...report, code: "connection", idempotency_key: error.idempotencyKey ?? null },
      exitCode: EXIT.unavailable,
    };
  }
  return { report, exitCode: EXIT.unexpected };
}

function exitCodeFor(status: number): number {
  // A redirect, or a success without JSON: not the API's answer, so the outcome is not known.
  if (status < 400) return EXIT.unavailable;
  if (status === 401) return EXIT.auth;
  if (status === 402 || status === 403) return EXIT.forbidden;
  if (status === 404) return EXIT.notFound;
  if (status === 429) return EXIT.limited;
  return status >= 500 ? EXIT.unavailable : EXIT.rejected;
}
