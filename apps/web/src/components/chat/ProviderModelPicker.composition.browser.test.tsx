import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ResolvedKeybindingsConfig,
} from "@t3tools/contracts";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { ProviderModelPicker } from "./ProviderModelPicker";

const instanceId = ProviderInstanceId.make("codex");

function Picker({ keybindings = [] }: { keybindings?: ResolvedKeybindingsConfig }) {
  const [model, setModel] = useState("original");
  return (
    <>
      <output aria-label="Selected model">{model}</output>
      <ProviderModelPicker
        environmentId={null}
        activeInstanceId={instanceId}
        model={model}
        lockedProvider={null}
        instanceEntries={deriveProviderInstanceEntries([
          {
            instanceId,
            driver: ProviderDriverKind.make("codex"),
            enabled: true,
            installed: true,
            version: null,
            status: "ready",
            auth: { status: "authenticated" },
            checkedAt: "2026-01-01T00:00:00.000Z",
            models: [],
            slashCommands: [],
            skills: [],
          },
        ])}
        keybindings={keybindings}
        modelOptionsByInstance={
          new Map([
            [
              instanceId,
              [
                { slug: "original", name: "Original model" },
                { slug: "target", name: "Target model" },
              ],
            ],
          ])
        }
        triggerAriaLabel="Choose model"
        onInstanceModelChange={(_, selected) => setModel(selected)}
      />
    </>
  );
}

it("keeps composition keys out of model selection and dismissal", async () => {
  await using screen = await render(<Picker />);
  await page.getByRole("button", { name: "Choose model" }).click();
  const search = page.getByPlaceholder("Search models...");
  await search.fill("Target");
  await expect.element(page.getByRole("option", { name: /Target model/ })).toBeVisible();

  for (const nativeEvent of [{ isComposing: true }, { keyCode: 229 }]) {
    for (const key of ["Enter", "Escape"]) {
      const event = new KeyboardEvent("keydown", {
        key,
        ...nativeEvent,
        bubbles: true,
        cancelable: true,
      });
      await act(() => search.element().dispatchEvent(event));
      expect(event.defaultPrevented).toBe(false);
      await expect.element(search).toBeVisible();
      await expect
        .element(screen.getByRole("status", { name: "Selected model" }))
        .toHaveTextContent("original");
    }
  }

  await userEvent.keyboard("{Enter}");
  await expect.element(search).not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("status", { name: "Selected model" }))
    .toHaveTextContent("target");
  await page.getByRole("button", { name: "Choose model" }).click();
  await expect.element(search).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(search).not.toBeInTheDocument();
});

const orchestratorPickEntries = () =>
  deriveProviderInstanceEntries(
    (["codex", "claudeAgent"] as const).map((driver) => ({
      instanceId: ProviderInstanceId.make(driver),
      driver: ProviderDriverKind.make(driver),
      enabled: true,
      installed: true,
      version: null,
      status: "ready" as const,
      auth: { status: "authenticated" as const },
      checkedAt: "2026-01-01T00:00:00.000Z",
      models: [
        driver === "codex"
          ? { slug: "original", name: "Original model", isCustom: false, capabilities: {} }
          : { slug: "opus", name: "Opus model", isCustom: false, capabilities: {} },
      ],
      slashCommands: [],
      skills: [],
    })),
  );

function OrchestratorPicker(props: {
  onHarnessSelect?: () => void;
  onInstanceModelChange: (instanceId: ProviderInstanceId, model: string) => void;
}) {
  const entries = orchestratorPickEntries();
  return (
    <ProviderModelPicker
      environmentId={null}
      activeInstanceId={ProviderInstanceId.make("codex")}
      model="original"
      lockedProvider={null}
      instanceEntries={entries}
      modelOptionsByInstance={
        new Map(
          entries.map((entry) => [
            entry.instanceId,
            entry.models.map((model) => ({ slug: model.slug, name: model.name })),
          ]),
        )
      }
      triggerAriaLabel="Choose model"
      onInstanceModelChange={props.onInstanceModelChange}
      orchestrator={{
        active: true,
        onSelect: () => {},
        ...(props.onHarnessSelect ? { onHarnessSelect: props.onHarnessSelect } : {}),
        panel: <div data-orchestrator-panel>Team setup</div>,
      }}
    />
  );
}

it("exits draft team setup on harness click before applying a model pick", async () => {
  const onInstanceModelChange = vi.fn();
  const onHarnessSelect = vi.fn();
  await using screen = await render(
    <OrchestratorPicker
      onHarnessSelect={onHarnessSelect}
      onInstanceModelChange={onInstanceModelChange}
    />,
  );
  await screen.getByRole("button", { name: "Choose model" }).click();
  await expect.element(page.getByText("Team setup")).toBeInTheDocument();
  // Choosing another harness in the rail leaves the team setup for its models.
  await page.getByRole("button", { name: "Claude" }).click();
  expect(onHarnessSelect).toHaveBeenCalledOnce();
  expect(onInstanceModelChange).not.toHaveBeenCalled();
  await expect.element(page.getByText("Team setup")).not.toBeInTheDocument();
  await page.getByRole("option", { name: /Opus model/ }).click();

  // No chooser: the pick goes to the composer, which takes a team conversation
  // to single chat with it.
  expect(onInstanceModelChange).toHaveBeenCalledWith(
    ProviderInstanceId.make("claudeAgent"),
    "opus",
  );
  await expect
    .element(page.getByRole("button", { name: "Set as orchestrator lead" }))
    .not.toBeInTheDocument();
  await expect
    .element(page.getByRole("button", { name: /Switch to single chat/ }))
    .not.toBeInTheDocument();
});
