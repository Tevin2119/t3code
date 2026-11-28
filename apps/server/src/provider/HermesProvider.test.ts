import { HERMES_DEFAULT_MODEL } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";

import {
  hermesModelsFromRuntimeConfig,
  hermesReasoningCapabilities,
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

it("shows that the level of reasoning is the one of Hermes, and names it where it is sure", () => {
  const labels = (configured: Parameters<typeof hermesReasoningCapabilities>[0]) =>
    hermesReasoningCapabilities(configured).optionDescriptors?.flatMap((descriptor) =>
      descriptor.type === "select" ? descriptor.options.map((option) => option.label) : [],
    );
  expect(labels({ level: "medium", perModel: false })).toEqual([
    "Uses Hermes configuration (medium)",
  ]);
  // A level set for one model outranks the general one, so none is named.
  expect(labels({ level: "medium", perModel: true })).toEqual(["Uses Hermes configuration"]);
  expect(labels(undefined)).toEqual(["Uses Hermes configuration"]);
});
