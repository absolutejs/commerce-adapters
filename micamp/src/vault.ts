import { check, money, cents, id, type Client } from "./client";
import type { RecurringScheduleInput } from "@absolutejs/commerce";
export type ScheduleInput = RecurringScheduleInput;
export function date(x: string) {
  check(
    typeof x === "string" &&
      /^\d{4}-\d\d-\d\d$/.test(x) &&
      Number.isFinite(Date.parse(x)) &&
      new Date(x).toISOString().slice(0, 10) === x,
    "invalid_date",
  );
  return x;
}
function validate(
  s: Omit<ScheduleInput, "idempotencyKey" | "customerId" | "cardId">,
) {
  money(s.amountCents);
  check(
    typeof s.name === "string" &&
      s.name.trim() &&
      Number.isSafeInteger(s.maxPayments) &&
      s.maxPayments > 0 &&
      date(s.start) <= date(s.end) &&
      ["day", "week", "month", "year"].includes(s.interval),
    "invalid_schedule",
  );
}
export function vault(api: Client) {
  const { request, dba, terminal, once } = api;
  const path = (customerId: string) => "/customer-vault/" + id(customerId);
  async function customer(customerId: string) {
    const r = await request(path(customerId));
    check(
      id(r.dba?.id) === String(dba.id) && id(r.id) === id(customerId),
      "customer_mismatch",
    );
  }
  async function card(customerId: string, cardId: string) {
    await customer(customerId);
    const r = await request(path(customerId) + "/card/" + id(cardId));
    check(
      id(r.id) === id(cardId) && r.status === "Active" && r.archived === "No",
      "inactive_card",
    );
    return r;
  }
  async function beginEnrollment(input: {
    idempotencyKey: string;
    firstName: string;
    lastName: string;
    email: string;
    returnUrl: string;
  }) {
    const { idempotencyKey, firstName, lastName, email } = input;
    const returnUrl = api.local(input.returnUrl);
    check(
      firstName.trim() && lastName.trim() && email.trim(),
      "customer_required",
    );
    const profile = { dba, firstName, lastName, email };
    const customerId = await once(
      "customer",
      idempotencyKey,
      profile,
      async () => {
        const r = await request("/customer-vault", profile);
        check(id(r.dba?.id) === String(dba.id), "customer_mismatch");
        return id(r.id);
      },
    );
    const r = await request("/customer-vault-card/form", {
      terminal,
      dba,
      customerVault: { id: Number(customerId) },
      returnUrl,
      returnUrlNavigation: "self",
    });
    return { customerId, url: api.form(r.url, "/customerVault/public/form") };
  }
  function schedule(r: Record<string, any>, customerId: string) {
    check(
      id(r.terminal?.id) === String(terminal.id) &&
        id(r.customer?.id) === id(customerId) &&
        r.execute?.frequency === 1,
      "schedule_mismatch",
    );
    const s = {
      id: id(r.id),
      customerId,
      cardId: id(r.customer.card?.id),
      name: String(r.name ?? ""),
      amountCents: cents(r.amount),
      interval: r.execute.period as ScheduleInput["interval"],
      start: date(r.valid?.from),
      end: date(r.valid?.to),
      maxPayments: Number(r.payment?.max),
      next: r.payment.next == null ? null : date(r.payment.next),
      last: r.payment.last == null ? null : date(r.payment.last),
      active: r.status === "Active" && r.archived === "No",
    };
    validate(s);
    return s;
  }
  async function retrieveSchedule(customerId: string, scheduleId: string) {
    await customer(customerId);
    const s = schedule(
      await request(path(customerId) + "/recurring-payment/" + id(scheduleId)),
      customerId,
    );
    check(s.id === id(scheduleId), "schedule_mismatch");
    return s;
  }
  async function createSchedule(input: ScheduleInput) {
    validate(input);
    const {
      customerId,
      cardId,
      interval,
      start,
      end,
      maxPayments,
      name,
      amountCents,
      idempotencyKey,
    } = input;
    const body = {
      name,
      amount: Number(money(amountCents)),
      execute: { frequency: 1, period: interval },
      valid: { from: start, to: end },
      payment: { max: maxPayments },
      terminal,
      dba,
      customer: {
        id: Number(id(customerId)),
        card: { id: Number(id(cardId)) },
      },
    };
    await card(customerId, cardId);
    return once("schedule", idempotencyKey, body, async () => {
      const r = await request(path(customerId) + "/recurring-payment", body);
      const s = await retrieveSchedule(customerId, id(r.id));
      check(
        s.active &&
          s.cardId === cardId &&
          s.amountCents === amountCents &&
          s.interval === interval &&
          s.start === start &&
          s.end === end &&
          s.maxPayments === maxPayments &&
          s.name === name,
        "schedule_mismatch",
      );
      return s;
    });
  }
  async function updateSchedule(
    customerId: string,
    scheduleId: string,
    key: string,
    name: string,
    amountCents: number,
  ) {
    check(name.trim(), "invalid_schedule");
    const body = { name, amount: money(amountCents) };
    return once(
      "schedule-change",
      key,
      { customerId, scheduleId, body },
      async () => {
        const before = await retrieveSchedule(customerId, scheduleId);
        check(before.active, "inactive_schedule");
        await request(
          path(customerId) + "/recurring-payment/" + id(scheduleId),
          body,
          "PUT",
        );
        const s = await retrieveSchedule(customerId, scheduleId);
        check(
          s.active &&
            s.name === name &&
            s.amountCents === amountCents &&
            s.cardId === before.cardId,
          "schedule_mismatch",
        );
        return s;
      },
    );
  }
  async function listSchedules(customerId: string, page = 1) {
    await customer(customerId);
    const r = await request(
      path(customerId) + "/recurring-payments?page=" + id(page),
    );
    check(Array.isArray(r.items));
    return {
      items: r.items.map((x) => schedule(x, customerId)),
      pages: Number(r._meta?.pageCount),
    };
  }
  async function paySavedCard(input: {
    customerId: string;
    cardId: string;
    amountCents: number;
    idempotencyKey: string;
    authorizeOnly?: boolean;
  }) {
    const { customerId, cardId, idempotencyKey, authorizeOnly } = input;
    const amount = money(input.amountCents);
    const saved = await card(customerId, cardId);
    check(
      typeof saved.token === "string" && saved.token.length,
      "invalid_card",
    );
    const externalId = api.keyFor("saved", idempotencyKey);
    return once("saved", idempotencyKey, input, async () => {
      const r = await request(
        authorizeOnly ? "/payment/auth" : "/payment/sale",
        {
          terminal,
          amount,
          externalId,
          source: "Internet",
          level: 1,
          card: { token: saved.token, store: "Yes" },
        },
      );
      check(
        id(r.terminal?.id) === String(terminal.id) &&
          r.type === "Auth" &&
          r.externalId === externalId &&
          cents(r.amount) === input.amountCents,
        "transaction_mismatch",
      );
      return {
        transactionId: id(r.id),
        externalId,
        status: String(r.status?.status),
        captured: r.captured === true,
      };
    });
  }
  type EnrollmentInput = Omit<ScheduleInput, "cardId" | "customerId"> & {
    firstName: string;
    lastName: string;
    email: string;
    returnUrl: string;
    consentReference: string;
  };
  async function beginSubscription(input: EnrollmentInput) {
    const {
      name,
      amountCents,
      start,
      end,
      interval,
      maxPayments,
      idempotencyKey,
      consentReference,
    } = input;
    const plan = { name, amountCents, start, end, interval, maxPayments };
    validate(plan);
    check(consentReference?.trim(), "consent_required");
    const enrollmentId = api.keyFor("enrollment", idempotencyKey);
    const bound = await once("plan", enrollmentId, input, async () => ({
      ...plan,
      consentReference,
    }));
    const form = await beginEnrollment(input);
    await once(
      "enrollment",
      enrollmentId,
      { customerId: form.customerId, ...bound },
      async () => ({ customerId: form.customerId, ...plan }),
    );
    return { ...form, enrollmentId };
  }
  async function finishSubscription(
    enrollmentId: string,
    customerId: string,
    cardId: string,
  ) {
    const plan = await api.read<
      Omit<ScheduleInput, "cardId" | "idempotencyKey">
    >("enrollment", enrollmentId);
    check(id(customerId) === plan.customerId, "enrollment_mismatch");
    return createSchedule({
      ...plan,
      cardId: id(cardId),
      idempotencyKey: enrollmentId,
    });
  }
  return {
    beginSubscription,
    finishSubscription,
    beginEnrollment,
    createSchedule,
    retrieveSchedule,
    listSchedules,
    updateSchedule,
    paySavedCard,
  };
}
