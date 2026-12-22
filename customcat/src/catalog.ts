import type {
  CatalogPage,
  CatalogProduct,
  CatalogSourceProvider,
  CatalogTaxon,
  FulfillmentCostQuote,
  FulfillmentCostQuoteProvider,
  FulfillmentCostQuoteRequest,
  FulfillmentShippingMethod,
  FulfillmentShippingMethodProvider,
  FulfillmentShippingMethodRequest,
  InventoryLevel,
  ProductMedia,
  ProductVariant,
} from "@absolutejs/commerce";
import {
  createCustomCatRequest,
  record,
  stringValue,
  type CustomCatHttpConfig,
  type JsonRecord,
} from "./client";

const BACK_PRINT_CENTS = 500;
const DEFAULT_CATALOG_LIMIT = 25;
const DEFAULT_CATEGORY = "Digisoft";
const DEFAULT_SHIPPING_METHOD = "Economy";
const MAX_CATALOG_LIMIT = 250;
const MAX_CATALOG_SEARCH_PAGES = 100;

export type CustomCatCatalogConfig = CustomCatHttpConfig & {
  category?: string;
  categories?: "all" | string[];
  subcategory?: string;
};

export type CustomCatCatalogProvider = CatalogSourceProvider &
  FulfillmentCostQuoteProvider &
  FulfillmentShippingMethodProvider & {
    listTaxonomy(): Promise<CatalogTaxon[]>;
    getProductInventory(externalId: string): Promise<InventoryLevel[]>;
    getCatalogInventory(): Promise<
      { externalId: string; levels: InventoryLevel[] }[]
    >;
  };

const normalizedKey = (value: string) =>
  value.toLowerCase().replace(/[^a-z0-9]/g, "");

const field = (value: JsonRecord, ...names: string[]) => {
  const wanted = new Set(names.map(normalizedKey));
  const entry = Object.entries(value).find(([key]) =>
    wanted.has(normalizedKey(key)),
  );

  return entry?.[1];
};

const records = (value: unknown, ...containerNames: string[]): JsonRecord[] => {
  if (Array.isArray(value)) return value.filter(record);
  if (!record(value)) return [];
  for (const name of containerNames) {
    const nested = field(value, name);
    if (Array.isArray(nested)) return nested.filter(record);
  }

  return [value];
};

const booleanValue = (value: unknown, fallback: boolean | null = true) => {
  if (typeof value === "boolean") return value;
  const normalized = stringValue(value).trim().toLowerCase();
  if (["1", "true", "yes", "in stock", "instock"].includes(normalized))
    return true;
  if (["0", "false", "no", "out of stock", "outofstock"].includes(normalized))
    return false;

  return fallback;
};

const moneyCents = (value: unknown) => {
  const normalized = stringValue(value).replace(/[$,]/g, "").trim();
  if (!normalized) return null;
  const amount = Number(normalized);

  return Number.isFinite(amount) && amount >= 0
    ? Math.round(amount * 100)
    : null;
};

const mediaUrl = (value: unknown) => {
  const url = stringValue(value).trim();

  return url.startsWith("//") ? `https:${url}` : url;
};

const mediaFrom = (value: JsonRecord): ProductMedia[] => {
  const nestedMedia = records(
    field(value, "images", "media"),
    "images",
    "media",
  ).map((image) => ({
    color: stringValue(field(image, "color")).trim(),
    url: mediaUrl(field(image, "image_url", "url")),
    view:
      stringValue(field(image, "view", "position", "side"))
        .trim()
        .toLowerCase() === "back"
        ? ("back" as const)
        : ("front" as const),
  }));
  const colors = records(
    field(value, "product_colors", "colors"),
    "product_colors",
    "colors",
  );
  const colorMedia = colors.flatMap((color) => {
    const colorName = stringValue(field(color, "color")).trim();

    return [
      {
        color: colorName,
        url: mediaUrl(
          field(color, "product_image", "front_image", "image_url", "url"),
        ),
        view: "front" as const,
      },
      {
        color: colorName,
        url: mediaUrl(field(color, "back_image")),
        view: "back" as const,
      },
    ];
  });
  const directMedia =
    nestedMedia.length > 0 || colorMedia.length > 0
      ? []
      : [
          {
            color: stringValue(field(value, "color")).trim(),
            url: mediaUrl(
              field(value, "product_image", "front_image", "image_url", "url"),
            ),
            view: "front" as const,
          },
          {
            color: stringValue(field(value, "color")).trim(),
            url: mediaUrl(field(value, "back_image")),
            view: "back" as const,
          },
        ];

  return [...nestedMedia, ...colorMedia, ...directMedia].flatMap(
    ({ color, url, view }, position) =>
      url
        ? [
            {
              color: color || undefined,
              kind: "image" as const,
              licensed: true,
              position,
              source: "supplier" as const,
              sourceId: "customcat",
              url,
              verified: true,
              view,
            },
          ]
        : [],
  );
};

const variantFrom = (
  value: JsonRecord,
  productId: string,
  productMedia: ProductMedia[],
): ProductVariant => {
  const sku = stringValue(
    field(value, "catalog_sku", "catalog_sku_id", "catalogSku", "sku", "id"),
  ).trim();
  if (!sku) throw new Error("CustomCat catalog variant has no catalog SKU");
  const available = booleanValue(
    field(value, "instock", "in_stock", "available"),
    null,
  );
  const receivedAt = new Date().toISOString();
  const color = stringValue(field(value, "color", "option1")).trim();
  const size = stringValue(field(value, "size", "option2")).trim();

  return {
    // Legacy availability is catalog eligibility; stock evidence below is explicit.
    available: available ?? true,
    costCents: moneyCents(
      field(value, "cost", "base_cost", "wholesale_price", "price"),
    ),
    currency: "USD",
    externalId: sku,
    id: `customcat:${sku}`,
    inventoryPolicy: "external",
    media: mediaFrom(value).length > 0 ? mediaFrom(value) : productMedia,
    metadata: {
      supplierStock: {
        sourceId: "customcat",
        supplierSku: sku,
        available,
        observedAt: available === null ? null : receivedAt,
        receivedAt,
        transport: "api",
      },
      ...(typeof field(value, "color_hex", "hex") === "string" &&
      /^#?[a-f0-9]{6}$/i.test(String(field(value, "color_hex", "hex")))
        ? {
            colorHex: `#${String(field(value, "color_hex", "hex")).replace(/^#/, "")}`,
            colorSource: "supplier",
            colorVerified: true,
          }
        : {}),
    },
    priceCents: moneyCents(field(value, "mrsp", "msrp", "retail_price")),
    options: {
      ...(color ? { Color: color } : {}),
      ...(size ? { Size: size } : {}),
    },
    productId,
    sku,
    supplierSku: sku,
  };
};

const productFrom = (value: JsonRecord, fallbackCategory = "") => {
  const nested = field(value, "product");
  const source = record(nested) ? nested : value;
  const externalId = stringValue(
    field(source, "catalog_product_id", "product_id", "id", "style_id"),
  ).trim();
  if (!externalId)
    throw new Error("CustomCat catalog product has no provider identity");
  const productId = `customcat:${externalId}`;
  const title =
    stringValue(field(source, "title", "product_name", "name")).trim() ||
    `CustomCat product ${externalId}`;
  const category =
    stringValue(field(source, "category")).trim() || fallbackCategory;
  const productType = stringValue(
    field(source, "product_type", "subcategory", "type"),
  ).trim();
  const media = mediaFrom(source);
  const directVariantRecords = records(
    field(source, "variants", "skus", "items"),
    "variants",
    "skus",
    "items",
  );
  const colorVariantRecords = records(
    field(source, "product_colors", "colors"),
    "product_colors",
    "colors",
  ).flatMap((color) =>
    records(
      field(color, "skus", "variants", "items"),
      "skus",
      "variants",
      "items",
    ).map((variant) => ({ ...color, ...variant })),
  );
  const variantRecords =
    directVariantRecords.length > 0
      ? directVariantRecords
      : colorVariantRecords;
  // A closeout may still expose colors/photos after its last orderable SKU
  // disappears. Preserve that product as archived, without inventing a SKU.
  const hasDirectSku = Boolean(
    field(source, "catalog_sku", "catalog_sku_id", "catalogSku", "sku"),
  );
  const variants = (
    variantRecords.length > 0 ? variantRecords : hasDirectSku ? [source] : []
  ).map((variant) => variantFrom(variant, productId, media));
  const optionNames = Array.from(
    new Set(variants.flatMap((variant) => Object.keys(variant.options))),
  );
  const product: CatalogProduct = {
    attributes: {},
    brand: stringValue(field(source, "brand", "manufacturer")).trim(),
    category,
    decorationAreas: [],
    description:
      stringValue(field(source, "description")).trim() ||
      [1, 2, 3, 4, 5]
        .map((index) =>
          stringValue(
            field(source, `product_description_bullet${index}`),
          ).trim(),
        )
        .filter(Boolean)
        .join(" "),
    externalId,
    id: productId,
    media,
    metadata: {},
    optionNames,
    productType,
    slug: `${title}-${externalId}`
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/(^-|-$)/g, ""),
    sourceId: "customcat",
    status: variants.length > 0 ? "active" : "archived",
    styleCode: externalId,
    tags: [category, productType].filter(Boolean),
    title,
  };

  return { product, variants };
};

const quoteItem = (line: FulfillmentCostQuoteRequest["lines"][number]) => ({
  catalog_sku: line.providerSku,
  quantity: line.quantity,
});

type CustomCatShippingMethod = FulfillmentShippingMethod & {
  quoteId: string;
};

const productMatches = (
  item: ReturnType<typeof productFrom>,
  search: string,
) => {
  const wanted = search.trim().toLowerCase();
  if (!wanted) return true;
  const values = [
    item.product.title,
    item.product.description,
    item.product.category,
    item.product.productType,
    item.product.styleCode,
    item.product.externalId,
    ...item.product.tags,
    ...item.variants.flatMap((variant) => [
      variant.sku,
      variant.supplierSku,
      ...Object.values(variant.options),
    ]),
  ];

  return values.some((value) => value?.toLowerCase().includes(wanted));
};

export const createCustomCatCatalog = (
  config: CustomCatCatalogConfig,
): CustomCatCatalogProvider => {
  const request = createCustomCatRequest(config);
  let taxonomyRequest: Promise<CatalogTaxon[]> | undefined;
  const taxonomy = () => {
    taxonomyRequest ??= request("/catalogcategory", undefined, true).then(
      (payload) =>
        records(payload, "categories", "catalogcategory", "data").flatMap(
          (category) => {
            const name = stringValue(
              field(category, "category", "name"),
            ).trim();
            const slug =
              stringValue(
                field(category, "category_url_slug", "slug"),
              ).trim() || name.toLowerCase().replace(/[^a-z0-9]+/g, "-");
            if (!name || !slug) return [];
            const categoryId = `category:${slug}`;
            const categoryTaxon: CatalogTaxon = {
              externalId: categoryId,
              kind: "category",
              metadata: {},
              name,
              slug,
            };
            const subcategories = field(category, "subcategories");
            const children = Array.isArray(subcategories)
              ? subcategories.flatMap((subcategory) => {
                  const childName = stringValue(subcategory).trim();
                  if (!childName) return [];
                  const childSlug = childName
                    .toLowerCase()
                    .replace(/[^a-z0-9]+/g, "-")
                    .replace(/(^-|-$)/g, "");

                  return [
                    {
                      externalId: `${categoryId}:subcategory:${childSlug}`,
                      kind: "subcategory" as const,
                      metadata: { category: name },
                      name: childName,
                      parentExternalId: categoryId,
                      slug: childSlug,
                    },
                  ];
                })
              : [];

            return [categoryTaxon, ...children];
          },
        ),
    );
    // A failed load is not kept: the next call asks CustomCat again.
    taxonomyRequest.catch(() => {
      taxonomyRequest = undefined;
    });

    return taxonomyRequest;
  };
  const categories = async () => {
    if (config.categories === "all")
      return (await taxonomy())
        .filter(({ kind }) => kind === "category")
        .map(({ name }) => name);
    if (Array.isArray(config.categories) && config.categories.length > 0)
      return config.categories;

    return [config.category ?? DEFAULT_CATEGORY];
  };
  const catalogPage = async (category: string, page: number, limit: number) => {
    const query = new URLSearchParams({
      category,
      limit: String(limit),
      page: String(page),
      ...(config.subcategory ? { subcategory: config.subcategory } : {}),
    });
    const payload = await request(`/catalog?${query}`, undefined, true);

    return records(payload, "products", "catalog", "data").map((product) =>
      productFrom(product, category),
    );
  };
  const shippingMethods = async (
    order: FulfillmentShippingMethodRequest,
  ): Promise<CustomCatShippingMethod[]> => {
    const query = new URLSearchParams({
      country_code: order.recipient.country,
    });
    const payload = await request(`/shipping?${query}`, undefined, true);

    return records(
      payload,
      "shipping",
      "shipping_methods",
      "methods",
      "data",
    ).flatMap((method) => {
      const quoteId = stringValue(field(method, "shipping_id", "id")).trim();
      const name = stringValue(
        field(method, "shipping_method", "method", "name", "title"),
      ).trim();
      if (!quoteId || !name) return [];
      const description = stringValue(
        field(method, "description", "details"),
      ).trim();
      const carrier = stringValue(field(method, "carrier")).trim();

      return [
        {
          ...(carrier ? { carrier } : {}),
          ...(description ? { description } : {}),
          id: name,
          name,
          quoteId,
        },
      ];
    });
  };
  const getSku = async (sku: string) => {
    const payload = await request(
      `/catalog/sku/${encodeURIComponent(sku)}`,
      undefined,
      true,
    );
    const [candidate] = records(payload, "products", "catalog", "data");
    if (!candidate) throw new Error(`CustomCat catalog SKU not found: ${sku}`);
    const externalId = stringValue(
      field(candidate, "catalog_product_id", "product_id", "id", "style_id"),
    ).trim();
    const normalized = externalId ? productFrom(candidate) : null;
    const variant = normalized
      ? normalized.variants.find(({ supplierSku }) => supplierSku === sku)
      : variantFrom(candidate, `customcat:sku:${sku}`, []);
    if (!variant) throw new Error(`CustomCat catalog SKU not found: ${sku}`);

    return { variant };
  };

  return {
    // Product-detail responses omit discontinued variants. The full catalog
    // includes their explicit zero-stock observations and is bounded/paginated.
    getCatalogInventory: async () => {
      const snapshot: { externalId: string; levels: InventoryLevel[] }[] = [];
      for (const category of await categories()) {
        for (let pageNumber = 1; ; pageNumber++) {
          const page = await catalogPage(
            category,
            pageNumber,
            MAX_CATALOG_LIMIT,
          );
          for (const item of page) {
            snapshot.push({
              externalId: item.product.externalId!,
              levels: item.variants.flatMap((variant) => {
                const stock = variant.metadata.supplierStock as {
                  available: boolean | null;
                  observedAt: string | null;
                };
                return stock.available === null
                  ? []
                  : [
                      {
                        sku: variant.supplierSku!,
                        available: stock.available,
                        updatedAt: stock.observedAt ?? undefined,
                      },
                    ];
              }),
            });
          }
          if (page.length < MAX_CATALOG_LIMIT) break;
          if (pageNumber >= MAX_CATALOG_SEARCH_PAGES)
            throw new Error(
              "CustomCat inventory exceeded its defensive page limit",
            );
        }
      }
      return snapshot;
    },
    getProductInventory: async (
      externalId: string,
    ): Promise<InventoryLevel[]> => {
      const payload = await request(
        `/catalog/${encodeURIComponent(externalId)}`,
        undefined,
        true,
      );
      const items = records(payload, "products", "catalog", "data");
      const item = items
        .map((value) => productFrom(value))
        .find((value) => value.product.externalId === externalId);
      if (!item) throw new Error("CustomCat product inventory not found");
      return item.variants.flatMap((variant) => {
        const stock = variant.metadata.supplierStock as {
          available: boolean | null;
          observedAt: string | null;
        };
        return stock.available === null
          ? []
          : [
              {
                sku: variant.supplierSku!,
                available: stock.available,
                updatedAt: stock.observedAt ?? undefined,
              },
            ];
      });
    },
    getInventory: async (skus): Promise<InventoryLevel[]> =>
      Promise.all(
        skus.map(async (sku) => {
          const { variant } = await getSku(sku);

          const stock = variant.metadata.supplierStock as {
            available: boolean | null;
            observedAt: string | null;
          };
          if (stock.available === null)
            throw new Error(
              `CustomCat supplied no stock observation for SKU: ${sku}`,
            );
          return {
            available: stock.available,
            sku,
            updatedAt: stock.observedAt ?? undefined,
          };
        }),
      ),
    getProduct: async (externalId) => {
      const payload = await request(
        `/catalog/${encodeURIComponent(externalId)}`,
        undefined,
        true,
      );
      const [candidate] = records(payload, "products", "catalog", "data");

      return candidate ? productFrom(candidate) : null;
    },
    id: "customcat",
    listTaxonomy: taxonomy,
    listShippingMethods: async (order) =>
      (await shippingMethods(order)).map(
        ({ carrier, description, id, name }) => ({
          ...(carrier ? { carrier } : {}),
          ...(description ? { description } : {}),
          id,
          name,
        }),
      ),
    listProducts: async (
      input = {},
    ): Promise<CatalogPage<ReturnType<typeof productFrom>>> => {
      const limit = Math.min(
        Math.max(input.limit ?? DEFAULT_CATALOG_LIMIT, 1),
        MAX_CATALOG_LIMIT,
      );
      const cursor = Math.max(Number(input.cursor ?? "1") || 1, 1);
      const search = input.search?.trim() ?? "";
      if (search) {
        const products: ReturnType<typeof productFrom>[] = [];
        for (const category of await categories()) {
          let providerPage = 1;
          while (true) {
            const page = await catalogPage(
              category,
              providerPage,
              MAX_CATALOG_LIMIT,
            );
            products.push(
              ...page.filter((item) => productMatches(item, search)),
            );
            if (page.length < MAX_CATALOG_LIMIT) break;
            if (providerPage >= MAX_CATALOG_SEARCH_PAGES)
              throw new Error(
                "CustomCat catalog search exceeded its defensive page limit",
              );
            providerPage += 1;
          }
        }
        const offset = cursor - 1;
        const items = products.slice(offset, offset + limit);

        return {
          items,
          ...(offset + items.length < products.length
            ? { nextCursor: String(offset + items.length + 1) }
            : {}),
        };
      }
      const availableCategories = await categories();
      const cursorParts = (input.cursor ?? "").split(":");
      const categoryIndex = Math.max(
        cursorParts.length > 1 ? Number(cursorParts[0]) || 0 : 0,
        0,
      );
      const providerPage = Math.max(
        cursorParts.length > 1 ? Number(cursorParts[1]) || 1 : cursor,
        1,
      );
      const category = availableCategories[categoryIndex];
      if (!category) return { items: [] };
      const items = await catalogPage(category, providerPage, limit);
      const nextCursor =
        items.length < limit
          ? categoryIndex + 1 < availableCategories.length
            ? `${categoryIndex + 1}:1`
            : undefined
          : `${categoryIndex}:${providerPage + 1}`;

      return {
        items,
        ...(nextCursor ? { nextCursor } : {}),
      };
    },
    quoteOrder: async (order): Promise<FulfillmentCostQuote> => {
      if (order.lines.length === 0)
        throw new Error("CustomCat preflight requires fulfillment lines");
      const uniqueSkus = Array.from(
        new Set(order.lines.map(({ providerSku }) => providerSku)),
      );
      const priced = new Map(
        await Promise.all(
          uniqueSkus.map(async (sku) => {
            const { variant } = await getSku(sku);
            if (!variant.available)
              throw new Error(`CustomCat catalog SKU is unavailable: ${sku}`);
            if (variant.costCents === null || variant.costCents === undefined)
              throw new Error(`CustomCat catalog SKU has no cost: ${sku}`);

            return [sku, variant.costCents] as const;
          }),
        ),
      );
      const itemsCents = order.lines.reduce(
        (total, line) =>
          total + (priced.get(line.providerSku) ?? 0) * line.quantity,
        0,
      );
      const secondSidePrintCount = order.lines.reduce(
        (total, line) =>
          total +
          (line.artwork.some(
            ({ placement }) => placement.trim().toLowerCase() === "front",
          ) &&
          line.artwork.some(
            ({ placement }) => placement.trim().toLowerCase() === "back",
          )
            ? line.quantity
            : 0),
        0,
      );
      const adjustmentsCents = secondSidePrintCount * BACK_PRINT_CENTS;
      const methods = await shippingMethods(order);
      const wantedMethod = order.shippingMethod ?? DEFAULT_SHIPPING_METHOD;
      const shipping = methods.find((method) => {
        return (
          method.id === wantedMethod ||
          method.name.toLowerCase() === wantedMethod.trim().toLowerCase()
        );
      });
      if (!shipping)
        throw new Error(
          `CustomCat shipping method is unavailable: ${wantedMethod}`,
        );
      const shippingQuote = await request(`/shipping/${shipping.quoteId}`, {
        body: JSON.stringify({
          api_key: config.apiKey,
          country_code: order.recipient.country,
          items: order.lines.map(quoteItem),
          state: order.recipient.state ?? "",
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      });
      if (!record(shippingQuote))
        throw new Error("CustomCat shipping quote is malformed");
      const shippingCents = moneyCents(
        field(
          shippingQuote,
          "shipping_cost",
          "shipping",
          "cost",
          "price",
          "amount",
        ),
      );
      if (shippingCents === null)
        throw new Error("CustomCat shipping quote has no cost");
      const totalCents = itemsCents + adjustmentsCents + shippingCents;

      return {
        adjustmentsCents,
        assumptions: [
          "CustomCat catalog costs and shipping are refreshed at authorization time",
          "CustomCat adds $5 per back-printed item",
          "Provider inventory and pricing are not reserved by this preview",
        ],
        currency: "USD",
        itemsCents,
        quotedAt: new Date().toISOString(),
        shippingCents,
        totalCents,
      };
    },
  };
};
