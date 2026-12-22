// Health for the machines a shop sends work to through its bridge agents.
//
// Everything is read from the bridge store when a check runs: which bridges
// are online, what each one says it can't do right now (a port it couldn't
// listen on), and how its jobs went. Nothing polls.

import type {
  CheckResult,
  HealthCheckDefinition,
  HealthDescription,
  HealthStatus,
} from "@absolutejs/health";
import type { BridgeJob, BridgeStore } from "./bridge";

export type MachineHealthCheckName = "machines_bridges" | "machines_jobs";

export type MachineHealthOptions = {
  store: BridgeStore;
  /** The bridge ids to judge, e.g. every shop computer registered. */
  bridges: () => readonly string[] | Promise<readonly string[]>;
  /** A job still queued this long while its bridge is online is stuck.
   *  Default 10 min. */
  stuckAfterMs?: number;
  /** A job claimed this long without a report warns. Default 15 min. */
  claimedAfterMs?: number;
  /** Failed jobs in a row, newest first, that fail the check. Default 3. */
  failAfter?: number;
  /** Failures older than this don't warn. Default 1 hour. */
  windowMs?: number;
  /** Jobs read per bridge. Default 50. */
  jobsPerBridge?: number;
  now?: () => number;
  /** Leave out checks for parts the app doesn't use. */
  exclude?: readonly MachineHealthCheckName[];
  /** Per check: change its title, impact, audience, group or summary. */
  describe?: Partial<
    Record<MachineHealthCheckName, Partial<HealthDescription>>
  >;
};

const SOURCE = "@absolutejs/commerce-machines";
const MINUTE = 60_000;
const SEVERITY: Record<HealthStatus, number> = { fail: 2, pass: 0, warn: 1 };

const verdict = (
  status: HealthStatus,
  message: string,
  observed?: Record<string, unknown>,
): CheckResult => ({ message, status, ...(observed && { observed }) });

const plural = (count: number, one: string, many = `${one}s`) =>
  `${count} ${count === 1 ? one : many}`;

const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

const ago = (now: number, at: string | undefined) => {
  if (!at) return "never";
  const minutes = Math.max(0, Math.round((now - Date.parse(at)) / MINUTE));
  return minutes < 1 ? "just now" : `${minutes} min ago`;
};

/** The worst finding decides; each one is said, worst first. */
const combine = (
  findings: { status: HealthStatus; message: string }[],
  passMessage: string,
  observed: Record<string, unknown>,
): CheckResult => {
  const bad = findings
    .filter((finding) => finding.status !== "pass")
    .sort((left, right) => SEVERITY[right.status] - SEVERITY[left.status]);
  const [worst] = bad;
  if (!worst) return verdict("pass", passMessage, observed);
  return verdict(
    worst.status,
    bad.map((finding) => finding.message).join("; "),
    observed,
  );
};

export const createMachineHealthChecks = (options: MachineHealthOptions) => {
  const now = options.now ?? Date.now;
  const stuckAfterMs = options.stuckAfterMs ?? 10 * MINUTE;
  const claimedAfterMs = options.claimedAfterMs ?? 15 * MINUTE;
  const failAfter = options.failAfter ?? 3;
  const windowMs = options.windowMs ?? 60 * MINUTE;
  const jobsPerBridge = options.jobsPerBridge ?? 50;
  const excluded = new Set(options.exclude ?? []);
  const checks: HealthCheckDefinition[] = [];

  const add = (
    name: MachineHealthCheckName,
    description: Omit<HealthDescription, "impact"> &
      Partial<Pick<HealthDescription, "impact">>,
    check: () => Promise<CheckResult>,
  ) => {
    if (excluded.has(name)) return;
    checks.push({
      check: async () => {
        try {
          return await check();
        } catch (error) {
          return verdict(
            "warn",
            `Couldn't read the bridge store: ${errorMessage(error)}`,
          );
        }
      },
      describe: {
        audience: "team",
        impact: "degraded",
        ...description,
        ...options.describe?.[name],
        source: SOURCE,
      },
      kind: "readiness",
      name,
    });
  };

  add(
    "machines_bridges",
    {
      summary:
        "Shop computers that run the bridge agent. Offline with work waiting means nothing reaches the machines; a port the agent couldn't listen on means machine status stops arriving.",
      title: "Shop bridges",
    },
    async () => {
      const ids = await options.bridges();
      const at = now();
      const findings = await Promise.all(
        ids.map(async (id) => {
          const status = await options.store.status(id);
          const waiting = status.online
            ? 0
            : ((await options.store.pending?.(id))?.length ?? 0);
          if (!status.online && !status.lastSeen)
            return {
              id,
              kind: "offline" as const,
              message: `bridge ${id} has never connected`,
              status: waiting > 0 ? ("fail" as const) : ("warn" as const),
              waiting,
            };
          if (!status.online)
            return {
              id,
              kind: "offline" as const,
              message: `bridge ${id} offline since ${ago(at, status.lastSeen)}${waiting > 0 ? ` with ${plural(waiting, "job")} waiting` : ""}`,
              status: waiting > 0 ? ("fail" as const) : ("warn" as const),
              waiting,
            };
          const problems = status.info?.problems ?? [];
          return problems.length > 0
            ? {
                id,
                kind: "problems" as const,
                message: `bridge ${id}: ${problems.join("; ")}`,
                status: "warn" as const,
                waiting,
              }
            : {
                id,
                kind: "ok" as const,
                message: "",
                status: "pass" as const,
                waiting,
              };
        }),
      );
      return combine(
        findings,
        ids.length === 0
          ? "No bridges registered"
          : `${plural(ids.length, "bridge")} online`,
        {
          bridges: ids.length,
          offline: findings
            .filter((finding) => finding.kind === "offline")
            .map((finding) => finding.id),
          waiting: findings.reduce((sum, finding) => sum + finding.waiting, 0),
          withProblems: findings
            .filter((finding) => finding.kind === "problems")
            .map((finding) => finding.id),
        },
      );
    },
  );

  add(
    "machines_jobs",
    {
      summary:
        "Files sent to machines through a bridge. Jobs stuck in the queue, claimed and never reported, or failing in a row mean work isn't reaching the machines.",
      title: "Machine jobs",
    },
    async () => {
      const list = options.store.list;
      if (!list)
        return verdict(
          "pass",
          "The bridge store can't list jobs, so there is nothing to judge",
        );
      const ids = await options.bridges();
      const at = now();
      const findings: { status: HealthStatus; message: string }[] = [];
      const counts = { claimedTooLong: 0, failedInRow: 0, stuck: 0 };
      for (const id of ids) {
        const [jobs, status] = await Promise.all([
          list(id, jobsPerBridge),
          options.store.status(id),
        ]);
        const stuck = jobs.filter(
          (job) =>
            job.status === "queued" &&
            status.online &&
            at - Date.parse(job.createdAt) > stuckAfterMs,
        );
        const claimed = jobs.filter(
          (job) =>
            job.status === "claimed" &&
            job.claimedAt !== undefined &&
            at - Date.parse(job.claimedAt) > claimedAfterMs,
        );
        const finished = jobs
          .filter((job) => job.status === "done" || job.status === "failed")
          .sort((left, right) =>
            (right.finishedAt ?? "").localeCompare(left.finishedAt ?? ""),
          );
        const firstSuccess = finished.findIndex((job) => job.status === "done");
        const inRow = finished.slice(
          0,
          firstSuccess === -1 ? finished.length : firstSuccess,
        );
        const recentFailures = finished.filter(
          (job) =>
            job.status === "failed" &&
            job.finishedAt !== undefined &&
            at - Date.parse(job.finishedAt) <= windowMs,
        );
        const lastError = (job: BridgeJob | undefined) =>
          job?.result && !job.result.ok ? `: ${job.result.error}` : "";
        counts.stuck += stuck.length;
        counts.claimedTooLong += claimed.length;
        counts.failedInRow = Math.max(counts.failedInRow, inRow.length);
        if (stuck.length > 0)
          findings.push({
            message: `${plural(stuck.length, "job")} queued for bridge ${id} for over ${Math.round(stuckAfterMs / MINUTE)} min while it is online`,
            status: "fail",
          });
        if (inRow.length >= failAfter)
          findings.push({
            message: `the last ${plural(inRow.length, "job")} on bridge ${id} failed${lastError(inRow[0])}`,
            status: "fail",
          });
        else if (recentFailures.length > 0)
          findings.push({
            message: `${plural(recentFailures.length, "job")} on bridge ${id} failed in the last ${Math.round(windowMs / MINUTE)} min${lastError(recentFailures[0])}`,
            status: "warn",
          });
        if (claimed.length > 0)
          findings.push({
            message: `${plural(claimed.length, "job")} on bridge ${id} claimed over ${Math.round(claimedAfterMs / MINUTE)} min ago and never reported`,
            status: "warn",
          });
      }
      return combine(findings, "Machine jobs are going through", {
        bridges: ids.length,
        ...counts,
      });
    },
  );

  return checks;
};
