type Field =
  "cardHolderName" | "cardNumber" | "cardExpiration" | "cardCvv" | "submit";
type HostedFields = {
  create(
    config: Record<string, unknown>,
  ): EventTarget & { destroy(): void; setShippingInfo?(value: unknown): void };
};
export type Shipping = {
  address1: string;
  city: string;
  country: string;
  zip: string;
  state: string;
};
export function mountFields(
  sdk: HostedFields,
  input: {
    clientSecret: string;
    id: string;
    amountCents: number;
    targets: Record<Field, string>;
    styles?: Record<string, unknown>;
    shipping?: Shipping;
    onEvent: (name: string) => void;
  },
) {
  if (
    !input.clientSecret ||
    !/^[0-9a-f]{64}$/.test(input.id) ||
    !Number.isSafeInteger(input.amountCents) ||
    input.amountCents <= 0
  )
    throw new Error("Invalid checkout");
  const fields: Record<string, { target: string }> = {};
  const seen = new Set<Element>();
  for (const name of [
    "cardHolderName",
    "cardNumber",
    "cardExpiration",
    "cardCvv",
    "submit",
  ] as const) {
    const target = input.targets[name];
    const el = document.querySelector(target);
    if (!(el instanceof HTMLDivElement) || el.childElementCount || seen.has(el))
      throw new Error("Expected separate empty payment containers");
    seen.add(el);
    fields[name] = { target };
  }
  const form = sdk.create({
    token: input.clientSecret,
    amount: input.amountCents / 100,
    externalId: input.id,
    fields,
    styles: input.styles ?? {},
    shipping: input.shipping,
  });
  const events = [
    "hostedFields.ready",
    "hostedFields.error",
    "hostedField.validation",
    "hostedFields.shippingRequired",
    "submit.processing",
    "submit.result",
    "3ds.start",
    "3ds.end",
    "3ds.failure",
    "3ds.success",
    "3ds.additional-verification",
  ];
  // UI signals only. Fetch the checkout from the server after submit.result.
  const listen = (event: Event) => input.onEvent(event.type);
  for (const name of events) form.addEventListener(name, listen);
  return {
    setShipping: (shipping: Shipping) => form.setShippingInfo?.(shipping),
    destroy() {
      for (const name of events) form.removeEventListener(name, listen);
      form.destroy();
    },
  };
}
export function mountForm(
  container: HTMLElement,
  url: string,
  environment: "production" | "sandbox",
) {
  const u = new URL(url);
  const origin =
    environment === "sandbox"
      ? "https://sandbox.micampdashboard.com"
      : "https://micampdashboard.com";
  if (
    u.origin !== origin ||
    u.username ||
    u.password ||
    ![
      "/gateway/public/form",
      "/customerVault/public/form",
      "/ach/public/form",
    ].includes(u.pathname)
  )
    throw new Error("Invalid hosted form");
  const frame = document.createElement("iframe");
  frame.title = "Secure payment";
  frame.referrerPolicy = "no-referrer";
  frame.src = url;
  frame.style.width = "100%";
  frame.style.minHeight = "540px";
  container.append(frame);
  return () => frame.remove();
}
