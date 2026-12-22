import type { CommerceFailureKind } from "@absolutejs/commerce";
import {readSettlementReport} from "./settlement";
import type {
  NmiCustomerReference,
  NmiQueryTransaction,
  NmiTransaction,
  NewCardChargeInput,
  NewCardValidationInput,
  SavedCardChargeInput,
  RefundInput,
  NmiError,
  Result,
} from "./types";
import {
  xmlValue,
  type JsonObject,
  isJsonObject,
  errorMessage,
  normalizeTransaction,
  parseCustomerReference,
  parseQueryTransaction,
  newCardRequestFields,
  newCardValidationRequestFields,
  savedCardRequestFields,
  customerInitiatedSavedCardRequestFields,
  transactionApproved,
} from "./fields";
import { invoiceTransport } from "./invoices";

const HTTP_NOT_FOUND = 404;
const HTTP_BAD_GATEWAY = 502;
const PAYMENT_REQUEST_TIMEOUT_MS = 30000;
const QUERY_REQUEST_TIMEOUT_MS = 15000;
const CENTS_PER_DOLLAR = 100;

export type NmiFeature =
  | "query"
  | "sale"
  | "vault"
  | "validation"
  | "refund"
  | "void"
  | "threeDS"
  | "invoices"
  | "classicInvoiceUpdate"
  | "products";
export type NmiProfile = {
  readonly gatewayBase: string;
  readonly features: readonly NmiFeature[];
};
export const fortPointProfile = {
  gatewayBase: "https://secure.fppgateway.com",
  features: [
    "query",
    "sale",
    "vault",
    "validation",
    "refund",
    "void",
    "threeDS",
    "invoices",
    "classicInvoiceUpdate",
    "products",
  ],
} as const satisfies NmiProfile;
export type NmiConfig = {
  profile: NmiProfile;
  apiKey?: string;
  queryKey?: string;
  mutationsDisabled?: () => boolean;
  fetchImpl?: (
    input: RequestInfo | URL,
    init?: RequestInit,
  ) => Promise<Response>;
};

const CREDENTIAL_WORDS =
  /authentication failed|invalid (?:security|api) key|security key is not configured|api key is required|unauthori[sz]ed/iu;

/** What an NMI failure means. Statuses stay as the gateway's recovery reads
 *  them (an NMI refusal inside a 200 is kept as 502, "reconcile"); this says
 *  whether it was a refused key, an outage or an unreadable answer. */
export const nmiFailureFor = (error: NmiError): CommerceFailureKind => {
  if (CREDENTIAL_WORDS.test(error.message)) return "credentials";
  if (error.status === 0)
    return /timed? ?out|TimeoutError|aborted/iu.test(error.message)
      ? "timeout"
      : "down";
  if (error.status === 401 || error.status === 403) return "credentials";
  if (error.status === 429) return "busy";
  if (/invalid (?:JSON )?response|multiple transactions/iu.test(error.message))
    return "invalid";
  if (error.status === 408 || error.status === 504) return "timeout";
  if (error.status >= 500) return "down";
  return "rejected";
};

const withMeaning = <T,>(result: Result<T>): Result<T> => {
  if (result.error && result.error.commerceFailure === undefined)
    result.error.commerceFailure = nmiFailureFor(result.error);
  return result;
};

/** A settlement that couldn't be read, thrown so commerce records why. */
export class NmiRequestError extends Error {
  readonly commerceFailure: CommerceFailureKind;
  readonly status: number;
  constructor(error: NmiError) {
    super(error.message);
    this.name = "NmiRequestError";
    this.commerceFailure = error.commerceFailure ?? nmiFailureFor(error);
    this.status = error.status;
  }
}

const failure = (message: string, status: number): { data: null; error: NmiError } =>
  ({ data: null, error: { message, status } }) as const;

export const createNmiPayment = (config: NmiConfig) => {
  const url = new URL(config.profile.gatewayBase);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  )
    throw new Error("NMI requires an HTTPS gateway origin");
  const origin = url.origin;
  const { apiKey, queryKey } = config;
  const features = new Set(config.profile.features);
  const enabled = (feature: NmiFeature) => features.has(feature);
  const send = (input: string | URL, init: RequestInit) =>
    (config.fetchImpl ?? fetch)(input, { ...init, redirect: "error" });
  const fetchReport = async (
    filter: { orderId: string } | { transactionId: string },
  ): Promise<Result<string>> => withMeaning(await fetchReportRaw(filter));
  const fetchReportRaw = async (
    filter: { orderId: string } | { transactionId: string },
  ): Promise<Result<string>> => {
    const reference =
      "orderId" in filter ? filter.orderId : filter.transactionId;
    if (!reference?.trim()) return failure("Missing report reference", 400);
    if (!enabled("query") || !queryKey) {
      return {
        data: null,
        error: {
          message: "NMI Query API security key is not configured",
          status: 503,
        },
      };
    }
    let response: Response;
    try {
      response = await send(`${origin}/api/query.php`, {
        body: new URLSearchParams({
          ...(filter && "orderId" in filter
            ? { order_id: filter.orderId }
            : { transaction_id: filter.transactionId }),
          security_key: queryKey,
        }),
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        method: "POST",
        signal: AbortSignal.timeout(QUERY_REQUEST_TIMEOUT_MS),
      });
    } catch (cause) {
      return {
        data: null,
        error: {
          message: cause instanceof Error ? cause.message : "Network error",
          status: 0,
        },
      };
    }
    const xml = await response.text().catch(() => null);
    if (!xml)
      return failure(
        "Missing NMI report. Reconcile before retrying.",
        HTTP_BAD_GATEWAY,
      );
    if (
      !response.ok ||
      xmlValue(xml, "error") ||
      xmlValue(xml, "error_response") ||
      /<!DOCTYPE|<!ENTITY/iu.test(xml)
    ) {
      return {
        data: null,
        error: {
          message: xmlValue(xml, "error") ?? `NMI Query API ${response.status}`,
          // An HTTP 404 means the query endpoint failed, not that a sale is absent.
          // Only a valid empty report below may authorize reservation recovery.
          status:
            response.ok || response.status === HTTP_NOT_FOUND
              ? HTTP_BAD_GATEWAY
              : response.status,
        },
      };
    }
    // Do not combine one transaction's identity with another's successful action.
    if ([...xml.matchAll(/<transaction(?:\s[^>]*)?>/gu)].length > 1) {
      return {
        data: null,
        error: {
          message:
            "NMI Query API returned multiple transactions for this reference",
          status: HTTP_BAD_GATEWAY,
        },
      };
    }
    return {data:xml,error:null}
  }
  const queryTransactionBy=async(filter:{orderId:string}|{transactionId:string}):Promise<Result<NmiQueryTransaction>>=>{
    const report=await fetchReport(filter)
    if(report.error)return report
    const xml=report.data
    const transaction = parseQueryTransaction(xml);
    if (!transaction.transactionId) {
      const emptyReport =
        /^(?:<\?xml[^>]*\?>\s*)?<nm_response\s*(?:\/>|>\s*<\/nm_response>)$/u.test(
          xml.trim(),
        );

      return {
        data: null,
        error: {
          message: emptyReport
            ? "NMI Query API did not return a transaction"
            : "NMI Query API returned an invalid transaction report",
          status: emptyReport ? HTTP_NOT_FOUND : HTTP_BAD_GATEWAY,
        },
      };
    }

    if (
      ("transactionId" in filter &&
        transaction.transactionId !== filter.transactionId) ||
      ("orderId" in filter && transaction.orderId !== filter.orderId)
    )
      return failure(
        "NMI returned a different transaction reference",
        HTTP_BAD_GATEWAY,
      );
    return { data: transaction, error: null };
  };

  const queryTransaction = (transactionId: string) =>
    queryTransactionBy({ transactionId });

  const queryTransactionByOrderId = (orderId: string) =>
    queryTransactionBy({ orderId });

  const request = async (
    path: string,
    body: JsonObject,
    method = "POST",
  ): Promise<Result<NmiTransaction>> =>
    withMeaning(await requestRaw(path, body, method));
  const requestRaw = async (
    path: string,
    body: JsonObject,
    method = "POST",
  ): Promise<Result<NmiTransaction>> => {
    if (
      body.amount !== undefined &&
      (typeof body.amount !== "number" ||
        !Number.isFinite(body.amount) ||
        body.amount <= 0)
    )
      return failure("Invalid payment amount", 400);
    const feature = path.endsWith("/refund")
      ? "refund"
      : path.endsWith("/void")
        ? "void"
        : path.endsWith("/validate")
          ? "validation"
          : "sale";
    if (
      !enabled(feature) ||
      (body.customer_vault && !enabled("vault")) ||
      (body.cardholder_auth && !enabled("threeDS"))
    )
      return failure("Unsupported NMI operation", 501);
    if (config.mutationsDisabled?.()) {
      return {
        data: null,
        error: {
          message: "Payment mutations are disabled during prerender",
          status: 503,
        },
      };
    }
    const securityKey = apiKey;
    if (!securityKey) {
      return {
        data: null,
        error: {
          message: "NMI API security key is not configured",
          status: 503,
        },
      };
    }
    let response: Response;
    try {
      response = await send(`${origin}/api/v5${path}`, {
        body: JSON.stringify(body),
        headers: {
          Authorization: securityKey,
          "Content-Type": "application/json",
        },
        method,
        signal: AbortSignal.timeout(PAYMENT_REQUEST_TIMEOUT_MS),
      });
    } catch (cause) {
      return {
        data: null,
        error: {
          message: cause instanceof Error ? cause.message : "Network error",
          status: 0,
        },
      };
    }
    const text = await response.text().catch(() => null);
    if (text === null)
      return failure(
        "NMI response interrupted. Reconcile before retrying.",
        502,
      );
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
    if (!response.ok) {
      return {
        data: null,
        error: {
          body: parsed,
          endpoint: path,
          message: errorMessage(parsed, response.status),
          status: response.status,
        },
      };
    }
    if (!isJsonObject(parsed)) {
      return {
        data: null,
        error: {
          body: parsed,
          message: "NMI returned an invalid JSON response",
          status: HTTP_BAD_GATEWAY,
        },
      };
    }
    const transaction = normalizeTransaction(parsed);
    if (!transaction.response) {
      return {
        data: null,
        error: {
          body: parsed,
          message: "NMI returned an invalid response",
          status: HTTP_BAD_GATEWAY,
        },
      };
    }

    return { data: transaction, error: null };
  };

  const queryCustomer = async (
    customerVaultId: string,
  ): Promise<Result<NmiCustomerReference>> =>
    withMeaning(await queryCustomerRaw(customerVaultId));
  const queryCustomerRaw = async (
    customerVaultId: string,
  ): Promise<Result<NmiCustomerReference>> => {
    if (!enabled("vault")) return failure("NMI vault access disabled", 501);
    if (!customerVaultId || /^\.{1,2}$/u.test(customerVaultId))
      return failure("Invalid vault ID", 400);
    const securityKey = apiKey;
    if (!securityKey) {
      return {
        data: null,
        error: {
          message: "NMI API security key is not configured",
          status: 503,
        },
      };
    }
    let response: Response;
    try {
      response = await send(
        `${origin}/api/v5/customers/${encodeURIComponent(customerVaultId)}`,
        {
          headers: { Authorization: securityKey },
          signal: AbortSignal.timeout(PAYMENT_REQUEST_TIMEOUT_MS),
        },
      );
    } catch (cause) {
      return {
        data: null,
        error: {
          message: cause instanceof Error ? cause.message : "Network error",
          status: 0,
        },
      };
    }
    const body: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      return {
        data: null,
        error: {
          body,
          message: errorMessage(body, response.status),
          status: response.status,
        },
      };
    }
    const customer = parseCustomerReference(body, customerVaultId);
    if (!customer) {
      return {
        data: null,
        error: {
          body,
          message: "NMI returned an invalid customer response",
          status: HTTP_BAD_GATEWAY,
        },
      };
    }

    return { data: customer, error: null };
  };

  const validAmount = (cents: number) =>
    Number.isSafeInteger(cents) && cents > 0;
  const invalidAmount = () =>
    Promise.resolve(
      failure("Expected a positive integer amount in cents", 400),
    );
  const invalidPaymentId = () =>
    Promise.resolve(failure("Invalid transaction ID", 400));
  const validId = (value: string) =>
    Boolean(value?.trim()) && !/^\.{1,2}$/u.test(value);
  const chargeNewCard = (input: NewCardChargeInput) =>
    !validAmount(input.amountCents)
      ? invalidAmount()
      : request("/payments/sale", newCardRequestFields(input));

  const validateNewCard = async (input: NewCardValidationInput) => {
    const result = await request(
      "/payments/validate",
      newCardValidationRequestFields(input),
      "POST",
    );
    if (
      !result.error &&
      transactionApproved(result.data) &&
      (!result.data.transactionId ||
        result.data.customerVaultId !== input.customerVaultId ||
        result.data.orderid !== input.externalId)
    ) {
      return {
        data: null,
        error: {
          endpoint: "/payments/validate",
          message:
            "NMI did not confirm the expected card validation; reconciliation is required",
          status: HTTP_BAD_GATEWAY,
        },
      };
    }

    return result;
  };

  const chargeSavedCard = (input: SavedCardChargeInput) =>
    !validAmount(input.amountCents)
      ? invalidAmount()
      : request("/payments/sale", savedCardRequestFields(input));

  const chargeSavedCardCustomerInitiated = (input: SavedCardChargeInput) =>
    !validAmount(input.amountCents)
      ? invalidAmount()
      : request(
          "/payments/sale",
          customerInitiatedSavedCardRequestFields(input),
        );

  const refundTransaction = (input: RefundInput) =>
    !validId(input.transactionId)
      ? invalidPaymentId()
      : input.amountCents !== undefined && !validAmount(input.amountCents)
        ? invalidAmount()
        : request(
            `/payments/${encodeURIComponent(input.transactionId)}/refund`,
            {
              amount:
                input.amountCents === undefined
                  ? undefined
                  : input.amountCents / CENTS_PER_DOLLAR,
            },
          );

  const voidTransaction = (transactionId: string) =>
    !validId(transactionId)
      ? invalidPaymentId()
      : request(`/payments/${encodeURIComponent(transactionId)}/void`, {});

  return {
    async readSettlement(reference:string){
      const report=await fetchReport({transactionId:reference})
      // Thrown, not answered: commerce treats it as "unavailable" all the
      // same, and records why (a refused query key, an outage).
      if(report.error)throw new NmiRequestError(report.error)
      return readSettlementReport(report.data,reference)
    },
    queryTransaction,
    queryTransactionByOrderId,
    queryCustomer,
    chargeNewCard,
    validateNewCard,
    chargeSavedCard,
    chargeSavedCardCustomerInitiated,
    refundTransaction,
    voidTransaction,
    ...invoiceTransport({
      apiKey,
      queryKey,
      origin,
      enabled,
      send,
      mutationsDisabled: config.mutationsDisabled,
    }),
  };
};
