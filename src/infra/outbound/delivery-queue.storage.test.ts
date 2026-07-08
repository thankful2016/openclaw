// Verifies SQLite-backed outbound queue storage, metadata, failure updates,
// recovery-state markers, and failed-entry moves.
import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { cleanOldMedia } from "../../media/store.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import {
  deleteDeliveryQueueMediaBuffer,
  resolveDeliveryQueueMediaIdFromPath,
} from "./delivery-queue-media.js";
import { scheduleAmbiguousDeliveryQueueMediaReconciliation } from "./delivery-queue-storage.js";
import {
  ackDelivery,
  enqueueDelivery,
  failDelivery,
  loadPendingDeliveries,
  markDeliveryPlatformOutcomeUnknown,
  markDeliveryPlatformSendAttemptStarted,
  moveToFailed,
} from "./delivery-queue.js";
import { installDeliveryQueueTmpDirHooks, readQueuedEntry } from "./delivery-queue.test-helpers.js";

describe("delivery-queue storage", () => {
  const { tmpDir } = installDeliveryQueueTmpDirHooks();
  const enqueueTextDelivery = (params: Parameters<typeof enqueueDelivery>[0], rootDir = tmpDir()) =>
    enqueueDelivery(params, rootDir);

  async function withStateDir<T>(run: () => Promise<T>): Promise<T> {
    const previous = process.env.OPENCLAW_STATE_DIR;
    process.env.OPENCLAW_STATE_DIR = tmpDir();
    try {
      return await run();
    } finally {
      if (previous === undefined) {
        delete process.env.OPENCLAW_STATE_DIR;
      } else {
        process.env.OPENCLAW_STATE_DIR = previous;
      }
    }
  }

  async function writeManagedOutboundMedia(id: string): Promise<string> {
    const mediaPath = path.join(tmpDir(), "delivery-queue-media", id);
    await fs.mkdir(path.dirname(mediaPath), { recursive: true });
    await fs.writeFile(mediaPath, "staged image bytes");
    return mediaPath;
  }

  function readStatus(id: string): string | undefined {
    const { db } = openOpenClawStateDatabase({
      env: { ...process.env, OPENCLAW_STATE_DIR: tmpDir() },
    });
    const row = db
      .prepare("SELECT status FROM delivery_queue_entries WHERE queue_name = 'outbound' AND id = ?")
      .get(id) as { status?: string } | undefined;
    return row?.status;
  }

  describe("enqueue + ack lifecycle", () => {
    it("recognizes safe managed-media IDs whose filename begins with two dots", () => {
      const mediaId = "..report---a1b2c3d4-5678-90ab-cdef-1234567890ab.png";
      const mediaPath = path.join(tmpDir(), "delivery-queue-media", mediaId);

      expect(resolveDeliveryQueueMediaIdFromPath(mediaPath, tmpDir())).toBe(mediaId);
    });

    it("creates and removes a queue entry", async () => {
      const id = await enqueueTextDelivery(
        {
          channel: "directchat",
          to: "+1555",
          payloads: [{ text: "hello" }],
          renderedBatchPlan: {
            payloadCount: 1,
            textCount: 1,
            mediaCount: 0,
            voiceCount: 0,
            presentationCount: 0,
            interactiveCount: 0,
            channelDataCount: 0,
            items: [{ index: 0, kinds: ["text"] as const, text: "hello", mediaUrls: [] }],
          },
          bestEffort: true,
          gifPlayback: true,
          silent: true,
          gatewayClientScopes: ["operator.write"],
          mirror: {
            sessionKey: "agent:main:main",
            text: "hello",
            mediaUrls: ["https://example.com/file.png"],
          },
          session: {
            key: "agent:main:main",
            agentId: "agent-main",
            requesterAccountId: "acct-1",
            requesterSenderId: "sender-1",
          },
        },
        tmpDir(),
      );
      const entry = readQueuedEntry(tmpDir(), id);
      expect(entry.id).toBe(id);
      expect(entry.channel).toBe("directchat");
      expect(entry.to).toBe("+1555");
      expect(entry.renderedBatchPlan).toEqual({
        payloadCount: 1,
        textCount: 1,
        mediaCount: 0,
        voiceCount: 0,
        presentationCount: 0,
        interactiveCount: 0,
        channelDataCount: 0,
        items: [{ index: 0, kinds: ["text"] as const, text: "hello", mediaUrls: [] }],
      });
      expect(entry.bestEffort).toBe(true);
      expect(entry.gifPlayback).toBe(true);
      expect(entry.silent).toBe(true);
      expect(entry.gatewayClientScopes).toEqual(["operator.write"]);
      expect(entry.mirror).toEqual({
        sessionKey: "agent:main:main",
        text: "hello",
        mediaUrls: ["https://example.com/file.png"],
      });
      expect(entry.session).toEqual({
        key: "agent:main:main",
        agentId: "agent-main",
        requesterAccountId: "acct-1",
        requesterSenderId: "sender-1",
      });
      expect(entry.retryCount).toBe(0);
      expect(entry.payloads).toEqual([{ text: "hello" }]);

      await ackDelivery(id, tmpDir());
      expect(await loadPendingDeliveries(tmpDir())).toHaveLength(0);
    });

    it("ack is idempotent (no error on missing file)", async () => {
      await expect(ackDelivery("nonexistent-id", tmpDir())).resolves.toBeUndefined();
    });

    it("removes acked entries from pending recovery", async () => {
      const id = await enqueueTextDelivery({
        channel: "directchat",
        to: "+1",
        payloads: [{ text: "ack-test" }],
      });

      await ackDelivery(id, tmpDir());

      expect(await loadPendingDeliveries(tmpDir())).toHaveLength(0);
      expect(readStatus(id)).toBeUndefined();
    });

    it("removes acknowledged staged media owned by the queue entry", async () => {
      await withStateDir(async () => {
        const mediaId = "staged-image.png";
        const mediaPath = await writeManagedOutboundMedia(mediaId);
        const ordinaryMediaPath = path.join(tmpDir(), "media", "outbound", "expired-image.png");
        await fs.mkdir(path.dirname(ordinaryMediaPath), { recursive: true });
        await fs.writeFile(ordinaryMediaPath, "expired image bytes");
        const expiredTime = new Date(Date.now() - 60_000);
        await Promise.all([
          fs.utimes(mediaPath, expiredTime, expiredTime),
          fs.utimes(ordinaryMediaPath, expiredTime, expiredTime),
        ]);
        const id = await enqueueTextDelivery({
          channel: "directchat",
          to: "+1",
          payloads: [{ text: "image" }],
          cleanupMediaIds: [mediaId],
        });

        expect(readQueuedEntry(tmpDir(), id).cleanupMediaIds).toEqual([mediaId]);
        await cleanOldMedia(1, { recursive: true, pruneEmptyDirs: true });
        await expect(fs.readFile(mediaPath, "utf8")).resolves.toBe("staged image bytes");
        await expect(fs.access(ordinaryMediaPath)).rejects.toMatchObject({ code: "ENOENT" });
        await ackDelivery(id, tmpDir());

        await expect(fs.access(mediaPath)).rejects.toMatchObject({ code: "ENOENT" });
      });
    });

    it("cleans staged media from an explicit queue state directory", async () => {
      const previous = process.env.OPENCLAW_STATE_DIR;
      process.env.OPENCLAW_STATE_DIR = path.join(tmpDir(), "ambient-state");
      try {
        const mediaId = "explicit-state-image.png";
        const mediaPath = await writeManagedOutboundMedia(mediaId);
        const id = await enqueueTextDelivery(
          {
            channel: "directchat",
            to: "+1",
            payloads: [{ text: "image" }],
            cleanupMediaIds: [mediaId],
          },
          tmpDir(),
        );

        await ackDelivery(id, tmpDir());

        await expect(fs.access(mediaPath)).rejects.toMatchObject({ code: "ENOENT" });
      } finally {
        if (previous === undefined) {
          delete process.env.OPENCLAW_STATE_DIR;
        } else {
          process.env.OPENCLAW_STATE_DIR = previous;
        }
      }
    });

    it("reclaims unconfirmed media after an ambiguous enqueue handoff", async () => {
      const mediaId = "ambiguous-orphan.png";
      const mediaPath = await writeManagedOutboundMedia(mediaId);

      scheduleAmbiguousDeliveryQueueMediaReconciliation({
        mediaIds: [mediaId],
        stateDir: tmpDir(),
        delayMs: 0,
      });

      await vi.waitFor(async () => {
        await expect(fs.access(mediaPath)).rejects.toMatchObject({ code: "ENOENT" });
      });
    });

    it("treats already-removed managed media as reconciled", async () => {
      await expect(
        deleteDeliveryQueueMediaBuffer("already-removed.png", tmpDir()),
      ).resolves.toBeUndefined();
    });

    it("preserves ambiguously handed-off media referenced by the queue", async () => {
      const mediaId = "ambiguous-owned.png";
      const mediaPath = await writeManagedOutboundMedia(mediaId);
      const id = await enqueueTextDelivery(
        {
          channel: "directchat",
          to: "+1",
          payloads: [{ text: "image", mediaUrl: mediaPath }],
        },
        tmpDir(),
      );

      scheduleAmbiguousDeliveryQueueMediaReconciliation({
        mediaIds: [mediaId],
        stateDir: tmpDir(),
        delayMs: 0,
      });
      await new Promise((resolve) => setTimeout(resolve, 20));

      await expect(fs.readFile(mediaPath, "utf8")).resolves.toBe("staged image bytes");
      expect(readQueuedEntry(tmpDir(), id).cleanupMediaIds).toEqual([mediaId]);
      await ackDelivery(id, tmpDir());
      await vi.waitFor(async () => {
        await expect(fs.access(mediaPath)).rejects.toMatchObject({ code: "ENOENT" });
      });
    });
  });

  describe("failDelivery", () => {
    it("marks entries as send-attempt-started before platform I/O", async () => {
      const id = await enqueueTextDelivery(
        {
          channel: "forum",
          to: "123",
          payloads: [{ text: "test" }],
        },
        tmpDir(),
      );

      await markDeliveryPlatformSendAttemptStarted(id, tmpDir());

      const entry = readQueuedEntry(tmpDir(), id);
      expect(typeof entry.platformSendStartedAt).toBe("number");
      expect((entry.platformSendStartedAt as number) > 0).toBe(true);
      expect(entry.recoveryState).toBe("send_attempt_started");
      expect(entry.retryCount).toBe(0);
    });

    it("marks entries as unknown-after-send after platform I/O returns", async () => {
      const id = await enqueueTextDelivery(
        {
          channel: "forum",
          to: "123",
          payloads: [{ text: "test" }],
        },
        tmpDir(),
      );

      await markDeliveryPlatformSendAttemptStarted(id, tmpDir());
      await markDeliveryPlatformOutcomeUnknown(id, tmpDir());

      const entry = readQueuedEntry(tmpDir(), id);
      expect(typeof entry.platformSendStartedAt).toBe("number");
      expect((entry.platformSendStartedAt as number) > 0).toBe(true);
      expect(entry.recoveryState).toBe("unknown_after_send");
      expect(entry.retryCount).toBe(0);
    });

    it("increments retryCount, records attempt time, and sets lastError", async () => {
      const id = await enqueueTextDelivery(
        {
          channel: "forum",
          to: "123",
          payloads: [{ text: "test" }],
        },
        tmpDir(),
      );

      await failDelivery(id, "connection refused", tmpDir());

      const entry = readQueuedEntry(tmpDir(), id);
      expect(entry.retryCount).toBe(1);
      expect(typeof entry.lastAttemptAt).toBe("number");
      expect((entry.lastAttemptAt as number) > 0).toBe(true);
      expect(entry.lastError).toBe("connection refused");
    });
  });

  describe("moveToFailed", () => {
    it("moves entry to failed/ subdirectory", async () => {
      const id = await enqueueTextDelivery(
        {
          channel: "workspace",
          to: "#general",
          payloads: [{ text: "hi" }],
        },
        tmpDir(),
      );

      await moveToFailed(id, tmpDir());

      expect(await loadPendingDeliveries(tmpDir())).toHaveLength(0);
      expect(readStatus(id)).toBe("failed");
    });

    it("does not remove failed entries when a stale ack arrives", async () => {
      const id = await enqueueTextDelivery(
        {
          channel: "workspace",
          to: "#general",
          payloads: [{ text: "hi" }],
        },
        tmpDir(),
      );

      await moveToFailed(id, tmpDir());
      await ackDelivery(id, tmpDir());

      expect(readStatus(id)).toBe("failed");
    });

    it("removes staged media when delivery becomes terminally failed", async () => {
      await withStateDir(async () => {
        const mediaId = "failed-image.png";
        const mediaPath = await writeManagedOutboundMedia(mediaId);
        const id = await enqueueTextDelivery({
          channel: "workspace",
          to: "#general",
          payloads: [{ text: "image" }],
          cleanupMediaIds: [mediaId],
        });

        await moveToFailed(id, tmpDir());

        await expect(fs.access(mediaPath)).rejects.toMatchObject({ code: "ENOENT" });
      });
    });
  });

  describe("loadPendingDeliveries", () => {
    it("returns empty array for an empty state database", async () => {
      expect(await loadPendingDeliveries(path.join(tmpDir(), "no-such-dir"))).toStrictEqual([]);
    });

    it("loads multiple entries", async () => {
      await enqueueTextDelivery({ channel: "directchat", to: "+1", payloads: [{ text: "a" }] });
      await enqueueTextDelivery({ channel: "forum", to: "2", payloads: [{ text: "b" }] });

      expect(await loadPendingDeliveries(tmpDir())).toHaveLength(2);
    });

    it("persists gateway caller scopes for replay", async () => {
      const id = await enqueueTextDelivery(
        {
          channel: "forum",
          to: "2",
          payloads: [{ text: "b" }],
          gatewayClientScopes: ["operator.write"],
        },
        tmpDir(),
      );

      const entry = readQueuedEntry(tmpDir(), id);
      expect(entry.gatewayClientScopes).toEqual(["operator.write"]);
    });

    it("persists session context for recovery replay", async () => {
      const id = await enqueueTextDelivery(
        {
          channel: "forum",
          to: "2",
          payloads: [{ text: "b" }],
          session: {
            key: "agent:main:main",
            agentId: "agent-main",
            requesterAccountId: "acct-1",
            requesterSenderId: "sender-1",
            requesterSenderName: "Sender One",
            requesterSenderUsername: "sender.one",
            requesterSenderE164: "+15551234567",
          },
        },
        tmpDir(),
      );

      const entry = readQueuedEntry(tmpDir(), id);
      expect(entry.session).toEqual({
        key: "agent:main:main",
        agentId: "agent-main",
        requesterAccountId: "acct-1",
        requesterSenderId: "sender-1",
        requesterSenderName: "Sender One",
        requesterSenderUsername: "sender.one",
        requesterSenderE164: "+15551234567",
      });
    });
  });
});
