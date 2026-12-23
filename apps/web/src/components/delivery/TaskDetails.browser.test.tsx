import "~/index.css";

import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { ReactNode } from "react";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { parseTask } from "@t3tools/client-runtime/delivery/delivery";
import { BoardTaskContext, type BoardTask } from "./BoardTaskContext";
import { TaskDetailsItem } from "./TaskDetails";
import { additionalFiledTasks } from "./relatedTaskGroups";
import { TaskLineage } from "./TaskLineage";
import { Info } from "./TaskInfo";

const save = vi.hoisted(() => vi.fn());
const providers = vi.hoisted(() => ({
  codex: "codex",
  claudeAgent: "claude",
  opencode: "opencode",
  pi: "pi",
  kimi: "kimi",
  hermes: "hermes",
  deepseek: "dsh",
  antigravity: "agy",
}));
vi.mock(import("../../state/delivery"), async (importOriginal) => ({
  ...(await importOriginal()),
  usePersonName: () => "Sam",
  useDeliveryAct: () => save,
  useDeliveryRead: () =>
    ({ body: [], error: null, isPending: false, readAt: null, refresh: () => {} }) as never,
}));
vi.mock("../../providerInstances", async (original) => ({
  ...(await original<typeof import("../../providerInstances")>()),
  deriveProviderInstanceEntries: () =>
    Object.keys(providers).map((driverKind) => ({
      driverKind,
      instanceId: driverKind,
      displayName: driverKind,
      snapshot: { driver: driverKind, instanceId: driverKind, enabled: true, installed: true },
      enabled: true,
      isDefault: true,
      isAvailable: true,
      installed: true,
      models: [],
    })),
}));
vi.mock("../chat/ProviderModelPicker", () => ({
  ProviderModelPicker: (props: {
    instanceEntries: { instanceId: string }[];
    onInstanceModelChange: (id: string, model: string) => void;
  }) =>
    props.instanceEntries.map(({ instanceId }) => (
      <button
        key={instanceId}
        onClick={() => props.onInstanceModelChange(instanceId, "test-model")}
      >
        Choose {instanceId}
      </button>
    )),
}));
vi.mock("./RunPanel", () => ({ RunPanel: () => null }));
vi.mock("../ThreadHoverCard", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../ThreadHoverCard")>()),
  ThreadHoverCardPopup: (_props: { children: ReactNode }) => null,
}));

const seatThread = { environmentId: EnvironmentId.make("env-1"), threadId: ThreadId.make("seat") };

const task = (extra: Record<string, unknown> = {}) => {
  const view = parseTask({
    id: "t1",
    number: 12,
    title: "Fix the sync",
    body: "Make the sync stop dropping rows.",
    state: "doing",
    lane: "ready",
    team: "development",
    source: { kind: "thread", ref: "env-source/filed-from" },
    parent: { id: "t0", number: 7, title: "Rework the sync", state: "doing", lane: "ready" },
    council: { seats: [{ seat: "builder", activity: "active", harness: "claude" }] },
    card: {
      id: "t1",
      number: 12,
      title: "Fix the sync",
      lane: "ready",
      parts: [{ id: "t2", number: 13, title: "Fix the cursor", state: "ready", lane: "queue" }],
    },
    ...extra,
  });
  if (!view) throw new Error("the fixture did not parse");
  return view;
};

// The board's read of the task and its doors, as the task view provides them.
const board = (extra: Partial<BoardTask> = {}): BoardTask => ({
  environmentId: null,
  taskId: "t1",
  task: task(),
  stale: false,
  refresh: () => {},
  openTask: vi.fn(),
  openTab: vi.fn(),
  decisions: null,
  discuss: null,
  thread: { environmentId: EnvironmentId.make("env-1"), threadId: ThreadId.make("lead") },
  seats: {
    thread: (seat) => (seat === "builder" ? seatThread : null),
    rows: [{ seat: "builder", activity: "active", target: seatThread }],
  },
  ...extra,
});

const everything = () => (
  <>
    <TaskDetailsItem />
    <TaskLineage />
  </>
);

it("draws no Task item or lineage rows outside a board task's view, with the item on", async () => {
  await using screen = await render(everything());
  expect(screen.container.querySelector("[data-thread-details-task]")).toBeNull();
  expect(screen.container.querySelector("[data-task-lineage]")).toBeNull();
  await screen.rerender(<BoardTaskContext value={board()}>{everything()}</BoardTaskContext>);
  await expect.element(screen.getByRole("region", { name: "Task #12" })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: /Fix the cursor/ })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: /builder/ })).toBeVisible();
});

it("holds the engine's facts the header badges used to, and opens each tab from them", async () => {
  const value = board({ stale: true });
  await using screen = await render(
    <BoardTaskContext value={value}>
      <TaskDetailsItem />
    </BoardTaskContext>,
  );
  await expect
    .element(screen.getByText("This is the last reading. The engine has not answered since."))
    .toBeVisible();
  expect(screen.container.querySelector("[data-task-team]")?.textContent).toContain("development");
  await screen.getByRole("button", { name: "Evidence" }).click();
  expect(value.openTab).toHaveBeenLastCalledWith("task-evidence");
  await screen.getByRole("button", { name: /Deployments/ }).click();
  expect(value.openTab).toHaveBeenLastCalledWith("task-deployments");
});

it("offers a side chat of the task's thread only where one can start", async () => {
  await using screen = await render(
    <BoardTaskContext value={board()}>
      <TaskDetailsItem />
    </BoardTaskContext>,
  );
  await expect.element(screen.getByRole("button", { name: "Evidence" })).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Discuss in a thread" }))
    .not.toBeInTheDocument();
  const discuss = vi.fn();
  await screen.rerender(
    <BoardTaskContext value={board({ discuss })}>
      <TaskDetailsItem />
    </BoardTaskContext>,
  );
  await screen.getByRole("button", { name: "Discuss in a thread" }).click();
  expect(discuss).toHaveBeenCalledOnce();
});

it("leads with what the person owes, and leaves the conversation it came from to the lineage", async () => {
  const value = board({
    task: task({
      brief: { headline: "Choose how the sync recovers" },
      card: { id: "t1", number: 12, title: "Fix the sync", lane: "ready", waitingOn: "person" },
    }),
  });
  await using screen = await render(
    <BoardTaskContext value={value}>
      <TaskDetailsItem />
    </BoardTaskContext>,
  );
  const sections = screen.container.querySelectorAll("[data-thread-details-task] h3 > button");
  expect(sections[0]?.textContent).toBe("Needs you");
  await expect.element(screen.getByText("Choose how the sync recovers")).toBeVisible();
  await expect.element(screen.getByText("Make the sync stop dropping rows.")).toBeVisible();
  expect(screen.container.textContent).not.toContain("the conversation it came from");
});

it("lists the seats, the source and the related tasks as lineage rows", async () => {
  const value = board();
  await using screen = await render(
    <BoardTaskContext value={value}>
      <TaskLineage />
    </BoardTaskContext>,
  );
  await screen.getByRole("button", { name: /Fix the cursor/ }).click();
  expect(value.openTask).toHaveBeenLastCalledWith("t2");
  await screen.getByRole("button", { name: /Rework the sync/ }).click();
  expect(value.openTask).toHaveBeenLastCalledWith("t0");
  // The conversation it was made from is the lineage's related-thread row, at its own route.
  const source = screen.container.querySelector("[data-task-related-source]");
  expect(source?.textContent).toContain("Made from");
  expect(source?.querySelector("li")?.textContent).toContain("The conversation it came from");
  // A seat with a conversation is a row of its own, before the source and the tasks.
  expect(screen.container.querySelector("[data-task-seat='builder']")).not.toBeNull();
});

it.each(Object.entries(providers))(
  "saves %s and rolls back a rejected switch",
  async (driver, harness) => {
    save.mockReset().mockResolvedValue({ ok: true });
    const value = board({
      task: task({
        settings: [
          {
            seat: "builder",
            title: "Builder",
            harness: "unconfigured",
            now: { harness: "unconfigured", model: "old", active: "off" },
            may: { harness: Object.values(providers), model: true },
            byHarness: { [harness]: { model: true } },
          },
        ],
      }),
    });
    await using screen = await render(
      <BoardTaskContext value={value}>
        <TaskDetailsItem />
      </BoardTaskContext>,
    );
    await screen.getByRole("button", { name: "Seat settings" }).click();
    await screen.getByRole("button", { name: `Choose ${driver}` }).click();
    const choice = { harness, model: "test-model" };
    expect(save).toHaveBeenLastCalledWith("/api/tasks/t1/edit", {
      seats: { builder: choice },
      by: "Sam",
    });
    const toggle = screen.getByRole("switch", { name: "Builder takes part" });
    await toggle.click();
    expect(save).toHaveBeenLastCalledWith("/api/tasks/t1/edit", {
      seats: { builder: { ...choice, active: "on" } },
      by: "Sam",
    });
    save.mockResolvedValueOnce({ ok: false, problems: ["The team needs a builder."], why: "" });
    await toggle.click();
    await expect.element(screen.getByText("The team needs a builder.")).toBeVisible();
    await expect.element(toggle).toHaveAttribute("aria-checked", "true");
  },
);

it("keeps only new board links when a task thread files nested work", () => {
  const rows = ["t0", "t1", "t2", "qa", "nested"].map((id) => ({ id }));
  const current = task({
    followUps: [{ id: "qa", number: 45, title: "QA", state: "ready", lane: "queue" }],
  });
  expect(additionalFiledTasks(rows, current)).toEqual([{ id: "nested" }]);
  expect(additionalFiledTasks(rows, null)).toBe(rows);
});

// The Evidence tab shows the mode the engine recorded for the run, never the board's preference.
const evidence = (execution: unknown) => {
  const view = task({
    card: {
      id: "t1",
      number: 12,
      title: "Fix the sync",
      lane: "ready",
      run: { id: "run-9", state: "running", stage: "build", configuration: "c", execution },
    },
  });
  return <Info environmentId={null} task={view} onChanged={() => {}} />;
};
const openRun = async (screen: Awaited<ReturnType<typeof render>>) =>
  screen.getByRole("button", { name: "Run and evidence" }).click();

it("shows lead as the mode a run actually ran in", async () => {
  await using screen = await render(evidence({ mode: "lead", fallback: null }));
  await openRun(screen);
  await expect.element(screen.getByText("Ran in")).toBeVisible();
  expect(screen.container.querySelector("[data-task-run-mode]")?.textContent).toBe("Lead");
  expect(screen.container.querySelector("[data-task-run-fallback]")).toBeNull();
});

it("shows the recorded fallback and its reason instead of lead", async () => {
  await using screen = await render(
    evidence({
      mode: "engine",
      fallback: { from: "lead", reason: "Lead execution is unavailable." },
    }),
  );
  await openRun(screen);
  expect(screen.container.querySelector("[data-task-run-mode]")?.textContent).toBe(
    "Engine workers",
  );
  await expect.element(screen.getByText("Lead execution is unavailable.")).toBeVisible();
  expect(screen.container.querySelector("[data-task-run-mode='lead']")).toBeNull();
});

it("shows whatever mode the engine recorded, not a fixed fallback label", async () => {
  await using screen = await render(
    evidence({ mode: "t3", fallback: { from: "lead", reason: "Synthetic t3 fallback." } }),
  );
  await openRun(screen);
  expect(screen.container.querySelector("[data-task-run-mode]")?.textContent).toBe("T3 threads");
  await expect.element(screen.getByText("Synthetic t3 fallback.")).toBeVisible();
});

it("shows no mode for a run its engine recorded none for", async () => {
  await using screen = await render(evidence(undefined));
  await openRun(screen);
  await expect.element(screen.getByText("Setup")).toBeVisible();
  expect(screen.container.querySelector("[data-task-run-mode]")).toBeNull();
  expect(screen.container.querySelector("[data-task-run-fallback]")).toBeNull();
});
