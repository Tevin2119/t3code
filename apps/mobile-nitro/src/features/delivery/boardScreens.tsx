import { msg } from "gt-i18n";
import { createStackNavigator } from "nitro-ui-navigation";

import type { MessageResolver } from "../../i18n/messages.ts";
import type { BoardRoutes } from "./boardRoutes.ts";
import { BoardScreen } from "./BoardScreen.tsx";
import { BoardsScreen } from "./BoardsScreen.tsx";
import { DeploymentsScreen } from "./DeploymentsScreen.tsx";
import { LinkedBoardScreen } from "./LinkedBoardScreen.tsx";
import { LinkedTaskScreen } from "./LinkedTaskScreen.tsx";
import { TaskDetailScreen } from "./TaskDetailScreen.tsx";

// Only its Screen is used, as with addProjectScreens: any stack holding BoardRoutes reads these.
const BoardStack = createStackNavigator<BoardRoutes>();

/** The board's screens, for a stack whose param list includes `BoardRoutes`. */
export function boardScreens(m: MessageResolver) {
  return (
    <>
      <BoardStack.Screen
        name="Boards"
        component={BoardsScreen}
        options={{ title: m(msg({ context: "screen title, delivery boards" })`Boards`) }}
      />
      <BoardStack.Screen
        name="Board"
        component={BoardScreen}
        getId={({ params }) => params.environmentId}
        options={{ title: m(msg({ context: "screen title, the delivery board" })`Board`) }}
      />
      <BoardStack.Screen
        name="BoardTask"
        component={TaskDetailScreen}
        options={({ route }) => ({ title: route.params.title })}
      />
      <BoardStack.Screen
        name="LinkedBoard"
        component={LinkedBoardScreen}
        options={({ route }) => ({ title: route.params.title })}
      />
      <BoardStack.Screen
        name="LinkedTask"
        component={LinkedTaskScreen}
        options={({ route }) => ({ title: route.params.title })}
      />
      <BoardStack.Screen
        name="Deployments"
        component={DeploymentsScreen}
        getId={({ params }) => params.environmentId}
        options={{ title: m(msg({ context: "screen title, delivery deployments" })`Deployments`) }}
      />
    </>
  );
}
