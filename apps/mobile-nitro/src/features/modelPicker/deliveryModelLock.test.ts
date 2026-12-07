import { describe, expect, it, vi } from "vite-plus/test";
import { type DeliveryThreadBinding, ProviderInstanceId, ThreadId } from "@t3tools/contracts";

import { withDeliveryModelLock } from "./deliveryModelLock.ts";
import type { ModelOption } from "./modelOptions.ts";

// The binding query's atoms need the app's connection runtime; these cases pass a binding in.
vi.mock("../../state/delivery.ts", () => ({}));

const binding: DeliveryThreadBinding = {
  threadId: ThreadId.make("thread-1"),
  session: "session",
  team: "development",
  role: "implementer",
  seat: "developer",
  harness: "claude",
  driver: "claudeAgent",
  workspace: "/repo",
  configuration: "development@1#digest",
  requestedModel: null,
  memoryScope: "team",
  tools: [],
  project: "project",
  boundAt: "2026-10-13T00:00:00Z",
};

const option = (instanceId: string, driver: string, model: string): ModelOption => ({
  key: `${instanceId}:${model}`,
  label: model,
  shortName: model,
  providerKey: instanceId,
  providerLabel: instanceId,
  driver,
  isDefault: false,
  isLegacy: false,
  capabilities: null,
  supportedRuntimeModes: undefined,
  selection: { instanceId: ProviderInstanceId.make(instanceId), model },
});

const options = [
  option("claudeAgent", "claudeAgent", "claude-sonnet"),
  option("claude-work", "claudeAgent", "claude-opus"),
  option("codex", "codex", "gpt-5"),
];

describe("withDeliveryModelLock", () => {
  it("leaves a thread outside a team unchanged", () => {
    expect(withDeliveryModelLock(options, null)).toBe(options);
  });

  it("locks every harness but the seat's own, on each of its instances", () => {
    const locked = withDeliveryModelLock(options, binding);
    expect(locked.map((entry) => entry.disabledReason)).toEqual([
      undefined,
      undefined,
      "This thread is the development implementer on claude. In a team conversation, Chat 1:1 beside a participant talks to it alone. Otherwise start a new thread to use another harness.",
    ]);
    expect(locked[0]).toBe(options[0]);
  });

  it("returns the same rows while the options and binding stay the same", () => {
    expect(withDeliveryModelLock(options, binding)).toBe(withDeliveryModelLock(options, binding));
    expect(withDeliveryModelLock(options, { ...binding, driver: "codex" })[0]?.disabledReason).toBe(
      "This thread is the development implementer on claude. In a team conversation, Chat 1:1 beside a participant talks to it alone. Otherwise start a new thread to use another harness.",
    );
  });
});
