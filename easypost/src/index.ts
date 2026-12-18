import EasyPostClient from "@easypost/api";
import type {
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
  | { state: "unconfirmed" | "conflict" | "unavailable" };
type EpShipment = Partial<EpBought> & {
  refund_status?: string | null;
  id: string;
  rates: EpRate[];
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

const cheapest = (rates: EpRate[]) =>
  rates.reduce((low, rate) =>
    Number(rate.rate) < Number(low.rate) ? rate : low,
  );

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
    client.Shipment.create({
      from_address: toEasyPostAddress(input.from),
      parcel: toEasyPostParcel(input.parcel),
      to_address: toEasyPostAddress(input.to),
    }) as Promise<EpShipment>;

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
      (await client.Shipment.buy(shipmentId, rate as never)) as EpBought,
      { shipmentId, rateId: rate.id },
    );
    if (result.state !== "matched")
      throw Error(
        "Label purchase unconfirmed. Inspect the original shipment before retrying.",
      );
    return result.label;
  };
  return {
    async buyCheapestLabel(input) {
      const shipment = await createShipment(input);

      return buy(shipment.id, cheapest(shipment.rates));
    },
    async inspectLabel(input: BuyInput) {
      if (!input.shipmentId?.trim() || !input.rateId?.trim())
        return { state: "conflict" };
      try {
        return observe(
          (await client.Shipment.retrieve(input.shipmentId)) as EpShipment,
          input,
        );
      } catch {
        return { state: "unavailable" };
      }
    },
    async buyLabel(input: BuyInput) {
      const { shipmentId, rateId } = input;
      if (!shipmentId?.trim() || !rateId?.trim())
        throw Error("Shipment and rate required");
      const shipment = (await client.Shipment.retrieve(
        shipmentId,
      )) as EpShipment;
      const existing = observe(shipment, input);
      if (existing.state === "matched") return existing.label;
      if (existing.state !== "unconfirmed")
        throw Error("Conflicting shipment or label");
      const rates = shipment.rates.filter((entry) => entry.id === rateId);
      if (rates.length !== 1) throw Error("Requested rate unavailable");
      return buy(shipmentId, rates[0]!);
    },
    async rates(input) {
      const shipment = await createShipment(input);

      return shipment.rates.map((rate) => ({
        ...mapRate(rate),
        shipmentId: shipment.id,
      }));
    },
    async track(trackingNumber, carrier) {
      const tracker = (await client.Tracker.create({
        carrier,
        tracking_code: trackingNumber,
      })) as {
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
