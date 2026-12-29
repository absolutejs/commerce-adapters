import {
  mkdtempSync,
  mkdirSync,
  symlinkSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import type { DiagnosticsProvider } from "@absolutejs/doctor";
const cases: Record<string, [string, string, string, string][]> = {
  customcat: [
    [
      "createCustomCatCatalog",
      "({apiKey:'x',timeoutMs:1})",
      "({apiKey:'x',timeoutMs:-1})",
      "timeoutMs",
    ],
    [
      "createCustomCatFulfillment",
      "({apiKey:'x'}).getOrder('42')",
      "({apiKey:'x'}).getOrder('..')",
      "order ID",
    ],
    [
      "createCustomCatFulfillment",
      "({apiKey:'x'}).submitOrder({externalOrderId:'42',lines:[{}]})",
      "({apiKey:'x'}).submitOrder({externalOrderId:'42',lines:[]})",
      "lines",
    ],
    ...[
      "createCustomCatEffectAdapterDriver",
      "createCustomCatEffectQueryDriver",
    ].map((name): [string, string, string, string] => [
      name,
      "(key=>provider)",
      "(false)",
      "providerForKey",
    ]),
  ],
  dubow: [
    [
      "createDubowClient",
      "({userId:1,password:'x'})",
      "({userId:0,password:'x'})",
      "userId",
    ],
    [
      "createDubowCatalog",
      "({userId:1,password:'x'})",
      "({userId:1,password:''})",
      "password",
    ],
    [
      "createDubowFulfillment",
      "({userId:1,password:'x'},{customerId:2,contactId:3,shipMethod:'a'}).getOrder('12')",
      "({userId:1,password:'x'},{}).getOrder('0')",
      "order ID",
    ],
    [
      "createDubowFulfillment",
      "({userId:1,password:'x',sandbox:true},{customerId:2,contactId:3,shipMethod:'a'}).submitOrder({sandbox:true})",
      "({userId:1,password:'x'},{}).submitOrder({sandbox:true})",
      "sandbox configuration",
    ],
  ],
  easypost: [
    "buyLabel",
    "inspectLabel",
    "track",
    "rates",
    "buyCheapestLabel",
  ].map((method) => {
    const args =
      method === "track"
        ? ["'t'", "''"]
        : method.endsWith("Label") && method !== "buyCheapestLabel"
          ? ["{shipmentId:'s',rateId:'r'}", "{shipmentId:'s'}"]
          : [
              "{parcel:{lengthIn:1,widthIn:1,heightIn:1,weightOz:1}}",
              "{parcel:{weightOz:0}}",
            ];
    const prefix = "({apiKey:'x'})." + method + "(";
    return [
      "createEasyPostProvider",
      prefix + args[0] + ")",
      prefix + args[1] + ")",
      method === "track"
        ? "trackingNumber"
        : args[0]!.includes("parcel")
          ? "parcel.weightOz"
          : "rateId",
    ];
  }),
  nmi: [
    [
      "createNmiPayment",
      "({profile:{gatewayBase:'https://gateway.example',features:['query']},queryKey:'q'})",
      "({profile:{gatewayBase:'https://gateway.example/path',features:[]}})",
      "gatewayBase",
    ],
    ...["readSettlement", "queryTransaction", "queryTransactionByOrderId"].map(
      (method): [string, string, string, string] => [
        "createNmiPayment",
        "({profile:{gatewayBase:'https://gateway.example',features:['query']},queryKey:'q'})." +
          method +
          "('1')",
        "({profile:{gatewayBase:'https://gateway.example',features:[]}})." +
          method +
          "('1')",
        "queryKey",
      ],
    ),
  ],
  stripe: [
    [
      "createStripePayment",
      "({secretKey:'x',webhookSecrets:['a']})",
      "({secretKey:'x',webhookSecrets:[]})",
      "signing secret",
    ],
    [
      "createStripePayment",
      "({secretKey:'x',webhookSecret:'a'}).refundBySession('s','k',30)",
      "({secretKey:'x',webhookSecret:'a'}).refundBySession('s','k',0)",
      "amountCents",
    ],
    [
      "createStripePayment",
      "({secretKey:'x',webhookSecret:'a'}).readSubscription('s')",
      "({secretKey:'x',webhookSecret:'a'}).readSubscription('')",
      "subscription ID",
    ],
    [
      "createStripeWebhookEndpointManager",
      "({secretKey:'x'}).create({url:'https://example.org',enabledEvents:['*']})",
      "({secretKey:'x'}).create({url:'http://example.org',enabledEvents:[]})",
      "enabledEvents",
    ],
    ["verifyStripeWebhookSigningSecret", "('x')", "('')", "signing secret"],
  ],
};
const root = mkdtempSync(join(tmpdir(), "adapter-doctor-"));
try {
  const { name } = await Bun.file(join(process.cwd(), "package.json")).json();
  mkdirSync(join(root, "node_modules/@absolutejs"), { recursive: true });
  symlinkSync(process.cwd(), join(root, "node_modules", name));
  const provider: DiagnosticsProvider = (
    await import(Bun.resolveSync(name + "/diagnostics", root))
  ).default;
  assert.equal(provider.contract, 1);
  const examples = cases[name.split("-").at(-1)]!;
  for (const [api, good, bad, field] of examples) {
    for (const suffix of [
      good,
      bad,
      api === "createDubowFulfillment" ? "(dynamic,options)" : "(dynamic)",
    ]) {
      writeFileSync(
        join(root, "app.ts"),
        "import {" +
          api +
          " as factory} from '" +
          name +
          "'; throw Error('never run'); factory" +
          suffix.replaceAll("'x'", "'private-canary'"),
      );
      const findings = await provider.check({
        root,
        scope: "focused",
        signal: new AbortController().signal,
        capabilities: ["local"],
      });
      const info = JSON.stringify(findings);
      assert(!info.includes("private-canary"));
      assert(findings.length, api);
      if (suffix === bad)
        assert(
          findings.some((f) => f.status === "fail" && f.detail.includes(field)),
          field + info,
        );
      else
        assert(
          findings.every((f) => f.status === (suffix === good ? "ok" : "skip")),
          api + info,
        );
    }
  }
  console.log(name, examples.length * 3, "offline diagnostics examples passed");
} finally {
  rmSync(root, { recursive: true, force: true });
}
