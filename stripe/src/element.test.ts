import { test, expect } from "bun:test";
import { mountMembershipCard, takeMembershipCardReturn } from "./element";
test("embedded setup confirms once, blocks other origins and scrubs redirects", async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  let href = "https://shop.example/account?tab=billing",
    destroyed = 0,
    confirmations = 0,
    applies = 0,
    redirect = "";
  Object.defineProperty(globalThis, "window", {
    value: {
      location: {
        get href() {
          return href;
        },
        origin: "https://shop.example",
      },
      history: {
        replaceState(_s: unknown, _title: string, url: string) {
          href = url;
        },
      },
    },
    configurable: true,
  });
  try {
    const config = {
      container: {} as HTMLElement,
      setup: { actionId: "op", clientSecret: "test" },
      returnUrl: "/account?tab=billing",
      stripe: {
        elements: () => ({
          create: (kind: string) => ({
            mount() {
              expect(kind).toBe("payment");
            },
            destroy() {
              destroyed++;
            },
          }),
        }),
        confirmSetup: async ({
          confirmParams,
        }: {
          confirmParams: { return_url: string };
        }) => {
          redirect = confirmParams.return_url;
          confirmations++;
          return { setupIntent: { status: "succeeded" } };
        },
      },
      finish: async (id: string) => {
        expect(id).toBe("op");
        if (++applies === 1) throw Error("lost response");
      },
    };
    expect(() =>
      mountMembershipCard({ ...config, returnUrl: "https://other.example" }),
    ).toThrow();
    const form = mountMembershipCard(config);
    const first = form.submit();
    await expect(form.submit()).rejects.toThrow("unavailable");
    await expect(first).rejects.toThrow("lost response");
    await form.submit();
    await expect(form.submit()).rejects.toThrow();
    expect(confirmations).toBe(1);
    expect(applies).toBe(2);
    form.destroy();
    form.destroy();
    expect(destroyed).toBe(1);
    href =
      redirect +
      "&setup_intent=seti_1&setup_intent_client_secret=PRIVATE&redirect_status=succeeded";
    expect(takeMembershipCardReturn()).toBe("op");
    expect(href).toBe("https://shop.example/account?tab=billing");
    expect(takeMembershipCardReturn()).toBeNull();
  } finally {
    if (previous) Object.defineProperty(globalThis, "window", previous);
    else Reflect.deleteProperty(globalThis, "window");
  }
});
