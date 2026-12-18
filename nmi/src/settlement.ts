import { DOMParser, type Element } from "@xmldom/xmldom";

// Reconciliation needs exact signed decimal amounts, not the absolute amounts
// exposed by the general report API. Never merge fields from different actions.
export function readSettlementReport(xml: string, reference: string) {
  const provider = "nmi" as const;
  const ambiguous = { provider, state: "ambiguous" } as const;
  try {
    if (/<!DOCTYPE|<!ENTITY/iu.test(xml)) return ambiguous;
    const doc = new DOMParser({
      onError: () => {
        throw Error("Malformed query report");
      },
    }).parseFromString(xml, "text/xml");
    const root = doc.documentElement;
    if (
      !root ||
      root.tagName !== "nm_response" ||
      root.children.length !== 1 ||
      doc.getElementsByTagName("transaction").length !== 1
    )
      return ambiguous;
    const row = root.children.item(0);
    if (
      row?.tagName !== "transaction" ||
      row.getElementsByTagName("error").length ||
      row.getElementsByTagName("error_response").length
    )
      return ambiguous;
    const field = (parent: Element, key: string) => {
      const fields = Array.from(parent.children).filter(
        (node) => node.tagName === key,
      );
      if (
        fields.length !== 1 ||
        fields[0].children.length ||
        !fields[0].textContent?.trim()
      )
        throw Error("Invalid settlement field");
      return fields[0].textContent.trim();
    };
    if (
      field(row, "transaction_id") !== reference ||
      field(row, "transaction_type") !== "cc"
    )
      return ambiguous;
    const merchantOrderId = field(row, "order_id"),
      currency = field(row, "currency"),
      condition = field(row, "condition");
    const rows = Array.from(row.children).filter(
      (node) => node.tagName === "action",
    );
    if (
      currency !== "USD" ||
      !rows.length ||
      row.getElementsByTagName("action").length !== rows.length
    )
      return ambiguous;
    const actions = rows.map((action) => {
      const success = field(action, "success");
      if (success !== "0" && success !== "1") throw Error("Invalid action");
      return {
        type: field(action, "action_type"),
        success: success === "1",
        action,
      };
    });
    const cents = (node: Element) => {
      const value = field(node, "amount");
      if (!/^\d+(?:\.\d{1,2}0*)?$/.test(value)) throw Error("Invalid amount");
      const [whole, fraction = ""] = value.split(".");
      const amount = Number(whole + fraction.padEnd(2, "0").slice(0, 2));
      if (!Number.isSafeInteger(amount) || amount < 1)
        throw Error("Invalid cents");
      return amount;
    };
    const sales = actions.filter(
      (a) => a.type === "sale" || a.type === "capture",
    );
    if (sales.length !== 1) return ambiguous;
    const amountCents = cents(sales[0].action);
    const base = {
      provider,
      reference,
      merchantOrderId,
      currency,
      amountCents,
      paymentId: reference,
    };
    const successes = actions.filter((a) => a.success);
    if (
      successes.some((a) =>
        ["refund", "void", "credit", "chargeback", "reverse"].includes(a.type),
      )
    )
      return { ...base, state: "reversed" } as const;
    if (
      actions.some(
        (a) =>
          !["sale", "auth", "capture", "settle", "level3"].includes(a.type),
      )
    )
      return ambiguous;
    if (!sales[0].success)
      return condition === "failed" && !successes.length
        ? ({ ...base, state: "failed" } as const)
        : ambiguous;
    const settled = actions.filter((a) => a.type === "settle");
    if (condition === "pendingsettlement" && !settled.length)
      return { ...base, state: "pending" } as const;
    if (
      condition !== "complete" ||
      settled.length !== 1 ||
      !settled[0].success ||
      cents(settled[0].action) !== amountCents
    )
      return ambiguous;
    return { ...base, state: "paid" } as const;
  } catch {
    return ambiguous;
  }
}
