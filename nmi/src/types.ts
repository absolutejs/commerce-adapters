import type { CommerceFailureKind } from "@absolutejs/commerce";

export type NmiError = {
  body?: unknown;
  /** What the failure means, as `@absolutejs/commerce/health` reads it. */
  commerceFailure?: CommerceFailureKind;
  endpoint?: string;
  message: string;
  status: number;
};

export type NmiQueryAction = {
  amountCents: number;
  date?: string;
  responseCode?: string;
  responseText?: string;
  success: boolean;
  type?: string;
};
export type NmiScheduleInterval = "day" | "week" | "month" | "year";

export type NmiThreeDSData = {
  cardHolderAuth: "attempted" | "verified";
  cavv: string;
  directoryServerId: string;
  eci: string;
  threeDsVersion: string;
  xid?: string | null;
};

export type NmiAcuCard = {
  billing_id?: string;
  cc_exp?: string;
  cc_number?: string;
  customer_vault_id?: string;
};

/** v5 JSON Payment/Customer API response normalized into application fields. */
export type NmiTransaction = {
  authcode: string | null;
  avsresponse: string | null;
  customerVaultId: string | null;
  cvvresponse: string | null;
  orderid: string | null;
  response: string | null;
  responseCode: string | null;
  responseText: string | null;
  transactionId: string | null;
};

export type NmiWebhookBody = {
  event_body?: {
    action?: {
      amount?: string;
      response_code?: string;
      response_text?: string;
      success?: string;
    };
    chargebacks?: {
      amount?: string;
      cc_number?: string;
      customer_name?: string;
      date?: string;
      id?: string;
      reason?: string;
    }[];
    condition?: string;
    currency?: string;
    order_id?: string;
    requested_amount?: string;
    transaction_id?: string;
    transaction_ids?: string[];
    vault_updated_cards?: NmiAcuCard[];
    vault_updated_expiration_dates?: NmiAcuCard[];
    vault_updates?: NmiAcuCard[];
    [key: string]: unknown;
  };
  event_id?: string;
  event_type?: string;
};
export type BillingAddress = {
  addressOne: string;
  addressTwo?: string;
  city: string;
  state: string;
  postal: string;
  country: string;
  nameOnCard?: string;
};

export type Result<T> =
  | { data: T; error: null }
  | { data: null; error: NmiError };

export type NewCardChargeInput = {
  amountCents: number;
  billing?: BillingAddress;
  customerVaultId: string;
  description?: string;
  externalId: string;
  ipAddress?: string;
  paymentToken: string;
  threeDS?: NmiThreeDSData;
};
export type NewCardValidationInput = Omit<NewCardChargeInput, "amountCents">;

export type SavedCardChargeInput = {
  amountCents: number;
  billing?: BillingAddress;
  customerVaultId: string;
  description?: string;
  externalId: string;
  initialTransactionId: string;
};

export type RefundInput = {
  amountCents?: number;
  transactionId: string;
};

export type NmiQueryTransaction = {
  actions: NmiQueryAction[];
  actionSuccess?: boolean;
  cardLastFour?: string;
  networkTokenLastFour?: string;
  condition?: string;
  orderId?: string;
  transactionId?: string;
};

export type NmiCustomerReference = {
  customerVaultId: string;
  transactionId?: string;
};

export type InvoiceAddress = InvoiceContactAddress & {
  drivers_license_dob?: string;
  drivers_license_number?: string;
  drivers_license_state?: string;
  method?: "initial_recurring" | "installment" | "recurring";
  number?: number;
  total?: number;
};

export type InvoiceLineItem = {
  product_id?: number;
  alternate_tax_id?: string;
  commodity_code?: string;
  description?: string;
  discount_amount?: number;
  discount_rate?: number;
  product_code?: string;
  quantity?: number;
  tax_amount?: number;
  tax_rate?: number;
  tax_type?: string;
  total_amount?: number;
  unit_cost?: number;
  unit_of_measure?: string;
};

export type InvoiceWriteInput = {
  amount?: number;
  billing_address?: InvoiceAddress;
  currency?: string;
  merchant_defined_fields?: Record<string, string>;
  order_details?: InvoiceOrderDetails;
  payment_methods_allowed?: ("cc" | "ck" | "cs")[];
  payment_terms?: string;
  processor_id?: string;
  shipping_address?: InvoiceShippingAddress;
  subtotal?: number;
};

export type NmiInvoice = Omit<InvoiceWriteInput, "amount" | "subtotal"> & {
  amount?: number | string;
  created_date?: string | null;
  id: number;
  status?: "closed" | "draft" | "open" | "overdue" | "paid" | "partially_paid";
  subtotal?: number | string;
  updated_date?: string | null;
};

export type InvoiceListFilters = {
  cursor?: number | string;
  customer_id?: string;
  date_from?: string;
  date_to?: string;
  per_page?: number;
  status?: "closed" | "draft" | "open" | "overdue" | "paid";
};

export type NmiProduct = {
  id?: number | string;
  product_category?: string;
  product_commodity_code?: string;
  product_cost: number;
  product_currency: string;
  product_description: string;
  product_discount_amount?: number;
  product_sku: string;
  product_tax_amount?: number;
  product_unit_of_measure?: string;
};

export type InvoiceProviderReceipt = {
  requestId: string | null;
  status: number;
  receivedAt: string;
};

export type InvoiceContactAddress = {
  address1?: string;
  address2?: string;
  cell_phone?: string;
  city?: string;
  company?: string;
  country?: string;
  email?: string;
  fax?: string;
  first_name?: string;
  last_name?: string;
  phone?: string;
  state?: string;
  website?: string;
  zip?: string;
};

export type InvoiceOrderDetails = {
  alternate_tax_amount?: number;
  alternate_tax_id?: string;
  customer_id?: string;
  customer_tax_id?: string;
  customer_vat_registration?: string;
  discount_amount?: number;
  duty_amount?: number;
  id?: string;
  line_items?: InvoiceLineItem[];
  merchant_vat_registration?: string;
  national_tax_amount?: number;
  order_date?: string;
  order_description?: string;
  order_id?: string;
  po_number?: string;
  ship_from_postal_code?: string;
  shipping?: number;
  shipping_postal_code?: string;
  summary_commodity_code?: string;
  tax?: number;
  template_id?: string;
  vat_invoice_reference_number?: string;
  vat_tax_amount?: number;
  vat_tax_rate?: number;
};

export type InvoiceShippingAddress = InvoiceContactAddress & {
  carrier?: "dhl" | "fedex" | "ups" | "usps";
};
