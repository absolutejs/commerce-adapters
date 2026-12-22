import { describe, expect, mock, test } from "bun:test";

let observed: unknown = { id: "shipment-1", rates: [] };
/** When set, the next create/retrieve answers with this (or throws it). */
let createAnswer: (() => unknown) | undefined;
let retrieveError: unknown;
const calls: Array<{ input: unknown; operation: string }> = [];

mock.module("@easypost/api", () => ({
  default: class {
    readonly Shipment = {
      buy: async (shipmentId: string, rate: { id: string }) => {
        calls.push({
          input: { rateId: rate.id, shipmentId },
          operation: "buy",
        });

        return {
          id: shipmentId,
          postage_label: { label_url: "https://labels.example/label.pdf" },
          selected_rate: {
            carrier: "USPS",
            currency: "USD",
            delivery_days: 3,
            id: rate.id,
            rate: "7.25",
            service: "GroundAdvantage",
          },
          tracker: { public_url: "https://track.example/tracker" },
          tracking_code: "TRACK123",
        };
      },
      create: async (input: unknown) => {
        calls.push({ input, operation: "create" });
        if (createAnswer) return createAnswer();

        return {
          id: "shipment-1",
          rates: [
            {
              carrier: "UPS",
              currency: "USD",
              delivery_days: 2,
              id: "expensive",
              rate: "12.00",
              service: "Ground",
            },
            {
              carrier: "USPS",
              currency: "USD",
              delivery_days: 3,
              id: "cheapest",
              rate: "7.25",
              service: "GroundAdvantage",
            },
          ],
        };
      },
      retrieve: async () => {
        if (retrieveError !== undefined) throw retrieveError;
        return observed;
      },
    };

    readonly Tracker = {
      create: async (input: unknown) => {
        calls.push({ input, operation: "track" });

        return {
          est_delivery_date: "2026-07-30",
          public_url: "https://track.example/tracker",
          status: "in_transit",
        };
      },
    };
  },
}));

const { createEasyPostProvider } = await import("./index");

const address = {
  city: "New York",
  country: "US",
  name: "Ada Lovelace",
  state: "NY",
  street1: "1 Example Street",
  zip: "10001",
};

describe("EasyPost shipping provider", () => {
  test("maps rates and buys the actual cheapest provider rate", async () => {
    calls.length = 0;
    const provider = createEasyPostProvider({ apiKey: "test-key" });
    const input = {
      from: address,
      parcel: {
        heightIn: 2,
        lengthIn: 10,
        weightOz: 16,
        widthIn: 8,
      },
      to: address,
    };

    await expect(provider.rates(input)).resolves.toEqual([
      expect.objectContaining({ amount: 12, id: "expensive" }),
      expect.objectContaining({ amount: 7.25, id: "cheapest" }),
    ]);
    await expect(provider.buyCheapestLabel(input)).resolves.toEqual(
      expect.objectContaining({
        amount: 7.25,
        rateId: "cheapest",
        trackingNumber: "TRACK123",
      }),
    );
    expect(calls.find((call) => call.operation === "buy")?.input).toEqual({
      rateId: "cheapest",
      shipmentId: "shipment-1",
    });
  });

  test("normalizes tracker posture", async () => {
    const provider = createEasyPostProvider({ apiKey: "test-key" });

    await expect(provider.track("TRACK123", "USPS")).resolves.toEqual({
      estDelivery: "2026-07-30",
      status: "in_transit",
      trackingUrl: "https://track.example/tracker",
    });
  });
});

test("a previous purchase is read without another buy and a missing rate never falls back", async () => {
  const provider = createEasyPostProvider({ apiKey: "fixture" });
  calls.length = 0;
  const input = { shipmentId: "shipment-1", rateId: "rate" };
  const rate = {
    id: "rate",
    currency: "USD",
    service: "Ground",
    carrier: "USPS",
    rate: "1.90",
  };
  const bought = {
    id: "shipment-1",
    rates: [rate],
    selected_rate: rate,
    tracking_code: "track",
    postage_label: { label_url: "https://example.test/label" },
  };
  observed = bought;
  expect((await provider.inspectLabel(input)).state).toBe("matched");
  expect((await provider.buyLabel(input)).trackingNumber).toBe("track");
  for (const patch of [
    { id: "other" },
    { selected_rate: { ...rate, id: "different" } },
    { refund_status: "submitted" },
    { postage_label: null },
    { tracking_code: "" },
  ]) {
    observed = { ...bought, ...patch };
    expect((await provider.inspectLabel(input)).state).toBe("conflict");
    await expect(provider.buyLabel(input)).rejects.toThrow();
  }
  observed = { id: "shipment-1", rates: [{ ...rate, id: "other" }] };
  expect((await provider.inspectLabel(input)).state).toBe("unconfirmed");
  await expect(provider.buyLabel(input)).rejects.toThrow();
  expect(calls).toHaveLength(0);
});

const easyPostError = (statusCode: number, code: string) =>
  Object.assign(new Error(`${code} from EasyPost`), { code, statusCode });

describe("EasyPost failures say what they mean", () => {
  const address = {
    city: "Austin",
    country: "US",
    name: "Shop",
    state: "TX",
    street1: "1 Main",
    zip: "78701",
  };
  const rateInput = {
    from: address,
    parcel: { heightIn: 1, lengthIn: 1, weightOz: 1, widthIn: 1 },
    to: address,
  } as never;

  test("statuses read as what they mean; a 402 is a used-up balance", async () => {
    const { createEasyPostProvider } = await import("./index");
    const provider = createEasyPostProvider({ apiKey: "key" });
    expect(provider.name).toBe("easypost");
    for (const [status, code, kind] of [
      [401, "APIKEY.INACTIVE", "credentials"],
      [402, "PAYMENT_REQUIRED", "allowance"],
      [429, "RATE_LIMITED", "busy"],
      [503, "SERVICE.UNAVAILABLE", "down"],
      [422, "ADDRESS.VERIFY.FAILURE", "rejected"],
    ] as const) {
      createAnswer = () => {
        throw easyPostError(status, code);
      };
      const error = await provider.rates(rateInput).catch((e: unknown) => e);
      expect([code, Reflect.get(error as object, "commerceFailure")]).toEqual([
        code,
        kind,
      ]);
      // Marked in place: the SDK's own fields are untouched.
      expect(Reflect.get(error as object, "statusCode")).toBe(status);
    }
    createAnswer = undefined;
  });

  test("a shipment where every carrier failed is an error, not 'no rates'", async () => {
    const { createEasyPostProvider, EasyPostRatesError } =
      await import("./index");
    const provider = createEasyPostProvider({ apiKey: "key" });
    createAnswer = () => ({
      id: "shp_1",
      messages: [
        {
          carrier: "UPS",
          message: "Invalid account credentials",
          type: "rate_error",
        },
        { carrier: "USPS", message: "Service unavailable", type: "rate_error" },
      ],
      rates: [],
    });
    const error = await provider.rates(rateInput).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(EasyPostRatesError);
    expect(
      (error as InstanceType<typeof EasyPostRatesError>).message,
    ).toContain("UPS: Invalid account credentials");
    expect(
      (error as InstanceType<typeof EasyPostRatesError>).commerceFailure,
    ).toBe("credentials");
    // Buying the cheapest of nothing says why, instead of a TypeError.
    expect(
      await provider.buyCheapestLabel(rateInput).catch((e: unknown) => e),
    ).toBeInstanceOf(EasyPostRatesError);
    createAnswer = undefined;
  });

  test("no rates and no reasons is a real empty answer", async () => {
    const { createEasyPostProvider } = await import("./index");
    createAnswer = () => ({ id: "shp_2", rates: [] });
    expect(
      await createEasyPostProvider({ apiKey: "key" }).rates(rateInput),
    ).toEqual([]);
    createAnswer = undefined;
  });

  test("an inspection that can't ask EasyPost says why", async () => {
    const { createEasyPostProvider } = await import("./index");
    retrieveError = easyPostError(401, "APIKEY.INACTIVE");
    expect(
      await createEasyPostProvider({ apiKey: "key" }).inspectLabel({
        rateId: "rate_1",
        shipmentId: "shp_1",
      }),
    ).toMatchObject({ failure: "credentials", state: "unavailable" });
    retrieveError = undefined;
  });
});
