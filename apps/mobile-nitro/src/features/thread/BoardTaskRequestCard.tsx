import { useAtomValue } from "@effect/atom-react";
import {
  boardTaskAnswerError,
  boardTaskRequestLabel,
} from "@t3tools/client-runtime/board-task-request";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { BoardTaskAnswerInput } from "@t3tools/contracts/boardThreadTasks";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import { msg } from "gt-i18n";
import { useRef, useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { useTheme } from "../../ui/theme.ts";
import { Card, Eyebrow, RequestError, RequestTitle } from "./RequestCards.tsx";

const answerOptions = { reportFailure: false, reportDefect: false } as const;

/** apps/mobile's BoardTaskRequestCard: an agent's draft board task, filed or declined here. */
export function BoardTaskRequestCard(props: {
  readonly environmentId: EnvironmentId;
  readonly projectedItem: OrchestrationV2ProjectedTurnItem;
}) {
  const theme = useTheme();
  const m = useMessages();
  const {
    environmentId,
    projectedItem: { item, visibility },
  } = props;
  const canAnswer = useAtomValue(serverEnvironment.answerBoardTask.permissionAtom(environmentId));
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);
  if (item.type !== "board_task_request") return null;
  const { draft, resolution } = item;
  const pending = resolution.status === "pending" && visibility === "local";

  const submit = async (answer: BoardTaskAnswerInput["answer"]) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setSubmitting(true);
    setError(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.answerBoardTask,
      { environmentId, input: { threadId: item.threadId, turnItemId: item.id, answer } },
      answerOptions,
    ).finally(() => {
      inFlight.current = false;
      setSubmitting(false);
    });
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    setError(boardTaskAnswerError(squashAtomCommandFailure(result), mNow));
  };

  return (
    <View layout={{ paddingLeft: 16, paddingRight: 16, paddingBottom: 12 }}>
      <Card>
        <RequestTitle
          title={pending ? m(msg("File a board task?")) : boardTaskRequestLabel(item, m)}
        />
        <View layout={{ gap: 2 }}>
          <Eyebrow>{m(msg("Board"))}</Eyebrow>
          <Text fontSize={14} color={theme.foreground}>
            {draft.board}
          </Text>
        </View>
        <View layout={{ gap: 2 }}>
          <Eyebrow>{m(msg("Title"))}</Eyebrow>
          <Text fontSize={14} color={theme.foreground}>
            {draft.title}
          </Text>
        </View>
        <Text fontSize={14} lineHeight={20} color={theme.foreground}>
          {draft.body}
        </Text>
        {draft.context === undefined ? null : (
          <View layout={{ flexDirection: "row", gap: 12 }}>
            <View layout={{ width: 2 }} style={{ background: theme.border }} />
            <View layout={{ flex: 1, gap: 2 }}>
              <Eyebrow>{m(msg("Quoted context"))}</Eyebrow>
              <Text fontSize={14} lineHeight={20} color={theme.foreground}>
                {draft.context}
              </Text>
            </View>
          </View>
        )}
        <RequestError message={resolution.status === "failed" ? resolution.message : null} />
        <RequestError message={pending ? error : null} />
        {pending ? (
          <>
            <Button
              label={m(msg("File"))}
              tone="primary"
              fullWidth
              disabled={submitting || !canAnswer}
              onPress={() => void submit("file")}
            />
            <Button
              label={m(msg("Decline"))}
              tone="text"
              fullWidth
              disabled={submitting || !canAnswer}
              onPress={() => void submit("decline")}
            />
          </>
        ) : null}
      </Card>
    </View>
  );
}
