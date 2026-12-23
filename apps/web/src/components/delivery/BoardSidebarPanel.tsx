import { useLocation, useNavigate, useSearch } from "@tanstack/react-router";
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import {
  ArrowLeftIcon,
  ChevronRightIcon,
  PlusIcon,
  SearchIcon,
  UsersIcon,
  XIcon,
} from "lucide-react";
import { useMemo, useState, type ReactNode } from "react";

import {
  parseBoard,
  parseCards,
  TASK_PRIORITIES,
  type DeliveryCard,
  type TaskPriority,
  crewLine,
} from "@t3tools/client-runtime/delivery/delivery";
import {
  activeFilters,
  hasFilters,
  LANE_TITLE,
  PRIORITY_LABEL,
  queryValue,
  boardSetOf,
  sidebarCandidates,
  tagChoices,
  type DeliveryBoardSearch,
} from "@t3tools/client-runtime/delivery/delivery-board";
import { cn } from "../../lib/utils";
import {
  useBoardStore,
  useBoardPreferences,
  useBoardControls,
  useDeliveryEnabled,
  useDeliveryRead,
  useMinuteClock,
  useStaleReading,
} from "../../state/delivery";
import { useDeliveryEnvironmentId } from "../../state/delivery";
import { useEnvironments } from "../../state/environments";
import { Button } from "../ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SidebarContent, SidebarGroup, useSidebar } from "../ui/sidebar";
import { APP_BUILD } from "../../branding";
import { ActiveFilterChips, LaneFilterMenu, TagFilterMenu } from "./BoardFilterControls";
import {
  PANEL_GROUPS,
  panelCards,
  panelGroups,
  switcherGroups,
  taskRowOf,
  type PanelGroup,
  type SwitcherFamily,
  type SwitcherRow,
} from "./BoardSidebarPanel.logic";
import { BoardSwitcherRows } from "./BoardSwitcher";
import { Age, CardSigns, laneTone, PriorityPill } from "./taskParts";
import { BoardIcon } from "./BoardIcon";
import { BoardDeploymentControls } from "./BoardDeploymentControls";
import { BoardLinkedVisibilityControls } from "./BoardLinkedVisibilityControls";
import { MergePermissionControls } from "./MergePermissionControls";
import { BoardExecutionControls } from "./BoardExecutionControls";
import { EnvironmentPicker } from "./EnvironmentPicker";
import { EngineDownNotice } from "./EnginePanel";
import { relatedTaskGroups } from "@t3tools/client-runtime/delivery/task-detail";
import { taskHasLineage } from "./relatedTaskGroups";
import { ThreadDetailsSection } from "../chat/ThreadDetailsSection";
import { BoardTaskContext } from "./BoardTaskContext";
import { TaskDetailsItem } from "./TaskDetails";
import { TaskLineage } from "./TaskLineage";
import { TaskRelatedThreads } from "./TaskRelatedThreads";
import { OpenBoardTaskProvider, useOpenBoardTask, type OpenBoardTask } from "./useBoardTaskValue";
import { useOpenSeatThread } from "./useTaskConversation";

/** Each group's name, title and what it says when it is empty, in the order they show. */
const GROUP_TITLES: Readonly<Record<PanelGroup, string>> = {
  waiting: "Waiting on you",
  working: "Being worked on",
  chats: "Team chats",
  drafts: "Drafts",
  open: "With the team",
  done: "Done",
};

const ANY = "__any__";

function Row(props: {
  readonly card: DeliveryCard;
  readonly now: number;
  readonly selected: boolean;
  readonly onOpen: (card: DeliveryCard) => void;
}) {
  const { card } = props;
  return (
    <li>
      <button
        type="button"
        data-board-panel-task={card.id}
        aria-current={props.selected ? "page" : undefined}
        onClick={() => props.onOpen(card)}
        className={cn(
          "flex w-full cursor-pointer flex-col gap-0.5 rounded-md px-2 py-1.5 text-left text-xs hover:bg-sidebar-row-hover",
          props.selected && "bg-sidebar-row-selected",
        )}
      >
        <span className="flex items-center gap-1.5">
          <span className={cn("size-2 shrink-0 rounded-full", laneTone(card.lane).bar)} />
          <span className="font-mono text-3xs text-sidebar-muted-foreground">#{card.number}</span>
          <span className="min-w-0 flex-1 truncate font-medium">{card.title}</span>
          <Age at={card.updated} now={props.now} label="Last changed" />
        </span>
        <span className="flex items-center gap-2 pl-3.5">
          <PriorityPill priority={card.priority} />
          <CardSigns card={card} />
          {card.workers.length > 0 ? (
            <span className="truncate text-3xs text-sidebar-muted-foreground">
              {crewLine(card)}
            </span>
          ) : null}
        </span>
      </button>
    </li>
  );
}

/**
 * A group of the sidebar that folds by its header, as the groups of threads do. The choice is
 * kept on this device. The header is a full row, so that it is easy to reach on a phone.
 */
function Group(props: {
  readonly environmentId: EnvironmentId | null;
  readonly name: string;
  readonly title: string;
  readonly count?: number;
  readonly hint?: string | null;
  readonly defaultFolded?: boolean;
  readonly children: ReactNode;
}) {
  const stored = useBoardPreferences(props.environmentId).panelFolds[props.name];
  const { foldPanel } = useBoardControls(props.environmentId);
  const folded = stored ?? props.defaultFolded ?? false;
  return (
    <section data-board-panel-section={props.name} data-folded={folded ? "true" : "false"}>
      <button
        type="button"
        className="flex min-h-8 w-full cursor-pointer items-center gap-1 rounded-md px-1 text-left text-3xs font-medium tracking-wide text-sidebar-muted-foreground uppercase hover:bg-sidebar-row-hover"
        aria-expanded={!folded}
        onClick={() => foldPanel(props.name, !folded)}
        data-board-panel-fold={props.name}
      >
        <ChevronRightIcon
          className={cn(
            "size-3.5 shrink-0 transition-transform duration-150",
            !folded && "rotate-90",
          )}
        />
        <span className="min-w-0 flex-1 truncate">{props.title}</span>
        {props.count !== undefined ? <span className="font-mono">{props.count}</span> : null}
      </button>
      {folded && props.hint ? (
        <p className="px-6 pb-1 text-3xs text-sidebar-muted-foreground normal-case">{props.hint}</p>
      ) : null}
      {folded ? null : props.children}
    </section>
  );
}

function Section(props: {
  readonly environmentId: EnvironmentId | null;
  readonly title: string;
  readonly cards: ReadonlyArray<DeliveryCard>;
  readonly empty?: string;
  readonly now: number;
  readonly selected: string | null;
  readonly onOpen: (card: DeliveryCard) => void;
  readonly name: string;
  readonly defaultFolded?: boolean;
}) {
  if (props.cards.length === 0 && !props.empty) return null;
  return (
    <Group
      environmentId={props.environmentId}
      name={props.name}
      title={props.title}
      count={props.cards.length}
      {...(props.defaultFolded ? { defaultFolded: true } : {})}
    >
      {props.cards.length === 0 ? (
        <p className="px-2 pb-1 text-xs text-sidebar-muted-foreground">{props.empty}</p>
      ) : (
        <ul className="flex flex-col">
          {props.cards.map((card) => (
            <Row
              key={card.id}
              card={card}
              now={props.now}
              selected={props.selected === card.id}
              onOpen={props.onOpen}
            />
          ))}
        </ul>
      )}
    </Group>
  );
}

/** A group of the switcher: its tasks as rows, with the open task's family nested under its root. */
function SwitcherSection(props: {
  readonly environmentId: EnvironmentId | null;
  readonly name: string;
  readonly title: string;
  readonly rows: ReadonlyArray<SwitcherRow>;
  readonly empty?: string;
  readonly defaultFolded?: boolean;
  readonly list: (rows: ReadonlyArray<SwitcherRow>) => ReactNode;
}) {
  if (props.rows.length === 0 && !props.empty) return null;
  return (
    <Group
      environmentId={props.environmentId}
      name={props.name}
      title={props.title}
      count={props.rows.filter((row) => row.kind === "task").length}
      {...(props.defaultFolded ? { defaultFolded: true } : {})}
    >
      {props.rows.length === 0 ? (
        <p className="px-2 pb-1 text-xs text-sidebar-muted-foreground">{props.empty}</p>
      ) : (
        props.list(props.rows)
      )}
    </Group>
  );
}

/**
 * On the Board, the task the route opens, built once for the column and the task view, so both
 * read it on one clock and its actions send one request at a time.
 */
export function BoardOpenTaskRoute(props: { readonly children: ReactNode }) {
  const search = useSearch({ strict: false }) as DeliveryBoardSearch;
  const pathname = useLocation({ select: (location) => location.pathname });
  const onBoard = pathname === "/board";
  const environmentId = useDeliveryEnvironmentId(
    onBoard && search.new ? (search.from ?? null) : null,
    onBoard ? (search.environment ?? null) : null,
  );
  const enabled = useDeliveryEnabled(environmentId);
  const navigate = useNavigate();
  const open = (task: string | null) =>
    void navigate({
      to: "/board",
      search: {
        ...(environmentId ? { environment: environmentId } : {}),
        ...(task ? { task } : {}),
      },
    });
  return (
    <OpenBoardTaskProvider
      environmentId={enabled ? environmentId : null}
      // A linked machine's task is read over the link by its own page, never from this engine.
      taskId={onBoard && !search.linked ? (search.task ?? null) : null}
      onOpenTask={open}
      onDiscarded={() => open(null)}
    >
      {props.children}
    </OpenBoardTaskProvider>
  );
}

/**
 * The open task's facts, at the top of the column: the Task item and its lineage, from the
 * reading the task view shares. A refusal shows under the task view's header.
 */
function BoardTaskFacts(props: { readonly value: OpenBoardTask | null }) {
  const gt = useGT();
  const board = props.value?.board ?? null;
  const task = props.value?.task ?? null;
  const read = props.value?.read ?? null;
  return (
    <BoardTaskContext value={board}>
      <SidebarGroup className="px-0" data-board-panel-task-facts={board?.taskId}>
        {task ? (
          <>
            <TaskDetailsItem />
            {taskHasLineage(board) ? (
              <ThreadDetailsSection
                headingId={`task-lineage-${task.id}`}
                title={gt({ context: "thread details section: parent and child agents" })`Lineage`}
              >
                <TaskLineage />
              </ThreadDetailsSection>
            ) : null}
            <TaskRelatedThreads />
          </>
        ) : (
          <p className="px-3 text-xs text-sidebar-muted-foreground" role="status">
            {read?.error
              ? gt`The engine did not answer.`
              : !read || read.isPending
                ? gt`Reading the task...`
                : gt`There is no such task.`}
          </p>
        )}
      </SidebarGroup>
    </BoardTaskContext>
  );
}

/**
 * The sidebar while the Board is open: tasks in place of
 * threads. A task is started, found and opened from here, and what waits for
 * a person is at the top.
 */
export function BoardSidebarPanel() {
  const search = useSearch({ strict: false }) as DeliveryBoardSearch;
  const pathname = useLocation({ select: (location) => location.pathname });
  const onBoard = pathname === "/board";
  const environmentId = useDeliveryEnvironmentId(
    onBoard && search.new ? (search.from ?? null) : null,
    onBoard ? (search.environment ?? null) : null,
  );
  return (
    <EnvironmentBoardSidebar key={environmentId ?? "unavailable"} environmentId={environmentId} />
  );
}

function EnvironmentBoardSidebar({
  environmentId,
}: {
  readonly environmentId: EnvironmentId | null;
}) {
  const { isReady } = useEnvironments();
  const enabled = useDeliveryEnabled(environmentId);
  const setDeliveryEnvironment = useBoardStore((state) => state.setDeliveryEnvironment);
  const navigate = useNavigate();
  const { isMobile, setOpenMobile } = useSidebar();
  const [mobileSearchOpen, setMobileSearchOpen] = useState(false);
  const location = useLocation({
    select: (at) => ({
      pathname: at.pathname,
      search: at.search as {
        task?: string;
        thread?: string;
        linked?: string;
        settings?: boolean;
      },
    }),
  });
  const selected = location.search.task ?? location.search.thread ?? null;
  const preferences = useBoardPreferences(environmentId);
  const { filters, view } = preferences;
  const { setFilters, clearFilters } = useBoardControls(environmentId);
  const boardSet = boardSetOf(preferences.boardSet);
  const now = useMinuteClock();
  const gt = useGT();
  // With a task open the column is a switcher: its search is its own, and the board's filters
  // stay as they were for the board.
  const openTaskId = location.pathname === "/board" ? (location.search.task ?? null) : null;
  const switching = openTaskId !== null;
  const [switcherQuery, setSwitcherQuery] = useState("");
  // The switcher's search lasts from task to task; the next time a task opens it starts empty.
  const [wasSwitching, setWasSwitching] = useState(switching);
  if (wasSwitching !== switching) {
    setWasSwitching(switching);
    if (!switching) setSwitcherQuery("");
  }

  const q = (switching ? switcherQuery : filters.q).trim();
  // The engine looks in what is asked too, which a card does not carry.
  const read = useDeliveryRead(
    enabled ? environmentId : null,
    q
      ? `/api/tasks?q=${queryValue(q)}&limit=100&set=${boardSet}`
      : `/api/tasks?limit=200&set=${boardSet}`,
    { pollMs: 6_000 },
  );
  // The columns of the board, as the engine names them, for the filter by column.
  const lanesRead = useDeliveryRead(
    enabled ? environmentId : null,
    `/api/lanes?view=${view}&set=${boardSet}`,
    {
      pollMs: 15_000,
    },
  );
  const board = useMemo(() => parseBoard(lanesRead.body), [lanesRead.body]);
  const stale = useStaleReading(lanesRead.readAt);
  const laneChoices = useMemo(
    () =>
      (board?.lanes ?? []).map((lane) => ({
        lane: lane.lane,
        title: lane.title,
        count: lane.cards.length,
      })),
    [board],
  );
  const laneTitle = (lane: string) =>
    laneChoices.find((item) => item.lane === lane)?.title ?? LANE_TITLE[lane] ?? lane;
  const taskCards = useMemo(() => parseCards(read.body), [read.body]);
  const boardCards = useMemo(() => (board?.lanes ?? []).flatMap((lane) => lane.cards), [board]);
  // The list of tasks stops at 200, so the cards of the board fill in what it left out.
  const cards = useMemo(
    () => sidebarCandidates(taskCards, boardCards, q),
    [taskCards, boardCards, q],
  );
  const kept = panelCards(cards, filters, switching);
  // The open task as the task view reads it, for its facts and its family.
  const openShared = useOpenBoardTask();
  const openTaskValue = openShared?.board?.taskId === openTaskId ? openShared : null;
  const openTask = openTaskValue?.task ?? null;
  const conversation = openTaskValue?.conversation ?? null;
  const openSeatThread = useOpenSeatThread(conversation?.ref ?? null);
  const family: SwitcherFamily | null = openTask
    ? {
        open: openTask.card,
        parent: openTask.parent,
        children: [
          ...relatedTaskGroups(openTask.card.parts).current,
          ...relatedTaskGroups(openTask.followUps).current,
        ],
        seats: (openTask.council?.seats ?? []).flatMap((item) => {
          const thread = conversation?.seats.thread(item.seat) ?? null;
          return thread ? [{ seat: item.seat, activity: item.activity, thread }] : [];
        }),
      }
    : null;
  const teams = useMemo(() => [...new Set(cards.map((card) => card.team))].sort(), [cards]);
  // From every card that was read, never from the ones a filter kept.
  const tags = useMemo(
    () => tagChoices([boardCards, taskCards], filters.tags),
    [boardCards, taskCards, filters.tags],
  );

  const close = () => {
    if (isMobile) setOpenMobile(false);
  };
  const goToTask = (taskId: string) => {
    close();
    void navigate({
      to: "/board",
      search: { task: taskId, ...(environmentId ? { environment: environmentId } : {}) },
    });
  };
  const open = (card: DeliveryCard) => goToTask(card.id);
  const chooseEnvironment = (environment: string) => {
    setDeliveryEnvironment(environment);
    void navigate({ to: "/board", search: { environment } });
  };
  // A linked machine is read through this environment, so it stays the chosen one.
  const chooseLinkedMachine = (peerEnvironmentId: string) => {
    if (environmentId) setDeliveryEnvironment(environmentId);
    void navigate({
      to: "/board",
      search: {
        ...(environmentId ? { environment: environmentId } : {}),
        linked: peerEnvironmentId,
      },
    });
  };
  // Until the tasks are read, an empty list says nothing about the board.
  const unread =
    read.readAt === null && cards.length === 0
      ? read.error
        ? "The engine did not answer."
        : "Reading the board..."
      : null;
  const searching = switching ? q !== "" : hasFilters(filters);
  const filterCount = activeFilters(filters, laneTitle).filter((item) => item.key !== "q").length;
  const groups = panelGroups(kept);
  const switcherRows = switching && !searching ? switcherGroups(kept, family) : null;
  const found = kept.map((card) => taskRowOf(card, card, 0, card.id === openTaskId));
  const backToBoard = () => {
    close();
    void navigate({ to: "/board", search: environmentId ? { environment: environmentId } : {} });
  };
  const switcherList = (rows: ReadonlyArray<SwitcherRow>) => (
    <BoardSwitcherRows
      rows={rows}
      onOpenTask={goToTask}
      onOpenSeat={(thread, title, intent) => {
        close();
        openSeatThread(thread, title, intent);
      }}
    />
  );

  const backRow = (
    <SidebarGroup>
      <div className="flex">
        <Button size="sm" variant="ghost" onClick={backToBoard} data-board-panel-back>
          <ArrowLeftIcon />
          {gt`Back to board`}
        </Button>
      </div>
    </SidebarGroup>
  );

  // A linked machine's tasks are not this environment's: none are listed here, and each is
  // opened from the board workspace, where the machine's boards are shown.
  if (location.search.linked)
    return (
      <SidebarContent className="overflow-x-hidden" data-board-panel data-board-panel-linked>
        <SidebarGroup>
          <div className="flex flex-col gap-2">
            <EnvironmentPicker
              value={environmentId}
              onChoose={chooseEnvironment}
              onChooseLinked={chooseLinkedMachine}
            />
            <p className="px-1 text-xs text-sidebar-muted-foreground">
              A linked machine&apos;s shared boards are open in the board workspace. Their tasks
              open there too; none of the machine&apos;s threads or tasks are listed here.
            </p>
          </div>
        </SidebarGroup>
      </SidebarContent>
    );

  // Where tasks are found and started: on the board's column, or in the open task's Tasks group.
  const controls = (
    <>
      <EnvironmentPicker value={environmentId} onChoose={chooseEnvironment} />
      <div className="flex items-center gap-1">
        <Button
          size="sm"
          className="flex-1 justify-start"
          disabled={!enabled}
          onClick={() => {
            close();
            void navigate({
              to: "/board",
              search: { new: true, ...(environmentId ? { environment: environmentId } : {}) },
            });
          }}
          data-board-panel-new
        >
          <PlusIcon />
          New task
        </Button>
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label="Profiles"
          onClick={() => {
            close();
            if (environmentId) setDeliveryEnvironment(environmentId);
            void navigate({ to: "/profiles" });
          }}
          data-board-panel-profiles
        >
          <UsersIcon />
        </Button>
        {switching ? null : (
          <Button size="icon-sm" variant="ghost" aria-label="Show the board" onClick={backToBoard}>
            <BoardIcon />
          </Button>
        )}
        <Button
          size="icon-sm"
          variant={q ? "secondary" : "ghost"}
          aria-label={mobileSearchOpen ? "Close task search" : "Search tasks"}
          aria-expanded={mobileSearchOpen}
          className="md:hidden"
          onClick={() => setMobileSearchOpen((open) => !open)}
        >
          {mobileSearchOpen ? <XIcon /> : <SearchIcon />}
        </Button>
      </div>

      <InputGroup className="hidden h-8 md:inline-flex">
        <InputGroupAddon>
          <SearchIcon className="size-3.5 text-sidebar-muted-foreground" />
        </InputGroupAddon>
        <InputGroupInput
          size="compact"
          type="search"
          aria-label="Search tasks"
          placeholder="#1001, a title, a tag"
          value={switching ? switcherQuery : filters.q}
          onChange={(event) =>
            switching ? setSwitcherQuery(event.target.value) : setFilters({ q: event.target.value })
          }
          data-board-panel-search
        />
      </InputGroup>
      {mobileSearchOpen ? (
        <InputGroup className="h-8 md:hidden">
          <InputGroupAddon>
            <SearchIcon className="size-3.5 text-sidebar-muted-foreground" />
          </InputGroupAddon>
          <InputGroupInput
            size="compact"
            type="search"
            aria-label="Search tasks"
            placeholder="#1001, a title, a tag"
            value={switching ? switcherQuery : filters.q}
            onChange={(event) =>
              switching
                ? setSwitcherQuery(event.target.value)
                : setFilters({ q: event.target.value })
            }
            data-board-panel-search
            autoFocus
          />
        </InputGroup>
      ) : null}

      {boardSet !== "unsorted" ? (
        <p className="px-1 text-3xs text-sidebar-muted-foreground" data-board-panel-set={boardSet}>
          Showing: {board?.sets.find((item) => item.id === boardSet)?.title ?? boardSet}. Change it
          at the top of the Board.
        </p>
      ) : null}
    </>
  );
  const list = (
    <div className="flex flex-col gap-1">
      {!environmentId ? (
        <p className="px-2 text-xs text-sidebar-muted-foreground">
          {isReady ? "This environment is unavailable." : "Loading environments..."}
        </p>
      ) : !enabled ? (
        <p className="px-2 text-xs text-sidebar-muted-foreground">
          Delivery is turned off for this environment.
        </p>
      ) : read.error && cards.length === 0 ? (
        <EngineDownNotice
          className="px-2 text-xs"
          environmentId={environmentId}
          message={`Delivery engine not reachable. ${read.error}`}
        />
      ) : switching ? (
        searching ? (
          <SwitcherSection
            environmentId={environmentId}
            name="found"
            title="Found"
            rows={found}
            empty={unread ?? "No task matches."}
            list={switcherList}
          />
        ) : (
          PANEL_GROUPS.map((group) => (
            <SwitcherSection
              key={group}
              environmentId={environmentId}
              name={group}
              title={GROUP_TITLES[group]}
              rows={switcherRows?.[group] ?? []}
              {...(group === "waiting" ? { empty: unread ?? "Nothing waits for you." } : {})}
              {...(group === "done" &&
              !switcherRows?.done.some((row) => row.kind === "task" && row.current)
                ? { defaultFolded: true }
                : {})}
              list={switcherList}
            />
          ))
        )
      ) : searching ? (
        <Section
          environmentId={environmentId}
          name="found"
          title="Found"
          cards={kept}
          empty={unread ?? "No task matches."}
          now={now}
          selected={selected}
          onOpen={open}
        />
      ) : (
        <>
          <Section
            environmentId={environmentId}
            name="waiting"
            title="Waiting on you"
            cards={groups.waiting}
            empty={unread ?? "Nothing waits for you."}
            now={now}
            selected={selected}
            onOpen={open}
          />
          <Section
            environmentId={environmentId}
            name="working"
            title="Being worked on"
            cards={groups.working}
            now={now}
            selected={selected}
            onOpen={open}
          />
          <Section
            environmentId={environmentId}
            name="chats"
            title="Team chats"
            cards={groups.chats}
            now={now}
            selected={selected}
            onOpen={open}
          />
          <Section
            environmentId={environmentId}
            name="drafts"
            title="Drafts"
            cards={groups.drafts}
            now={now}
            selected={selected}
            onOpen={open}
          />
          <Section
            environmentId={environmentId}
            name="open"
            title="With the team"
            cards={groups.open}
            now={now}
            selected={selected}
            onOpen={open}
          />
          <Section
            environmentId={environmentId}
            name="done"
            title="Done"
            cards={groups.done}
            now={now}
            selected={selected}
            onOpen={open}
            defaultFolded
          />
        </>
      )}
    </div>
  );
  const build = (
    <p
      className="mt-auto mx-(--sidebar-content-inset) px-2 pb-2 font-mono text-3xs text-sidebar-muted-foreground"
      data-app-build={APP_BUILD}
    >
      build {APP_BUILD}
    </p>
  );

  // With the board's delivery settings open the column holds them, and the page its deployments.
  const settingsBoard =
    location.pathname === "/board" && location.search.settings === true
      ? (board?.sets.find((item) => item.id === boardSet && item.kind === "own") ?? null)
      : null;
  if (settingsBoard && environmentId)
    return (
      <SidebarContent className="overflow-x-hidden" data-board-panel data-board-panel-settings>
        {backRow}
        <SidebarGroup>
          <p className="px-1 text-xs font-medium">{settingsBoard.title}</p>
        </SidebarGroup>
        <SidebarGroup>
          <div className="px-1">
            <BoardDeploymentControls
              environmentId={environmentId}
              board={settingsBoard.id}
              target={settingsBoard.target}
              link={settingsBoard.deployment}
              stale={stale}
              onDone={lanesRead.refresh}
            />
          </div>
        </SidebarGroup>
        <SidebarGroup>
          <div className="px-1">
            <MergePermissionControls
              environmentId={environmentId}
              path={`/api/boards/${settingsBoard.id}/merge-permission`}
              policy={settingsBoard.mergePermission}
              stale={stale}
              onDone={lanesRead.refresh}
            />
          </div>
        </SidebarGroup>
        <SidebarGroup>
          <div className="px-1">
            <BoardExecutionControls
              key={`${environmentId}:${settingsBoard.id}`}
              environmentId={environmentId}
              board={settingsBoard.id}
            />
          </div>
        </SidebarGroup>
        <SidebarGroup>
          <div className="px-1">
            <BoardLinkedVisibilityControls
              environmentId={environmentId}
              board={settingsBoard.id}
              visibility={settingsBoard.linkedVisibility}
              onDone={lanesRead.refresh}
            />
          </div>
        </SidebarGroup>
        {build}
      </SidebarContent>
    );

  // With a task open the column is the task's: its facts, then the tasks one fold away.
  if (switching)
    return (
      <SidebarContent className="overflow-x-hidden" data-board-panel>
        {backRow}
        <BoardTaskFacts value={openTaskValue} />
        <SidebarGroup>
          <Group
            environmentId={environmentId}
            name="tasks"
            title={gt`Tasks`}
            count={kept.length}
            defaultFolded
          >
            <div className="flex flex-col gap-2 pt-1 pb-2">{controls}</div>
            {list}
          </Group>
        </SidebarGroup>
        {build}
      </SidebarContent>
    );

  return (
    <SidebarContent className="overflow-x-hidden" data-board-panel>
      <SidebarGroup>
        <div className="flex flex-col gap-2">
          {controls}
          {/* While a task is open the board keeps its filters; the column neither shows nor applies them. */}
          {switching ? null : (
            <>
              <Group
                environmentId={environmentId}
                name="filters"
                title="Filters"
                count={filterCount}
                hint={filterCount > 0 ? "Some are on: see below." : null}
              >
                <div className="flex flex-wrap items-center gap-1 pb-1 pl-1">
                  <Button
                    size="xs"
                    variant={filters.waiting ? "secondary" : "ghost"}
                    aria-pressed={filters.waiting}
                    onClick={() => setFilters({ waiting: !filters.waiting })}
                  >
                    Waiting on you
                  </Button>
                  <LaneFilterMenu
                    lanes={laneChoices}
                    chosen={filters.lanes}
                    onChange={(chosen) => setFilters({ lanes: chosen })}
                  />
                  <Select
                    value={filters.priority ?? ANY}
                    onValueChange={(value) =>
                      setFilters({ priority: value === ANY ? null : (value as TaskPriority) })
                    }
                  >
                    <SelectTrigger
                      aria-label="Priority"
                      size="compact"
                      variant="ghost"
                      className="w-auto min-w-0"
                    >
                      <SelectValue>
                        {filters.priority ? PRIORITY_LABEL[filters.priority] : "Priority"}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup alignItemWithTrigger={false}>
                      <SelectItem value={ANY}>Any priority</SelectItem>
                      {TASK_PRIORITIES.map((priority) => (
                        <SelectItem key={priority} value={priority}>
                          {PRIORITY_LABEL[priority]}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                  {teams.length > 1 ? (
                    <Select
                      value={filters.team ?? ANY}
                      onValueChange={(value) =>
                        setFilters({ team: value === ANY ? null : String(value) })
                      }
                    >
                      <SelectTrigger
                        aria-label="Team"
                        size="compact"
                        variant="ghost"
                        className="w-auto min-w-0"
                      >
                        <SelectValue>{filters.team ?? "Team"}</SelectValue>
                      </SelectTrigger>
                      <SelectPopup alignItemWithTrigger={false}>
                        <SelectItem value={ANY}>Any team</SelectItem>
                        {teams.map((team) => (
                          <SelectItem key={team} value={team}>
                            {team}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  ) : null}
                  {tags.length > 0 ? (
                    <TagFilterMenu
                      tags={tags}
                      chosen={filters.tags}
                      onChange={(chosen) => setFilters({ tags: chosen })}
                    />
                  ) : null}
                </div>
              </Group>
              {/* What is on is shown whether the filters are folded or not. */}
              <ActiveFilterChips
                filters={filters}
                laneTitle={laneTitle}
                shown={kept.length}
                onClear={(patch) => setFilters(patch)}
                onReset={clearFilters}
              />
            </>
          )}
        </div>
      </SidebarGroup>

      <SidebarGroup>{list}</SidebarGroup>
      {build}
    </SidebarContent>
  );
}
