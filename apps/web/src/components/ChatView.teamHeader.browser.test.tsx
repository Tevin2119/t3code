// After a switch between two empty board-task threads in one ChatView, the team header names the
// thread now open, not the one just left.
import { parseTask } from "@t3tools/client-runtime/delivery/delivery";
import { DeliveryError, WS_METHODS } from "@t3tools/contracts";
import { createMemoryHistory } from "@tanstack/react-router";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily; importing it here keeps its first transform out of the timeout.
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import stylesheet from "~/index.css?inline";
import { getRouter } from "~/router";
import { BoardTaskContext, type BoardTask } from "./delivery/BoardTaskContext";
import {
  answerRpc,
  dispatchedCommands,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  rejectPendingCommand,
  threadWithHistory,
} from "../../test/fakeEnvironment";
import { fakeTimers, render } from "../../test/render";

// The socket is the only fake layer.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, unknown> }>(),
    import("../../test/fakeEnvironment"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

vi.mock("~/components/delivery/TaskTeamHeader", () => ({
  TaskTeamHeader: (props: { readonly threadId: string }) => (
    <section data-testid="task-team-header" data-header-thread={String(props.threadId)} />
  ),
}));
// Names the thread ChatView holds open, beside the header it drew.
vi.mock("~/components/chat/ChatBannerLane", async (importOriginal) => {
  const { ChatBannerLane } = await importOriginal<typeof import("./chat/ChatBannerLane")>();
  return {
    ChatBannerLane: (props: Parameters<typeof ChatBannerLane>[0]) => (
      <>
        <span data-testid="active-thread" data-active-thread={String(props.threadId)} />
        <ChatBannerLane {...props} />
      </>
    ),
  };
});

// Each test swaps in its own fixtures without disposing the last: a disposed fake restores the
// real fetch, and the app's 3 s environment poll would then drop the environment and reconnect
// late in the next test. The page goes with the file, so the last one needs no cleanup.
const serveThreads = (fixtures: Parameters<typeof installFakeEnvironment>[0]) => {
  installFakeEnvironment(fixtures, { sessionId: "board-replay-test", acceptCommands: true });
};

it("an empty board task thread opened from another shows its own team, not the one just left", async () => {
  await page.viewport(1400, 900);
  const style = document.createElement("style");
  style.textContent = stylesheet;
  document.head.append(style);
  const first = { ...threadWithHistory("team-header-first", 0), engineIntake: "board-task:a" };
  const second = { ...threadWithHistory("team-header-second", 0), engineIntake: "board-task:b" };
  serveThreads([first, second]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${second.id}`] }),
  );
  await router.load();
  const app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  try {
    await expect
      .element(page.getByTestId("task-team-header"))
      .toHaveAttribute("data-header-thread", second.id);
    await router.navigate({ to: `/${ENVIRONMENT_ID}/${first.id}` });
    await expect
      .element(page.getByTestId("active-thread"))
      .toHaveAttribute("data-active-thread", first.id);
    // Nothing else renders the timeline again, so a stale header would stay.
    await expect
      .element(page.getByTestId("task-team-header"))
      .toHaveAttribute("data-header-thread", first.id);
  } finally {
    await app[Symbol.asyncDispose]();
    style.remove();
  }
});

// Fake values shaped like secrets and private words: none may reach the thread.
const SENTINELS = ["sk-FAKEfakeFAKE1234567890", "PRIVATE-SEAT-OUTPUT-7731", "PROMPT-SENTINEL-4410"];

// Each case reads its own task, so the app's cached reads of one never answer another.
const seededTask = (id: string, extra: Record<string, unknown> = {}) =>
  parseTask({
    id,
    number: 102,
    title: "Keep the rows",
    body: `Make the sync stop dropping rows.\n\n## How to answer\n${SENTINELS[2]}`,
    requirements: ["Rows survive a restart"],
    state: "doing",
    lane: "in-work",
    card: { id, number: 102, title: "Keep the rows", lane: "in-work" },
    timeline: [
      {
        id: "e1",
        at: "2026-12-01T10:00:00Z",
        source: "event",
        kind: "task.submitted",
        text: "Submitted to team development.",
      },
      {
        id: "e2",
        at: "2026-12-01T10:05:00Z",
        source: "event",
        kind: "run.message-answered",
        text: SENTINELS[1],
      },
    ],
    ...extra,
  });

const feedFor = (task: string) => ({
  task,
  items: [
    {
      id: `event:${task}:41:checks`,
      seq: 41,
      at: "2026-12-01T11:00:00Z",
      kind: "checks",
      text: "Checks ran: 3 passed, 0 failed.",
      result: { status: "pass", summary: "3 passed" },
    },
    {
      id: `event:${task}:40:fallback`,
      seq: 40,
      at: "2026-12-01T10:30:00Z",
      kind: "fallback",
      text: SENTINELS[1],
      fallback: { stage: "build", seat: "builder" },
    },
    {
      id: `event:${task}:42:full-auto`,
      seq: 42,
      at: "2026-12-01T11:30:00Z",
      kind: "full-auto",
      text: `Blocked on token=${SENTINELS[0]}`,
      result: { status: "fail", summary: "blocked" },
    },
  ],
  next: null,
});

type FeedAnswer = { readonly body: unknown } | "refused" | "denied" | "offline";

/** A board task's own thread on its route, with the engine answering the feed as `feed` says. */
async function renderBoardThread(options: {
  readonly turns: number;
  readonly task: BoardTask["task"];
  readonly feed: FeedAnswer | ((path: string) => FeedAnswer);
  readonly sameWords?: boolean;
  readonly holdSend?: () => boolean;
}) {
  await page.viewport(1400, 900);
  const style = document.createElement("style");
  style.textContent = stylesheet;
  document.head.append(style);
  const base = {
    ...threadWithHistory(options.task?.id ?? "seeded-board", options.turns),
    engineIntake: `board-task:${options.task?.id ?? "t"}`,
  };
  const thread = options.sameWords
    ? {
        ...base,
        items: base.items.map((item) =>
          item.type === "user_message" ? { ...item, text: "Please keep the rows." } : item,
        ),
      }
    : base;
  installFakeEnvironment([thread], {
    sessionId: "board-replay-test",
    acceptCommands: true,
    holdCommand: (command) => command.type === "message.dispatch" && !!options.holdSend?.(),
  });
  const reads: string[] = [];
  const feed = answerRpc(WS_METHODS.deliveryRead, ((input: { readonly path: string }) => {
    reads.push(input.path);
    const answer = typeof options.feed === "function" ? options.feed(input.path) : options.feed;
    return typeof answer === "string"
      ? Effect.fail(
          new DeliveryError({
            reason: "refused",
            detail: answer,
            status: answer === "denied" ? 403 : answer === "offline" ? 503 : 404,
          }),
        )
      : Effect.succeed({ readAt: "2026-12-01T12:00:00Z", body: answer.body });
  }) as (input: never) => unknown);
  const errors = vi.spyOn(console, "error");
  const warnings = vi.spyOn(console, "warn");
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  const board: BoardTask = {
    environmentId: ENVIRONMENT_ID,
    taskId: options.task?.id ?? "none",
    task: options.task,
    stale: false,
    refresh: () => {},
    openTask: () => {},
    openTab: () => {},
    decisions: null,
    discuss: null,
    thread: { environmentId: ENVIRONMENT_ID, threadId: thread.id },
    seats: { thread: () => null, rows: [] },
  };
  const view = (stale: boolean) => (
    <BoardTaskContext value={{ ...board, stale }}>
      <AppRoot router={router} />
    </BoardTaskContext>
  );
  const app = await render(view(false), { router: false });
  return {
    thread,
    reads,
    router,
    setStale: (stale: boolean) => app.rerender(view(stale)),
    restart: async () => {
      await app.rerender(
        <BoardTaskContext value={null}>
          <AppRoot router={router} />
        </BoardTaskContext>,
      );
      await app.rerender(view(false));
    },
    // Only what this change could log: a feed or delivery failure, or a repeated React key.
    seedNoise: () =>
      [...errors.mock.calls, ...warnings.mock.calls]
        .map((call) => call.map(String).join(" "))
        .filter((line) => /feed|delivery|same key|board-seed/i.test(line)),
    [Symbol.asyncDispose]: async () => {
      await app[Symbol.asyncDispose]();
      feed[Symbol.dispose]();
      errors.mockRestore();
      warnings.mockRestore();
      style.remove();
    },
  };
}

const seedItems = () =>
  [...document.querySelectorAll("[data-board-seed-item]")].map((node) => [
    node.getAttribute("data-board-seed-item"),
    node.getAttribute("data-seed-id"),
  ]);

it("an empty board thread leads with the brief and shows the engine's feed in order on open", async () => {
  await using screen = await renderBoardThread({
    turns: 0,
    task: seededTask("t-feed"),
    feed: { body: feedFor("t-feed") },
  });
  await expect.element(page.getByText("Checks ran: 3 passed, 0 failed.")).toBeVisible();
  await expect.element(page.getByTestId("task-team-header")).toBeInTheDocument();
  expect(seedItems()).toEqual([
    ["brief", "board-seed:brief:environment-render:t-feed"],
    ["history", "board-seed:feed:t-feed:event:t-feed:40:fallback"],
    ["history", "board-seed:feed:t-feed:event:t-feed:41:checks"],
    ["history", "board-seed:feed:t-feed:event:t-feed:42:full-auto"],
  ]);
  await expect.element(page.getByRole("heading", { name: "Keep the rows" })).toBeVisible();
  await expect
    .element(page.getByText("The engine's own attempt stood in for builder at build."))
    .toBeVisible();
  // Rendered by ChatMarkdown, as any message of the thread is.
  expect(document.querySelector('[data-board-seed-item="brief"] .chat-markdown')).not.toBeNull();
  expect(screen.reads).toEqual(["/api/tasks/t-feed/feed?include=progress&since=0&limit=100"]);
  const shown = document.body.textContent ?? "";
  for (const sentinel of SENTINELS) expect(shown).not.toContain(sentinel);
  // Opening a seeded thread sends nothing: no turn, no steer, no message.
  expect(dispatchedCommands().filter((command) => command.type !== "thread.visit")).toEqual([]);
  expect(screen.seedNoise()).toEqual([]);
});

it("an engine without the feed shows the brief and its timeline, and logs nothing", async () => {
  await using screen = await renderBoardThread({
    turns: 0,
    task: seededTask("t-old"),
    feed: "refused",
  });
  await expect.element(page.getByText("Submitted to team development.")).toBeVisible();
  expect(seedItems()).toEqual([
    ["brief", "board-seed:brief:environment-render:t-old"],
    ["history", "board-seed:timeline:t-old:e1"],
  ]);
  expect(document.body.textContent).not.toContain(SENTINELS[1]);
  expect(screen.seedNoise()).toEqual([]);
});

it("says the history is unavailable when the engine serves neither feed nor timeline", async () => {
  await using screen = await renderBoardThread({
    turns: 0,
    task: seededTask("t-none", { timeline: undefined }),
    feed: "refused",
  });
  await expect.element(page.getByText("History unavailable.")).toBeVisible();
  await expect.element(page.getByRole("heading", { name: "Keep the rows" })).toBeVisible();
  expect(document.body.textContent).not.toContain("No activity yet.");
  expect(screen.seedNoise()).toEqual([]);
});

it("says there is no activity yet for a new task with an empty feed, in other words", async () => {
  await using _screen = await renderBoardThread({
    turns: 0,
    task: seededTask("t-new", { timeline: [] }),
    feed: { body: { task: "t-new", items: [], next: null } },
  });
  await expect.element(page.getByText("No activity yet.")).toBeVisible();
  expect(document.body.textContent).not.toContain("History unavailable.");
  expect(document.querySelector('[data-board-seed-history="empty"] svg')).not.toBeNull();
});

it("a board thread with comments shows the seed once above them and keeps every message id", async () => {
  await using screen = await renderBoardThread({
    turns: 2,
    task: seededTask("t-comments"),
    feed: { body: feedFor("t-comments") },
    sameWords: true,
  });
  await expect.element(page.getByText("Checks ran: 3 passed, 0 failed.")).toBeVisible();
  const userIds = () =>
    [...document.querySelectorAll('[data-message-role="user"]')].map((node) =>
      node.getAttribute("data-message-id"),
    );
  await expect.element(page.getByText("Answer 1 for t-comments.")).toBeVisible();
  expect(userIds()).toEqual(["t-comments-user-0", "t-comments-user-1"]);
  expect(seedItems().filter(([kind]) => kind === "brief")).toHaveLength(1);
  expect(seedItems().filter(([kind]) => kind === "history")).toHaveLength(3);
  // The seed leads: it comes before the first message of the thread.
  const brief = document.querySelector('[data-board-seed-item="brief"]')!;
  const first = document.querySelector('[data-message-role="user"]')!;
  expect(brief.compareDocumentPosition(first) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(screen.router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${screen.thread.id}`);
  expect(dispatchedCommands().filter((command) => command.type !== "thread.visit")).toEqual([]);
  expect(screen.seedNoise()).toEqual([]);
});

it("keeps public rows on a failed next page and retries from the keyboard without duplicating the overlap", async () => {
  let failed = true;
  await using screen = await renderBoardThread({
    turns: 0,
    task: seededTask("t-paged"),
    feed: (path) => {
      if (path.includes("since=0&"))
        return { body: { task: "t-paged", items: feedFor("t-paged").items.slice(0, 2), next: 41 } };
      if (failed) return "refused";
      return { body: feedFor("t-paged") };
    },
  });
  const retry = page.getByRole("button", { name: "Try again" });
  await expect.element(retry).toBeVisible();
  expect(seedItems()).toHaveLength(3);
  const beforeRetry = screen.reads.length;
  failed = false;
  (retry.element() as HTMLButtonElement).focus();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(seedItems()).toHaveLength(4));
  expect(screen.reads.slice(beforeRetry)).toEqual([
    "/api/tasks/t-paged/feed?include=progress&since=41&limit=100",
  ]);
  expect(screen.seedNoise()).toEqual([]);
});

it("dispatches a keyboard comment once to the bound thread without posting to the engine", async () => {
  await using screen = await renderBoardThread({
    turns: 0,
    task: seededTask("t-comment"),
    feed: { body: feedFor("t-comment") },
  });
  await expect.element(page.getByText("Checks ran: 3 passed, 0 failed.")).toBeVisible();
  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("Please check the rows{Enter}");
  const sends = () => dispatchedCommands().filter((command) => command.type === "message.dispatch");
  await vi.waitFor(() => expect(sends()).toHaveLength(1));
  expect(sends()[0]).toMatchObject({ threadId: screen.thread.id, text: "Please check the rows" });
});

it("restores a refused lead comment for a deliberate retry", async () => {
  let hold = true;
  await using screen = await renderBoardThread({
    turns: 0,
    task: seededTask("t-refused"),
    feed: { body: feedFor("t-refused") },
    holdSend: () => hold,
  });
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.keyboard("Review these rows{Enter}");
  const sends = () => dispatchedCommands().filter((command) => command.type === "message.dispatch");
  await vi.waitFor(() => expect(sends()).toHaveLength(1));
  await rejectPendingCommand("Lead is unavailable.");
  await vi.waitFor(() => expect(document.body.innerText).toContain("Lead is unavailable."), {
    timeout: 5000,
  });
  await vi.waitFor(() => expect(editor.element().textContent).toContain("Review these rows"));
  expect(sends()).toHaveLength(1);
  hold = false;
  await userEvent.click(editor);
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(sends()).toHaveLength(2));
  expect(sends()[1]).toMatchObject({ threadId: screen.thread.id, text: "Review these rows" });
});

it("polls the applied slot with an unchanged task timestamp and keeps the thread and comments", async () => {
  const task = "t-connected";
  await using screen = await renderBoardThread({
    turns: 1,
    task: seededTask(task),
    feed: (path) => {
      if (path.includes("since=0&")) return { body: feedFor(task) };
      return {
        body: {
          task,
          items: [
            {
              seq: 54,
              id: `event:${task}:27:worker-stop`,
              kind: "worker-stop",
              worker: { seat: "builder", state: "done" },
              text: "The build finished.",
            },
          ],
          next: null,
        },
      };
    },
  });
  await expect.element(page.getByText("Checks ran: 3 passed, 0 failed.")).toBeVisible();
  await expect.element(page.getByText("The build finished."), { timeout: 12000 }).toBeVisible();
  expect(screen.reads).toContain("/api/tasks/t-connected/feed?include=progress&since=42&limit=100");
  expect(document.querySelector('[data-message-id="t-connected-user-0"]')).not.toBeNull();
  expect(screen.router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${screen.thread.id}`);
  expect(dispatchedCommands().filter((command) => command.type === "message.dispatch")).toEqual([]);
});

it("replays from zero after a stale board reconnects, preserving the thread, comments and notice identity", async () => {
  const task = "t-reconnect";
  let reconnected = false;
  await using screen = await renderBoardThread({
    turns: 1,
    task: seededTask(task),
    feed: () => ({
      body: {
        task,
        items: [
          {
            seq: 1,
            id: `revision:${task}:1:brief`,
            kind: "brief",
            brief: { title: "Original task", body: "Filed before revision two." },
          },
          {
            seq: reconnected ? 22 : 9,
            id: `event:${task}:4:review-verdict`,
            kind: "review-verdict",
            review: { verdict: "approve", stood: !reconnected },
            text: reconnected ? "Verdict set aside." : "Approved.",
          },
        ],
        next: null,
      },
    }),
  });
  await expect.element(page.getByText("Approved.", { exact: true })).toBeVisible();
  const before = seedItems();
  expect(before).toHaveLength(2);
  await screen.setStale(true);
  reconnected = true;
  await screen.setStale(false);
  await expect.element(page.getByText("Verdict set aside.")).toBeVisible();
  expect(screen.reads.at(-1)).toBe(
    "/api/tasks/t-reconnect/feed?include=progress&since=0&limit=100",
  );
  expect(seedItems()).toEqual(before);
  expect(document.querySelector('[data-message-id="t-reconnect-user-0"]')).not.toBeNull();
  expect(screen.router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${screen.thread.id}`);
  expect(dispatchedCommands().filter((command) => command.type === "message.dispatch")).toEqual([]);
});

it("keeps a complete projection through failed first and later pages, remounts, and drops it on denial", async () => {
  const task = "t-cache";
  let mode: "initial" | "first" | "later" | "denied" = "initial";
  await using screen = await renderBoardThread({
    turns: 0,
    task: seededTask(task),
    feed: (path) => {
      if (mode === "initial") return { body: feedFor(task) };
      if (mode === "denied") return "denied";
      if (mode === "later" && path.includes("since=0&"))
        return { body: { task, items: feedFor(task).items.slice(0, 2), next: 41 } };
      return "offline";
    },
  });
  await expect.element(page.getByText("Checks ran: 3 passed, 0 failed.")).toBeVisible();
  const original = seedItems();
  const retry = page.getByRole("button", { name: "Try again" });
  mode = "first";
  await screen.setStale(true);
  await screen.setStale(false);
  await expect.element(retry).toBeVisible();
  expect(seedItems()).toEqual(original);
  mode = "later";
  await screen.setStale(true);
  await screen.setStale(false);
  await vi.waitFor(() => expect(screen.reads.at(-1)).toContain("since=41&"));
  await expect.element(retry).toBeVisible();
  expect(screen.reads.at(-1)).toContain("since=41&");
  expect(seedItems()).toEqual(original);
  mode = "first";
  await screen.restart();
  await expect.element(retry).toBeVisible();
  expect(seedItems()).toEqual(original);
  expect(screen.reads.at(-1)).toContain("since=42&");
  mode = "denied";
  await retry.click();
  await vi.waitFor(() => expect(seedItems()).toEqual([]));
  mode = "first";
  await screen.restart();
  await expect.element(page.getByText("Submitted to team development.")).toBeVisible();
  expect(seedItems().some(([, id]) => id?.includes("board-seed:feed:"))).toBe(false);
});

it("rechecks a corrected verdict at the same slot without polling the whole feed", async () => {
  using _timers = fakeTimers();
  const task = "t-corrected";
  const verdict = {
    id: `event:${task}:10:review-verdict`,
    seq: 21,
    kind: "review-verdict",
    review: { verdict: "approve" },
    text: "Review accepted.",
  };
  await using screen = await renderBoardThread({
    turns: 0,
    task: seededTask(task),
    feed: (path) => {
      const items = path.includes("since=0&")
        ? [verdict]
        : path.includes("since=20&")
          ? [{ ...verdict, text: "Review withdrawn." }]
          : [];
      return { body: { task, items, next: null } };
    },
  });
  await expect.element(page.getByText("Review accepted.")).toBeVisible();
  const before = seedItems();
  for (let tick = 1; tick <= 6; tick++) {
    await vi.advanceTimersByTimeAsync(5000);
    await vi.waitFor(() => expect(screen.reads.length).toBe(tick + 1));
  }
  await expect.element(page.getByText("Review withdrawn.")).toBeVisible();
  expect(seedItems()).toEqual(before);
  expect(screen.reads.filter((path) => path.includes("since=0&"))).toHaveLength(1);
  expect(screen.reads.filter((path) => path.includes("since=21&"))).toHaveLength(5);
  expect(screen.reads.at(-1)).toContain("since=20&");
});

it("settles a full-auto action in place on a poll and on cached remount", async () => {
  using _timers = fakeTimers();
  const task = "t-settlement";
  let status = "pending";
  await using screen = await renderBoardThread({
    turns: 0,
    task: seededTask(task),
    feed: (path) => ({
      body: {
        task,
        items: path.includes("since=42&")
          ? []
          : [
              {
                id: `event:${task}:12:full-auto`,
                seq: 42,
                kind: "full-auto",
                text: "Full auto took an action.",
                result: { status, summary: status },
              },
            ],
        next: null,
      },
    }),
  });
  await expect.element(page.getByText("pending", { exact: true })).toBeVisible();
  const original = seedItems();
  status = "pass";
  for (let tick = 1; tick <= 6; tick++) {
    await vi.advanceTimersByTimeAsync(5000);
    await vi.waitFor(() => expect(screen.reads.length).toBe(tick + 1));
  }
  await expect.element(page.getByText("pass", { exact: true })).toBeVisible();
  expect(seedItems()).toEqual(original);
  status = "fail";
  await screen.restart();
  await expect.element(page.getByText("fail", { exact: true })).toBeVisible();
  expect(seedItems()).toEqual(original);
  expect(screen.reads.slice(-2)).toEqual([
    expect.stringContaining("since=42&"),
    expect.stringContaining("since=41&"),
  ]);
  expect(screen.reads.filter((path) => path.includes("since=0&"))).toHaveLength(1);
});

it("removes stale worker downloads on a poll and reconciles availability on cached remounts", async () => {
  using _timers = fakeTimers();
  const task = "t-evidence-availability";
  const route = "/api/worker-evidence/" + "ab".repeat(32);
  let available = true;
  await using screen = await renderBoardThread({
    turns: 0,
    task: seededTask(task),
    feed: (path) => ({
      body: {
        task,
        items: path.includes("since=5&")
          ? []
          : [
              {
                id: `event:${task}:2:evidence-link`,
                seq: 5,
                kind: "evidence-link",
                text: available ? "A worker attached evidence." : "Worker evidence is unavailable.",
                available,
                ...(available ? { evidence: route } : {}),
              },
            ],
        next: null,
      },
    }),
  });
  const download = page.getByRole("button", { name: "Download", exact: true });
  const unavailable = page.getByText("Worker evidence is unavailable.");
  await expect.element(download).toBeVisible();
  const original = seedItems();
  available = false;
  for (let tick = 1; tick <= 6; tick++) {
    await vi.advanceTimersByTimeAsync(5000);
    await vi.waitFor(() => expect(screen.reads.length).toBe(tick + 1));
  }
  await expect.element(unavailable).toBeVisible();
  await expect.element(download).not.toBeInTheDocument();
  expect(seedItems()).toEqual(original);
  available = true;
  await screen.restart();
  await expect.element(download).toBeVisible();
  await expect.element(unavailable).not.toBeInTheDocument();
  available = false;
  await screen.restart();
  await expect.element(unavailable).toBeVisible();
  await expect.element(download).not.toBeInTheDocument();
  expect(seedItems()).toEqual(original);
  expect(screen.reads.filter((path) => path.includes("since=0&"))).toHaveLength(1);
  expect(screen.reads.filter((path) => path.includes("since=4&"))).toHaveLength(3);
  expect(screen.reads).not.toContain(route);
});

it("downloads worker evidence through the owner read only after a successful retry", async () => {
  const task = "t-worker-evidence";
  const route = "/api/worker-evidence/" + "ab".repeat(32);
  let missing = true;
  await using screen = await renderBoardThread({
    turns: 0,
    task: seededTask(task),
    feed: (path) =>
      path === route
        ? missing
          ? "refused"
          : { body: { data: "AP8=" } }
        : {
            body: {
              task,
              items: [
                {
                  id: `event:${task}:2:evidence-link`,
                  seq: 5,
                  kind: "evidence-link",
                  text: "Worker attached evidence.",
                  evidence: route,
                },
              ],
              next: null,
            },
          },
  });
  await expect.element(page.getByText("Worker attached evidence.")).toBeVisible();
  using click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  using blob = vi.spyOn(URL, "createObjectURL");
  await page.getByRole("button", { name: "Download", exact: true }).click();
  await expect.element(page.getByText("Could not download file")).toBeVisible();
  expect(click).not.toHaveBeenCalled();
  missing = false;
  await page.getByRole("button", { name: "Try again" }).click();
  await vi.waitFor(() => expect(click).toHaveBeenCalledTimes(1));
  expect(screen.reads.filter((path) => path === route)).toHaveLength(2);
  const saved = blob.mock.calls.at(-1)?.[0];
  if (!(saved instanceof Blob)) throw new Error("Expected a downloaded blob");
  expect(Array.from(new Uint8Array(await saved.arrayBuffer()))).toEqual([0, 255]);
  expect(click.mock.contexts[0]).toMatchObject({ download: "evidence.bin" });
});
