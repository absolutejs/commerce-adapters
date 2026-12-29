// Package-owned offline checks. Only static call metadata is inspected.
const targets = [
  { from: "@absolutejs/commerce-wishes", name: "createWishesPayment" },
];
function inspect(input, { absent, unknown }) {
  function commerceWishes({ endpoint, get, errors }) {
    endpoint("transactionUrl");
    endpoint("queryUrl");
    if (
      typeof get("privateKey") === "string" &&
      get("privateKey") === get("publicKey")
    )
      errors.add(
        "Keep the server private key separate from the public collection key",
      );
  }
  commerceWishes(input);
}
export default {
  contract: 1,
  check(context) {
    if (!context.reviewSource)
      return [
        {
          id: "source",
          label: "commerce-wishes diagnostics",
          status: "skip",
          detail: "Use Doctor 0.147.0 or later for package source checks.",
        },
      ];
    return context.reviewSource(targets, inspect);
  },
};
