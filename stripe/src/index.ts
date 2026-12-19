import type {
  Address,
  CheckoutSession,
  CreateCheckoutInput,
  CreateCouponInput,
  PaymentDispute,
  PaymentDisputeEvidenceFile,
  PaymentDisputeEvidenceReconciliation,
  PaymentProvider,
  PaymentRefund,
  PaymentWebhookEndpoint,
  PaymentWebhookEndpointManager,
  PaymentWebhookEvent,
  WebhookEvent,
} from "@absolutejs/commerce";
import Stripe from "stripe";

export type StripeConfig = {
  /** Host-owned HTTP transport, e.g. an egress-policy-backed fetch client. */
  httpClient?: NonNullable<
    ConstructorParameters<typeof Stripe>[1]
  >["httpClient"];
  onWebhookSecretVerified?: (index: number) => Promise<void> | void;
  secretKey: string;
  webhookSecret?: string;
  webhookSecrets?: readonly string[];
};

const stripeWebhookSecrets = (config: StripeConfig) => {
  const secrets = [
    ...(config.webhookSecrets ?? []),
    ...(config.webhookSecret ? [config.webhookSecret] : []),
  ].filter((secret, index, all) => secret && all.indexOf(secret) === index);
  if (secrets.length === 0)
    throw new Error("Stripe requires at least one webhook signing secret");

  return secrets;
};

const constructStripeWebhookEvent = async (
  payload: string,
  signature: string,
  secrets: readonly string[],
  onVerified?: (index: number) => Promise<void> | void,
) => {
  let lastError: unknown;
  for (const [index, secret] of secrets.entries()) {
    let event: Stripe.Event;
    try {
      event = await Stripe.webhooks.constructEventAsync(
        payload,
        signature,
        secret,
      );
    } catch (error) {
      lastError = error;
      continue;
    }
    await onVerified?.(index);

    return event;
  }
  throw lastError instanceof Error
    ? lastError
    : new Error("Stripe webhook signature verification failed");
};

export const verifyStripeWebhookSigningSecret = async (secret: string) => {
  const payload = JSON.stringify({
    data: { object: {} },
    id: "evt_absolutejs_signing_secret_canary",
    object: "event",
    type: "absolutejs.signing_secret.canary",
  });
  const signature = await Stripe.webhooks.generateTestHeaderStringAsync({
    payload,
    secret,
  });
  await Stripe.webhooks.constructEventAsync(payload, signature, secret);

  return true;
};

const stripeWebhookEndpoint = (
  endpoint: Stripe.WebhookEndpoint,
): PaymentWebhookEndpoint => {
  if (endpoint.status !== "disabled" && endpoint.status !== "enabled")
    throw new Error(`Unsupported Stripe webhook status: ${endpoint.status}`);

  return {
    enabledEvents: [...endpoint.enabled_events],
    id: endpoint.id,
    livemode: endpoint.livemode,
    status: endpoint.status,
    url: endpoint.url,
  };
};

export const createStripeWebhookEndpointManager = (config: {
  httpClient?: NonNullable<
    ConstructorParameters<typeof Stripe>[1]
  >["httpClient"];
  secretKey: string;
}): PaymentWebhookEndpointManager => {
  const stripe = new Stripe(config.secretKey, {
    httpClient: config.httpClient,
  });

  return {
    async create(input) {
      const created = await stripe.webhookEndpoints.create({
        enabled_events:
          input.enabledEvents as Stripe.WebhookEndpointCreateParams.EnabledEvent[],
        url: input.url,
      });
      if (!created.secret)
        throw new Error("Stripe did not return the new webhook signing secret");
      const endpoint = input.disabled
        ? await stripe.webhookEndpoints.update(created.id, { disabled: true })
        : created;

      return {
        ...stripeWebhookEndpoint(endpoint),
        signingSecret: created.secret,
      };
    },
    async delete(endpointId) {
      await stripe.webhookEndpoints.del(endpointId);
    },
    async retrieve(endpointId) {
      return stripeWebhookEndpoint(
        await stripe.webhookEndpoints.retrieve(endpointId),
      );
    },
    async update(endpointId, input) {
      return stripeWebhookEndpoint(
        await stripe.webhookEndpoints.update(endpointId, {
          disabled: input.disabled,
          enabled_events: input.enabledEvents as
            Stripe.WebhookEndpointUpdateParams.EnabledEvent[] | undefined,
          url: input.url,
        }),
      );
    },
  };
};

const LINE_ITEM_LIMIT = 100;
const STRIPE_DISPUTE_EVIDENCE_MAX_BYTES = 4_500_000;
const STRIPE_DISPUTE_EVIDENCE_MAX_TEXT_LENGTH = 150_000;
const STRIPE_DISPUTE_EVIDENCE_TYPES = new Set([
  "application/pdf",
  "image/jpeg",
  "image/png",
]);

const validateDisputeFiles = (files: PaymentDisputeEvidenceFile[]) => {
  if (
    files.reduce((total, file) => total + file.bytes.length, 0) >
    STRIPE_DISPUTE_EVIDENCE_MAX_BYTES
  )
    throw new Error(
      "Stripe dispute evidence exceeds the 4.5 MB combined limit",
    );
  const unsupported = files.find(
    ({ contentType }) => !STRIPE_DISPUTE_EVIDENCE_TYPES.has(contentType),
  );
  if (unsupported)
    throw new Error(
      `Stripe dispute evidence does not support ${unsupported.contentType}`,
    );
};

const validateDisputeText = (
  evidence: Parameters<
    NonNullable<PaymentProvider["submitDisputeEvidence"]>
  >[0]["evidence"],
) => {
  const length = Object.values(evidence).reduce(
    (total, value) => total + (value?.length ?? 0),
    0,
  );
  if (length > STRIPE_DISPUTE_EVIDENCE_MAX_TEXT_LENGTH)
    throw new Error(
      "Stripe dispute evidence exceeds the 150,000-character combined text limit",
    );
};

const disputeTextEvidence = (
  evidence: Parameters<
    NonNullable<PaymentProvider["submitDisputeEvidence"]>
  >[0]["evidence"],
): Stripe.DisputeUpdateParams.Evidence => ({
  access_activity_log: evidence.accessActivityLog,
  billing_address: evidence.billingAddress,
  cancellation_policy_disclosure: evidence.cancellationPolicyDisclosure,
  cancellation_rebuttal: evidence.cancellationRebuttal,
  customer_email_address: evidence.customerEmailAddress,
  customer_name: evidence.customerName,
  customer_purchase_ip: evidence.customerPurchaseIp,
  duplicate_charge_explanation: evidence.duplicateChargeExplanation,
  duplicate_charge_id: evidence.duplicateChargeId,
  product_description: evidence.productDescription,
  refund_policy_disclosure: evidence.refundPolicyDisclosure,
  refund_refusal_explanation: evidence.refundRefusalExplanation,
  service_date: evidence.serviceDate,
  shipping_address: evidence.shippingAddress,
  shipping_carrier: evidence.shippingCarrier,
  shipping_date: evidence.shippingDate,
  shipping_tracking_number: evidence.shippingTrackingNumber,
  uncategorized_text: evidence.uncategorizedText,
});

const disputeFileEvidence = (
  files: PaymentDisputeEvidenceFile[],
  providerFileIds: Record<string, string>,
): Stripe.DisputeUpdateParams.Evidence => {
  const evidence: Stripe.DisputeUpdateParams.Evidence = {};
  const purposes = new Set<string>();
  for (const file of files) {
    if (purposes.has(file.purpose))
      throw new Error(
        `Stripe accepts one dispute evidence file for ${file.purpose}`,
      );
    purposes.add(file.purpose);
    evidence[file.purpose] = providerFileIds[file.id];
  }

  return evidence;
};

export const stripeDisputeEvidenceReconciliation = (
  dispute: {
    evidence: object;
    evidence_details: { has_evidence: boolean; submission_count: number };
    status: string;
  },
  input: Parameters<
    NonNullable<PaymentProvider["reconcileDisputeEvidence"]>
  >[0],
) => {
  const expectedText = disputeTextEvidence(input.evidence);
  const mismatches: PaymentDisputeEvidenceReconciliation["diagnostics"]["mismatches"] =
    [];
  for (const [field, value] of Object.entries(expectedText)) {
    if (value === undefined) continue;
    const observed: unknown = Reflect.get(dispute.evidence, field);
    if (observed !== value)
      mismatches.push({
        field,
        reason:
          observed === undefined || observed === null ? "missing" : "different",
        scope: "text",
      });
  }
  const providerFileIds: Record<string, string> = {};
  const purposes = new Set<string>();
  for (const file of input.files) {
    if (purposes.has(file.purpose))
      throw new Error(
        `Stripe accepts one dispute evidence file for ${file.purpose}`,
      );
    purposes.add(file.purpose);
    const providerFile: unknown = Reflect.get(dispute.evidence, file.purpose);
    const providerFileId =
      typeof providerFile === "string"
        ? providerFile
        : providerFile &&
            typeof providerFile === "object" &&
            "id" in providerFile &&
            typeof providerFile.id === "string"
          ? providerFile.id
          : undefined;
    if (!providerFileId)
      mismatches.push({
        field: file.purpose,
        reason: "missing",
        scope: "file",
      });
    else providerFileIds[file.id] = providerFileId;
  }
  const submissionCount = dispute.evidence_details.submission_count;

  return {
    applied: dispute.evidence_details.has_evidence && mismatches.length === 0,
    diagnostics: {
      hasEvidence: dispute.evidence_details.has_evidence,
      mismatches,
    },
    providerFileIds,
    providerStatus: dispute.status,
    submissionCount,
    submitted: submissionCount > 0,
  };
};

const isTaxError = (error: unknown) =>
  error instanceof Error && /tax/i.test(error.message);

const toAddress = (
  details: Stripe.Checkout.Session["customer_details"],
): Address | null => {
  if (!details) return null;
  const addr = details.address;

  return {
    city: addr?.city ?? "",
    country: addr?.country ?? "US",
    email: details.email ?? null,
    name: details.name ?? "",
    phone: details.phone ?? null,
    state: addr?.state ?? "",
    street1: addr?.line1 ?? "",
    street2: addr?.line2 ?? null,
    zip: addr?.postal_code ?? "",
  };
};

// Read the expanded payment rather than inferring settlement from checkout
// completion. Refunds and disputes can arrive after the original success.
const readStripeSettlement = async (stripe: Stripe, reference: string) => {
  const provider = "stripe" as const;
  const ambiguous = { provider, state: "ambiguous" } as const;
  try {
    const session = await stripe.checkout.sessions.retrieve(reference, {
      expand: ["payment_intent.latest_charge"],
    });
    const intent = session.payment_intent;
    const amount = session.amount_total;
    if (
      session.id !== reference ||
      session.mode !== "payment" ||
      amount === null ||
      !Number.isSafeInteger(amount) ||
      !session.currency
    )
      return ambiguous;
    const base = {
      provider,
      reference,
      merchantOrderId: session.metadata?.checkoutIntentId,
      ownerKey: session.metadata?.ownerKey,
      live: session.livemode,
      amountCents: amount,
      currency: session.currency,
      customerName: session.customer_details?.name,
      customerEmail: session.customer_details?.email,
      shippingAddress: toAddress(session.customer_details),
    };
    if (session.status === "expired")
      return { ...base, state: "failed" } as const;
    if (session.payment_status === "unpaid")
      return { ...base, state: "pending" } as const;
    if (session.status !== "complete") return ambiguous;
    if (
      session.payment_status === "no_payment_required" &&
      amount === 0 &&
      !intent
    )
      return { ...base, state: "paid" } as const;
    if (
      session.payment_status !== "paid" ||
      !intent ||
      typeof intent === "string" ||
      intent.livemode !== session.livemode ||
      intent.status !== "succeeded" ||
      intent.amount_received !== amount ||
      intent.currency !== session.currency
    )
      return ambiguous;
    const charge = intent.latest_charge;
    if (
      !charge ||
      typeof charge === "string" ||
      charge.payment_intent !== intent.id ||
      charge.livemode !== session.livemode ||
      charge.currency !== session.currency ||
      charge.amount_captured !== amount ||
      charge.status !== "succeeded" ||
      !charge.paid ||
      !charge.captured
    )
      return ambiguous;
    const state =
      charge.disputed === false &&
      charge.refunded === false &&
      charge.amount_refunded === 0
        ? ("paid" as const)
        : ("reversed" as const);
    return { ...base, state, paymentId: intent.id };
  } catch {
    return { provider, state: "unavailable" } as const;
  }
};

/** Build a `PaymentProvider` backed by Stripe (stripe-node, Basil API). */
function stripeRef(value: string | { id: string } | null | undefined) {
  return typeof value === "string" ? value : value?.id;
}
type PlanRequest = {
  changeId: string;
  subscriptionId: string;
  providerCustomerId: string;
  oldPriceId: string;
  priceId: string;
  kind: "upgrade" | "downgrade";
  start: number;
  end: number;
  effectiveAt: number;
  invoiceId: string;
};
type Amount = { amount: number; currency: string };
function requirePlan(ok: unknown): asserts ok {
  if (!ok)
    throw Error("Review subscription plan, timing or price before changing it");
}
function prorationLines(
  invoice: Stripe.Invoice,
  subId: string,
  item: Stripe.SubscriptionItem,
  newPrice: string,
) {
  const lines = invoice.lines.data;
  const debit = lines.find((l) => l.amount > 0),
    credit = lines.find((l) => l.amount < 0);
  requirePlan(
    !invoice.lines.has_more &&
      lines.length === 2 &&
      debit &&
      credit &&
      invoice.currency === item.price.currency &&
      debit.amount + credit.amount === invoice.total &&
      invoice.total > 0,
  );
  for (const l of lines) {
    const d = l.parent?.subscription_item_details;
    requirePlan(
      d?.proration === true &&
        d.subscription === subId &&
        d.subscription_item === item.id &&
        l.quantity === 1 &&
        l.currency === invoice.currency &&
        l.period.start === debit.period.start &&
        l.period.end === item.current_period_end &&
        !l.discount_amounts?.length,
    );
  }
  const oldPriceId = stripeRef(credit.pricing?.price_details?.price);
  requirePlan(
    oldPriceId &&
      oldPriceId !== newPrice &&
      stripeRef(debit.pricing?.price_details?.price) === newPrice &&
      debit.period.start >= item.current_period_start &&
      debit.period.start < item.current_period_end,
  );
  return {
    oldPriceId,
    effectiveAt: debit.period.start * 1000,
    amount: invoice.total,
    currency: invoice.currency,
  };
}
async function inspectChange(stripe: Stripe, r: PlanRequest, retry = false) {
  requirePlan(
    /^sub_[a-zA-Z0-9]+$/.test(r.subscriptionId) &&
      /^price_[a-zA-Z0-9]+$/.test(r.priceId) &&
      /^[a-f0-9-]{36}$/.test(r.changeId),
  );
  const sub = await stripe.subscriptions.retrieve(r.subscriptionId, {
    expand: ["latest_invoice"],
  });
  const item = sub.items.data[0],
    invoice = sub.latest_invoice;
  requirePlan(
    sub.id === r.subscriptionId &&
      stripeRef(sub.customer) === r.providerCustomerId &&
      item &&
      sub.items.data.length === 1 &&
      !sub.items.has_more &&
      item.quantity === 1 &&
      sub.status === "active" &&
      sub.collection_method === "charge_automatically" &&
      !sub.pause_collection &&
      !sub.cancel_at &&
      !sub.cancel_at_period_end &&
      (!sub.schedule || (retry && r.kind === "downgrade")) &&
      !sub.pending_update,
  );
  requirePlan(
    item.current_period_start * 1000 === r.start &&
      item.current_period_end * 1000 === r.end &&
      Date.now() < r.end &&
      item.price.id === r.oldPriceId &&
      invoice &&
      typeof invoice !== "string" &&
      invoice.id === r.invoiceId &&
      invoice.status === "paid" &&
      invoice.amount_remaining === 0 &&
      invoice.amount_paid > 0 &&
      stripeRef(invoice.customer) === r.providerCustomerId &&
      stripeRef(invoice.parent?.subscription_details?.subscription) === sub.id,
  );
  const price = await stripe.prices.retrieve(r.priceId);
  const old = item.price;
  requirePlan(
    price.id === r.priceId &&
      price.active &&
      old.recurring &&
      price.recurring &&
      price.currency === old.currency &&
      old.recurring.interval === price.recurring.interval &&
      old.recurring.interval_count === price.recurring.interval_count &&
      [price, old].every(
        (p) =>
          p.billing_scheme === "per_unit" &&
          p.recurring?.usage_type === "licensed" &&
          !p.transform_quantity,
      ) &&
      price.unit_amount &&
      old.unit_amount,
  );
  requirePlan(
    !sub.discounts?.length &&
      !item.discounts?.length &&
      !sub.automatic_tax?.enabled &&
      !sub.default_tax_rates?.length &&
      !item.tax_rates?.length &&
      !sub.billing_thresholds &&
      !item.billing_thresholds &&
      !sub.transfer_data &&
      !sub.application_fee_percent &&
      !sub.on_behalf_of &&
      !sub.pending_invoice_item_interval,
  );
  const items = [{ id: item.id, price: r.priceId, quantity: 1 }];
  const params = {
    items,
    proration_behavior: "always_invoice" as const,
    proration_date: r.effectiveAt / 1000,
  };
  if (r.kind === "downgrade") {
    requirePlan(r.effectiveAt === r.end && price.unit_amount < old.unit_amount);
    return {
      sub,
      item,
      price,
      params,
      quote: { amount: price.unit_amount, currency: price.currency },
    };
  }
  requirePlan(
    r.kind === "upgrade" &&
      price.unit_amount > old.unit_amount &&
      Number.isInteger(params.proration_date) &&
      r.effectiveAt >= r.start &&
      r.effectiveAt <= Date.now() &&
      Date.now() - r.effectiveAt < 300000,
  );
  const preview = await stripe.invoices.createPreview({
    subscription: sub.id,
    customer: r.providerCustomerId,
    subscription_details: params,
  });
  const pr = prorationLines(preview, sub.id, item, r.priceId);
  requirePlan(
    pr.oldPriceId === old.id &&
      pr.effectiveAt === r.effectiveAt &&
      preview.amount_due === pr.amount &&
      stripeRef(preview.customer) === r.providerCustomerId,
  );
  return {
    sub,
    item,
    price,
    params,
    quote: { amount: pr.amount, currency: pr.currency },
  };
}
async function inspectSubmittedChange(
  stripe: Stripe,
  r: PlanRequest,
  q: Amount,
) {
  const sub = await stripe.subscriptions.retrieve(r.subscriptionId, {
    expand: ["latest_invoice", "schedule"],
  });
  const item = sub.items.data[0],
    invoice = sub.latest_invoice;
  requirePlan(
    sub.id === r.subscriptionId &&
      stripeRef(sub.customer) === r.providerCustomerId &&
      sub.items.data.length === 1 &&
      !sub.items.has_more &&
      item?.quantity === 1 &&
      invoice &&
      typeof invoice !== "string" &&
      stripeRef(invoice.customer) === r.providerCustomerId &&
      stripeRef(invoice.parent?.subscription_details?.subscription) === sub.id,
  );
  if (
    r.kind === "upgrade" &&
    invoice.id !== r.invoiceId &&
    invoice.billing_reason === "subscription_update" &&
    invoice.status !== "void"
  ) {
    const pr = prorationLines(invoice, sub.id, item, r.priceId);
    requirePlan(
      pr.oldPriceId === r.oldPriceId &&
        pr.effectiveAt === r.effectiveAt &&
        pr.amount === q.amount &&
        pr.currency === q.currency &&
        invoice.amount_due === q.amount,
    );
    return { reference: invoice.id };
  }
  if (
    r.kind === "downgrade" &&
    sub.schedule &&
    typeof sub.schedule !== "string"
  ) {
    const schedule = sub.schedule;
    const phase = schedule.phases.find((p) => p.start_date * 1000 === r.end);
    requirePlan(
      stripeRef(schedule.subscription) === r.subscriptionId &&
        phase &&
        phase.items.length === 1 &&
        phase.items[0]?.quantity === 1 &&
        stripeRef(phase.items[0].price) === r.priceId &&
        schedule.metadata?.commerce_change === r.changeId,
    );
    return { reference: schedule.id };
  }
  requirePlan(
    item.price.id === r.oldPriceId &&
      !sub.pending_update &&
      !sub.schedule &&
      sub.status === "active" &&
      invoice.status === "paid",
  );
  return { reference: null };
}

async function submitChange(stripe: Stripe, r: PlanRequest, approved: Amount) {
  const { sub, item, price, params, quote } = await inspectChange(
    stripe,
    r,
    true,
  );
  requirePlan(
    quote.amount === approved.amount &&
      quote.currency === approved.currency &&
      Date.now() < r.end &&
      (r.kind !== "upgrade" || Date.now() - r.effectiveAt < 300000),
  );
  const token = "commerce-plan-" + r.changeId;
  if (r.kind === "upgrade") {
    const result = await stripe.subscriptions.update(
      sub.id,
      {
        ...params,
        payment_behavior: "pending_if_incomplete",
        expand: ["latest_invoice"],
      },
      { idempotencyKey: token },
    );
    const invoice = result.latest_invoice;
    requirePlan(
      result.id === sub.id &&
        invoice &&
        typeof invoice !== "string" &&
        invoice.id !== r.invoiceId &&
        stripeRef(invoice.customer) === r.providerCustomerId &&
        stripeRef(invoice.parent?.subscription_details?.subscription) ===
          sub.id &&
        invoice.amount_due === approved.amount,
    );
    const pr = prorationLines(invoice, sub.id, item, r.priceId);
    requirePlan(
      pr.oldPriceId === r.oldPriceId &&
        pr.effectiveAt === r.effectiveAt &&
        pr.amount === approved.amount &&
        pr.currency === approved.currency,
    );
    return { reference: invoice.id };
  }
  const schedule = await stripe.subscriptionSchedules.create(
    { from_subscription: sub.id },
    { idempotencyKey: token + "-create" },
  );
  const phase = schedule.phases[0];
  requirePlan(
    stripeRef(schedule.subscription) === sub.id &&
      (!sub.schedule || stripeRef(sub.schedule) === schedule.id) &&
      schedule.phases.length === 1 &&
      phase &&
      phase.items.length === 1 &&
      stripeRef(phase.items[0]?.price) === item.price.id &&
      phase.start_date * 1000 === r.start &&
      phase.end_date * 1000 === r.end &&
      price.recurring,
  );
  requirePlan(
    !phase.add_invoice_items?.length &&
      !phase.transfer_data &&
      !phase.on_behalf_of &&
      !phase.discounts?.length &&
      !phase.automatic_tax?.enabled &&
      !phase.billing_thresholds &&
      !phase.default_tax_rates?.length &&
      !phase.application_fee_percent &&
      (!phase.trial_end || phase.trial_end <= phase.start_date) &&
      (!phase.collection_method ||
        phase.collection_method === "charge_automatically") &&
      !phase.items[0]?.discounts?.length &&
      !phase.items[0]?.tax_rates?.length &&
      !phase.items[0]?.billing_thresholds,
  );
  const keep = {
    ...(phase.description ? { description: phase.description } : {}),
    ...(phase.default_payment_method
      ? { default_payment_method: stripeRef(phase.default_payment_method) }
      : {}),
    ...(phase.metadata ? { metadata: phase.metadata } : {}),
    collection_method: "charge_automatically" as const,
    currency: price.currency,
  };
  const itemMetadata = phase.items[0]?.metadata ?? {};
  const result = await stripe.subscriptionSchedules.update(
    schedule.id,
    {
      metadata: { commerce_change: r.changeId },
      end_behavior: "release",
      proration_behavior: "none",
      phases: [
        {
          ...keep,
          start_date: phase.start_date,
          end_date: phase.end_date,
          items: [
            { price: item.price.id, quantity: 1, metadata: itemMetadata },
          ],
          proration_behavior: "none",
        },
        {
          ...keep,
          start_date: phase.end_date,
          duration: {
            interval: price.recurring.interval,
            interval_count: price.recurring.interval_count,
          },
          items: [{ price: price.id, quantity: 1, metadata: itemMetadata }],
          proration_behavior: "none",
        },
      ],
    },
    { idempotencyKey: token + "-phases" },
  );
  requirePlan(
    result.id === schedule.id &&
      result.phases.length === 2 &&
      result.phases[1]?.start_date === phase.end_date &&
      stripeRef(result.phases[1].items[0]?.price) === price.id,
  );
  return { reference: result.id };
}

async function readStripeSubscription(stripe: Stripe, id: string) {
  if (!/^sub_[a-zA-Z0-9]+$/.test(id)) throw Error("Invalid subscription");
  const sub = await stripe.subscriptions.retrieve(id, {
    expand: ["latest_invoice"],
  });
  const item = sub.items.data[0];
  const customer = stripeRef(sub.customer);
  if (
    sub.id !== id ||
    !customer ||
    sub.items.has_more ||
    sub.items.data.length !== 1 ||
    !item?.price?.recurring ||
    item.quantity !== 1
  )
    throw Error("Review subscription identity and plan");
  const cancelAt =
    sub.cancel_at != null
      ? sub.cancel_at * 1000
      : sub.cancel_at_period_end
        ? item.current_period_end * 1000
        : null;
  const base = {
    subscriptionId: id,
    providerCustomerId: customer,
    priceId: item.price.id,
    cancelAt,
  };
  if (sub.status === "canceled" || sub.status === "incomplete_expired")
    return { ...base, status: "cancelled" } as const;
  if (sub.pending_update) throw Error("Subscription change awaits payment");
  if (sub.pause_collection) throw Error("Review paused collection");
  if (
    sub.status === "past_due" ||
    sub.status === "unpaid" ||
    sub.status === "incomplete"
  )
    return { ...base, status: "failed" } as const;
  if (sub.status === "trialing" && sub.trial_start && sub.trial_end)
    return {
      ...base,
      status: "trial",
      start: sub.trial_start * 1000,
      end: sub.trial_end * 1000,
    } as const;
  const invoice = sub.latest_invoice;
  if (
    sub.status !== "active" ||
    !invoice ||
    typeof invoice === "string" ||
    invoice.status !== "paid" ||
    stripeRef(invoice.customer) !== customer ||
    stripeRef(invoice.parent?.subscription_details?.subscription) !== id ||
    invoice.lines.has_more ||
    invoice.amount_remaining !== 0 ||
    invoice.amount_paid_off_stripe
  )
    throw Error("Review subscription invoice");
  if (invoice.lines.data.length === 2) {
    const proration = prorationLines(invoice, id, item, item.price.id);
    requirePlan(
      invoice.billing_reason === "subscription_update" &&
        invoice.amount_paid === invoice.total &&
        invoice.amount_due === invoice.total,
    );
    return {
      ...base,
      status: "paid",
      start: item.current_period_start * 1000,
      end: item.current_period_end * 1000,
      invoiceId: invoice.id,
      proration,
    } as const;
  }
  requirePlan(invoice.lines.data.length === 1);
  const line = invoice.lines.data[0];
  const details = line?.parent?.subscription_item_details;
  if (
    !line ||
    !details ||
    details.proration !== false ||
    details.subscription !== id ||
    details.subscription_item !== item.id ||
    stripeRef(line.pricing?.price_details?.price) !== item.price.id ||
    line.quantity !== 1 ||
    line.period.start !== item.current_period_start ||
    line.period.end !== item.current_period_end ||
    line.amount <= 0 ||
    invoice.currency !== item.price.currency
  )
    throw Error("Review subscription period");
  const period = {
    ...base,
    scheduleId: stripeRef(sub.schedule) ?? null,
    renewal: { amount: invoice.total, currency: invoice.currency },
    start: line.period.start * 1000,
    end: line.period.end * 1000,
    invoiceId: invoice.id,
  };
  if (invoice.amount_paid > 0 && invoice.total > 0)
    return { ...period, status: "paid" } as const;
  if (
    invoice.amount_paid === 0 &&
    invoice.total === 0 &&
    line.discount_amounts?.reduce((sum, d) => sum + d.amount, 0) === line.amount
  )
    return { ...period, status: "discounted" } as const;
  throw Error("Review subscription funding");
}

export const createStripePayment = (
  config: StripeConfig,
): PaymentProvider & {
  inspectPlanChange: (
    request: PlanRequest,
    approved: Amount,
  ) => Promise<{ reference: string | null }>;
  previewPlanChange: (request: PlanRequest) => Promise<Amount>;
  submitPlanChange: (
    request: PlanRequest,
    approved: Amount,
  ) => Promise<{ reference: string }>;
  readSubscription: (id: string) => ReturnType<typeof readStripeSubscription>;
  verifySubscriptionEvent: (
    payload: string,
    signature: string,
  ) => Promise<string | null>;
  readDispute: (providerDisputeId: string) => Promise<PaymentDispute>;
  readSettlement: (
    reference: string,
  ) => ReturnType<typeof readStripeSettlement>;
} => {
  const stripe = new Stripe(config.secretKey, {
    httpClient: config.httpClient,
  });
  const webhookSecrets = stripeWebhookSecrets(config);

  const normalizeSession = async (
    session: Stripe.Checkout.Session,
  ): Promise<CheckoutSession> => {
    let lineItems: CheckoutSession["lineItems"] = [];
    try {
      const items = await stripe.checkout.sessions.listLineItems(session.id, {
        limit: LINE_ITEM_LIMIT,
      });
      lineItems = items.data.map((line) => ({
        amountTotalCents: line.amount_total ?? 0,
        name: line.description ?? "Item",
        quantity: line.quantity ?? 1,
      }));
    } catch (error) {
      console.error("Stripe listLineItems failed:", error);
    }

    const details = session.customer_details;

    return {
      amountTotalCents: session.amount_total,
      // Stripe reports every part of the total it charged; a missing one is
      // a part it did not charge, not a part it does not know.
      totals: {
        discountCents: session.total_details?.amount_discount ?? 0,
        shippingCents: session.total_details?.amount_shipping ?? 0,
        subtotalCents: session.amount_subtotal ?? 0,
        taxCents: session.total_details?.amount_tax ?? 0,
      },
      currency: session.currency,
      customerEmail: details?.email ?? null,
      customerName: details?.name ?? null,
      id: session.id,
      lineItems,
      metadata: (session.metadata ?? {}) as Record<string, string>,
      paymentReferenceId:
        typeof session.payment_intent === "string"
          ? session.payment_intent
          : (session.payment_intent?.id ?? null),
      paymentStatus: session.payment_status ?? null,
      shippingAddress: toAddress(details),
      status: session.status ?? null,
    };
  };

  const createCheckout = async (input: CreateCheckoutInput) => {
    const currency = input.currency ?? "usd";
    const subscription = input.mode === "subscription";
    const recurring = subscription
      ? {
          recurring: {
            interval: input.recurringInterval ?? "month",
          },
        }
      : {};
    const lineItems = input.lineItems.map((line) => ({
      price_data: {
        currency,
        product_data: {
          description: line.description,
          name: line.name,
          // Automatic tax rates untagged lines as general tangible goods;
          // hosts tag category-exempt products (e.g. clothing) explicitly.
          ...(line.taxCode ? { tax_code: line.taxCode } : {}),
        },
        tax_behavior: line.taxBehavior,
        unit_amount: line.amountCents,
        ...recurring,
      },
      quantity: line.quantity,
    }));

    // One fixed freight line, however the address was obtained. Stripe's
    // shipping tax code makes the charge follow each state's
    // shipping-taxability rules (allocated against the goods in the cart)
    // instead of being taxed as a general product.
    const shippingRate = (
      flatAmountCents: number,
      label: string | undefined,
    ): Stripe.Checkout.SessionCreateParams.ShippingOption => ({
      shipping_rate_data: {
        display_name: label ?? "Shipping",
        fixed_amount: { amount: flatAmountCents, currency },
        tax_behavior: "exclusive",
        tax_code: "txcd_92010001",
        type: "fixed_amount",
      },
    });

    let shippingParams: Stripe.Checkout.SessionCreateParams = {};
    if (input.shipping?.mode === "collect")
      shippingParams = {
        shipping_address_collection: {
          allowed_countries: input.shipping
            .countries as Stripe.Checkout.SessionCreateParams.ShippingAddressCollection["allowed_countries"],
        },
        ...(input.shipping.flatAmountCents === undefined
          ? {}
          : {
              shipping_options: [
                shippingRate(
                  input.shipping.flatAmountCents,
                  input.shipping.label,
                ),
              ],
            }),
      };
    // The merchant already knows where it goes, so charge for the trip and
    // leave the address form off the page.
    if (input.shipping?.mode === "charge")
      shippingParams = {
        shipping_options: [
          shippingRate(input.shipping.flatAmountCents, input.shipping.label),
        ],
      };

    // `elements`: the host lays the page out itself with Stripe's UI
    // components (Checkout Session + Elements) and confirms from its own
    // Pay button; `embedded`: Stripe's whole page in a frame.
    let uiParams: Stripe.Checkout.SessionCreateParams = {
      cancel_url: input.cancelUrl,
      success_url: input.successUrl,
    };
    if (input.uiMode === "embedded")
      uiParams = { return_url: input.returnUrl, ui_mode: "embedded_page" };
    if (input.uiMode === "elements")
      uiParams = { return_url: input.returnUrl, ui_mode: "elements" };

    // Stripe reads the place of supply off the Customer when the page
    // collects no address of its own, so a known destination has to become
    // one: a customer created for this session carrying the address and
    // nothing else, so nothing about the payer is assumed. Skipped when
    // there is no tax to calculate, or when the page collects an address of
    // its own — Stripe prefers that one, and it costs nothing to gather.
    const taxCustomer =
      input.taxAddress &&
      input.automaticTax &&
      input.shipping?.mode !== "collect"
        ? await stripe.customers.create({
            address: {
              city: input.taxAddress.city,
              country: input.taxAddress.country,
              line1: input.taxAddress.line1,
              line2: input.taxAddress.line2,
              postal_code: input.taxAddress.postalCode,
              state: input.taxAddress.state,
            },
            ...(input.taxAddress.name ? { name: input.taxAddress.name } : {}),
          })
        : null;

    const params: Stripe.Checkout.SessionCreateParams = {
      line_items: lineItems,
      metadata: input.metadata,
      mode: subscription ? "subscription" : "payment",
      ...(input.collectPhone
        ? { phone_number_collection: { enabled: true } }
        : {}),
      ...(subscription
        ? {}
        : { payment_intent_data: { metadata: input.metadata } }),
      ...(input.couponId ? { discounts: [{ coupon: input.couponId }] } : {}),
      // No `customer_update`: the address the merchant gave is the one that
      // stands, whatever the payer types into the billing field.
      ...(taxCustomer ? { customer: taxCustomer.id } : {}),
      ...(subscription ? {} : shippingParams),
      ...uiParams,
    };

    const create = (withTax: boolean) => {
      const withoutCustomer = { ...params };
      if (!withTax) delete withoutCustomer.customer;

      return stripe.checkout.sessions.create(
        input.automaticTax
          ? { ...withoutCustomer, automatic_tax: { enabled: withTax } }
          : withoutCustomer,
        input.idempotencyKey
          ? { idempotencyKey: input.idempotencyKey }
          : undefined,
      );
    };

    let session: Stripe.Checkout.Session;
    try {
      session = await create(Boolean(input.automaticTax));
    } catch (error) {
      if (!input.automaticTax || !isTaxError(error)) throw error;
      // An account without Stripe Tax configured has no use for the place of
      // supply, and the customer holding it would be litter.
      if (taxCustomer)
        await stripe.customers
          .del(taxCustomer.id)
          .catch((cleanup: unknown) =>
            console.error("Stripe tax customer cleanup failed:", cleanup),
          );
      session = await create(false);
    }

    return {
      clientSecret: session.client_secret,
      id: session.id,
      url: session.url,
    };
  };

  const normalizeRefund = (refund: Stripe.Refund): PaymentRefund => ({
    providerRefundId: refund.id,
    status:
      refund.status === "succeeded"
        ? "succeeded"
        : refund.status === "failed" || refund.status === "canceled"
          ? "failed"
          : "pending",
  });

  const normalizeDispute = async (
    dispute: Stripe.Dispute,
  ): Promise<PaymentDispute> => {
    let paymentReferenceId =
      typeof dispute.payment_intent === "string"
        ? dispute.payment_intent
        : (dispute.payment_intent?.id ?? null);
    if (!paymentReferenceId) {
      const chargeId =
        typeof dispute.charge === "string"
          ? dispute.charge
          : dispute.charge?.id;
      if (chargeId) {
        const charge = await stripe.charges.retrieve(chargeId);
        paymentReferenceId =
          typeof charge.payment_intent === "string"
            ? charge.payment_intent
            : (charge.payment_intent?.id ?? null);
      }
    }
    if (!paymentReferenceId)
      throw new Error("Stripe dispute has no payment intent identity");

    return {
      amountCents: dispute.amount,
      currency: dispute.currency.toUpperCase(),
      evidenceDueAt: dispute.evidence_details.due_by
        ? new Date(dispute.evidence_details.due_by * 1_000)
        : null,
      providerDisputeId: dispute.id,
      providerPaymentId: paymentReferenceId,
      reason: dispute.reason,
      status: dispute.status,
    };
  };

  const verifyEvent = async (
    payload: string,
    signature: string,
  ): Promise<PaymentWebhookEvent> => {
    const event = await constructStripeWebhookEvent(
      payload,
      signature,
      webhookSecrets,
      config.onWebhookSecretVerified,
    );
    if (event.type.startsWith("charge.dispute."))
      return {
        dispute: await normalizeDispute(event.data.object as Stripe.Dispute),
        id: event.id,
        kind: "dispute",
        type: event.type,
      };
    if (
      event.type.startsWith("invoice.") ||
      event.type.startsWith("customer.subscription.")
    )
      throw Error("Use verifySubscriptionEvent for subscription notifications");
    const session = event.data.object as Stripe.Checkout.Session;

    return {
      checkout: {
        id: event.id,
        isComplete:
          (event.type === "checkout.session.completed" ||
            event.type === "checkout.session.async_payment_succeeded") &&
          session.status !== "expired" &&
          (session.payment_status === "paid" ||
            (session.payment_status === "no_payment_required" &&
              session.amount_total === 0)),
        isFailed:
          event.type === "checkout.session.async_payment_failed" ||
          event.type === "checkout.session.expired",
        session: await normalizeSession(session),
        type: event.type,
      },
      kind: "checkout",
    };
  };

  return {
    createCheckout,
    inspectPlanChange: (request, approved) =>
      inspectSubmittedChange(stripe, request, approved),
    previewPlanChange: async (request) =>
      (await inspectChange(stripe, request)).quote,
    submitPlanChange: (request, approved) =>
      submitChange(stripe, request, approved),
    readSubscription: (id) => readStripeSubscription(stripe, id),
    async verifySubscriptionEvent(payload, signature) {
      const event = await constructStripeWebhookEvent(
        payload,
        signature,
        webhookSecrets,
        config.onWebhookSecretVerified,
      );
      if (event.type.startsWith("customer.subscription."))
        return (event.data.object as Stripe.Subscription).id;
      if (event.type.startsWith("invoice."))
        return (
          stripeRef(
            (event.data.object as Stripe.Invoice).parent?.subscription_details
              ?.subscription,
          ) ?? null
        );
      return null;
    },
    async createCoupon(input: CreateCouponInput) {
      const coupon = await stripe.coupons.create(
        input.percentOff
          ? { duration: "once", percent_off: input.percentOff }
          : {
              amount_off: input.amountOffCents ?? 0,
              currency: input.currency ?? "usd",
              duration: "once",
            },
      );

      return coupon.id;
    },
    readSettlement: (reference) => readStripeSettlement(stripe, reference),
    async retrieveCheckout(sessionId: string) {
      const session = await stripe.checkout.sessions.retrieve(sessionId);

      return normalizeSession(session);
    },
    async refundBySession(
      sessionId: string,
      idempotencyKey: string,
      amountCents?: number,
    ) {
      const session = await stripe.checkout.sessions.retrieve(sessionId);
      const intent =
        typeof session.payment_intent === "string"
          ? session.payment_intent
          : (session.payment_intent?.id ?? null);
      if (!intent)
        throw new Error("Stripe Checkout session has no payment intent");
      const refund = await stripe.refunds.create(
        {
          payment_intent: intent,
          ...(amountCents !== undefined ? { amount: amountCents } : {}),
        },
        { idempotencyKey },
      );

      return normalizeRefund(refund);
    },
    async retrieveRefund(providerRefundId: string) {
      return normalizeRefund(await stripe.refunds.retrieve(providerRefundId));
    },
    async readDispute(providerDisputeId: string) {
      if (
        typeof providerDisputeId !== "string" ||
        !/^dp_[a-zA-Z0-9_]+$/.test(providerDisputeId)
      )
        throw Error("Invalid Stripe dispute reference");
      const current = await stripe.disputes.retrieve(providerDisputeId);
      if (current.id !== providerDisputeId)
        throw Error("Stripe dispute identity mismatch");
      return normalizeDispute(current);
    },
    async reconcileDisputeEvidence(input) {
      return stripeDisputeEvidenceReconciliation(
        await stripe.disputes.retrieve(input.providerDisputeId),
        input,
      );
    },
    async submitDisputeEvidence(input) {
      validateDisputeFiles(input.files);
      validateDisputeText(input.evidence);
      const providerFileIds: Record<string, string> = {};
      for (const file of input.files) {
        const uploaded = await stripe.files.create(
          {
            file: {
              data: file.bytes,
              name: file.name,
              type: file.contentType,
            },
            purpose: "dispute_evidence",
          },
          { idempotencyKey: `${input.idempotencyKey}:file:${file.id}` },
        );
        providerFileIds[file.id] = uploaded.id;
      }
      const dispute = await stripe.disputes.update(
        input.providerDisputeId,
        {
          evidence: {
            ...disputeTextEvidence(input.evidence),
            ...disputeFileEvidence(input.files, providerFileIds),
          },
          submit: input.submit,
        },
        { idempotencyKey: `${input.idempotencyKey}:dispute` },
      );

      return {
        providerFileIds,
        providerStatus: dispute.status,
        submissionCount: dispute.evidence_details.submission_count,
        submitted: input.submit,
      };
    },
    verifyEvent,
    async verifyWebhook(
      payload: string,
      signature: string,
    ): Promise<WebhookEvent> {
      const event = await verifyEvent(payload, signature);
      if (event.kind !== "checkout")
        throw new Error("Stripe event is not a Checkout lifecycle event");

      return event.checkout;
    },
  };
};
