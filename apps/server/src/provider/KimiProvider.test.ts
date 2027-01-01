// oxlint-disable effecttsgo/node-builtin-import -- reads fixture files synchronously while the tests are collected.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { KimiSettings } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  checkKimiProviderStatus,
  parseKimiProviderCatalog,
  probeKimiAuthenticated,
  readKimiSavedLogin,
} from "./KimiProvider.ts";

const decodeKimiSettings = Schema.decodeSync(KimiSettings);

/** A fake `kimi` that runs `script`. A shim starts it, since Windows cannot spawn a shebang file. */
const writeFakeKimi = Effect.fn("writeFakeKimi")(function* (dir: string, script: string) {
  const windows = (yield* HostProcess.Platform) === "win32";
  const source = NodePath.join(dir, "kimi.mjs");
  const binaryPath = NodePath.join(dir, windows ? "kimi.cmd" : "kimi");
  NodeFS.writeFileSync(source, script);
  NodeFS.writeFileSync(
    binaryPath,
    windows
      ? `@"${process.execPath}" "${source}" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${source}" "$@"\n`,
    { mode: 0o755 },
  );
  return binaryPath;
});

// Captured verbatim from `kimi provider list --json` on Kimi Code CLI 0.42.0.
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

it("reads the model catalog and an OAuth login from the CLI", () => {
  const catalog = parseKimiProviderCatalog(SIGNED_IN_OUTPUT);

  expect(catalog?.auth).toEqual({
    status: "authenticated",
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

it("reports an API-key login when no OAuth block is stored", () => {
  const catalog = parseKimiProviderCatalog(
    JSON.stringify({
      providers: { custom: { type: "kimi", apiKey: "sk-live" } },
      models: {},
    }),
  );

  expect(catalog?.auth).toEqual({
    status: "authenticated",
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

  expect(catalog?.auth.status).toBe("authenticated");
});

it.live("reads the catalog Kimi 2.7 prints without waiting for the process to exit", () =>
  Effect.gen(function* () {
    // Kimi 2.7 prints the catalog at once and then idles before it exits, past the probe timeout.
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "kimi-linger-"));
    const exited = NodePath.join(dir, "exited");
    const binaryPath = yield* writeFakeKimi(
      dir,
      `import fs from "node:fs";\nprocess.stdout.write(${JSON.stringify(SIGNED_IN_OUTPUT)});\nsetTimeout(() => fs.existsSync(${JSON.stringify(dir)}) && fs.writeFileSync(${JSON.stringify(exited)}, ""), 15_000);\n`,
    );
    const settings = decodeKimiSettings({ binaryPath });
    const credentials = NodePath.join(dir, "credentials");
    NodeFS.mkdirSync(credentials);
    const saveLogin = (token: string) =>
      NodeFS.writeFileSync(
        NodePath.join(credentials, "kimi-code.json"),
        JSON.stringify({ access_token: token, refresh_token: token, expires_at: 0 }),
      );
    const environment = { ...process.env, KIMI_CODE_HOME: dir };

    saveLogin("token");
    expect(yield* probeKimiAuthenticated(settings, environment)).toBe(true);
    expect(NodeFS.existsSync(exited)).toBe(false);
    // A failed refresh empties the saved login while `provider list` still names the account.
    saveLogin("");
    expect(yield* probeKimiAuthenticated(settings, environment)).toBe(false);
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("reads an emptied saved login as signed out without starting Kimi", () =>
  Effect.gen(function* () {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "kimi-login-"));
    const environment = { KIMI_CODE_HOME: dir };
    expect(yield* readKimiSavedLogin(environment)).toEqual(Option.some(false));

    NodeFS.mkdirSync(NodePath.join(dir, "credentials"));
    const file = NodePath.join(dir, "credentials", "kimi-code.json");
    NodeFS.writeFileSync(
      file,
      JSON.stringify({ access_token: "", refresh_token: "", expires_at: 0 }),
    );
    expect(yield* readKimiSavedLogin(environment)).toEqual(Option.some(false));

    NodeFS.writeFileSync(file, JSON.stringify({ access_token: "", refresh_token: "token" }));
    expect(yield* readKimiSavedLogin(environment)).toEqual(Option.some(true));

    NodeFS.writeFileSync(file, "not json");
    expect(yield* readKimiSavedLogin(environment)).toEqual(Option.none());
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("offers sign-in when the status check finds the login signed out", () =>
  Effect.gen(function* () {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "kimi-sign-in-"));
    const binaryPath = yield* writeFakeKimi(
      dir,
      `process.stdout.write(process.argv.includes("--version") ? "2.11.1\\n" : ${JSON.stringify(SIGNED_IN_OUTPUT)});\n`,
    );
    const settings = decodeKimiSettings({ enabled: true, binaryPath });
    const environment = { ...process.env, KIMI_CODE_HOME: dir };
    const snapshot = yield* checkKimiProviderStatus(settings, environment);
    expect(snapshot.auth.status).toBe("unauthenticated");
    expect(snapshot.setup).toEqual({ canAuthenticate: true, canInstall: false });
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("lets Kimi save a login it renews after printing the catalog", () =>
  Effect.gen(function* () {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "kimi-renewal-"));
    const file = NodePath.join(dir, "credentials", "kimi-code.json");
    NodeFS.mkdirSync(NodePath.dirname(file));
    NodeFS.writeFileSync(file, JSON.stringify({ access_token: "old", refresh_token: "old" }));
    const renewed = JSON.stringify({ access_token: "new", refresh_token: "new" });
    const binaryPath = yield* writeFakeKimi(
      dir,
      `import fs from "node:fs";\nprocess.stdout.write(${JSON.stringify(SIGNED_IN_OUTPUT)});\nsetTimeout(() => fs.writeFileSync(${JSON.stringify(file)}, ${JSON.stringify(renewed)}), 600);\n`,
    );
    const environment = { ...process.env, KIMI_CODE_HOME: dir };
    expect(yield* probeKimiAuthenticated(decodeKimiSettings({ binaryPath }), environment)).toBe(
      true,
    );
    expect(NodeFS.readFileSync(file, "utf8")).toBe(renewed);
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("keeps Kimi's compiled script between checks unless the user chose a cache", () =>
  Effect.gen(function* () {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "kimi-cache-"));
    const seen = NodePath.join(dir, "seen.txt");
    const binaryPath = yield* writeFakeKimi(
      dir,
      `import fs from "node:fs";\nfs.appendFileSync(${JSON.stringify(seen)}, (process.env.NODE_COMPILE_CACHE ?? "none") + "\\n");\nprocess.stdout.write(process.argv.includes("--version") ? "2.11.1\\n" : ${JSON.stringify(SIGNED_IN_OUTPUT)});\n`,
    );
    const settings = decodeKimiSettings({ enabled: true, binaryPath });
    const { NODE_COMPILE_CACHE: _own, ...inherited } = process.env;
    const environment = { ...inherited, KIMI_CODE_HOME: dir };
    yield* checkKimiProviderStatus(settings, environment);
    const shared = NodePath.join(NodeOS.tmpdir(), "t3code", "compile-cache");
    expect(NodeFS.readFileSync(seen, "utf8").trim().split("\n")).toEqual([shared, shared]);

    const chosen = NodePath.join(dir, "chosen");
    yield* probeKimiAuthenticated(settings, { ...environment, NODE_COMPILE_CACHE: chosen });
    expect(NodeFS.readFileSync(seen, "utf8").trim().split("\n").at(-1)).toBe(chosen);
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }).pipe(Effect.provide(NodeServices.layer)),
);
