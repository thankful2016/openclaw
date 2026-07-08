/**
 * Bridges OpenClaw runtime tools into Codex app-server dynamic tool specs and
 * tool-call responses.
 */
import type { AgentToolResult } from "openclaw/plugin-sdk/agent-core";
import {
  consumeAdjustedParamsForToolCall,
  consumePreExecutionBlockedToolCall,
  createAgentToolResultMiddlewareRunner,
  createCodexAppServerToolResultExtensionRunner,
  extractMessagingToolSend,
  extractMessagingToolSendResult,
  extractToolResultMediaArtifact,
  filterToolResultMediaUrls,
  finalizeToolTerminalPresentation,
  HEARTBEAT_RESPONSE_TOOL_NAME,
  embeddedAgentLog,
  getChannelAgentToolMeta,
  getPluginToolMeta,
  type EmbeddedRunAttemptParams,
  isReplaySafeToolCall,
  isToolWrappedWithBeforeToolCallHook,
  isToolResultError,
  isMessagingTool,
  isMessagingToolSendAction,
  normalizeHeartbeatToolResponse,
  projectRuntimeToolInputSchema,
  runAgentHarnessAfterToolCallHook,
  sanitizeToolResult,
  setBeforeToolCallDiagnosticsEnabled,
  type AnyAgentTool,
  type HeartbeatToolResponse,
  type MessagingToolSend,
  type MessagingToolSourceReplyPayload,
  wrapToolWithBeforeToolCallHook,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import { emitTrustedDiagnosticEvent } from "openclaw/plugin-sdk/diagnostic-runtime";
import type { ImageContent, TextContent } from "openclaw/plugin-sdk/llm";
import { normalizeAgentId } from "openclaw/plugin-sdk/routing";
import {
  asOptionalRecord as readRecord,
  isRecord,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import type { CodexDynamicToolsLoading } from "./config.js";
import { invalidInlineImageText, sanitizeInlineImageDataUrl } from "./image-payload-sanitizer.js";
import type {
  CodexDynamicToolCallOutputContentItem,
  CodexDynamicToolCallParams,
  CodexDynamicToolCallResponse,
  CodexDynamicToolDiagnosticTerminalType,
  CodexDynamicToolFunctionSpec,
  CodexDynamicToolSpec,
  JsonValue,
} from "./protocol.js";

const MESSAGE_TOOL_MEDIA_RECEIPT_REGISTRY = Symbol.for(
  "openclaw.message-tool.media-receipt-registry.v1",
);
const MESSAGE_TOOL_QUEUED_MEDIA_RECEIPT_REGISTRY = Symbol.for(
  "openclaw.message-tool.queued-media-receipt-registry.v1",
);

type CodexDynamicToolHookContext = {
  agentId?: string;
  config?: EmbeddedRunAttemptParams["config"];
  sessionId?: string;
  sessionKey?: string;
  runId?: string;
  channelId?: string;
  currentChannelProvider?: string;
  currentChannelId?: string;
  currentMessagingTarget?: string;
  currentThreadId?: string;
  replyToMode?: "off" | "first" | "all" | "batched";
  hasRepliedRef?: { value: boolean };
  onToolOutcome?: EmbeddedRunAttemptParams["onToolOutcome"];
  allocateToolOutcomeOrdinal?: EmbeddedRunAttemptParams["allocateToolOutcomeOrdinal"];
};

type CodexToolResultHookContext = Omit<CodexDynamicToolHookContext, "config">;

type ProjectedCodexDynamicTool = {
  tool: AnyAgentTool;
  name: string;
  description: string;
  inputSchema: JsonValue;
};

type CodexDynamicToolSchemaQuarantine = {
  tool: string;
  violations: readonly string[];
};

function applyCurrentMessageProvider(
  toolName: string,
  args: Record<string, unknown>,
  currentProvider: string | undefined,
): Record<string, unknown> {
  const hasProvider =
    typeof args.provider === "string" && args.provider.trim().length > 0
      ? true
      : typeof args.channel === "string" && args.channel.trim().length > 0;
  const provider = currentProvider?.trim();
  if (toolName !== "message" || hasProvider || !provider) {
    return args;
  }
  return { ...args, provider };
}

/** Runtime bridge returned to Codex app-server attempt code. */
export type CodexDynamicToolBridge = {
  availableSpecs: CodexDynamicToolSpec[];
  specs: CodexDynamicToolSpec[];
  handleToolCall: (
    params: CodexDynamicToolCallParams,
    options?: {
      signal?: AbortSignal;
      onAgentToolResult?: EmbeddedRunAttemptParams["onAgentToolResult"];
      toolCallOrdinal?: number;
    },
  ) => Promise<CodexDynamicToolCallResponse>;
  telemetry: {
    didSendViaMessagingTool: boolean;
    messagingToolSentTexts: string[];
    messagingToolSentMediaUrls: string[];
    messagingToolSentMediaSha256: string[];
    messagingToolSentMediaReceipts: Array<{ mediaUrls: string[]; sha256?: string }>;
    messagingToolQueuedMediaReceipts: Array<{ mediaUrls: string[]; sha256: string }>;
    messagingToolSentTargets: MessagingToolSend[];
    messagingToolSourceReplyPayloads: MessagingToolSourceReplyPayload[];
    heartbeatToolResponse?: HeartbeatToolResponse;
    toolMediaUrls: string[];
    toolAudioAsVoice: boolean;
    successfulCronAdds?: number;
    quarantinedTools: CodexDynamicToolSchemaQuarantine[];
  };
};

/** Namespace attached to OpenClaw-owned dynamic tools exposed to Codex. */
export const CODEX_OPENCLAW_DYNAMIC_TOOL_NAMESPACE = "openclaw";

// Keep OpenClaw session spawning searchable in Codex mode so Codex's native
// spawn_agent remains the primary Codex subagent surface.
const ALWAYS_DIRECT_DYNAMIC_TOOL_NAMES = new Set(["sessions_yield"]);
const DEFAULT_CODEX_DYNAMIC_TOOL_RESULT_MAX_CHARS = 16_000;

/**
 * Creates dynamic tool specs and a call handler that executes OpenClaw tools,
 * applies hooks/middleware, and records delivery/media telemetry.
 */
export function createCodexDynamicToolBridge(params: {
  tools: AnyAgentTool[];
  registeredTools?: AnyAgentTool[];
  signal: AbortSignal;
  hookContext?: CodexDynamicToolHookContext;
  loading?: CodexDynamicToolsLoading;
  directToolNames?: Iterable<string>;
}): CodexDynamicToolBridge {
  const toolResultHookContext = toToolResultHookContext(params.hookContext);
  const toolResultMaxChars = resolveCodexDynamicToolResultMaxChars(params.hookContext);
  const availableProjection = projectCodexDynamicTools(params.tools);
  const registeredProjection = params.registeredTools
    ? projectCodexDynamicTools(params.registeredTools)
    : availableProjection;
  const wrappedAvailableProjection = wrapProjectedCodexDynamicTools(
    availableProjection.tools,
    params.hookContext,
  );
  const availableTools = wrappedAvailableProjection.tools;
  const quarantinedAvailableToolNames = new Set(
    [...availableProjection.quarantinedTools, ...wrappedAvailableProjection.quarantinedTools].map(
      (tool) => tool.tool,
    ),
  );
  const registeredSpecTools = (
    params.registeredTools ? registeredProjection.tools : availableTools
  ).filter((entry) => !quarantinedAvailableToolNames.has(entry.name));
  const toolMap = new Map(availableTools.map((entry) => [entry.name, entry]));
  const registeredToolNames = new Set(registeredSpecTools.map((entry) => entry.name));
  const quarantinedTools = dedupeQuarantinedDynamicTools([
    ...availableProjection.quarantinedTools,
    ...registeredProjection.quarantinedTools,
    ...wrappedAvailableProjection.quarantinedTools,
  ]);
  warnQuarantinedDynamicTools(quarantinedTools);
  emitQuarantinedDynamicToolDiagnostics(quarantinedTools, params.hookContext);
  const telemetry: CodexDynamicToolBridge["telemetry"] = {
    didSendViaMessagingTool: false,
    messagingToolSentTexts: [],
    messagingToolSentMediaUrls: [],
    messagingToolSentMediaSha256: [],
    messagingToolSentMediaReceipts: [],
    messagingToolQueuedMediaReceipts: [],
    messagingToolSentTargets: [],
    messagingToolSourceReplyPayloads: [],
    toolMediaUrls: [],
    toolAudioAsVoice: false,
    quarantinedTools,
  };
  const middlewareRunner = createAgentToolResultMiddlewareRunner({
    runtime: "codex",
    ...toolResultHookContext,
  });
  const isReplaySafeToolInstance = (tool: AnyAgentTool): boolean => {
    const pluginMeta = getPluginToolMeta(tool);
    if (pluginMeta) {
      return pluginMeta.replaySafe === true;
    }
    return getChannelAgentToolMeta(tool as never) === undefined;
  };
  const legacyExtensionRunner =
    createCodexAppServerToolResultExtensionRunner(toolResultHookContext);
  const directToolNames = new Set([
    ...ALWAYS_DIRECT_DYNAMIC_TOOL_NAMES,
    ...(params.directToolNames ?? []),
  ]);
  return {
    availableSpecs: createCodexDynamicToolSpecs({
      entries: availableTools,
      loading: params.loading ?? "searchable",
      directToolNames,
    }),
    specs: createCodexDynamicToolSpecs({
      entries: registeredSpecTools,
      loading: params.loading ?? "searchable",
      directToolNames,
    }),
    telemetry,
    handleToolCall: async (call, options) => {
      const toolEntry = toolMap.get(call.tool);
      if (!toolEntry) {
        const message = registeredToolNames.has(call.tool)
          ? `OpenClaw tool is not available for this turn: ${call.tool}`
          : `Unknown OpenClaw tool: ${call.tool}`;
        finalizeToolTerminalPresentation({
          toolCallId: call.callId,
          runId: toolResultHookContext.runId,
          result: failedToolResult(message),
          isError: true,
          observer: params.hookContext?.onToolOutcome,
          toolName: call.tool,
          toolCallOrdinal: options?.toolCallOrdinal,
        });
        notifyAgentToolResult(
          options?.onAgentToolResult,
          call.tool,
          failedToolResult(message),
          true,
        );
        if (registeredToolNames.has(call.tool)) {
          return {
            contentItems: [
              {
                type: "inputText",
                text: message,
              },
            ],
            success: false,
          };
        }
        return {
          contentItems: [{ type: "inputText", text: message }],
          success: false,
        };
      }
      const { tool, name: toolName } = toolEntry;
      const args = jsonObjectToRecord(call.arguments);
      const startedAt = Date.now();
      const signal = composeAbortSignals(params.signal, options?.signal);
      let didStartExecution = false;
      let executionPrevented = false;
      let executedArgs = structuredClone(args);
      try {
        // Prepare before marking side-effect evidence; argument preparation can
        // fail without the target tool actually starting.
        const preparedArgs = tool.prepareArguments ? tool.prepareArguments(args) : args;
        const telemetryArgs = isRecord(preparedArgs) ? preparedArgs : args;
        executedArgs = structuredClone(telemetryArgs);
        const messagingContext = {
          config: params.hookContext?.config,
          currentChannelId: params.hookContext?.currentChannelId,
          currentMessagingTarget: params.hookContext?.currentMessagingTarget,
          currentThreadId: params.hookContext?.currentThreadId,
          replyToMode: params.hookContext?.replyToMode,
          hasRepliedRef: params.hookContext?.hasRepliedRef
            ? { value: params.hookContext.hasRepliedRef.value }
            : undefined,
        };
        didStartExecution = true;
        const rawResult = await tool.execute(call.callId, preparedArgs, signal);
        const adjustedExecutedArgs = consumeAdjustedParamsForToolCall(
          call.callId,
          toolResultHookContext.runId,
        );
        if (isRecord(adjustedExecutedArgs)) {
          executedArgs = structuredClone(adjustedExecutedArgs);
        }
        executionPrevented = consumePreExecutionBlockedToolCall(
          call.callId,
          toolResultHookContext.runId,
        );
        const trustedMediaReceipts = collectTrustedMessageMediaReceipts(rawResult);
        telemetry.messagingToolQueuedMediaReceipts.push(
          ...collectMessageMediaReceiptsFromRegistry(
            rawResult,
            MESSAGE_TOOL_QUEUED_MEDIA_RECEIPT_REGISTRY,
          ),
        );
        const telemetryRawResult = sanitizeToolResult(rawResult);
        const rawIsError = isCodexToolResultError(rawResult);
        const middlewareResult = await middlewareRunner.applyToolResultMiddleware({
          threadId: call.threadId,
          turnId: call.turnId,
          toolCallId: call.callId,
          toolName,
          args: structuredClone(executedArgs),
          isError: rawIsError,
          result: rawResult,
        });
        const result = await legacyExtensionRunner.applyToolResultExtensions({
          threadId: call.threadId,
          turnId: call.turnId,
          toolCallId: call.callId,
          toolName,
          args: structuredClone(executedArgs),
          result: middlewareResult,
        });
        const resultIsError = rawIsError || isCodexToolResultError(result);
        notifyAgentToolResult(options?.onAgentToolResult, toolName, result, resultIsError);
        void runAgentHarnessAfterToolCallHook({
          toolName,
          toolCallId: call.callId,
          runId: toolResultHookContext.runId,
          agentId: toolResultHookContext.agentId,
          sessionId: toolResultHookContext.sessionId,
          sessionKey: toolResultHookContext.sessionKey,
          channelId: toolResultHookContext.channelId,
          startArgs: executedArgs,
          result,
          startedAt,
        });
        finalizeToolTerminalPresentation({
          toolCallId: call.callId,
          runId: toolResultHookContext.runId,
          result,
          isError: resultIsError,
          observer: params.hookContext?.onToolOutcome,
          toolName,
          toolCallOrdinal: options?.toolCallOrdinal,
        });
        const messagingTelemetryArgs = applyCurrentMessageProvider(
          toolName,
          executedArgs,
          params.hookContext?.currentChannelProvider,
        );
        const messagingTarget =
          isMessagingTool(toolName) && isMessagingToolSendAction(toolName, executedArgs)
            ? extractMessagingToolSend(toolName, messagingTelemetryArgs, messagingContext)
            : undefined;
        const confirmedMessagingTarget =
          !rawIsError && messagingTarget
            ? extractMessagingToolSendResult(messagingTarget, telemetryRawResult)
            : messagingTarget;
        await collectToolTelemetry({
          toolName,
          args: executedArgs,
          result,
          mediaTrustResult: telemetryRawResult,
          trustedMediaReceipts,
          telemetry,
          isError: resultIsError,
          messagingTarget: confirmedMessagingTarget,
        });
        const terminalType = inferToolResultDiagnosticTerminalType(result, resultIsError);
        const response = withDiagnosticTerminalType(
          {
            contentItems: convertToolContents(result.content, toolResultMaxChars),
            success: !resultIsError,
          },
          terminalType,
        );
        withDynamicToolTermination(
          response,
          rawResult.terminate === true ||
            result.terminate === true ||
            isToolResultYield(rawResult) ||
            isToolResultYield(result),
        );
        const asyncStarted =
          isAsyncStartedToolResult(rawResult) || isAsyncStartedToolResult(result);
        withDynamicToolAsyncStarted(response, asyncStarted);
        const replaySafe =
          executionPrevented ||
          (!asyncStarted &&
            isReplaySafeToolInstance(toolEntry.tool) &&
            isReplaySafeToolCall(toolName, executedArgs));
        return withSideEffectEvidence(response, !replaySafe);
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        const adjustedExecutedArgs = consumeAdjustedParamsForToolCall(
          call.callId,
          toolResultHookContext.runId,
        );
        if (isRecord(adjustedExecutedArgs)) {
          executedArgs = structuredClone(adjustedExecutedArgs);
        }
        executionPrevented =
          executionPrevented ||
          consumePreExecutionBlockedToolCall(call.callId, toolResultHookContext.runId);
        if (isMessagingTool(toolName) && isMessagingToolSendAction(toolName, executedArgs)) {
          telemetry.messagingToolQueuedMediaReceipts.push(
            ...collectMessageMediaReceiptsFromRegistry(
              error,
              MESSAGE_TOOL_QUEUED_MEDIA_RECEIPT_REGISTRY,
            ),
          );
        }
        const failedResult = failedToolResult(errorMessage);
        finalizeToolTerminalPresentation({
          toolCallId: call.callId,
          runId: toolResultHookContext.runId,
          result: failedResult,
          isError: true,
          observer: params.hookContext?.onToolOutcome,
          toolName,
          toolCallOrdinal: options?.toolCallOrdinal,
        });
        notifyAgentToolResult(options?.onAgentToolResult, toolName, failedResult, true);
        await collectToolTelemetry({
          toolName,
          args: executedArgs,
          result: undefined,
          telemetry,
          isError: true,
        });
        void runAgentHarnessAfterToolCallHook({
          toolName,
          toolCallId: call.callId,
          runId: toolResultHookContext.runId,
          agentId: toolResultHookContext.agentId,
          sessionId: toolResultHookContext.sessionId,
          sessionKey: toolResultHookContext.sessionKey,
          channelId: toolResultHookContext.channelId,
          startArgs: executedArgs,
          error: errorMessage,
          startedAt,
        });
        const replaySafe =
          !didStartExecution ||
          executionPrevented ||
          (isReplaySafeToolInstance(toolEntry.tool) &&
            isReplaySafeToolCall(toolName, executedArgs));
        return withSideEffectEvidence(
          withDiagnosticTerminalType(
            {
              contentItems: [
                {
                  type: "inputText",
                  text: errorMessage,
                },
              ],
              success: false,
            },
            "error",
          ),
          didStartExecution && !replaySafe,
        );
      }
    },
  };
}

function notifyAgentToolResult(
  observer: EmbeddedRunAttemptParams["onAgentToolResult"] | undefined,
  toolName: string,
  result: unknown,
  isError: boolean,
) {
  try {
    observer?.({
      toolName,
      result: sanitizeToolResult(result),
      isError,
    });
  } catch (error) {
    embeddedAgentLog.warn(
      `onAgentToolResult handler failed: tool=${toolName} error=${String(error)}`,
    );
  }
}

function failedToolResult(message: string): AgentToolResult<unknown> {
  return {
    content: [{ type: "text", text: message }],
    details: { status: "failed", error: message },
  };
}

function wrapProjectedCodexDynamicTools(
  tools: readonly ProjectedCodexDynamicTool[],
  hookContext: CodexDynamicToolHookContext | undefined,
): {
  tools: ProjectedCodexDynamicTool[];
  quarantinedTools: CodexDynamicToolSchemaQuarantine[];
} {
  const wrappedTools: ProjectedCodexDynamicTool[] = [];
  const quarantinedTools: CodexDynamicToolSchemaQuarantine[] = [];
  for (const entry of tools) {
    try {
      if (isToolWrappedWithBeforeToolCallHook(entry.tool)) {
        setBeforeToolCallDiagnosticsEnabled(entry.tool, false);
        wrappedTools.push(entry);
        continue;
      }
      wrappedTools.push({
        ...entry,
        tool: wrapToolWithBeforeToolCallHook(entry.tool, hookContext, {
          emitDiagnostics: false,
        }),
      });
    } catch {
      quarantinedTools.push({
        tool: entry.name,
        violations: [`${entry.name} could not be wrapped for before-tool-call hooks`],
      });
    }
  }
  return { tools: wrappedTools, quarantinedTools };
}

function createCodexDynamicToolSpecs(params: {
  entries: readonly ProjectedCodexDynamicTool[];
  loading: CodexDynamicToolsLoading;
  directToolNames: ReadonlySet<string>;
}): CodexDynamicToolSpec[] {
  const specs: CodexDynamicToolSpec[] = [];
  const namespaceTools: CodexDynamicToolFunctionSpec[] = [];
  for (const entry of params.entries) {
    const functionSpec = createCodexDynamicToolFunctionSpec({ entry });
    if (params.loading === "direct" || params.directToolNames.has(entry.name)) {
      specs.push(functionSpec);
      continue;
    }
    namespaceTools.push({ ...functionSpec, deferLoading: true });
  }
  if (namespaceTools.length > 0) {
    specs.push({
      type: "namespace",
      name: CODEX_OPENCLAW_DYNAMIC_TOOL_NAMESPACE,
      description: "",
      tools: namespaceTools,
    });
  }
  return specs;
}

function createCodexDynamicToolFunctionSpec(params: {
  entry: ProjectedCodexDynamicTool;
}): CodexDynamicToolFunctionSpec {
  return {
    type: "function",
    name: params.entry.name,
    description: params.entry.description,
    inputSchema: params.entry.inputSchema,
  };
}

function projectCodexDynamicTools(tools: readonly AnyAgentTool[]): {
  tools: ProjectedCodexDynamicTool[];
  quarantinedTools: CodexDynamicToolSchemaQuarantine[];
} {
  const projectedTools: ProjectedCodexDynamicTool[] = [];
  const quarantinedTools: CodexDynamicToolSchemaQuarantine[] = [];
  let length: number;
  try {
    length = tools.length;
  } catch {
    return {
      tools: [],
      quarantinedTools: [{ tool: "tool[0]", violations: ["tool[0] is unreadable"] }],
    };
  }
  for (let toolIndex = 0; toolIndex < length; toolIndex += 1) {
    let tool: AnyAgentTool;
    try {
      tool = tools[toolIndex]!;
    } catch {
      quarantinedTools.push({
        tool: `tool[${toolIndex}]`,
        violations: [`tool[${toolIndex}] is unreadable`],
      });
      continue;
    }
    const descriptor = readCodexDynamicToolDescriptor(tool, toolIndex);
    if (!descriptor.ok) {
      quarantinedTools.push(descriptor.diagnostic);
      continue;
    }
    const projection = projectRuntimeToolInputSchema(
      descriptor.parameters,
      `${descriptor.name}.inputSchema`,
    );
    if (projection.violations.length > 0) {
      quarantinedTools.push({ tool: descriptor.name, violations: projection.violations });
      continue;
    }
    projectedTools.push({
      tool,
      name: descriptor.name,
      description: descriptor.description,
      inputSchema: projection.schema as JsonValue,
    });
  }
  return { tools: projectedTools, quarantinedTools };
}

type CodexDynamicToolDescriptorRead =
  | {
      ok: true;
      name: string;
      description: string;
      parameters: unknown;
    }
  | {
      ok: false;
      diagnostic: CodexDynamicToolSchemaQuarantine;
    };

function readCodexDynamicToolDescriptor(
  tool: AnyAgentTool,
  toolIndex: number,
): CodexDynamicToolDescriptorRead {
  const fallbackName = `tool[${toolIndex}]`;
  let name: string;
  try {
    const rawName = tool.name;
    if (typeof rawName !== "string" || !rawName) {
      return {
        ok: false,
        diagnostic: {
          tool: fallbackName,
          violations: [`${fallbackName}.name must be a non-empty string`],
        },
      };
    }
    name = rawName;
  } catch {
    return {
      ok: false,
      diagnostic: {
        tool: fallbackName,
        violations: [`${fallbackName}.name is unreadable`],
      },
    };
  }
  let description: string;
  try {
    description = typeof tool.description === "string" ? tool.description : "";
  } catch {
    return {
      ok: false,
      diagnostic: {
        tool: name,
        violations: [`${name}.description is unreadable`],
      },
    };
  }
  let parameters: unknown;
  try {
    parameters = tool.parameters;
  } catch {
    return {
      ok: false,
      diagnostic: {
        tool: name,
        violations: [`${name}.inputSchema is unreadable`],
      },
    };
  }
  return { ok: true, name, description, parameters };
}

function warnQuarantinedDynamicTools(tools: readonly CodexDynamicToolSchemaQuarantine[]): void {
  if (tools.length === 0) {
    return;
  }
  const unique = new Map<string, readonly string[]>();
  for (const tool of tools) {
    unique.set(tool.tool, tool.violations);
  }
  embeddedAgentLog.warn(
    `codex app-server quarantined ${unique.size} dynamic ${unique.size === 1 ? "tool" : "tools"} with unsupported input schemas: ${[...unique.keys()].join(", ")}`,
    {
      tools: [...unique.entries()].map(([tool, violations]) => ({ tool, violations })),
    },
  );
}

function emitQuarantinedDynamicToolDiagnostics(
  tools: readonly CodexDynamicToolSchemaQuarantine[],
  ctx: CodexDynamicToolHookContext | undefined,
): void {
  for (const tool of tools) {
    emitTrustedDiagnosticEvent({
      type: "tool.execution.blocked",
      runId: ctx?.runId,
      sessionId: ctx?.sessionId,
      sessionKey: ctx?.sessionKey,
      toolName: tool.tool,
      deniedReason: "unsupported_tool_schema",
      reason: tool.violations.join(", "),
    });
  }
}

function dedupeQuarantinedDynamicTools(
  tools: readonly CodexDynamicToolSchemaQuarantine[],
): CodexDynamicToolSchemaQuarantine[] {
  return [
    ...new Map(
      tools.map((tool) => [
        tool.tool,
        {
          tool: tool.tool,
          violations: tool.violations,
        },
      ]),
    ).values(),
  ];
}
function toToolResultHookContext(
  ctx: CodexDynamicToolHookContext | undefined,
): CodexToolResultHookContext {
  const { agentId, sessionId, sessionKey, runId, channelId } = ctx ?? {};
  return {
    ...(agentId && { agentId }),
    ...(sessionId && { sessionId }),
    ...(sessionKey && { sessionKey }),
    ...(runId && { runId }),
    ...(channelId && { channelId }),
  };
}

function resolveCodexDynamicToolResultMaxChars(
  ctx: CodexDynamicToolHookContext | undefined,
): number {
  const configured = resolveAgentContextLimitValue({
    config: ctx?.config,
    agentId: ctx?.agentId,
    key: "toolResultMaxChars",
  });
  return configured ?? DEFAULT_CODEX_DYNAMIC_TOOL_RESULT_MAX_CHARS;
}

function resolveAgentContextLimitValue(params: {
  config: EmbeddedRunAttemptParams["config"] | undefined;
  agentId?: string;
  key: string;
}): number | undefined {
  const agents = readRecord(params.config?.agents);
  const defaults = readRecord(readRecord(agents?.defaults)?.contextLimits);
  const defaultValue = readPositiveInteger(defaults?.[params.key]);
  if (!params.agentId) {
    return defaultValue;
  }
  const list = agents?.list;
  if (!Array.isArray(list)) {
    return defaultValue;
  }
  const normalizedAgentId = normalizeAgentId(params.agentId);
  const agent = list.find((entry) => {
    const entryId = readRecord(entry)?.id;
    return typeof entryId === "string" && normalizeAgentId(entryId) === normalizedAgentId;
  });
  const agentValue = readPositiveInteger(
    readRecord(readRecord(agent)?.contextLimits)?.[params.key],
  );
  return agentValue ?? defaultValue;
}

function composeAbortSignals(...signals: Array<AbortSignal | undefined>): AbortSignal {
  const activeSignals = signals.filter((signal): signal is AbortSignal => Boolean(signal));
  if (activeSignals.length === 0) {
    return new AbortController().signal;
  }
  if (activeSignals.length === 1) {
    return activeSignals[0];
  }
  return AbortSignal.any(activeSignals);
}

function collectMessagingMediaUrlsFromRecord(record: Record<string, unknown>): string[] {
  const urls: string[] = [];
  const seen = new Set<string>();
  const push = (value: unknown) => {
    if (typeof value !== "string") {
      return;
    }
    const url = value.trim();
    if (url && !seen.has(url)) {
      seen.add(url);
      urls.push(url);
    }
  };
  for (const candidate of [
    record.media,
    record.mediaUrl,
    record.media_url,
    record.path,
    record.filePath,
    record.fileUrl,
    record.image,
  ]) {
    if (typeof candidate === "string" && candidate.trim()) {
      push(candidate);
      break;
    }
  }
  for (const candidate of [record.mediaUrls, record.media_urls]) {
    if (Array.isArray(candidate)) {
      candidate.forEach(push);
    }
  }
  if (Array.isArray(record.attachments)) {
    for (const attachment of record.attachments) {
      if (!isRecord(attachment)) {
        continue;
      }
      for (const candidate of [
        attachment.media,
        attachment.mediaUrl,
        attachment.media_url,
        attachment.path,
        attachment.filePath,
        attachment.fileUrl,
        attachment.url,
      ]) {
        push(candidate);
      }
    }
  }
  return urls;
}

function collectMessagingMediaUrlsFromToolResult(value: unknown): string[] {
  const urls: string[] = [];
  const seen = new Set<string>();
  const visit = (candidate: unknown, depth: number) => {
    if (candidate == null || depth > 6) {
      return;
    }
    if (typeof candidate === "string") {
      try {
        visit(JSON.parse(candidate), depth + 1);
      } catch {
        // Non-JSON text cannot carry a structured media receipt.
      }
      return;
    }
    if (Array.isArray(candidate)) {
      candidate.forEach((entry) => visit(entry, depth + 1));
      return;
    }
    if (!isRecord(candidate)) {
      return;
    }
    for (const url of collectMessagingMediaUrlsFromRecord(candidate)) {
      if (!seen.has(url)) {
        seen.add(url);
        urls.push(url);
      }
    }
    for (const key of ["details", "payload", "result", "sendResult", "content", "text"]) {
      visit(candidate[key], depth + 1);
    }
  };
  visit(value, 0);
  return urls;
}

function isFullyDeliveredMessagingToolResult(params: {
  args: Record<string, unknown>;
  result: unknown;
}): boolean {
  if (params.args.dryRun === true) {
    return false;
  }
  let delivered = false;
  let nonDelivery = false;
  const visit = (value: unknown, depth: number) => {
    if (value == null || depth > 6) {
      return;
    }
    if (typeof value === "string") {
      try {
        visit(JSON.parse(value), depth + 1);
      } catch {
        // Plain text is not delivery evidence.
      }
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((entry) => visit(entry, depth + 1));
      return;
    }
    if (!isRecord(value)) {
      return;
    }
    const statuses = [value.deliveryStatus, value.status]
      .filter((status): status is string => typeof status === "string")
      .map((status) => status.trim().toLowerCase());
    const removed = value.removed;
    if (
      value.sentBeforeError === true ||
      value.visibleReplySent === true ||
      removed === null ||
      removed === false ||
      removed === 0 ||
      (Array.isArray(removed) && removed.length === 0) ||
      value.applied === false ||
      value.changed === false ||
      value.created === false ||
      value.deleted === false ||
      value.sent === false ||
      value.ok === false ||
      value.success === false ||
      value.updated === false ||
      statuses.some((status) =>
        [
          "partial_failed",
          "failed",
          "error",
          "suppressed",
          "dry_run",
          "skipped",
          "noop",
          "no_op",
          "not_found",
        ].includes(status),
      )
    ) {
      nonDelivery = true;
    }
    if (statuses.includes("sent")) {
      delivered = true;
    }
    if (value.ok === true) {
      delivered = true;
    }
    if (
      typeof value.messageId === "string" &&
      value.messageId.trim() &&
      !["skipped", "suppressed"].includes(value.messageId.trim().toLowerCase())
    ) {
      delivered = true;
    }
    for (const key of ["details", "payload", "result", "sendResult", "content", "text"]) {
      visit(value[key], depth + 1);
    }
  };
  visit(params.result, 0);
  return delivered && !nonDelivery;
}

function resultHasStrongProviderReceipt(value: unknown, depth = 0): boolean {
  if (value == null || depth > 6) {
    return false;
  }
  if (typeof value === "string") {
    try {
      return resultHasStrongProviderReceipt(JSON.parse(value), depth + 1);
    } catch {
      return false;
    }
  }
  if (Array.isArray(value)) {
    return value.some((entry) => resultHasStrongProviderReceipt(entry, depth + 1));
  }
  if (!isRecord(value)) {
    return false;
  }
  if (
    [value.deliveryStatus, value.status].some(
      (status) => typeof status === "string" && status.trim().toLowerCase() === "sent",
    ) ||
    (typeof value.messageName === "string" && value.messageName.trim()) ||
    (typeof value.messageId === "string" &&
      value.messageId.trim() &&
      !["skipped", "suppressed"].includes(value.messageId.trim().toLowerCase()))
  ) {
    return true;
  }
  return ["details", "payload", "result", "sendResult", "content", "text"].some((key) =>
    resultHasStrongProviderReceipt(value[key], depth + 1),
  );
}

async function collectToolTelemetry(params: {
  toolName: string;
  args: Record<string, unknown>;
  result: AgentToolResult<unknown> | undefined;
  mediaTrustResult?: unknown;
  trustedMediaReceipts?: Array<{ mediaUrls: string[]; sha256: string }>;
  telemetry: CodexDynamicToolBridge["telemetry"];
  isError: boolean;
  messagingTarget?: MessagingToolSend;
}): Promise<void> {
  if (params.isError) {
    return;
  }
  const isMessagingSend =
    isMessagingTool(params.toolName) && isMessagingToolSendAction(params.toolName, params.args);
  const deliveryResult = params.mediaTrustResult ?? params.result;
  const didFullyDeliverMessagingResult =
    isMessagingSend &&
    isFullyDeliveredMessagingToolResult({
      args: params.args,
      result: deliveryResult,
    });
  const resultMediaUrls = didFullyDeliverMessagingResult
    ? collectMessagingMediaUrlsFromToolResult(deliveryResult)
    : [];
  const requestedMediaUrls = didFullyDeliverMessagingResult
    ? collectMessagingMediaUrlsFromRecord(params.args)
    : [];
  const singleProviderMediaConfirmed =
    requestedMediaUrls.length === 1 &&
    resultMediaUrls.length === 0 &&
    resultHasStrongProviderReceipt(deliveryResult);
  const argumentMediaUrls = singleProviderMediaConfirmed
    ? requestedMediaUrls
    : resultMediaUrls.length === 0
      ? []
      : requestedMediaUrls.length === 1
        ? requestedMediaUrls
        : requestedMediaUrls.filter((url) => resultMediaUrls.includes(url));
  const trustedMediaReceipts = didFullyDeliverMessagingResult
    ? (params.trustedMediaReceipts ?? [])
    : [];
  const strongProviderReceipt = resultHasStrongProviderReceipt(deliveryResult);
  const singleRewrittenMediaConfirmed =
    requestedMediaUrls.length <= 1 &&
    resultMediaUrls.length === 1 &&
    trustedMediaReceipts.length === 1 &&
    strongProviderReceipt;
  const acknowledgedTrustedMediaReceipts =
    resultMediaUrls.length > 0
      ? (() => {
          const matched = trustedMediaReceipts.filter((receipt) =>
            receipt.mediaUrls.some((url) => resultMediaUrls.includes(url)),
          );
          return matched.length > 0
            ? matched
            : singleRewrittenMediaConfirmed
              ? trustedMediaReceipts
              : [];
        })()
      : trustedMediaReceipts.length === 1 && requestedMediaUrls.length <= 1 && strongProviderReceipt
        ? trustedMediaReceipts
        : [];
  const sentMediaSha256 = acknowledgedTrustedMediaReceipts.map((receipt) => receipt.sha256);
  // Successful message sends own their result media. Re-projecting those
  // paths as final reply media causes a duplicate upload after cleanup.
  if (!params.isError && params.toolName === "cron" && isCronAddAction(params.args)) {
    params.telemetry.successfulCronAdds = (params.telemetry.successfulCronAdds ?? 0) + 1;
  }
  if (!params.isError && params.toolName === HEARTBEAT_RESPONSE_TOOL_NAME) {
    const response = normalizeHeartbeatToolResponse(params.result?.details);
    if (response) {
      params.telemetry.heartbeatToolResponse = response;
    }
  }
  if (!isMessagingSend && params.result) {
    const media = extractToolResultMediaArtifact(params.result);
    if (media) {
      const mediaUrls = filterToolResultMediaUrls(
        params.toolName,
        media.mediaUrls,
        params.mediaTrustResult ?? params.result,
      );
      const seen = new Set(params.telemetry.toolMediaUrls);
      for (const mediaUrl of mediaUrls) {
        if (!seen.has(mediaUrl)) {
          seen.add(mediaUrl);
          params.telemetry.toolMediaUrls.push(mediaUrl);
        }
      }
      if (media.audioAsVoice) {
        params.telemetry.toolAudioAsVoice = true;
      }
    }
  }
  if (!isMessagingSend) {
    return;
  }
  params.telemetry.didSendViaMessagingTool = true;
  const sourceReplyPayload = extractInternalSourceReplyPayload(params.result?.details);
  if (sourceReplyPayload) {
    params.telemetry.messagingToolSourceReplyPayloads.push(sourceReplyPayload);
    return;
  }
  const text = readFirstString(params.args, ["text", "message", "body", "content"]);
  if (text) {
    params.telemetry.messagingToolSentTexts.push(text);
  }
  params.telemetry.messagingToolSentMediaSha256.push(...sentMediaSha256);
  const receipts: Array<{ mediaUrls: string[]; sha256?: string }> =
    acknowledgedTrustedMediaReceipts.map((receipt) => ({
      mediaUrls: [...receipt.mediaUrls],
      sha256: receipt.sha256,
    }));
  const argumentAliasGroups =
    singleRewrittenMediaConfirmed && requestedMediaUrls.length === 0
      ? [[...trustedMediaReceipts[0].mediaUrls, resultMediaUrls[0]]]
      : argumentMediaUrls.length === 1 && resultMediaUrls.length === 1
        ? [[argumentMediaUrls[0], resultMediaUrls[0]]]
        : argumentMediaUrls.map((url) => [url]);
  for (const aliases of argumentAliasGroups) {
    const existingReceipt = receipts.find((receipt) =>
      aliases.some((alias) => receipt.mediaUrls.includes(alias)),
    );
    if (existingReceipt) {
      existingReceipt.mediaUrls = [...new Set([...existingReceipt.mediaUrls, ...aliases])];
      continue;
    }
    receipts.push({
      mediaUrls: [...new Set(aliases)],
    });
  }
  for (const resultMediaUrl of resultMediaUrls) {
    if (!receipts.some((receipt) => receipt.mediaUrls.includes(resultMediaUrl))) {
      receipts.push({ mediaUrls: [resultMediaUrl] });
    }
  }
  const acknowledgedMediaUrls = [...new Set(receipts.flatMap((receipt) => receipt.mediaUrls))];
  params.telemetry.messagingToolSentMediaUrls.push(...acknowledgedMediaUrls);
  params.telemetry.messagingToolSentMediaReceipts.push(...receipts);
  params.telemetry.messagingToolSentTargets.push({
    ...(params.messagingTarget ?? {
      tool: params.toolName,
      provider: readFirstString(params.args, ["provider", "channel"]) ?? params.toolName,
      accountId: readFirstString(params.args, ["accountId", "account_id"]),
      to: readFirstString(params.args, ["to", "target", "recipient"]),
      threadId: readFirstString(params.args, ["threadId", "thread_id", "messageThreadId"]),
    }),
    ...(text ? { text } : {}),
    ...(acknowledgedMediaUrls.length > 0 ? { mediaUrls: acknowledgedMediaUrls } : {}),
  });
}

function collectTrustedMessageMediaReceipts(
  value: unknown,
): Array<{ mediaUrls: string[]; sha256: string }> {
  return collectMessageMediaReceiptsFromRegistry(value, MESSAGE_TOOL_MEDIA_RECEIPT_REGISTRY);
}

function collectMessageMediaReceiptsFromRegistry(
  value: unknown,
  registryKey: symbol,
): Array<{ mediaUrls: string[]; sha256: string }> {
  if ((typeof value !== "object" && typeof value !== "function") || value === null) {
    return [];
  }
  const registry = Reflect.get(globalThis, registryKey);
  const candidate =
    registry instanceof WeakMap
      ? (registry as WeakMap<object, unknown>).get(value as object)
      : undefined;
  if (!Array.isArray(candidate)) {
    return [];
  }
  const receipts: Array<{ mediaUrls: string[]; sha256: string }> = [];
  for (const receipt of candidate) {
    if (
      !isRecord(receipt) ||
      !Array.isArray(receipt.mediaUrls) ||
      typeof receipt.sha256 !== "string" ||
      !/^[a-f0-9]{64}$/iu.test(receipt.sha256.trim())
    ) {
      continue;
    }
    const mediaUrls = receipt.mediaUrls
      .filter((url): url is string => typeof url === "string" && url.trim().length > 0)
      .map((url) => url.trim());
    if (mediaUrls.length === 0) {
      continue;
    }
    receipts.push({
      mediaUrls: [...new Set(mediaUrls)],
      sha256: receipt.sha256.trim().toLowerCase(),
    });
  }
  return receipts;
}

function extractInternalSourceReplyPayload(
  details: unknown,
): MessagingToolSourceReplyPayload | undefined {
  if (!isRecord(details) || details.sourceReplySink !== "internal-ui") {
    return undefined;
  }
  const rawPayload = details.sourceReply;
  if (!isRecord(rawPayload)) {
    return undefined;
  }
  const text = readFirstString(rawPayload, ["text", "message"]);
  const mediaUrls = collectMessagingMediaUrlsFromRecord(rawPayload);
  const mediaUrl =
    typeof rawPayload.mediaUrl === "string" && rawPayload.mediaUrl.trim()
      ? rawPayload.mediaUrl.trim()
      : mediaUrls[0];
  const payload: MessagingToolSourceReplyPayload = {
    ...(text ? { text } : {}),
    ...(mediaUrl ? { mediaUrl } : {}),
    ...(mediaUrls.length > 0 ? { mediaUrls } : {}),
    ...(rawPayload.audioAsVoice === true ? { audioAsVoice: true } : {}),
    ...(isRecord(rawPayload.presentation)
      ? { presentation: rawPayload.presentation as never }
      : {}),
    ...(isRecord(rawPayload.interactive) ? { interactive: rawPayload.interactive as never } : {}),
    ...(isRecord(rawPayload.channelData) ? { channelData: rawPayload.channelData } : {}),
    ...(typeof details.idempotencyKey === "string" && details.idempotencyKey.trim()
      ? { idempotencyKey: details.idempotencyKey.trim() }
      : {}),
  };
  return text || mediaUrls.length > 0 || payload.presentation || payload.interactive
    ? payload
    : undefined;
}

function readPositiveInteger(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  return Math.floor(value);
}

function isCodexToolResultError(result: AgentToolResult<unknown>): boolean {
  if (isToolResultError(result)) {
    return true;
  }
  const details = result.details;
  if (!isRecord(details)) {
    return false;
  }
  if (details.ok === true || details.success === true) {
    return false;
  }
  if (details.timedOut === true) {
    return true;
  }
  if (typeof details.exitCode === "number" && details.exitCode !== 0) {
    return true;
  }
  if (typeof details.status !== "string") {
    return false;
  }
  const status = details.status.trim().toLowerCase();
  return (
    status !== "" &&
    status !== "0" &&
    status !== "ok" &&
    status !== "success" &&
    status !== "completed" &&
    status !== "recorded" &&
    status !== "pending" &&
    status !== "started" &&
    status !== "running" &&
    status !== "yielded"
  );
}

function isToolResultYield(result: AgentToolResult<unknown>): boolean {
  const details = result.details;
  if (!isRecord(details) || typeof details.status !== "string") {
    return false;
  }
  return details.status.trim().toLowerCase() === "yielded";
}

function isAsyncStartedToolResult(result: AgentToolResult<unknown>): boolean {
  const details = result.details;
  return isRecord(details) && details.async === true && details.status === "started";
}

function inferToolResultDiagnosticTerminalType(
  result: AgentToolResult<unknown>,
  isError: boolean,
): CodexDynamicToolDiagnosticTerminalType {
  const details = result.details;
  if (isRecord(details) && typeof details.status === "string") {
    const status = details.status.trim().toLowerCase();
    if (status === "blocked") {
      return "blocked";
    }
  }
  return isError ? "error" : "completed";
}

function withDiagnosticTerminalType<T extends CodexDynamicToolCallResponse>(
  response: T,
  terminalType: CodexDynamicToolDiagnosticTerminalType,
): T {
  Object.defineProperty(response, "diagnosticTerminalType", {
    configurable: true,
    enumerable: false,
    value: terminalType,
  });
  return response;
}

function withSideEffectEvidence<T extends CodexDynamicToolCallResponse>(
  response: T,
  sideEffectEvidence: boolean,
): T {
  if (!sideEffectEvidence) {
    return response;
  }
  Object.defineProperty(response, "sideEffectEvidence", {
    configurable: true,
    enumerable: false,
    value: true,
  });
  return response;
}

function withDynamicToolTermination<T extends CodexDynamicToolCallResponse>(
  response: T,
  terminate: boolean,
): T {
  if (!terminate) {
    return response;
  }
  Object.defineProperty(response, "terminate", {
    configurable: true,
    enumerable: false,
    value: true,
  });
  return response;
}

function withDynamicToolAsyncStarted<T extends CodexDynamicToolCallResponse>(
  response: T,
  asyncStarted: boolean,
): T {
  if (!asyncStarted) {
    return response;
  }
  Object.defineProperty(response, "asyncStarted", {
    configurable: true,
    enumerable: false,
    value: true,
  });
  return response;
}

function normalizeToolResultMaxChars(maxChars: number): number {
  return typeof maxChars === "number" && Number.isFinite(maxChars) && maxChars > 0
    ? Math.floor(maxChars)
    : DEFAULT_CODEX_DYNAMIC_TOOL_RESULT_MAX_CHARS;
}

function convertToolContents(
  content: Array<TextContent | ImageContent>,
  toolResultMaxChars = DEFAULT_CODEX_DYNAMIC_TOOL_RESULT_MAX_CHARS,
): CodexDynamicToolCallOutputContentItem[] {
  const maxChars = normalizeToolResultMaxChars(toolResultMaxChars);
  const totalTextChars = content.reduce(
    (total, item) => total + (item.type === "text" ? item.text.length : 0),
    0,
  );
  if (totalTextChars <= maxChars) {
    return content.flatMap(convertToolContent);
  }

  const noticeText = `...(OpenClaw truncated dynamic tool result: original ${totalTextChars} chars, showing ${maxChars}; rerun with narrower args.)`;
  const notice = `\n${noticeText}`;
  const textBudget = Math.max(0, maxChars - notice.length);
  let remainingTextBudget = textBudget;
  let appendedNotice = false;
  const output: CodexDynamicToolCallOutputContentItem[] = [];

  for (const item of content) {
    if (item.type !== "text") {
      output.push(...convertToolContent(item));
      continue;
    }
    if (appendedNotice) {
      continue;
    }
    if (notice.length >= maxChars) {
      output.push({ type: "inputText", text: noticeText.slice(0, maxChars) });
      appendedNotice = true;
      continue;
    }
    const sliceLength = Math.min(item.text.length, remainingTextBudget);
    remainingTextBudget -= sliceLength;
    const shouldAppendNotice = remainingTextBudget <= 0;
    const text = item.text.slice(0, sliceLength);
    if (shouldAppendNotice) {
      output.push({ type: "inputText", text: `${text.trimEnd()}${notice}`.slice(0, maxChars) });
      appendedNotice = true;
    } else if (text.length > 0) {
      output.push({ type: "inputText", text });
    }
  }

  if (!appendedNotice) {
    output.push({ type: "inputText", text: noticeText.slice(0, maxChars) });
  }
  return output;
}

function convertToolContent(
  content: TextContent | ImageContent,
): CodexDynamicToolCallOutputContentItem[] {
  if (content.type === "text") {
    return [{ type: "inputText", text: content.text }];
  }
  const imageUrl = sanitizeInlineImageDataUrl(`data:${content.mimeType};base64,${content.data}`);
  if (!imageUrl) {
    return [{ type: "inputText", text: invalidInlineImageText("codex dynamic tool") }];
  }
  return [
    {
      type: "inputImage",
      imageUrl,
    },
  ];
}

function jsonObjectToRecord(value: JsonValue | undefined): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  return value as Record<string, unknown>;
}

function readFirstString(record: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
    if (typeof value === "number" && Number.isFinite(value)) {
      return String(value);
    }
  }
  return undefined;
}

function isCronAddAction(args: Record<string, unknown>): boolean {
  const action = args.action;
  return typeof action === "string" && action.trim().toLowerCase() === "add";
}
