import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  type LimitedSeatNoticeView,
  limitedSeatNoticeViews,
} from "@t3tools/client-runtime/limited-seat-notices";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { limitedLeadHandoffThreadId } from "@t3tools/shared/limitedSeat";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { useState } from "react";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { deliveryEnvironment } from "../../state/delivery.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentThreadShells } from "../../state/threads.ts";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";

const formatResetDate = (iso: string) =>
  new Date(iso).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });

/** Whether this thread's limited run continues in a linked thread; the server refuses it messages. */
export function useLimitedLeadHandedOn(environmentId: EnvironmentId, threadId: ThreadId): boolean {
  return useAtomValue(
    deliveryEnvironment.limitedLeadHandedOn(scopeThreadRef(environmentId, threadId)),
  );
}

function useOpenThread(environmentId: EnvironmentId) {
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  return (threadId: ThreadId) =>
    navigation.push("Thread", {
      environmentId,
      threadId,
      title:
        appAtomRegistry.get(
          environmentThreadShells.threadShellAtom(scopeThreadRef(environmentId, threadId)),
        )?.title ?? "",
      subtitle: "",
    });
}

/**
 * apps/mobile's LimitedSeatNoticeCard and HandedOnThreadCard above the composer of a team
 * conversation: where its limited lead was handed on, then each limited seat's notice. The
 * limited-seat setting itself is chosen on the desktop or the web.
 */
export function LimitedSeatNotices(props: {
  readonly thread: EnvironmentThreadShell;
  readonly environmentId: EnvironmentId;
  readonly canOperateThread: boolean;
}) {
  const { thread, environmentId } = props;
  const m = useMessages();
  const openThread = useOpenThread(environmentId);
  const atom = deliveryEnvironment.limitedSeats({ environmentId, input: { threadId: thread.id } });
  const status = AsyncResult.getOrElse(useAtomValue(atom), () => null);
  const refresh = useAtomRefresh(atom);
  const handedOn = useLimitedLeadHandedOn(environmentId, thread.id);
  const runId = thread.latestRun?.runId;
  const views = limitedSeatNoticeViews(
    status,
    {
      modelName: (model) => model.model,
      formatReset: (resetAt) => m(msg`Resets ${{ date: formatResetDate(resetAt) }}.`),
    },
    m,
  );
  return (
    <>
      {handedOn && runId !== undefined ? (
        <NoticeFrame warning={false}>
          <Title>{m(msg("This conversation continues in a linked thread"))}</Title>
          <NoticeAction
            label={m(msg("Open thread"))}
            disabled={false}
            onPress={() => openThread(limitedLeadHandoffThreadId(runId))}
          />
        </NoticeFrame>
      ) : null}
      {views.map((view) => (
        <LimitedSeatNotice
          key={view.id}
          view={view}
          environmentId={environmentId}
          threadId={thread.id}
          canOperateThread={props.canOperateThread}
          onSwapped={(next) => {
            refresh();
            if (next !== null) openThread(next);
          }}
          onOpenThread={openThread}
        />
      ))}
    </>
  );
}

function LimitedSeatNotice(props: {
  readonly view: LimitedSeatNoticeView;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly canOperateThread: boolean;
  readonly onSwapped: (continuedIn: ThreadId | null) => void;
  readonly onOpenThread: (threadId: ThreadId) => void;
}) {
  const theme = useTheme();
  const { view } = props;
  const [swapping, setSwapping] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { action } = view;
  const { continuedIn } = view.notice;

  async function swap() {
    if (action?.type !== "swap") return;
    setSwapping(true);
    setError(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      deliveryEnvironment.swapLimitedSeat,
      {
        environmentId: props.environmentId,
        input: {
          threadId: props.threadId,
          seat: view.notice.seat,
          modelSelection: action.substitute,
        },
      },
      { reportFailure: false, reportDefect: false },
    );
    setSwapping(false);
    if (result._tag === "Failure") {
      setError(
        errorDisplayMessage(squashAtomCommandFailure(result), mNow) ??
          mNow(msg("Could not swap the model. Try again.")),
      );
      return;
    }
    props.onSwapped(result.value.continuedIn);
  }

  return (
    <NoticeFrame warning={view.notice.state !== "swapped"}>
      <Title>{view.title}</Title>
      <Text fontSize={14} color={theme.muted}>
        {view.description}
      </Text>
      {action?.type === "swap" && props.canOperateThread ? (
        <NoticeAction label={action.label} disabled={swapping} onPress={() => void swap()} />
      ) : action?.type === "open" && continuedIn !== undefined ? (
        <NoticeAction
          label={action.label}
          disabled={false}
          onPress={() => props.onOpenThread(continuedIn)}
        />
      ) : null}
      {error ? (
        <Text fontSize={14} color={theme.danger}>
          {error}
        </Text>
      ) : null}
    </NoticeFrame>
  );
}

function NoticeFrame(props: { readonly warning: boolean; readonly children: React.ReactNode }) {
  const theme = useTheme();
  return (
    <View
      layout={{ gap: 4, padding: 12, borderWidth: 1 }}
      style={{
        background: theme.screen,
        borderColor: props.warning ? `${theme.warningForeground}40` : theme.border,
        cornerRadius: 12,
      }}
    >
      {props.children}
    </View>
  );
}

function Title(props: { readonly children: string }) {
  const theme = useTheme();
  return (
    <Text fontSize={14} fontWeight="medium" color={theme.foreground}>
      {props.children}
    </Text>
  );
}

/** UsageLimitRecoveryCard's text action: 44 pt to touch, sitting 8 pt under the text. */
function NoticeAction(props: {
  readonly label: string;
  readonly disabled: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  return (
    <View layout={{ flexDirection: "row", marginTop: -8, marginBottom: -12 }}>
      <Pressable
        onPress={() => {
          if (!props.disabled) props.onPress();
        }}
        layout={{ minHeight: 44, justifyContent: "center" }}
      >
        <Text
          fontSize={14}
          fontWeight="medium"
          color={props.disabled ? theme.muted : theme.primary}
        >
          {props.label}
        </Text>
      </Pressable>
    </View>
  );
}
