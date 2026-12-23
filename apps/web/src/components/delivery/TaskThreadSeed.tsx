import {
  isWorkerEvidencePath,
  AuthOrchestrationReadScope,
  type EnvironmentId,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import {
  EnvironmentQueryStore,
  persistQuery,
} from "@t3tools/client-runtime/state/query-persistence";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import { connectionAtomRuntime } from "../../connection/runtime";
import {
  useEnvironmentScope,
  useEnvironmentScopeDenied,
  useEnvironmentSessionId,
} from "../../state/session";
import { T, useGT } from "gt-react";
import { ClipboardListIcon, CloudOffIcon, HistoryIcon, InboxIcon } from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from "react";

import { createSharedPoll } from "@t3tools/client-runtime/delivery/shared-poll";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { useDeliveryFetch } from "../../state/delivery";
import ChatMarkdown from "../ChatMarkdown";
import { TimelineSystemDivider } from "../chat/TimelineSystemDivider";
import { Button } from "../ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "../ui/empty";
import { DeliveryDiagnosticNotice } from "./DeliveryDiagnosticNotice";
import { TaskFileList, WorkerEvidenceDownload } from "./taskFiles";
import { RunDocument } from "./RunPanel";
import { useBoardTask, type BoardTask } from "./BoardTaskContext";
import {
  mergeProgress,
  parseTaskFeed,
  projectThreadSeed,
  FeedPage,
  correctProgress,
  correctionWindow,
  taskFeedPath,
  type FeedRead,
  type SeedBrief,
  type SeedHistory,
  type SeedItem,
} from "./TaskConversation.logic";
import { time } from "./taskParts";

// One object for every seed, so ChatMarkdown's parse cache keys on it.
const SEED_MARKDOWN = {};

function Markdown(props: { readonly text: string; readonly environmentId: EnvironmentId | null }) {
  return (
    <ChatMarkdown
      text={props.text}
      cwd={undefined}
      environmentId={props.environmentId ?? undefined}
      parseRawHtml={false}
      allowMedia={false}
      extensions={SEED_MARKDOWN}
      headingLevelOffset={2}
    />
  );
}

const list = (items: ReadonlyArray<string>) => items.map((item) => `- ${item}`).join("\n");

function Brief(props: { readonly brief: SeedBrief; readonly environmentId: EnvironmentId | null }) {
  const gt = useGT();
  const { brief } = props;
  return (
    <div className="flex flex-col gap-2" data-board-seed-item="brief" data-seed-id={brief.id}>
      <TimelineSystemDivider label={gt`Task`} icon={ClipboardListIcon} />
      <h3 className="text-sm font-medium break-words">{brief.title}</h3>
      {brief.body ? <Markdown text={brief.body} environmentId={props.environmentId} /> : null}
      {brief.requirements.length > 0 ? (
        <section>
          <h4 className="text-xs font-medium text-muted-foreground">{gt`Requirements`}</h4>
          <Markdown text={list(brief.requirements)} environmentId={props.environmentId} />
        </section>
      ) : null}
      {brief.acceptance.length > 0 ? (
        <section>
          <h4 className="text-xs font-medium text-muted-foreground">{gt`Acceptance criteria`}</h4>
          <Markdown text={list(brief.acceptance)} environmentId={props.environmentId} />
        </section>
      ) : null}
    </div>
  );
}

function Evidence({ route }: { readonly route: string }) {
  const board = useBoardTask();
  const gt = useGT();
  const [open, setOpen] = useState(false);
  if (!board?.task || !board.environmentId) return null;
  if (isWorkerEvidencePath(route))
    return <WorkerEvidenceDownload key={route} environmentId={board.environmentId} route={route} />;
  const file = board.task.files.find((file) => route === `/api/files/${file.id}`);
  if (file) return <TaskFileList environmentId={board.environmentId} files={[file]} compact />;
  const run = /^\/api\/runs\/([\w-]+)\/document\?name=REVIEW\.md$/.exec(route)?.[1];
  return (
    <div>
      <Button
        size="xs"
        variant="ghost"
        onClick={() => (run ? setOpen(true) : board.openTab("task-evidence"))}
      >{gt`Evidence`}</Button>
      {run && open ? (
        <RunDocument
          environmentId={board.environmentId}
          run={run}
          name="REVIEW.md"
          onClose={() => setOpen(false)}
        />
      ) : null}
    </div>
  );
}

function Item(props: { readonly item: SeedItem; readonly environmentId: EnvironmentId | null }) {
  const gt = useGT();
  const { item } = props;
  const fallback = item.fallback;
  return (
    <li className="flex flex-col gap-0.5" data-board-seed-item="history" data-seed-id={item.id}>
      {item.at ? (
        <time dateTime={item.at} className="text-2xs text-muted-foreground">
          {time(item.at)}
        </time>
      ) : null}
      {fallback ? (
        <p className="text-sm">
          {gt`The engine's own attempt stood in for ${{ seat: fallback.seat || "?" }} at ${{
            stage: fallback.stage || "?",
          }}.`}
        </p>
      ) : null}
      {item.text ? <Markdown text={item.text} environmentId={props.environmentId} /> : null}
      {item.summary && item.summary !== item.text ? (
        <p className="text-xs break-words text-muted-foreground">{item.summary}</p>
      ) : null}
      {item.superseded ? (
        <p className="text-xs text-muted-foreground">{gt`Superseded attempt`}</p>
      ) : null}
      {item.evidence ? <Evidence route={item.evidence} /> : null}
    </li>
  );
}

function History(props: {
  readonly history: SeedHistory;
  readonly retry: ReactNode;
  readonly environmentId: EnvironmentId | null;
}) {
  const { history } = props;
  switch (history.kind) {
    case "pending":
      return null;
    case "unavailable":
      return (
        <Empty size="compact" data-board-seed-history="unavailable">
          <EmptyMedia variant="icon">
            <CloudOffIcon />
          </EmptyMedia>
          <EmptyHeader>
            <EmptyTitle>
              <T>History unavailable.</T>
            </EmptyTitle>
            <EmptyDescription>
              <T>The engine did not serve this task's history. The brief and comments stand.</T>
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>{props.retry}</EmptyContent>
        </Empty>
      );
    case "empty":
      return (
        <Empty size="compact" data-board-seed-history="empty">
          <EmptyMedia variant="icon">
            <InboxIcon />
          </EmptyMedia>
          <EmptyHeader>
            <EmptyTitle>
              <T>No activity yet.</T>
            </EmptyTitle>
          </EmptyHeader>
        </Empty>
      );
    case "items":
      return (
        <ol className="flex flex-col gap-3" data-board-seed-history={history.source}>
          {history.items.map((item) => (
            <Item key={item.id} item={item} environmentId={props.environmentId} />
          ))}
        </ol>
      );
  }
}

const pollProgress = createSharedPoll(() => document.visibilityState === "visible");

const progressCache = persistQuery(Schema.NullOr(FeedPage));

function useTaskFeed(board: BoardTask) {
  const { environmentId, taskId, stale, thread } = board;
  const engine = useEnvironmentSettings(
    (environmentId ?? "") as EnvironmentId,
    (settings) => settings.delivery.engineUrl,
  );
  const owner = useEnvironmentSessionId(environmentId);
  const linked = useEnvironmentSessionId(thread?.environmentId ?? null);
  const allowed = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const ownerDenied = useEnvironmentScopeDenied(environmentId, AuthOrchestrationReadScope);
  const threadDenied = useEnvironmentScopeDenied(
    thread?.environmentId ?? null,
    AuthOrchestrationReadScope,
  );
  const denied = ownerDenied || threadDenied || board.accessDenied === true;
  const store = useAtomValue(connectionAtomRuntime, (result) =>
    AsyncResult.isSuccess(result) ? Context.get(result.value, EnvironmentQueryStore) : null,
  );
  const scope = JSON.stringify([
    "board-progress-v1",
    engine,
    environmentId,
    owner,
    taskId,
    thread?.environmentId,
    linked,
    thread?.threadId,
  ]);
  const persistent = !!(owner && linked && thread && allowed && board.task?.id === taskId);
  const fetchPage = useDeliveryFetch(environmentId);
  const read = useEffectEvent((since: number) => fetchPage(taskFeedPath(taskId, since)));
  const [snapshot, setSnapshot] = useState<{ scope: string; feed: FeedRead } | null>(null);
  const previous = useEffectEvent(() =>
    snapshot?.scope === scope && snapshot.feed.kind === "page" ? snapshot.feed.page : null,
  );
  const refresh = useRef<(() => void) | null>(null);
  const lastKey = useRef<{ environmentId: EnvironmentId; scope: string } | null>(null);
  const updated = board.task?.updated;
  const seen = useRef(updated);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Rebuild after reconnect and synchronize the engine's separately advancing cursor with its scoped IndexedDB entry.
  useEffect(() => {
    if (denied) {
      const old = lastKey.current;
      if (old && store)
        void Effect.runPromise(
          progressCache
            .save(old.environmentId, old.scope, null)
            .pipe(Effect.provideService(EnvironmentQueryStore, store)),
        );
      lastKey.current = null;
      void Promise.resolve().then(() => setSnapshot(null));
      return;
    }
    if (!environmentId || stale || !allowed) return;
    const host = environmentId;
    const cache = persistent ? store : null;
    if (cache) lastKey.current = { environmentId, scope };
    const save = (page: FeedPage | null) =>
      cache
        ? Effect.runPromise(
            progressCache
              .save(environmentId, scope, page)
              .pipe(Effect.provideService(EnvironmentQueryStore, cache)),
          )
        : Promise.resolve();
    let cancelled = false;
    let busy = true;
    let applied = previous();
    let staged: FeedPage | null = null;
    let since = 0;
    let rejected = false;
    let ticks = 0;
    let checked = 0;
    let incomplete = false;
    const publish = (feed: FeedRead) => setSnapshot({ scope, feed });
    async function load(poll: boolean, restoredWindow: number | null = null) {
      if (busy || cancelled || (poll && rejected)) return;
      busy = true;
      let check = restoredWindow;
      if (poll && !incomplete && applied) {
        ticks += 1;
        if (ticks % 6 === 0) check = correctionWindow(applied, checked);
      }
      while (!cancelled) {
        const cursor = check ?? since;
        const result = await read(cursor);
        if (cancelled) return;
        if (!result.ok && (result.status === 401 || result.status === 403)) {
          rejected = true;
          applied = null;
          staged = null;
          since = 0;
          publish({ kind: "denied" });
          await save(null);
          break;
        }
        if (rejected && !result.ok) break;
        rejected = false;
        const page = result.ok ? parseTaskFeed(result.body, taskId) : null;
        if (!page || (page.next !== null && page.next <= cursor)) {
          incomplete = true;
          const retained = applied ?? staged;
          publish(
            retained ? { kind: "page", page: retained, incomplete: true } : { kind: "failed" },
          );
          break;
        }
        if (check !== null && applied) {
          checked = page.lastSeq;
          const corrected = correctProgress(applied, page);
          if (corrected !== applied) {
            applied = corrected;
            await save(applied);
            if (!cancelled) publish({ kind: "page", page: applied, incomplete: false });
          }
          break;
        }
        // A failed rebuild must never replace a complete checkpoint with its first page.
        if (since === 0 || staged) {
          staged = mergeProgress(staged ?? { items: [], next: null, lastSeq: 0 }, page);
          if (page.next !== null) {
            since = page.next;
            if (!applied) publish({ kind: "page", page: staged, incomplete: false });
            continue;
          }
        }
        const changed = staged !== null || page.items.length > 0 || page.lastSeq > since;
        if (changed || incomplete || !applied) {
          applied = staged ?? (applied ? mergeProgress(applied, page) : page);
          staged = null;
          if (changed) await save(applied);
          if (!cancelled) publish({ kind: "page", page: applied, incomplete: false });
        }
        incomplete = false;
        since = page.next ?? applied.lastSeq;
        if (page.next === null) break;
      }
      busy = false;
    }
    async function start() {
      if (!applied && cache) {
        const cached = await Effect.runPromise(
          progressCache.load(host, scope).pipe(Effect.provideService(EnvironmentQueryStore, cache)),
        );
        if (cancelled) return;
        applied = Option.getOrNull(cached);
        if (applied) {
          since = applied.lastSeq;
          publish({ kind: "page", page: applied, incomplete: false });
        }
      }
      const restored = since > 0;
      busy = false;
      await load(false);
      if (restored && !incomplete && !rejected && applied) {
        const window = correctionWindow(applied, 0);
        if (window !== null) await load(false, window);
      }
    }
    refresh.current = () => {
      void load(false);
    };
    void start();
    const stop = pollProgress({ scope }, 5000, () => {
      void load(true);
    });
    return () => {
      cancelled = true;
      stop();
      refresh.current = null;
    };
  }, [scope, environmentId, taskId, stale, allowed, denied, persistent, store]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Task edits request the current tail without discarding the replay checkpoint.
  useEffect(() => {
    if (seen.current === updated) return;
    seen.current = updated;
    refresh.current?.();
  }, [updated]);
  const feed: FeedRead = denied
    ? { kind: "denied" }
    : snapshot?.scope === scope
      ? snapshot.feed
      : { kind: environmentId ? "pending" : "failed" };
  return { feed, refresh: () => refresh.current?.(), denied };
}

/**
 * A board task's brief and the history the engine serves for it, shown in its thread. Nothing
 * here is a message of the thread: it is drawn from the engine's reads and sent nowhere.
 */
export function TaskThreadSeed(props: {
  readonly board: BoardTask;
  /** The empty thread shows it alone, so it scrolls itself; in the list it is the first row. */
  readonly placement: "empty" | "list";
  /** The engine's own brief is a message of the thread, so the projected one stands down. */
  readonly nativeBrief: boolean;
  readonly header?: ReactNode;
}) {
  const gt = useGT();
  const { board } = props;
  const { feed, refresh, denied } = useTaskFeed(board);
  const task = board.task;
  if (task === null) return props.header ?? null;
  if (feed.kind === "denied")
    return (
      <div className="chat-content-lane flex flex-col items-start gap-2 p-3">
        <DeliveryDiagnosticNotice code="unauthorized" />
        {!denied ? (
          <Button size="xs" variant="outline" onClick={refresh}>{gt`Try again`}</Button>
        ) : null}
      </div>
    );
  const seed = projectThreadSeed({
    environmentId: board.environmentId,
    task,
    feed,
    nativeBrief: props.nativeBrief,
  });
  const retry = <Button size="xs" variant="outline" onClick={refresh}>{gt`Try again`}</Button>;
  const content = (
    <div className="flex flex-col gap-4">
      {seed.brief ? <Brief brief={seed.brief} environmentId={board.environmentId} /> : null}
      {seed.history.kind === "pending" ? null : (
        <TimelineSystemDivider label={gt`Activity`} icon={HistoryIcon} />
      )}
      <History history={seed.history} environmentId={board.environmentId} retry={retry} />
      {seed.history.kind === "items" && feed.kind === "page" && feed.incomplete ? (
        <div
          role="status"
          className="flex items-center justify-center gap-2 text-xs text-muted-foreground"
        >
          <T>History unavailable.</T>
          {retry}
        </div>
      ) : null}
    </div>
  );
  if (props.placement === "list") {
    return (
      <div className="messages-timeline-row-frame" data-board-thread-seed="list">
        <div className="chat-content-lane pt-2 pb-4">{content}</div>
      </div>
    );
  }
  return (
    <div
      className="h-full w-full self-stretch overflow-y-auto px-3 sm:px-4"
      data-board-thread-seed="empty"
      // A region of its own words that scrolls, so a keyboard reaches all of it.
      tabIndex={0}
      role="region"
      aria-label={gt`Task`}
    >
      <div className="chat-content-lane flex flex-col items-center gap-6 py-4">
        {props.header}
        <div className="w-full">{content}</div>
      </div>
    </div>
  );
}
