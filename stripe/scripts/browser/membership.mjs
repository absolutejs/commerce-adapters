import { drizzle } from "drizzle-orm/pglite";
import { PgDialect, getTableConfig } from "drizzle-orm/pg-core";
import * as schema from "@absolutejs/commerce/drizzle";
import { eq } from "drizzle-orm";
import assert from "node:assert/strict";

// Use only the published Drizzle tables touched by this disposable membership.
export async function membership(pg, provider, sub, price) {
  const dialect = new PgDialect();
  for (const table of [
    schema.commercePaymentInstallations,
    schema.commerceMemberships,
    schema.commerceMembershipAccounts,
    schema.commerceMembershipActions,
    schema.commerceMembershipChanges,
    schema.commerceMembershipCollections,
    schema.commerceMembershipInvoices,
  ]) {
    const { name, columns, indexes } = getTableConfig(table);
    const defs = columns.map((c) => {
      const d = c.default;
      const value =
        d === undefined
          ? ""
          : " default " +
            (d?.queryChunks
              ? dialect.sqlToQuery(d).sql
              : "'" +
                (typeof d === "object"
                  ? JSON.stringify(d)
                  : String(d)
                ).replaceAll("'", "''") +
                "'");
      return (
        '"' +
        c.name +
        '" ' +
        c.getSQLType() +
        value +
        (c.primary ? " primary key" : "") +
        (c.notNull ? " not null" : "")
      );
    });
    for (const { config } of indexes)
      if (config.unique && !config.where)
        defs.push(
          "unique (" + config.columns.map((c) => c.name).join(",") + ")",
        );
    await pg.exec("create table " + name + " (" + defs.join(",") + ")");
  }
  const db = drizzle({ client: pg });
  const scope = {
    ownerKey: "browser",
    installationId: crypto.randomUUID(),
    customerId: crypto.randomUUID(),
    planId: "monthly",
  };
  await db
    .insert(schema.commercePaymentInstallations)
    .values({
      id: scope.installationId,
      owner_key: scope.ownerKey,
      provider: "stripe",
      label: "browser",
      secret_alias: "local",
      webhook_secret_alias: "local",
      status: "enabled",
    });
  await schema.bindMembership(
    db,
    {
      ...scope,
      provider: "stripe",
      providerCustomerId: sub.customer,
      subscriptionId: sub.id,
      priceId: price.id,
      renewal: { currency: price.currency, maximum: price.unit_amount },
    },
    provider,
  );
  assert((await schema.reconcileMembership(db, scope, provider)).active);
  const self = schema.createMembershipSelfService(db, {
    identify: async () => scope,
    resolve: async () => provider,
    catalog: async () => {
      throw Error("Unexpected plan change");
    },
  });
  return {
    self,
    async action(id) {
      const [row] = await db
        .select()
        .from(schema.commerceMembershipActions)
        .where(eq(schema.commerceMembershipActions.id, id));
      assert(row?.action.kind === "card");
      return { status: row.status, setupId: row.action.setupId };
    },
  };
}
