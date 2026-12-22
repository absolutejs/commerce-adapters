// Jobs run once. A job whose result couldn't be reported comes back (the
// server still has it as owed), and running it again would print twice; the
// ledger keeps the result so the bridge reports it again instead.

import type { SendResult } from "@absolutejs/commerce-machines/bridge";

export type JobLedger = {
  /** The result of a job this process already ran, if any. */
  outcome: (jobId: string) => SendResult | undefined;
  remember: (jobId: string, result: SendResult) => void;
  /** The server has the result: nothing more to keep. */
  reported: (jobId: string) => void;
  /** Results still waiting to be reported, oldest first. */
  unreported: () => [string, SendResult][];
};

export const createJobLedger = (max = 1000): JobLedger => {
  const results = new Map<string, { result: SendResult; reported: boolean }>();

  return {
    outcome: (jobId) => results.get(jobId)?.result,
    remember: (jobId, result) => {
      results.set(jobId, { reported: false, result });
      // Oldest first; a reported result is only kept to recognise a stale
      // snapshot that still lists the job.
      while (results.size > max) {
        const oldest = results.keys().next().value;
        if (oldest === undefined) break;
        results.delete(oldest);
      }
    },
    reported: (jobId) => {
      const entry = results.get(jobId);
      if (entry) entry.reported = true;
    },
    unreported: () =>
      [...results]
        .filter(([, entry]) => !entry.reported)
        .map(([jobId, entry]) => [jobId, entry.result]),
  };
};
