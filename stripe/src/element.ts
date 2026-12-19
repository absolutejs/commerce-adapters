/** Framework-independent binding for Stripe.js Payment Element. */
export function mountMembershipCard<
  E extends {
    create: (kind: "payment") => {
      mount: (container: HTMLElement) => void;
      destroy: () => void;
    };
  },
>(options: {
  stripe: {
    elements: (config: { clientSecret: string }) => E;
    confirmSetup: (config: {
      elements: E;
      redirect: "if_required";
      confirmParams: { return_url: string };
    }) => PromiseLike<{
      error?: { message?: string };
      setupIntent?: { status: string };
    }>;
  };
  container: HTMLElement;
  setup: { clientSecret: string; actionId: string };
  returnUrl: string;
  finish: (actionId: string) => Promise<unknown>;
}) {
  const url = new URL(options.returnUrl, window.location.href);
  if (
    url.origin !== window.location.origin ||
    url.username ||
    url.password ||
    url.hash
  )
    throw Error("Use a same-origin return URL without a fragment");
  url.searchParams.set("membership_action", options.setup.actionId);
  const elements = options.stripe.elements({
    clientSecret: options.setup.clientSecret,
  });
  const payment = elements.create("payment");
  payment.mount(options.container);
  let busy = false,
    closed = false,
    confirmed = false,
    done = false;
  return {
    async submit() {
      if (busy || closed || done) throw Error("Card form unavailable");
      busy = true;
      try {
        if (!confirmed) {
          const result = await options.stripe.confirmSetup({
            elements,
            redirect: "if_required",
            confirmParams: { return_url: url.href },
          });
          if (result.error || result.setupIntent?.status !== "succeeded")
            throw Error(
              result.error?.message || "Card setup has not completed",
            );
          confirmed = true;
        }
        await options.finish(options.setup.actionId);
        done = true;
      } finally {
        busy = false;
      }
    },
    destroy() {
      if (!closed) {
        closed = true;
        payment.destroy();
      }
    },
  };
}

/** Consume redirect parameters before analytics or other scripts read the URL. */
export function takeMembershipCardReturn() {
  const url = new URL(window.location.href);
  const action = url.searchParams.get("membership_action");
  if (!action) return null;
  for (const name of [
    "membership_action",
    "setup_intent",
    "setup_intent_client_secret",
    "redirect_status",
  ])
    url.searchParams.delete(name);
  window.history.replaceState(window.history.state, "", url.href);
  return action;
}
