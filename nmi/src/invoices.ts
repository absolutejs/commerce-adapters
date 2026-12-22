import { DOMParser } from "@xmldom/xmldom";
import type { InvoiceLineItem, InvoiceWriteInput } from "./types";
import type { NmiConfig, NmiFeature } from "./client";
const TIMEOUT_MS = 30_000;
/** Classic invoice updates accept the persisted product_id_N used by the
 * merchant editor. Without it the gateway appends instead of replacing. */
export const classicInvoiceUpdateBody = (
  id: number,
  input: InvoiceWriteInput,
  removed: InvoiceLineItem[] = [],
) => {
  const body = new URLSearchParams({
    invoice_id: String(id),
    invoicing: "update_invoice",
  });
  if (input.amount !== undefined) body.set("amount", String(input.amount));
  if (input.payment_terms !== undefined)
    body.set("payment_terms", input.payment_terms);
  if (input.payment_methods_allowed)
    body.set(
      "payment_methods_allowed",
      input.payment_methods_allowed.join(","),
    );
  input.order_details?.line_items?.forEach((line, index) => {
    const suffix = index + 1;
    if (line.product_id !== undefined)
      body.set(`product_id_${suffix}`, String(line.product_id));
    for (const [key, value] of Object.entries(line))
      if (key !== "product_id" && value !== undefined)
        body.set(`item_${key}_${suffix}`, String(value));
  });

  removed.forEach((line, index) => {
    const suffix = (input.order_details?.line_items?.length ?? 0) + index + 1;
    if (line.product_id === undefined)
      throw new Error("Cannot remove an unidentified invoice item");
    body.set(`product_id_${suffix}`, String(line.product_id));
    body.set(`product_quantity_${suffix}`, "0");
    body.set(`product_sku_${suffix}`, line.product_code ?? "");
    body.set(`product_description_${suffix}`, line.description ?? "");
    body.set(`product_amount_${suffix}`, String(line.unit_cost ?? 0));
    body.set(`product_total_amount_${suffix}`, String(line.total_amount ?? 0));
  });

  return body;
};
const REPORT_TIMEOUT_MS = 15_000;
const textFields = [
  "alternate_tax_id",
  "commodity_code",
  "description",
  "product_code",
  "tax_type",
  "unit_of_measure",
] as const;
const numberFields = [
  "discount_amount",
  "discount_rate",
  "quantity",
  "tax_amount",
  "tax_rate",
  "total_amount",
  "unit_cost",
] as const;

/** v5 invoice reads omit saved products. The Query API is the authoritative
 * read source for those products; never substitute locally submitted values. */
export const parseInvoiceReport = (xml: string, invoiceId: number) => {
  if (/<!DOCTYPE|<!ENTITY/iu.test(xml))
    throw new Error("Unsupported invoice report declaration");
  const document = new DOMParser({
    onError: () => {
      throw new Error("Malformed invoice report");
    },
  }).parseFromString(xml, "text/xml");
  if (document.documentElement?.tagName !== "nm_response")
    throw new Error("Invalid invoice report");
  const records = Array.from(document.getElementsByTagName("invoice"));
  const invoice = records.find(
    (record) =>
      record.getElementsByTagName("invoice_id")[0]?.textContent ===
      String(invoiceId),
  );
  if (!invoice || records.length !== 1)
    throw new Error("Invoice report identity mismatch");
  const amountText = invoice.getElementsByTagName("amount")[0]?.textContent;
  if (!amountText?.trim() || !Number.isFinite(Number(amountText)))
    throw new Error("Invalid invoice report amount");
  const lines = Array.from(invoice.getElementsByTagName("product")).map(
    (product) => {
      const line: InvoiceLineItem = {};
      const identity = product
        .getElementsByTagName("product_id")[0]
        ?.textContent?.trim();
      if (
        !identity ||
        !Number.isSafeInteger(Number(identity)) ||
        Number(identity) <= 0
      )
        throw new Error("Invalid invoice product identity");
      line.product_id = Number(identity);
      for (const field of textFields) {
        const value = product
          .getElementsByTagName(field)[0]
          ?.textContent?.trim();
        if (value) line[field] = value;
      }
      for (const field of numberFields) {
        const value = product
          .getElementsByTagName(field)[0]
          ?.textContent?.trim();
        if (!value) continue;
        if (!Number.isFinite(Number(value)) || Number(value) < 0)
          throw new Error("Invalid invoice report line amount");
        line[field] = Number(value);
      }

      return line;
    },
  );

  if (new Set(lines.map((line) => line.product_id)).size !== lines.length)
    throw new Error("Duplicate invoice product identity");

  return { amount: Number(amountText), lines };
};

const addQuery = (
  url: URL,
  query: Record<string, number | string | undefined>,
) => {
  for (const [name, value] of Object.entries(query)) {
    if (value === undefined || value === "") continue;
    url.searchParams.set(name, String(value));
  }
};

type Transport = Pick<
  NmiConfig,
  "apiKey" | "queryKey" | "mutationsDisabled"
> & {
  origin: string;
  enabled: (feature: NmiFeature) => boolean;
  send: (input: string | URL, init: RequestInit) => Promise<Response>;
};
export const invoiceTransport = ({
  apiKey,
  queryKey,
  origin,
  enabled,
  send,
  mutationsDisabled,
}: Transport) => {
  const requireApi = () => {
    if (!apiKey) throw new Error("NMI API key is required");
    return apiKey;
  };
  const checkWrite = () => {
    if (mutationsDisabled?.()) throw new Error("Invoice mutations disabled");
  };
  const invoiceRequest = (
    resourcePath: string,
    options: {
      method?: "GET" | "POST" | "DELETE" | "PUT";
      body?: InvoiceWriteInput;
      query?: Record<string, string | number | undefined>;
      idempotencyKey?: string;
    } = {},
  ) => {
    if (
      resourcePath === "/products"
        ? !enabled("products") || (options.method ?? "GET") !== "GET"
        : !enabled("invoices") ||
          !/^\/invoices(?:\/\d+(?:\/send)?)?$/u.test(resourcePath)
    )
      throw new Error("Unsupported NMI invoice resource");
    if ((options.method ?? "GET") !== "GET") checkWrite();
    const url = new URL(`${origin}/api/v5${resourcePath}`);
    addQuery(url, options.query ?? {});
    const headers: Record<string, string> = {
      Accept: "application/json",
      Authorization: requireApi(),
    };
    if (options.body) headers["Content-Type"] = "application/json";
    if (options.idempotencyKey) {
      headers["Idempotency-Key"] = options.idempotencyKey;
    }

    return send(url, {
      body: options.body ? JSON.stringify(options.body) : undefined,
      headers,
      method: options.method ?? "GET",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  };
  const sendClassicInvoiceUpdate = async (
    id: number,
    input: InvoiceWriteInput,
    removed: InvoiceLineItem[] = [],
  ) => {
    if (!enabled("invoices") || !enabled("classicInvoiceUpdate"))
      throw new Error("NMI Classic invoice updates disabled");
    checkWrite();
    const body = classicInvoiceUpdateBody(id, input, removed);
    body.set("security_key", requireApi());
    const response = await send(`${origin}/api/transact.php`, {
      body,
      method: "POST",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const data = new URLSearchParams(await response.text());
    if (
      !response.ok ||
      data.get("response") !== "1" ||
      data.get("invoice_id") !== String(id)
    )
      throw new Error(
        "NMI did not confirm the invoice update. Reload the invoice to check its saved state before retrying. No email was requested.",
      );

    return {
      receivedAt: new Date().toISOString(),
      requestId: response.headers.get("x-request-id"),
      status: response.status,
    };
  };
  const readInvoiceReport = async (invoiceId: number) => {
    if (!enabled("invoices") || !enabled("query"))
      throw new Error("NMI invoice reports disabled");
    const response = await send(`${origin}/api/query.php`, {
      body: new URLSearchParams({
        invoice_id: String(invoiceId),
        report_type: "invoicing",
        security_key: queryKey || requireApi(),
      }),
      method: "POST",
      signal: AbortSignal.timeout(REPORT_TIMEOUT_MS),
    });
    if (!response.ok)
      throw Object.assign(
        new Error(`Invoice report unavailable (${response.status})`),
        {
          commerceFailure:
            response.status === 401 || response.status === 403
              ? ("credentials" as const)
              : response.status === 429
                ? ("busy" as const)
                : response.status >= 500
                  ? ("down" as const)
                  : ("rejected" as const),
          status: response.status,
        },
      );

    return parseInvoiceReport(await response.text(), invoiceId);
  };

  return { invoiceRequest, readInvoiceReport, sendClassicInvoiceUpdate };
};
