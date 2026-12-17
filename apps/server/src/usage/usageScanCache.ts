import type { UsageProviderKind } from "@t3tools/contracts";
import type {
  TranscriptUsageFormat,
  UsageRecord,
  UsageSpeed,
} from "@t3tools/provider-core/server/usage";
import * as Schema from "effect/Schema";

import { CLAUDE_SYNTHETIC_MODEL } from "../provider/Drivers/claudeUsage.ts";
import { mergeUsageCopies } from "./usageAggregation.ts";
import { GUARD_LENGTH, type TranscriptParsePosition } from "./usageTranscriptReader.ts";

// v22 is the fork attribution layout over upstream's v21. The fork's own v21, v20, v19 and v18
// were it over upstream's v20, v19, v18 and v17, and v12 over upstream's v11.
const USAGE_SCAN_CACHE_VERSION = 22 as const;
const SPEED_COMPATIBLE_SINCE_VERSION = 4;
/** Serialised as the index into this list. */
const PROVIDER_SOURCE_CODES = [null, "recorded", "harness"] as const;

/**
 * An older server sharing that directory cannot read a newer cache and would
 * replace it, dropping saved usage for deleted transcripts. Separate files keep
 * the newer one; older files are removed once it is saved.
 */
export const SCAN_CACHE_FILE_NAME = "usage-scan-cache-v22.json";
/** Older versions that saved a `.changes` file next to their snapshot, newest first. */
export const LEGACY_SCAN_CACHE_FILE_NAMES_WITH_CHANGES = [
  "usage-scan-cache-v21.json",
  "usage-scan-cache-v20.json",
] as const;
export const LEGACY_SCAN_CACHE_FILE_NAMES = [
  ...LEGACY_SCAN_CACHE_FILE_NAMES_WITH_CHANGES,
  "usage-scan-cache-v19.json",
  "usage-scan-cache-v18.json",
  "usage-scan-cache-v17.json",
  "usage-scan-cache-v16.json",
  "usage-scan-cache-v15.json",
  "usage-scan-cache-v14.json",
  "usage-scan-cache-v13.json",
  "usage-scan-cache-v12.json",
  "usage-scan-cache-v11.json",
  "usage-scan-cache-v10.json",
  "usage-scan-cache-v9.json",
  "usage-scan-cache-v8.json",
  "usage-scan-cache-v7.json",
  "usage-scan-cache-v6.json",
  "usage-scan-cache-v5.json",
  "usage-scan-cache.json",
] as const;

const SPEEDS: readonly UsageSpeed[] = ["standard", "fast", "ultrafast"];

export interface CachedFile {
  readonly size: number;
  readonly mtimeMs: number;
  readonly provider: UsageProviderKind;
  readonly records: readonly UsageRecord[];
  /** Unterminated tail records stay separate because incremental parsing rereads them. */
  readonly tailRecords: readonly UsageRecord[];
  /** Whole-file timestamps, including diagnostics from the tentative tail. */
  readonly malformedRecords: readonly number[];
  readonly position: TranscriptParsePosition;
}

export type ScanCache = Map<string, CachedFile>;

type SerializedRecord = readonly [
  timestampMs: number,
  modelIndex: number,
  sessionIndex: number,
  uncachedInputTokens: number,
  cachedInputTokens: number,
  cacheCreationTokens: number,
  outputTokens: number,
  reasoningTokens: number,
  dedupeKey: string | null,
  reportedCostUsd: number | null,
  speed: number,
  /** Interned in the model table; -1 is a recorded absence, -2 no attribution at all. */
  modelProviderIndex: number,
  /** Index into `PROVIDER_SOURCE_CODES`, or -1 when the record has none. */
  modelProviderSource: number,
  rateModelIndex?: number | null,
  unresolvedServiceTierTurnId?: string | null,
  cacheCreation1hTokens?: number,
  modelCalls?: number,
];

interface SerializedFile {
  readonly s: number;
  readonly m: number;
  readonly p: UsageProviderKind;
  readonly r: readonly SerializedRecord[];
  readonly t: readonly SerializedRecord[];
  readonly mr: number;
  readonly mt?: readonly number[];
  readonly fi?: string;
  readonly o: number;
  readonly gl: number;
  readonly gh: number;
  readonly cs: unknown;
}

interface SerializedCache {
  readonly version: number;
  readonly models: readonly string[];
  readonly sessions: readonly string[];
  readonly files: Readonly<Record<string, SerializedFile>>;
}

interface InternTables {
  readonly models: string[];
  readonly sessions: string[];
  readonly modelIndex: Map<string, number>;
  readonly sessionIndex: Map<string, number>;
}

function makeInternTables(): InternTables {
  return { models: [], sessions: [], modelIndex: new Map(), sessionIndex: new Map() };
}

function intern(table: string[], index: Map<string, number>, value: string): number {
  const existing = index.get(value);
  if (existing !== undefined) return existing;
  const next = table.length;
  table.push(value);
  index.set(value, next);
  return next;
}

function serializeFile(entry: CachedFile, tables: InternTables): SerializedFile {
  const serializeRecord = (record: UsageRecord): SerializedRecord => [
    record.timestampMs,
    intern(tables.models, tables.modelIndex, record.model),
    intern(tables.sessions, tables.sessionIndex, record.sessionId),
    record.totals.uncachedInputTokens,
    record.totals.cachedInputTokens,
    record.totals.cacheCreationTokens,
    record.totals.outputTokens,
    record.totals.reasoningTokens,
    record.dedupeKey,
    record.reportedCostUsd,
    SPEEDS.indexOf(record.speed),
    record.modelProvider === undefined
      ? -2
      : record.modelProvider === null
        ? -1
        : intern(tables.models, tables.modelIndex, record.modelProvider),
    record.modelProviderSource === undefined
      ? -1
      : PROVIDER_SOURCE_CODES.indexOf(record.modelProviderSource),
    record.rateModel === undefined
      ? null
      : intern(tables.models, tables.modelIndex, record.rateModel),
    ...(record.modelCalls !== undefined && record.modelCalls > 1
      ? ([
          record.unresolvedServiceTierTurnId ?? null,
          record.cacheCreation1hTokens ?? 0,
          record.modelCalls,
        ] as const)
      : record.cacheCreation1hTokens !== undefined
        ? ([record.unresolvedServiceTierTurnId ?? null, record.cacheCreation1hTokens] as const)
        : record.unresolvedServiceTierTurnId !== undefined
          ? ([record.unresolvedServiceTierTurnId] as const)
          : ([] as const)),
  ];
  return {
    s: entry.size,
    m: entry.mtimeMs,
    p: entry.provider,
    r: entry.records.map(serializeRecord),
    t: entry.tailRecords.map(serializeRecord),
    mr: entry.malformedRecords.length,
    ...(entry.malformedRecords.length === 0 ? {} : { mt: entry.malformedRecords }),
    ...(entry.position.fileId === undefined ? {} : { fi: entry.position.fileId }),
    o: entry.position.resumeOffset,
    gl: entry.position.guardLength,
    gh: entry.position.guardHash,
    cs: entry.position.state,
  };
}

/** Yields the document in pieces so large caches never become one string; growing intern tables preserve indexes, retaining unused strings until restart. */
export function makeScanCacheWriter(): (
  cache: ScanCache,
  extra: Readonly<Record<string, unknown>>,
) => Iterable<string> {
  const tables = makeInternTables();
  function* encode(entries: readonly (readonly [string, CachedFile])[], extra: object) {
    yield '{"files":{';
    for (const [index, [path, entry]] of entries.entries()) {
      yield `${index === 0 ? "" : ","}${JSON.stringify(path)}:${JSON.stringify(serializeFile(entry, tables))}`;
    }
    // Encoded after the files, which may have added to the intern tables.
    const tail = JSON.stringify({
      ...extra,
      version: USAGE_SCAN_CACHE_VERSION,
      models: tables.models,
      sessions: tables.sessions,
    });
    yield `},${tail.slice(1)}`;
  }
  // Snapshot now: the encoding runs later, while the file is written.
  return (cache, extra) => encode([...cache], extra);
}

/**
 * Entries changed since the base snapshot, or undefined when the base must be rewritten: file
 * order carries dedupe precedence, so only appended paths are allowed, and large deltas compact.
 */
export function scanCacheBase(id: string, files: ScanCache) {
  const paths = [...files.keys()];
  const entries = new WeakSet(files.values());
  return {
    id,
    changes(current: ScanCache): ScanCache | undefined {
      const changes: ScanCache = new Map();
      let index = 0;
      let totalRows = 0;
      let changedRows = 0;
      for (const [path, entry] of current) {
        if (index < paths.length && paths[index] !== path) return undefined;
        index += 1;
        const rows =
          1 + entry.records.length + entry.tailRecords.length + entry.malformedRecords.length;
        totalRows += rows;
        if (!entries.has(entry)) {
          changedRows += rows;
          changes.set(path, entry);
        }
      }
      if (index < paths.length || changedRows * 4 >= totalRows) return undefined;
      return changes;
    },
  };
}

function isRecordArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

export function decodeScanCache(
  document: unknown,
  formats: ReadonlyMap<UsageProviderKind, TranscriptUsageFormat<unknown>>,
): ScanCache {
  const cache: ScanCache = new Map();
  const isValidState = makeStateValidators(formats);
  if (typeof document !== "object" || document === null) return cache;

  const root = document as Partial<SerializedCache>;
  const version = root.version;
  if (
    typeof version !== "number" ||
    version < SPEED_COMPATIBLE_SINCE_VERSION ||
    version > USAGE_SCAN_CACHE_VERSION
  ) {
    return cache;
  }
  if (!isRecordArray(root.models) || !isRecordArray(root.sessions)) return cache;
  if (typeof root.files !== "object" || root.files === null) return cache;

  if (!root.models.every((value) => typeof value === "string")) return cache;
  if (!root.sessions.every((value) => typeof value === "string")) return cache;
  const models = root.models as readonly string[];
  const sessions = root.sessions as readonly string[];

  // Reject entire corrupt entries; partial survivors would appear warm and hide usage until the file changes.
  const decodeRecords = (
    rows: readonly unknown[],
    provider: UsageProviderKind,
  ): UsageRecord[] | null => {
    const records: UsageRecord[] = [];
    const isClaude = provider === "claude";
    const isLegacyGrok = provider === "grok" && version < 17;
    const supportsUnresolvedTier = version >= 7;
    for (const row of rows) {
      if (!isRecordArray(row)) return null;
      // Fork rows carry the provider fields after the speed; upstream rows go
      // straight to the rate model. Versions 6 and 8 to 12 exist in both layouts; upstream
      // alone wrote 13 to 17, whose rows also reach 14 columns. The fork wrote v18 itself.
      const forkLayout =
        version >= 18 ||
        (version >= 8 && version <= 12 && row.length >= 14) ||
        (version === 6 && row.length >= 13);
      if (row.length < (forkLayout ? 13 : 11)) return null;
      const [
        timestampMs,
        modelIndex,
        sessionIndex,
        uncached,
        cached,
        cacheCreation,
        output,
        reasoning,
        dedupeKey,
        reportedCostUsd,
        speedIndex,
      ] = row as SerializedRecord;
      // The fork's own v5 rows hold the model provider where upstream keeps the speed.
      const forkLegacy = version < 6 && row.length === 12;
      const speed = forkLegacy
        ? "standard"
        : typeof speedIndex === "number"
          ? SPEEDS[speedIndex]
          : undefined;
      const modelProviderIndex = forkLayout ? row[11] : forkLegacy ? row[10] : -2;
      const sourceIndex = forkLayout ? row[12] : forkLegacy ? row[11] : -1;
      const rateModelIndex = (forkLayout ? row[13] : forkLegacy ? undefined : row[11]) as
        | number
        | null
        | undefined;
      const unresolvedServiceTierTurnId = (
        forkLayout ? row[14] : forkLegacy ? undefined : row[12]
      ) as string | null | undefined;
      const cacheCreation1h = ((forkLayout ? row[15] : forkLegacy ? undefined : row[13]) ??
        0) as number;
      const modelCalls = ((forkLayout ? row[16] : forkLegacy ? undefined : row[14]) ?? 1) as number;
      const modelProvider =
        modelProviderIndex === -2
          ? undefined
          : modelProviderIndex === -1
            ? null
            : typeof modelProviderIndex === "number"
              ? models[modelProviderIndex]
              : undefined;
      const modelProviderSource =
        sourceIndex === -1
          ? undefined
          : typeof sourceIndex === "number"
            ? PROVIDER_SOURCE_CODES[sourceIndex]
            : undefined;
      if (
        (modelProviderIndex !== -2 && modelProvider === undefined) ||
        (sourceIndex !== -1 && modelProviderSource === undefined)
      ) {
        return null;
      }

      const model = typeof modelIndex === "number" ? models[modelIndex] : undefined;
      const rateModel = typeof rateModelIndex === "number" ? models[rateModelIndex] : undefined;
      if (
        typeof timestampMs !== "number" ||
        !Number.isFinite(timestampMs) ||
        model === undefined ||
        (unresolvedServiceTierTurnId != null && typeof unresolvedServiceTierTurnId !== "string") ||
        typeof cacheCreation1h !== "number" ||
        !Number.isFinite(cacheCreation1h) ||
        typeof modelCalls !== "number" ||
        !Number.isFinite(modelCalls) ||
        modelCalls < 0 ||
        (rateModelIndex != null && rateModel === undefined) ||
        typeof uncached !== "number" ||
        !Number.isFinite(uncached) ||
        typeof cached !== "number" ||
        !Number.isFinite(cached) ||
        typeof cacheCreation !== "number" ||
        !Number.isFinite(cacheCreation) ||
        typeof output !== "number" ||
        !Number.isFinite(output) ||
        typeof reasoning !== "number" ||
        !Number.isFinite(reasoning) ||
        speed === undefined
      ) {
        return null;
      }

      // Unchanged and deleted transcripts may only exist in the cache, so the
      // parser cannot remove their previously saved local placeholders.
      if (isClaude && model === CLAUDE_SYNTHETIC_MODEL) continue;

      const calls = Math.trunc(modelCalls);
      const record: {
        provider: UsageProviderKind;
        timestampMs: number;
        model: string;
        modelProvider?: string | null;
        modelProviderSource?: (typeof PROVIDER_SOURCE_CODES)[number] & string;
        rateModel?: string;
        sessionId: string;
        totals: {
          uncachedInputTokens: number;
          cachedInputTokens: number;
          cacheCreationTokens: number;
          outputTokens: number;
          reasoningTokens: number;
        };
        cacheCreation1hTokens?: number;
        reportedCostUsd: number | null;
        speed: UsageSpeed;
        modelCalls?: number;
        unresolvedServiceTierTurnId?: string;
        dedupeKey: string | null;
      } = {
        provider,
        timestampMs,
        model,
        sessionId: (typeof sessionIndex === "number" ? sessions[sessionIndex] : undefined) ?? "",
        totals: {
          uncachedInputTokens: uncached,
          cachedInputTokens: cached,
          cacheCreationTokens: cacheCreation,
          outputTokens: output,
          reasoningTokens: reasoning,
        },
        reportedCostUsd: typeof reportedCostUsd === "number" ? reportedCostUsd : null,
        speed,
        dedupeKey:
          typeof dedupeKey !== "string"
            ? null
            : // Saved copies of moved transcripts must still match the re-parsed v17 key.
              isLegacyGrok &&
                dedupeKey.endsWith(`:${model}`) &&
                !dedupeKey.endsWith(`:${timestampMs}:${model}`)
              ? `${dedupeKey.slice(0, -model.length)}${timestampMs}:${model}`
              : dedupeKey,
      };
      if (modelProvider !== undefined) record.modelProvider = modelProvider;
      if (modelProviderSource != null) record.modelProviderSource = modelProviderSource;
      if (rateModel !== undefined) record.rateModel = rateModel;
      if (cacheCreation1h > 0) record.cacheCreation1hTokens = cacheCreation1h;
      if (calls > 1) record.modelCalls = calls;
      if (supportsUnresolvedTier && unresolvedServiceTierTurnId != null) {
        record.unresolvedServiceTierTurnId = unresolvedServiceTierTurnId;
      }
      records.push(record);
    }
    return records;
  };

  for (const [path, raw] of Object.entries(root.files)) {
    if (typeof raw !== "object" || raw === null) continue;
    const entry = raw as Partial<SerializedFile>;
    if (typeof entry.s !== "number" || typeof entry.m !== "number") continue;
    if (entry.p === undefined) continue;
    const format = formats.get(entry.p);
    if (format === undefined) continue;
    if (!isRecordArray(entry.r) || !isRecordArray(entry.t)) continue;
    const malformedCount = entry.mr === undefined ? 0 : entry.mr;
    if (!Number.isSafeInteger(malformedCount) || malformedCount < 0) continue;
    const malformedRecords = entry.mt ?? (malformedCount === 0 ? [] : undefined);
    if (
      malformedRecords !== undefined &&
      (!Array.isArray(malformedRecords) ||
        malformedRecords.length !== malformedCount ||
        !malformedRecords.every(Number.isFinite))
    )
      continue;
    // A count saved without dates cannot be limited to a window, so the file re-parses whole.
    const undated = malformedRecords === undefined;
    // Position fields feed byte offsets and a Buffer allocation in the reader,
    // so anything outside their real ranges must reject the entry: a bogus
    // guard length would otherwise fail every parse of the file, silently
    // dropping its usage instead of costing the documented cold re-parse.
    if (
      typeof entry.o !== "number" ||
      !Number.isSafeInteger(entry.o) ||
      entry.o < 0 ||
      typeof entry.gl !== "number" ||
      !Number.isSafeInteger(entry.gl) ||
      entry.gl < 0 ||
      entry.gl > GUARD_LENGTH ||
      entry.gl > entry.o ||
      typeof entry.gh !== "number" ||
      !Number.isFinite(entry.gh)
    ) {
      continue;
    }
    // Keep history for deleted rollouts, but re-parse incompatible reducer state:
    // v13 1h cache writes, v14 Codex ledgers, v15 rewound Codex counters,
    // v17 time-keyed Grok turns, v18 (the fork's v19) Grok modelCalls, v19 (the fork's v20)
    // Claude thinking tokens, v21 (the fork's v22) Grok negative model costs.
    const legacy =
      (entry.p === "claude" && version < 20) ||
      (entry.p === "grok" && version < 22) ||
      (format.state !== undefined &&
        (version < 6 ||
          (entry.p === "codex" && (version < 14 || (version < 15 && malformedCount > 0)))));
    // A corrupt state disqualifies the entry: resuming with it would attach
    // appended usage to the wrong model or replay fork-copied history.
    if (!legacy && !isValidState.get(entry.p)?.(entry.cs)) continue;
    // Before v16 a Codex baseline can lack the time of its latest move, or carry an older one,
    // and that time keeps a re-emitted older snapshot from billing twice. A grown file re-parses
    // whole instead of resuming.
    const resumable = !legacy && !undated && !(entry.p === "codex" && version < 16);

    const provider = entry.p;
    const records = decodeRecords(entry.r, provider);
    const tailRecords = decodeRecords(entry.t, provider);
    if (records === null || tailRecords === null) continue;

    cache.set(path, {
      size: legacy || undated ? -1 : entry.s,
      mtimeMs: entry.m,
      provider,
      records,
      tailRecords,
      malformedRecords: malformedRecords ?? [],
      position: resumable
        ? {
            ...(typeof entry.fi === "string" ? { fileId: entry.fi } : {}),
            resumeOffset: entry.o,
            guardLength: entry.gl,
            guardHash: entry.gh,
            state: entry.cs,
          }
        : { resumeOffset: 0, guardLength: 0, guardHash: 0, state: null },
    });
  }

  return cache;
}

function makeStateValidators(
  formats: ReadonlyMap<UsageProviderKind, TranscriptUsageFormat<unknown>>,
): ReadonlyMap<UsageProviderKind, (value: unknown) => boolean> {
  return new Map(
    [...formats].map(([provider, format]) => {
      const isState = format.state === undefined ? undefined : Schema.is(format.state.schema);
      return [
        provider,
        (value: unknown) => value === null || (isState !== undefined && isState(value)),
      ] as const;
    }),
  );
}

/** Pass only newline-terminated records: an unterminated tail can still change, so the aggregator merges it per scan. */
export function dedupeWithinFile(records: readonly UsageRecord[]): readonly UsageRecord[] {
  const kept: UsageRecord[] = [];
  const firstIndex = new Map<string, number>();
  for (const record of records) {
    if (record.dedupeKey !== null) {
      const index = firstIndex.get(record.dedupeKey);
      if (index !== undefined) {
        kept[index] = mergeUsageCopies(kept[index]!, record);
        continue;
      }
      firstIndex.set(record.dedupeKey, kept.length);
    }
    kept.push(record);
  }
  return kept;
}
