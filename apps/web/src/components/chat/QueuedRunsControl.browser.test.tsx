import { RegistryContext } from "@effect/atom-react";
import type { EnvironmentThreadState } from "@t3tools/client-runtime/state/threads";
import { MessageId, RunId } from "@t3tools/contracts";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult, type Atom, AtomRegistry } from "effect/reactivity";
import { createRef, Profiler, type ComponentProps } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

const state = vi.hoisted(() => ({
  threadState: null as unknown as Atom.Writable<AsyncResult.AsyncResult<EnvironmentThreadState>>,
  workflow: null as unknown,
  calls: [] as Array<{ command: unknown; value: unknown }>,
  result: null as unknown as () =>
    | AtomCommandResult<void, Error>
    | Promise<AtomCommandResult<void, Error>>,
}));

vi.mock(import("@t3tools/client-runtime/state/thread-workflows"), async (importOriginal) => ({
  ...(await importOriginal()),
  deriveThreadQueueWorkflowState: (() => state.workflow) as never,
}));

vi.mock(import("../../state/entities"), async (importOriginal) => ({
  ...(await importOriginal()),
  // The linked environment is connected, but its thread is not in the loaded shell.
  useQuietThreadShell: ((target: { readonly environmentId: string } | null) =>
    target === null || target.environmentId === "environment:linked"
      ? null
      : { title: "Release lead" }) as never,
}));

vi.mock(import("../../state/environments"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironment: ((environmentId: string | null) =>
    environmentId === "environment:linked" ? { environmentId } : null) as never,
}));

vi.mock(import("../../state/query"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentQuery: (() => ({
    data: { tasks: [{ id: "task:webhook", title: "PR dispatcher" }] },
  })) as never,
}));

// The thread detail atoms are real, fed by one state atom the test writes.
vi.mock(import("../../state/threads"), async (importOriginal) => {
  const { createEnvironmentThreadDetailAtoms, EMPTY_ENVIRONMENT_THREAD_STATE } =
    await import("@t3tools/client-runtime/state/threads");
  const { AsyncResult, Atom } = await import("effect/reactivity");
  const Option = await import("effect/Option");
  const { makeThreadProjectionFixture } = await import("../../test-fixtures");
  state.threadState = Atom.make<AsyncResult.AsyncResult<EnvironmentThreadState>>(
    AsyncResult.success({
      ...EMPTY_ENVIRONMENT_THREAD_STATE,
      data: Option.some(makeThreadProjectionFixture()),
    }),
  ).pipe(Atom.keepAlive);
  return {
    ...(await importOriginal()),
    environmentThreadDetails: createEnvironmentThreadDetailAtoms(() => state.threadState),
  };
});

vi.mock(import("../../state/use-atom-command"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAtomCommand: ((command: unknown) => async (value: unknown) => {
    state.calls.push({ command, value });
    return state.result();
  }) as never,
}));

vi.mock(import("../../assets/assetUrls"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAssetUrls: ((_environmentId: never, resources: ReadonlyArray<{ attachmentId: string }>) =>
    resources.map((resource) => `https://assets.test/${resource.attachmentId}`)) as never,
}));

import "~/index.css";
import { EMPTY_ENVIRONMENT_THREAD_STATE } from "@t3tools/client-runtime/state/threads";

import { act, render as renderUi } from "../../../test/render";
import { makeStreamingTimelineFixture, makeThreadProjectionFixture } from "../../test-fixtures";
import { threadEnvironment } from "../../state/threads";
import { ToastProvider } from "../ui/toast";
import { QueuedRunsControl, type QueuedRunsControlHandle } from "./QueuedRunsControl";

function setup() {
  state.workflow = null;
  state.calls = [];
  state.result = () => AsyncResult.success(undefined);
}

const baseProps = {
  canOperateThread: true,
  environmentId: "environment:test" as never,
  optimisticMessages: [],
  threadId: "thread:test" as never,
  editingRunId: null,
  editBlockedReason: null,
  onEditQueuedRun: () => undefined,
  onCancelEdit: () => undefined,
  timestampFormat: "locale",
  onOpenThread: () => undefined,
  onImageExpand: () => undefined,
} satisfies ComponentProps<typeof QueuedRunsControl>;

async function renderQueue(props: Partial<ComponentProps<typeof QueuedRunsControl>> = {}) {
  return renderUi(<QueuedRunsControl {...baseProps} {...props} />);
}

it.each(["contribution", "critique"] as const)(
  "explains unavailable steering during %s and keeps the queued bubble",
  async (stage) => {
    setup();
    const activeRun = { id: "run:team", status: "starting" };
    state.workflow = {
      activeRun,
      canPromoteToSteer: false,
      canSendNow: false,
      queuedRuns: [
        {
          run: { id: "run:queued", userMessageId: "message:queued" },
          text: "Follow up",
          attachments: [],
        },
      ],
    };
    // The team's seats come from the thread projection the control reads.
    const registry = AtomRegistry.make();
    await using stack = new AsyncDisposableStack();
    stack.defer(() => registry.dispose());
    registry.set(
      state.threadState,
      AsyncResult.success<EnvironmentThreadState>({
        ...EMPTY_ENVIRONMENT_THREAD_STATE,
        data: Option.some({
          ...makeThreadProjectionFixture(),
          runs: [activeRun],
          subagents: [{ teamChat: { sourceRunId: activeRun.id, stage } }],
        } as never),
      }),
    );
    const ref = createRef<QueuedRunsControlHandle>();
    await using screen = await renderUi(
      <RegistryContext.Provider value={registry}>
        <ToastProvider>
          <QueuedRunsControl {...baseProps} ref={ref} />
        </ToastProvider>
      </RegistryContext.Provider>,
    );
    const explanation = "The team is still working — your message runs when this step finishes";
    await expect
      .element(screen.getByRole("listitem", { name: "Queued message 1 of 1, not sent" }))
      .toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Edit queued message" })).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Remove queued message" }))
      .toBeVisible();
    await expect.element(page.getByText(explanation, { exact: true })).not.toBeInTheDocument();
    await act(() => {
      expect(ref.current?.steerNext(false)).toBe(true);
    });
    await expect.element(page.getByText(explanation, { exact: true })).toBeVisible();
    await act(() => {
      expect(ref.current?.steerNext(true)).toBe(true);
    });
    expect(page.getByText(explanation, { exact: true }).elements()).toHaveLength(1);
    await expect.element(screen.getByText("Follow up", { exact: true })).toBeVisible();
  },
);

it("does not re-render while assistant text streams into the thread", async () => {
  setup();
  state.workflow = {
    activeRun: { id: "run:active" },
    canPromoteToSteer: true,
    queuedRuns: [
      {
        run: { id: "run:queued", userMessageId: "message:queued" },
        text: "Run the tests next",
        attachments: [],
      },
    ],
  };
  const base = makeThreadProjectionFixture();
  // Each delta replaces only the streaming reply; every other item keeps its identity.
  const timeline = makeStreamingTimelineFixture().visibleTurnItems;
  const thread = (text: string, done = false) => {
    const items = timeline.map((entry) =>
      entry.item.type === "assistant_message" && entry.item.streaming
        ? {
            ...entry,
            item: done
              ? { ...entry.item, text, streaming: false, status: "completed" as const }
              : { ...entry.item, text },
          }
        : entry,
    );
    return AsyncResult.success<EnvironmentThreadState>({
      ...EMPTY_ENVIRONMENT_THREAD_STATE,
      data: Option.some({
        ...base,
        turnItems: items.map(({ item }) => item),
        visibleTurnItems: items,
      }),
    });
  };
  const registry = AtomRegistry.make();
  await using stack = new AsyncDisposableStack();
  stack.defer(() => registry.dispose());
  registry.set(state.threadState, thread("Hel"));
  let renders = 0;
  await using _screen = await renderUi(
    <RegistryContext.Provider value={registry}>
      <Profiler id="queue" onRender={() => (renders += 1)}>
        <QueuedRunsControl {...baseProps} />
      </Profiler>
    </RegistryContext.Provider>,
  );
  await expect.element(page.getByText("Run the tests next", { exact: true })).toBeVisible();
  const settled = renders;

  await act(() => registry.set(state.threadState, thread("Hello")));
  await act(() => registry.set(state.threadState, thread("Hello there")));
  expect(renders).toBe(settled);

  await act(() => registry.set(state.threadState, thread("Hello there", true)));
  expect(renders).toBeGreaterThan(settled);
});

it("resumes a held queue with only the thread id and follows server workflow updates", async () => {
  setup();
  const queuedRuns = [
    {
      run: { id: "run:queued", userMessageId: "message:queued" },
      text: "Later",
      attachments: [],
    },
  ];
  state.workflow = { isHeld: true, queuedRuns, canSendNow: false };
  await using screen = await renderQueue();
  await expect.element(page.getByText("Queue paused", { exact: true })).toBeVisible();
  await screen.getByRole("button", { name: "Resume queue", exact: true }).click();
  expect(state.calls).toEqual([
    {
      command: threadEnvironment.resumeThreadQueue,
      value: { environmentId: "environment:test", input: { threadId: "thread:test" } },
    },
  ]);
  await expect.element(page.getByText("Queue paused", { exact: true })).toBeVisible();
  state.workflow = { isHeld: false, queuedRuns, canSendNow: false };
  await screen.rerender(<QueuedRunsControl {...baseProps} />);
  await expect.element(page.getByText("Queue paused", { exact: true })).not.toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "Resume queue" })).not.toBeInTheDocument();
  state.workflow = { isHeld: true, queuedRuns: [] };
  await screen.rerender(
    <QueuedRunsControl
      {...baseProps}
      optimisticMessages={[
        {
          id: MessageId.make("message:pending"),
          inputIntent: "queued_turn",
          text: "Saving",
          attachments: [],
        },
      ]}
    />,
  );
  await expect.element(page.getByText("Queue paused", { exact: true })).not.toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "Resume queue" })).not.toBeInTheDocument();
});

it.each(["Resume queue", "Send now"])(
  "disables queue resume while %s is pending",
  async (action) => {
    setup();
    state.workflow = {
      isHeld: true,
      canSendNow: true,
      queuedRuns: [
        {
          run: { id: "run:queued", userMessageId: "message:queued" },
          text: "Later",
          attachments: [],
        },
      ],
    };
    await using screen = await renderQueue();
    let resolve!: (value: AtomCommandResult<void, Error>) => void;
    const pending = new Promise<AtomCommandResult<void, Error>>((complete) => {
      resolve = complete;
    });
    state.result = () => pending;
    await screen.getByRole("button", { name: action, exact: true }).click();
    await expect
      .element(screen.getByRole("button", { name: "Resume queue", exact: true }))
      .toBeDisabled();
    expect(state.calls).toEqual([
      {
        command: threadEnvironment.resumeThreadQueue,
        value: {
          environmentId: "environment:test",
          input: {
            threadId: "thread:test",
            ...(action === "Send now" ? { runId: "run:queued" } : {}),
          },
        },
      },
    ]);
    await act(() => resolve(AsyncResult.success(undefined)));
    await expect
      .element(screen.getByRole("button", { name: "Resume queue", exact: true }))
      .toBeEnabled();
  },
);

it.each([false, true])("reports resume failures unless interrupted=%s", async (interrupted) => {
  setup();
  state.workflow = {
    isHeld: true,
    canSendNow: false,
    queuedRuns: [
      {
        run: { id: "run:queued", userMessageId: "message:queued" },
        text: "Later",
        attachments: [],
      },
    ],
  };
  state.result = () =>
    AsyncResult.failure(
      interrupted ? Cause.interrupt() : Cause.fail(new Error("Queue unavailable")),
    );
  await using screen = await renderUi(
    <ToastProvider>
      <QueuedRunsControl {...baseProps} />
    </ToastProvider>,
  );
  await screen.getByRole("button", { name: "Resume queue", exact: true }).click();
  await expect
    .element(screen.getByRole("button", { name: "Resume queue", exact: true }))
    .toBeEnabled();
  if (interrupted) {
    await expect
      .element(page.getByText("Could not resume queue", { exact: true }))
      .not.toBeInTheDocument();
  } else {
    await expect.element(page.getByText("Could not resume queue", { exact: true })).toBeVisible();
    await expect.element(page.getByText("Queue unavailable", { exact: true })).toBeVisible();
  }
});

it("keeps the send shortcut without sending while editing the first queued message", async () => {
  setup();
  const firstRunId = RunId.make("run:first");
  const secondRunId = RunId.make("run:second");
  state.workflow = {
    activeRun: { id: "run:active" },
    canPromoteToSteer: true,
    queuedRuns: [
      {
        run: { id: firstRunId, userMessageId: "message:first" },
        text: "First follow up",
        attachments: [],
        stopBlocksPromotion: false,
      },
      {
        run: { id: secondRunId, userMessageId: "message:second" },
        text: "Second follow up",
        attachments: [],
        stopBlocksPromotion: false,
      },
    ],
  };
  const ref = createRef<QueuedRunsControlHandle>();
  await using screen = await renderQueue({ ref, editingRunId: firstRunId });

  await expect.element(page.getByText("First follow up", { exact: true })).toBeVisible();
  expect(ref.current?.steerNext(false)).toBe(true);
  expect(state.calls).toHaveLength(0);

  await screen.rerender(<QueuedRunsControl {...baseProps} ref={ref} editingRunId={secondRunId} />);
  await act(async () => {
    expect(ref.current?.steerNext(false)).toBe(true);
  });
  expect(state.calls).toHaveLength(1);
  const moveDown = page.getByRole("button", { name: "Move down" });
  await expect.element(moveDown).toBeEnabled();
  await screen.rerender(<QueuedRunsControl {...baseProps} canOperateThread={false} />);
  await expect.element(moveDown).not.toBeInTheDocument();
});

it("shows a queued code fragment with its first line's indentation", async () => {
  setup();
  const fragment = "  retries: 3\n  timeout: 30";
  state.workflow = {
    activeRun: { id: "run:active" },
    canPromoteToSteer: false,
    queuedRuns: [
      {
        run: { id: RunId.make("run:indented"), userMessageId: "message:indented" },
        text: fragment,
        attachments: [],
        stopBlocksPromotion: false,
      },
    ],
  };
  await using _screen = await renderQueue();

  const bubble = page.getByText("retries: 3", { exact: false });
  await expect.element(bubble).toBeVisible();
  expect(bubble.element().textContent).toBe(fragment);
});
