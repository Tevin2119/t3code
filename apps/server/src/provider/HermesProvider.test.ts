import { HERMES_DEFAULT_MODEL } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";

import {
  hermesConfigReadTimeoutMs,
  hermesModelsFromRuntimeConfig,
  hermesReasoningCapabilities,
  makeHermesVersionTimeoutHold,
  parseHermesAuthStatus,
  parseHermesConfigValue,
  parseHermesProviderModels,
} from "./HermesProvider.ts";

// Captured verbatim from `hermes auth status <provider>` on Hermes Agent 0.21.1.
it("reads the sign-in verdict the CLI prints", () => {
  expect(parseHermesAuthStatus("deepseek: logged in\n")).toBe(true);
  expect(parseHermesAuthStatus("nvidia: logged out\n")).toBe(false);
  expect(parseHermesAuthStatus("")).toBe(false);
});

it("takes the first printed line as the config value", () => {
  expect(parseHermesConfigValue("\ndeepseek\n")).toBe("deepseek");
  expect(parseHermesConfigValue("None\n")).toBeUndefined();
  expect(parseHermesConfigValue("   \n")).toBeUndefined();
});

it("publishes the configured pair under the default alias", () => {
  const models = hermesModelsFromRuntimeConfig({
    provider: "deepseek",
    model: "deepseek-v4-pro",
  });

  expect(models).toEqual([
    {
      slug: "deepseek:deepseek-v4-pro",
      name: "deepseek-v4-pro",
      isCustom: false,
      isDefault: true,
      aliases: [HERMES_DEFAULT_MODEL],
      capabilities: models[0]?.capabilities,
    },
  ]);
});

it("lists the other models Hermes offers for the configured provider after the default", () => {
  // The shape of `provider_models_cache.json` on Hermes Agent 0.23.5.
  const cache = JSON.stringify({
    zai: { fp: "a", at: 1795901398.7, models: ["glm-5.3-flash", "glm-5.3", "glm-5.2"] },
    deepseek: { fp: "b", at: 1795901398.7, models: ["deepseek-v4-pro"] },
  });

  const models = hermesModelsFromRuntimeConfig(
    { provider: "zai", model: "glm-5.3" },
    parseHermesProviderModels(cache, "zai"),
  );

  expect(models.map((model) => [model.slug, model.isDefault ?? false])).toEqual([
    ["zai:glm-5.3", true],
    ["zai:glm-5.3-flash", false],
    ["zai:glm-5.2", false],
  ]);
  expect(parseHermesProviderModels(cache, "nvidia")).toEqual([]);
  expect(parseHermesProviderModels("not json", "zai")).toEqual([]);
});

it("offers the default alias itself when Hermes reports no configuration", () => {
  expect(hermesModelsFromRuntimeConfig(undefined).map((model) => model.slug)).toEqual([
    HERMES_DEFAULT_MODEL,
  ]);
});

it("offers the levels of reasoning of Hermes, and names the configured one where it is sure", () => {
  const options = (configured: Parameters<typeof hermesReasoningCapabilities>[0]) =>
    hermesReasoningCapabilities(configured).optionDescriptors?.flatMap((descriptor) =>
      descriptor.type === "select" ? descriptor.options : [],
    ) ?? [];
  const defaultLabel = (configured: Parameters<typeof hermesReasoningCapabilities>[0]) =>
    options(configured)[0]?.label;
  expect(defaultLabel({ level: "medium", perModel: false })).toBe(
    "Uses Hermes configuration (medium)",
  );
  // A level set for one model outranks the general one, so none is named.
  expect(defaultLabel({ level: "medium", perModel: true })).toBe("Uses Hermes configuration");
  expect(defaultLabel(undefined)).toBe("Uses Hermes configuration");
  // The option id and the values are the ones `hermes acp` takes for a session.
  expect(hermesReasoningCapabilities(undefined).optionDescriptors?.[0]?.id).toBe(
    "reasoning_effort",
  );
  expect(options(undefined).map((option) => option.id)).toEqual([
    "harness-default",
    "none",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
    "ultra",
  ]);
});

it("keeps the last answer through a slow version probe, but not through three in a row", () => {
  const hold = makeHermesVersionTimeoutHold<{ readonly message: string | null }>();
  const timedOut = {
    message: "Hermes Agent CLI is installed but timed out while running `hermes --version`.",
  };
  const ready = { message: null };
  expect(hold(timedOut)).toBe(timedOut);
  expect(hold(ready)).toBe(ready);
  expect(hold(timedOut)).toBe(ready);
  expect(hold(timedOut)).toBe(ready);
  expect(hold(timedOut)).toBe(timedOut);
  expect(hold(ready)).toBe(ready);
  expect(hold(timedOut)).toBe(ready);
});

it("gives each cold config read 30 seconds, which the probe override can only extend", () => {
  expect(hermesConfigReadTimeoutMs({})).toBe(30_000);
  expect(hermesConfigReadTimeoutMs({ T3CODE_HERMES_PROBE_TIMEOUT_MS: "60000" })).toBe(60_000);
  expect(hermesConfigReadTimeoutMs({ T3CODE_HERMES_PROBE_TIMEOUT_MS: "10000" })).toBe(30_000);
});
