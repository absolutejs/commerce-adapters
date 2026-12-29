import { check, cents, id, money, digest, type Client } from "./client";
import { date } from "./vault";
import type { PaymentDispute } from "@absolutejs/commerce";
export function operations(api: Client) {
  const { request, once, dba } = api;
  async function chargeback(ref: string) {
    const r = await request("/reporting/chargeback/" + id(ref));
    check(
      id(r.id) === id(ref) && id(r.dba?.id) === String(dba.id),
      "chargeback_mismatch",
    );
    return r;
  }
  async function readDispute(ref: string): Promise<PaymentDispute> {
    const r = await chargeback(ref);
    const status = String(r.status).toLowerCase();
    check(
      ["won", "lost", "needs_response", "under_review"].includes(status) &&
        typeof r.reason?.code === "string",
      "unmapped_dispute",
    );
    return {
      providerDisputeId: id(ref),
      providerPaymentId: id(r.gateway?.id),
      amountCents: cents(r.amount),
      currency: "USD",
      reason: r.reason.code,
      status,
      evidenceDueAt: null,
    };
  }
  async function evidenceCase(ref: string, caseId: string) {
    const r = await chargeback(ref);
    check(
      Array.isArray(r.cases) &&
        r.cases.some((item: any) => id(item.id) === id(caseId)),
      "unknown_case",
    );
    return "/reporting/chargeback/" + id(ref) + "/dispute/" + id(caseId);
  }
  async function stageEvidence(
    ref: string,
    caseId: string,
    key: string,
    files: File[],
  ) {
    const base = await evidenceCase(ref, caseId);
    check(
      files.length > 0 &&
        files.every(
          (f) =>
            f.size > 0 &&
            ["application/pdf", "image/png", "image/jpeg"].includes(f.type),
        ),
      "invalid_evidence",
    );
    const hashes = await Promise.all(
      files.map(async (f) =>
        digest([
          f.name,
          f.type,
          Buffer.from(await f.arrayBuffer()).toString("base64"),
        ]),
      ),
    );
    return once("evidence", key, { base, hashes }, async () => {
      const ids: string[] = [];
      for (const f of files) {
        const data = new FormData();
        data.append("", f, f.name);
        const upload = await request("/attachment/upload/temporary", data);
        check(
          typeof upload.id === "string" && /^[a-zA-Z0-9_-]+$/.test(upload.id),
        );
        ids.push(upload.id);
      }
      const r = await request(base + "/create", ids);
      check(
        typeof r.disputeId === "string" && /^[a-zA-Z0-9_-]+$/.test(r.disputeId),
      );
      return { base, disputeId: String(r.disputeId), fileIds: ids };
    });
  }
  async function submitEvidence(ref: string, caseId: string, stageKey: string) {
    const base = await evidenceCase(ref, caseId);
    const staged = await api.read<{ base: string; disputeId: string }>(
      "evidence",
      stageKey,
    );
    check(staged.base === base, "case_mismatch");
    return once("submit", staged.disputeId, staged, async () => ({
      attachmentId: id(
        (await request(base + "/submit/" + staged.disputeId, {})).id,
      ),
    }));
  }
  async function achForm(amountCents: number, memo: string, returnUrl: string) {
    const r = await request("/ach/hosted-form", {
      dba,
      amount: Number(money(amountCents)),
      memo,
      lock: ["amount", "memo"],
      returnUrl: api.local(returnUrl),
    });
    return api.form(r.url, "/ach/public/form");
  }
  async function readAch(ref: string) {
    const r = await request("/ach/" + id(ref));
    check(
      id(r.dba?.id) === String(dba.id) && id(r.id) === id(ref),
      "ach_mismatch",
    );
    return {
      id: id(r.id),
      amountCents: cents(r.amount),
      status: r.transactionStatus == null ? null : String(r.transactionStatus),
      memo: String(r.memo ?? ""),
    };
  }
  async function reports(
    kind: "batches" | "payouts",
    from: string,
    to: string,
    page = 1,
  ) {
    check(date(from) <= date(to), "invalid_range");
    const field = kind === "batches" ? "date" : "processingDate";
    const route = kind === "batches" ? "batches" : "payouts/acq";
    const r = await request(
      "/reporting/" +
        route +
        "/" +
        dba.id +
        "?filter[" +
        field +
        "][gte]=" +
        from +
        "&filter[" +
        field +
        "][lte]=" +
        to +
        "&page=" +
        id(page),
    );
    check(Array.isArray(r.items));
    return {
      pages: Number(r._meta?.pageCount),
      items: r.items.map((x) =>
        kind === "batches"
          ? {
              id: id(x.id),
              date: date(x.batch.date),
              amount: String(x.amount),
              type: String(x.type),
              reference: String(x.referenceNumber),
            }
          : {
              date: date(x.processingDate),
              deposit: String(x.deposit),
              fees: String(x.feeTotalAmount),
            },
      ),
    };
  }
  return {
    readDispute,
    stageEvidence,
    submitEvidence,
    achForm,
    readAch,
    reports,
  };
}
