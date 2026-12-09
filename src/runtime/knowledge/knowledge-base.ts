// Project-scoped immutable source bytes and versioned provenance. Search indexes are derived data.
import * as fs from "node:fs";
import * as path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { TextDecoder } from "node:util";
import { isUtf8 } from "node:buffer";
import { DatabaseSync } from "node:sqlite";

type Status = "included" | "withdrawn" | "missing";

type HistoryEntry = {
  version: number;
  revision: number;
  hash: string;
  status: Status;
  changedAt: string;
  reason?: string;
  path: string;
  originPath?: string;
  documentDate: string | null;
  eventDates: string[];
  topics: string[];
};

type Source = {
  datasetId: string;
  sourceId: string;
  path: string;
  originPath?: string;
  documentDate: string | null;
  eventDates: string[];
  topics: string[];
  status: Status;
  hash: string;
  version: number;
  revision: number;
  importedAt: string;
  history: HistoryEntry[];
};

type Registry = { projectId: string; datasets: Record<string, Record<string, Source>> };

export type Citation = {
  projectId: string;
  datasetId: string;
  sourceId: string;
  version: number;
  hash: string;
  revision: number;
  startLine: number;
  endLine: number;
  text: string;
};

type SearchOptions = {
  datasetId: string;
  query: string;
  sourceIds?: string[];
  topics?: string[];
  limit?: number;
  permittedSourceIds?: string[];
};

type RegisterOptions = {
  datasetId: string;
  sourceId: string;
  path: string;
  bytes: Buffer;
  documentDate?: string | null;
  eventDates?: string[];
  topics?: string[];
  originPath?: string;
  expectedRevision?: number;
  immutablePath?: boolean;
  status?: "withdrawn";
};

type Index = {
  lines: Record<string, string[]>;
  postings: Record<string, string[]>;
  topics: Record<string, string[]>;
  sourceIds: string[];
};

const MAX_BYTES = 4 * 1024 * 1024;
const MAX_DATASET_BYTES = 8 * 1024 * 1024;
const MAX_REGISTRY = 16 * 1024 * 1024;
const MAX_CACHE = 48 * 1024 * 1024;
const MAX_SOURCES = 64;
const MAX_CHUNKS = 12000;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function digest(value: Buffer | string): string {
  return createHash("sha256").update(value).digest("hex");
}

function identifier(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length > 80 ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value) ||
    value === "." ||
    value.includes("..")
  ) throw new Error("Invalid identifier");
  return value;
}

function relative(value: unknown): string {
  if (
    typeof value !== "string" ||
    !value ||
    value.length > 1024 ||
    value.includes("\\") ||
    value.includes(":") ||
    value.includes("\0") ||
    value.startsWith("/") ||
    value.split("/").some(part => !part || part === "." || part === "..")
  ) throw new Error("Invalid relative provenance path");
  return value;
}

function origin(value: unknown): string {
  if (
    typeof value !== "string" ||
    !value ||
    value.length > 1024 ||
    /[\u0000-\u001f\u007f-\u009f]/u.test(value)
  ) throw new Error("Invalid origin provenance");
  return value;
}

function date(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
    Number.isNaN(Date.parse(value)) ||
    new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) !== value
  ) throw new Error("Invalid date");
  return value;
}

function labels(value: unknown, maxLength: number): string[] {
  if (!Array.isArray(value) || value.length > 32) throw new Error("Invalid labels");
  return value.map(item => {
    if (
      typeof item !== "string" ||
      !item.trim() ||
      item.length > maxLength ||
      /[\u0000-\u001f\u007f]/u.test(item)
    ) throw new Error("Invalid label");
    return item;
  });
}

function hash(value: unknown): string {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value))
    throw new Error("Invalid content hash");
  return value;
}

function positive(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1)
    throw new Error("Invalid sequence number");
  return value as number;
}

function plain(value: unknown): value is Record<string, any> {
  return value !== null && typeof value === "object" &&
    !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
}

function stringArrayMap(value: unknown): value is Record<string, string[]> {
  return plain(value) && Object.values(value).every(items =>
    Array.isArray(items) && items.every(item => typeof item === "string"));
}

function own(object: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function status(value: unknown): Status {
  if (value !== "included" && value !== "withdrawn" && value !== "missing")
    throw new Error("Invalid status");
  return value;
}

function metadata(
  value: Record<string, any>,
): Omit<HistoryEntry, "version" | "revision" | "hash" | "status" | "changedAt" | "reason"> {
  const result: ReturnType<typeof metadata> = {
    path: relative(value.path),
    documentDate: date(value.documentDate),
    eventDates: labels(value.eventDates, 10).map(item => date(item) as string),
    topics: labels(value.topics, 100),
  };
  if (value.originPath !== undefined) result.originPath = origin(value.originPath);
  return result;
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function indexTokens(text: string): Set<string> {
  const tokens = new Set<string>();
  for (const word of text.match(/[A-Za-z0-9]+/g) ?? [])
    tokens.add(`e:${word.toLowerCase()}`);
  for (const run of text.match(/[\p{Script=Han}]+/gu) ?? []) {
    const chars = Array.from(run);
    for (let i = 0; i < chars.length; i++) {
      tokens.add(`h:${chars[i]}`);
      if (i + 1 < chars.length) tokens.add(`h:${chars[i]}${chars[i + 1]}`);
    }
  }
  return tokens;
}

function queryTokens(terms: string[]): string[] {
  const tokens = new Set<string>();
  for (const term of terms) {
    if (!/\p{Script=Han}/u.test(term)) {
      tokens.add(`e:${term.toLowerCase()}`);
    } else {
      const chars = Array.from(term);
      if (chars.length === 1) tokens.add(`h:${chars[0]}`);
      else for (let i = 0; i + 1 < chars.length; i++)
        tokens.add(`h:${chars[i]}${chars[i + 1]}`);
    }
  }
  return [...tokens];
}

/** Registry and immutable bytes are authoritative; the index is disposable. */
export class KnowledgeBase {
  private readonly root: string;
  private rootReady = false;
  private readonly projectId: string;
  private lockHeld = false;
  private publishOwner?: () => void;
  // One bounded, locally derived index. Disk cache is never trusted as source truth.
  private cachedIndex?: { key: string; index: Index };

  constructor(directory: string, projectId: string) {
    if (typeof directory !== "string" || !directory) throw new Error("Invalid directory");
    this.projectId = identifier(projectId);
    this.root = path.join(path.resolve(directory), this.projectId);
    const existed = !!this.checked(this.root, true);
    this.ensureDirectory(this.root);
    this.rootReady = true;
    this.withLock(() => {
      if (this.checked(this.registryPath(), false)) {
        this.readRegistry();
      } else if (existed) {
        throw new Error("Existing knowledge-base store has no registry");
      } else {
        const registry: Registry = {
          projectId: this.projectId, datasets: Object.create(null),
        };
        this.atomic(this.registryPath(), JSON.stringify(registry));
      }
    });
  }

  private checked(location: string, directory: boolean): fs.Stats | null {
    let current = path.parse(location).root;
    const below = this.rootReady ? path.relative(this.root, location) : undefined;
    if (below !== undefined && !below.startsWith("..") && !path.isAbsolute(below)) {
      // Inside the store: one realpath comparison of the root rejects a link at the root or any
      // ancestor (the JS realpath changes a path only where it resolves a link), replacing an lstat
      // walk from the drive root on every call. The walk below the root is unchanged.
      let root: fs.Stats;
      try {
        root = fs.lstatSync(this.root);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
      if (root.isSymbolicLink()) throw new Error("Unsafe knowledge-base storage link");
      if (!root.isDirectory()) throw new Error("Unexpected knowledge-base storage type");
      const fold = (p: string) => process.platform === "win32" ? p.toLowerCase() : p;
      if (fold(fs.realpathSync(this.root)) !== fold(this.root)) throw new Error("Unsafe knowledge-base storage link");
      current = this.root;
    }
    const parts = path.relative(current, location).split(path.sep).filter(Boolean);
    for (let i = 0; i < parts.length; i++) {
      current = path.join(current, parts[i]!);
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(current);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
      if (stat.isSymbolicLink() || (stat.isFile() && stat.nlink !== 1))
        throw new Error("Unsafe knowledge-base storage link");
      if (i < parts.length - 1 && !stat.isDirectory())
        throw new Error("Unsafe knowledge-base storage parent");
      if (i === parts.length - 1 &&
          !(directory ? stat.isDirectory() : stat.isFile()))
        throw new Error("Unexpected knowledge-base storage type");
    }
    return fs.lstatSync(location);
  }

  private ensureDirectory(location: string): void {
    if (this.checked(location, true)) return;
    const parent = path.dirname(location);
    if (parent === location) throw new Error("Unavailable storage root");
    this.ensureDirectory(parent);
    try {
      fs.mkdirSync(location, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    if (!this.checked(location, true)) throw new Error("Storage directory disappeared");
  }

  private readFile(location: string, max: number): Buffer | null {
    const stat = this.checked(location, false);
    if (!stat) return null;
    if (stat.size > max) throw new Error("Oversized knowledge-base file");
    const fd = fs.openSync(location, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const opened = fs.fstatSync(fd);
      if (!opened.isFile() || opened.nlink !== 1 || opened.size > max ||
          opened.dev !== stat.dev || opened.ino !== stat.ino)
        throw new Error("Knowledge-base file changed during read");
      return fs.readFileSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  }

  /** Durability boundary also used by offline process-crash tests. */
  private fsync(fd: number): void { fs.fsyncSync(fd); }

  private atomic(location: string, bytes: Buffer | string): void {
    if (!this.lockHeld) return this.withLock(() => this.atomic(location, bytes));
    this.publishOwner?.();
    this.ensureDirectory(path.dirname(location));
    this.checked(location, false);
    const tmp = `${location}.${randomBytes(12).toString("hex")}.tmp`;
    const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT |
      fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    try {
      fs.writeFileSync(fd, bytes);
      this.fsync(fd);
    } finally {
      fs.closeSync(fd);
    }
    try {
      this.checked(location, false);
      fs.renameSync(tmp, location);
      if (process.platform !== "win32") {
        const dir = fs.openSync(path.dirname(location), fs.constants.O_RDONLY);
        try { this.fsync(dir); } finally { fs.closeSync(dir); }
      }
    } finally {
      if (this.checked(tmp, false)) fs.unlinkSync(tmp);
    }
  }

  private registryPath(): string {
    return path.join(this.root, "registry.json");
  }

  private blobPath(datasetId: string, sourceId: string, contentHash: string): string {
    return path.join(this.root, "blobs", datasetId, sourceId, contentHash);
  }

  private cachePath(datasetId: string): string {
    return path.join(this.root, "cache", `${datasetId}.json`);
  }

  private readRegistry(): Registry {
    const raw = this.readFile(this.registryPath(), MAX_REGISTRY);
    if (!raw) throw new Error("Missing authoritative knowledge-base registry");
    let registry: unknown;
    try { registry = JSON.parse(decoder.decode(raw)); }
    catch { throw new Error("Corrupt authoritative knowledge-base registry"); }
    if (!plain(registry) || registry.projectId !== this.projectId ||
        !plain(registry.datasets)) throw new Error("Corrupt authoritative knowledge-base registry");
    for (const [datasetId, sources] of Object.entries(registry.datasets)) {
      identifier(datasetId);
      if (!plain(sources) || Object.keys(sources).length > MAX_SOURCES)
        throw new Error("Corrupt registry dataset");
      for (const [sourceId, entry] of Object.entries(sources)) {
        identifier(sourceId);
        if (!plain(entry) || entry.datasetId !== datasetId ||
            entry.sourceId !== sourceId || typeof entry.importedAt !== "string" ||
            !Array.isArray(entry.history) || !entry.history.length ||
            entry.history.length > 10000)
          throw new Error("Corrupt registry source");
        const current = metadata(entry);
        const version = positive(entry.version);
        const revision = positive(entry.revision);
        const contentHash = hash(entry.hash);
        const state = status(entry.status);
        let previousRevision = 0;
        let previousVersion = 0;
        for (const item of entry.history) {
          if (!plain(item)) throw new Error("Corrupt source history");
          metadata(item);
          positive(item.version);
          positive(item.revision);
          hash(item.hash);
          status(item.status);
          if (typeof item.changedAt !== "string" ||
              (item.reason !== undefined &&
               (typeof item.reason !== "string" || item.reason.length > 500)) ||
              item.revision !== previousRevision + 1 ||
              (item.version !== previousVersion &&
               item.version !== previousVersion + 1))
            throw new Error("Corrupt source history");
          previousRevision = item.revision;
          previousVersion = item.version;
        }
        const last = entry.history[entry.history.length - 1];
        if (revision !== previousRevision || version !== previousVersion ||
            !same(current, metadata(last)) || contentHash !== last.hash ||
            state !== last.status)
          throw new Error("Corrupt current source metadata");
      }
    }
    return registry as Registry;
  }

  private withLock<T>(operation: () => T): T {
    // OS byte-range locks serialize writers AND owner recovery. Registry/blobs
    // remain authoritative; no compare/unlink race or time-based stale deletion.
    const location = path.join(this.root, ".lock"), coordinator = location + ".sqlite";
    const existed = !!this.checked(coordinator, false);
    for (const suffix of ["-journal", "-wal", "-shm"]) this.checked(coordinator + suffix, false);
    const db = new DatabaseSync(coordinator);
    let held = false, owner: {schema:number;pid:number;token:string} | undefined;
    try {
      db.exec("PRAGMA busy_timeout=5000");
      const integrity = db.prepare("PRAGMA quick_check").all();
      if (integrity.length !== 1 || integrity[0]?.quick_check !== "ok")
        throw new Error("Damaged knowledge-base writer coordinator");
      if (existed) db.prepare("SELECT singleton FROM writer_gate LIMIT 1").all();
      db.exec("PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL");
      try { db.exec("BEGIN IMMEDIATE"); held = true; }
      catch (error) {
        if (/busy|locked/i.test(String(error))) throw new Error("Knowledge-base writer is busy");
        throw error;
      }
      if (!existed) {
        db.exec("CREATE TABLE IF NOT EXISTS writer_gate(singleton INTEGER PRIMARY KEY CHECK(singleton=1)); COMMIT");
        held = false;
        db.exec("BEGIN IMMEDIATE"); held = true;
      }
      this.lockHeld = true;
      if (this.checked(location, false)) {
        const bytes = this.readFile(location, 4096)!;
        let prior: {schema?:unknown;pid?:unknown;token?:unknown};
        try { prior = JSON.parse(bytes.toString("utf8")); }
        catch { throw new Error("Unverifiable legacy knowledge-base lock; evidence retained"); }
        if (!prior || prior.schema !== 1 || typeof prior.pid !== "number" || !Number.isSafeInteger(prior.pid) || prior.pid < 1 ||
            typeof prior.token !== "string" || !/^[a-f0-9]{32}$/.test(prior.token))
          throw new Error("Unverifiable knowledge-base lock owner; evidence retained");
        let dead = false;
        try { process.kill(prior.pid, 0); }
        catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") dead = true; else throw error; }
        if (!dead) throw new Error("Knowledge-base writer is busy: owner alive or PID reused");
        this.readRegistry();
        this.atomic(path.join(this.root, ".lock.dead-" + prior.token + ".json"), bytes);
        fs.unlinkSync(location);
      }
      // No-op sync holds the OS gate without redundant durability work.
      // Publish owner BEFORE the first actual file mutation.
      this.publishOwner = () => {
        this.publishOwner = undefined;
        owner = {schema:1,pid:process.pid,token:randomBytes(16).toString("hex")};
        this.atomic(location, JSON.stringify(owner));
      };
      return operation();
    } finally {
      try {
        if (held && owner && this.checked(location, false) &&
            this.readFile(location, 4096)!.toString("utf8") === JSON.stringify(owner)) fs.unlinkSync(location);
      } finally {
        this.publishOwner = undefined; this.lockHeld = false;
        try { if (held) db.exec("ROLLBACK"); } finally { db.close(); }
      }
    }
  }

  private locked<T>(operation: (registry: Registry) => T): T {
    return this.withLock(() => operation(this.readRegistry()));
  }

  private commit(registry: Registry): void {
    const serialized = JSON.stringify(registry);
    if (Buffer.byteLength(serialized) > MAX_REGISTRY || Object.values(registry.datasets).some(sources =>
      Object.values(sources).some(source => source.history.length > 10000)))
      throw new Error("Authoritative registry capacity exceeded");
    this.atomic(this.registryPath(), serialized);
  }

  private bytes(source: Source): Buffer {
    const raw = this.readFile(
      this.blobPath(source.datasetId, source.sourceId, source.hash), MAX_BYTES,
    );
    if (!raw || digest(raw) !== source.hash)
      throw new Error("Missing or corrupt authoritative source bytes");
    // Validate bytes without allocating discarded source text; retain decoder errors.
    if (!isUtf8(raw)) decoder.decode(raw);
    return raw;
  }

  register(input: RegisterOptions): void {
    const datasetId = identifier(input.datasetId);
    const sourceId = identifier(input.sourceId);
    if (!Buffer.isBuffer(input.bytes) || input.bytes.length > MAX_BYTES)
      throw new Error("Invalid source bytes");
    if (!isUtf8(input.bytes)) decoder.decode(input.bytes);
    const nextMetadata = metadata({
      path: input.path,
      originPath: input.originPath,
      documentDate: input.documentDate ?? null,
      eventDates: input.eventDates ?? [],
      topics: input.topics ?? [],
    });
    const contentHash = digest(input.bytes);
    this.locked(registry => {
      const sources = own(registry.datasets, datasetId)
        ? registry.datasets[datasetId]
        : (registry.datasets[datasetId] = Object.create(null));
      const prior = own(sources, sourceId) ? sources[sourceId] : undefined;
      if (input.expectedRevision !== undefined &&
          (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0 ||
           (prior?.revision ?? 0) !== input.expectedRevision))
        throw new Error("knowledge-source-revision-conflict");
      if (input.immutablePath && prior && input.expectedRevision === undefined)
        throw new Error("knowledge-source-expected-revision-required");
      if (input.immutablePath && prior && prior.path !== nextMetadata.path)
        throw new Error("knowledge-source-path-conflict");
      if (!prior && Object.keys(sources).length >= MAX_SOURCES)
        throw new Error("Dataset source limit exceeded");
      if (prior) this.bytes(prior);
      const changedBytes = !prior || prior.hash !== contentHash;
      const nextStatus: Status = prior?.status === "withdrawn" || input.status === "withdrawn" ? "withdrawn" : "included";
      if (prior && !changedBytes && prior.status === nextStatus &&
          same(metadata(prior), nextMetadata)) return;

      const location = this.blobPath(datasetId, sourceId, contentHash);
      const existing = this.readFile(location, MAX_BYTES);
      if (existing && digest(existing) !== contentHash)
        throw new Error("Corrupt immutable source bytes");
      if (!existing) this.atomic(location, input.bytes);

      const now = new Date().toISOString();
      const version = prior ? prior.version + (changedBytes ? 1 : 0) : 1;
      const revision = prior ? prior.revision + 1 : 1;
      const event: HistoryEntry = {
        ...nextMetadata, hash: contentHash, version, revision,
        status: nextStatus, changedAt: now,
      };
      sources[sourceId] = {
        datasetId, sourceId, ...nextMetadata, status: nextStatus,
        hash: contentHash, version, revision,
        importedAt: prior?.importedAt ?? now,
        history: [...(prior?.history ?? []), event],
      };
      this.commit(registry);
    });
  }

  private changeStatus(datasetId: string, sourceId: string, next: Status, reason?: string, expectedRevision?: number): void {
    datasetId = identifier(datasetId);
    sourceId = identifier(sourceId);
    this.locked(registry => {
      const sources = own(registry.datasets, datasetId)
        ? registry.datasets[datasetId] : undefined;
      const source = sources && own(sources, sourceId) ? sources[sourceId] : undefined;
      if (!source) throw new Error("Unknown source");
      if (expectedRevision !== undefined && source.revision !== positive(expectedRevision))
        throw new Error("knowledge-source-revision-conflict");
      this.bytes(source);
      if (source.status === next || (source.status === "withdrawn" && next === "missing"))
        return;
      const event: HistoryEntry = {
        ...metadata(source), hash: source.hash, version: source.version,
        revision: source.revision + 1, status: next,
        changedAt: new Date().toISOString(), ...(reason === undefined ? {} : { reason }),
      };
      source.status = next;
      source.revision++;
      source.history.push(event);
      this.commit(registry);
    });
  }

  withdraw(datasetId: string, sourceId: string, reason: string, expectedRevision?: number): void {
    if (typeof reason !== "string" || !reason.trim() || reason.length > 500)
      throw new Error("Invalid withdrawal reason");
    this.changeStatus(datasetId, sourceId, "withdrawn", reason, expectedRevision);
  }

  markMissing(datasetId: string, sourceId: string, expectedRevision?: number): void {
    this.changeStatus(datasetId, sourceId, "missing", undefined, expectedRevision);
  }

  datasets(): string[] { return Object.keys(this.readRegistry().datasets).sort(); }

  /** Metadata discovery does not load archived bytes or grant permission to read them. */
  metadata(datasetId: string): Source[] {
    const registry = this.readRegistry();
    const id = identifier(datasetId);
    const sources = own(registry.datasets, id) ? registry.datasets[id]! : {};
    return Object.keys(sources).sort().map(sourceId => {
      const source = sources[sourceId]!;
      return JSON.parse(JSON.stringify(source)) as Source;
    });
  }

  list(datasetId: string, permittedSourceIds?: string[]): Source[] {
    return this.metadata(datasetId).filter(source => permittedSourceIds === undefined || permittedSourceIds.includes(source.sourceId))
      .map(source => { this.bytes(source); return source; });
  }

  /** Host bridge for pinned input versions. Admission is still the caller's responsibility;
   * this verifies an included immutable blob and never follows a caller-supplied OS path. */
  readSourceBytes(input:{datasetId:string;sourceId:string;version:number;hash:string;permittedSourceIds?:string[]}):Buffer {
    const datasetId=identifier(input.datasetId),sourceId=identifier(input.sourceId);
    if(!Number.isSafeInteger(input.version)||input.version<1||typeof input.hash!=='string'||!/^[a-f0-9]{64}$/.test(input.hash))
      throw Error('invalid-knowledge-blob-reference');
    const source=this.metadata(datasetId).find(source=>source.sourceId===sourceId);
    if(!source||source.status!=='included'||source.version!==input.version||source.hash!==input.hash||
      (input.permittedSourceIds!==undefined&&!input.permittedSourceIds.includes(sourceId)))throw Error('knowledge-blob-not-readable');
    return this.bytes(source);
  }
  private lines(source: Source, raw = this.bytes(source)): string[] {
    const text = decoder.decode(raw);
    if (!text) return [];
    const lines = text.match(/[^\r\n]*(?:\r\n|\r|\n|$)/g) ?? [];
    if (lines[lines.length - 1] === "") lines.pop();
    return lines;
  }

  private derive(sources: Source[]): Index {
    const result: Index = {
      lines: Object.create(null),
      postings: Object.create(null),
      topics: Object.create(null),
      sourceIds: [],
    };
    let totalBytes = 0;
    let chunks = 0;
    for (const source of sources) {
      if (source.status !== "included") continue;
      const raw = this.bytes(source);
      totalBytes += raw.length;
      if (totalBytes > MAX_DATASET_BYTES)
        throw new Error("Indexed dataset byte limit exceeded");
      const lines = this.lines(source, raw);
      result.lines[source.sourceId] = lines;
      result.sourceIds.push(source.sourceId);
      for (const topic of source.topics) {
        const ids = result.topics[topic] ?? (result.topics[topic] = []);
        if (!ids.includes(source.sourceId)) ids.push(source.sourceId);
      }
      for (let i = 0; i < lines.length; i++) {
        if (++chunks > MAX_CHUNKS) throw new Error("Indexed chunk limit exceeded");
        const key = `${source.sourceId}:${i}`;
        const chunk = lines.slice(i, i + 3).join("");
        for (const token of indexTokens(chunk)) {
          (result.postings[token] ?? (result.postings[token] = [])).push(key);
        }
      }
    }
    return result;
  }

  private indexed(datasetId: string, sources: Source[], scope?: string[], forceDerive = false): Index {
    const sortedScope = scope === undefined ? null : [...scope].sort();
    const key = digest(JSON.stringify({datasetId, scope: sortedScope,
      sources: sources.map(s => ({id:s.sourceId, version:s.version, revision:s.revision,
        hash:s.hash, status:s.status, topics:s.topics}))}));
    const location = sortedScope === null ? this.cachePath(datasetId) :
      path.join(this.root, "cache", `${datasetId}.scope-${digest(JSON.stringify(sortedScope))}.json`);
    if (this.cachedIndex?.key === key) {
      // These are mutable user sources, not fixed qualification assets. A blob
      // changed outside the registry must still invalidate reads before reuse.
      for (const source of sources) if (source.status === "included") this.bytes(source);
      return this.cachedIndex.index;
    }
    if (!forceDerive) {
      let index: Index | undefined;
      try {
        const raw = this.readFile(location, MAX_CACHE);
        const cached: unknown = raw && JSON.parse(decoder.decode(raw));
        if (plain(cached) && cached.key === key && typeof cached.digest === "string") {
          const candidate: unknown = cached.index;
          const sourceIds = sources.filter(s => s.status === "included").map(s => s.sourceId);
          if (plain(candidate) && stringArrayMap(candidate.lines) &&
              stringArrayMap(candidate.postings) && stringArrayMap(candidate.topics) &&
              same(candidate.sourceIds, sourceIds) && sourceIds.every(id => own(candidate.lines, id)) &&
              cached.digest === digest(JSON.stringify(candidate))) {
            index = candidate as Index;
          }
        }
      } catch {
        // An unreadable or malformed cache can be reconstructed from source blobs.
      }
      if (index) {
        for (const source of sources) if (source.status === "included") this.bytes(source);
        this.cachedIndex = { key, index };
        return index;
      }
    }
    const derived = this.derive(sources);
    const canonical = JSON.stringify(derived);
    const serialized = `{"key":"${key}","digest":"${digest(canonical)}","index":${canonical}}`;
    if (Buffer.byteLength(serialized) > MAX_CACHE)
      throw new Error("Derived index limit exceeded");
    this.atomic(location, serialized);
    this.cachedIndex = {key, index: derived};
    return derived;
  }

  search(options: SearchOptions): { hits: Citation[]; noAnswer: boolean } {
    const datasetId = identifier(options.datasetId);
    if (typeof options.query !== "string" || options.query.length > 500 ||
        !options.query.trim()) throw new Error("Invalid query");
    const limit = options.limit ?? 10;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50)
      throw new Error("Invalid result limit");
    const sourceIds = options.sourceIds?.map(identifier);
    if (sourceIds && sourceIds.length > 100) throw new Error("Too many source filters");
    const topics = options.topics === undefined ? undefined : labels(options.topics, 100);
    const terms = options.query.match(/[\p{Script=Han}]+|[A-Za-z0-9]+/gu) ?? [];
    if (!terms.length || terms.length > 30) throw new Error("Invalid query terms");
    const matches = (text: string, term: string): boolean => {
      if (/\p{Script=Han}/u.test(term)) return text.includes(term);
      const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return new RegExp(`(?<![A-Za-z0-9])${escaped}(?![A-Za-z0-9])`, "iu").test(text);
    };

    const registry = this.readRegistry();
    const dataset = own(registry.datasets, datasetId) ? registry.datasets[datasetId] : {};
    const sources = Object.values(dataset ?? {})
      .filter(source => options.permittedSourceIds === undefined || options.permittedSourceIds.includes(source.sourceId))
      .sort((a, b) => a.sourceId.localeCompare(b.sourceId));
    const index = this.indexed(datasetId, sources, options.permittedSourceIds);
    const tokenLists = queryTokens(terms).map(token => index.postings[token] ?? []);
    const candidates = tokenLists.length
      ? tokenLists.reduce<Set<string>>((intersection, list, position) => {
          const entries = new Set(list);
          return position === 0 ? entries :
            new Set([...intersection].filter(key => entries.has(key)));
        }, new Set<string>())
      : new Set<string>();
    const permitted = new Set(index.sourceIds.filter(sourceId => {
      return (!sourceIds || sourceIds.includes(sourceId)) &&
        (!topics || topics.every(topic =>
          own(index.topics, topic) && index.topics[topic]!.includes(sourceId)));
    }));

    const ranked: { hit: Citation; score: number }[] = [];
    for (const key of candidates) {
      const split = key.lastIndexOf(":");
      const sourceId = key.slice(0, split);
      if (!permitted.has(sourceId)) continue;
      const i = Number(key.slice(split + 1));
      const source = dataset![sourceId]!;
      const lines = index.lines[sourceId]!;
      const end = Math.min(i + 3, lines.length);
      const chunk = lines.slice(i, end).join("");
      if (!terms.every(term => matches(chunk, term))) continue;
      ranked.push({
        score: terms.every(term => matches(lines[i]!, term)) ? 2 : 1,
        hit: {
          projectId: this.projectId, datasetId, sourceId,
          version: source.version, hash: source.hash, revision: source.revision,
          startLine: i + 1, endLine: end, text: chunk,
        },
      });
    }
    ranked.sort((a, b) => b.score - a.score ||
      a.hit.sourceId.localeCompare(b.hit.sourceId) ||
      a.hit.startLine - b.hit.startLine);
    const hits = ranked.slice(0, limit).map(item => item.hit);
    return { hits, noAnswer: hits.length === 0 };
  }

  rebuild(datasetId: string, permittedSourceIds?: string[]): void {
    datasetId = identifier(datasetId);
    const registry = this.readRegistry();
    const dataset = own(registry.datasets, datasetId) ? registry.datasets[datasetId] : {};
    const sources = Object.values(dataset ?? {}).filter(source => permittedSourceIds === undefined || permittedSourceIds.includes(source.sourceId));
    this.cachedIndex = undefined;
    this.indexed(datasetId, sources.sort((a,b)=>a.sourceId.localeCompare(b.sourceId)), permittedSourceIds, true);
  }

  validateCitation(citation: Citation): boolean {
    try {
      if (!plain(citation) || citation.projectId !== this.projectId) return false;
      const datasetId = identifier(citation.datasetId);
      const sourceId = identifier(citation.sourceId);
      const registry = this.readRegistry();
      const dataset = own(registry.datasets, datasetId)
        ? registry.datasets[datasetId] : undefined;
      const source = dataset && own(dataset, sourceId) ? dataset[sourceId] : undefined;
      if (!source || source.status !== "included" ||
          source.version !== citation.version ||
          source.revision !== citation.revision ||
          source.hash !== citation.hash ||
          !Number.isSafeInteger(citation.startLine) ||
          !Number.isSafeInteger(citation.endLine) ||
          citation.startLine < 1 || citation.endLine < citation.startLine)
        return false;
      const lines = this.lines(source);
      return citation.endLine <= lines.length &&
        citation.text === lines.slice(citation.startLine - 1, citation.endLine).join("");
    } catch {
      return false;
    }
  }

  snapshot(datasetId: string, permittedSourceIds?: string[]): string {
    const sources = this.list(identifier(datasetId), permittedSourceIds);
    return digest(JSON.stringify({
      projectId: this.projectId,
      datasetId,
      sources: sources.map(source => ({
        sourceId: source.sourceId,
        hash: source.hash,
        version: source.version,
        revision: source.revision,
        status: source.status,
        metadata: metadata(source),
      })),
    }));
  }
}
