import type { CommerceFailureKind } from "@absolutejs/commerce";

/** What Resend's answer means, as `@absolutejs/commerce/health` reads it. */
const BY_CODE: Record<string, CommerceFailureKind> = {
  application_error: "down",
  concurrent_idempotent_requests: "busy",
  daily_quota_exceeded: "allowance",
  internal_server_error: "down",
  invalid_access: "credentials",
  invalid_api_key: "credentials",
  invalid_attachment: "rejected",
  invalid_from_address: "rejected",
  invalid_idempotency_key: "rejected",
  invalid_idempotent_request: "rejected",
  invalid_parameter: "rejected",
  invalid_region: "rejected",
  method_not_allowed: "rejected",
  missing_api_key: "credentials",
  missing_required_field: "rejected",
  monthly_quota_exceeded: "allowance",
  not_found: "rejected",
  rate_limit_exceeded: "busy",
  restricted_api_key: "credentials",
  security_error: "credentials",
  validation_error: "rejected",
};

const forStatus = (status: number | undefined): CommerceFailureKind => {
  if (status === undefined) return "down";
  if (status === 401 || status === 403) return "credentials";
  if (status === 429) return "busy";
  if (status >= 500) return "down";
  return "rejected";
};

type ResendErrorFacts = {
  message?: string;
  name?: string;
  statusCode?: number | null;
};

/** A failed Resend call: its code and status, and what it means. */
export class ResendSendError extends Error {
  readonly code: string | undefined;
  readonly commerceFailure: CommerceFailureKind;
  readonly status: number | undefined;
  constructor(
    message: string,
    facts: { code?: string; failure: CommerceFailureKind; status?: number },
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "ResendSendError";
    this.code = facts.code;
    this.commerceFailure = facts.failure;
    this.status = facts.status;
  }
}

/** Turn Resend's `{ error }` answer (or a thrown error) into a
 *  `ResendSendError`. Resend answers a network failure with
 *  `application_error` and no status, which is an outage. */
export const resendFailure = (error: unknown) => {
  if (error instanceof ResendSendError) return error;
  const facts: ResendErrorFacts =
    error !== null && typeof error === "object" ? error : {};
  // Resend's answers name their code; a thrown Error's name is only a class.
  const code =
    typeof facts.name === "string" && !(error instanceof Error)
      ? facts.name
      : undefined;
  const status =
    typeof facts.statusCode === "number" ? facts.statusCode : undefined;
  const failure = (code ? BY_CODE[code] : undefined) ?? forStatus(status);
  const said =
    typeof facts.message === "string" && facts.message
      ? facts.message
      : error instanceof Error
        ? error.message
        : "no reason given";
  if (error instanceof Error && status === undefined)
    return new ResendSendError(
      `Resend could not be reached: ${said}`,
      { failure: "down" },
      { cause: error },
    );
  return new ResendSendError(
    `Resend refused the email${status ? ` (${status}${code ? ` ${code}` : ""})` : code ? ` (${code})` : ""}: ${said}`,
    { code, failure, status },
    { cause: error },
  );
};
