import { createMemoryHistory } from "@tanstack/react-router";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily; importing it here keeps its first transform out of the test.
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  CODEX_PROVIDER,
  ENVIRONMENT_ID,
  dispatchedCommands,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
  type FakeThread,
} from "../../test/fakeEnvironment";
import { render } from "../../test/render";

// The socket is the only fake layer; see test/appScenarios.renders.tsx.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

const SANDBOX = "Codex runs this mode inside its sandbox, which cannot start here: no bwrap.";
// What codexRuntimeModes reports while the sandbox cannot start: Full access only.
const codexWithoutSandbox = {
  ...CODEX_PROVIDER,
  runtimeModes: [
    { mode: "approval-required", available: false, reason: SANDBOX },
    { mode: "auto-accept-edits", available: false, reason: SANDBOX },
    { mode: "auto", available: false, reason: SANDBOX },
    { mode: "full-access", available: true },
  ],
};
const commandsOf = (type: string) =>
  dispatchedCommands().filter((command) => command.type === type);

it("a started Supervised thread on a provider that runs only Full access keeps its mode and refuses the turn", async () => {
  const thread: FakeThread = {
    ...threadWithHistory("supervised-codex", 1),
    runtimeMode: "approval-required",
  };
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    providers: [codexWithoutSandbox],
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  await expect.element(page.getByText(`${thread.id}: question 0`)).toBeVisible();

  const refusal = `Supervised is unavailable on this provider. ${SANDBOX}`;
  await expect.element(page.getByText(refusal)).toBeVisible();
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.keyboard("still there?");
  await vi.waitFor(() => expect(editor.element().textContent).toContain("still there?"));
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByText(refusal)).toBeVisible();
  expect(commandsOf("message.dispatch")).toEqual([]);
  expect(commandsOf("thread.runtime-mode.set")).toEqual([]);

  // Switching is the person's action, and only then does the turn run, in Full access.
  await page.getByRole("button", { name: "Switch to Full access" }).click();
  await expect.element(page.getByText(refusal)).not.toBeInTheDocument();
  await userEvent.click(editor);
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(commandsOf("message.dispatch")).toHaveLength(1));
  expect(commandsOf("thread.runtime-mode.set")).toEqual([
    expect.objectContaining({ runtimeMode: "full-access" }),
  ]);
});

const PI_APPROVAL =
  "pi has no way to ask a person before it acts, and no sandbox. It would run with full access.";
const PI_AUTO =
  "pi has no reviewer of its own, no way to ask a person, and no sandbox. It would run with full access.";
const piProvider = {
  ...CODEX_PROVIDER,
  supportedRuntimeModes: ["full-access"],
  runtimeModes: [
    { mode: "approval-required", available: false, reason: PI_APPROVAL },
    { mode: "auto-accept-edits", available: false, reason: PI_APPROVAL },
    { mode: "auto", available: false, reason: PI_AUTO },
    { mode: "full-access", available: true },
  ],
};
it.each([
  ["approval-required", "Supervised", PI_APPROVAL],
  ["auto-accept-edits", "Auto-accept edits", PI_APPROVAL],
  ["auto", "Auto", PI_AUTO],
] as const)(
  "a Pi thread stored in %s refuses until explicitly switched",
  async (mode, label, reason) => {
    const thread: FakeThread = {
      ...threadWithHistory(`pi-${mode}`, 1),
      runtimeMode: mode,
    };
    using _environment = installFakeEnvironment([thread], {
      acceptCommands: true,
      providers: [piProvider],
    });
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
    );
    await router.load();
    await using _app = await render(<AppRoot router={router} />, { router: false });
    await expect.element(page.getByText(`${thread.id}: question 0`)).toBeVisible();

    const refusal = `${label} is unavailable on this provider. ${reason}`;
    await expect.element(page.getByText(refusal)).toBeVisible();
    const editor = page.getByTestId("composer-editor");
    await userEvent.click(editor);
    await userEvent.keyboard("still there?");
    await vi.waitFor(() => expect(editor.element().textContent).toContain("still there?"));
    const permissionLabels = Array.from(
      document.querySelectorAll('button[aria-label^="Permissions:"]'),
      (button) => button.getAttribute("aria-label"),
    );
    expect(permissionLabels).toEqual([`Permissions: ${label}`]);
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByText(refusal)).toBeVisible();
    expect(commandsOf("message.dispatch")).toEqual([]);
    expect(commandsOf("thread.runtime-mode.set")).toEqual([]);

    // Switching is the person's action, and only then does the turn run, in Full access.
    await page.getByRole("button", { name: "Switch to Full access" }).element().focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByText(refusal)).not.toBeInTheDocument();
    await userEvent.click(editor);
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(commandsOf("message.dispatch")).toHaveLength(1));
    expect(commandsOf("message.dispatch")[0]).toMatchObject({ text: "still there?" });
    expect(commandsOf("thread.runtime-mode.set")).toEqual([
      expect.objectContaining({ runtimeMode: "full-access" }),
    ]);
  },
);
