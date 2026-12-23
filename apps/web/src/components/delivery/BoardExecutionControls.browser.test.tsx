import "~/index.css";

import type { DeliveryServeInput } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { BoardExecutionPanel } from "./BoardExecutionControls";

const capable = { capabilities: { launcherLifecycle: true, leadExecution: true } };
type Answer = Awaited<ReturnType<Parameters<typeof BoardExecutionPanel>[0]["serve"]["run"]>>;

const served = (state: "preview" | "done", mode: "lead" | "engine" | "t3" | null): Answer => ({
  ok: true,
  result: {
    action: "execution",
    state,
    running: null,
    offered: null,
    board: "work",
    mode,
    dryRunToken: state === "preview" ? "dry-1" : null,
    id: null,
    note: state === "preview" ? "Preview." : "Saved.",
  },
});

/** One control with its engine answers; `sent` records every serve call. */
function board(options: {
  readonly health?: unknown;
  readonly healthError?: string | null;
  readonly mode?: string | null;
  readonly usable?: boolean;
  readonly allowed?: boolean;
  readonly answer?: (input: DeliveryServeInput) => Promise<Answer>;
}) {
  const sent: DeliveryServeInput[] = [];
  const state = { health: options.health === undefined ? capable : options.health };
  const answer =
    options.answer ??
    (async (input: DeliveryServeInput) =>
      served(input.confirm ? "done" : "preview", input.mode ?? null));
  const view = () => (
    <BoardExecutionPanel
      board="work"
      read={{
        body: {
          board: "work",
          entry: options.mode === null ? null : { mode: options.mode ?? "engine" },
        },
        error: null,
        refresh: () => {},
      }}
      health={{ body: state.health, error: options.healthError ?? null }}
      usable={options.usable ?? true}
      serve={{
        allowed: options.allowed ?? true,
        run: (input) => {
          sent.push(input);
          return answer(input);
        },
      }}
      person="Sam"
      setPerson={() => {}}
    />
  );
  return { sent, state, view };
}

const leadOption = () => page.getByRole("option", { name: "Lead" });
const switchToLead = () => page.getByRole("button", { name: "Switch to Lead" });
const unavailable = () => page.getByText("does not advertise lead mode", { exact: false });

it.each([
  ["no health read yet", null, null],
  ["a failed health read", capable, "The engine did not answer."],
  ["no capabilities", { ok: true }, null],
  ["a malformed value", { capabilities: { leadExecution: "true" } }, null],
  ["lead turned off", { capabilities: { leadExecution: false } }, null],
])("offers no lead on %s", async (_name, health, healthError) => {
  const control = board({ health, healthError });
  await using screen = await render(control.view());
  await userEvent.click(screen.getByRole("combobox"));
  await expect.element(page.getByRole("option", { name: "T3 threads" })).toBeInTheDocument();
  await expect.element(page.getByRole("option", { name: "Engine workers" })).toBeInTheDocument();
  await expect.element(leadOption()).not.toBeInTheDocument();
});

it("offers lead where the engine advertises it, previews, cancels and confirms", async () => {
  const control = board({});
  await using screen = await render(control.view());
  await userEvent.click(screen.getByRole("combobox"));
  await userEvent.click(leadOption());
  expect(control.sent).toEqual([{ action: "execution", board: "work", mode: "lead" }]);
  await expect.element(page.getByText("coordinated by one lead", { exact: false })).toBeVisible();
  await expect
    .element(page.getByText("in the engine's workers", { exact: false }))
    .not.toBeInTheDocument();
  await userEvent.click(page.getByRole("button", { name: "Cancel" }));
  expect(control.sent).toHaveLength(1);

  await userEvent.click(screen.getByRole("combobox"));
  await userEvent.click(leadOption());
  await userEvent.click(switchToLead());
  expect(control.sent.at(-1)).toEqual({
    action: "execution",
    board: "work",
    mode: "lead",
    confirm: true,
    dryRunToken: "dry-1",
    by: "Sam",
  });
  await expect.element(screen.getByRole("combobox")).toHaveTextContent("Lead");
});

it("does not let a person without operate access change the mode", async () => {
  const control = board({ allowed: false });
  await using screen = await render(control.view());
  await expect.element(screen.getByRole("combobox")).toBeDisabled();
  expect(control.sent).toEqual([]);
});

it("keeps a saved lead visible with the reason after support is withdrawn", async () => {
  const control = board({
    mode: "lead",
    health: { capabilities: { leadExecution: false } },
    usable: false,
  });
  await using screen = await render(control.view());
  await expect.element(screen.getByRole("combobox")).toHaveTextContent("Lead");
  await expect.element(unavailable()).toBeVisible();
  await expect
    .element(screen.getByText("Save the board approval key", { exact: false }))
    .toBeVisible();
  await userEvent.click(screen.getByRole("combobox"));
  await expect.element(leadOption()).toHaveAttribute("aria-disabled", "true");
});

it("closes an open lead preview when a poll withdraws support", async () => {
  const control = board({});
  await using screen = await render(control.view());
  await userEvent.click(screen.getByRole("combobox"));
  await userEvent.click(leadOption());
  await expect.element(switchToLead()).toBeVisible();
  control.state.health = { capabilities: { launcherLifecycle: true } };
  await screen.rerender(control.view());
  await expect.element(switchToLead()).not.toBeInTheDocument();
  await expect.element(unavailable()).toBeVisible();
  expect(control.sent).toHaveLength(1);
});

it("drops a lead preview that answers after support was withdrawn", async () => {
  const late = Promise.withResolvers<Answer>();
  const control = board({ answer: () => late.promise });
  await using screen = await render(control.view());
  await userEvent.click(screen.getByRole("combobox"));
  await userEvent.click(leadOption());
  control.state.health = { capabilities: { leadExecution: false } };
  await screen.rerender(control.view());
  late.resolve(served("preview", "lead"));
  await expect.element(unavailable()).toBeVisible();
  await expect.element(switchToLead()).not.toBeInTheDocument();
});
