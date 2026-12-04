import { RegistryContext } from "@effect/atom-react";
import type { EnvironmentThreadState } from "@t3tools/client-runtime/state/threads";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  OrchestrationV2DispatchCommandError,
  ThreadId,
} from "@t3tools/contracts";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import {
  formatComposerContextReference,
  toComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { AsyncResult, type Atom, AtomRegistry } from "effect/reactivity";
import { createRef, Profiler, useState, type ComponentProps } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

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

import { act, fakeTimers, render as renderUi } from "../../../test/render";
import { makeStreamingTimelineFixture, makeThreadProjectionFixture } from "../../test-fixtures";
import { threadEnvironment } from "../../state/threads";
import { SharedTooltipProvider } from "../ui/shared-tooltip";
import { ToastProvider } from "../ui/toast";
import { QueuedRunsControl, type QueuedRunsControlHandle } from "./QueuedRunsControl";
import { ExpandedImageDialog } from "./ExpandedImageDialog";
import type { ExpandedImagePreview } from "./ExpandedImagePreview";

function setup() {
  state.workflow = null;
  state.calls = [];
  state.result = () => AsyncResult.success(undefined);
}

const baseProps = {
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

it("lays out mixed Hebrew and English queued text from right to left", async () => {
  setup();
  const text = "PR נפתח עם תיקון חשוב.";
  state.workflow = {
    activeRun: null,
    queuedRuns: [
      { run: { id: "run:queued", userMessageId: "message:queued" }, text, attachments: [] },
    ],
  };

  await using _screen = await renderQueue();

  const preview = page.getByText(text, { exact: true }).element();
  const textNode = preview.firstChild!;
  const range = document.createRange();
  range.setStart(textNode, 0);
  range.setEnd(textNode, 2);
  const openingWord = range.getBoundingClientRect();
  range.setStart(textNode, text.length - 1);
  range.setEnd(textNode, text.length);
  expect(range.getBoundingClientRect().right).toBeLessThan(openingWord.left);
});

it.each([false, true])(
  "opens queued images in the existing gallery, pending=%s",
  async (pending) => {
    setup();
    const attachments = ["first.png", "second.png"].map((name) => ({
      type: "image" as const,
      id: name,
      name,
      mimeType: "image/png",
      sizeBytes: 128,
    }));
    state.workflow = {
      activeRun: null,
      queuedRuns: pending
        ? []
        : [
            {
              run: { id: "run:queued", userMessageId: "message:queued" },
              text: "Later",
              attachments,
            },
          ],
    };
    function QueueWithGallery() {
      const [preview, setPreview] = useState<ExpandedImagePreview | null>(null);
      return (
        <>
          <QueuedRunsControl
            {...baseProps}
            optimisticMessages={
              pending
                ? [
                    {
                      id: MessageId.make("message:pending"),
                      inputIntent: "queued_turn",
                      text: "Later",
                      attachments: attachments.map((attachment) => ({
                        ...attachment,
                        previewUrl: `https://assets.test/${attachment.id}`,
                      })),
                    },
                  ]
                : []
            }
            onImageExpand={setPreview}
          />
          {preview ? (
            <ExpandedImageDialog preview={preview} onClose={() => setPreview(null)} />
          ) : null}
        </>
      );
    }
    await using _screen = await renderUi(<QueueWithGallery />);

    await page.getByRole("button", { name: "Preview second.png", exact: true }).click();
    await expect.element(page.getByRole("dialog")).toBeVisible();
    await expect.element(page.getByText("second.png (2/2)", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Previous media", exact: true }).click();
    await expect.element(page.getByText("first.png (1/2)", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Close image preview", exact: true }).click();
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    await expect.element(page.getByText("Later", { exact: true })).toBeVisible();
  },
);

it("links queued assistant quotes to their source and preserves the citation when editing", async () => {
  setup();
  const quotedText = "Cache the parsed config per worktree.";
  const citation = {
    version: 1,
    environmentId: EnvironmentId.make("environment:linked"),
    threadId: ThreadId.make("thread:test"),
    messageId: MessageId.make("message:assistant"),
    text: quotedText,
    start: 0,
    end: quotedText.length,
    prefix: "",
    suffix: "",
  } as const;
  const quote = serializeAssistantCitation(citation);
  const comment = "What happens when a worktree is removed?";
  const commentedQuote = serializeAssistantCitation({ ...citation, comment });
  const quoteAndText = `About this decision:\n\n${commentedQuote}\n\nWhy per worktree?`;
  const inlineImage = formatComposerContextReference({
    kind: "image",
    contextId: toComposerContextId("header"),
    label: "header.png",
  });
  state.workflow = {
    activeRun: { id: "run:active" },
    canPromoteToSteer: true,
    queuedRuns: [
      {
        run: { id: "run:quote-and-text", userMessageId: "message:quote-and-text" },
        text: quoteAndText,
        attachments: [],
      },
      {
        run: { id: "run:inline-image", userMessageId: "message:inline-image" },
        text: `Make the header look like ${inlineImage} and keep the logo.`,
        attachments: [{ type: "image", id: "attachment:header", name: "header.png" }],
      },
    ],
  };
  const onEditQueuedRun = vi.fn();
  await using _screen = await renderQueue({
    onEditQueuedRun,
    optimisticMessages: [
      { id: MessageId.make("message:pending"), inputIntent: "queued_turn", text: quote },
    ],
  });

  const commentedChip = page.getByRole("link", { name: `View cited assistant text: ${comment}` });
  await expect.element(commentedChip).toBeVisible();
  expect(commentedChip.element().getAttribute("href")).toMatch(
    /^\/environment%3Alinked\/thread%3Atest#assistant-citation=/,
  );
  await expect
    .element(page.getByRole("link", { name: `View cited assistant text: ${quotedText}` }))
    .toBeVisible();
  await expect
    .element(
      page.getByText("Make the header look like header.png and keep the logo.", { exact: true }),
    )
    .toBeVisible();

  await page.getByRole("button", { name: "Edit queued message", exact: true }).nth(0).click();
  expect(onEditQueuedRun).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ text: quoteAndText }),
  );
});

it("shows who sent a queued message and folds automation and agent prompts", async () => {
  setup();
  const message = (id: string, fields: Record<string, unknown>) => ({
    id,
    role: "user",
    createdAt: DateTime.makeUnsafe("2026-10-27T12:00:00.000Z"),
    ...fields,
  });
  state.workflow = {
    activeRun: { id: "run:active" },
    canPromoteToSteer: true,
    queuedRuns: [
      [
        "run:automation",
        "GitHub labeled a pull request.\nFollow the runbook.",
        {
          createdBy: "agent",
          scheduledTaskId: "task:webhook",
        },
      ],
      [
        "run:agent",
        "Review finished.",
        {
          createdBy: "agent",
          creationSource: "provider",
          senderThreadId: "thread:lead",
        },
      ],
      [
        "run:linked",
        "Linked review finished.",
        {
          createdBy: "agent",
          creationSource: "mcp",
          linkedSender: {
            environmentId: "environment:linked",
            threadId: "thread:linked-lead",
            title: "Title when sent",
          },
        },
      ],
      [
        "run:server",
        "Continue where you left off.",
        {
          createdBy: "agent",
          creationSource: "server",
        },
      ],
    ].map(([runId, text, fields]) => ({
      run: { id: runId, userMessageId: `${runId}:message` },
      text,
      attachments: [],
      message: message(`${runId}:message`, { text, ...(fields as object) }),
    })),
  };
  const onOpenThread = vi.fn();
  await using _screen = await renderQueue({ onOpenThread });
  // Four rows collapse the queue.
  await page.getByRole("button", { name: "Show all 4 queued" }).click();

  const automation = page.getByRole("button", { name: /PR dispatcher/ });
  await expect.element(automation).toHaveAttribute("aria-expanded", "false");
  await expect.element(page.getByText(/Follow the runbook/)).not.toBeInTheDocument();
  await automation.click();
  await expect.element(page.getByText(/Follow the runbook/)).toBeVisible();
  await expect.element(page.getByRole("link", { name: "Open automation" })).toBeInTheDocument();

  await expect.element(page.getByRole("button", { name: /Release lead/ })).toBeVisible();
  await page.getByRole("button", { name: "Open thread" }).nth(0).click({ force: true });
  expect(onOpenThread).toHaveBeenCalledExactlyOnceWith("thread:lead", "environment:test");
  // A sender in a connected linked environment keeps the title it sent and opens there.
  await expect.element(page.getByRole("button", { name: /Title when sent/ })).toBeVisible();
  await page.getByRole("button", { name: "Open thread" }).nth(1).click({ force: true });
  expect(onOpenThread).toHaveBeenLastCalledWith("thread:linked-lead", "environment:linked");

  await expect.element(page.getByText("Sent by T3 Code")).toBeVisible();
  await expect.element(page.getByText("Continue where you left off.")).toBeVisible();
});

it("stays inside the timeline scroller instead of growing the chat column", async () => {
  setup();
  state.workflow = {
    activeRun: { id: "run:active" },
    canPromoteToSteer: true,
    queuedRuns: [
      {
        run: { id: "run:queued", userMessageId: "message:queued" },
        text: "Later",
        attachments: [],
      },
    ],
  };
  // Mirrors ChatView: a scrollable column, a positioned wrapper, then a non-positioned scroller.
  await using screen = await renderUi(
    <div data-testid="column" style={{ height: 200, overflowY: "auto" }}>
      <div style={{ position: "relative", height: "100%" }}>
        <div style={{ height: "100%", overflowY: "auto" }}>
          <div style={{ height: 1000 }} />
          <QueuedRunsControl {...baseProps} />
        </div>
      </div>
    </div>,
  );
  await expect.element(page.getByText("Later", { exact: true })).toBeInTheDocument();
  const column = screen.getByTestId("column").element();
  expect(column.scrollHeight).toBe(column.clientHeight);
});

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
    canReorder: true,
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

it("tells the user why Send now was rejected", async () => {
  setup();
  const reason = "Target run run:active is stopping and cannot be steered.";
  state.workflow = {
    activeRun: { id: "run:active" },
    canPromoteToSteer: true,
    queuedRuns: [
      {
        run: { id: "run:queued", userMessageId: "message:queued" },
        text: "Follow up",
        attachments: [],
      },
    ],
  };
  state.result = () =>
    AsyncResult.failure(
      Cause.fail(
        new OrchestrationV2DispatchCommandError({
          commandId: CommandId.make("command:promote"),
          commandType: "queued-message.promote-to-steer",
          message: reason,
          detail: reason,
        }),
      ),
    );
  await using _screen = await renderUi(
    <ToastProvider timeout={0}>
      <QueuedRunsControl {...baseProps} />
    </ToastProvider>,
  );

  await page.getByRole("button", { name: "Send now" }).click();
  await vi.waitFor(() => expect(page.getByText(reason).element()).toBeVisible());
});

it("keeps the send shortcut from the composer while Stop blocks the queued message", async () => {
  setup();
  state.workflow = {
    activeRun: { id: "run:active" },
    canPromoteToSteer: true,
    queuedRuns: [
      {
        run: { id: "run:queued", userMessageId: "message:queued" },
        text: "Follow up",
        attachments: [],
        stopBlocksPromotion: true,
      },
    ],
  };
  const ref = createRef<QueuedRunsControlHandle>();
  await using _screen = await renderQueue({ ref });

  await expect.element(page.getByText("Follow up", { exact: true })).toBeVisible();
  expect(ref.current?.steerNext(false)).toBe(true);
  expect(state.calls).toHaveLength(0);
});

it("shares the hover tooltip between Remove and Edit and keeps it when Edit is disabled", async () => {
  setup();
  const reason = "Answer the question to edit queued messages";
  state.workflow = {
    activeRun: { id: "run:active" },
    canPromoteToSteer: true,
    queuedRuns: [
      {
        run: { id: "run:queued", userMessageId: "message:queued" },
        text: "Follow up",
        attachments: [],
      },
    ],
  };
  await using screen = await renderUi(
    <SharedTooltipProvider>
      <QueuedRunsControl {...baseProps} editBlockedReason={reason} />
    </SharedTooltipProvider>,
  );
  using _timers = fakeTimers();

  const editButton = screen.getByRole("button", { name: "Edit queued message", exact: true });
  const removeButton = screen.getByRole("button", { name: "Remove queued message", exact: true });
  expect(editButton.element()).toBeDisabled();

  await userEvent.hover(editButton.element().parentElement!);
  await act(() => vi.advanceTimersByTime(600));
  expect(page.getByText(reason).element()).toBeVisible();

  await userEvent.hover(removeButton);
  await act(() => vi.advanceTimersByTime(1));
  expect(page.getByText("Remove from queue").element()).toBeVisible();
  expect(page.getByText(reason).query()).toBeNull();

  await screen.rerender(
    <SharedTooltipProvider>
      <QueuedRunsControl {...baseProps} />
    </SharedTooltipProvider>,
  );
  await userEvent.hover(editButton);
  await act(() => vi.advanceTimersByTime(1));
  expect(page.getByText("Edit in the composer").element()).toBeVisible();
  expect(page.getByText("Remove from queue").query()).toBeNull();
});
