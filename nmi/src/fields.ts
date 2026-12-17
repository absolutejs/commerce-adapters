import type {
  BillingAddress,
  NmiThreeDSData,
  NmiCustomerReference,
  NmiQueryAction,
  NmiQueryTransaction,
  NmiTransaction,
  NewCardChargeInput,
  NewCardValidationInput,
  SavedCardChargeInput,
} from "./types";
const CENTS_PER_DOLLAR = 100;
export const xmlValue = (xml: string, name: string) => {
  const match = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, "u").exec(xml);

  return match?.[1]?.trim() || undefined;
};

export const parseQueryTransaction = (xml: string): NmiQueryTransaction => {
  const lastFour = (name: string) =>
    xmlValue(xml, name)?.match(/(\d{4})$/u)?.[1];
  const token =
    xmlValue(xml, "network_token_used") === "Y"
      ? lastFour("network_token")
      : undefined;
  const actions = [...xml.matchAll(/<action>([\s\S]*?)<\/action>/gu)].map(
    ([, action]): NmiQueryAction => ({
      amountCents: Math.round(
        Math.abs(Number(xmlValue(action, "amount") ?? Number.NaN)) *
          CENTS_PER_DOLLAR,
      ),
      date: xmlValue(action, "date"),
      responseCode: xmlValue(action, "response_code"),
      responseText: xmlValue(action, "response_text"),
      success: xmlValue(action, "success") === "1",
      type: xmlValue(action, "action_type"),
    }),
  );

  return {
    actions,
    actionSuccess: actions.some((action) => action.success),
    cardLastFour: lastFour("cc_number"),
    ...(token ? { networkTokenLastFour: token } : {}),
    condition: xmlValue(xml, "condition"),
    orderId: xmlValue(xml, "order_id"),
    transactionId: xmlValue(xml, "transaction_id"),
  };
};

export type JsonObject = Record<string, unknown>;

type NmiV5TransactionResponse = {
  auth_code?: string;
  avs_response?: string;
  customer_vault_id?: string;
  cvv_response?: string;
  id?: string;
  object?: string;
  order_details?: { id?: string; order_id?: string };
  response?: string;
  response_code?: string;
  response_text?: string;
  transaction_id?: string;
};

export const isJsonObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const normalizeTransaction = (
  value: NmiV5TransactionResponse,
): NmiTransaction => ({
  authcode: value.auth_code ?? null,
  avsresponse: value.avs_response ?? null,
  customerVaultId:
    value.customer_vault_id ??
    (value.object === "customer" ? (value.id ?? null) : null),
  cvvresponse: value.cvv_response ?? null,
  orderid: value.order_details?.order_id ?? value.order_details?.id ?? null,
  response: value.response ?? null,
  responseCode: value.response_code ?? null,
  responseText: value.response_text ?? null,
  transactionId:
    value.transaction_id ??
    (value.object === "transaction" ? (value.id ?? null) : null),
});

export const parseCustomerReference = (
  value: unknown,
  fallbackCustomerVaultId: string,
): NmiCustomerReference | null => {
  if (!isJsonObject(value)) return null;

  return {
    customerVaultId:
      typeof value.id === "string" ? value.id : fallbackCustomerVaultId,
    transactionId:
      typeof value.transaction_id === "string"
        ? value.transaction_id
        : undefined,
  };
};

export const errorMessage = (body: unknown, statusCode: number) => {
  if (isJsonObject(body)) {
    if (typeof body.message === "string") return body.message;
    if (typeof body.response_text === "string") return body.response_text;
  }

  return `NMI ${statusCode}`;
};

// The gateway's address object takes first_name/last_name (same shape the
// invoicing API already uses); the form collects one "Name on card" string,
// split here on the last space so "Mary Jo Smith" → "Mary Jo" + "Smith".
const cardholderNameFields = (nameOnCard: string | undefined) => {
  const trimmed = nameOnCard?.trim();
  if (!trimmed) return {};
  if (!trimmed.includes(" ")) return { first_name: trimmed };
  const lastSpace = trimmed.lastIndexOf(" ");

  return {
    first_name: trimmed.slice(0, lastSpace),
    last_name: trimmed.slice(lastSpace + 1),
  };
};

const billingFields = (
  billing: BillingAddress | undefined,
  method: "recurring",
) =>
  billing
    ? {
        address1: billing.addressOne,
        address2: billing.addressTwo,
        city: billing.city,
        country: billing.country,
        method,
        state: billing.state,
        zip: billing.postal,
        ...cardholderNameFields(billing.nameOnCard),
      }
    : { method };

const threeDSFields = (threeDS: NmiThreeDSData | undefined) =>
  threeDS
    ? {
        cavv: threeDS.cavv,
        directory_server_id: threeDS.directoryServerId,
        status: threeDS.cardHolderAuth,
        three_ds_version: threeDS.threeDsVersion,
        xid: threeDS.xid ?? undefined,
      }
    : undefined;

/* Builders are exported so credential-on-file flags stay regression tested. */

export const newCardRequestFields = (input: NewCardChargeInput) => ({
  amount: input.amountCents / CENTS_PER_DOLLAR,
  billing_address: billingFields(input.billing, "recurring"),
  cardholder_auth: threeDSFields(input.threeDS),
  cit_mit: {
    initiated_by: "customer",
    stored_credential_indicator: "stored",
  },
  currency: "USD",
  customer_vault: {
    add_to_vault: true,
    id: input.customerVaultId,
  },
  order_details: {
    description: input.description ?? "subscription",
    id: input.externalId,
    ip_address: input.ipAddress,
  },
  payment_details: { payment_token: input.paymentToken },
});

export const newCardValidationRequestFields = (
  input: NewCardValidationInput,
) => ({
  billing_address: billingFields(input.billing, "recurring"),
  cardholder_auth: threeDSFields(input.threeDS),
  cit_mit: {
    initiated_by: "customer",
    stored_credential_indicator: "stored",
  },
  customer_vault: { add_to_vault: true, id: input.customerVaultId },
  order_details: {
    description: input.description ?? "payment method validation",
    id: input.externalId,
    ip_address: input.ipAddress,
  },
  payment_details: { payment_token: input.paymentToken },
});

export const savedCardRequestFields = (input: SavedCardChargeInput) => ({
  amount: input.amountCents / CENTS_PER_DOLLAR,
  billing_address: billingFields(input.billing, "recurring"),
  cit_mit: {
    initial_transaction_id: input.initialTransactionId,
    initiated_by: "merchant",
    stored_credential_indicator: "used",
  },
  currency: "USD",
  // The v5 sale API addresses a stored card through the same customer_vault
  // object the vaulting sale uses (id only, no add_to_vault). It rejects
  // customer_vault_id / customer_id inside payment_details and at the top
  // level as unexpected parameters.
  customer_vault: { id: input.customerVaultId },
  order_details: {
    description: input.description ?? "subscription renewal",
    id: input.externalId,
  },
});

export const customerInitiatedSavedCardRequestFields = (
  input: SavedCardChargeInput,
) => ({
  ...savedCardRequestFields(input),
  cit_mit: {
    initial_transaction_id: input.initialTransactionId,
    initiated_by: "customer",
    stored_credential_indicator: "used",
  },
  order_details: {
    description: input.description ?? "customer-authorized payment",
    id: input.externalId,
  },
});

export const transactionApproved = (transaction: NmiTransaction) =>
  transaction.response === "1";
