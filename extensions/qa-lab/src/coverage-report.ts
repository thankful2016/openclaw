import type { QaSeedScenarioWithSource } from "./scenario-catalog.js";
import {
  QA_SUPPORTED_PRODUCTION_MATRIX,
  QA_TASK_SURFACE_LAYER_TITLES,
  QA_TASK_SURFACE_MANIFEST,
  type QaSupportedProductionMatrix,
  type QaTaskSurfaceLayer,
  type QaTaskSurfaceManifestEntry,
} from "./task-surface-manifest.js";

export type QaCoverageScenarioSummary = {
  id: string;
  title: string;
  sourcePath: string;
  theme: string;
  surfaces: string[];
  risk: string;
};

export type QaCoverageIntent = "primary" | "secondary";

export type QaCoverageScenarioReference = QaCoverageScenarioSummary & {
  intent: QaCoverageIntent;
};

export type QaCoverageFeatureSummary = {
  id: string;
  scenarios: QaCoverageScenarioReference[];
};

export type QaTaskSurfaceCoverageEntry = QaTaskSurfaceManifestEntry & {
  coverageScenarios: QaCoverageScenarioReference[];
  presentCoverageIds: string[];
  missingCoverageIds: string[];
  complete: boolean;
};

export type QaTaskSurfaceCoverageLayerSummary = {
  id: QaTaskSurfaceLayer;
  title: string;
  entryCount: number;
  completeCount: number;
  releaseBlockingCount: number;
  releaseBlockingCompleteCount: number;
  entries: QaTaskSurfaceCoverageEntry[];
};

export type QaTaskSurfaceCoverageGate = {
  taskTotalityCovered: boolean;
  releaseBlockingCovered: boolean;
  reasons: string[];
};

export type QaTaskSurfaceCoverageReport = {
  entryCount: number;
  completeCount: number;
  incompleteCount: number;
  releaseBlockingCount: number;
  releaseBlockingCompleteCount: number;
  releaseBlockingIncompleteCount: number;
  entries: QaTaskSurfaceCoverageEntry[];
  byLayer: Record<QaTaskSurfaceLayer, QaTaskSurfaceCoverageLayerSummary>;
  gate: QaTaskSurfaceCoverageGate;
};

export type QaCoverageInventory = {
  scenarioCount: number;
  coverageIdCount: number;
  primaryCoverageIdCount: number;
  secondaryCoverageIdCount: number;
  features: QaCoverageFeatureSummary[];
  overlappingCoverage: QaCoverageFeatureSummary[];
  missingCoverage: QaCoverageScenarioSummary[];
  byTheme: Record<string, QaCoverageFeatureSummary[]>;
  bySurface: Record<string, QaCoverageFeatureSummary[]>;
  taskSurface: QaTaskSurfaceCoverageReport;
  supportedProductionMatrix: QaSupportedProductionMatrix;
};

function scenarioTheme(sourcePath: string) {
  const parts = sourcePath.split("/");
  return parts[2] ?? "unknown";
}

function scenarioSurfaces(scenario: QaSeedScenarioWithSource) {
  return scenario.surfaces && scenario.surfaces.length > 0 ? scenario.surfaces : [scenario.surface];
}

function scenarioRisk(scenario: QaSeedScenarioWithSource) {
  return scenario.risk ?? scenario.riskLevel ?? "unassigned";
}

function summarizeScenario(scenario: QaSeedScenarioWithSource): QaCoverageScenarioSummary {
  return {
    id: scenario.id,
    title: scenario.title,
    sourcePath: scenario.sourcePath,
    theme: scenarioTheme(scenario.sourcePath),
    surfaces: scenarioSurfaces(scenario),
    risk: scenarioRisk(scenario),
  };
}

function sortFeatures(features: readonly QaCoverageFeatureSummary[]) {
  return features.toSorted((left, right) => left.id.localeCompare(right.id));
}

function buildQaTaskSurfaceCoverageReport(
  features: readonly QaCoverageFeatureSummary[],
): QaTaskSurfaceCoverageReport {
  const featureById = new Map(features.map((feature) => [feature.id, feature] as const));
  const entries = QA_TASK_SURFACE_MANIFEST.map((entry) => {
    const coverageScenarios = entry.requiredCoverageIds.flatMap(
      (coverageId) => featureById.get(coverageId)?.scenarios ?? [],
    );
    const missingCoverageIds = entry.requiredCoverageIds.filter(
      (coverageId) => !featureById.has(coverageId),
    );
    return {
      ...entry,
      coverageScenarios,
      presentCoverageIds: entry.requiredCoverageIds.filter((coverageId) =>
        featureById.has(coverageId),
      ),
      missingCoverageIds,
      complete: missingCoverageIds.length === 0,
    };
  });

  const byLayer = Object.fromEntries(
    (Object.keys(QA_TASK_SURFACE_LAYER_TITLES) as QaTaskSurfaceLayer[]).map((layer) => {
      const layerEntries = entries.filter((entry) => entry.layer === layer);
      const releaseBlockingEntries = layerEntries.filter((entry) => entry.releaseBlocking);
      return [
        layer,
        {
          id: layer,
          title: QA_TASK_SURFACE_LAYER_TITLES[layer],
          entryCount: layerEntries.length,
          completeCount: layerEntries.filter((entry) => entry.complete).length,
          releaseBlockingCount: releaseBlockingEntries.length,
          releaseBlockingCompleteCount: releaseBlockingEntries.filter((entry) => entry.complete)
            .length,
          entries: layerEntries,
        } satisfies QaTaskSurfaceCoverageLayerSummary,
      ];
    }),
  ) as Record<QaTaskSurfaceLayer, QaTaskSurfaceCoverageLayerSummary>;

  const incompleteEntries = entries.filter((entry) => !entry.complete);
  const releaseBlockingEntries = entries.filter((entry) => entry.releaseBlocking);
  const releaseBlockingIncompleteEntries = releaseBlockingEntries.filter(
    (entry) => !entry.complete,
  );
  const reasons = [
    ...incompleteEntries.map(
      (entry) => `${entry.id} is missing coverage IDs: ${entry.missingCoverageIds.join(", ")}`,
    ),
  ];

  return {
    entryCount: entries.length,
    completeCount: entries.filter((entry) => entry.complete).length,
    incompleteCount: incompleteEntries.length,
    releaseBlockingCount: releaseBlockingEntries.length,
    releaseBlockingCompleteCount: releaseBlockingEntries.filter((entry) => entry.complete).length,
    releaseBlockingIncompleteCount: releaseBlockingIncompleteEntries.length,
    entries,
    byLayer,
    gate: {
      taskTotalityCovered: incompleteEntries.length === 0,
      releaseBlockingCovered: releaseBlockingIncompleteEntries.length === 0,
      reasons,
    },
  };
}

export function buildQaCoverageInventory(
  scenarios: readonly QaSeedScenarioWithSource[],
): QaCoverageInventory {
  const byCoverageId = new Map<string, QaCoverageFeatureSummary>();
  const primaryCoverageIds = new Set<string>();
  const secondaryCoverageIds = new Set<string>();
  const missingCoverage: QaCoverageScenarioSummary[] = [];

  const addCoverage = (
    scenario: QaSeedScenarioWithSource,
    coverageIds: readonly string[] | undefined,
    intent: QaCoverageIntent,
  ) => {
    const summary = summarizeScenario(scenario);
    for (const coverageId of coverageIds ?? []) {
      const feature = byCoverageId.get(coverageId) ?? {
        id: coverageId,
        scenarios: [],
      };
      feature.scenarios.push({ ...summary, intent });
      byCoverageId.set(coverageId, feature);
      if (intent === "primary") {
        primaryCoverageIds.add(coverageId);
      } else {
        secondaryCoverageIds.add(coverageId);
      }
    }
  };

  for (const scenario of scenarios) {
    if (!scenario.coverage) {
      missingCoverage.push(summarizeScenario(scenario));
      continue;
    }
    addCoverage(scenario, scenario.coverage.primary, "primary");
    addCoverage(scenario, scenario.coverage.secondary, "secondary");
  }

  const features = sortFeatures([...byCoverageId.values()]);
  const overlappingCoverage = features.filter((feature) => feature.scenarios.length > 1);
  const byTheme: Record<string, QaCoverageFeatureSummary[]> = {};
  const bySurface: Record<string, QaCoverageFeatureSummary[]> = {};

  for (const feature of features) {
    const themes = new Set(feature.scenarios.map((scenario) => scenario.theme));
    for (const theme of themes) {
      byTheme[theme] ??= [];
      byTheme[theme].push({
        ...feature,
        scenarios: feature.scenarios.filter((scenario) => scenario.theme === theme),
      });
    }
    const surfaces = new Set(feature.scenarios.flatMap((scenario) => scenario.surfaces));
    for (const surface of surfaces) {
      bySurface[surface] ??= [];
      bySurface[surface].push({
        ...feature,
        scenarios: feature.scenarios.filter((scenario) => scenario.surfaces.includes(surface)),
      });
    }
  }

  const taskSurface = buildQaTaskSurfaceCoverageReport(features);

  return {
    scenarioCount: scenarios.length,
    coverageIdCount: features.length,
    primaryCoverageIdCount: primaryCoverageIds.size,
    secondaryCoverageIdCount: secondaryCoverageIds.size,
    features,
    overlappingCoverage,
    missingCoverage,
    byTheme,
    bySurface,
    taskSurface,
    supportedProductionMatrix: QA_SUPPORTED_PRODUCTION_MATRIX,
  };
}

function pushFeatureLines(lines: string[], features: readonly QaCoverageFeatureSummary[]) {
  for (const feature of sortFeatures(features)) {
    const scenarios = feature.scenarios
      .map((scenario) => `${scenario.intent}: ${scenario.id} (${scenario.sourcePath})`)
      .join(", ");
    lines.push(`- ${feature.id}: ${scenarios}`);
  }
}

export function renderQaCoverageMarkdownReport(inventory: QaCoverageInventory): string {
  const taskSurfaceGate = inventory.taskSurface.gate;
  const lines: string[] = [
    "# QA Coverage Inventory",
    "",
    `- Scenarios: ${inventory.scenarioCount}`,
    `- Coverage IDs: ${inventory.coverageIdCount}`,
    `- Primary coverage IDs: ${inventory.primaryCoverageIdCount}`,
    `- Secondary coverage IDs: ${inventory.secondaryCoverageIdCount}`,
    `- Overlapping coverage IDs: ${inventory.overlappingCoverage.length}`,
    `- Missing coverage metadata: ${inventory.missingCoverage.length}`,
    `- Task-surface entries: ${inventory.taskSurface.entryCount}`,
    `- Release-blocking task-surface entries: ${inventory.taskSurface.releaseBlockingCount}`,
    `- Incomplete task-surface entries: ${inventory.taskSurface.incompleteCount}`,
    `- Release-blocking task-surface gaps: ${inventory.taskSurface.releaseBlockingIncompleteCount}`,
    "",
    "## Supported Production Matrix",
    "",
    `- Supported agents: ${inventory.supportedProductionMatrix.agents.join(", ")}`,
    "",
    "### Common suites",
    "",
  ];

  for (const suite of inventory.supportedProductionMatrix.commonSuites) {
    lines.push(`- \`${suite}\``);
  }

  lines.push("", "### Per-agent live suites", "");

  for (const agent of inventory.supportedProductionMatrix.agents) {
    lines.push(`#### ${agent}`, "");
    for (const suite of inventory.supportedProductionMatrix.perAgentSuites[agent] ?? []) {
      lines.push(`- \`${suite}\``);
    }
    lines.push("");
  }

  lines.push(
    inventory.supportedProductionMatrix.note,
    "",
    "## Task-surface Gate",
    "",
    `- Task-totality coverage: ${taskSurfaceGate.taskTotalityCovered ? "pass" : "fail"}`,
    `- Release-blocking coverage: ${taskSurfaceGate.releaseBlockingCovered ? "pass" : "fail"}`,
  );

  if (taskSurfaceGate.reasons.length > 0) {
    lines.push("", "### Gate reasons", "");
    for (const reason of taskSurfaceGate.reasons) {
      lines.push(`- ${reason}`);
    }
  }

  lines.push("", "## By Layer", "");

  for (const layer of Object.keys(inventory.taskSurface.byLayer) as QaTaskSurfaceLayer[]) {
    const summary = inventory.taskSurface.byLayer[layer];
    lines.push(`### ${summary.title}`, "");
    lines.push(
      `- Entries: ${summary.entryCount}`,
      `- Covered entries: ${summary.completeCount}`,
      `- Release-blocking entries: ${summary.releaseBlockingCount}`,
      `- Release-blocking covered entries: ${summary.releaseBlockingCompleteCount}`,
      "",
    );
    for (const entry of summary.entries) {
      const scenarioIds = [
        ...new Set(entry.coverageScenarios.map((scenario) => scenario.id)),
      ].sort();
      const statusParts = [entry.complete ? "covered" : "missing coverage"];
      if (entry.releaseBlocking) {
        statusParts.push("release-blocking");
      }
      lines.push(
        `- ${entry.id} [${statusParts.join(", ")}]: ${entry.summary}`,
        `  - Coverage IDs: ${entry.requiredCoverageIds.map((coverageId) => `\`${coverageId}\``).join(", ")}`,
      );
      if (entry.missingCoverageIds.length > 0) {
        lines.push(
          `  - Missing IDs: ${entry.missingCoverageIds.map((coverageId) => `\`${coverageId}\``).join(", ")}`,
        );
      }
      if (scenarioIds.length > 0) {
        lines.push(
          `  - Scenarios: ${scenarioIds.map((scenarioId) => `\`${scenarioId}\``).join(", ")}`,
        );
      }
    }
    lines.push("");
  }

  lines.push("## By Theme", "");

  for (const theme of Object.keys(inventory.byTheme).toSorted()) {
    lines.push(`### ${theme}`, "");
    pushFeatureLines(lines, inventory.byTheme[theme] ?? []);
    lines.push("");
  }

  lines.push("## By Surface", "");
  for (const surface of Object.keys(inventory.bySurface).toSorted()) {
    lines.push(`### ${surface}`, "");
    pushFeatureLines(lines, inventory.bySurface[surface] ?? []);
    lines.push("");
  }

  if (inventory.overlappingCoverage.length > 0) {
    lines.push("## Overlap", "");
    pushFeatureLines(lines, inventory.overlappingCoverage);
    lines.push("");
  }

  if (inventory.missingCoverage.length > 0) {
    lines.push("## Missing Metadata", "");
    for (const scenario of inventory.missingCoverage.toSorted((left, right) =>
      left.id.localeCompare(right.id),
    )) {
      lines.push(`- ${scenario.id}: ${scenario.sourcePath}`);
    }
    lines.push("");
  }

  return `${lines.join("\n").trimEnd()}\n`;
}
