import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { KimiSettings } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import {
  checkKimiProviderStatus,
  parseKimiProviderCatalog,
  probeKimiAuthenticated,
} from "./KimiProvider.ts";

const decodeKimiSettings = Schema.decodeSync(KimiSettings);

const SIGNED_IN_OUTPUT = JSON.stringify({
  providers: {
    "managed:kimi-code": {
      baseUrl: "https://api.kimi.com/coding/v1",
      type: "kimi",
      apiKey: "",
      oauth: { storage: "file", key: "oauth/kimi-code" },
    },
  },
  models: {
    "kimi-code/kimi-for-coding": {
      provider: "managed:kimi-code",
      model: "kimi-for-coding",
      displayName: "K2.7 Coding",
    },
    "kimi-code/k3": { provider: "managed:kimi-code", model: "k3", displayName: "K3" },
  },
});

it("reads the model catalog without treating an OAuth reference as a verified login", () => {
  const catalog = parseKimiProviderCatalog(SIGNED_IN_OUTPUT);

  expect(catalog?.auth).toEqual({
    status: "unknown",
    type: "oauth",
    label: "Kimi account",
  });
  expect(catalog?.models.map((model) => [model.slug, model.name])).toEqual([
    ["kimi-code/kimi-for-coding", "K2.7 Coding"],
    ["kimi-code/k3", "K3"],
  ]);
});

it("marks the account default model as default", () => {
  const catalog = parseKimiProviderCatalog(SIGNED_IN_OUTPUT);

  const models = new Map(catalog?.models.map((model) => [model.slug, model]));
  expect(models.get("kimi-code/kimi-for-coding")?.isDefault).toBe(true);
  expect(models.get("kimi-code/k3")?.isDefault).toBeUndefined();
});

it("treats a provider with no credentials as signed out", () => {
  const catalog = parseKimiProviderCatalog(
    JSON.stringify({
      providers: { "managed:kimi-code": { type: "kimi", apiKey: "" } },
      models: {},
    }),
  );

  expect(catalog?.auth).toEqual({ status: "unauthenticated" });
});

it("identifies an API key without claiming it is verified", () => {
  const catalog = parseKimiProviderCatalog(
    JSON.stringify({
      providers: { custom: { type: "kimi", apiKey: "sk-live" } },
      models: {},
    }),
  );

  expect(catalog?.auth).toEqual({
    status: "unknown",
    type: "api-key",
    label: "API key",
  });
});

it("falls back to undefined rather than guessing when the CLI prints no JSON", () => {
  expect(parseKimiProviderCatalog("kimi: command failed")).toBeUndefined();
  expect(parseKimiProviderCatalog("{not json")).toBeUndefined();
});

it("skips a banner line printed before the JSON document", () => {
  const catalog = parseKimiProviderCatalog(`kimi version 0.42.0\n${SIGNED_IN_OUTPUT}`);

  expect(catalog?.auth.status).toBe("unknown");
});

it.live.each(["authenticated", "unauthenticated", "unknown"] as const)(
  "checks Kimi's actual authentication readiness: %s",
  (outcome) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-kimi-auth-" });
      const binaryPath = writeFakeCli({
        directory,
        name: "kimi",
        source: `
          import { createInterface } from "node:readline";
          const args = process.argv.slice(2);
          if (args[0] === "--version") {
            console.log("2.8.1");
          } else if (args[0] === "provider") {
            console.log(${JSON.stringify(SIGNED_IN_OUTPUT)});
            process.stdin.resume();
          } else if (args[0] === "acp") {
            createInterface({ input: process.stdin }).on("line", line => {
              const request = JSON.parse(line);
              if (request.id === undefined) return;
              const result = request.method === "initialize"
                ? { protocolVersion: 1, agentCapabilities: {}, authMethods: [{ id: "login", name: "Login", type: "terminal" }] }
                : {};
              const error = request.method !== "initialize" && request.method !== "authenticate"
                ? { code: -32601, message: "Probe must not open a session" }
                : request.method === "authenticate" && ${JSON.stringify(outcome)} !== "authenticated"
                  ? { code: ${outcome === "unauthenticated" ? -32000 : -32603}, message: "Not ready" }
                  : undefined;
              console.log(JSON.stringify({ jsonrpc: "2.0", id: request.id, ...(error ? { error } : { result }) }));
            });
          } else process.exit(1);
        `,
      });
      const settings = decodeKimiSettings({ enabled: true, binaryPath });
      const snapshot = yield* checkKimiProviderStatus(settings);
      expect(snapshot.auth.status).toBe(outcome);
      expect(snapshot.status).toBe(outcome === "authenticated" ? "ready" : "warning");
      expect(snapshot.setup?.canAuthenticate).toBe(true);
      expect(snapshot.models.map((model) => model.slug)).toContain("kimi-code/k3");
      expect(yield* probeKimiAuthenticated(settings)).toBe(outcome === "authenticated");
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);
