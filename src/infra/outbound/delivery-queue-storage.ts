// Delivery queue storage persists replayable outbound send intents and tracks
// platform-send recovery state in the shared SQLite queue.
import type { ReplyDispatchKind } from "../../auto-reply/reply/reply-dispatcher.types.js";
import type { ReplyPayload } from "../../auto-reply/types.js";
import type { RenderedMessageBatchPlanItem } from "../../channels/message/types.js";
import type { ReplyToMode } from "../../config/types.js";
import type { PluginHookReplyPayloadSendingContext } from "../../plugins/hook-types.js";
import {
  deleteDeliveryQueueEntry,
  loadDeliveryQueueEntries,
  loadDeliveryQueueEntry,
  moveDeliveryQueueEntryToFailed,
  updateDeliveryQueueEntry,
  upsertDeliveryQueueEntry,
  type DeliveryQueueRowMetadata,
} from "../delivery-queue-sqlite.js";
import { generateSecureUuid } from "../secure-random.js";
import {
  AMBIGUOUS_MEDIA_RECONCILIATION_DELAY_MS,
  deleteDeliveryQueueMediaBuffer,
  releaseDeliveryQueueMediaLease,
  resolveDeliveryQueueMediaIdFromPath,
} from "./delivery-queue-media.js";
import type { OutboundDeliveryFormattingOptions } from "./formatting.js";
import type { OutboundIdentity } from "./identity.js";
import type { OutboundMirror } from "./mirror.js";
import type { OutboundSessionContext } from "./session-context.js";
import type { OutboundChannel } from "./targets.js";

const QUEUE_NAME = "outbound";
const ambiguousMediaReconciliationTimers = new Map<string, NodeJS.Timeout>();

export type QueuedRenderedMessageBatchPlan = {
  payloadCount: number;
  textCount: number;
  mediaCount: number;
  voiceCount: number;
  presentationCount: number;
  interactiveCount: number;
  channelDataCount: number;
  items: readonly RenderedMessageBatchPlanItem[];
};

export type QueuedReplyPayloadSendingHook = {
  kind: ReplyDispatchKind;
  channel?: string;
  sessionKey?: string;
  runId?: string;
  context: PluginHookReplyPayloadSendingContext;
};

export type QueuedDeliveryPayload = {
  channel: Exclude<OutboundChannel, "none">;
  to: string;
  accountId?: string;
  /**
   * Original payloads before plugin hooks. On recovery, hooks re-run on these
   * payloads — this is intentional since hooks are stateless transforms and
   * should produce the same result on replay.
   */
  payloads: ReplyPayload[];
  /** Managed outbound media IDs owned by this durable queue entry. */
  cleanupMediaIds?: string[];
  /** Replayable projection summary captured when the durable send intent is created. */
  renderedBatchPlan?: QueuedRenderedMessageBatchPlan;
  threadId?: string | number | null;
  replyToId?: string | null;
  replyToMode?: ReplyToMode;
  formatting?: OutboundDeliveryFormattingOptions;
  identity?: OutboundIdentity;
  bestEffort?: boolean;
  gifPlayback?: boolean;
  forceDocument?: boolean;
  /** Replayable reply payload hook context for recovery and live delivery. */
  replyPayloadSendingHook?: QueuedReplyPayloadSendingHook;
  silent?: boolean;
  mirror?: OutboundMirror;
  /** Session context needed to preserve outbound media policy on recovery. */
  session?: OutboundSessionContext;
  /** Gateway caller scopes at enqueue time, preserved for recovery replay. */
  gatewayClientScopes?: readonly string[];
};

export interface QueuedDelivery extends QueuedDeliveryPayload {
  id: string;
  enqueuedAt: number;
  retryCount: number;
  lastAttemptAt?: number;
  lastError?: string;
  platformSendStartedAt?: number;
  recoveryState?: "send_attempt_started" | "unknown_after_send";
}

function queuedDeliveryMetadata(entry: QueuedDelivery): DeliveryQueueRowMetadata {
  return {
    entryKind: "outbound",
    sessionKey: entry.session?.key,
    channel: entry.channel,
    target: entry.to,
    accountId: entry.accountId,
  };
}

/** Persist a delivery entry before attempting send. Returns the entry ID. */
export async function enqueueDelivery(
  params: QueuedDeliveryPayload,
  stateDir?: string,
): Promise<string> {
  const id = generateSecureUuid();
  const entry: QueuedDelivery = {
    id,
    enqueuedAt: Date.now(),
    channel: params.channel,
    to: params.to,
    accountId: params.accountId,
    payloads: params.payloads,
    cleanupMediaIds: params.cleanupMediaIds,
    renderedBatchPlan: params.renderedBatchPlan,
    threadId: params.threadId,
    replyToId: params.replyToId,
    replyToMode: params.replyToMode,
    formatting: params.formatting,
    identity: params.identity,
    bestEffort: params.bestEffort,
    gifPlayback: params.gifPlayback,
    forceDocument: params.forceDocument,
    replyPayloadSendingHook: params.replyPayloadSendingHook,
    silent: params.silent,
    mirror: params.mirror,
    session: params.session,
    gatewayClientScopes: params.gatewayClientScopes,
    retryCount: 0,
  };
  upsertDeliveryQueueEntry({
    queueName: QUEUE_NAME,
    entry,
    metadata: queuedDeliveryMetadata(entry),
    stateDir,
  });
  return id;
}

/** Remove a successfully delivered entry from the queue. */
export async function ackDelivery(id: string, stateDir?: string): Promise<void> {
  const entry = loadDeliveryQueueEntry(QUEUE_NAME, id, stateDir) as QueuedDelivery | null;
  deleteDeliveryQueueEntry(QUEUE_NAME, id, stateDir);
  await cleanupQueuedDeliveryMedia(entry, stateDir);
}

/** Update a queue entry after a failed delivery attempt. */
export async function failDelivery(id: string, error: string, stateDir?: string): Promise<void> {
  updateQueuedDelivery(id, stateDir, (entry) => ({
    ...entry,
    retryCount: entry.retryCount + 1,
    lastAttemptAt: Date.now(),
    lastError: error,
  }));
}

function updateQueuedDelivery(
  id: string,
  stateDir: string | undefined,
  update: (entry: QueuedDelivery) => QueuedDelivery,
): void {
  updateDeliveryQueueEntry(QUEUE_NAME, id, stateDir, (entry) => update(entry as QueuedDelivery));
}

export async function markDeliveryPlatformSendAttemptStarted(
  id: string,
  stateDir?: string,
): Promise<void> {
  updateQueuedDelivery(id, stateDir, (entry) => ({
    ...entry,
    platformSendStartedAt: entry.platformSendStartedAt ?? Date.now(),
    recoveryState: "send_attempt_started",
  }));
}

export async function markDeliveryPlatformOutcomeUnknown(
  id: string,
  stateDir?: string,
): Promise<void> {
  updateQueuedDelivery(id, stateDir, (entry) => ({
    ...entry,
    platformSendStartedAt: entry.platformSendStartedAt ?? Date.now(),
    recoveryState: "unknown_after_send",
  }));
}

/** Load a single pending delivery entry by ID from the queue directory. */
export async function loadPendingDelivery(
  id: string,
  stateDir?: string,
): Promise<QueuedDelivery | null> {
  return loadDeliveryQueueEntry(QUEUE_NAME, id, stateDir) as QueuedDelivery | null;
}

/** Load all pending delivery entries from the queue. */
export async function loadPendingDeliveries(stateDir?: string): Promise<QueuedDelivery[]> {
  return loadDeliveryQueueEntries(QUEUE_NAME, stateDir) as QueuedDelivery[];
}

/** Move a queue entry out of the pending retry set. */
export async function moveToFailed(id: string, stateDir?: string): Promise<void> {
  const entry = loadDeliveryQueueEntry(QUEUE_NAME, id, stateDir) as QueuedDelivery | null;
  moveDeliveryQueueEntryToFailed(QUEUE_NAME, id, stateDir);
  await cleanupQueuedDeliveryMedia(entry, stateDir);
}

async function cleanupQueuedDeliveryMedia(
  entry: QueuedDelivery | null,
  stateDir?: string,
): Promise<void> {
  const mediaIds = [...new Set(entry?.cleanupMediaIds ?? [])];
  await Promise.allSettled(
    mediaIds.map((mediaId) => deleteDeliveryQueueMediaBuffer(mediaId, stateDir)),
  );
}

/**
 * Reconciles media retained after a request-started transport failure where
 * the enqueue acknowledgement may have been lost. A live queue reference wins;
 * otherwise the temporary lease is released and the orphan is removed.
 */
export function scheduleAmbiguousDeliveryQueueMediaReconciliation(params: {
  mediaIds: readonly string[];
  stateDir?: string;
  delayMs?: number;
}): void {
  const delayMs = params.delayMs ?? AMBIGUOUS_MEDIA_RECONCILIATION_DELAY_MS;
  for (const mediaId of new Set(params.mediaIds)) {
    const key = `${params.stateDir ?? ""}\0${mediaId}`;
    if (ambiguousMediaReconciliationTimers.has(key)) {
      continue;
    }
    const timer = setTimeout(() => {
      ambiguousMediaReconciliationTimers.delete(key);
      void (async () => {
        const pending = await loadPendingDeliveries(params.stateDir);
        const referencingEntries = pending.filter(
          (entry) =>
            entry.cleanupMediaIds?.includes(mediaId) ||
            entry.payloads.some((payload) =>
              [payload.mediaUrl, ...(payload.mediaUrls ?? [])].some(
                (source) =>
                  typeof source === "string" &&
                  resolveDeliveryQueueMediaIdFromPath(source, params.stateDir) === mediaId,
              ),
            ),
        );
        releaseDeliveryQueueMediaLease(mediaId);
        if (referencingEntries.length > 0) {
          for (const entry of referencingEntries) {
            if (entry.cleanupMediaIds?.includes(mediaId)) {
              continue;
            }
            updateQueuedDelivery(entry.id, params.stateDir, (current) => ({
              ...current,
              cleanupMediaIds: [...new Set([...(current.cleanupMediaIds ?? []), mediaId])],
            }));
          }
          // Durable queue acknowledgement transfers both retry and cleanup
          // ownership; no further ambiguity polling is needed.
          return;
        }
        await deleteDeliveryQueueMediaBuffer(mediaId, params.stateDir);
      })().catch(async () => {
        scheduleAmbiguousDeliveryQueueMediaReconciliation({
          ...params,
          mediaIds: [mediaId],
          delayMs,
        });
      });
    }, delayMs);
    timer.unref?.();
    ambiguousMediaReconciliationTimers.set(key, timer);
  }
}
