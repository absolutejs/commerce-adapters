import {
  absent,
  unknown,
  scanCalls,
  type ImportedCall,
} from "@absolutejs/doctor/source";
import type { DiagnosticsProvider, Finding } from "@absolutejs/doctor";
import { dirname } from "node:path";

export { unknown };
export const text = (v: unknown): v is string =>
  typeof v === "string" && !!v.trim();
export const positive = (v: unknown) =>
  typeof v === "number" && Number.isFinite(v) && v > 0;
export const integer = (v: unknown) =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0;
export const flag = (v: unknown) => typeof v === "boolean";
export const callable = (v: unknown) => v === true;
type Check = (
  value: unknown,
  field: string,
  valid: (v: unknown) => boolean,
  optional?: boolean,
) => void;

function sameInstallation(pkg: string, file: string) {
  try {
    return (
      Bun.resolveSync(pkg + "/diagnostics", dirname(file)) === import.meta.path
    );
  } catch {
    return false;
  }
}

export function provider(
  adapter: string,
  targets: Record<string, string[]>,
  inspect: (call: ImportedCall, check: Check) => void,
): DiagnosticsProvider {
  const pkg = "@absolutejs/commerce-" + adapter;
  return {
    contract: 1,
    check(ctx) {
      const findings: Finding[] = [];
      const scan = scanCalls(
        ctx.root,
        (code) => code.includes(pkg),
        (call, { file, id, label }) => {
          if (
            call.from !== pkg ||
            !Object.hasOwn(targets, call.name) ||
            (call.method && !targets[call.name]?.includes(call.method))
          )
            return;
          if (findings.length >= 96) return false;
          const base = {
            id,
            label:
              label.slice(-60) +
              " " +
              call.name +
              (call.method ? "." + call.method : ""),
          };
          if (!sameInstallation(pkg, call.importFile ?? file)) {
            findings.push({
              ...base,
              status: "skip",
              detail:
                "Different adapter installation. Check from its project root.",
            });
            return;
          }
          const issues = new Set<string>();
          let partial = false;
          inspect(call, (value, field, valid, optional) => {
            if (value === unknown || value === undefined) partial = true;
            else if (value === absent ? !optional : !valid(value))
              issues.add(field);
          });
          findings.push({
            ...base,
            ...(issues.size
              ? {
                  status: "fail" as const,
                  detail: "Missing or invalid " + [...issues].join(", "),
                }
              : partial
                ? {
                    status: "skip" as const,
                    detail:
                      "Dynamic adapter options require runtime validation.",
                  }
                : {
                    status: "ok" as const,
                    detail: "Checked static adapter fields.",
                  }),
          });
        },
        ctx.signal,
        {
          followImports: true,
          methods: new Set(Object.values(targets).flat()),
        },
      );
      if (
        scan.truncated ||
        scan.skipped ||
        scan.configIssues ||
        scan.presetWarning ||
        findings.length >= 96
      )
        findings.push({
          id: "partial",
          label: adapter + " discovery",
          status: "warn",
          detail: "Incomplete source scan. Check syntax, size and aliases.",
        });
      if (!findings.length && ctx.scope !== "quick")
        findings.push({
          id: "wiring",
          label: adapter + " wiring",
          status: "skip",
          detail: "No supported calls found.",
        });
      return findings;
    },
  };
}
