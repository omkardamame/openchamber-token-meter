import http from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import {
  LIVE_TYPES,
  applyEvent,
  applyRecord,
  createCollector,
  loadHistory,
  snapshot,
  tick,
  tickFinal,
  wantsEvent,
} from './collector.js';
import { PRICE_BOOK } from '../../shared/price-book.js';
import { PRICE_SOURCE } from '../../shared/price-book-build.js';
import {
  createPriceRefresher,
  loadCachedPriceBook,
  loadPriceOverrides,
  priceBookFile,
  priceOverrideFile,
} from './prices.js';
import { createRecordingStore } from './recordings.js';

const PORT = Number(process.env.OPENCHAMBER_SERVICE_PORT);
const TOKEN = process.env.OPENCHAMBER_SERVICE_TOKEN ?? '';
const BASE = process.env.OPENCHAMBER_OPENCODE_URL ?? '';

const STREAM_MAX_MS = 55_000;
const STREAM_RETRY_MS = 2_000;
const STREAM_REOPEN_MS = 300;
const API_TIMEOUT_MS = 8_000;
const HISTORY_RECONCILE_MS = 300_000;
const HISTORY_GAP_COOLDOWN_MS = 5_000;
const FIRST_LOAD_BUDGET_MS = 6_000;
const HOT_MS = 30_000;
const COLLECTOR_TTL_MS = 10 * 60_000;
const MAX_COLLECTORS = 6;
const LINEAGE_MS = 30_000;
const LINEAGE_RETRY_MS = 60_000;
const LINEAGE_DEPTH = 4;
const MAX_SUBAGENTS = 200;
const MAX_SUBAGENT_AGE_MS = 60 * 60_000;
const SUBAGENT_HISTORY_RETRY_MS = 15_000;
const TICK_MS = 250;
const MAX_RECORDINGS = 200;
const RECORDING_SAVE_MS = 5_000;
const RECORDING_SCAN_MS = Math.max(100, Number(process.env.TOKEN_METER_SCAN_MS) || 30_000);
const DISCOVERY_FRESH_MS = 10 * 60_000;
const RECORD_FRESH_MS = Math.max(50, Number(process.env.TOKEN_METER_RECORD_FRESH_MS) || 15_000);
const AUTO_STEPS = 120;

if (!PORT || !TOKEN) {
  console.error('token-meter: OPENCHAMBER_SERVICE_PORT and OPENCHAMBER_SERVICE_TOKEN are required');
  process.exit(1);
}

const PRICE_REFRESH_MS = 12 * 60 * 60 * 1000;

export function createService({
  fetchImpl = fetch,
  log = () => {},
  base = BASE,
  token = TOKEN,
  port = PORT,
  priceBook = PRICE_BOOK,
  overrides = null,
  dataDir = process.env.OPENCHAMBER_SERVICE_DATA_DIR ?? null,
  autoRefreshPrices = null,
  priceSource = PRICE_SOURCE,
  priceRefreshMs = PRICE_REFRESH_MS,
  priceCooldownMs = 60_000,
} = {}) {
  const collectors = new Map();
  const modelCalibration = new Map();
  const state = { stream: 'idle', streamError: null, stopping: false, controller: null, since: Date.now() };
  const refreshPrices = autoRefreshPrices ?? priceBook === PRICE_BOOK;
  let activePriceBook = refreshPrices
    ? loadCachedPriceBook({ file: priceBookFile(dataDir), fallback: priceBook, log })
    : priceBook;
  const priceRefresher = refreshPrices
    ? createPriceRefresher({
        initialBook: activePriceBook,
        file: priceBookFile(dataDir),
        fetchImpl,
        source: priceSource,
        cooldownMs: priceCooldownMs,
        log,
        onBook: (next) => {
          if (!state.stopping) activePriceBook = next;
        },
      })
    : null;
  let priceTimer = null;
  const priceOverrides = overrides ?? loadPriceOverrides({ file: priceOverrideFile(dataDir), log });
  const recordings = createRecordingStore({ dataDir, log, maxSessions: MAX_RECORDINGS });
  let seqEpoch = 0;
  const SEQ_STRIDE = 1_000_000;
  let captureError = null;
  let captureWarnAt = 0;
  let discoveryLoading = false;
  const WORKING_STATES = new Set(['streaming', 'tool', 'waiting-permission', 'waiting-question']);
  const working = (member) => Boolean(member.turnActive || WORKING_STATES.has(member.status));
  const makeCollector = (id) => {
    const collector = createCollector(id, { modelCalibration });
    collector.seqEpoch = (++seqEpoch) * SEQ_STRIDE;
    const saved = recordings.get(id);
    collector.captureStartedAt = saved?.startedAt ?? null;
    collector.captureEndedAt = saved?.endedAt ?? null;
    collector.capturePendingRecord = Boolean(saved && !saved.endedAt);
    if (saved) {
      collector.series = saved.series;
      collector.seriesLong = saved.seriesLong;
      collector.seriesWide = saved.seriesWide;
      const last = collector.series.at(-1);
      if (saved.endedAt && last && last.v > 0) {
        const at = Math.min(saved.endedAt, last.t + 250);
        if (at > last.t) collector.series.push({ t: at, v: 0 });
        else collector.series[collector.series.length - 1] = { t: last.t, v: 0 };
      }
    }
    return collector;
  };
  const applyCaptureRecord = (collector, record) => {
    const recordAt = record?.time?.updated ?? record?.time?.created ?? null;
    const saysWorking = Boolean(record?.time?.busy && (!record?.time?.idle || record.time.busy > record.time.idle));
    const newerEvents = recordAt !== null && (collector.captureEventAt ?? 0) > recordAt;
    const preserveLive =
      newerEvents ||
      (saysWorking && (collector.capturePendingRecord || (recordAt !== null && recordAt <= Date.now() - RECORD_FRESH_MS)));
    const liveState = preserveLive ? {
      status: collector.status, turnActive: collector.turnActive, stream: collector.stream,
      pendingTools: collector.pendingTools, model: collector.model, provider: collector.provider,
    } : null;
    applyRecord(collector, record);
    if (liveState) Object.assign(collector, liveState);
    if (record?.parentID && record.parentID !== collector.id && collector.parentId !== record.parentID) {
      collector.parentId = record.parentID;
      reindex();
    }
    collector.capturePendingRecord = false;
    collector.captureRecordKnown = true;
    if (typeof record?.time?.idle === 'number') collector.captureFinishedAt = Math.max(collector.captureFinishedAt ?? 0, record.time.idle);
    if (working(collector)) collector.captureEndedAt = null;
  };

  const upstreamIsLoopback = (() => {
    try {
      const host = new URL(base).hostname;
      return host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1';
    } catch {
      return false;
    }
  })();

  const subscribeTypes = [...LIVE_TYPES].filter((type) => type !== 'session.usage.recorded');
  let filterStream = true;

  const apiGet = async (path) => {
    if (!base) throw new Error('OpenCode access is not available');
    if (!upstreamIsLoopback) throw new Error('OpenCode access is not on loopback; refusing to send the token');
    const answer = await fetchImpl(`${base}${path}`, {
      headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
      ...(typeof AbortSignal?.timeout === 'function' ? { signal: AbortSignal.timeout(API_TIMEOUT_MS) } : {}),
    });
    if (!answer.ok) {
      const error = new Error(`OpenCode answered ${answer.status}`);
      error.status = answer.status;
      throw error;
    }
    return answer.json();
  };

  const reconcileGap = (collector, now = Date.now()) => {
    if (
      !base ||
      !upstreamIsLoopback ||
      collector.loading ||
      collector.historyAt === 0 ||
      now - collector.historyTriedAt < HISTORY_GAP_COOLDOWN_MS
    ) return;
    void loadHistory(collector, apiGet, 0, { stepsOnly: true });
  };

  const authorized = (header) => {
    if (!token) return true;
    const given = Buffer.from(String(header ?? ''));
    const expected = Buffer.from(`Bearer ${token}`);
    return given.length === expected.length && timingSafeEqual(given, expected);
  };

  const getCollector = (id) => {
    let collector = collectors.get(id);
    if (!collector) {
      collector = makeCollector(id);
      collectors.set(id, collector);
      reindex();
    }
    collector.touchedAt = Date.now();
    collector.watched = true;
    collector.watchedAt = collector.touchedAt;
    const watched = [...collectors.values()].filter((item) => item.watched);
    if (watched.length > MAX_COLLECTORS) {
      const idle = watched
        .filter(
          (item) =>
            item !== collector &&
            !treeOf(item).some(working),
        )
        .sort((a, b) => a.watchedAt - b.watchedAt)[0];
      if (idle) dropTree(idle);
    }
    void refreshLineage(collector);
    void readTurnStart(collector);
    if (collector.capturePendingRecord) void learnSession(id);
    return collector;
  };

  let childIndex = null;
  const reindex = () => {
    childIndex = null;
  };
  const treeOf = (root) => {
    if (!childIndex) {
      childIndex = new Map();
      for (const collector of collectors.values()) {
        if (!collector.parentId) continue;
        const siblings = childIndex.get(collector.parentId);
        if (siblings) siblings.push(collector);
        else childIndex.set(collector.parentId, [collector]);
      }
    }
    const tree = [root];
    const seen = new Set([root.id]);
    const queue = [root];
    while (queue.length) {
      for (const child of childIndex.get(queue.pop().id) ?? []) {
        if (seen.has(child.id)) continue;
        seen.add(child.id);
        tree.push(child);
        queue.push(child);
      }
    }
    return tree;
  };

  const dropTree = (root) => {
    for (const member of treeOf(root)) {
      if (member !== root && member.watched) {
        member.parentId = null;
        reindex();
        continue;
      }
      recordings.capture(member, Date.now());
      collectors.delete(member.id);
      reindex();
    }
  };

  const watchedRoots = () => [...collectors.values()].filter((collector) => collector.watched);

  const ensureSubagent = (id, record, parentId) => {
    let collector = collectors.get(id);
    if (!collector) {
      collector = makeCollector(id);
      collector.parentId = parentId ?? record?.parentID ?? null;
      collectors.set(id, collector);
      reindex();
    } else if (!collector.parentId && (parentId ?? record?.parentID ?? null)) {
      collector.parentId = parentId ?? record?.parentID ?? null;
      reindex();
    }
    if (record) applyCaptureRecord(collector, record);
    collector.touchedAt = Date.now();
    return collector;
  };

  const refreshLineage = async (root) => {
    if (!base || !upstreamIsLoopback || root.lineageLoading) return;
    const now = Date.now();
    if (root.lineageAt && now - root.lineageAt < LINEAGE_MS) return;
    if (root.lineageTriedAt && now - root.lineageTriedAt < LINEAGE_RETRY_MS) return;
    root.lineageLoading = true;
    root.lineageTriedAt = now;
    try {
      const own = apiGet(`/api/session/${encodeURIComponent(root.id)}`).catch((error) => {
        log(`token-meter: could not read ${root.id}: ${error?.message ?? error}`);
        return null;
      });
      const queue = [{ id: root.id, depth: 0 }];
      const seen = new Set();
      let found = 0;
      while (queue.length && found < MAX_SUBAGENTS) {
        const { id, depth } = queue.shift();
        if (depth > LINEAGE_DEPTH) continue;
        const answer = await apiGet(`/api/session?parentID=${encodeURIComponent(id)}&limit=200`);
        if (!collectors.has(root.id)) return;
        for (const record of Array.isArray(answer?.data) ? answer.data : []) {
          if (!record?.id || record.id === root.id || seen.has(record.id)) continue;
          const quietSince = record.time?.updated ?? record.time?.created ?? 0;
          if (!collectors.has(record.id) && quietSince && Date.now() - quietSince > MAX_SUBAGENT_AGE_MS) continue;
          seen.add(record.id);
          found += 1;
          ensureSubagent(record.id, record, id);
          queue.push({ id: record.id, depth: depth + 1 });
          if (found >= MAX_SUBAGENTS) break;
        }
      }
      const ownAnswer = await own;
      if (ownAnswer?.data) applyCaptureRecord(root, ownAnswer.data);
      root.lineageAt = Date.now();
      root.lineageTriedAt = 0;
    } catch (error) {
      log(`token-meter: could not read the subagents of ${root.id}: ${error?.message ?? error}`);
    } finally {
      root.lineageLoading = false;
    }
  };

  const learning = new Set();
  const missedAt = new Map();
  const automaticCollector = (id) => {
    if (!/^ses[\w-]{1,120}$/.test(id)) return null;
    if (collectors.has(id)) return collectors.get(id);
    if (collectors.size >= MAX_RECORDINGS) {
      const oldest = [...collectors.values()].filter((item) => !item.watched && !treeOf(item).some(working))
        .sort((a, b) => a.touchedAt - b.touchedAt)[0];
      if (oldest) dropTree(oldest);
      else {
        captureError = `automatic graph recording reached ${MAX_RECORDINGS} simultaneous sessions`;
        if (Date.now() - captureWarnAt > RECORDING_SCAN_MS) {
          captureWarnAt = Date.now();
          log(`token-meter: ${captureError}`);
        }
        return null;
      }
    }
    captureError = null;
    const collector = makeCollector(id);
    collectors.set(id, collector);
    return collector;
  };
  const learnSession = async (id) => {
    if (state.stopping || !base || !upstreamIsLoopback || learning.has(id)) return;
    const now = Date.now();
    if (missedAt.has(id) && now - missedAt.get(id) < LINEAGE_RETRY_MS) return;
    learning.add(id);
    try {
      let cursor = id;
      const seen = new Set();
      let learned = false;
      for (let depth = 0; depth <= LINEAGE_DEPTH; depth += 1) {
        if (seen.has(cursor)) break;
        seen.add(cursor);
        const record = (await apiGet(`/api/session/${encodeURIComponent(cursor)}`))?.data;
        if (state.stopping) return;
        if (!record?.id) break;
        learned = true;
        const member = automaticCollector(record.id);
        if (!member) break;
        member.captureLastCheckedAt = Date.now();
        applyCaptureRecord(member, record);
        const parentId = record.parentID;
        if (!parentId) break;
        if (collectors.has(parentId)) break;
        cursor = parentId;
      }
      if (learned) missedAt.delete(id);
      else {
        if (missedAt.size > 500) missedAt.clear();
        missedAt.set(id, Date.now());
      }
    } catch (error) {
      if (missedAt.size > 500) missedAt.clear();
      missedAt.set(id, Date.now());
      log(`token-meter: could not place ${id}: ${error?.message ?? error}`);
    } finally {
      learning.delete(id);
    }
  };

  const readTurnStart = async (collector, force = false) => {
    if (!base || !upstreamIsLoopback || collector.turnStartLoading) return;
    const now = Date.now();
    if (!force && collector.turnStartedAt) return;
    if (now - collector.turnStartTriedAt < LINEAGE_RETRY_MS) return;
    collector.turnStartLoading = true;
    collector.turnStartTriedAt = now;
    try {
      const answer = await apiGet(`/api/session/${encodeURIComponent(collector.id)}/message?type=user&limit=1&order=desc`);
      const created = answer?.data?.[0]?.time?.created;
      if (typeof created === 'number' && created > collector.turnStartedAt) collector.turnStartedAt = created;
    } catch (error) {
      log(`token-meter: could not read the turn start of ${collector.id}: ${error?.message ?? error}`);
    } finally {
      collector.turnStartLoading = false;
    }
  };

  const dispatch = (event) => {
    if (state.stopping || !wantsEvent(event?.type)) return;
    const sessionId = event?.data?.sessionID ?? event?.data?.form?.sessionID;
    if (sessionId) {
      const existed = collectors.has(sessionId);
      const collector = automaticCollector(sessionId);
      if (!collector) return;
      if (!existed && /^session\.(text|reasoning|tool\.input)\./.test(event.type)) {
        collector.status = 'streaming';
        collector.turnActive = true;
      }
      collector.touchedAt = Date.now();
      collector.captureEventAt = Math.max(collector.captureEventAt ?? 0, typeof event.created === 'number' ? event.created : Date.now());
      if (/^session\.execution\.(succeeded|failed|interrupted)$/.test(event.type)) collector.captureFinishedAt = collector.captureEventAt;
      collector.capturePendingRecord = false;
      applyEvent(collector, event);
      if (working(collector)) collector.captureEndedAt = null;
      if (!collector.captureStartedAt || !working(collector)) sampleCollector(collector, Date.now(), treeOf(collector));
      if (!collector.captureRecordKnown) void learnSession(sessionId);
      return;
    }
    for (const collector of collectors.values()) applyEvent(collector, event);
  };

  const discoverRunning = async () => {
    if (discoveryLoading || state.stopping || !base || !upstreamIsLoopback) return;
    discoveryLoading = true;
    try {
      const answer = await apiGet(`/api/session?limit=${MAX_RECORDINGS}`);
      if (state.stopping) return;
      const rows = Array.isArray(answer?.data) ? answer.data : [];
      const listed = new Set(rows.map((record) => record?.id));
      for (const record of rows) {
        const busy = record?.time?.busy;
        const idle = record?.time?.idle;
        const known = collectors.get(record?.id);
        if (!known && !(busy && (!idle || busy > idle))) continue;
        if (!known && !(record?.time?.updated > Date.now() - DISCOVERY_FRESH_MS)) continue;
        const collector = known ?? automaticCollector(record.id);
        if (!collector) continue;
        collector.captureLastCheckedAt = Date.now();
        applyCaptureRecord(collector, record);
        if (record.parentID && !collectors.has(record.parentID)) void learnSession(record.id);
      }
      const unseen = [...collectors.values()].filter((item) => (working(item) || item.capturePendingRecord) && !listed.has(item.id))
        .sort((a, b) => (a.captureLastCheckedAt ?? 0) - (b.captureLastCheckedAt ?? 0)).slice(0, 8);
      await Promise.all(unseen.map(async (collector) => {
        collector.captureLastCheckedAt = Date.now();
        try {
          const record = (await apiGet(`/api/session/${encodeURIComponent(collector.id)}`))?.data;
          if (!state.stopping && record) applyCaptureRecord(collector, record);
        } catch (error) {
          if (state.stopping) return;
          if (error.status === 404) {
            collector.status = 'idle';
            collector.turnActive = false;
            collector.stream = null;
            collector.pendingTools = 0;
            collector.captureFinishedAt = Date.now();
            collector.capturePendingRecord = false;
          } else log(`token-meter: could not reconcile graph ${collector.id}: ${error?.message ?? error}`);
        }
      }));
    } catch (error) {
      log(`token-meter: could not discover running graphs: ${error?.message ?? error}`);
    } finally {
      discoveryLoading = false;
    }
  };

  const sampleCollector = (collector, now, tree) => {
    const active = tree.some(working);
    if (active) {
      collector.capturePendingRecord = false;
      collector.captureEndedAt = null;
      collector.captureStartedAt ??= now;
      tick(collector, now, tree);
      collector.captureDirty = true;
    } else if (collector.capturePendingRecord) {
      tick(collector, now, tree);
    } else if (collector.captureStartedAt && !collector.captureEndedAt) {
      const last = collector.series.at(-1)?.t ?? null;
      const settleAt = last === null ? now : last + 250;
      if (!collector.series.some((point) => point.v > 0) && !recordings.get(collector.id)) {
        collector.captureStartedAt = null;
        collector.captureEndedAt = null;
        collector.capturePendingRecord = false;
        collector.captureDirty = false;
        collector.series = [];
        collector.seriesLong = [];
        collector.seriesWide = [];
        return;
      }
      const end = Math.max(collector.captureFinishedAt ?? 0, settleAt);
      tickFinal(collector, settleAt, tree);
      collector.captureEndedAt = end;
      recordings.capture(collector, end);
      collector.captureDirty = false;
    } else if (collector.watched && (collector.captureStartedAt || collector.series.length)) {
      tick(collector, now, tree);
    }
    if (!collector.watched && collector.historyAt === 0 && collector.steps.length > AUTO_STEPS) {
      collector.steps.splice(0, collector.steps.length - AUTO_STEPS);
    }
  };

  const recordingWire = (collector) => ({
    state: collector.captureStartedAt ? collector.captureEndedAt ? 'saved' : 'live' : 'unrecorded',
    startedAt: collector.captureStartedAt ?? null,
    endedAt: collector.captureEndedAt ?? null,
    lastSampleAt: collector.series.at(-1)?.t ?? null,
    error: recordings.error ?? captureError,
  });

  async function consume(body) {
    const decoder = new TextDecoder();
    let buffer = '';
    let warnedBadPayload = false;
    for await (const chunk of body) {
      buffer += decoder.decode(chunk, { stream: true });
      let index = buffer.indexOf('\n');
      while (index >= 0) {
        const line = buffer.slice(0, index).replace(/\r$/, '');
        buffer = buffer.slice(index + 1);
        index = buffer.indexOf('\n');
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload) continue;
        let event;
        try {
          event = JSON.parse(payload);
        } catch (error) {
          if (!warnedBadPayload) {
            warnedBadPayload = true;
            log(`token-meter: an event payload was not JSON: ${error.message}`);
          }
          continue;
        }
        dispatch(event);
      }
      if (buffer.length > 4_000_000) buffer = '';
    }
  }

  async function streamLoop() {
    let recycled = false;
    let openedOnce = false;
    while (!state.stopping) {
      if (!base || !upstreamIsLoopback) {
        state.stream = 'off';
        state.streamError = 'OpenCode access is not available';
        await sleep(5_000);
        continue;
      }
      const controller = new AbortController();
      state.controller = controller;
      if (!recycled) state.stream = 'connecting';
      let cutByOurTimer = false;
      const timer = setTimeout(() => {
        cutByOurTimer = true;
        controller.abort();
      }, STREAM_MAX_MS);
      try {
        const streamUrl = new URL(`${base}/api/event`);
        if (filterStream) for (const type of subscribeTypes) streamUrl.searchParams.append('types', type);
        const answer = await fetchImpl(streamUrl.toString(), {
          headers: { authorization: `Bearer ${token}`, accept: 'text/event-stream' },
          signal: controller.signal,
        });
        if (!answer.ok) {
          if (answer.status === 400 && filterStream) {
            filterStream = false;
            log('token-meter: the server refused the event filter; reading the unfiltered stream');
          }
          throw new Error(`event stream answered ${answer.status}`);
        }
        if (!answer.body) throw new Error('event stream answered without a body');
        state.stream = 'open';
        state.streamError = null;
        if (openedOnce) {
          for (const collector of collectors.values()) {
            if (collector.watched || working(collector)) reconcileGap(collector);
          }
        }
        openedOnce = true;
        if (!recycled) void priceRefresher?.refresh();
        await consume(answer.body);
      } catch (error) {
        if (!state.stopping && !cutByOurTimer) {
          state.stream = 'retrying';
          state.streamError = error?.message ? String(error.message) : String(error);
          log('token-meter: event stream', state.streamError);
        }
      } finally {
        clearTimeout(timer);
        state.controller = null;
      }
      recycled = cutByOurTimer;
      if (state.stopping) break;
      if (!cutByOurTimer && state.stream === 'retrying') await sleep(STREAM_RETRY_MS);
      else await sleep(STREAM_REOPEN_MS);
    }
  }

  const ticker = setInterval(() => {
    const now = Date.now();
    for (const collector of [...collectors.values()]) {
      const tree = treeOf(collector);
      const active = tree.some(working);
      if (!active && now - Math.max(collector.watchedAt, collector.touchedAt) > COLLECTOR_TTL_MS) {
        dropTree(collector);
        continue;
      }
      sampleCollector(collector, now, tree);
      if (!collector.watched || now - collector.watchedAt > HOT_MS) continue;
      void refreshLineage(collector);
      for (const member of tree) {
        const mayLoad =
          member !== collector &&
          member.historyAt === 0 &&
          !member.loading &&
          !member.turnActive &&
          member.status !== 'streaming' &&
          now - member.historyTriedAt >= SUBAGENT_HISTORY_RETRY_MS;
        if (mayLoad) void loadHistory(member, apiGet, 0, { stepsOnly: true });
      }
    }
  }, TICK_MS);
  ticker.unref?.();
  const saveTimer = setInterval(() => {
    for (const collector of collectors.values()) {
      if (!collector.captureDirty) continue;
      recordings.capture(collector, Date.now());
      collector.captureDirty = false;
    }
    void recordings.flush();
  }, RECORDING_SAVE_MS);
  const discoveryTimer = setInterval(() => void discoverRunning(), RECORDING_SCAN_MS);
  saveTimer.unref?.();
  discoveryTimer.unref?.();

  const json = (res, status, body) => {
    const payload = JSON.stringify(body);
    res.writeHead(status, {
      'content-type': 'application/json',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
    res.end(payload);
  };

  const server = http.createServer((req, res) => {
    handle(req, res).catch((error) => {
      log(`token-meter: ${req.method} ${req.url} failed: ${error?.message ?? error}`);
      if (res.destroyed || res.writableEnded) return;
      if (!res.headersSent) json(res, 500, { ok: false, error: 'internal error' });
      else res.destroy();
    });
  });

  async function handle(req, res) {
    if (!authorized(req.headers.authorization)) {
      json(res, 401, { error: 'unauthorized' });
      return;
    }
    if (req.method !== 'GET') {
      json(res, 405, { ok: false, error: 'only GET is served' });
      return;
    }
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/health') {
      json(res, 200, { ok: true, pid: process.pid, upstream: Boolean(base), stream: state.stream });
      return;
    }
    if (url.pathname === '/state') {
      const session = url.searchParams.get('session') ?? '';
      if (!/^ses[\w-]{1,120}$/.test(session)) {
        json(res, 400, { ok: false, error: 'session is required' });
        return;
      }
      const collector = getCollector(session);
      const first = collector.historyAt === 0;
      if (!base || !upstreamIsLoopback) {
        json(res, 200, {
          ...snapshot(collector, Date.now(), [collector], activePriceBook, priceOverrides),
          ok: false,
          error: !base
            ? 'OpenCode access is not available. Approve the extension in Settings → Extensions.'
            : 'OpenCode access is not on loopback; refusing to send the token.',
          stream: { state: 'off', error: state.streamError },
          loading: false,
        });
        return;
      }
      const now = Date.now();
      const stale = now - collector.historyAt > HISTORY_RECONCILE_MS && !collector.turnActive;
      const cutRetry = collector.historyCut && !collector.turnActive && now - collector.historyAt > 15_000;
      if (stale) void readTurnStart(collector, true);
      const mayLoad =
        !collector.loading &&
        now - collector.historyTriedAt >= (collector.error ? 15_000 : 0) &&
        (first || stale || cutRetry);
      if (mayLoad) {
        const run = loadHistory(collector, apiGet, first ? now + FIRST_LOAD_BUDGET_MS : 0);
        if (first) await run;
      } else if (first && collector.loading) {
        await collector.loading;
      }
      if (!mayLoad) {
        const missingSteps = collector.totals.steps > collector.steps.length;
        const recordedOut = collector.totals.output + collector.totals.reasoning;
        const stepOut = collector.steps.reduce((sum, step) => sum + (step.tokens ?? 0), 0);
        if (missingSteps || recordedOut > stepOut) reconcileGap(collector, now);
      }
      const tree = treeOf(collector);
      const snapshotAt = Date.now();
      sampleCollector(collector, snapshotAt, tree);
      const answer = snapshot(collector, snapshotAt, tree, activePriceBook, priceOverrides);
      const statusSurface = url.searchParams.get('surface') === 'status';
      if (statusSurface) {
        delete answer.steps;
        delete answer.seriesLong;
        delete answer.seriesWide;
        delete answer.subagents;
        delete answer.cost;
        delete answer.models;
        delete answer.turn;
        delete answer.rates;
      } else if (url.searchParams.get('steps') === String(answer.stepsSeq)) delete answer.steps;
      json(res, 200, {
        ...answer,
        ...(statusSurface ? {} : { recording: recordingWire(collector) }),
        stream: { state: state.stream, error: state.streamError, since: state.since },
        loading: Boolean(collector.loading),
      });
      return;
    }
    json(res, 404, { ok: false, error: 'not found' });
  }

  return {
    server,
    start() {
      server.listen(port, '127.0.0.1');
      void streamLoop();
      void discoverRunning();
      if (priceRefresher) {
        void priceRefresher.refresh();
        priceTimer = setInterval(() => void priceRefresher.refresh(), priceRefreshMs);
        priceTimer.unref?.();
      }
      return server;
    },
    async stop() {
      state.stopping = true;
      clearInterval(ticker);
      clearInterval(saveTimer);
      clearInterval(discoveryTimer);
      if (priceTimer) clearInterval(priceTimer);
      state.controller?.abort();
      server.close();
      for (const collector of collectors.values()) recordings.capture(collector, Date.now());
      await recordings.flush();
    },
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const isMain = process.argv[1] && process.argv[1].endsWith('main.js') && !process.env.TOKEN_METER_NO_LISTEN;
if (isMain) {
  const service = createService({ log: (message) => console.error(message) });
  service.start().on('listening', () => console.error(`token-meter: service on 127.0.0.1:${PORT}`));
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, async () => {
      await service.stop();
      process.exit(0);
    });
  }
}
