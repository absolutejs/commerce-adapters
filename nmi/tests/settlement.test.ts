import { expect, test } from "bun:test";
import { createNmiPayment, fortPointProfile } from "../src";
test("read-only reconciliation requires one matching settled card payment", async () => {
  const action = (type: string, amount = "11.00") =>
    `<action><action_type>${type}</action_type><success>1</success><amount>${amount}</amount></action>`;
  const sale = action("sale"),
    settle = action("settle");
  const report = `<nm_response><transaction><transaction_id>42</transaction_id><transaction_type>cc</transaction_type><order_id>merchant</order_id><cc_number>PRIVATE_MARKER</cc_number><currency>USD</currency><condition>complete</condition>${sale}${settle}</transaction></nm_response>`;
  let xml = report;
  const client = createNmiPayment({
    profile: fortPointProfile,
    queryKey: "local",
    fetchImpl: async (url, init) => {
      expect(String(url)).toEndWith("/api/query.php");
      expect(String(init?.body)).toContain("transaction_id=42");
      return new Response(xml);
    },
  });
  const read = async (body = report) => {
    xml = body;
    const result = await client.readSettlement("42");
    expect(JSON.stringify(result)).not.toContain("PRIVATE_MARKER");
    return result;
  };
  expect(await read()).toEqual({
    provider: "nmi",
    reference: "42",
    paymentId: "42",
    merchantOrderId: "merchant",
    currency: "USD",
    amountCents: 1100,
    state: "paid",
  });
  expect(
    (
      await read(
        report.replace(settle, "").replace("complete", "pendingsettlement"),
      )
    ).state,
  ).toBe("pending");
  for (const type of ["void", "refund", "chargeback"])
    expect(
      (await read(report.replace(settle, settle + action(type)))).state,
    ).toBe("reversed");
  for (const body of [
    "",
    report + report,
    report.replace("42", "99"),
    report.replace("USD", "EUR"),
    report.replace(sale, sale + sale),
    report.replace(settle, ""),
    report.replace("11.00", "-11.00"),
    report.replace("11.00", "11.001"),
    report.replace(settle, action("settle", "10.99")),
    report.replace(sale, action("auth")),
    report.replace("merchant", "x</order_id><order_id>y"),
    report.replace("</transaction>", ""),
  ])
    // Never paid: either a settlement that isn't "paid", or a report that
    // couldn't be read at all (thrown, which commerce treats as unavailable).
    expect(
      await read(body).then(
        (settlement) => settlement.state,
        () => "unreadable",
      ),
    ).not.toBe("paid");
  // No query key: thrown with what it means, so commerce health records it.
  expect(
    await createNmiPayment({ profile: fortPointProfile })
      .readSettlement("42")
      .catch((error: unknown) => error),
  ).toMatchObject({ commerceFailure: "credentials" });
});
