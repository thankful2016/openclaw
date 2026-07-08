// Internal durable outbound media store. Files live outside the ordinary media
// TTL tree and are owned by delivery-queue acknowledgement/terminal cleanup.
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { extnameFromAnyPath, nameFromAnyPath } from "@openclaw/media-core/file-name";
import { detectMime, extensionForMime } from "@openclaw/media-core/mime";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { resolveLocalMediaPath } from "../../media/local-media-path.js";
import { resolveConfigDir } from "../../utils.js";
import { fileStore } from "../file-store.js";
import { sanitizeUntrustedFileName } from "../fs-safe-advanced.js";

const STORE_DIR = "delivery-queue-media";
const FILE_MODE = 0o644;
const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
export const AMBIGUOUS_MEDIA_RECONCILIATION_DELAY_MS = 30_000;
const activeLeases = new Set<string>();

export type SavedDeliveryQueueMedia = {
  id: string;
  path: string;
  size: number;
  contentType?: string;
};

function resolveStoreDir(stateDir?: string): string {
  return path.join(stateDir ?? resolveConfigDir(), STORE_DIR);
}

function openStore(maxBytes = DEFAULT_MAX_BYTES, stateDir?: string) {
  return fileStore({
    rootDir: resolveStoreDir(stateDir),
    dirMode: 0o700,
    maxBytes,
    mode: FILE_MODE,
  });
}

function sanitizeFilename(name: string): string {
  const base = sanitizeUntrustedFileName(name, "");
  if (!base) {
    return "";
  }
  return base
    .replace(/[^\p{L}\p{N}._-]+/gu, "_")
    .replace(/_+/g, "_")
    .replace(/^_|_$/g, "")
    .slice(0, 60);
}

function safeOriginalFilenameExtension(originalFilename?: string): string | undefined {
  if (!originalFilename) {
    return undefined;
  }
  const ext = extnameFromAnyPath(originalFilename).toLowerCase();
  return /^\.[a-z0-9]{1,16}$/u.test(ext) ? ext : undefined;
}

function extensionForAuthoritativeHeaderMime(contentType?: string): string | undefined {
  const mime = normalizeOptionalString(contentType?.split(";")[0]);
  if (!mime || mime === "application/octet-stream" || mime === "binary/octet-stream") {
    return undefined;
  }
  return mime === "application/zip" ? undefined : extensionForMime(mime);
}

function isGenericContainerMime(mime?: string): boolean {
  return mime === "application/zip" || mime === "application/octet-stream";
}

function resolveExtension(params: {
  detectedMime?: string;
  contentType?: string;
  originalFilename?: string;
}): string {
  const headerExt = extensionForAuthoritativeHeaderMime(params.contentType);
  const trustedHeaderExt =
    headerExt &&
    isGenericContainerMime(params.detectedMime) &&
    normalizeOptionalString(params.contentType?.split(";")[0])?.startsWith("image/")
      ? undefined
      : headerExt;
  return (
    trustedHeaderExt ??
    extensionForMime(params.detectedMime) ??
    safeOriginalFilenameExtension(params.originalFilename) ??
    ""
  );
}

function buildId(params: { uuid: string; ext: string; originalFilename?: string }): string {
  if (!params.originalFilename) {
    return `${params.uuid}${params.ext}`;
  }
  const sanitized = sanitizeFilename(nameFromAnyPath(params.originalFilename));
  return sanitized ? `${sanitized}---${params.uuid}${params.ext}` : `${params.uuid}${params.ext}`;
}

function assertSafeId(id: string): void {
  if (!id || id.includes("/") || id.includes("\\") || id.includes("\0") || id === "..") {
    throw new Error(`unsafe delivery queue media ID: ${JSON.stringify(id)}`);
  }
}

/** Returns a managed queue-media ID only for a direct child of the internal store. */
export function resolveDeliveryQueueMediaIdFromPath(
  source: string,
  stateDir?: string,
): string | undefined {
  const localPath = resolveLocalMediaPath(source);
  if (!localPath) {
    return undefined;
  }
  const relative = path.relative(resolveStoreDir(stateDir), path.resolve(localPath));
  if (
    !relative ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative) ||
    relative !== path.basename(relative)
  ) {
    return undefined;
  }
  try {
    assertSafeId(relative);
    return relative;
  } catch {
    return undefined;
  }
}

/** Saves bytes under a pre-enqueue lease until a durable queue accepts ownership. */
export async function saveDeliveryQueueMediaBuffer(
  buffer: Buffer,
  contentType?: string,
  maxBytes = DEFAULT_MAX_BYTES,
  originalFilename?: string,
  detectionFilePathHint?: string,
): Promise<SavedDeliveryQueueMedia> {
  if (buffer.byteLength > maxBytes) {
    throw new Error(`Media exceeds ${(maxBytes / (1024 * 1024)).toFixed(0)}MB limit`);
  }
  const detectedMime = await detectMime({
    buffer,
    headerMime: contentType,
    filePath: originalFilename ?? detectionFilePathHint,
  });
  const id = buildId({
    uuid: crypto.randomUUID(),
    ext: resolveExtension({ detectedMime, contentType, originalFilename }),
    originalFilename,
  });
  activeLeases.add(id);
  try {
    const savedPath = await openStore(buffer.byteLength).write(id, buffer, {
      tempPrefix: `.${id}`,
    });
    return { id, path: savedPath, size: buffer.byteLength, contentType: detectedMime };
  } catch (error) {
    activeLeases.delete(id);
    throw error;
  }
}

/** Deletes queue-owned media from the ambient or explicit queue state root. */
export async function deleteDeliveryQueueMediaBuffer(id: string, stateDir?: string): Promise<void> {
  assertSafeId(id);
  activeLeases.delete(id);
  try {
    await openStore(DEFAULT_MAX_BYTES, stateDir).remove(id);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "not-found") {
      throw error;
    }
  }
}

/** Releases the pre-enqueue lease after another durable owner accepts it. */
export function releaseDeliveryQueueMediaLease(id: string): void {
  activeLeases.delete(id);
}

/** Removes crash orphans not referenced by pending queue entries or live leases. */
export async function reconcileDeliveryQueueMedia(params: {
  referencedIds: ReadonlySet<string>;
  stateDir?: string;
}): Promise<void> {
  const dir = resolveStoreDir(params.stateDir);
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    throw error;
  });
  const store = openStore(DEFAULT_MAX_BYTES, params.stateDir);
  await Promise.allSettled(
    entries.map(async (entry) => {
      if (!entry.isFile() || params.referencedIds.has(entry.name) || activeLeases.has(entry.name)) {
        return;
      }
      await store.remove(entry.name);
    }),
  );
}
