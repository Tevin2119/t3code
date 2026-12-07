import { createFileRoute } from "@tanstack/react-router";
import { ObjectivesPage } from "../components/objectives/ObjectivesPage";

export const Route = createFileRoute("/objectives")({ component: ObjectivesPage });
