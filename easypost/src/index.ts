import EasyPostClient from "@easypost/api";
import type {
  CommerceFailureKind,
  Address,
  BuyInput,
  Parcel,
  RateInput,
  ShippingLabel,
  ShippingProvider,
  ShippingRate,
} from "@absolutejs/commerce";

export type EasyPostConfig = { apiKey: string };

// EasyPost's SDK types are loose; we narrow the few fields we read.
type EpRate = {
  id: string;
  carrier: string;
  service: string;
  rate: string;
  currency: string;
  delivery_days: number | null;
};
export type LabelObservation =
  | { state: "matched"; label: ShippingLabel }
  | { state: "unconfirmed" | "conflict" }
  | {
      state: "unavailable";
      /** Why EasyPost couldn't be asked, so a recovery that keeps finding it
       *  unavailable can tell a refused key from an outage. */
      failure: CommerceFailureKind;
      reason: string;
    };
type EpMessage = { carrier?: string; message?: string; type?: string };
type EpShipment = Partial<EpBought> & {
  refund_status?: string | null;
  id: string;
  messages?: EpMessage[];
  rates: EpRate[];
};

/** What an EasyPost failure means, as `@absolutejs/commerce/health` reads it:
 *  a 402 is the account's balance running out, not a refused request. */
export const easyPostFailureFor = (error: unknown): CommerceFailureKind => {
  const status =
    error instanceof Object ? Reflect.get(error, "statusCode") : undefined;
  if (typeof status === "number") {
    if (status === 401 || status === 403) return "credentials";
    if (status === 402) return "allowance";
    if (status === 429) return "busy";
    if (status === 408 || status === 504) return "timeout";
    if (status >= 500) return "down";
    return "rejected";
  }
  const words = error instanceof Error ? `${error.name} ${error.message}` : "";
  if (/timed? ?out|ETIMEDOUT/iu.test(words)) return "timeout";
  return "down";
};

/** Mark an error with its meaning in place (non-enumerable, so `instanceof`
 *  and the SDK's fields stay as they were). */
const marked = (error: unknown) => {
  if (
    error instanceof Object &&
    Reflect.get(error, "commerceFailure") === undefined
  )
    Object.defineProperty(error, "commerceFailure", {
      configurable: true,
      value: easyPostFailureFor(error),
    });
  return error;
};

const rethrowMarked = (error: unknown): never => {
  throw marked(error);
};

/** A shipment that came back without rates, with every carrier's reason. */
export class EasyPostRatesError extends Error {
  readonly commerceFailure: CommerceFailureKind;
  readonly messages: EpMessage[];
  constructor(messages: EpMessage[]) {
    const said = messages
      .map((entry) => [entry.carrier, entry.message].filter(Boolean).join(": "))
      .filter(Boolean);
    super(
      said.length
        ? `EasyPost returned no rates: ${said.join("; ")}`
        : "EasyPost returned no rates",
    );
    this.name = "EasyPostRatesError";
    this.messages = messages;
    this.commerceFailure = said.some((text) =>
      /credential|unauthori[sz]ed|account|api key|password|login/iu.test(text),
    )
      ? "credentials"
      : said.some((text) => /timed? ?out|unavailable|try again/iu.test(text))
        ? "down"
        : "rejected";
  }
}

/** The shipment's rates. None, with carriers saying why, is a failure. */
const ratesOf = (shipment: EpShipment) => {
  if (!Array.isArray(shipment.rates))
    throw Object.assign(
      new Error("EasyPost answered without a list of rates"),
      { commerceFailure: "invalid" as const },
    );
  const messages = (shipment.messages ?? []).filter(
    (entry) => entry.type === undefined || entry.type === "rate_error",
  );
  if (shipment.rates.length === 0 && messages.length > 0)
    throw new EasyPostRatesError(messages);
  return shipment.rates;
};
type EpBought = {
  id: string;
  tracking_code: string;
  selected_rate: EpRate;
  postage_label: { label_url: string };
  tracker?: { public_url?: string | null } | null;
};

const toEasyPostAddress = (address: Address) => ({
  city: address.city,
  company: address.company ?? undefined,
  country: address.country,
  email: address.email ?? undefined,
  name: address.name,
  phone: address.phone ?? undefined,
  state: address.state,
  street1: address.street1,
  street2: address.street2 ?? undefined,
  zip: address.zip,
});

const toEasyPostParcel = (parcel: Parcel) => ({
  height: parcel.heightIn,
  length: parcel.lengthIn,
  weight: parcel.weightOz,
  width: parcel.widthIn,
});

const mapRate = (rate: EpRate): ShippingRate => ({
  amount: Number(rate.rate),
  carrier: rate.carrier,
  currency: rate.currency,
  estDeliveryDays: rate.delivery_days ?? null,
  id: rate.id,
  service: rate.service,
});

const cheapest = (rates: EpRate[]) => {
  const [first, ...rest] = rates;
  if (!first) throw new EasyPostRatesError([]);
  return rest.reduce(
    (low, rate) => (Number(rate.rate) < Number(low.rate) ? rate : low),
    first,
  );
};

const mapLabel = (bought: EpBought): ShippingLabel => ({
  amount: Number(bought.selected_rate.rate),
  carrier: bought.selected_rate.carrier,
  currency: bought.selected_rate.currency,
  labelUrl: bought.postage_label.label_url,
  rateId: bought.selected_rate.id,
  service: bought.selected_rate.service,
  shipmentId: bought.id,
  trackingNumber: bought.tracking_code,
  trackingUrl: bought.tracker?.public_url ?? null,
});

/** Build a `ShippingProvider` backed by an EasyPost account. */
export const createEasyPostProvider = (
  config: EasyPostConfig,
): Omit<ShippingProvider, "rates"> & {
  inspectLabel(input: BuyInput): Promise<LabelObservation>;
  rates(input: RateInput): Promise<(ShippingRate & { shipmentId: string })[]>;
} => {
  const client = new EasyPostClient(config.apiKey);

  const createShipment = (input: RateInput) =>
    (
      client.Shipment.create({
        from_address: toEasyPostAddress(input.from),
        parcel: toEasyPostParcel(input.parcel),
        to_address: toEasyPostAddress(input.to),
      }) as Promise<EpShipment>
    ).catch(rethrowMarked);
  const retrieve = (shipmentId: string) =>
    (client.Shipment.retrieve(shipmentId) as Promise<EpShipment>).catch(
      rethrowMarked,
    );

  const observe = (
    shipment: Omit<EpShipment, "rates">,
    { shipmentId, rateId }: BuyInput,
  ): LabelObservation => {
    if (
      !shipmentId?.trim() ||
      !rateId?.trim() ||
      shipment?.id !== shipmentId ||
      shipment.refund_status
    )
      return { state: "conflict" };
    if (
      !shipment.postage_label &&
      !shipment.selected_rate &&
      !shipment.tracking_code
    )
      return { state: "unconfirmed" };
    const rate = shipment.selected_rate;
    if (
      !rate ||
      rate.id !== rateId ||
      !rate.carrier?.trim() ||
      !rate.service?.trim() ||
      !rate.currency?.trim() ||
      !rate.rate?.trim() ||
      !Number.isFinite(Number(rate.rate)) ||
      Number(rate.rate) < 0 ||
      !shipment.postage_label?.label_url?.startsWith("https://") ||
      !shipment.tracking_code?.trim()
    )
      return { state: "conflict" };
    return { state: "matched", label: mapLabel(shipment as EpBought) };
  };
  const buy = async (shipmentId: string, rate: EpRate) => {
    const result = observe(
      (await (
        client.Shipment.buy(shipmentId, rate as never) as Promise<EpBought>
      ).catch(rethrowMarked)) as EpBought,
      { shipmentId, rateId: rate.id },
    );
    if (result.state !== "matched")
      throw Error(
        "Label purchase unconfirmed. Inspect the original shipment before retrying.",
      );
    return result.label;
  };
  return {
    name: "easypost",
    async buyCheapestLabel(input) {
      const shipment = await createShipment(input);

      return buy(shipment.id, cheapest(ratesOf(shipment)));
    },
    async inspectLabel(input: BuyInput) {
      if (!input.shipmentId?.trim() || !input.rateId?.trim())
        return { state: "conflict" };
      try {
        return observe(await retrieve(input.shipmentId), input);
      } catch (error) {
        return {
          failure: easyPostFailureFor(error),
          reason: error instanceof Error ? error.message : String(error),
          state: "unavailable",
        };
      }
    },
    async buyLabel(input: BuyInput) {
      const { shipmentId, rateId } = input;
      if (!shipmentId?.trim() || !rateId?.trim())
        throw Error("Shipment and rate required");
      const shipment = await retrieve(shipmentId);
      const existing = observe(shipment, input);
      if (existing.state === "matched") return existing.label;
      if (existing.state !== "unconfirmed")
        throw Error("Conflicting shipment or label");
      const rates = ratesOf(shipment).filter((entry) => entry.id === rateId);
      if (rates.length !== 1) throw Error("Requested rate unavailable");
      return buy(shipmentId, rates[0]!);
    },
    async rates(input) {
      const shipment = await createShipment(input);

      return ratesOf(shipment).map((rate) => ({
        ...mapRate(rate),
        shipmentId: shipment.id,
      }));
    },
    async track(trackingNumber, carrier) {
      const tracker = (await (
        client.Tracker.create({
          carrier,
          tracking_code: trackingNumber,
        }) as Promise<unknown>
      ).catch(rethrowMarked)) as {
        status: string;
        est_delivery_date?: string | null;
        public_url?: string | null;
      };

      return {
        estDelivery: tracker.est_delivery_date ?? null,
        status: tracker.status,
        trackingUrl: tracker.public_url ?? null,
      };
    },
  };
};
