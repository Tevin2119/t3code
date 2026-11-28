import type { RuntimeMode, ServerProvider } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  draftRuntimeModeLimitsInstance,
  draftSupportedRuntimeModes,
  providerRuntimeModeRefusal,
  providerThreadRuntimeMode,
  resolveCompatibleRuntimeMode,
  resolveRuntimeModeOptions,
  runtimeModeOptions,
} from "./runtimeModeConfig";

describe("draftSupportedRuntimeModes", () => {
  const supervisedOnly = {
    instanceId: "fx",
    supportedRuntimeModes: ["approval-required"],
  } as const;
  const noAuto = {
    instanceId: "muse",
    supportedRuntimeModes: ["approval-required", "full-access"],
  } as const;
  const everyMode = { instanceId: "codex" };
  const providers = [supervisedOnly, noAuto, everyMode];

  it.each([
    { label: "one provider that supports it", selections: [supervisedOnly, noAuto] },
    { label: "a provider that reports no modes", selections: [supervisedOnly, everyMode] },
  ])("shows Full access when a multi-model draft includes $label", ({ selections }) => {
    const modes = draftSupportedRuntimeModes(
      supervisedOnly.supportedRuntimeModes,
      selections,
      providers,
    );
    expect(resolveCompatibleRuntimeMode("full-access", modes).mode).toBe("full-access");
  });

  it("falls back only when no selected provider can run the mode", () => {
    const modes = draftSupportedRuntimeModes(undefined, [supervisedOnly, noAuto], providers);
    expect(resolveCompatibleRuntimeMode("auto", modes).mode).toBe("approval-required");
  });
});

describe("draftRuntimeModeLimitsInstance", () => {
  const claude = { instanceId: "claude" };
  const codex = { instanceId: "codex" };

  it.each([
    { label: "no multi-model selection", selections: null, expected: "active" },
    { label: "an empty multi-model selection", selections: [], expected: "active" },
    { label: "one selected model", selections: [claude], expected: "claude" },
    { label: "models that share one provider", selections: [claude, claude], expected: "claude" },
    { label: "models on different providers", selections: [claude, codex], expected: undefined },
  ])("checks the limits of the provider every thread uses: $label", ({ selections, expected }) => {
    expect(draftRuntimeModeLimitsInstance("active", selections)).toBe(expected);
  });
});

describe("resolveRuntimeModeOptions", () => {
  it("keeps a mode the provider cannot run in this folder listed, disabled with the reason", () => {
    const options = resolveRuntimeModeOptions(runtimeModeOptions, undefined, undefined, [
      { mode: "auto", reason: "project-settings" },
    ]);
    expect(options.map((option) => [option.mode, option.disabledReason])).toEqual([
      ["approval-required", undefined],
      ["auto-accept-edits", undefined],
      ["auto", "This project's Claude settings turn auto mode off."],
      ["full-access", undefined],
    ]);
  });
});

describe("providerThreadRuntimeMode", () => {
  const unavailable = (mode: RuntimeMode) => ({
    mode,
    available: false,
    reason: "Hermes cannot be supervised here.",
  });
  const hermes = {
    runtimeModes: [
      unavailable("approval-required"),
      unavailable("auto-accept-edits"),
      unavailable("auto"),
      { mode: "full-access", available: true },
    ],
  } satisfies Pick<ServerProvider, "runtimeModes">;
  const kimi = {
    runtimeModes: [
      { mode: "approval-required", available: true },
      unavailable("auto-accept-edits"),
      unavailable("auto"),
      { mode: "full-access", available: true },
    ],
  } satisfies Pick<ServerProvider, "runtimeModes">;
  const draft = (
    mode: RuntimeMode,
    provider: Parameters<typeof providerThreadRuntimeMode>[0]["provider"],
  ) => providerThreadRuntimeMode({ mode, chosen: false, provider, multipleModelSelections: null });

  it("starts a draft with no mode chosen in a single-mode provider's one mode", () => {
    expect(draft("approval-required", hermes)).toBe("full-access");
    expect(draft("approval-required", { supportedRuntimeModes: ["full-access"] })).toBe(
      "full-access",
    );
  });

  it("never changes a chosen mode or a started thread's", () => {
    expect(
      providerThreadRuntimeMode({
        mode: "approval-required",
        chosen: true,
        provider: hermes,
        multipleModelSelections: null,
      }),
    ).toBe("approval-required");
  });

  it("keeps the mode on a provider with more than one, and on a multi-model draft", () => {
    expect(draft("auto-accept-edits", kimi)).toBe("auto-accept-edits");
    expect(draft("approval-required", undefined)).toBe("approval-required");
    expect(
      providerThreadRuntimeMode({
        mode: "approval-required",
        chosen: false,
        provider: hermes,
        multipleModelSelections: [{}, {}],
      }),
    ).toBe("approval-required");
  });
});

describe("providerRuntimeModeRefusal", () => {
  const reason = "The sandbox cannot start.";
  const codexWithoutSandbox = {
    runtimeModes: [
      { mode: "approval-required", available: false, reason },
      { mode: "auto-accept-edits", available: false, reason },
      { mode: "auto", available: false, reason },
      { mode: "full-access", available: true },
    ],
  } satisfies Pick<ServerProvider, "runtimeModes">;

  it("refuses an unavailable mode with the reason and offers the one mode", () => {
    expect(providerRuntimeModeRefusal("approval-required", codexWithoutSandbox)).toEqual({
      reason,
      switchTo: "full-access",
    });
    expect(providerRuntimeModeRefusal("full-access", codexWithoutSandbox)).toBeUndefined();
  });

  it("leaves a mode only hidden by supportedRuntimeModes to the server's narrowing", () => {
    expect(
      providerRuntimeModeRefusal("auto", { supportedRuntimeModes: ["approval-required"] }),
    ).toBeUndefined();
  });
});
