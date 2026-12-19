import {
  knowledgeItemsSchema,
  knowledgeQuerySchema,
  knowledgeSourcesSchema,
} from "@agent-platform/api-contracts";
import { knowledgeSources } from "../../knowledge-sources.js";
import type { RouteContext } from "./shared.js";

export function registerKnowledgeRoutes({ route, deps: { store } }: RouteContext): void {
  route(
    "GET",
    "/knowledge",
    knowledgeItemsSchema,
    (request) => store.knowledge.search(knowledgeQuerySchema.parse(request.query)),
    undefined,
    knowledgeQuerySchema,
  );
  route("GET", "/knowledge/sources", knowledgeSourcesSchema, () => {
    const statuses = store.knowledge.feedStatuses();
    return knowledgeSources.map(([id, name, url, tags, catalog]) => ({
      id,
      name,
      url,
      tags,
      catalog,
      checkedAt: null,
      succeededAt: null,
      error: null,
      ...statuses.get(id),
    }));
  });
}
