import { DatabaseSync } from 'node:sqlite';

export interface TopicSource {
  ref: string;
  hash: string;
  quote: string;
}

export interface TopicInput {
  id: string;
  expectedVersion: number;
  scope: string;
  source: TopicSource;
  topics: string[];
  reason: string;
}

export interface TopicRecord {
  id: string;
  version: number;
  scope: string;
  source: TopicSource;
  topics: string[];
  reason: string;
}

export interface TopicMetadata {
  id: string;
  version: number;
  scope: string;
  topics: string[];
  sourceRef: string;
}

export interface TopicAccess { scopes: string[] }
export interface TopicReceipt { id: string; version: number }
export interface TopicPage<T> { items: T[]; total: number; nextOffset: number | null }
export interface TopicFindOptions {
  topic?: string;
  query?: string;
  offset?: number;
  limit?: number;
}

function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('Expected a JSON object');
  }
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) throw new TypeError('Expected a plain object');
  if (Object.getOwnPropertySymbols(value).length !== 0) throw new TypeError('Unexpected symbol key');
  for (const descriptor of Object.values(Object.getOwnPropertyDescriptors(value))) {
    if (!('value' in descriptor) || !descriptor.enumerable) throw new TypeError('Expected JSON data properties');
  }
  return value as Record<string, unknown>;
}

function shape(value: unknown, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  const result = object(value);
  const allowed = new Set([...required, ...optional]);
  if (Object.keys(result).some(key => !allowed.has(key)) ||
      required.some(key => !Object.prototype.hasOwnProperty.call(result, key))) {
    throw new TypeError('Unexpected or missing field');
  }
  return result;
}

function text(value: unknown, name: string, max?: number): string {
  if (typeof value !== 'string' || value.trim().length === 0 || (max !== undefined && value.length > max)) {
    throw new TypeError(`Invalid ${name}`);
  }
  return value;
}

function id(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_:-]{1,120}$/.test(value)) throw new TypeError('Invalid ID');
  return value;
}

function integer(value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new TypeError('Invalid integer');
  }
  return value;
}

function labels(value: unknown, maxCount?: number, maxLength?: number): string[] {
  if (!Array.isArray(value) || (maxCount !== undefined && value.length > maxCount)) {
    throw new TypeError('Invalid string array');
  }
  const result: string[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    const label = text(entry, 'label', maxLength);
    if (seen.has(label)) throw new TypeError('Duplicate label');
    seen.add(label);
    result.push(label);
  }
  return result;
}

function source(value: unknown): TopicSource {
  const data = shape(value, ['ref', 'hash', 'quote']);
  const ref = text(data.ref, 'source ref', 1000);
  if (typeof data.hash !== 'string' || !/^[a-f0-9]{64}$/.test(data.hash)) throw new TypeError('Invalid source hash');
  return { ref, hash: data.hash, quote: text(data.quote, 'source quote', 4000) };
}

function input(value: unknown): TopicInput {
  const data = shape(value, ['id', 'expectedVersion', 'scope', 'source', 'topics', 'reason']);
  // Rebuild in a fixed field order, without trimming or coercing original values.
  return {
    id: id(data.id),
    expectedVersion: integer(data.expectedVersion, 0),
    scope: text(data.scope, 'scope'),
    source: source(data.source),
    topics: labels(data.topics, 8, 60),
    reason: text(data.reason, 'reason', 1000),
  };
}

function scopes(value: unknown): Set<string> {
  const data = shape(value, ['scopes']);
  const list = labels(data.scopes);
  if (list.length === 0) throw new TypeError('At least one scope is required');
  return new Set(list);
}

function authorize(allowed: ReadonlySet<string>, scope: string): void {
  if (!allowed.has(scope)) throw new Error('Access denied');
}

function rowText(row: unknown, key: string): string {
  const value = object(row)[key];
  if (typeof value !== 'string') throw new Error('Invalid stored text');
  return value;
}

function rowInteger(row: unknown, key: string, min: number): number {
  return integer(object(row)[key], min);
}

function decodeRecord(row: unknown): TopicRecord {
  const parsed: unknown = JSON.parse(rowText(row, 'record'));
  const data = shape(parsed, ['id', 'version', 'scope', 'source', 'topics', 'reason']);
  return {
    id: id(data.id),
    version: integer(data.version, 1),
    scope: text(data.scope, 'scope'),
    source: source(data.source),
    topics: labels(data.topics, 8, 60),
    reason: text(data.reason, 'reason', 1000),
  };
}

function page<T>(items: T[], offset: number, limit: number): TopicPage<T> {
  const selected = items.slice(offset, offset + limit);
  const next = offset + selected.length;
  return { items: selected, total: items.length, nextOffset: next < items.length ? next : null };
}

/** Durable membership index; topic decisions and source authority belong to the host. */
export class ConversationTopics {
  private readonly db: DatabaseSync;
  private readonly verifySource: (source: Readonly<TopicSource>) => boolean;
  private closed = false;

  constructor(filename: string, options: { verifySource: (source: Readonly<TopicSource>) => boolean }) {
    text(filename, 'database filename');
    if (!options || typeof options.verifySource !== 'function') throw new TypeError('verifySource is required');
    this.verifySource = options.verifySource;
    this.db = new DatabaseSync(filename);
    try {
      this.db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
      this.transaction(() => {
        const version = rowInteger(this.db.prepare('PRAGMA user_version').get(), 'user_version', 0);
        if (version !== 0 && version !== 1) throw new Error('Unsupported topic index schema version');
        if (version === 0) {
          const existing = this.db.prepare("SELECT name FROM sqlite_master WHERE name NOT GLOB 'sqlite_*' LIMIT 1").get();
          if (existing !== undefined) throw new Error('Refusing to initialize an unversioned nonempty database');
          this.db.exec(`
            CREATE TABLE topic_current (
              id TEXT PRIMARY KEY NOT NULL,
              scope TEXT NOT NULL,
              version INTEGER NOT NULL CHECK (version > 0),
              record TEXT NOT NULL
            );
            CREATE INDEX topic_current_scope ON topic_current(scope, id);
            CREATE TABLE topic_versions (
              id TEXT NOT NULL REFERENCES topic_current(id),
              version INTEGER NOT NULL CHECK (version > 0),
              record TEXT NOT NULL,
              PRIMARY KEY (id, version)
            );
            CREATE TABLE topic_operations (
              operation_id TEXT PRIMARY KEY NOT NULL,
              payload TEXT NOT NULL,
              scope TEXT NOT NULL,
              record_id TEXT NOT NULL,
              version INTEGER NOT NULL,
              FOREIGN KEY (record_id, version) REFERENCES topic_versions(id, version)
            );
            PRAGMA user_version = 1;
          `);
        }
        // Fail closed on an incompatible schema; never drop or recreate stored state.
        this.db.prepare('SELECT id, scope, version, record FROM topic_current LIMIT 0').all();
        this.db.prepare('SELECT id, version, record FROM topic_versions LIMIT 0').all();
        this.db.prepare('SELECT operation_id, payload, scope, record_id, version FROM topic_operations LIMIT 0').all();
      });
    } catch (error) {
      this.db.close();
      this.closed = true;
      throw error;
    }
  }

  private assertOpen(): void {
    if (this.closed) throw new Error('Topic index is closed');
  }

  private transaction<T>(action: () => T): T {
    this.assertOpen();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = action();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* Preserve the original failure. */ }
      throw error;
    }
  }

  private current(recordId: string): TopicRecord | undefined {
    const row = this.db.prepare('SELECT record FROM topic_current WHERE id = ?').get(recordId);
    return row === undefined ? undefined : decodeRecord(row);
  }

  setTopics(operationId: unknown, value: unknown, access: unknown): TopicReceipt {
    this.assertOpen();
    const operation = id(operationId);
    const data = input(value);
    const allowed = scopes(access);
    authorize(allowed, data.scope);
    const payload = JSON.stringify(data);
    return this.transaction(() => {
      const replay = this.db.prepare('SELECT payload, scope, record_id, version FROM topic_operations WHERE operation_id = ?').get(operation);
      if (replay !== undefined) {
        // Check the stored receipt's scope, not just the caller-supplied payload.
        authorize(allowed, rowText(replay, 'scope'));
        if (rowText(replay, 'payload') !== payload) throw new Error('Operation payload conflict');
        const recordId = rowText(replay, 'record_id');
        const current = this.current(recordId);
        if (!current) throw new Error('Missing operation record');
        authorize(allowed, current.scope);
        return { id: recordId, version: rowInteger(replay, 'version', 1) };
      }
      const previous = this.current(data.id);
      if (previous) {
        authorize(allowed, previous.scope);
        if (previous.scope !== data.scope ||
            previous.source.ref !== data.source.ref ||
            previous.source.hash !== data.source.hash ||
            previous.source.quote !== data.source.quote) {
          throw new Error('Scope and source are immutable');
        }
      }
      if ((previous?.version ?? 0) !== data.expectedVersion) throw new Error('Version conflict');
      const version = integer(data.expectedVersion + 1, 1);
      // Pass a separate frozen value: the verifier cannot alter the captured payload.
      if (this.verifySource(Object.freeze({ ...data.source })) !== true) throw new Error('Source verification failed');
      const record: TopicRecord = {
        id: data.id, version, scope: data.scope,
        source: data.source, topics: data.topics, reason: data.reason,
      };
      const encoded = JSON.stringify(record);
      if (previous) {
        this.db.prepare('UPDATE topic_current SET version = ?, record = ? WHERE id = ?').run(version, encoded, data.id);
      } else {
        this.db.prepare('INSERT INTO topic_current (id, scope, version, record) VALUES (?, ?, ?, ?)').run(data.id, data.scope, version, encoded);
      }
      this.db.prepare('INSERT INTO topic_versions (id, version, record) VALUES (?, ?, ?)').run(data.id, version, encoded);
      this.db.prepare('INSERT INTO topic_operations (operation_id, payload, scope, record_id, version) VALUES (?, ?, ?, ?, ?)')
        .run(operation, payload, data.scope, data.id, version);
      return { id: data.id, version };
    });
  }

  get(recordId: unknown, access: unknown): TopicRecord {
    this.assertOpen();
    const key = id(recordId);
    const allowed = scopes(access);
    const record = this.current(key);
    if (!record) throw new Error('Record not found');
    authorize(allowed, record.scope);
    return record;
  }

  history(recordId: unknown, access: unknown, offset: unknown = 0, limit: unknown = 20): TopicPage<TopicRecord> {
    this.assertOpen();
    const start = integer(offset, 0);
    const size = integer(limit, 1, 40);
    const record = this.get(recordId, access);
    // A single SELECT supplies both page contents and total from one snapshot.
    const records = this.db.prepare('SELECT record FROM topic_versions WHERE id = ? ORDER BY version').all(record.id).map(decodeRecord);
    return page(records, start, size);
  }

  find(access: unknown, options: unknown = {}): TopicPage<TopicMetadata> {
    this.assertOpen();
    const allowed = scopes(access);
    const filter = shape(options, [], ['topic', 'query', 'offset', 'limit']);
    if (filter.topic !== undefined && typeof filter.topic !== 'string') throw new TypeError('Invalid topic filter');
    if (filter.query !== undefined && typeof filter.query !== 'string') throw new TypeError('Invalid query');
    const topic = filter.topic;
    const query = typeof filter.query === 'string' ? filter.query.toLowerCase() : undefined;
    const start = integer(filter.offset === undefined ? 0 : filter.offset, 0);
    const size = integer(filter.limit === undefined ? 20 : filter.limit, 1, 40);
    // JSON binds any number of scopes with one parameter. Labels are matched as
    // literal strings in JS, never as LIKE patterns (so % and _ stay literal).
    const rows = this.db.prepare(`
      SELECT record FROM topic_current
      WHERE scope IN (SELECT value FROM json_each(?)) ORDER BY id COLLATE BINARY
    `).all(JSON.stringify([...allowed]));
    const matches: TopicMetadata[] = [];
    for (const row of rows) {
      const record = decodeRecord(row);
      authorize(allowed, record.scope);
      if (record.topics.length === 0) continue;
      if (topic !== undefined && !record.topics.includes(topic)) continue;
      if (query !== undefined && !record.topics.some(label => label.toLowerCase().includes(query))) continue;
      matches.push({
        id: record.id, version: record.version, scope: record.scope,
        topics: record.topics, sourceRef: record.source.ref,
      });
    }
    return page(matches, start, size);
  }

  close(): void {
    if (this.closed) return;
    this.db.close();
    this.closed = true;
  }
}
