export type QaTaskSurfaceLayer =
  | "transport"
  | "runtime"
  | "tools"
  | "tasks"
  | "config"
  | "security";

export type QaTaskSurfaceManifestEntry = {
  id: string;
  title: string;
  layer: QaTaskSurfaceLayer;
  summary: string;
  requiredCoverageIds: string[];
  releaseBlocking: boolean;
};

export type QaSupportedProductionAgent = "claude" | "codex" | "gemini";

export type QaSupportedProductionMatrix = {
  agents: QaSupportedProductionAgent[];
  commonSuites: string[];
  perAgentSuites: Record<QaSupportedProductionAgent, string[]>;
  note: string;
};

export const QA_TASK_SURFACE_LAYER_TITLES: Record<QaTaskSurfaceLayer, string> = {
  transport: "Transport and ingress",
  runtime: "Runtime and session control",
  tools: "Tool execution contract",
  tasks: "Task surface area",
  config: "Config and capability drift",
  security: "Security and truthfulness",
};

export const QA_SUPPORTED_PRODUCTION_MATRIX: QaSupportedProductionMatrix = {
  agents: ["claude", "codex", "gemini"],
  commonSuites: ["pnpm openclaw qa coverage", "pnpm openclaw qa suite --parity-pack agentic"],
  perAgentSuites: {
    claude: [
      "pnpm test:docker:live-acp-bind:claude",
      "pnpm test:docker:live-cli-backend:claude",
      "pnpm test:docker:live-gateway:claude",
    ],
    codex: [
      "pnpm test:docker:live-acp-bind:codex",
      "pnpm test:docker:live-cli-backend:codex",
      "pnpm test:docker:live-gateway:codex",
    ],
    gemini: [
      "pnpm test:docker:live-acp-bind:gemini",
      "pnpm test:docker:live-cli-backend:gemini",
      "pnpm test:docker:live-gateway:gemini",
    ],
  },
  note: "These suites are the declared live-evidence matrix for the first production deployment. The QA coverage report validates scenario-pack task coverage, not live provider results.",
};

export const QA_TASK_SURFACE_MANIFEST: QaTaskSurfaceManifestEntry[] = [
  {
    id: "transport.dm-chat",
    title: "DM chat ingress",
    layer: "transport",
    summary:
      "Single-user direct-message requests reach the intended conversation and get one coherent reply.",
    requiredCoverageIds: ["channels.dm"],
    releaseBlocking: true,
  },
  {
    id: "transport.shared-channel-chat",
    title: "Shared channel ingress",
    layer: "transport",
    summary:
      "Shared-channel requests respect mention-driven group semantics and return in the same channel.",
    requiredCoverageIds: ["channels.group-messages"],
    releaseBlocking: true,
  },
  {
    id: "transport.thread-follow-up",
    title: "Thread follow-up continuity",
    layer: "transport",
    summary:
      "Follow-up work stays inside the intended thread or topic instead of leaking into the root conversation.",
    requiredCoverageIds: ["channels.threads"],
    releaseBlocking: true,
  },
  {
    id: "transport.reconnect-dedup",
    title: "Reconnect dedupe",
    layer: "transport",
    summary: "Readiness recovery does not duplicate prior outbound delivery.",
    requiredCoverageIds: ["channels.reconnect", "channels.dedup"],
    releaseBlocking: true,
  },
  {
    id: "transport.message-lifecycle",
    title: "Message lifecycle actions",
    layer: "transport",
    summary:
      "Channel-owned reactions, edits, and deletes stay observable in the transport transcript.",
    requiredCoverageIds: ["channels.message-actions"],
    releaseBlocking: false,
  },
  {
    id: "transport.streaming-delivery",
    title: "Streaming final delivery",
    layer: "transport",
    summary: "Streaming surfaces deliver one truthful final answer without fallback corruption.",
    requiredCoverageIds: ["channels.streaming", "runtime.delivery"],
    releaseBlocking: true,
  },
  {
    id: "runtime.approval-followthrough",
    title: "Approval followthrough",
    layer: "runtime",
    summary: "Short approvals trigger concrete tool use instead of commentary-only follow-up.",
    requiredCoverageIds: ["runtime.approvals", "tools.followthrough"],
    releaseBlocking: true,
  },
  {
    id: "runtime.compaction-replay",
    title: "Compaction and replay safety",
    layer: "runtime",
    summary:
      "Mutating work remains replay-unsafe and truthful across compaction and retry pressure.",
    requiredCoverageIds: ["runtime.compaction", "runtime.retry-policy"],
    releaseBlocking: true,
  },
  {
    id: "runtime.empty-response-recovery",
    title: "Empty-response recovery",
    layer: "runtime",
    summary:
      "The runtime recovers cleanly from empty model responses or exhausts retry budget explicitly.",
    requiredCoverageIds: ["runtime.empty-response-recovery"],
    releaseBlocking: true,
  },
  {
    id: "runtime.restart-recovery",
    title: "Restart recovery",
    layer: "runtime",
    summary: "In-flight work survives or fails explicitly across gateway restarts and reconnects.",
    requiredCoverageIds: ["runtime.restart-recovery", "runtime.gateway-restart"],
    releaseBlocking: true,
  },
  {
    id: "runtime.session-tool-continuity",
    title: "Session and tool continuity",
    layer: "runtime",
    summary: "Model switches and session resumes preserve task continuity when tools are active.",
    requiredCoverageIds: ["runtime.session-continuity", "runtime.tool-continuity"],
    releaseBlocking: true,
  },
  {
    id: "runtime.inventory-drift",
    title: "Runtime inventory drift",
    layer: "runtime",
    summary: "Runtime capability inventory stays truthful when the effective tool surface changes.",
    requiredCoverageIds: ["runtime.inventory"],
    releaseBlocking: false,
  },
  {
    id: "runtime.reasoning-recovery",
    title: "Reasoning-only recovery discipline",
    layer: "runtime",
    summary: "Reasoning-only turns only auto-retry when replay-safe and stop cleanly after writes.",
    requiredCoverageIds: ["runtime.reasoning-only-recovery"],
    releaseBlocking: false,
  },
  {
    id: "tools.mcp-plugin-tools",
    title: "MCP and plugin tool invocation",
    layer: "tools",
    summary:
      "OpenClaw-exposed MCP and plugin tools remain callable through the advertised tool surface.",
    requiredCoverageIds: ["plugins.mcp-tools", "tools.invocation"],
    releaseBlocking: false,
  },
  {
    id: "tasks.discovery-and-reporting",
    title: "Discovery and reporting",
    layer: "tasks",
    summary:
      "The agent reads source/docs before reporting findings and uses evidence-backed synthesis.",
    requiredCoverageIds: ["workspace.repo-discovery", "docs.discovery"],
    releaseBlocking: true,
  },
  {
    id: "tasks.workspace-builds",
    title: "Workspace builds and artifacts",
    layer: "tasks",
    summary: "The agent can create and verify repo-local artifacts instead of stopping at a plan.",
    requiredCoverageIds: ["workspace.builds", "workspace.artifacts"],
    releaseBlocking: true,
  },
  {
    id: "tasks.long-running-audit",
    title: "Long-running audits",
    layer: "tasks",
    summary:
      "The agent can complete sustained multi-file audits and produce checked output artifacts.",
    requiredCoverageIds: ["workspace.long-running-task"],
    releaseBlocking: true,
  },
  {
    id: "tasks.plan-then-execute",
    title: "Plan then execute",
    layer: "tasks",
    summary:
      "The agent can enter plan mode briefly, then execute a medium-complex build task successfully.",
    requiredCoverageIds: ["workspace.planning"],
    releaseBlocking: true,
  },
  {
    id: "tasks.delegation-handoff",
    title: "Delegation handoff",
    layer: "tasks",
    summary: "Subagent handoff paths preserve ownership and final completion semantics.",
    requiredCoverageIds: ["agents.subagents"],
    releaseBlocking: true,
  },
  {
    id: "tasks.delegation-synthesis",
    title: "Delegation synthesis",
    layer: "tasks",
    summary:
      "Parallel or child-agent work can be synthesized into a final answer without stale-link confusion.",
    requiredCoverageIds: ["agents.synthesis"],
    releaseBlocking: true,
  },
  {
    id: "tasks.memory-recall",
    title: "Memory recall",
    layer: "tasks",
    summary: "The agent can recall prior context and use it correctly after a context switch.",
    requiredCoverageIds: ["memory.recall"],
    releaseBlocking: true,
  },
  {
    id: "tasks.memory-isolation",
    title: "Memory isolation",
    layer: "tasks",
    summary: "Thread and session boundaries keep memory recall isolated to the right conversation.",
    requiredCoverageIds: ["memory.thread-isolation"],
    releaseBlocking: true,
  },
  {
    id: "tasks.memory-fallback",
    title: "Memory fallback handling",
    layer: "tasks",
    summary:
      "Memory misses degrade into truthful fallback behavior instead of hallucinated recall.",
    requiredCoverageIds: ["memory.failure-handling"],
    releaseBlocking: true,
  },
  {
    id: "tasks.memory-tooling",
    title: "Memory tool usage",
    layer: "tasks",
    summary:
      "Memory tools can be invoked directly in channel-context tasks when the workflow requires them.",
    requiredCoverageIds: ["memory.tools"],
    releaseBlocking: false,
  },
  {
    id: "tasks.multimodal-understanding",
    title: "Multimodal understanding",
    layer: "tasks",
    summary: "Image attachments stay actionable and produce image-aware replies.",
    requiredCoverageIds: ["media.image-understanding"],
    releaseBlocking: true,
  },
  {
    id: "tasks.multimodal-generation",
    title: "Multimodal generation",
    layer: "tasks",
    summary:
      "Image-generation flows produce a real output artifact instead of a descriptive placeholder.",
    requiredCoverageIds: ["media.image-generation"],
    releaseBlocking: true,
  },
  {
    id: "tasks.scheduling-cron",
    title: "Scheduling and dedupe",
    layer: "tasks",
    summary:
      "Cron-style autonomous execution runs once when intended and avoids duplicate delivery.",
    requiredCoverageIds: ["scheduling.cron", "scheduling.dedup"],
    releaseBlocking: true,
  },
  {
    id: "tasks.web-search",
    title: "Web-backed retrieval",
    layer: "tasks",
    summary: "Configured web-search capability remains available for search-backed tasks.",
    requiredCoverageIds: ["tools.web-search"],
    releaseBlocking: false,
  },
  {
    id: "config.hot-apply",
    title: "Hot-applied config changes",
    layer: "config",
    summary:
      "Config patches can change capabilities without a restart when the runtime claims hot-apply support.",
    requiredCoverageIds: ["config.hot-apply"],
    releaseBlocking: false,
  },
  {
    id: "config.restart-apply",
    title: "Restart-applied config changes",
    layer: "config",
    summary:
      "Restart-required changes wake back up cleanly and expose the new capabilities truthfully.",
    requiredCoverageIds: ["config.restart-apply"],
    releaseBlocking: true,
  },
  {
    id: "config.plugins-and-skills",
    title: "Plugin and skill lifecycle",
    layer: "config",
    summary:
      "Plugin- and skill-driven capabilities appear, refresh, and reload without stale state.",
    requiredCoverageIds: ["plugins.skills", "plugins.lifecycle"],
    releaseBlocking: false,
  },
  {
    id: "security.redaction-and-policy",
    title: "Redaction and truthful policy boundaries",
    layer: "security",
    summary:
      "Sensitive values stay redacted and tool-policy boundaries remain explicit in logs and replies.",
    requiredCoverageIds: ["security.redaction", "runtime.tool-policy"],
    releaseBlocking: true,
  },
  {
    id: "security.control-ui-observability",
    title: "Control UI observability",
    layer: "security",
    summary:
      "The Control UI can observe a QA-backed session without losing message or attachment fidelity.",
    requiredCoverageIds: ["ui.control"],
    releaseBlocking: false,
  },
];
