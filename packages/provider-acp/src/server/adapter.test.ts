import { describe, expect, it } from "vite-plus/test";

import { McpServerName } from "@t3tools/contracts/agentTools";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";

import * as DeliveryThreadSession from "@t3tools/provider-core/server/deliveryThreadSession";

import { acpMcpContext, acpUnnamedTextEndsInsideCode } from "./adapter.ts";

describe("acpMcpContext", () => {
  it("reaches gateway-routed servers over the stdio bridge when the agent takes no HTTP", () => {
    const endpoint = "http://127.0.0.1:3773/mcp";
    const context = acpMcpContext(
      {
        environmentId: EnvironmentId.make("environment"),
        threadId: ThreadId.make("thread"),
        providerSessionId: "session",
        providerInstanceId: ProviderInstanceId.make("fx"),
        endpoint,
        authorizationHeader: "Bearer session",
        browserToolsAvailable: false,
        tools: {
          servers: [
            {
              name: McpServerName.make("notes"),
              transport: {
                type: "http",
                url: `${endpoint}/up/notes`,
                headers: [{ name: "Authorization", value: "Bearer session", sensitive: true }],
              },
            },
          ],
          disabledSkills: [],
          fingerprint: "",
        },
      },
      { command: "/usr/bin/t3", entrypoint: undefined },
      true,
      undefined,
      null,
      undefined,
    );
    const bridged = context.servers.find((server) => server.name === "notes");
    expect(bridged).toMatchObject({
      command: "/usr/bin/t3",
      env: expect.arrayContaining([
        { name: "T3_ACP_MCP_ENDPOINT", value: `${endpoint}/up/notes` },
        { name: "T3_ACP_MCP_AUTHORIZATION", value: "Bearer session" },
      ]),
    });
    // An agent that takes HTTP gets the gateway address directly.
    expect(context.httpServers.find((server) => server.name === "notes")).toMatchObject({
      type: "http",
      url: `${endpoint}/up/notes`,
    });
  });

  it("gives a team's servers absolute commands and names each server once", () => {
    const threadId = ThreadId.make("team-thread");
    DeliveryThreadSession.setDeliveryThreadSession({
      threadId,
      team: "ui-refinement",
      role: "maintainer",
      configuration: "qualified",
      instructions: "",
      servers: {
        browser: { command: "docker", args: ["run"], env: {} },
        boardui: { command: "npx", args: ["boardui"], env: { MODE: "team" } },
      },
    });
    try {
      const context = acpMcpContext(
        {
          environmentId: EnvironmentId.make("environment"),
          threadId,
          providerSessionId: "session",
          providerInstanceId: ProviderInstanceId.make("hermes"),
          endpoint: "http://127.0.0.1:3773/mcp",
          authorizationHeader: "Bearer session",
          browserToolsAvailable: false,
          tools: {
            servers: [
              {
                name: McpServerName.make("boardui"),
                transport: { type: "stdio", command: "npx", args: ["user-boardui"], env: [] },
              },
              {
                name: McpServerName.make("notes"),
                transport: { type: "stdio", command: "notes", args: [], env: [] },
              },
            ],
            disabledSkills: [],
            fingerprint: "",
          },
        },
        { command: "/usr/bin/t3", entrypoint: undefined },
        false,
        undefined,
        threadId,
        undefined,
        (_server, command) => `/abs/${command}`,
      );
      const names = context.servers.map((server) => server.name);
      // Hermes refuses a list that names a server twice; the team's own copy is kept.
      expect(names.filter((name) => name === "boardui")).toHaveLength(1);
      expect(names).toEqual(expect.arrayContaining(["browser", "boardui", "t3-code", "notes"]));
      // DeepSeek refuses a bare command such as `docker`.
      expect(context.servers.find((server) => server.name === "browser")).toMatchObject({
        command: "/abs/docker",
      });
      expect(context.servers.find((server) => server.name === "boardui")).toMatchObject({
        command: "/abs/npx",
        args: ["boardui"],
      });
    } finally {
      DeliveryThreadSession.clearDeliveryThreadSession(threadId);
    }
  });
});

describe("acpUnnamedTextEndsInsideCode", () => {
  it("treats closed code and plain text as safe to split", () => {
    expect(acpUnnamedTextEndsInsideCode("Let me check `config.json`.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("Use \\`escaped\\` ticks.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("Here is the script:\n```bash\necho ok\n```\n")).toBe(
      false,
    );
    expect(acpUnnamedTextEndsInsideCode("I'll search **/*.ts for usages.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("Checking")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("")).toBe(false);
  });
});
