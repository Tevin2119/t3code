import { useAtomValue } from "@effect/atom-react";
import { boardLaneOf, boardLaneTitle } from "@t3tools/client-runtime/delivery/board-lanes";
import {
  parseTask,
  type TaskBrief,
  type TaskView,
  type TimelineEntry,
} from "@t3tools/client-runtime/delivery/delivery";
import type { MoveBoard } from "@t3tools/client-runtime/delivery/delivery-move";
import { parseMoveBoards } from "@t3tools/client-runtime/delivery/task-actions";
import { taskConversation } from "@t3tools/client-runtime/delivery/task-conversation";
import {
  latestPublication,
  parseBoardList,
  publicationWords,
  shownTimeline,
  taskStageWords,
} from "@t3tools/client-runtime/delivery/task-detail";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";
import { useMessages } from "../../i18n/messages.ts";
import { useIsFocused } from "../../lib/screenState.ts";
import { openUrl } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
import { useDeliveryRead } from "../../state/deliveryBoard.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentThreadShells } from "../../state/threads.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { ListMessage, TextButton } from "../forge/ForgeUI.tsx";
import { Markdown } from "../markdown/Markdown.tsx";
import { ProviderIcon } from "../modelPicker/ProviderIcon.tsx";
import { reconnectEnvironment } from "../settings/environmentActions.ts";
import { useNowMinuteMs } from "../usage/UsageLimits.tsx";
import { Card, useWorkflowThreadTarget } from "../workflows/WorkflowStepCard.tsx";
import { useOpenWorkflowThread } from "../workflows/WorkflowSubject.tsx";
import { cardAge } from "./board.logic.ts";
import { StateChip } from "./BoardScreen.tsx";
import {
  isWebUrl,
  type RelatedSection,
  recentEntries,
  taskPullRequestTarget,
  taskReadState,
  taskRelatedSections,
  taskSeatRows,
  taskWhole,
} from "./taskDetail.logic.ts";
import { TaskDeploymentCard, TaskEvidenceCard } from "./TaskEvidence.tsx";
import { taskReadingStale } from "./taskEvidence.logic.ts";
import { TaskNeedsYou, taskActionMenus } from "./TaskNeedsYou.tsx";
import { leaveTaskAction, taskActionKey, taskActionStateAtom } from "./taskActionState.ts";
import { useTaskActions } from "./useTaskActions.ts";

type Navigation = StackNavigationProp<DetailRoutes>;

/** web's polls: 4 s while the task shows. */
const TASK_POLL_MS = 4_000;
const NO_SHELL = Atom.make(null);

function SectionTitle(props: { readonly children: string }) {
  const theme = useTheme();
  return (
    <Text fontSize={13} fontWeight="semibold" color={theme.secondary}>
      {props.children}
    </Text>
  );
}

function Bullets(props: { readonly title: string; readonly items: ReadonlyArray<string> }) {
  const theme = useTheme();
  if (props.items.length === 0) return null;
  return (
    <View layout={{ gap: 4 }}>
      <SectionTitle>{props.title}</SectionTitle>
      {props.items.map((item, index) => (
        // oxlint-disable-next-line react/no-array-index-key -- the engine's lines may repeat
        <Text key={index} fontSize={14} color={theme.foreground} numberOfLines={0}>
          {`• ${item}`}
        </Text>
      ))}
    </View>
  );
}

function Header(props: { readonly task: TaskView; readonly board: string | null }) {
  const theme = useTheme();
  const m = useMessages();
  const now = useNowMinuteMs();
  const { task } = props;
  const age = cardAge(task.updated, now, m);
  const facts = [task.team, props.board, taskStageWords(task, m)].filter(
    (item): item is string => item !== null && item !== "",
  );
  return (
    <>
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Text fontSize={13} fontWeight="semibold" color={theme.secondary}>
          {`#${task.number}`}
        </Text>
        <StateChip card={task.card} />
        <View layout={{ flex: 1 }} />
        {age === null ? null : (
          <Text fontSize={12} color={theme.tertiary}>
            {age}
          </Text>
        )}
      </View>
      <Text fontSize={18} fontWeight="bold" color={theme.foreground} numberOfLines={0}>
        {task.title}
      </Text>
      <Text fontSize={13} color={theme.secondary} numberOfLines={0}>
        {facts.join(" · ")}
      </Text>
    </>
  );
}

function Seats(props: { readonly task: TaskView }) {
  const theme = useTheme();
  const m = useMessages();
  const now = useNowMinuteMs();
  const rows = taskSeatRows(props.task);
  return (
    <Card>
      <SectionTitle>
        {m(msg({ context: "a board task's section: who works on it" })`Seats`)}
      </SectionTitle>
      {rows.length === 0 ? (
        <Text fontSize={14} color={theme.muted}>
          {m(msg("No seat is working on it."))}
        </Text>
      ) : (
        rows.map((row) => {
          const age = row.since === null ? null : cardAge(row.since, now, m);
          const doing = [row.stage, row.waiting, row.specialist, age].filter(
            (item): item is string => item !== null && item !== "",
          );
          return (
            <View
              key={row.key}
              layout={{ flexDirection: "row", gap: 10, alignItems: "flex-start" }}
            >
              <ProviderIcon driver={row.driver ?? "unknown"} size={18} />
              <View layout={{ flex: 1, gap: 2 }}>
                <Text
                  fontSize={14}
                  fontWeight="semibold"
                  color={theme.foreground}
                  numberOfLines={1}
                >
                  {row.model === null ? row.seat : `${row.seat} · ${row.model}`}
                </Text>
                <Text fontSize={13} color={theme.secondary} numberOfLines={0}>
                  {doing.join(" · ")}
                </Text>
                {row.waitingWhy === null ? null : (
                  <Text fontSize={12} color={theme.muted} numberOfLines={0}>
                    {row.waitingWhy}
                  </Text>
                )}
              </View>
            </View>
          );
        })
      )}
      {props.task.card.blocker === null ? null : (
        <Text fontSize={13} color={theme.muted} numberOfLines={0}>
          {props.task.card.blocker}
        </Text>
      )}
    </Card>
  );
}

function TaskRows(props: {
  readonly title: string;
  readonly tasks: ReadonlyArray<TaskBrief>;
  readonly onOpen: (task: { readonly id: string; readonly title: string }) => void;
}) {
  const m = useMessages();
  if (props.tasks.length === 0) return null;
  return (
    <GroupedSection title={props.title}>
      {props.tasks.map((item) => (
        <GroupedRow
          key={item.id}
          title={`#${item.number} ${item.title}`}
          detail={boardLaneTitle(boardLaneOf(item.lane ?? ""), m, item.state)}
          chevron
          onPress={() => props.onOpen(item)}
        />
      ))}
    </GroupedSection>
  );
}

function Parts(props: {
  readonly task: TaskView;
  readonly onOpen: (task: { readonly id: string; readonly title: string }) => void;
}) {
  const m = useMessages();
  const whole = taskWhole(props.task);
  const titles = {
    parts: (count: number) => m(msg`Parts (${{ count }})`),
    "follow-ups": (count: number) => m(msg`QA follow-ups (${{ count }})`),
    "completed-parts": () => m(msg("Completed parts")),
    "completed-follow-ups": () => m(msg("Completed QA follow-ups")),
    "previous-parts": () => m(msg("Previous parts")),
    "closed-follow-ups": () => m(msg("Closed QA follow-ups")),
  } satisfies Record<RelatedSection, (count: number) => string>;
  return (
    <>
      {whole === null ? null : (
        <GroupedSection
          title={m(msg({ context: "a board task's whole it is a part of" })`Part of`)}
        >
          <GroupedRow
            icon="square.stack.3d.up"
            title={whole.name ?? m(msg("A task on another machine"))}
            {...(whole.opens
              ? {
                  chevron: true,
                  onPress: () => props.onOpen({ id: whole.id, title: whole.name ?? "" }),
                }
              : {})}
          />
        </GroupedSection>
      )}
      {taskRelatedSections(props.task).map((item) => (
        <TaskRows
          key={item.section}
          title={titles[item.section](item.tasks.length)}
          tasks={item.tasks}
          onOpen={props.onOpen}
        />
      ))}
    </>
  );
}

/** The task's thread, pull request and issues, and why a thread isn't opened here. */
function useTaskLinks(environmentId: EnvironmentId, task: TaskView) {
  const m = useMessages();
  const threadTarget = useWorkflowThreadTarget(environmentId);
  // web's rule: the task-level link, and none for a task moved to another machine.
  const conversation = taskConversation(task);
  const thread = conversation.kind === "thread" ? threadTarget(conversation.ref) : null;
  // The thread's own links name the task's issue and its pull request's project on this device.
  const shell = useAtomValue(
    thread?.kind === "direct" ? environmentThreadShells.threadShellAtom(thread.ref) : NO_SHELL,
  );
  const publication = latestPublication(task);
  const pullRequestLink = publication?.pullRequest ?? null;
  const issues = shell?.issues ?? [];
  const threadNote =
    conversation.kind === "none" && conversation.why === "moved"
      ? m(msg("This task is worked on another machine, so its thread isn't opened here."))
      : conversation.kind === "thread" && thread === null
        ? m(msg("This task's thread is on an environment this device can't open."))
        : null;
  const hasRows = thread !== null || pullRequestLink !== null || issues.length > 0;
  const publicationNote =
    publication !== null && (pullRequestLink === null || publication.state === "failed")
      ? publicationWords(publication, m)
      : null;
  return {
    thread,
    shell,
    publication,
    pullRequestLink,
    pullRequest: taskPullRequestTarget(pullRequestLink, shell),
    issues,
    threadNote,
    hasRows,
    publicationWords: publication === null ? null : publicationWords(publication, m),
    // As web's PublicationRows: what became of a publication is said whether or not it has a pull
    // request. Under the section when there is no row for it, or when a failure's reason runs long.
    publicationNote,
    shown: hasRows || threadNote !== null || publicationNote !== null,
  };
}

function Links(props: {
  readonly environmentId: EnvironmentId;
  readonly task: TaskView;
  readonly links: ReturnType<typeof useTaskLinks>;
}) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<Navigation>();
  const openThread = useOpenWorkflowThread();
  const { task } = props;
  const { thread, shell, publication, pullRequestLink, pullRequest, issues, threadNote } =
    props.links;
  const { publicationNote } = props.links;
  const failed = publication?.state === "failed";
  return (
    <>
      {props.links.hasRows ? (
        <GroupedSection
          title={m(
            msg({ context: "a board task's linked thread, pull request and issues" })`Links`,
          )}
        >
          {thread === null ? null : (
            <GroupedRow
              icon="bubble.left.and.bubble.right"
              title={m(msg("Open thread"))}
              chevron
              onPress={() => openThread(thread, task.title)}
            />
          )}
          {publication === null || pullRequestLink === null ? null : (
            <GroupedRow
              icon="arrow.triangle.pull"
              title={m(msg`Pull request #${{ number: pullRequestLink.number }}`)}
              {...(publicationNote !== null || props.links.publicationWords === null
                ? {}
                : { subtitle: props.links.publicationWords })}
              {...(pullRequest === null
                ? {}
                : {
                    chevron: true,
                    onPress: () => {
                      if (pullRequest.kind === "web") return openUrl(pullRequest.url);
                      navigation.push("PullRequest", {
                        environmentId: shell?.environmentId ?? props.environmentId,
                        projectId: pullRequest.projectId,
                        host: pullRequest.host,
                        repository: pullRequest.repository,
                        number: pullRequest.number,
                        title: `#${pullRequest.number}`,
                      });
                    },
                  })}
            />
          )}
          {issues.map((issue) => (
            <GroupedRow
              key={`${issue.tracker}:${issue.scope}:${issue.key}`}
              icon="smallcircle.filled.circle"
              title={`${issue.displayKey} ${issue.title}`}
              chevron
              onPress={() =>
                navigation.push("Issue", {
                  environmentId: shell?.environmentId ?? props.environmentId,
                  projectId: issue.projectId,
                  tracker: issue.tracker,
                  host: issue.host,
                  scope: issue.scope,
                  issueKey: issue.key,
                  title: issue.title,
                })
              }
            />
          ))}
        </GroupedSection>
      ) : null}
      {publicationNote !== null ? (
        <Text
          fontSize={13}
          color={failed ? theme.danger : theme.muted}
          numberOfLines={0}
          layout={{ paddingLeft: 4 }}
        >
          {publicationNote}
        </Text>
      ) : null}
      {threadNote === null ? null : (
        <Text fontSize={13} color={theme.muted} numberOfLines={0} layout={{ paddingLeft: 4 }}>
          {threadNote}
        </Text>
      )}
    </>
  );
}

function Entry(props: { readonly entry: TimelineEntry; readonly now: number }) {
  const theme = useTheme();
  const m = useMessages();
  const { entry } = props;
  const age = cardAge(entry.at, props.now, m);
  return (
    <View layout={{ flexDirection: "row", gap: 8, alignItems: "flex-start" }}>
      <Text
        fontSize={13}
        color={entry.detail ? theme.muted : theme.foreground}
        numberOfLines={0}
        layout={{ flex: 1 }}
      >
        {entry.by === "" ? entry.text : `${entry.by}: ${entry.text}`}
      </Text>
      {age === null ? null : (
        <Text fontSize={11} color={theme.tertiary}>
          {age}
        </Text>
      )}
    </View>
  );
}

/** web's TaskEngineLog on a phone: the latest entries, every step and the earlier ones on request. */
function History(props: { readonly task: TaskView }) {
  const theme = useTheme();
  const m = useMessages();
  const now = useNowMinuteMs();
  const [everyStep, setEveryStep] = useState(false);
  const [all, setAll] = useState(false);
  const shown = shownTimeline(props.task.timeline, everyStep);
  const recent = recentEntries(shown.entries, all);
  return (
    <Card>
      <SectionTitle>
        {m(msg({ context: "a board task's log of what happened" })`History`)}
      </SectionTitle>
      {recent.earlier === 0 ? null : (
        <TextButton
          label={m(msg`Show ${{ count: recent.earlier }} earlier`)}
          onPress={() => setAll(true)}
        />
      )}
      {recent.entries.length === 0 ? (
        <Text fontSize={14} color={theme.muted}>
          {m(msg("Nothing has happened yet."))}
        </Text>
      ) : (
        recent.entries.map((entry) => <Entry key={entry.id} entry={entry} now={now} />)
      )}
      {props.task.working ? (
        <Text fontSize={13} color={theme.muted}>
          {m(msg("The engine is moving this task on."))}
        </Text>
      ) : null}
      {everyStep || shown.hidden > 0 ? (
        <TextButton
          label={
            everyStep
              ? m(msg("Hide the detail"))
              : m(msg`Show every step (${{ count: shown.hidden }} more)`)
          }
          onPress={() => setEveryStep(!everyStep)}
        />
      ) : null}
    </Card>
  );
}

/** The screen's bar and its scrolling page, the same whether the task is read yet or not. */
function TaskFrame(props: {
  readonly title: string;
  readonly menus?: ReturnType<typeof taskActionMenus>;
  readonly onRefresh: () => void;
  readonly children: ReactNode;
}) {
  const theme = useTheme();
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        title={{ text: props.title }}
        {...(props.menus?.menu === undefined ? {} : { menu: props.menus.menu })}
        {...(props.menus === undefined || props.menus.menus.length === 0
          ? {}
          : { menus: props.menus.menus })}
      />
      <ScrollPage
        paddingTop={8}
        paddingBottom={28}
        paddingHorizontal={16}
        gap={12}
        refreshControl={{ refreshing: false, onRefresh: props.onRefresh }}
      >
        {props.children}
      </ScrollPage>
    </View>
  );
}

/** A task that was read: where it stands, what it needs of the person, and what can be done. */
function TaskLoaded(props: {
  readonly environmentId: EnvironmentId;
  readonly task: TaskView;
  readonly board: string | null;
  readonly boards: ReadonlyArray<MoveBoard>;
  readonly problem: string | null;
  /** The reading is old or its re-read fails: its deployments are history, as on web. */
  readonly stale: boolean;
  readonly onRefresh: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<Navigation>();
  const { environmentId, task } = props;
  const actions = useTaskActions({
    environmentId,
    task,
    onDone: props.onRefresh,
    // The draft is gone: its screen closes, as web closes its view. A late answer after
    // the person already left must not pop whatever screen is on top now.
    onDiscarded: () => {
      if (navigation.isFocused()) navigation.goBack();
    },
    paused: props.problem !== null,
  });
  const links = useTaskLinks(environmentId, task);
  const openTask = (next: { readonly id: string; readonly title: string }) =>
    navigation.push("BoardTask", { environmentId, taskId: next.id, title: next.title });
  const hasParts =
    taskWhole(task) !== null || taskRelatedSections(task).some((item) => item.tasks.length > 0);
  return (
    <TaskFrame
      title={`#${task.number}`}
      menus={taskActionMenus(task, actions, props.problem !== null, m, props.boards)}
      onRefresh={props.onRefresh}
    >
      <Card key="header">
        <Header task={task} board={props.board} />
        {/* A failed refresh says so above what was read before, never silently. */}
        {props.problem === null ? null : (
          <Text fontSize={13} color={theme.danger} numberOfLines={0}>
            {props.problem}
          </Text>
        )}
      </Card>
      <TaskNeedsYou key="needs-you" task={task} actions={actions} paused={props.problem !== null} />
      <Card key="asked">
        <SectionTitle>
          {m(msg({ context: "a board task's description" })`What is asked`)}
        </SectionTitle>
        {task.body.trim() === "" ? (
          <Text fontSize={14} color={theme.muted}>
            {m(msg("No description."))}
          </Text>
        ) : (
          <Markdown
            text={task.body}
            onLinkPress={(url) => {
              if (isWebUrl(url)) openUrl(url);
            }}
          />
        )}
        <Bullets title={m(msg("Requirements"))} items={task.requirements} />
        <Bullets title={m(msg("Acceptance criteria"))} items={task.acceptance} />
      </Card>
      <Seats key="seats" task={task} />
      {/* ScrollPage spaces every block, so a section with nothing in it is left out whole. */}
      {hasParts ? (
        <View key="parts" layout={{ gap: 12 }}>
          <Parts task={task} onOpen={openTask} />
        </View>
      ) : null}
      {links.shown ? (
        <View key="links" layout={{ gap: 8 }}>
          <Links environmentId={environmentId} task={task} links={links} />
        </View>
      ) : null}
      <TaskDeploymentCard key="deployment" task={task} stale={props.stale} />
      <TaskEvidenceCard key="evidence" task={task} />
      <History key="history" task={task} />
    </TaskFrame>
  );
}

/**
 * web's task view on a phone: where the task stands, what it needs of the person and what can be
 * done with it, who works on it, its parts, its thread, pull request and issues, and its log.
 */
export function TaskDetailScreen() {
  const m = useMessages();
  const { environmentId, taskId, title } = useRoute().params as DetailRoutes["BoardTask"];
  const focused = useIsFocused();
  const theme = useTheme();
  // An action sent before the connection dropped answers here too, refusal or lost answer.
  const actionKey = taskActionKey(environmentId, taskId);
  const action = useAtomValue(taskActionStateAtom(actionKey));
  // Leaving lets go of the task's action state, unless a request is still out.
  useEffect(() => () => leaveTaskAction(appAtomRegistry, actionKey), [actionKey]);
  const presentation = useAtomValue(environmentPresentations.presentationAtom(environmentId));
  const connected = presentation?.connection.phase === "connected";
  const read = useDeliveryRead(
    environmentId,
    connected ? `/api/tasks/${encodeURIComponent(taskId)}` : null,
    { pollMs: TASK_POLL_MS, polling: focused, m },
  );
  // The boards' names change rarely: read once, as web's task details do.
  const boards = useDeliveryRead(environmentId, connected ? "/api/boards" : null, {
    pollMs: TASK_POLL_MS,
    polling: false,
    m,
  });
  const task = useMemo(() => parseTask(read.body), [read.body]);
  const now = useNowMinuteMs();
  const stale = taskReadingStale({ error: read.error, readAt: read.readAt, now });
  const state = taskReadState({
    pending: read.isPending,
    error: read.error,
    task,
    unreadable: m(msg("The engine's answer is not a task.")),
  });
  const refresh = () => {
    read.refresh();
    boards.refresh();
  };

  if (connected && task !== null) {
    const board =
      parseBoardList(boards.body).find((item) => item.id === task.card.set)?.title ?? task.card.set;
    return (
      <TaskLoaded
        environmentId={environmentId}
        task={task}
        board={board}
        boards={parseMoveBoards(boards.body)}
        problem={state.problem}
        stale={stale}
        onRefresh={refresh}
      />
    );
  }

  const body = (() => {
    if (!connected) {
      const label = presentation?.entry.target.label ?? m(msg("Environment"));
      return (
        <>
          <ListMessage
            icon="bolt.horizontal.circle"
            title={m(msg`${{ environment: label }} is disconnected`)}
            detail={m(msg("Reconnect the environment to load the task."))}
          />
          <TextButton
            label={m(msg("Retry now"))}
            onPress={() => reconnectEnvironment(environmentId)}
          />
          {action.busy ? (
            <Text key="action-busy" fontSize={13} color={theme.muted} numberOfLines={0}>
              {m(msg("Sending to the engine…"))}
            </Text>
          ) : null}
          {action.problem ? (
            <Text key="action-problem" fontSize={13} color={theme.danger} numberOfLines={0}>
              {action.problem}
            </Text>
          ) : null}
        </>
      );
    }
    if (state.problem !== null) {
      return (
        <>
          <ListMessage
            icon="exclamationmark.triangle"
            title={
              read.unreachable
                ? m(msg("Delivery engine not reachable"))
                : m(msg("The task could not be read"))
            }
            detail={state.problem}
          />
          <TextButton label={m(msg("Try again"))} onPress={read.refresh} />
        </>
      );
    }
    return (
      <View layout={{ alignItems: "center", paddingTop: 96 }}>
        <ActivityIndicator layout={{ width: 24, height: 24 }} />
      </View>
    );
  })();

  return (
    <TaskFrame title={title} onRefresh={refresh}>
      {body}
    </TaskFrame>
  );
}
