import type { Scenario } from "./scenario.js";
import { persona } from "./scenarios/persona.js";
import { tools } from "./scenarios/tools.js";
import { basic } from "./scenarios/basic.js";
import { research } from "./scenarios/research.js";
import { group } from "./scenarios/group.js";
import { leakage } from "./scenarios/leakage.js";
import { skills } from "./scenarios/skills.js";
import { memory } from "./scenarios/memory.js";
import { agenticBench } from "./scenarios/agentic-bench.js";
import { domains } from "./scenarios/domains.js";
import { github } from "./scenarios/github.js";

export const scenarios: readonly Scenario[] = [
  ...persona,
  ...tools,
  ...basic,
  ...research,
  ...group,
  ...leakage,
  ...skills,
  ...memory,
  ...agenticBench,
  ...domains,
  ...github,
];
