import type { LocalModelSpec } from "./modelCatalog";

const OPFS_DIR_NAME = "gdet-models";
const CACHE_API_NAME = "gdet-models-v1";

export class ModelIntegrityError extends Error {
  public readonly expectedSha256: string;
  public readonly actualSha256: string;

  constructor(expectedSha256: string, actualSha256: string) {
    super(`SHA-256 mismatch: expected ${expectedSha256}, got ${actualSha256}`);
    this.name = "ModelIntegrityError";
    this.expectedSha256 = expectedSha256;
    this.actualSha256 = actualSha256;
  }
}

export interface ModelDownloadProgress {
  loadedBytes: number;
  totalBytes: number;
  percent: number;
}

export interface CachedModelInfo {
  cached: boolean;
  sizeBytes: number;
}

export interface ModelCacheStorage {
  getInfo: (key: string) => Promise<CachedModelInfo>;
  read: (key: string) => Promise<Uint8Array | null>;
  write: (key: string, bytes: Uint8Array) => Promise<void>;
  remove: (key: string) => Promise<void>;
}

export function formatBytesMb(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 MB";
  return `${Math.round(bytes / (1024 * 1024))} MB`;
}

export async function computeSha256Hex(bytes: Uint8Array): Promise<string> {
  if (typeof crypto === "undefined" || !crypto.subtle) {
    throw new Error("Web Crypto API indisponível para validação SHA-256");
  }
  const buffer = bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer;
  const digest = await crypto.subtle.digest("SHA-256", buffer);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function verifyModelSha256(
  bytes: Uint8Array,
  expectedSha256: string,
): Promise<void> {
  const actual = await computeSha256Hex(bytes);
  if (actual.toLowerCase() !== expectedSha256.toLowerCase()) {
    throw new ModelIntegrityError(expectedSha256.toLowerCase(), actual.toLowerCase());
  }
}

function createOpfsStorage(): ModelCacheStorage | null {
  if (
    typeof navigator === "undefined" ||
    !navigator.storage ||
    typeof navigator.storage.getDirectory !== "function"
  ) {
    return null;
  }

  async function getDir(create: boolean): Promise<FileSystemDirectoryHandle | null> {
    try {
      const root = await navigator.storage.getDirectory();
      return await root.getDirectoryHandle(OPFS_DIR_NAME, { create });
    } catch {
      return null;
    }
  }

  return {
    async getInfo(key) {
      const dir = await getDir(false);
      if (!dir) return { cached: false, sizeBytes: 0 };
      try {
        const handle = await dir.getFileHandle(key);
        const file = await handle.getFile();
        return { cached: true, sizeBytes: file.size };
      } catch {
        return { cached: false, sizeBytes: 0 };
      }
    },
    async read(key) {
      const dir = await getDir(false);
      if (!dir) return null;
      try {
        const handle = await dir.getFileHandle(key);
        const file = await handle.getFile();
        return new Uint8Array(await file.arrayBuffer());
      } catch {
        return null;
      }
    },
    async write(key, bytes) {
      const dir = await getDir(true);
      if (!dir) throw new Error("OPFS indisponível");
      const handle = await dir.getFileHandle(key, { create: true });
      const writable = await handle.createWritable();
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      await writable.write(copy);
      await writable.close();
    },
    async remove(key) {
      const dir = await getDir(false);
      if (!dir) return;
      try {
        await dir.removeEntry(key);
      } catch {
        // já ausente
      }
    },
  };
}

function createCacheApiStorage(): ModelCacheStorage | null {
  if (typeof caches === "undefined" || typeof caches.open !== "function") {
    return null;
  }

  const keyUrl = (key: string) => `https://gdet.local-models.invalid/${encodeURIComponent(key)}`;

  return {
    async getInfo(key) {
      try {
        const cache = await caches.open(CACHE_API_NAME);
        const resp = await cache.match(keyUrl(key));
        if (!resp) return { cached: false, sizeBytes: 0 };
        const buf = await resp.arrayBuffer();
        return { cached: true, sizeBytes: buf.byteLength };
      } catch {
        return { cached: false, sizeBytes: 0 };
      }
    },
    async read(key) {
      try {
        const cache = await caches.open(CACHE_API_NAME);
        const resp = await cache.match(keyUrl(key));
        if (!resp) return null;
        return new Uint8Array(await resp.arrayBuffer());
      } catch {
        return null;
      }
    },
    async write(key, bytes) {
      const cache = await caches.open(CACHE_API_NAME);
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      await cache.put(
        keyUrl(key),
        new Response(copy, {
          headers: { "Content-Type": "application/octet-stream" },
        }),
      );
    },
    async remove(key) {
      try {
        const cache = await caches.open(CACHE_API_NAME);
        await cache.delete(keyUrl(key));
      } catch {
        // já ausente
      }
    },
  };
}

function createMemoryFallbackStorage(): ModelCacheStorage {
  const map = new Map<string, Uint8Array>();
  return {
    async getInfo(key) {
      const found = map.get(key);
      return found ? { cached: true, sizeBytes: found.byteLength } : { cached: false, sizeBytes: 0 };
    },
    async read(key) {
      return map.get(key) ?? null;
    },
    async write(key, bytes) {
      map.set(key, bytes.slice());
    },
    async remove(key) {
      map.delete(key);
    },
  };
}

let defaultStorage: ModelCacheStorage | null = null;

export function getDefaultModelStorage(): ModelCacheStorage {
  if (!defaultStorage) {
    defaultStorage =
      createOpfsStorage() ?? createCacheApiStorage() ?? createMemoryFallbackStorage();
  }
  return defaultStorage;
}

export async function getCachedModelInfo(
  spec: LocalModelSpec,
  storage: ModelCacheStorage = getDefaultModelStorage(),
): Promise<CachedModelInfo> {
  return storage.getInfo(spec.cacheKey);
}

export async function readCachedModel(
  spec: LocalModelSpec,
  storage: ModelCacheStorage = getDefaultModelStorage(),
): Promise<Uint8Array | null> {
  const bytes = await storage.read(spec.cacheKey);
  if (!bytes) return null;
  try {
    await verifyModelSha256(bytes, spec.sha256);
    return bytes;
  } catch {
    await storage.remove(spec.cacheKey);
    return null;
  }
}

export async function downloadAndCacheModel(
  spec: LocalModelSpec,
  options?: {
    storage?: ModelCacheStorage;
    onProgress?: (progress: ModelDownloadProgress) => void;
    signal?: AbortSignal;
    fetchImpl?: typeof fetch;
  },
): Promise<Uint8Array> {
  const storage = options?.storage ?? getDefaultModelStorage();
  const fetchFn = options?.fetchImpl ?? fetch;

  const existing = await readCachedModel(spec, storage);
  if (existing) {
    options?.onProgress?.({
      loadedBytes: existing.byteLength,
      totalBytes: existing.byteLength,
      percent: 100,
    });
    return existing;
  }

  const response = await fetchFn(spec.url, {
    signal: options?.signal,
    mode: "cors",
    credentials: "omit",
  });
  if (!response.ok) {
    throw new Error(`model download failed: HTTP ${response.status}`);
  }

  const headerLength = Number(response.headers.get("content-length") ?? "0");
  const totalBytes =
    Number.isFinite(headerLength) && headerLength > 0 ? headerLength : spec.sizeBytes;

  let merged: Uint8Array;
  if (response.body) {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let loadedBytes = 0;

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        loadedBytes += value.byteLength;
        const percent = Math.min(99, Math.round((loadedBytes / Math.max(1, totalBytes)) * 100));
        options?.onProgress?.({ loadedBytes, totalBytes, percent });
      }
    }

    merged = new Uint8Array(loadedBytes);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
  } else {
    merged = new Uint8Array(await response.arrayBuffer());
  }

  // Verifica SHA-256 ANTES de persistir no OPFS/Cache API.
  await verifyModelSha256(merged, spec.sha256);
  await storage.write(spec.cacheKey, merged);
  options?.onProgress?.({
    loadedBytes: merged.byteLength,
    totalBytes: merged.byteLength,
    percent: 100,
  });
  return merged;
}

export async function clearModelCache(
  spec: LocalModelSpec,
  storage: ModelCacheStorage = getDefaultModelStorage(),
): Promise<void> {
  await storage.remove(spec.cacheKey);
}
