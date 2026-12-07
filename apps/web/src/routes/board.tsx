import { createFileRoute } from "@tanstack/react-router";

import { BoardPage } from "../components/delivery/BoardPage";
import { parseBoardSearch } from "@t3tools/client-runtime/delivery/delivery-board";

export const Route = createFileRoute("/board")({
  validateSearch: parseBoardSearch,
  component: BoardPage,
});
