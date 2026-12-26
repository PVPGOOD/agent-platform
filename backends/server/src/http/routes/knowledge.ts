import {
  knowledgeItemsSchema,
  knowledgeQuerySchema,
  knowledgeSourcesSchema,
} from "@agent-platform/api-contracts";
import type { RouteContext } from "./shared.js";

export function registerKnowledgeRoutes({
  route,
  deps: { store, extensions },
}: RouteContext): void {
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
    return extensions.knowledgeSources().map((source) => ({
      id: source.id,
      name: source.name,
      url: source.url,
      tags: [...source.tags],
      catalog: source.catalog,
      checkedAt: null,
      succeededAt: null,
      error: null,
      ...statuses.get(source.id),
    }));
  });
}
