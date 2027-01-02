// 수집 엔진 교체 4단계: 해석하기 전의 원문을 따로 보관한다.
// 같은 원문을 다시 받지 않고 재해석할 수 있게 하는 것이 목적이다.
// 같은 판매처에서 같은 내용을 다시 만나면 같은 관측 ID가 되어 파일이 하나만 쌓인다.
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const { createRawObservation } = require('./contract.cjs');

const DEFAULT_MAX_AGE_DAYS = 7;
const DEFAULT_MAX_TOTAL_BYTES = 200 * 1024 * 1024;
const INDEX_FILE_NAME = '_index.json';
const INDEX_FLUSH_DEBOUNCE_MS = 1500;
const GZIP_OPTIONS = { level: 1 };

// 디렉터리별 메모리 색인: 매 실행마다 수천 개 .meta.json을 동기로 여는 병목을 없앤다.
const indexCache = new Map();
let exitHookRegistered = false;

function getRawStoreDir() {
  const env = process.env;
  if (env.BEANPICK_RAW_OBSERVATION_DIR) return env.BEANPICK_RAW_OBSERVATION_DIR;
  const base = env.LOCALAPPDATA || env.XDG_CACHE_HOME || (env.HOME ? path.join(env.HOME, '.cache') : '');
  return base ? path.join(base, 'BeanPick', 'raw-observations') : path.join(require('node:os').tmpdir(), 'beanpick-raw-observations');
}

function toFileName(observationId) {
  return String(observationId).replace(/[^a-z0-9]+/gi, '-');
}

function bodyPath(dir, observationId) {
  return path.join(dir, `${toFileName(observationId)}.body.gz`);
}

function metaPath(dir, observationId) {
  return path.join(dir, `${toFileName(observationId)}.meta.json`);
}

function indexPath(dir) {
  return path.join(dir, INDEX_FILE_NAME);
}

function ensureExitHook() {
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  process.once('exit', () => {
    for (const dir of indexCache.keys()) {
      flushRawStore(dir);
    }
  });
}

function writeIndexAtomic(dir, state) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const target = indexPath(dir);
    const temporary = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify({ version: 1, entries: state.entries }), 'utf8');
    fs.renameSync(temporary, target);
    state.dirty = false;
  } catch {
    // 색인 기록 실패는 수집 자체를 막지 않는다.
  }
}

function scheduleIndexFlush(dir, state) {
  if (state.flushTimer) return;
  state.flushTimer = setTimeout(() => {
    state.flushTimer = null;
    if (state.dirty) writeIndexAtomic(dir, state);
  }, INDEX_FLUSH_DEBOUNCE_MS);
  state.flushTimer.unref?.();
}

function flushRawStore(dir = getRawStoreDir()) {
  const state = indexCache.get(dir);
  if (!state) return;
  if (state.flushTimer) {
    clearTimeout(state.flushTimer);
    state.flushTimer = null;
  }
  if (state.dirty) writeIndexAtomic(dir, state);
}

function readLegacyMetaFile(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function rebuildIndexFromLegacyMeta(dir) {
  const entries = Object.create(null);
  if (!fs.existsSync(dir)) return entries;
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.meta.json')) continue;
    const meta = readLegacyMetaFile(path.join(dir, name));
    if (meta?.observationId) entries[meta.observationId] = meta;
  }
  return entries;
}

function loadIndexState(dir) {
  const cached = indexCache.get(dir);
  if (cached) {
    // 임시 테스트 폴더가 삭제·재생된 경우 이전 메모리 상태를 비운다.
    if (cached.ensuredDir && !fs.existsSync(dir)) {
      indexCache.delete(dir);
    } else {
      return cached;
    }
  }

  ensureExitHook();
  const state = {
    entries: Object.create(null),
    verifiedBodies: new Set(),
    ensuredDir: false,
    dirty: false,
    flushTimer: null,
  };

  if (fs.existsSync(dir)) {
    state.ensuredDir = true;
    const target = indexPath(dir);
    let loaded = false;
    if (fs.existsSync(target)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(target, 'utf8'));
        if (parsed && typeof parsed.entries === 'object' && parsed.entries !== null) {
          Object.assign(state.entries, parsed.entries);
          loaded = true;
        }
      } catch {
        // 깨진 색인은 아래에서 기존 .meta.json으로 1회 복구한다.
      }
    }
    if (!loaded) {
      Object.assign(state.entries, rebuildIndexFromLegacyMeta(dir));
      if (Object.keys(state.entries).length > 0) {
        state.dirty = true;
        writeIndexAtomic(dir, state);
      }
    }
  }

  indexCache.set(dir, state);
  return state;
}

function readMeta(dir, observationId) {
  const state = loadIndexState(dir);
  if (state.entries[observationId]) return state.entries[observationId];
  const legacy = readLegacyMetaFile(metaPath(dir, observationId));
  if (legacy?.observationId) {
    state.entries[legacy.observationId] = legacy;
    return legacy;
  }
  return null;
}

// 원문을 저장한다. 같은 내용을 다시 만나면 본문은 다시 쓰지 않고 마지막 관측 시각만 갱신한다.
function putRawObservation({ channelId, url, body, contentType = 'text/html', fetchedAt = new Date().toISOString(), extractorVersion = '' }) {
  const observation = createRawObservation({ channelId, url, body, contentType, fetchedAt });
  const dir = getRawStoreDir();
  const state = loadIndexState(dir);
  if (!state.ensuredDir) {
    fs.mkdirSync(dir, { recursive: true });
    state.ensuredDir = true;
  }

  const previous = state.entries[observation.observationId] || readLegacyMetaFile(metaPath(dir, observation.observationId));
  const target = bodyPath(dir, observation.observationId);
  let reused = true;
  let storedBytes = Number(previous?.storedBytes || 0);

  // 이전 실행이 쓰다가 죽으면 잘린 본문이 남는다. 프로세스당 한 번만 크기를 확인해 재사용한다.
  let usable = false;
  if (previous && storedBytes > 0 && state.verifiedBodies.has(observation.observationId)) {
    usable = true;
  } else {
    try {
      const size = fs.statSync(target).size;
      usable = size > 0;
      if (usable) {
        storedBytes = size;
        state.verifiedBodies.add(observation.observationId);
      }
    } catch {
      usable = false;
    }
  }

  if (!previous || !usable) {
    const buffer = Buffer.isBuffer(body) ? body : Buffer.from(String(body ?? ''), 'utf8');
    // 임시 파일에 쓰고 이름을 바꿔야 중간에 죽어도 잘린 본문이 남지 않는다.
    const compressed = zlib.gzipSync(buffer, GZIP_OPTIONS);
    const temporary = `${target}.tmp`;
    fs.writeFileSync(temporary, compressed);
    fs.renameSync(temporary, target);
    storedBytes = compressed.length;
    state.verifiedBodies.add(observation.observationId);
    reused = false;
  }

  const prevUrls = Array.isArray(previous?.urls) ? previous.urls : [];
  const urls = prevUrls.includes(url) ? prevUrls : [...prevUrls, url];
  const meta = {
    ...observation,
    firstSeenAt: previous?.firstSeenAt || fetchedAt,
    lastSeenAt: fetchedAt,
    seenCount: Number(previous?.seenCount || 0) + 1,
    urls,
    extractorVersion: extractorVersion || previous?.extractorVersion || '',
    storedBytes,
  };
  state.entries[observation.observationId] = meta;
  state.dirty = true;
  scheduleIndexFlush(dir, state);

  return { ...meta, reused };
}

function readRawObservation(observationId) {
  const dir = getRawStoreDir();
  const meta = readMeta(dir, observationId);
  if (!meta) return null;
  try {
    return { meta, body: zlib.gunzipSync(fs.readFileSync(bodyPath(dir, observationId))).toString('utf8') };
  } catch {
    return null;
  }
}

function listRawObservations() {
  const dir = getRawStoreDir();
  const state = loadIndexState(dir);
  return Object.values(state.entries);
}

// 오래되거나 총량을 넘긴 원문부터 지운다. 최근 것을 남긴다.
function pruneRawObservations({ maxAgeDays = DEFAULT_MAX_AGE_DAYS, maxTotalBytes = DEFAULT_MAX_TOTAL_BYTES, now = Date.now() } = {}) {
  const dir = getRawStoreDir();
  const state = loadIndexState(dir);
  const entries = Object.values(state.entries)
    .map((entry) => ({ entry, seenMs: Date.parse(entry.lastSeenAt || '') || 0 }))
    .sort((a, b) => b.seenMs - a.seenMs || String(b.entry.lastSeenAt || '').localeCompare(String(a.entry.lastSeenAt || '')));
  const cutoff = now - maxAgeDays * 24 * 60 * 60 * 1000;
  let keptBytes = 0;
  let removed = 0;

  for (const { entry, seenMs } of entries) {
    const tooOld = seenMs > 0 && seenMs < cutoff;
    const overBudget = keptBytes + Number(entry.storedBytes || 0) > maxTotalBytes;

    if (tooOld || overBudget) {
      try {
        fs.rmSync(bodyPath(dir, entry.observationId), { force: true });
        fs.rmSync(metaPath(dir, entry.observationId), { force: true });
        delete state.entries[entry.observationId];
        state.verifiedBodies.delete(entry.observationId);
        state.dirty = true;
        removed += 1;
      } catch {
        // 지우지 못한 파일은 다음 실행에서 다시 시도한다.
      }
      continue;
    }
    keptBytes += Number(entry.storedBytes || 0);
  }

  flushRawStore(dir);
  return { removed, kept: entries.length - removed, keptBytes };
}

module.exports = {
  getRawStoreDir,
  putRawObservation,
  readRawObservation,
  listRawObservations,
  pruneRawObservations,
  flushRawStore,
};
