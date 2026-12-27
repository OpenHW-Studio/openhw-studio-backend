#!/usr/bin/env node
/**
 * OpenHW Campus Box — Dry-run-safe batch exporter & Cloud sync utility.
 *
 * Pushes cached assignment grades and submissions from a local export/queue
 * JSON (or NDJSON) file to OpenHW Cloud when internet is available.
 * Safe by default: runs in dry-run mode unless --apply (or --push) is passed.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const DEFAULT_BATCH_SIZE = 25;
const DEFAULT_TIMEOUT_MS = 5000;

export function parseSyncArgs(argv = []) {
  const args = {
    input: process.env.CAMPUS_SYNC_INPUT || path.resolve(process.cwd(), 'campus-sync-queue.json'),
    state: process.env.CAMPUS_SYNC_STATE || path.resolve(process.cwd(), 'campus-sync-state.json'),
    cloudUrl: process.env.CAMPUS_CLOUD_URL || 'https://openhw-studio.fossee.in',
    token: process.env.CAMPUS_SYNC_TOKEN || '',
    serverId: process.env.CAMPUS_SERVER_ID || 'school-lan-1',
    batchSize: DEFAULT_BATCH_SIZE,
    dryRun: true,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const next = () => argv[++i] ?? '';
    switch (flag) {
      case '--input':
      case '-i':
        args.input = path.resolve(next());
        break;
      case '--state':
      case '-s':
        args.state = path.resolve(next());
        break;
      case '--cloud-url':
        args.cloudUrl = next().replace(/\/+$/, '');
        break;
      case '--token':
        args.token = next();
        break;
      case '--server-id':
        args.serverId = next();
        break;
      case '--batch-size': {
        const parsed = Number(next());
        args.batchSize = Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : DEFAULT_BATCH_SIZE;
        break;
      }
      case '--apply':
      case '--push':
        args.dryRun = false;
        break;
      case '--dry-run':
        args.dryRun = true;
        break;
      default:
        break;
    }
  }
  return args;
}

export function getRecordId(record, index = 0) {
  if (record && (record.id || record._id)) {
    return String(record.id || record._id);
  }
  if (record && record.assignmentId && record.studentId) {
    return `${record.assignmentId}:${record.studentId}`;
  }
  return `row-${index}`;
}

export function loadSyncState(statePath) {
  if (!statePath || !fs.existsSync(statePath)) {
    return { syncedIds: [], lastSyncAt: null };
  }
  const raw = fs.readFileSync(statePath, 'utf8').trim();
  if (!raw) return { syncedIds: [], lastSyncAt: null };
  const parsed = JSON.parse(raw);
  return {
    syncedIds: Array.isArray(parsed.syncedIds) ? parsed.syncedIds.map(String) : [],
    lastSyncAt: parsed.lastSyncAt || null,
  };
}

export function saveSyncState(statePath, state) {
  const resolved = path.resolve(statePath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const tmpPath = `${resolved}.tmp.${process.pid}`;
  fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2) + '\n', 'utf8');
  fs.renameSync(tmpPath, resolved);
}

/**
 * Load cached submission/grade records (JSON array, `{ records: [...] }`, or NDJSON)
 * and filter out any records already recorded in `statePath`.
 */
export function loadPendingRecords(inputPath, statePath) {
  if (!inputPath || !fs.existsSync(inputPath)) {
    return { total: 0, pending: [], skipped: 0 };
  }
  const raw = fs.readFileSync(inputPath, 'utf8').trim();
  if (!raw) return { total: 0, pending: [], skipped: 0 };

  let records;
  if (raw.startsWith('[') || raw.startsWith('{')) {
    const parsed = JSON.parse(raw);
    records = Array.isArray(parsed) ? parsed : (Array.isArray(parsed.records) ? parsed.records : []);
  } else {
    records = raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  }

  const state = loadSyncState(statePath);
  const syncedSet = new Set(state.syncedIds);
  const pending = [];
  let skipped = 0;

  records.forEach((rec, idx) => {
    const id = getRecordId(rec, idx);
    if (syncedSet.has(id)) {
      skipped += 1;
    } else {
      pending.push({ ...rec, _syncId: id });
    }
  });

  return { total: records.length, pending, skipped };
}

export function batchRecords(records, batchSize = DEFAULT_BATCH_SIZE) {
  const size = Math.max(1, Math.floor(batchSize));
  const batches = [];
  for (let i = 0; i < records.length; i += size) {
    batches.push(records.slice(i, i + size));
  }
  return batches;
}

export async function checkCloudHealth(cloudUrl, { fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  if (typeof fetchImpl !== 'function') {
    return { ok: false, error: 'fetch is unavailable' };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`${cloudUrl.replace(/\/+$/, '')}/api/health`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    return { ok: res.ok, status: res.status };
  } catch (err) {
    return { ok: false, error: err.message };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Run a dry-run or live batch sync of pending grades/submissions to OpenHW Cloud.
 */
export async function syncToCloud(options = {}) {
  const {
    input,
    state: statePath,
    cloudUrl = 'https://openhw-studio.fossee.in',
    token = '',
    serverId = 'school-lan-1',
    batchSize = DEFAULT_BATCH_SIZE,
    dryRun = true,
    fetchImpl = globalThis.fetch,
    timeoutMs = DEFAULT_TIMEOUT_MS,
  } = options;

  const { total, pending, skipped } = loadPendingRecords(input, statePath);
  const batches = batchRecords(pending, batchSize);

  if (dryRun) {
    return {
      dryRun: true,
      total,
      skipped,
      pendingCount: pending.length,
      batchCount: batches.length,
      syncedCount: 0,
      failedBatches: 0,
    };
  }

  if (pending.length === 0) {
    return {
      dryRun: false,
      total,
      skipped,
      pendingCount: 0,
      batchCount: 0,
      syncedCount: 0,
      failedBatches: 0,
    };
  }

  const health = await checkCloudHealth(cloudUrl, { fetchImpl, timeoutMs });
  if (!health.ok) {
    throw new Error(`Cloud unreachable (${health.error || `HTTP ${health.status}`})`);
  }

  const prevState = loadSyncState(statePath);
  const syncedSet = new Set(prevState.syncedIds);
  let syncedCount = 0;
  let failedBatches = 0;

  const endpoint = `${cloudUrl.replace(/\/+$/, '')}/api/campus/sync`;
  for (const batch of batches) {
    const headers = {
      'Content-Type': 'application/json',
      'X-Campus-Server-Id': serverId,
    };
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }

    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        serverId,
        exportedAt: new Date().toISOString(),
        records: batch,
      }),
    });

    if (!res.ok) {
      failedBatches += 1;
      continue;
    }

    for (const rec of batch) {
      syncedSet.add(rec._syncId);
      syncedCount += 1;
    }
  }

  if (syncedCount > 0 && statePath) {
    saveSyncState(statePath, {
      syncedIds: Array.from(syncedSet),
      lastSyncAt: new Date().toISOString(),
    });
  }

  return {
    dryRun: false,
    total,
    skipped,
    pendingCount: pending.length,
    batchCount: batches.length,
    syncedCount,
    failedBatches,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const opts = parseSyncArgs(process.argv.slice(2));
  syncToCloud(opts)
    .then((summary) => {
      console.log(JSON.stringify(summary, null, 2));
      if (summary.failedBatches > 0) process.exit(2);
    })
    .catch((err) => {
      console.error(`[sync-to-cloud] ${err.message}`);
      process.exit(1);
    });
}
