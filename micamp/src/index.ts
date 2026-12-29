import { client, check, id, money, cents, type Config } from "./client";
import { checkout } from "./checkout";
import { vault } from "./vault";
import { operations } from "./ops";
import type {
  PaymentProvider,
  RecurringScheduleProvider,
  PaymentWebhookEvent,
} from "@absolutejs/commerce";
export {
  MiCampError,
  type Config as MiCampConfig,
  type Journal,
  type Entry,
} from "./client";
export type { ScheduleInput } from "./vault";
export const capabilities = {
  checkout: ["elements", "hosted", "embedded"],
  currency: "USD",
  nativeSchedules: true,
  automaticTax: false,
  automaticRenewalCredit: false,
} as const;
export function createMiCampPayment(config: Config) {
  const api = client({ ...config });
  const { transaction, captured, ...payment } = checkout(api);
  const ops = operations(api);
  async function verifyEvent(
    payload: string,
    signature: string,
  ): Promise<PaymentWebhookEvent> {
    const hint = api.verify(payload, signature);
    if (
      hint.module === "chargeback" &&
      ["create", "update"].includes(hint.action)
    ) {
      const dispute = await ops.readDispute(hint.reference);
      return {
        kind: "dispute",
        id: "chargeback." + hint.reference + "." + dispute.status,
        type: "chargeback." + hint.action,
        dispute,
      };
    }
    return {
      kind: "checkout",
      checkout: await payment.verifyWebhook(payload, signature),
    };
  }
  async function verifyNotice(payload: string, signature: string) {
    const hint = api.verify(payload, signature);
    check(hint.module === "transaction", "unsupported_event");
    if (hint.action === "refund")
      return {
        kind: "refund",
        refund: await payment.retrieveRefund(hint.reference),
      } as const;
    check(
      ["recurring", "reccuring", "create"].includes(hint.action),
      "unsupported_event",
    );
    const t = await transaction(hint.reference);
    check(t.type === "Auth" && t.isRecurring === "Yes", "not_recurring");
    // No documented schedule binding in payment detail. Never grant membership on this alone.
    return {
      kind: "renewal_review",
      transactionId: id(t.id),
      amountCents: cents(t.amount),
      captured: captured(t),
    } as const;
  }
  async function capture(
    reference: string,
    key: string,
    amountCents: number,
    partial?: { sequence: number; total: number },
  ) {
    const amount = money(amountCents);
    if (partial)
      check(
        Number(id(partial.sequence)) <= Number(id(partial.total)),
        "invalid_sequence",
      );
    return api.once(
      "capture",
      key,
      { reference, amount, partial },
      async () => {
        const t = await transaction(reference);
        check(
          t.type === "Auth" &&
            t.status?.status === "Approved" &&
            !t.refunded &&
            t.captured === false &&
            cents(t.amount) >= amountCents,
          "invalid_auth",
        );
        await api.request("/payment/" + id(reference) + "/capture", {
          terminal: api.terminal,
          amount,
          partial,
        });
        const updated = await transaction(reference);
        check(
          Array.isArray(updated.history) &&
            updated.history.filter(
              (x: any) =>
                x.type === "Capture" &&
                cents(x.amount) === amountCents &&
                !t.history.some((old: any) => id(old.id) === id(x.id)),
            ).length === 1,
          "reconciliation_required",
        );
        return { transactionId: reference, amountCents };
      },
    );
  }
  const provider = {
    name: "micamp",
    ...payment,
    ...vault(api),
    ...ops,
    verifyEvent,
    verifyNotice,
    capture,
  };
  return provider satisfies PaymentProvider & RecurringScheduleProvider;
}
export { postgresJournal, journalSchema, type Query } from "./postgres";
