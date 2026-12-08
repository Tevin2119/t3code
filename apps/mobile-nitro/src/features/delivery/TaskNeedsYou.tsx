import { boardLaneTitle } from "@t3tools/client-runtime/delivery/board-lanes";
import type { TaskView } from "@t3tools/client-runtime/delivery/delivery";
import type { MoveBoard } from "@t3tools/client-runtime/delivery/delivery-move";
import { boardChoiceOffered, laneMoveChoices } from "@t3tools/client-runtime/delivery/task-actions";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";
import { useMessages } from "../../i18n/messages.ts";
import { openUrl } from "../../platform/native.ts";
import { Button } from "../../ui/Button.tsx";
import type { HeaderMenu, MenuItem } from "../../ui/NavigationBar.tsx";
import { useTheme } from "../../ui/theme.ts";
import { confirmAlert, prompt } from "../../ui/uikit.ts";
import { TextButton } from "../forge/ForgeUI.tsx";
import { Markdown } from "../markdown/Markdown.tsx";
import { Card } from "../workflows/WorkflowStepCard.tsx";
import {
  actionHelp,
  actionLabel,
  actionsOpen,
  isDestructive,
  moveWords,
  questionTagWords,
  taskAsks,
} from "./taskActions.logic.ts";
import { isWebUrl } from "./taskDetail.logic.ts";
import type { useTaskActions } from "./useTaskActions.ts";

type Actions = ReturnType<typeof useTaskActions>;

function Line(props: { readonly children: string; readonly tone?: "muted" | "danger" }) {
  const theme = useTheme();
  return (
    <Text
      fontSize={13}
      color={
        props.tone === "danger"
          ? theme.danger
          : props.tone === "muted"
            ? theme.muted
            : theme.secondary
      }
      numberOfLines={0}
    >
      {props.children}
    </Text>
  );
}

/**
 * web's Needs you and decision lane on a phone: the decisions, the engine's questions with their
 * choices, a change waiting to be confirmed, and the briefing. Every answer goes to the engine,
 * which may refuse; its reason stays here until the next action.
 */
export function TaskNeedsYou(props: {
  readonly task: TaskView;
  readonly actions: Actions;
  /** The task's read is failing: what is shown may be stale, so nothing is sent, as on web. */
  readonly paused: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { task, actions } = props;
  const { card } = task;
  const asks = taskAsks(task);
  const can = actionsOpen({ allowed: actions.allowed, busy: actions.busy, paused: props.paused });
  const nothing =
    asks.primary.length === 0 &&
    asks.questions.length === 0 &&
    asks.proposal === null &&
    asks.briefing === null;
  if (nothing && actions.problem === null && !actions.busy) return null;
  const offered = new Set([...asks.primary, ...asks.others]);
  return (
    <Card tone="input">
      <Text fontSize={13} fontWeight="semibold" color={theme.secondary}>
        {m(msg("Needs you"))}
      </Text>
      {asks.briefing === null ? null : (
        <View layout={{ gap: 6 }}>
          <Text fontSize={14} fontWeight="semibold" color={theme.foreground} numberOfLines={0}>
            {asks.briefing.headline}
          </Text>
          {asks.briefing.why === null ? null : <Line>{asks.briefing.why}</Line>}
          {asks.briefing.options.map((option, index) => {
            const words = option.recommended
              ? m(msg`${{ label: option.label }} (suggested): ${{ does: option.does }}`)
              : `${option.label}: ${option.does}`;
            // A choice the task offers as an action is taken from here, as its button takes it.
            return can && offered.has(option.action) && !asks.primary.includes(option.action) ? (
              <TextButton
                // oxlint-disable-next-line react/no-array-index-key -- the engine's choices may repeat
                key={index}
                label={words}
                onPress={() => actions.run(option.action)}
              />
            ) : (
              // oxlint-disable-next-line react/no-array-index-key -- the engine's choices may repeat
              <Line key={index}>{words}</Line>
            );
          })}
          {asks.briefing.reply === null ? null : <Line tone="muted">{asks.briefing.reply}</Line>}
        </View>
      )}
      {asks.questions.map((row) => {
        const seq = row.question.seq!;
        return (
          <View key={row.question.id} layout={{ gap: 6 }}>
            <Text fontSize={12} fontWeight="semibold" color={theme.secondary}>
              {`Q${seq} · ${questionTagWords(row.tagKind, m)} · ${row.question.by}`}
            </Text>
            <Markdown
              text={row.question.text}
              onLinkPress={(url) => {
                if (isWebUrl(url)) openUrl(url);
              }}
            />
            {row.canReply && can ? (
              <View layout={{ gap: 6 }}>
                {row.options.map((option) => (
                  <Button
                    key={option.label}
                    label={option.label}
                    tone="secondary"
                    compact
                    onPress={() =>
                      void confirmAlert({
                        title: option.label,
                        message: option.meaning,
                        confirmTitle: m(msg("Send answer")),
                      }).then((ok) => ok && actions.answer(seq, { option: option.label }))
                    }
                  />
                ))}
                <TextButton
                  label={
                    row.options.length > 0
                      ? m(msg("Answer in my own words"))
                      : m(msg`Reply to Q${{ seq }}`)
                  }
                  onPress={() =>
                    void prompt({
                      title: m(msg`Reply to Q${{ seq }}`),
                      initialValue: "",
                      confirmText: m(msg("Send answer")),
                    }).then((text) => {
                      if (text?.trim()) actions.answer(seq, { text });
                    })
                  }
                />
              </View>
            ) : row.pending ? (
              <Line tone="muted">{m(msg("Answer recorded; waiting to be applied."))}</Line>
            ) : null}
          </View>
        );
      })}
      {asks.proposal === null ? null : (
        <View layout={{ gap: 6 }}>
          <Text fontSize={12} fontWeight="semibold" color={theme.secondary}>
            {m(msg`Proposed change · ${{ by: asks.proposal.by }}`)}
          </Text>
          <Line>{asks.proposal.text}</Line>
          {asks.proposal.change ? <Line tone="muted">{asks.proposal.change}</Line> : null}
          {can ? (
            <View layout={{ flexDirection: "row", gap: 8 }}>
              <Button
                label={m(msg("Confirm the change"))}
                compact
                onPress={() => actions.settleProposal(asks.proposal!.seq, true)}
              />
              <Button
                label={m(msg({ context: "decline a proposed change" })`Decline`)}
                tone="secondary"
                compact
                onPress={() =>
                  void confirmAlert({
                    title: m(msg("Decline the proposed change?")),
                    message: asks.proposal!.text,
                    confirmTitle: m(msg({ context: "decline a proposed change" })`Decline`),
                    destructive: true,
                  }).then((ok) => ok && actions.settleProposal(asks.proposal!.seq, false))
                }
              />
            </View>
          ) : null}
        </View>
      )}
      {asks.primary.length === 0 || !actions.allowed ? null : (
        <View layout={{ gap: 8 }}>
          {asks.primary.map((action) => (
            <View key={action} layout={{ gap: 2 }}>
              <Button
                label={actionLabel(action, card, m)}
                tone={action === "reject" ? "secondary" : "primary"}
                disabled={!can}
                fullWidth
                onPress={() => actions.run(action)}
              />
              <Line tone="muted">{actionHelp(action, card, m)}</Line>
            </View>
          ))}
        </View>
      )}
      {actions.allowed ? null : (
        <Line tone="muted">{m(msg("This connection can't act on delivery tasks."))}</Line>
      )}
      {actions.busy ? <Line tone="muted">{m(msg("Sending to the engine…"))}</Line> : null}
      {props.paused && actions.allowed && !nothing ? (
        <Line tone="muted">
          {m(msg("The task could not be refreshed, so actions are paused."))}
        </Line>
      ) : null}
      {actions.problem === null || actions.problem === "" ? null : (
        <Line tone="danger">{actions.problem}</Line>
      )}
    </Card>
  );
}

/** web's TaskMenu on a phone: the task's other actions, and the columns it can be taken to. */
export function taskActionMenus(
  task: TaskView,
  actions: Actions,
  paused: boolean,
  m: ReturnType<typeof useMessages>,
  /** The person's own boards; empty until they are read. */
  boards: ReadonlyArray<MoveBoard> = [],
): {
  readonly menu: { readonly title: string; readonly items: ReadonlyArray<MenuItem> } | undefined;
  readonly menus: ReadonlyArray<HeaderMenu>;
} {
  if (!actions.allowed) return { menu: undefined, menus: [] };
  const { card } = task;
  const { others } = taskAsks(task);
  const items: MenuItem[] = others.map((action) => ({
    id: action,
    title: actionLabel(action, card, m),
    subtitle: actionHelp(action, card, m),
    icon: ICONS[action] ?? "circle",
    destructive: isDestructive(action),
    disabled: actions.busy || paused,
    onPress: () => actions.run(action),
  }));
  items.push({
    id: "person",
    title: m(msg("Change your name")),
    icon: "person.crop.circle",
    onPress: actions.changePerson,
  });
  const lanes = laneMoveChoices(task).map((choice) => {
    const title = boardLaneTitle(choice.lane, m, choice.lane);
    return {
      id: `lane:${choice.lane}`,
      title,
      subtitle: choice.here
        ? m(msg("Here now"))
        : choice.intent.kind === "refused"
          ? m(msg("Not from here; choose to see why"))
          : choice.intent.kind === "action"
            ? actionLabel(choice.intent.action, card, m)
            : moveWords(choice.intent.label, card, m),
      icon: "arrow.right.circle",
      selected: choice.here,
      disabled: choice.here || actions.busy || paused,
      onPress: () => actions.moveTo(choice, title),
    } satisfies MenuItem;
  });
  const onBoards = boardChoiceOffered(card) && boards.length > 0;
  const off = m(msg("Not on a board"));
  const boardItems: MenuItem[] = onBoards
    ? [{ id: null, title: off }, ...boards].map((board) => {
        const here = board.id === card.set;
        return {
          id: `board:${board.id ?? ""}`,
          title: board.title,
          icon: board.id === null ? "tray" : "square.stack.3d.up",
          selected: here,
          disabled: here || actions.busy || paused,
          onPress: () => actions.chooseBoard(board.id, board.title, boards),
        };
      })
    : [];
  return {
    menu: { title: m(msg("What can be done with this task")), items },
    menus: [
      ...(lanes.length === 0
        ? []
        : [
            {
              id: "move",
              title: m(msg({ context: "menu: move a board task to a column" })`Move to`),
              icon: "arrow.left.arrow.right",
              items: lanes,
            },
          ]),
      ...(boardItems.length === 0
        ? []
        : [
            {
              id: "board",
              title: m(msg({ context: "menu: move a task to another board" })`Board`),
              icon: "square.stack.3d.up",
              items: boardItems,
            },
          ]),
    ],
  };
}

const ICONS: Readonly<Record<string, string>> = {
  pause: "pause.circle",
  resume: "play.circle",
  stop: "stop.circle",
  retry: "arrow.clockwise",
  retriage: "arrow.uturn.backward",
  "start-anyway": "forward",
  close: "xmark.circle",
  discard: "trash",
  first: "arrow.up.to.line",
  "not-first": "arrow.down.to.line",
};
