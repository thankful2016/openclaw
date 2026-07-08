// Message-action runner normalizes tool params, resolves channel/target/media,
// applies policies, and dispatches send/poll/plugin actions.
import { createHash } from "node:crypto";
import { MAX_DOCUMENT_BYTES } from "@openclaw/media-core/constants";
import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { resolveSendableOutboundReplyParts } from "openclaw/plugin-sdk/reply-payload";
import { stripPlainTextToolCallBlocks } from "../../../packages/tool-call-repair/src/index.js";
import { resolveSessionAgentId } from "../../agents/agent-scope.js";
import type { AgentToolResult } from "../../agents/runtime/index.js";
import {
  readPositiveIntegerParam,
  readStringArrayParam,
  readStringParam,
} from "../../agents/tools/common.js";
import type { SourceReplyDeliveryMode } from "../../auto-reply/get-reply-options.types.js";
import type { ReplyPayload } from "../../auto-reply/reply-payload.js";
import { normalizeChatType, type ChatType } from "../../channels/chat-type.js";
import type { InboundEventKind } from "../../channels/inbound-event/kind.js";
import { getChannelPlugin } from "../../channels/plugins/index.js";
import { dispatchChannelMessageAction } from "../../channels/plugins/message-action-dispatch.js";
import type {
  ChannelId,
  ChannelMessageActionName,
  ChannelThreadingToolContext,
} from "../../channels/plugins/types.public.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  hasInteractiveReplyBlocks,
  hasMessagePresentationBlocks,
  hasReplyPayloadContent,
  normalizeInteractiveReply,
  normalizeMessagePresentation,
  type ReplyPayloadDelivery,
} from "../../interactive/payload.js";
import {
  resolveChannelAccountMediaMaxMb,
  resolveConfiguredMediaMaxBytes,
} from "../../media/configured-max-bytes.js";
import {
  buildOutboundMediaLoadOptions,
  type OutboundMediaAccess,
} from "../../media/load-options.js";
import { resolveLocalMediaPath } from "../../media/local-media-path.js";
import { getAgentScopedMediaLocalRoots } from "../../media/local-roots.js";
import { resolveAgentScopedOutboundMediaAccess } from "../../media/read-capability.js";
import { loadWebMedia } from "../../media/web-media.js";
import { extractToolPayload } from "../../plugin-sdk/tool-payload.js";
import { hasPollCreationParams } from "../../poll-params.js";
import { resolvePollMaxSelections } from "../../polls.js";
import { resolveFirstBoundAccountId } from "../../routing/bound-account-read.js";
import { stripUnsupportedCitationControlMarkers } from "../../shared/text/citation-control-markers.js";
import { stripFormattedReasoningMessage } from "../../shared/text/formatted-reasoning-message.js";
import { parseInlineDirectives } from "../../utils/directive-tags.js";
import {
  INTERNAL_MESSAGE_CHANNEL,
  type GatewayClientMode,
  type GatewayClientName,
} from "../../utils/message-channel.js";
import { formatErrorMessage } from "../errors.js";
import { throwIfAborted } from "./abort.js";
import { resolveOutboundChannelPlugin } from "./channel-resolution.js";
import {
  listConfiguredMessageChannels,
  resolveMessageChannelSelection,
} from "./channel-selection.js";
import type { OutboundSendDeps } from "./deliver.js";
import {
  deleteDeliveryQueueMediaBuffer,
  saveDeliveryQueueMediaBuffer,
} from "./delivery-queue-media.js";
import { shouldUseInternalSourceReplySink } from "./internal-source-reply.js";
import { normalizeMessageActionInput } from "./message-action-normalization.js";
import {
  collectActionMediaSourceHints,
  hydrateAttachmentParamsForAction,
  normalizeSandboxMediaList,
  normalizeSandboxMediaParams,
  parseInteractiveParam,
  parseJsonMessageParam,
  readBooleanParam,
  resolveAttachmentMediaPolicy,
  resolveExtraActionMediaSourceParamKeys,
} from "./message-action-params.js";
import {
  prepareOutboundMirrorRoute,
  resolveAndApplyOutboundReplyToId,
  resolveAndApplyOutboundThreadId,
} from "./message-action-threading.js";
import { maybeApplyTtsToMessageActionSendPayload } from "./message-action-tts.js";
import { resolveOutboundMessageGatewayOptions } from "./message-gateway-options.js";
import type { MessagePollResult, MessageSendResult } from "./message.js";
import {
  applyCrossContextDecoration,
  buildCrossContextDecoration,
  type CrossContextDecoration,
  enforceCrossContextPolicy,
  enforceMessageActionAllowlist,
  resolveEffectiveMessageToolsConfig,
  shouldApplyCrossContextMarker,
} from "./outbound-policy.js";
import { executePollAction, executeSendAction } from "./outbound-send-service.js";
import { ensureOutboundSessionEntry, resolveOutboundSessionRoute } from "./outbound-session.js";
import { normalizeTargetForProvider } from "./target-normalization.js";
import { resolveChannelTarget, type ResolvedMessagingTarget } from "./target-resolver.js";

const MESSAGE_TOOL_QUEUED_MEDIA_RECEIPT_REGISTRY = Symbol.for(
  "openclaw.message-tool.queued-media-receipt-registry.v1",
);

function attachQueuedMessageMediaReceipts(
  error: unknown,
  receipts: Array<{ mediaUrls: string[]; sha256: string }>,
): void {
  if (
    receipts.length === 0 ||
    (typeof error !== "object" && typeof error !== "function") ||
    error === null
  ) {
    return;
  }
  const existing = Reflect.get(globalThis, MESSAGE_TOOL_QUEUED_MEDIA_RECEIPT_REGISTRY);
  const registry =
    existing instanceof WeakMap
      ? (existing as WeakMap<object, Array<{ mediaUrls: string[]; sha256: string }>>)
      : new WeakMap<object, Array<{ mediaUrls: string[]; sha256: string }>>();
  if (!(existing instanceof WeakMap)) {
    Reflect.set(globalThis, MESSAGE_TOOL_QUEUED_MEDIA_RECEIPT_REGISTRY, registry);
  }
  registry.set(
    error,
    receipts.map((receipt) => ({ ...receipt, mediaUrls: [...receipt.mediaUrls] })),
  );
}

export type MessageActionRunnerGateway = {
  url?: string;
  token?: string;
  timeoutMs?: number;
  clientName: GatewayClientName;
  clientDisplayName?: string;
  mode: GatewayClientMode;
};

let messageActionGatewayRuntimePromise: Promise<
  typeof import("./message.gateway.runtime.js")
> | null = null;

function loadMessageActionGatewayRuntime() {
  // Gateway runtime is only needed for remote message action dispatch or
  // idempotency keys; keep normal in-process actions import-light.
  messageActionGatewayRuntimePromise ??= import("./message.gateway.runtime.js");
  return messageActionGatewayRuntimePromise;
}

export type RunMessageActionParams = {
  cfg: OpenClawConfig;
  action: ChannelMessageActionName;
  params: Record<string, unknown>;
  defaultAccountId?: string;
  requesterAccountId?: string | null;
  requesterSenderId?: string | null;
  requesterSenderName?: string | null;
  requesterSenderUsername?: string | null;
  requesterSenderE164?: string | null;
  senderIsOwner?: boolean;
  sessionId?: string;
  toolContext?: ChannelThreadingToolContext;
  gateway?: MessageActionRunnerGateway;
  deps?: OutboundSendDeps;
  sessionKey?: string;
  agentId?: string;
  sandboxRoot?: string;
  dryRun?: boolean;
  sourceReplyDeliveryMode?: SourceReplyDeliveryMode;
  inboundEventKind?: InboundEventKind;
  inboundAudio?: boolean;
  abortSignal?: AbortSignal;
};

export type MessageActionRunResult =
  | {
      kind: "send";
      channel: ChannelId;
      action: "send";
      to: string;
      handledBy: "plugin" | "core" | "internal-source";
      payload: unknown;
      toolResult?: AgentToolResult<unknown>;
      sendResult?: MessageSendResult;
      mediaReceipts?: Array<{ mediaUrls: string[]; sha256: string }>;
      queuedMediaReceipts?: Array<{ mediaUrls: string[]; sha256: string }>;
      dryRun: boolean;
    }
  | {
      kind: "broadcast";
      channel: ChannelId;
      action: "broadcast";
      handledBy: "core" | "dry-run";
      payload: {
        results: Array<{
          channel: ChannelId;
          to: string;
          ok: boolean;
          error?: string;
          sentBeforeError?: true;
          payload?: unknown;
          result?: MessageSendResult;
        }>;
      };
      dryRun: boolean;
    }
  | {
      kind: "poll";
      channel: ChannelId;
      action: "poll";
      to: string;
      handledBy: "plugin" | "core";
      payload: unknown;
      toolResult?: AgentToolResult<unknown>;
      pollResult?: MessagePollResult;
      dryRun: boolean;
    }
  | {
      kind: "action";
      channel: ChannelId;
      action: Exclude<ChannelMessageActionName, "send" | "poll">;
      handledBy: "plugin" | "dry-run";
      payload: unknown;
      toolResult?: AgentToolResult<unknown>;
      dryRun: boolean;
    };

export function getToolResult(
  result: MessageActionRunResult,
): AgentToolResult<unknown> | undefined {
  return "toolResult" in result ? result.toolResult : undefined;
}

function resolveGatewayActionOptions(gateway?: MessageActionRunnerGateway) {
  return resolveOutboundMessageGatewayOptions(gateway);
}

async function callGatewayMessageAction<T>(params: {
  gateway?: MessageActionRunnerGateway;
  actionParams: Record<string, unknown>;
}): Promise<T> {
  const { callGatewayLeastPrivilege } = await loadMessageActionGatewayRuntime();
  const gateway = resolveGatewayActionOptions(params.gateway);
  return await callGatewayLeastPrivilege<T>({
    url: gateway.url,
    token: gateway.token,
    method: "message.action",
    params: params.actionParams,
    timeoutMs: gateway.timeoutMs,
    clientName: gateway.clientName,
    clientDisplayName: gateway.clientDisplayName,
    mode: gateway.mode,
  });
}

async function resolveGatewayActionIdempotencyKey(idempotencyKey?: string): Promise<string> {
  if (idempotencyKey) {
    return idempotencyKey;
  }
  const { randomIdempotencyKey } = await loadMessageActionGatewayRuntime();
  return randomIdempotencyKey();
}
function applyCrossContextMessageDecoration({
  params,
  message,
  decoration,
  preferPresentation,
}: {
  params: Record<string, unknown>;
  message: string;
  decoration: CrossContextDecoration;
  preferPresentation: boolean;
}): string {
  const applied = applyCrossContextDecoration({
    message,
    decoration,
    preferPresentation,
  });
  params.message = applied.message;
  if (applied.presentation) {
    const existing = normalizeMessagePresentation(params.presentation);
    params.presentation = existing
      ? {
          ...existing,
          blocks: [...applied.presentation.blocks, ...existing.blocks],
        }
      : applied.presentation;
  }
  return applied.message;
}

async function maybeApplyCrossContextMarker(params: {
  cfg: OpenClawConfig;
  channel: ChannelId;
  action: ChannelMessageActionName;
  target: string;
  toolContext?: ChannelThreadingToolContext;
  accountId?: string | null;
  agentId?: string | null;
  args: Record<string, unknown>;
  message: string;
  preferPresentation: boolean;
}): Promise<string> {
  if (!shouldApplyCrossContextMarker(params.action) || !params.toolContext) {
    return params.message;
  }
  const decoration = await buildCrossContextDecoration({
    cfg: params.cfg,
    channel: params.channel,
    target: params.target,
    toolContext: params.toolContext,
    accountId: params.accountId ?? undefined,
    agentId: params.agentId ?? undefined,
  });
  if (!decoration) {
    return params.message;
  }
  return applyCrossContextMessageDecoration({
    params: params.args,
    message: params.message,
    decoration,
    preferPresentation: params.preferPresentation,
  });
}

async function resolveChannel(
  cfg: OpenClawConfig,
  params: Record<string, unknown>,
  toolContext?: { currentChannelProvider?: string },
) {
  const selection = await resolveMessageChannelSelection({
    cfg,
    channel: readStringParam(params, "channel"),
    fallbackChannel: toolContext?.currentChannelProvider,
  });
  if (selection.source === "tool-context-fallback") {
    params.channel = selection.channel;
  }
  return selection.channel;
}

function addCandidateAndUnprefixedAlias(candidates: Set<string>, value?: string | null) {
  const normalized = normalizeOptionalString(value);
  if (!normalized) {
    return;
  }
  candidates.add(normalized);
  const unprefixed = normalized.replace(/^(channel|group|user):/i, "").trim();
  if (unprefixed && unprefixed !== normalized) {
    candidates.add(unprefixed);
  }
}

function normalizeTargetForAccountBinding(channel: ChannelId, target: string): string | undefined {
  try {
    return normalizeTargetForProvider(channel, target);
  } catch {
    return undefined;
  }
}

function inferPeerKindForAccountBinding(channel: ChannelId, target: string): ChatType | undefined {
  const inferred = normalizeChatType(
    getChannelPlugin(channel)?.messaging?.inferTargetChatType?.({ to: target }),
  );
  if (inferred) {
    return inferred;
  }
  const normalized = normalizeTargetForAccountBinding(channel, target);
  const candidates = [target, normalized].filter((value): value is string => Boolean(value));
  if (candidates.some((value) => /^user:/i.test(value))) {
    return "direct";
  }
  if (candidates.some((value) => /^(channel|group):/i.test(value))) {
    return "channel";
  }
  return undefined;
}

function resolveTargetBoundAccountId(params: {
  cfg: OpenClawConfig;
  channel: ChannelId;
  args: Record<string, unknown>;
  agentId?: string;
}): string | undefined {
  if (!params.agentId) {
    return undefined;
  }
  const target =
    normalizeOptionalString(params.args.to) ?? normalizeOptionalString(params.args.channelId) ?? "";
  if (!target) {
    return resolveFirstBoundAccountId({
      cfg: params.cfg,
      channelId: params.channel,
      agentId: params.agentId,
    });
  }

  const candidates = new Set<string>();
  addCandidateAndUnprefixedAlias(candidates, target);
  addCandidateAndUnprefixedAlias(
    candidates,
    normalizeTargetForAccountBinding(params.channel, target),
  );
  const [peerId, ...exactPeerIdAliases] = Array.from(candidates);
  return resolveFirstBoundAccountId({
    cfg: params.cfg,
    channelId: params.channel,
    agentId: params.agentId,
    peerId,
    exactPeerIdAliases,
    peerKind: inferPeerKindForAccountBinding(params.channel, target),
  });
}

async function resolveActionTarget(params: {
  cfg: OpenClawConfig;
  channel: ChannelId;
  action: ChannelMessageActionName;
  args: Record<string, unknown>;
  accountId?: string | null;
}): Promise<ResolvedMessagingTarget | undefined> {
  let resolvedTarget: ResolvedMessagingTarget | undefined;
  const toRaw = normalizeOptionalString(params.args.to) ?? "";
  if (toRaw) {
    const resolved = await resolveResolvedTargetOrThrow({
      cfg: params.cfg,
      channel: params.channel,
      input: toRaw,
      accountId: params.accountId ?? undefined,
    });
    params.args.to = resolved.to;
    resolvedTarget = resolved;
  }
  const channelIdRaw = normalizeOptionalString(params.args.channelId) ?? "";
  if (channelIdRaw) {
    const resolved = await resolveResolvedTargetOrThrow({
      cfg: params.cfg,
      channel: params.channel,
      input: channelIdRaw,
      accountId: params.accountId ?? undefined,
      preferredKind: "group",
      validateResolvedTarget: (target) =>
        target.kind === "user"
          ? `Channel id "${channelIdRaw}" resolved to a user target.`
          : undefined,
    });
    params.args.channelId = sanitizeGroupTargetId(resolved.to);
  }
  return resolvedTarget;
}

function sanitizeGroupTargetId(target: string): string {
  return target.replace(/^(channel|group):/i, "");
}

async function resolveResolvedTargetOrThrow(params: {
  cfg: OpenClawConfig;
  channel: ChannelId;
  input: string;
  accountId?: string;
  preferredKind?: "group" | "user" | "channel";
  validateResolvedTarget?: (target: ResolvedMessagingTarget) => string | undefined;
}): Promise<ResolvedMessagingTarget> {
  const resolved = await resolveChannelTarget({
    cfg: params.cfg,
    channel: params.channel,
    input: params.input,
    accountId: params.accountId,
    preferredKind: params.preferredKind,
  });
  if (!resolved.ok) {
    throw resolved.error;
  }
  const validationError = params.validateResolvedTarget?.(resolved.target);
  if (validationError) {
    throw new Error(validationError);
  }
  return resolved.target;
}

type ResolvedActionContext = {
  cfg: OpenClawConfig;
  params: Record<string, unknown>;
  channel: ChannelId;
  mediaAccess: OutboundMediaAccess;
  extraActionMediaSourceParamKeys?: readonly string[];
  accountId?: string | null;
  dryRun: boolean;
  gateway?: MessageActionRunnerGateway;
  input: RunMessageActionParams;
  agentId?: string;
  resolvedTarget?: ResolvedMessagingTarget;
  abortSignal?: AbortSignal;
  bufferOnlyInput?: boolean;
};

type SendPayloadParts = {
  message: string;
  payload: ReplyPayload;
  mediaUrl?: string;
  mediaUrls?: string[];
  asVoice: boolean;
  gifPlayback: boolean;
  forceDocument: boolean;
  bestEffort?: boolean;
  silent?: boolean;
};

function updateSendPayloadPartsFromReplyPayload(
  parts: SendPayloadParts,
  payload: ReplyPayload,
): SendPayloadParts {
  const sendable = resolveSendableOutboundReplyParts(payload);
  const mediaUrls = sendable.mediaUrls.length > 0 ? sendable.mediaUrls : undefined;
  return {
    ...parts,
    message: payload.text ?? "",
    payload,
    mediaUrl: mediaUrls?.[0],
    mediaUrls,
    asVoice: payload.audioAsVoice === true,
  };
}

function applySendPayloadPartsToActionParams(
  actionParams: Record<string, unknown>,
  parts: SendPayloadParts,
) {
  actionParams.message = parts.message;
  actionParams.media = parts.mediaUrl;
  actionParams.mediaUrl = parts.mediaUrl;
  actionParams.mediaUrls = parts.mediaUrls;
  actionParams.asVoice = parts.asVoice || undefined;
  actionParams.audioAsVoice = parts.asVoice || undefined;
}

function collectMessageAttachmentMediaHints(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const mediaUrls: string[] = [];
  const seen = new Set<string>();
  const pushMedia = (entry: unknown) => {
    const normalized = normalizeOptionalString(entry);
    if (!normalized || seen.has(normalized)) {
      return;
    }
    seen.add(normalized);
    mediaUrls.push(normalized);
  };
  for (const attachment of value) {
    if (!attachment || typeof attachment !== "object" || Array.isArray(attachment)) {
      continue;
    }
    const record = attachment as Record<string, unknown>;
    pushMedia(record.media);
    pushMedia(record.mediaUrl);
    pushMedia(record.path);
    pushMedia(record.filePath);
    pushMedia(record.fileUrl);
    pushMedia(record.url);
  }
  return mediaUrls;
}

function hasExplicitTargetParam(params: Record<string, unknown>): boolean {
  for (const key of ["target", "to", "channelId"]) {
    if (normalizeOptionalString(params[key])) {
      return true;
    }
  }
  return (
    Array.isArray(params.targets) && params.targets.some((value) => normalizeOptionalString(value))
  );
}

function isCurrentSourceTargetParam(
  input: RunMessageActionParams,
  params: Record<string, unknown>,
): boolean {
  const currentChannelId = normalizeOptionalString(input.toolContext?.currentChannelId);
  const currentMessagingTarget = normalizeOptionalString(input.toolContext?.currentMessagingTarget);
  if (!currentChannelId && !currentMessagingTarget) {
    return false;
  }
  const currentChannelProvider = normalizeOptionalLowercaseString(
    input.toolContext?.currentChannelProvider,
  );
  const explicitChannel = normalizeOptionalLowercaseString(params.channel);
  if (explicitChannel && currentChannelProvider && explicitChannel !== currentChannelProvider) {
    return false;
  }

  const explicitTarget =
    normalizeOptionalString(params.target) ??
    normalizeOptionalString(params.to) ??
    normalizeOptionalString(params.channelId);
  if (!explicitTarget) {
    return false;
  }

  const provider = explicitChannel ?? currentChannelProvider;
  const currentCandidates = new Set<string>();
  for (const currentTarget of [currentMessagingTarget, currentChannelId]) {
    if (!currentTarget) {
      continue;
    }
    addCandidateAndUnprefixedAlias(currentCandidates, currentTarget);
    if (provider) {
      addCandidateAndUnprefixedAlias(
        currentCandidates,
        normalizeTargetForAccountBinding(provider, currentTarget),
      );
    }
  }

  const explicitCandidates = new Set<string>();
  addCandidateAndUnprefixedAlias(explicitCandidates, explicitTarget);
  if (provider) {
    addCandidateAndUnprefixedAlias(
      explicitCandidates,
      normalizeTargetForAccountBinding(provider, explicitTarget),
    );
  }
  return Array.from(explicitCandidates).some((candidate) => currentCandidates.has(candidate));
}

function hasExplicitNonCurrentChannelParam(
  input: RunMessageActionParams,
  params: Record<string, unknown>,
): boolean {
  const explicitChannel = normalizeOptionalLowercaseString(params.channel);
  if (!explicitChannel) {
    return false;
  }
  const currentChannelProvider = normalizeOptionalLowercaseString(
    input.toolContext?.currentChannelProvider,
  );
  return !currentChannelProvider || explicitChannel !== currentChannelProvider;
}

function applyImplicitSourceReplySendPolicy(
  input: RunMessageActionParams,
  params: Record<string, unknown>,
) {
  if (input.action !== "send" || input.sourceReplyDeliveryMode !== "message_tool_only") {
    return;
  }
  if (hasExplicitNonCurrentChannelParam(input, params)) {
    return;
  }
  if (hasExplicitTargetParam(params) && !isCurrentSourceTargetParam(input, params)) {
    return;
  }
  params.bestEffort = true;
}

async function runGatewayPluginMessageActionOrNull(params: {
  cfg: OpenClawConfig;
  params: Record<string, unknown>;
  channel: ChannelId;
  action: ChannelMessageActionName;
  accountId?: string | null;
  dryRun: boolean;
  gateway?: MessageActionRunnerGateway;
  input: RunMessageActionParams;
  agentId?: string;
  result: (payload: unknown) => MessageActionRunResult;
}): Promise<MessageActionRunResult | null> {
  if (params.dryRun || !params.gateway) {
    return null;
  }
  const plugin = resolveOutboundChannelPlugin({ channel: params.channel, cfg: params.cfg });
  if (!plugin?.actions?.handleAction) {
    return null;
  }
  const executionMode = plugin.actions.resolveExecutionMode?.({ action: params.action }) ?? "local";
  if (executionMode !== "gateway") {
    return null;
  }
  const payload = await callGatewayMessageAction<unknown>({
    gateway: params.gateway,
    actionParams: {
      channel: params.channel,
      action: params.action,
      params: params.params,
      accountId: params.accountId ?? undefined,
      requesterAccountId: params.input.requesterAccountId ?? undefined,
      requesterSenderId: params.input.requesterSenderId ?? undefined,
      senderIsOwner: params.input.senderIsOwner,
      sessionKey: params.input.sessionKey,
      sessionId: params.input.sessionId,
      inboundTurnKind: params.input.inboundEventKind,
      agentId: params.agentId,
      toolContext: params.input.toolContext,
      idempotencyKey: await resolveGatewayActionIdempotencyKey(
        normalizeOptionalString(params.params.idempotencyKey),
      ),
    },
  });
  return params.result(payload);
}

function resolveGateway(input: RunMessageActionParams): MessageActionRunnerGateway | undefined {
  if (!input.gateway) {
    return undefined;
  }
  return {
    url: input.gateway.url,
    token: input.gateway.token,
    timeoutMs: input.gateway.timeoutMs,
    clientName: input.gateway.clientName,
    clientDisplayName: input.gateway.clientDisplayName,
    mode: input.gateway.mode,
  };
}

async function handleBroadcastAction(
  input: RunMessageActionParams,
  params: Record<string, unknown>,
): Promise<MessageActionRunResult> {
  throwIfAborted(input.abortSignal);
  const broadcastEnabled =
    resolveEffectiveMessageToolsConfig({ cfg: input.cfg, agentId: input.agentId })?.broadcast
      ?.enabled !== false;
  if (!broadcastEnabled) {
    throw new Error("Broadcast is disabled. Set tools.message.broadcast.enabled to true.");
  }
  const rawTargets = readStringArrayParam(params, "targets", { required: true });
  if (rawTargets.length === 0) {
    throw new Error("Broadcast requires at least one target in --targets.");
  }
  const channelHint = readStringParam(params, "channel");
  const targetChannels =
    channelHint && normalizeOptionalLowercaseString(channelHint) !== "all"
      ? [await resolveChannel(input.cfg, { channel: channelHint }, input.toolContext)]
      : await (async () => {
          const configured = await listConfiguredMessageChannels(input.cfg);
          if (configured.length === 0) {
            throw new Error("Broadcast requires at least one configured channel.");
          }
          return configured;
        })();
  const results: Array<{
    channel: ChannelId;
    to: string;
    ok: boolean;
    error?: string;
    sentBeforeError?: true;
    payload?: unknown;
    result?: MessageSendResult;
  }> = [];
  const isAbortError = (err: unknown): boolean => err instanceof Error && err.name === "AbortError";
  for (const targetChannel of targetChannels) {
    throwIfAborted(input.abortSignal);
    for (const target of rawTargets) {
      throwIfAborted(input.abortSignal);
      try {
        const resolved = await resolveResolvedTargetOrThrow({
          cfg: input.cfg,
          channel: targetChannel,
          input: target,
        });
        const sendResult = await runMessageAction({
          ...input,
          action: "send",
          params: {
            ...params,
            channel: targetChannel,
            target: resolved.to,
          },
        });
        results.push({
          channel: targetChannel,
          to: resolved.to,
          ok: true,
          payload: sendResult.kind === "send" ? sendResult.payload : undefined,
          result: sendResult.kind === "send" ? sendResult.sendResult : undefined,
        });
      } catch (err) {
        if (isAbortError(err)) {
          throw err;
        }
        results.push({
          channel: targetChannel,
          to: target,
          ok: false,
          error: formatErrorMessage(err),
          ...(err &&
          typeof err === "object" &&
          (err as { sentBeforeError?: unknown }).sentBeforeError === true
            ? { sentBeforeError: true as const }
            : {}),
        });
      }
    }
  }
  return {
    kind: "broadcast",
    channel: targetChannels[0] ?? normalizeOptionalLowercaseString(channelHint) ?? "unknown",
    action: "broadcast",
    handledBy: input.dryRun ? "dry-run" : "core",
    payload: { results },
    dryRun: Boolean(input.dryRun),
  };
}

async function handleInternalSourceReplySendAction(
  input: RunMessageActionParams,
  params: Record<string, unknown>,
): Promise<MessageActionRunResult> {
  throwIfAborted(input.abortSignal);
  const dryRun = Boolean(input.dryRun ?? readBooleanParam(params, "dryRun"));
  const sourceReply = await buildSendPayloadParts({
    cfg: input.cfg,
    actionParams: params,
    input,
    agentId:
      input.agentId ??
      (input.sessionKey
        ? resolveSessionAgentId({ sessionKey: input.sessionKey, config: input.cfg })
        : undefined),
  });
  const payload = {
    status: "ok",
    deliveryStatus: dryRun ? "dry_run" : "sent",
    channel: INTERNAL_MESSAGE_CHANNEL,
    target: "current-run",
    sourceReplyDeliveryMode: input.sourceReplyDeliveryMode,
    ...(dryRun ? {} : { sourceReplySink: "internal-ui" as const }),
    sourceReply: sourceReply.payload,
    ...(sourceReply.message ? { message: sourceReply.message } : {}),
    ...(sourceReply.mediaUrl ? { mediaUrl: sourceReply.mediaUrl } : {}),
    ...(sourceReply.mediaUrls?.length ? { mediaUrls: sourceReply.mediaUrls } : {}),
    dryRun,
  };
  return {
    kind: "send",
    channel: INTERNAL_MESSAGE_CHANNEL,
    action: "send",
    to: "current-run",
    handledBy: "internal-source",
    payload,
    toolResult: buildInternalSourceReplyToolResult(payload),
    dryRun,
  };
}

function buildInternalSourceReplyToolResult(payload: {
  status: string;
  deliveryStatus: string;
  channel: ChannelId;
  target: string;
  sourceReplyDeliveryMode?: SourceReplyDeliveryMode;
  sourceReplySink?: "internal-ui";
  sourceReply: ReplyPayload;
  message?: string;
  mediaUrl?: string;
  mediaUrls?: string[];
  dryRun: boolean;
}): AgentToolResult<{
  status: string;
  deliveryStatus: string;
  channel: ChannelId;
  target: string;
  sourceReplyDeliveryMode?: SourceReplyDeliveryMode;
  sourceReplySink?: "internal-ui";
  sourceReply: ReplyPayload;
  message?: string;
  mediaUrl?: string;
  mediaUrls?: string[];
  dryRun: boolean;
}> {
  const action = payload.dryRun ? "Prepared" : "Sent";
  const sink = payload.sourceReplySink ? ` via ${payload.sourceReplySink}` : "";
  return {
    content: [
      {
        type: "text",
        text: `${action} visible reply to the current source conversation${sink}.`,
      },
    ],
    details: {
      status: payload.status,
      deliveryStatus: payload.deliveryStatus,
      channel: payload.channel,
      target: payload.target,
      ...(payload.sourceReplyDeliveryMode
        ? { sourceReplyDeliveryMode: payload.sourceReplyDeliveryMode }
        : {}),
      ...(payload.sourceReplySink ? { sourceReplySink: payload.sourceReplySink } : {}),
      sourceReply: payload.sourceReply,
      ...(payload.message ? { message: payload.message } : {}),
      ...(payload.mediaUrl ? { mediaUrl: payload.mediaUrl } : {}),
      ...(payload.mediaUrls?.length ? { mediaUrls: payload.mediaUrls } : {}),
      dryRun: payload.dryRun,
    },
  };
}

async function buildSendPayloadParts(params: {
  cfg: OpenClawConfig;
  actionParams: Record<string, unknown>;
  input: RunMessageActionParams;
  channel?: ChannelId;
  target?: string;
  accountId?: string | null;
  agentId?: string;
}): Promise<SendPayloadParts> {
  const { actionParams, input } = params;
  if (actionParams.pin === true && actionParams.delivery == null) {
    actionParams.delivery = { pin: { enabled: true } };
  }
  // Models may emit message body under non-canonical aliases.
  if (typeof actionParams.message !== "string" || !actionParams.message.trim()) {
    for (const alias of ["SendMessage", "content", "text"] as const) {
      const value = actionParams[alias];
      if (typeof value === "string" && value.trim()) {
        actionParams.message = stripFormattedReasoningMessage(value);
        console.warn(`[message-tool] normalized alias "${alias}" to "message" for send action`);
        break;
      }
    }
  }
  const mediaHint =
    readStringParam(actionParams, "media", { trim: false }) ??
    readStringParam(actionParams, "mediaUrl", { trim: false }) ??
    readStringParam(actionParams, "path", { trim: false }) ??
    readStringParam(actionParams, "filePath", { trim: false }) ??
    readStringParam(actionParams, "fileUrl", { trim: false }) ??
    readStringParam(actionParams, "image", { trim: false });
  const mediaUrlHints = readStringArrayParam(actionParams, "mediaUrls") ?? [];
  const attachmentMediaHints = collectMessageAttachmentMediaHints(actionParams.attachments);
  const hasMediaHint =
    Boolean(mediaHint) || mediaUrlHints.length > 0 || attachmentMediaHints.length > 0;
  const hasPresentation = hasMessagePresentationBlocks(actionParams.presentation);
  const hasInteractive = hasInteractiveReplyBlocks(actionParams.interactive);
  const caption = readStringParam(actionParams, "caption", { allowEmpty: true }) ?? "";
  let message =
    readStringParam(actionParams, "message", {
      required: !hasMediaHint && !hasPresentation && !hasInteractive,
      allowEmpty: true,
    }) ?? "";
  if (message.includes("\\n")) {
    message = message.replaceAll("\\n", "\n");
  }
  if (!message.trim() && caption.trim()) {
    message = caption;
  }

  const parsed = parseInlineDirectives(message, {
    stripAudioTag: true,
    stripReplyTags: true,
  });
  const mergedMediaUrls: string[] = [];
  const seenMedia = new Set<string>();
  const pushMedia = (value?: string | null) => {
    const trimmed = normalizeOptionalString(value);
    if (!trimmed || seenMedia.has(trimmed)) {
      return;
    }
    seenMedia.add(trimmed);
    mergedMediaUrls.push(trimmed);
  };
  pushMedia(mediaHint);
  for (const mediaUrlHint of mediaUrlHints) {
    pushMedia(mediaUrlHint);
  }
  for (const attachmentMediaHint of attachmentMediaHints) {
    pushMedia(attachmentMediaHint);
  }

  const normalizedMediaUrls = await normalizeSandboxMediaList({
    values: mergedMediaUrls,
    sandboxRoot: input.sandboxRoot,
  });
  mergedMediaUrls.length = 0;
  mergedMediaUrls.push(...normalizedMediaUrls);

  message = stripPlainTextToolCallBlocks(stripUnsupportedCitationControlMarkers(parsed.text));
  actionParams.message = message;
  if (!actionParams.replyTo && parsed.replyToId) {
    actionParams.replyTo = parsed.replyToId;
  }
  if (!actionParams.media) {
    actionParams.media = mergedMediaUrls[0] || undefined;
  }
  actionParams.mediaUrls = mergedMediaUrls.length > 0 ? [...mergedMediaUrls] : undefined;

  if (params.channel && params.target) {
    message = await maybeApplyCrossContextMarker({
      cfg: params.cfg,
      channel: params.channel,
      action: "send",
      target: params.target,
      toolContext: input.toolContext,
      accountId: params.accountId,
      agentId: params.agentId,
      args: actionParams,
      message,
      preferPresentation: true,
    });
  }

  const mediaUrl = readStringParam(actionParams, "media", { trim: false });
  if (
    !hasReplyPayloadContent({
      text: message,
      mediaUrl,
      mediaUrls: mergedMediaUrls,
      presentation: actionParams.presentation,
      interactive: actionParams.interactive,
    })
  ) {
    throw new Error("send requires text or media");
  }
  actionParams.message = message;
  const gifPlayback = readBooleanParam(actionParams, "gifPlayback") ?? false;
  const forceDocument =
    readBooleanParam(actionParams, "forceDocument") ??
    readBooleanParam(actionParams, "asDocument") ??
    false;
  const asVoice =
    readBooleanParam(actionParams, "asVoice") ??
    readBooleanParam(actionParams, "audioAsVoice") ??
    parsed.audioAsVoice;
  const bestEffort = readBooleanParam(actionParams, "bestEffort");
  const silent = readBooleanParam(actionParams, "silent");
  const mirrorMediaUrls =
    mergedMediaUrls.length > 0 ? mergedMediaUrls : mediaUrl ? [mediaUrl] : undefined;
  const rawDelivery = actionParams.delivery;
  const delivery =
    rawDelivery && typeof rawDelivery === "object" && !Array.isArray(rawDelivery)
      ? (rawDelivery as ReplyPayloadDelivery)
      : undefined;
  const rawChannelData = actionParams.channelData;
  const channelData =
    rawChannelData && typeof rawChannelData === "object" && !Array.isArray(rawChannelData)
      ? (rawChannelData as Record<string, unknown>)
      : undefined;
  const presentation = normalizeMessagePresentation(actionParams.presentation);
  const interactive = normalizeInteractiveReply(actionParams.interactive);
  return {
    message,
    payload: {
      text: message,
      ...(mediaUrl ? { mediaUrl } : {}),
      ...(mergedMediaUrls.length ? { mediaUrls: mergedMediaUrls } : {}),
      ...(asVoice ? { audioAsVoice: true } : {}),
      ...(presentation ? { presentation } : {}),
      ...(interactive ? { interactive } : {}),
      ...(delivery ? { delivery } : {}),
      ...(channelData ? { channelData } : {}),
    },
    ...(mediaUrl ? { mediaUrl } : {}),
    ...(mirrorMediaUrls ? { mediaUrls: mirrorMediaUrls } : {}),
    asVoice,
    gifPlayback,
    forceDocument,
    ...(bestEffort !== undefined ? { bestEffort } : {}),
    ...(silent !== undefined ? { silent } : {}),
  };
}

type LocalMediaSnapshot = {
  source: string;
  id: string;
  path: string;
  receipt: { mediaUrls: string[]; sha256: string };
};

async function captureLocalMediaForDelivery(params: {
  sources: string[];
  mediaAccess?: OutboundMediaAccess;
  abortSignal?: AbortSignal;
  maxBytes: number;
  stagedMediaIds: string[];
}): Promise<{
  receipts: Array<{ mediaUrls: string[]; sha256: string }>;
  snapshots: LocalMediaSnapshot[];
}> {
  const receipts: Array<{ mediaUrls: string[]; sha256: string }> = [];
  const snapshots: LocalMediaSnapshot[] = [];
  for (const source of params.sources) {
    const trimmedSource = source.trim();
    const isWorkspaceRelativePath =
      Boolean(params.mediaAccess?.workspaceDir) &&
      trimmedSource.length > 0 &&
      !/^[a-z][a-z0-9+.-]*:/iu.test(trimmedSource);
    if (!resolveLocalMediaPath(trimmedSource) && !isWorkspaceRelativePath) {
      continue;
    }
    if (params.abortSignal?.aborted) {
      break;
    }
    try {
      const media = await loadWebMedia(
        source,
        buildOutboundMediaLoadOptions({
          mediaAccess: params.mediaAccess,
          maxBytes: params.maxBytes,
          optimizeImages: false,
          requestInit: params.abortSignal ? { signal: params.abortSignal } : undefined,
        }),
      );
      const sha256 = createHash("sha256").update(media.buffer).digest("hex");
      const saved = await saveDeliveryQueueMediaBuffer(
        media.buffer,
        media.contentType,
        params.maxBytes,
        media.fileName,
        source,
      );
      params.stagedMediaIds.push(saved.id);
      const receipt = { mediaUrls: [source], sha256 };
      receipts.push(receipt);
      snapshots.push({
        source,
        id: saved.id,
        path: saved.path,
        receipt,
      });
    } catch {
      // Fall back to the original source; without a stable read there is no digest receipt.
    }
  }
  return { receipts, snapshots };
}

function publishLocalMediaSnapshots(params: {
  snapshots: LocalMediaSnapshot[];
  payload: ReplyPayload;
}): {
  payload: ReplyPayload;
  mediaUrls: string[];
  replacements: Map<string, string>;
  stagedMediaIds: string[];
  selectedSnapshots: LocalMediaSnapshot[];
} {
  const payloadMediaUrls = params.payload.mediaUrls?.length
    ? params.payload.mediaUrls
    : params.payload.mediaUrl
      ? [params.payload.mediaUrl]
      : [];
  const snapshotsBySource = new Map<string, LocalMediaSnapshot[]>();
  for (const snapshot of params.snapshots) {
    const entries = snapshotsBySource.get(snapshot.source) ?? [];
    entries.push(snapshot);
    snapshotsBySource.set(snapshot.source, entries);
  }
  const selectedSnapshots: LocalMediaSnapshot[] = [];
  const replacements = new Map<string, string>();
  const stagedMediaIds: string[] = [];
  const mediaUrls = payloadMediaUrls.map((mediaUrl) => {
    const snapshot = snapshotsBySource.get(mediaUrl)?.shift();
    if (!snapshot) {
      return mediaUrl;
    }
    selectedSnapshots.push(snapshot);
    if (!replacements.has(snapshot.source)) {
      replacements.set(snapshot.source, snapshot.path);
    }
    stagedMediaIds.push(snapshot.id);
    snapshot.receipt.mediaUrls.push(snapshot.path);
    return snapshot.path;
  });
  const mediaUrl = params.payload.mediaUrl
    ? (replacements.get(params.payload.mediaUrl) ?? params.payload.mediaUrl)
    : undefined;
  return {
    payload: {
      ...params.payload,
      ...(params.payload.mediaUrl !== undefined ? { mediaUrl } : {}),
      ...(params.payload.mediaUrls !== undefined ? { mediaUrls } : {}),
    },
    mediaUrls,
    replacements,
    stagedMediaIds,
    selectedSnapshots,
  };
}

function rewriteMessageMediaSources(
  params: Record<string, unknown>,
  replacements: ReadonlyMap<string, string>,
): void {
  if (replacements.size === 0) {
    return;
  }
  for (const key of ["media", "mediaUrl", "path", "filePath", "fileUrl", "image"] as const) {
    const value = params[key];
    if (typeof value === "string" && replacements.has(value)) {
      params[key] = replacements.get(value);
    }
  }
  if (Array.isArray(params.mediaUrls)) {
    params.mediaUrls = params.mediaUrls.map((value) =>
      typeof value === "string" ? (replacements.get(value) ?? value) : value,
    );
  }
  if (Array.isArray(params.attachments)) {
    params.attachments = params.attachments.map((attachment) => {
      if (!attachment || typeof attachment !== "object" || Array.isArray(attachment)) {
        return attachment;
      }
      const rewritten = { ...(attachment as Record<string, unknown>) };
      for (const key of ["media", "mediaUrl", "path", "filePath", "fileUrl", "url"] as const) {
        const value = rewritten[key];
        if (typeof value === "string" && replacements.has(value)) {
          rewritten[key] = replacements.get(value);
        }
      }
      return rewritten;
    });
  }
}

function restorePublicMessageMediaSources<T>(
  value: T,
  replacements: ReadonlyMap<string, string>,
  bufferMediaUrl?: string,
): T {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    (replacements.size === 0 && !bufferMediaUrl)
  ) {
    return value;
  }
  const originalsByStagedPath = new Map(
    [...replacements.entries()].map(([original, staged]) => [staged, original]),
  );
  const record = value as Record<string, unknown>;
  const restored = { ...record };
  if (typeof record.mediaUrl === "string") {
    restored.mediaUrl =
      bufferMediaUrl ?? originalsByStagedPath.get(record.mediaUrl) ?? record.mediaUrl;
  }
  if (Array.isArray(record.mediaUrls)) {
    restored.mediaUrls = bufferMediaUrl
      ? [bufferMediaUrl]
      : record.mediaUrls.map((entry) =>
          typeof entry === "string" ? (originalsByStagedPath.get(entry) ?? entry) : entry,
        );
  }
  return restored as T;
}

async function handleSendAction(ctx: ResolvedActionContext): Promise<MessageActionRunResult> {
  const {
    cfg,
    params,
    channel,
    accountId,
    dryRun,
    gateway,
    input,
    agentId,
    resolvedTarget,
    abortSignal,
  } = ctx;
  throwIfAborted(abortSignal);
  const action: ChannelMessageActionName = "send";
  const to = readStringParam(params, "to", { required: true });
  const sourceBuffer = dryRun ? undefined : readStringParam(params, "buffer", { trim: false });
  const bufferOnlyInput = ctx.bufferOnlyInput === true;
  let sendPayload = await buildSendPayloadParts({
    cfg,
    actionParams: params,
    input,
    channel,
    target: to,
    accountId,
    agentId,
  });

  const replyToIsExplicit = Boolean(readStringParam(params, "replyTo"));
  resolveAndApplyOutboundReplyToId(params, {
    channel,
    toolContext: input.toolContext,
    matchesToolContextTarget: getChannelPlugin(channel)?.threading?.matchesToolContextTarget,
  });
  const { resolvedThreadId, outboundRoute } = await prepareOutboundMirrorRoute({
    cfg,
    channel,
    to,
    actionParams: params,
    accountId,
    toolContext: input.toolContext,
    agentId,
    currentSessionKey: input.sessionKey,
    dryRun,
    resolvedTarget,
    resolveAutoThreadId: getChannelPlugin(channel)?.threading?.resolveAutoThreadId,
    resolveReplyTransport: getChannelPlugin(channel)?.threading?.resolveReplyTransport,
    replyToIsExplicit,
    resolveOutboundSessionRoute,
    ensureOutboundSessionEntry,
  });
  const resolvedReplyToId = readStringParam(params, "replyTo");
  throwIfAborted(abortSignal);

  const ttsPayload = await maybeApplyTtsToMessageActionSendPayload({
    payload: sendPayload.payload,
    cfg,
    channel,
    accountId,
    agentId,
    sessionKey: input.sessionKey,
    inboundAudio: input.inboundAudio,
    dryRun,
  });
  if (ttsPayload !== sendPayload.payload) {
    sendPayload = updateSendPayloadPartsFromReplyPayload(sendPayload, ttsPayload);
    applySendPayloadPartsToActionParams(params, sendPayload);
  }
  throwIfAborted(abortSignal);
  const mediaAccess = resolveAgentScopedOutboundMediaAccess({
    cfg,
    agentId,
    mediaSources: collectActionMediaSourceHints(params, ctx.extraActionMediaSourceParamKeys, {
      structuredAttachments: "all",
    }),
    sessionKey: input.sessionKey,
    messageProvider: input.sessionKey ? undefined : channel,
    accountId: input.sessionKey ? (input.requesterAccountId ?? accountId) : accountId,
    requesterSenderId: input.requesterSenderId,
    requesterSenderName: input.requesterSenderName,
    requesterSenderUsername: input.requesterSenderUsername,
    requesterSenderE164: input.requesterSenderE164,
  });

  const confirmedMediaSources = sendPayload.mediaUrls ?? [];
  const channelMediaMaxMb = resolveChannelAccountMediaMaxMb({ cfg, channel, accountId });
  const mediaStagingMaxBytes =
    typeof channelMediaMaxMb === "number" &&
    Number.isFinite(channelMediaMaxMb) &&
    channelMediaMaxMb > 0
      ? Math.floor(channelMediaMaxMb * 1024 * 1024)
      : (resolveConfiguredMediaMaxBytes(cfg) ?? MAX_DOCUMENT_BYTES);
  const mediaReceipts: Array<{ mediaUrls: string[]; sha256: string }> = [];
  const localMediaSnapshots: LocalMediaSnapshot[] = [];
  const stagedMediaIds: string[] = [];
  const queueOwnedMediaIds = new Set<string>();
  const ambiguouslyRetainedMediaIds = new Set<string>();
  let preparedCoreMediaIds: string[] = [];
  let preparedCoreMediaReplacements = new Map<string, string>();
  try {
    if (!dryRun && confirmedMediaSources.length > 0) {
      const captured = await captureLocalMediaForDelivery({
        sources: confirmedMediaSources,
        mediaAccess,
        abortSignal,
        maxBytes: mediaStagingMaxBytes,
        stagedMediaIds,
      });
      localMediaSnapshots.push(...captured.snapshots);
      mediaReceipts.push(...captured.receipts);
    }
    if (sourceBuffer && localMediaSnapshots.length === 0) {
      const dataUrlMatch = /^data:[^;,]+;base64,(.*)$/isu.exec(sourceBuffer.trim());
      const normalizedBase64 = dataUrlMatch?.[1] ?? sourceBuffer;
      const buffer = Buffer.from(normalizedBase64, "base64");
      const source = bufferOnlyInput
        ? "buffer://message-send/attachment"
        : (confirmedMediaSources[0] ?? "buffer://message-send/attachment");
      mediaReceipts.push({
        mediaUrls: [source],
        sha256: createHash("sha256").update(buffer).digest("hex"),
      });
    }
    if (bufferOnlyInput && mediaReceipts.length === 1) {
      const bufferMediaUrl = "buffer://message-send/attachment";
      if (!mediaReceipts[0].mediaUrls.includes(bufferMediaUrl)) {
        mediaReceipts[0].mediaUrls.unshift(bufferMediaUrl);
      }
    }
    throwIfAborted(abortSignal);

    const gatewayPluginAction = await runGatewayPluginMessageActionOrNull({
      cfg,
      params,
      channel,
      action,
      accountId,
      dryRun,
      gateway,
      input,
      agentId,
      result: (payload) => ({
        kind: "send",
        channel,
        action,
        to,
        handledBy: "plugin",
        payload,
        ...(mediaReceipts.length > 0 ? { mediaReceipts } : {}),
        dryRun,
      }),
    });
    if (gatewayPluginAction) {
      return gatewayPluginAction;
    }

    const send = await executeSendAction({
      ctx: {
        cfg,
        channel,
        params,
        agentId,
        sessionKey: input.sessionKey,
        requesterAccountId: input.requesterAccountId ?? undefined,
        requesterSenderId: input.requesterSenderId ?? undefined,
        requesterSenderName: input.requesterSenderName ?? undefined,
        requesterSenderUsername: input.requesterSenderUsername ?? undefined,
        requesterSenderE164: input.requesterSenderE164 ?? undefined,
        senderIsOwner: input.senderIsOwner,
        mediaAccess,
        accountId: accountId ?? undefined,
        sessionId: input.sessionId,
        inboundEventKind: input.inboundEventKind,
        gateway,
        toolContext: input.toolContext,
        deps: input.deps,
        dryRun,
        mirror:
          outboundRoute && !dryRun
            ? {
                sessionKey: outboundRoute.sessionKey,
                agentId,
                text: sendPayload.message,
                mediaUrls: sendPayload.mediaUrls,
                idempotencyKey: normalizeOptionalString(params.idempotencyKey) ?? undefined,
              }
            : undefined,
        abortSignal,
        silent: sendPayload.silent ?? undefined,
      },
      to,
      message: sendPayload.message,
      payload: sendPayload.payload,
      mediaUrl: sendPayload.mediaUrl,
      mediaUrls: sendPayload.mediaUrls,
      prepareCoreMedia:
        localMediaSnapshots.length > 0
          ? async (payload) => {
              const staged = await publishLocalMediaSnapshots({
                snapshots: localMediaSnapshots,
                payload,
              });
              preparedCoreMediaIds = staged.stagedMediaIds;
              preparedCoreMediaReplacements = staged.replacements;
              const selectedReceipts = new Set(
                staged.selectedSnapshots.map((snapshot) => snapshot.receipt),
              );
              const capturedReceipts = new Set(
                localMediaSnapshots.map((snapshot) => snapshot.receipt),
              );
              const retainedReceipts = mediaReceipts.filter(
                (receipt) => !capturedReceipts.has(receipt) || selectedReceipts.has(receipt),
              );
              mediaReceipts.splice(0, mediaReceipts.length, ...retainedReceipts);
              const stagedPayload = staged.payload;
              sendPayload = updateSendPayloadPartsFromReplyPayload(sendPayload, stagedPayload);
              applySendPayloadPartsToActionParams(params, sendPayload);
              rewriteMessageMediaSources(params, staged.replacements);
              return {
                payload: stagedPayload,
                mediaUrl: stagedPayload.mediaUrl,
                mediaUrls: stagedPayload.mediaUrls,
                cleanupMediaIds: staged.stagedMediaIds,
              };
            }
          : undefined,
      onDurableQueueAccepted: () => {
        for (const id of preparedCoreMediaIds) {
          queueOwnedMediaIds.add(id);
        }
      },
      onAmbiguousMediaHandoff: () => {
        for (const id of preparedCoreMediaIds) {
          ambiguouslyRetainedMediaIds.add(id);
        }
      },
      buffer: readStringParam(params, "buffer", { trim: false }) ?? undefined,
      filename: readStringParam(params, "filename") ?? undefined,
      contentType: readStringParam(params, "contentType") ?? undefined,
      asVoice: sendPayload.asVoice,
      gifPlayback: sendPayload.gifPlayback,
      forceDocument: sendPayload.forceDocument,
      bestEffort: sendPayload.bestEffort,
      replyToId: resolvedReplyToId ?? undefined,
      threadId: resolvedThreadId ?? undefined,
    });
    const queueOwnsFailedDelivery =
      queueOwnedMediaIds.size > 0 &&
      (send.sendResult?.deliveryStatus === "failed" ||
        send.sendResult?.deliveryStatus === "partial_failed");
    const publicSendResult = restorePublicMessageMediaSources(
      send.sendResult,
      preparedCoreMediaReplacements,
      bufferOnlyInput ? "buffer://message-send/attachment" : undefined,
    );
    const publicPayload =
      send.payload === send.sendResult
        ? publicSendResult
        : restorePublicMessageMediaSources(
            send.payload,
            preparedCoreMediaReplacements,
            bufferOnlyInput ? "buffer://message-send/attachment" : undefined,
          );
    return {
      kind: "send",
      channel,
      action,
      to,
      handledBy: send.handledBy,
      payload: publicPayload,
      toolResult: send.toolResult,
      sendResult: publicSendResult,
      ...(mediaReceipts.length > 0 ? { mediaReceipts } : {}),
      ...(queueOwnsFailedDelivery ? { queuedMediaReceipts: mediaReceipts } : {}),
      dryRun,
    };
  } catch (error) {
    if (queueOwnedMediaIds.size > 0) {
      attachQueuedMessageMediaReceipts(error, mediaReceipts);
    }
    throw error;
  } finally {
    await Promise.allSettled(
      stagedMediaIds
        .filter((id) => !queueOwnedMediaIds.has(id) && !ambiguouslyRetainedMediaIds.has(id))
        .map((id) => deleteDeliveryQueueMediaBuffer(id)),
    );
  }
}

async function handlePollAction(ctx: ResolvedActionContext): Promise<MessageActionRunResult> {
  const { cfg, params, channel, accountId, dryRun, gateway, input, agentId, abortSignal } = ctx;
  throwIfAborted(abortSignal);
  const action: ChannelMessageActionName = "poll";
  const to = readStringParam(params, "to", { required: true });
  const silent = readBooleanParam(params, "silent");

  const resolvedThreadId = resolveAndApplyOutboundThreadId(params, {
    cfg,
    to,
    accountId,
    toolContext: input.toolContext,
    resolveAutoThreadId: getChannelPlugin(channel)?.threading?.resolveAutoThreadId,
  });

  const base = typeof params.message === "string" ? params.message : "";
  await maybeApplyCrossContextMarker({
    cfg,
    channel,
    action,
    target: to,
    toolContext: input.toolContext,
    accountId,
    agentId,
    args: params,
    message: base,
    preferPresentation: false,
  });

  const gatewayPluginAction = await runGatewayPluginMessageActionOrNull({
    cfg,
    params,
    channel,
    action,
    accountId,
    dryRun,
    gateway,
    input,
    agentId,
    result: (payload) => ({
      kind: "poll",
      channel,
      action,
      to,
      handledBy: "plugin",
      payload,
      dryRun,
    }),
  });
  if (gatewayPluginAction) {
    return gatewayPluginAction;
  }

  const poll = await executePollAction({
    ctx: {
      cfg,
      channel,
      params,
      accountId: accountId ?? undefined,
      agentId,
      requesterAccountId: input.requesterAccountId ?? undefined,
      requesterSenderId: input.requesterSenderId ?? undefined,
      sessionKey: input.sessionKey,
      sessionId: input.sessionId,
      inboundEventKind: input.inboundEventKind,
      gateway,
      toolContext: input.toolContext,
      dryRun,
      silent: silent ?? undefined,
    },
    resolveCorePoll: () => {
      const question = readStringParam(params, "pollQuestion", {
        required: true,
      });
      const options = readStringArrayParam(params, "pollOption", { required: true });
      if (options.length < 2) {
        throw new Error("pollOption requires at least two values");
      }
      const allowMultiselect = readBooleanParam(params, "pollMulti") ?? false;
      const durationHours = readPositiveIntegerParam(params, "pollDurationHours", {
        message: "pollDurationHours must be a positive integer",
      });

      return {
        to,
        question,
        options,
        maxSelections: resolvePollMaxSelections(options.length, allowMultiselect),
        durationHours: durationHours ?? undefined,
        threadId: resolvedThreadId ?? undefined,
      };
    },
  });

  return {
    kind: "poll",
    channel,
    action,
    to,
    handledBy: poll.handledBy,
    payload: poll.payload,
    toolResult: poll.toolResult,
    pollResult: poll.pollResult,
    dryRun,
  };
}

async function handlePluginAction(ctx: ResolvedActionContext): Promise<MessageActionRunResult> {
  const {
    cfg,
    params,
    channel,
    mediaAccess,
    accountId,
    dryRun,
    gateway,
    input,
    abortSignal,
    agentId,
  } = ctx;
  throwIfAborted(abortSignal);
  const action = input.action as Exclude<ChannelMessageActionName, "send" | "poll" | "broadcast">;
  if (dryRun) {
    return {
      kind: "action",
      channel,
      action,
      handledBy: "dry-run",
      payload: { ok: true, dryRun: true, channel, action },
      dryRun: true,
    };
  }

  const plugin = resolveOutboundChannelPlugin({ channel, cfg });
  if (!plugin?.actions?.handleAction) {
    throw new Error(`Channel ${channel} is unavailable for message actions (plugin not loaded).`);
  }
  const gatewayPluginAction = await runGatewayPluginMessageActionOrNull({
    cfg,
    params,
    channel,
    action,
    accountId,
    dryRun,
    gateway,
    input,
    agentId,
    result: (payload) => ({
      kind: "action",
      channel,
      action,
      handledBy: "plugin",
      payload,
      dryRun,
    }),
  });
  if (gatewayPluginAction) {
    // Gateway-owned actions must execute where the live channel runtime exists.
    return gatewayPluginAction;
  }

  const handled = await dispatchChannelMessageAction({
    channel,
    action,
    cfg,
    params,
    mediaAccess,
    mediaLocalRoots: mediaAccess.localRoots,
    mediaReadFile: mediaAccess.readFile,
    accountId: accountId ?? undefined,
    requesterAccountId: input.requesterAccountId ?? undefined,
    requesterSenderId: input.requesterSenderId ?? undefined,
    senderIsOwner: input.senderIsOwner,
    sessionKey: input.sessionKey,
    sessionId: input.sessionId,
    inboundEventKind: input.inboundEventKind,
    agentId,
    gateway,
    toolContext: input.toolContext,
    dryRun,
  });
  if (!handled) {
    throw new Error(`Message action ${action} not supported for channel ${channel}.`);
  }
  return {
    kind: "action",
    channel,
    action,
    handledBy: "plugin",
    payload: extractToolPayload(handled),
    toolResult: handled,
    dryRun,
  };
}

export async function runMessageAction(
  input: RunMessageActionParams,
): Promise<MessageActionRunResult> {
  const cfg = input.cfg;
  let params = { ...input.params };
  const resolvedAgentId =
    input.agentId ??
    (input.sessionKey
      ? resolveSessionAgentId({ sessionKey: input.sessionKey, config: cfg })
      : undefined);
  parseJsonMessageParam(params, "presentation");
  parseJsonMessageParam(params, "delivery");
  parseInteractiveParam(params);

  const action = input.action;
  enforceMessageActionAllowlist({
    cfg,
    agentId: resolvedAgentId,
    action,
  });
  if (action === "broadcast") {
    return handleBroadcastAction(input, params);
  }
  if (action === "send" && hasPollCreationParams(params)) {
    throw new Error('Poll fields require action "poll"; use action "poll" instead of "send".');
  }
  if (await shouldUseInternalSourceReplySink(input, params)) {
    return handleInternalSourceReplySendAction({ ...input, agentId: resolvedAgentId }, params);
  }
  applyImplicitSourceReplySendPolicy(input, params);
  params = normalizeMessageActionInput({
    action,
    args: params,
    toolContext: input.toolContext,
  });

  const channel = await resolveChannel(cfg, params, input.toolContext);
  let accountId = readStringParam(params, "accountId") ?? input.defaultAccountId;
  if (!accountId && resolvedAgentId) {
    accountId = resolveTargetBoundAccountId({
      cfg,
      channel,
      args: params,
      agentId: resolvedAgentId,
    });
  }
  if (accountId) {
    params.accountId = accountId;
  }
  const dryRun = Boolean(input.dryRun ?? readBooleanParam(params, "dryRun"));
  const normalizationPolicy = resolveAttachmentMediaPolicy({
    sandboxRoot: input.sandboxRoot,
    mediaLocalRoots: getAgentScopedMediaLocalRoots(cfg, resolvedAgentId),
  });
  const extraActionMediaSourceParamKeys = resolveExtraActionMediaSourceParamKeys({
    cfg,
    action,
    args: params,
    channel,
    accountId,
    sessionKey: input.sessionKey,
    sessionId: input.sessionId,
    agentId: resolvedAgentId,
    requesterSenderId: input.requesterSenderId,
    senderIsOwner: input.senderIsOwner,
  });
  const structuredAttachmentMode = action === "send" ? "all" : "selected";
  const bufferOnlyInput =
    action === "send" &&
    Boolean(readStringParam(params, "buffer", { trim: false })) &&
    collectActionMediaSourceHints(params, extraActionMediaSourceParamKeys, {
      structuredAttachments: structuredAttachmentMode,
    }).length === 0;

  await normalizeSandboxMediaParams({
    args: params,
    mediaPolicy: normalizationPolicy,
    extraParamKeys: extraActionMediaSourceParamKeys,
    structuredAttachments: structuredAttachmentMode,
  });

  const mediaAccess = resolveAgentScopedOutboundMediaAccess({
    cfg,
    agentId: resolvedAgentId,
    mediaSources: collectActionMediaSourceHints(params, extraActionMediaSourceParamKeys, {
      structuredAttachments: structuredAttachmentMode,
    }),
    sessionKey: input.sessionKey,
    messageProvider: input.sessionKey ? undefined : channel,
    accountId: input.sessionKey ? (input.requesterAccountId ?? accountId) : accountId,
    requesterSenderId: input.requesterSenderId,
    requesterSenderName: input.requesterSenderName,
    requesterSenderUsername: input.requesterSenderUsername,
    requesterSenderE164: input.requesterSenderE164,
  });
  const mediaPolicy = resolveAttachmentMediaPolicy({
    sandboxRoot: input.sandboxRoot,
    mediaAccess,
  });
  const gateway = resolveGateway(input);
  const channelPlugin = resolveOutboundChannelPlugin({ channel, cfg });
  const preserveSendBuffer =
    action === "send" &&
    Boolean(gateway) &&
    (channelPlugin?.actions?.resolveExecutionMode?.({
      action: "send",
    }) === "gateway" ||
      channelPlugin?.outbound?.deliveryMode === "gateway");

  const hydrateActionAttachmentParams = () =>
    hydrateAttachmentParamsForAction({
      cfg,
      channel,
      accountId,
      args: params,
      action,
      dryRun,
      preserveSendBuffer,
      mediaPolicy,
      extraParamKeys: extraActionMediaSourceParamKeys,
    });

  if (action !== "send") {
    await hydrateActionAttachmentParams();
  }

  const resolvedTarget = await resolveActionTarget({
    cfg,
    channel,
    action,
    args: params,
    accountId,
  });

  enforceCrossContextPolicy({
    channel,
    action,
    args: params,
    toolContext: input.toolContext,
    cfg,
    agentId: resolvedAgentId,
  });

  if (action === "send") {
    await hydrateActionAttachmentParams();
  }

  if (action === "send") {
    return handleSendAction({
      cfg,
      params,
      channel,
      mediaAccess,
      extraActionMediaSourceParamKeys,
      accountId,
      dryRun,
      gateway,
      input,
      agentId: resolvedAgentId,
      resolvedTarget,
      abortSignal: input.abortSignal,
      bufferOnlyInput,
    });
  }

  if (action === "poll") {
    return handlePollAction({
      cfg,
      params,
      channel,
      mediaAccess,
      extraActionMediaSourceParamKeys,
      accountId,
      dryRun,
      gateway,
      input,
      abortSignal: input.abortSignal,
    });
  }

  return handlePluginAction({
    cfg,
    params,
    channel,
    mediaAccess,
    extraActionMediaSourceParamKeys,
    accountId,
    dryRun,
    gateway,
    input,
    agentId: resolvedAgentId,
    abortSignal: input.abortSignal,
  });
}
