import { useAtomValue } from "@effect/atom-react";
import {
  parseCards,
  parseTask,
  type DeliveryCard,
} from "@t3tools/client-runtime/delivery/delivery";
import {
  listedThreadTasks,
  newestTasksFirst,
  threadQuestionKey,
  threadTasksPath,
} from "@t3tools/client-runtime/delivery/thread-tasks";
import type { DeliveryPath } from "@t3tools/contracts/delivery";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { useEffect, useMemo, useRef, useState } from "react";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { ScrollView, ScrollViewContent, Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useIsFocused } from "../../lib/screenState.ts";
import type { DetailRoutes } from "../../routes.ts";
import { deliveryEnvironment } from "../../state/delivery.ts";
import { useDeliveryBoardEnabled, useDeliveryRead } from "../../state/deliveryBoard.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { TextButton } from "../forge/ForgeUI.tsx";
import { questionTagWords } from "./taskActions.logic.ts";
import {
  panelQuestions,
  prunedClearedQuestions,
  questionRecordsToRefresh,
  threadTasksSummary,
  threadTaskTag,
  waitingQuestionCount,
} from "./threadTasks.logic.ts";

type Navigation = StackNavigationProp<DetailRoutes>;

/** web's poll for a conversation's tasks. */
const THREAD_TASKS_POLL_MS = 5_000;
const PAGE = 10;

/** Questions cleared from the panel; as web's "later", they come back when the app starts again. */
const clearedQuestionsAtom = Atom.make<ReadonlySet<string>>(new Set<string>()).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:delivery-thread-cleared-questions"),
);

const taskPath = (taskId: string) => `/api/tasks/${encodeURIComponent(taskId)}` as DeliveryPath;

/** web's questionRecords: the records of the tasks with open questions, read by their rows. */
const questionRecords = Atom.family((key: string) => {
  const [environmentId, taskIds] = JSON.parse(key) as [EnvironmentId, string[]];
  const atoms = taskIds.map((id) =>
    deliveryEnvironment.read({ environmentId, input: { path: taskPath(id) } }),
  );
  return Atom.make((get) => {
    const records = new Map<string, NonNullable<ReturnType<typeof parseTask>>>();
    for (const atom of atoms) {
      const task = parseTask(AsyncResult.getOrElse(get(atom), () => null)?.body);
      if (task !== null) records.set(task.id, task);
    }
    return records;
  });
});

/** Clears a question, dropping cleared keys whose question is no longer open. */
const clearQuestion = (
  environmentId: string,
  records: Parameters<typeof prunedClearedQuestions>[1],
  key: string,
) =>
  appAtomRegistry.set(
    clearedQuestionsAtom,
    new Set([
      ...prunedClearedQuestions(environmentId, records, appAtomRegistry.get(clearedQuestionsAtom)),
      key,
    ]),
  );

/**
 * web's thread task panel: the tasks filed from this conversation that are still in play, each
 * folding the questions it waits on. A task opens its detail, where it is answered.
 */
export function ThreadTasksPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const enabled = useDeliveryBoardEnabled(props.environmentId);
  return enabled ? <ThreadTasks {...props} /> : null;
}

function ThreadTasks(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<Navigation>();
  const focused = useIsFocused();
  const { environmentId } = props;
  const read = useDeliveryRead(environmentId, threadTasksPath(environmentId, props.threadId), {
    pollMs: THREAD_TASKS_POLL_MS,
    polling: focused,
    m,
  });
  const cards = useMemo(() => newestTasksFirst(parseCards(read.body)), [read.body]);
  const cleared = useAtomValue(clearedQuestionsAtom);
  const asking = cards.filter((card) => card.questions > 0).map((card) => card.id);
  const records = useAtomValue(questionRecords(JSON.stringify([environmentId, asking])));
  const versions = useRef<ReadonlyMap<string, string>>(new Map());
  // As web, asking tasks' records are read again when the polled list says they changed, folded or not.
  useEffect(() => {
    const next = questionRecordsToRefresh(versions.current, cards);
    versions.current = next.versions;
    for (const id of next.refresh)
      appAtomRegistry.refresh(
        deliveryEnvironment.read({ environmentId, input: { path: taskPath(id) } }),
      );
  }, [cards, environmentId]);
  const [open, setOpen] = useState(false);
  const [shown, setShown] = useState(PAGE);
  if (cards.length === 0) return null;

  const waiting = waitingQuestionCount(environmentId, cards, records, cleared);
  const needsYou = (card: DeliveryCard) =>
    card.waitingOn === "person" ||
    waitingQuestionCount(environmentId, [card], records, cleared) > 0;
  const clear = (key: string) => clearQuestion(environmentId, records, key);
  const listed = listedThreadTasks(cards, needsYou);
  const openTask = (card: DeliveryCard) =>
    navigation.push("BoardTask", { environmentId, taskId: card.id, title: card.title });

  return (
    <View
      layout={{ borderWidth: 1, overflow: "hidden" }}
      style={{
        background: theme.glassFallback,
        borderColor: theme.border,
        cornerRadius: open ? 18 : 22,
      }}
    >
      <Pressable
        onPress={() => setOpen(!open)}
        layout={{
          minHeight: 44,
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          paddingLeft: 14,
          paddingRight: 12,
        }}
      >
        <Icon
          name="square.stack.3d.up"
          size={13}
          color={waiting > 0 ? theme.warningForeground : theme.foreground}
        />
        <Text
          fontSize={13}
          fontWeight="medium"
          color={theme.foreground}
          numberOfLines={1}
          layout={{ flex: 1, minWidth: 0 }}
        >
          {threadTasksSummary(cards, waiting, m)}
        </Text>
        <Icon name={open ? "chevron.down" : "chevron.up"} size={11} color={theme.secondary} />
      </Pressable>
      {open ? (
        <View style={{ background: theme.cardAlt }}>
          <View layout={{ height: 1 }} style={{ background: theme.borderSubtle }} />
          <ScrollView
            contentInsetAdjustmentBehavior="never"
            isNestedScrollingEnabled
            layout={{ maxHeight: 280 }}
          >
            <ScrollViewContent layout={{ gap: 4, padding: 8 }}>
              {listed.slice(0, shown).map((card) => (
                <TaskRow
                  key={card.id}
                  environmentId={environmentId}
                  card={card}
                  cleared={cleared}
                  onClear={clear}
                  onOpen={openTask}
                />
              ))}
              {listed.length === 0 ? (
                <Text
                  fontSize={13}
                  color={theme.secondary}
                  layout={{ paddingLeft: 6, paddingTop: 4, paddingBottom: 4 }}
                >
                  {m(msg("Every task from this conversation is done."))}
                </Text>
              ) : null}
              <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 12, paddingLeft: 6 }}>
                {listed.length > shown ? (
                  <TextButton
                    label={m(msg`Show ${{ count: Math.min(PAGE, listed.length - shown) }} more`)}
                    onPress={() => setShown(shown + PAGE)}
                  />
                ) : null}
                {cards.length > listed.length ? (
                  <TextButton
                    label={m(msg("All tasks on the board"))}
                    onPress={() => navigation.push("Board", { environmentId })}
                  />
                ) : null}
              </View>
            </ScrollViewContent>
          </ScrollView>
        </View>
      ) : null}
    </View>
  );
}

function TaskRow(props: {
  readonly environmentId: EnvironmentId;
  readonly card: DeliveryCard;
  readonly cleared: ReadonlySet<string>;
  readonly onClear: (key: string) => void;
  readonly onOpen: (card: DeliveryCard) => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { environmentId, card } = props;
  // Only a task with open questions is read whole; the rest show what the list says.
  const read = useDeliveryRead(environmentId, card.questions > 0 ? taskPath(card.id) : null, {
    pollMs: THREAD_TASKS_POLL_MS,
    polling: false,
    m,
  });
  const { refresh } = read;
  const task = useMemo(() => parseTask(read.body), [read.body]);
  const rows = task === null ? [] : panelQuestions(environmentId, task, props.cleared);
  const [folded, setFolded] = useState(false);
  return (
    <View layout={{ gap: 2 }}>
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
        <Pressable
          onPress={() => props.onOpen(card)}
          layout={{
            flex: 1,
            minWidth: 0,
            minHeight: 36,
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
            paddingLeft: 6,
            paddingRight: 6,
          }}
        >
          <Text fontSize={13} color={theme.secondary}>{`#${card.number}`}</Text>
          <Text
            fontSize={14}
            color={theme.foreground}
            numberOfLines={1}
            layout={{ flex: 1, minWidth: 0 }}
          >
            {card.title}
          </Text>
          <View
            layout={{ paddingLeft: 6, paddingRight: 6, paddingTop: 2, paddingBottom: 2 }}
            style={{ background: theme.subtle, cornerRadius: 6 }}
          >
            <Text fontSize={11} fontWeight="semibold" color={theme.secondary} numberOfLines={1}>
              {threadTaskTag(card.lane, m)}
            </Text>
          </View>
        </Pressable>
        {rows.length > 0 ? (
          <Pressable
            onPress={() => setFolded(!folded)}
            layout={{ width: 32, height: 32, alignItems: "center", justifyContent: "center" }}
          >
            <Icon name={folded ? "chevron.down" : "chevron.up"} size={11} color={theme.secondary} />
          </Pressable>
        ) : null}
      </View>
      {read.error === null ? null : (
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 8, paddingLeft: 18 }}>
          <Text
            fontSize={12}
            color={theme.warningForeground}
            numberOfLines={1}
            layout={{ flex: 1, minWidth: 0 }}
          >
            {task === null
              ? m(msg("Questions unavailable."))
              : m(msg("Could not refresh; showing the last reading."))}
          </Text>
          <TextButton label={m(msg("Retry now"))} onPress={refresh} />
        </View>
      )}
      {folded
        ? null
        : rows.map((row) => {
            const seq = row.question.seq ?? 0;
            const excerpt = row.question.text.split("\n").find((line) => line.trim() !== "") ?? "";
            return (
              <View
                key={row.question.id}
                layout={{ flexDirection: "row", alignItems: "center", gap: 4, paddingLeft: 12 }}
              >
                <Pressable
                  onPress={() => props.onOpen(card)}
                  layout={{
                    flex: 1,
                    minWidth: 0,
                    minHeight: 32,
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 6,
                    paddingLeft: 6,
                  }}
                >
                  <Text fontSize={12} color={theme.secondary}>{`Q${seq}`}</Text>
                  <Text fontSize={11} fontWeight="semibold" color={theme.warningForeground}>
                    {questionTagWords(row.tagKind, m)}
                  </Text>
                  <Text
                    fontSize={12}
                    color={theme.muted}
                    numberOfLines={1}
                    layout={{ flex: 1, minWidth: 0 }}
                  >
                    {excerpt}
                  </Text>
                </Pressable>
                {row.pending ? null : (
                  <Pressable
                    onPress={() => props.onClear(threadQuestionKey(environmentId, card.id, seq))}
                    layout={{
                      width: 32,
                      height: 32,
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                  >
                    <Icon name="xmark" size={11} color={theme.secondary} />
                  </Pressable>
                )}
              </View>
            );
          })}
    </View>
  );
}
