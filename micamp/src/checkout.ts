import { check, cents, id, money, type Client } from "./client";
import type {
  CheckoutSession,
  CreateCheckoutInput,
  CreateCouponInput,
  PaymentRefund,
} from "@absolutejs/commerce";
type RecordData = Record<string, any>;
export function checkout(api: Client) {
  const { c, terminal, dba, request, once, read } = api;
  async function createCoupon(input: CreateCouponInput) {
    check(
      (input.currency ?? "USD").toUpperCase() === "USD" &&
        (input.percentOff !== undefined) !==
          (input.amountOffCents !== undefined),
      "invalid_coupon",
    );
    if (input.amountOffCents !== undefined) money(input.amountOffCents);
    else
      check(
        Number.isInteger(input.percentOff) &&
          input.percentOff! > 0 &&
          input.percentOff! <= 100,
        "invalid_coupon",
      );
    const key = api.keyFor("discount", JSON.stringify(input));
    await once("coupon", key, input, async () => input);
    return key;
  }
  async function createCheckout(input: CreateCheckoutInput) {
    const { idempotencyKey: key, metadata = {}, shipping } = input;
    check(
      key &&
        key.trim() &&
        (!metadata.ownerKey || metadata.ownerKey === c.ownerKey),
      "invalid_identity",
    );
    check(!input.mode || input.mode === "payment", "use_vault_enrollment");
    check(
      ["hosted", "embedded", "elements"].includes(input.uiMode) &&
        !input.automaticTax &&
        (input.currency ?? "USD").toUpperCase() === "USD",
      "unsupported_checkout",
    );
    const ref = api.keyFor("checkout", key);
    const intent = metadata.checkoutIntentId || key;
    const lineItems = input.lineItems.map((line) => {
      check(
        Number.isSafeInteger(line.quantity) &&
          line.quantity > 0 &&
          Number.isSafeInteger(line.amountCents) &&
          line.amountCents >= 0,
        "invalid_line",
      );
      return {
        name: line.name,
        quantity: line.quantity,
        amountTotalCents: line.quantity * line.amountCents,
      };
    });
    const subtotalCents = lineItems.reduce((n, l) => n + l.amountTotalCents, 0);
    money(subtotalCents);
    const coupon = input.couponId
      ? await read<CreateCouponInput>("coupon", input.couponId)
      : null;
    const discountCents = coupon
      ? (coupon.amountOffCents ??
        Math.round((subtotalCents * coupon.percentOff!) / 100))
      : 0;
    const shippingCents =
      shipping && shipping.mode !== "none"
        ? (shipping.flatAmountCents ?? 0)
        : 0;
    check(
      Number.isSafeInteger(shippingCents) &&
        shippingCents >= 0 &&
        discountCents <= subtotalCents,
      "invalid_totals",
    );
    const amountTotalCents = subtotalCents - discountCents + shippingCents;
    const amount = money(amountTotalCents);
    const returnUrl = api.local(
      input.returnUrl ?? input.successUrl ?? c.origin,
    );
    const shippingAddress =
      shipping?.mode === "collect" ? await c.shippingFor?.(intent) : null;
    if (shipping?.mode === "collect")
      check(
        shippingAddress &&
          shipping.countries.includes(shippingAddress.country) &&
          shippingAddress.street1 &&
          shippingAddress.city &&
          shippingAddress.zip,
        "shipping_required",
      );
    const session: CheckoutSession = {
      id: ref,
      currency: "USD",
      amountTotalCents,
      lineItems,
      metadata: { ...metadata, checkoutIntentId: intent, ownerKey: c.ownerKey },
      shippingAddress: shippingAddress ?? null,
      customerName: shippingAddress?.name ?? null,
      customerEmail: shippingAddress?.email ?? null,
      totals: { subtotalCents, discountCents, shippingCents, taxCents: 0 },
      status: "open",
      paymentStatus: "unpaid",
    };
    await once("session", ref, { input, session }, async () => session);
    return once("launch", ref, input, () =>
      launch(ref, input.uiMode, returnUrl, input.collectPhone),
    );
  }
  async function launch(
    ref: string,
    mode: CreateCheckoutInput["uiMode"],
    returnUrl: string,
    phone = false,
  ) {
    const session = await read<CheckoutSession>("session", ref);
    const amount = money(session.amountTotalCents!);
    if (mode === "elements") {
      const r = await request("/hosted-fields/token", {
        expiration: 15,
        terminal: terminal.id,
        domain: c.origin,
        saveCard: "disabled",
        "3ds": true,
      });
      check(typeof r.access_token === "string" && r.access_token.length);
      return { id: ref, clientSecret: r.access_token as string, url: null };
    }
    const r = await request("/gateway/hosted-form", {
      terminal,
      dba,
      amount: Number(amount),
      externalId: ref,
      threeds: "RequiredIfAvailable",
      origin: "WEB",
      requestContactInfo: phone ? "Yes" : "No",
      returnUrl,
      returnUrlNavigation: mode === "embedded" ? "self" : "top",
    });
    return {
      id: ref,
      url: api.form(r.url, "/gateway/public/form"),
      clientSecret: null,
    };
  }
  async function transaction(reference: string) {
    const t = await request("/payment/" + id(reference));
    check(
      id(t.id) === id(reference) &&
        id(t.terminal?.id) === String(terminal.id) &&
        (!t.currency || t.currency === "USD"),
      "transaction_mismatch",
    );
    cents(t.amount);
    return t;
  }
  async function lookup(ref: string) {
    const page = await request(
      "/payments?filter[externalId][eq]=" + encodeURIComponent(ref),
    );
    check(
      Array.isArray(page.items) &&
        page._meta?.totalCount === page.items.length &&
        page.items.length <= 1,
      "ambiguous_payment",
    );
    if (!page.items.length) return null;
    const t = await transaction(page.items[0].id);
    check(
      t.externalId === ref && t.type === "Auth" && t.isRecurring === "No",
      "transaction_mismatch",
    );
    return t;
  }
  function captured(t: RecordData) {
    return (
      t.status?.status === "Approved" &&
      t.captured === true &&
      t.refunded === false &&
      Array.isArray(t.history) &&
      t.history.length === 1 &&
      t.history[0].type === "Capture" &&
      cents(t.history[0].amount) === cents(t.amount)
    );
  }
  async function observe(ref: string) {
    const s = await read<CheckoutSession>("session", ref);
    const t = await lookup(ref);
    if (t) {
      check(cents(t.amount) === s.amountTotalCents, "amount_mismatch");
      s.paymentReferenceId = id(t.id);
      if (captured(t)) {
        s.status = "complete";
        s.paymentStatus = "paid";
      } else if (t.refunded === true) {
        s.status = "reversed";
        s.paymentStatus = "refunded";
      } else if (t.status?.status === "Decline") {
        s.status = "failed";
      }
    }
    return { s, t };
  }
  async function retrieveCheckout(ref: string) {
    return (await observe(ref)).s;
  }
  async function readSettlement(ref: string) {
    const { s, t } = await observe(ref);
    const state =
      s.status === "reversed"
        ? "reversed"
        : s.status === "failed"
          ? "failed"
          : s.paymentStatus === "paid" && t?.batch?.id && t.batch.batchedOn
            ? "paid"
            : "pending";
    return {
      provider: "micamp",
      state,
      reference: ref,
      merchantOrderId: s.metadata.checkoutIntentId,
      ownerKey: c.ownerKey,
      live: api.live,
      amountCents: s.amountTotalCents!,
      currency: "USD",
      paymentId: s.paymentReferenceId ?? undefined,
      shippingAddress: s.shippingAddress,
      customerName: s.customerName,
      customerEmail: s.customerEmail,
    } as const;
  }
  async function verifyWebhook(payload: string, signature: string) {
    const hint = api.verify(payload, signature);
    check(
      hint.module === "transaction" && hint.action === "create",
      "unsupported_event",
    );
    const t = await transaction(hint.reference);
    check(
      typeof t.externalId === "string" && /^[a-f0-9]{64}$/.test(t.externalId),
      "unknown_reference",
    );
    const session = await retrieveCheckout(t.externalId);
    check(
      session.paymentReferenceId === hint.reference &&
        ["complete", "failed"].includes(session.status!),
      "reconciliation_required",
    );
    return {
      id: "transaction." + hint.reference + "." + session.status,
      type: "transaction.create",
      isComplete: session.paymentStatus === "paid",
      isFailed: session.status === "failed",
      session,
    };
  }
  function refund(t: RecordData): PaymentRefund & { amountCents: number } {
    check(t.type === "Return" && id(t.parent?.id), "invalid_refund");
    const state = t.status?.status;
    check(
      ["Approved", "Decline", "InProgress"].includes(state),
      "unknown_refund_status",
    );
    return {
      providerRefundId: id(t.id),
      amountCents: cents(t.amount),
      status:
        state === "Approved"
          ? "succeeded"
          : state === "Decline"
            ? "failed"
            : "pending",
    };
  }
  async function refundBySession(
    ref: string,
    key: string,
    amountCents?: number,
  ) {
    const s = await read<CheckoutSession>("session", ref);
    const n = amountCents ?? s.amountTotalCents!;
    money(n);
    check(n <= s.amountTotalCents!, "invalid_refund");
    return once("refund", key, { ref, n }, async () => {
      const t = await lookup(ref);
      check(
        t &&
          t.captured === true &&
          t.status?.status === "Approved" &&
          cents(t.amount) === s.amountTotalCents &&
          t.refunded === false,
        "refund_review",
      );
      const r = await request("/payment/" + id(t.id) + "/refund", {
        terminal,
        amount: money(n),
      });
      const result = refund(r);
      check(
        id(r.parent.id) === id(t.id) &&
          id(r.terminal?.id) === String(terminal.id) &&
          result.amountCents === n,
        "refund_mismatch",
      );
      return result;
    });
  }
  async function retrieveRefund(ref: string) {
    return refund(await transaction(ref));
  }
  return {
    createCoupon,
    createCheckout,
    retrieveCheckout,
    readSettlement,
    verifyWebhook,
    refundBySession,
    retrieveRefund,
    transaction,
    captured,
  };
}
