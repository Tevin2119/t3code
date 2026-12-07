import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import {
  OrchestratorMcpCreateThreadsResult,
  OrchestratorMcpScheduledTask,
  OrchestratorMcpThreadWaitResult,
} from "./orchestratorMcp.ts";

const decodeThreadWaitResult = Schema.decodeUnknownSync(OrchestratorMcpThreadWaitResult);
const decodeCreateThreadsResult = Schema.decodeUnknownSync(OrchestratorMcpCreateThreadsResult);
const decodeScheduledTask = Schema.decodeUnknownSync(OrchestratorMcpScheduledTask);

describe("orchestrator MCP contracts", () => {
  // A linked environment on the previous version sends these results without the mode.
  it("decodes created threads and scheduled tasks from a peer that names no runtime mode", () => {
    const created = decodeCreateThreadsResult({
      threads: [
        {
          threadId: "created",
          runId: null,
          status: "idle",
          title: "Child",
          createdBy: "agent",
          creationSource: "mcp",
          providerInstanceId: "codex",
          model: "gpt-5.4",
        },
      ],
    });
    expect(created.threads[0]?.runtimeMode).toBeUndefined();
    const scheduled = decodeScheduledTask({
      scheduledTaskId: "scheduled",
      title: "Nightly",
      prompt: "Run it",
      enabled: true,
      projectId: "project",
      boundThreadId: null,
      freshSession: false,
      schedule: { type: "webhook", signature: null },
      nextRunAt: null,
      lastRunStatus: "never",
    });
    expect(scheduled.runtimeMode).toBeUndefined();
  });

  it("decodes a failed thread wait with its failure reason", () => {
    const result = decodeThreadWaitResult({
      threadId: "target",
      runId: "failed-run",
      status: "failed",
      timedOut: false,
      failureReason: "The provider could not start.",
    });
    expect(result).toHaveProperty("failureReason", "The provider could not start.");
  });
});
