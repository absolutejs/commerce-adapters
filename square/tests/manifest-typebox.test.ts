import { describe, expect, test } from "bun:test";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { manifest } from "../src/manifest";

describe("manifest schemas are typebox 1.x", () => {
  test("settings is a typebox object", () => {
    expect(Type.IsObject(manifest.settings)).toBe(true);
  });

  test("every implementation's settings is a typebox object", () => {
    for (const implementation of manifest.implements) {
      if (implementation.settings === undefined) continue;
      expect({
        contract: implementation.contract,
        isObject: Type.IsObject(implementation.settings),
      }).toEqual({ contract: implementation.contract, isObject: true });
    }
  });

  test("every tool input is a typebox object or union", () => {
    for (const [name, tool] of Object.entries(manifest.tools)) {
      expect({
        name,
        isTypebox: Type.IsObject(tool.input) || Type.IsUnion(tool.input),
      }).toEqual({ name, isTypebox: true });
    }
  });
});

test("the terminal's environment setting defaults to production", () => {
  const [implementation] = manifest.implements;
  expect(implementation?.settings).toBeDefined();
  if (implementation?.settings === undefined) return;
  expect(Value.Default(implementation.settings, {})).toEqual({
    environment: "production",
  });
});
