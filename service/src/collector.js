import { ratesOf } from '../../shared/chart.js';
import { isPeakAt, tariffTiers, timeTariff } from '../../shared/pricing.js';
import { computeApiValue, resolvePrice } from '../../shared/price-resolve.js';

const HISTORY_PAGES = 20;
const HISTORY_PAGE_SIZE = 100;
const MAX_STEPS = 1000;
const SERIES_POINTS = 240;
const LONG_POINTS = 300;
const LONG_MIN_POINTS = 61;
const SERIES_INTERVAL_MS = 250;
const LONG_BUCKET_MS = 1000;
const LIVE_WINDOW_MS = 3_000;
const DEFAULT_CHARS_PER_TOKEN = 0.24;
const TOOL_CHARS_MAX = 200;
const SUBAGENT_RANK = { streaming: 0, tool: 1, 'waiting-permission': 2, 'waiting-question': 2 };
const ROSTER_CAP = 200;
const ROSTER_TTL_MS = 60 * 60_000;
const WIDE_POINTS = 360;
const WIDE_BUCKET_MS = 10_000;

export const LIVE_TYPES = new Set([
  'session.execution.started',
  'session.execution.succeeded',
  'session.execution.failed',
  'session.execution.interrupted',
  'session.step.started',
  'session.step.streamed',
  'session.step.ended',
  'session.step.failed',
  'session.text.started',
  'session.text.delta',
  'session.text.ended',
  'session.reasoning.started',
  'session.reasoning.delta',
  'session.reasoning.ended',
  'session.tool.input.started',
  'session.tool.input.delta',
  'session.tool.input.ended',
  'session.tool.called',
  'session.tool.success',
  'session.tool.failed',
  'session.usage.updated',
  'session.usage.recorded',
  'permission.asked',
  'permission.replied',
  'form.created',
  'form.replied',
  'form.cancelled',
]);

const emptyTotals = () => ({
  input: 0,
  output: 0,
  reasoning: 0,
  cacheRead: 0,
  cacheWrite: 0,
  cost: 0,
  steps: 0,
});

export function createCollector(id, options = {}) {
  return {
    id,
    parentId: null,
    title: null,
    watched: false,
    watchedAt: 0,
    lineageAt: 0,
    lineageTriedAt: 0,
    lineageLoading: false,
    model: null,
    provider: null,
    status: 'idle',
    pendingTools: 0,
    error: null,
    totals: emptyTotals(),
    estimatedReasoning: 0,
    totalsFrom: 'history',
    steps: [],
    stepsSeq: 0,
    knownSteps: 0,
    series: [],
    seriesLong: [],
    seriesWide: [],
    chars: [],
    charsPerToken: DEFAULT_CHARS_PER_TOKEN,
    calibrated: false,
    calibrationKey: null,
    modelCalibration: options.modelCalibration ?? null,
    stream: null,
    deltaParts: new Set(),
    turnActive: false,
    turnStartedAt: 0,
    turnStartTriedAt: 0,
    turnStartLoading: false,
    ttftMs: null,
    lastTtftMs: null,
    lastStep: null,
    historyAt: 0,
    historyPartial: false,
    historyCut: false,
    historyTriedAt: 0,
    loading: null,
    derived: null,
    touchedAt: Date.now(),
  };
}

export function wantsEvent(type) {
  return LIVE_TYPES.has(type);
}

function partKey(type, data) {
  const kind = type.includes('reasoning') ? 'reasoning' : type.includes('tool.input') ? 'tool' : 'text';
  return `${kind}:${data.assistantMessageID ?? ''}:${data.ordinal ?? data.id ?? ''}`;
}

function addChars(collector, type, data, at) {
  const delta = type.endsWith('.delta');
  let n;
  if (delta) {
    n = typeof data.delta === 'string' ? data.delta.length : 0;
  } else if (type === 'session.tool.input.ended') {
    if (typeof data.text === 'string') n = data.text.length;
    else if (typeof data.input === 'string') n = data.input.length;
    else if (data.input !== undefined && data.input !== null) n = JSON.stringify(data.input).length;
    else n = 0;
  } else {
    n = typeof data.text === 'string' ? data.text.length : 0;
  }
  if (!n) return;
  const parts = collector.stream ? (collector.stream.deltaParts ??= new Set()) : (collector.deltaParts ??= new Set());
  const key = partKey(type, data);
  if (!delta && parts.has(key)) return;
  if (delta) parts.add(key);
  if (
    collector.stream &&
    (type === 'session.reasoning.delta' || type === 'session.reasoning.ended') &&
    (!data.assistantMessageID || !collector.stream.messageID || collector.stream.messageID === data.assistantMessageID)
  ) {
    collector.stream.reasoningChars += n;
  }
  const isTool = type === 'session.tool.input.delta' || type === 'session.tool.input.ended';
  if (isTool) {
    if (!collector.stream) return;
    collector.stream.toolCharsRaw += n;
    const toolKey = typeof data.id === 'string' ? data.id : 'tool';
    const used = collector.stream.toolChars.get(toolKey) ?? 0;
    const capped = Math.min(n, Math.max(0, TOOL_CHARS_MAX - used));
    collector.stream.toolChars.set(toolKey, used + capped);
    addWindowChars(collector, data, capped, at, n);
    return;
  }
  addWindowChars(collector, data, n, at);
}

function addWindowChars(collector, data, windowN, at, rawN = windowN) {
  if (collector.stream) {
    if (typeof data.assistantMessageID === 'string' && !collector.stream.messageID) {
      collector.stream.messageID = data.assistantMessageID;
    }
    if (!data.assistantMessageID || !collector.stream.messageID || collector.stream.messageID === data.assistantMessageID) {
      collector.stream.chars += rawN;
    }
  }
  if (windowN > 0) {
    const previous = collector.chars[collector.chars.length - 1];
    const t = previous && previous.t > at ? previous.t : at;
    collector.chars.push({ t, n: windowN });
    const floor = t - LIVE_WINDOW_MS * 2;
    while (collector.chars.length && collector.chars[0].t < floor) collector.chars.shift();
  }
}

function noteFirstOutput(collector, type, at) {
  if (!collector.stream) return;
  const isOutput =
    type === 'session.text.started' ||
    type === 'session.text.delta' ||
    type === 'session.reasoning.started' ||
    type === 'session.reasoning.delta' ||
    type === 'session.tool.input.started' ||
    type === 'session.tool.input.delta';
  if (!isOutput) return;
  if (collector.stream.firstOutputAt) return;
  collector.stream.firstOutputAt = at;
  const startedAt = collector.stream.started;
  collector.ttftMs = startedAt ? Math.max(0, at - startedAt) : null;
}

function charsInWindow(collector, now) {
  let sum = 0;
  for (let i = collector.chars.length - 1; i >= 0; i -= 1) {
    const bucket = collector.chars[i];
    if (now - bucket.t > LIVE_WINDOW_MS) break;
    sum += bucket.n;
  }
  return sum;
}

function sameShape(tokens) {
  return {
    input: tokens?.input ?? 0,
    output: tokens?.output ?? 0,
    reasoning: tokens?.reasoning ?? 0,
    cacheRead: tokens?.cache?.read ?? 0,
    cacheWrite: tokens?.cache?.write ?? 0,
  };
}

function calibrationKey(collector) {
  return collector.provider && collector.model ? `${collector.provider}|${collector.model}` : null;
}

function syncModelCalibration(collector) {
  const key = calibrationKey(collector);
  if (key === collector.calibrationKey) return;
  collector.calibrationKey = key;
  if (key && collector.modelCalibration?.has(key)) {
    collector.charsPerToken = collector.modelCalibration.get(key);
    collector.calibrated = true;
  } else {
    collector.charsPerToken = DEFAULT_CHARS_PER_TOKEN;
    collector.calibrated = false;
  }
}

function calibrate(collector, chars, tokens, { direct = false, hiddenReasoning = false } = {}) {
  if (!chars || !tokens || hiddenReasoning) return;
  if (tokens < 40 || chars < 120) return;
  const ratio = tokens / chars;
  if (!Number.isFinite(ratio) || ratio <= 0) return;
  const clamped = Math.min(0.55, Math.max(0.10, ratio));
  if (!collector.calibrated || direct) {
    collector.charsPerToken = clamped;
    collector.calibrated = true;
  } else {
    collector.charsPerToken = collector.charsPerToken * 0.65 + clamped * 0.35;
  }
  if (collector.modelCalibration) {
    const key = calibrationKey(collector);
    if (key) collector.modelCalibration.set(key, collector.charsPerToken);
  }
}

function raisedTotals(current, shape, cost = null, steps = null) {
  return {
    input: Math.max(current.input, shape.input),
    output: Math.max(current.output, shape.output),
    reasoning: Math.max(current.reasoning, shape.reasoning),
    cacheRead: Math.max(current.cacheRead, shape.cacheRead),
    cacheWrite: Math.max(current.cacheWrite, shape.cacheWrite),
    cost: Math.max(current.cost, typeof cost === 'number' ? cost : current.cost),
    steps: typeof steps === 'number' ? Math.max(current.steps, steps) : current.steps,
  };
}

export function applyRecord(collector, record) {
  if (!record) return;
  const updated = record.time?.updated ?? record.time?.created;
  if (typeof updated === 'number' && updated > (collector.recordUpdatedAt ?? 0)) {
    collector.recordUpdatedAt = updated;
  }
  if (typeof record.title === 'string' && record.title) collector.title = record.title;
  if (typeof record.model?.id === 'string') collector.model = record.model.id;
  if (typeof record.model?.providerID === 'string') collector.provider = record.model.providerID;
  syncModelCalibration(collector);
  const busy = record.time?.busy;
  const idle = record.time?.idle;
  const working = Boolean(busy && (!idle || busy > idle));
  if (working) {
    if (collector.status === 'idle') collector.status = 'streaming';
    collector.turnActive = true;
  } else if (collector.status !== 'failed') {
    const staleStream = Boolean(collector.stream && idle && collector.stream.startedAt && idle > collector.stream.startedAt);
    if (!collector.stream || staleStream) {
      collector.status = 'idle';
      collector.turnActive = false;
      collector.stream = null;
      collector.pendingTools = 0;
    }
  }
  const tokens = record.tokens;
  if (!tokens) return;
  collector.totals = raisedTotals(collector.totals, sameShape(tokens), record.cost);
  collector.totalsFrom = 'usage';
}

function pushStep(collector, step) {
  if (!(step.total > 0)) return;
  collector.stepsSeq += 1;
  collector.steps.push(step);
  if (collector.steps.length > MAX_STEPS) collector.steps.splice(0, collector.steps.length - MAX_STEPS);
}

function partSpan(message) {
  const parts = Array.isArray(message?.content) ? message.content : [];
  let start = 0;
  let end = 0;
  let tool = false;
  for (const part of parts) {
    const time = part?.time ?? {};
    if (part?.type === 'text' || part?.type === 'reasoning') {
      if (typeof time.created === 'number' && (!start || time.created < start)) start = time.created;
      if (typeof time.completed === 'number' && time.completed > end) end = time.completed;
    } else if (part?.type === 'tool') {
      tool = true;
      if (typeof time.created === 'number' && (!start || time.created < start)) start = time.created;
    }
  }
  if (tool && !end && typeof message?.time?.streamed === 'number') end = message.time.streamed;
  return start && end && end > start ? { start, end } : null;
}

function stepFromMessage(message, estReasoning = 0) {
  const tokens = message?.tokens;
  const created = message?.time?.created;
  const streamed = message?.time?.streamed;
  if (!tokens || typeof created !== 'number') return null;
  const output = (tokens.output ?? 0) + (tokens.reasoning ?? 0);
  const span = partSpan(message);
  const ms = span ? span.end - span.start : typeof streamed === 'number' ? Math.max(0, streamed - created) : 0;
  return {
    id: message.id,
    at: typeof streamed === 'number' ? streamed : created,
    model: typeof message.model?.id === 'string' ? message.model.id : null,
    provider: typeof message.model?.providerID === 'string' ? message.model.providerID : null,
    tokens: output,
    total: (tokens.input ?? 0) + output,
    cost: typeof message.cost === 'number' ? message.cost : 0,
    cacheRead: tokens.cache?.read ?? 0,
    cacheWrite: tokens.cache?.write ?? 0,
    ms,
    tps: ms > 150 ? Math.round((output / ms) * 1000 * 10) / 10 : null,
    ttftMs: span ? Math.max(0, span.start - created) : null,
    aborted: Boolean(message.error),
    measured: true,
    estReasoning,
  };
}

export async function loadHistory(collector, apiGet, deadline = 0, { stepsOnly = false } = {}) {
  if (collector.loading) return collector.loading;
  collector.historyTriedAt = Date.now();
  const run = (async () => {
    const messages = [];
    let cursor = null;
    let complete = true;
    let cutByDeadline = false;
    for (let page = 0; page < HISTORY_PAGES; page += 1) {
      if (deadline && Date.now() > deadline) {
        complete = false;
        cutByDeadline = true;
        break;
      }
      const query = new URLSearchParams({ type: 'assistant', limit: String(HISTORY_PAGE_SIZE) });
      if (cursor) query.set('cursor', cursor);
      else query.set('order', 'desc');
      const answer = await apiGet(`/api/session/${encodeURIComponent(collector.id)}/message?${query.toString()}`);
      const data = Array.isArray(answer?.data) ? answer.data : [];
      messages.push(...data);
      cursor = answer?.cursor?.next ?? null;
      if (!cursor || data.length === 0) break;
    }
    if (cursor) complete = false;
    messages.sort((a, b) => (a?.time?.created ?? 0) - (b?.time?.created ?? 0));

    const totals = emptyTotals();
    const steps = [];
    let calibChars = 0;
    let calibTokens = 0;
    let histEstReasoning = 0;
    for (const message of messages) {
      if (message?.type !== 'assistant' || !message.tokens) continue;
      const shape = sameShape(message.tokens);
      totals.input += shape.input;
      totals.output += shape.output;
      totals.reasoning += shape.reasoning;
      totals.cacheRead += shape.cacheRead;
      totals.cacheWrite += shape.cacheWrite;
      totals.cost += typeof message.cost === 'number' ? message.cost : 0;
      totals.steps += 1;
      const split = messageCharsSplit(message);
      let estReasoning = 0;
      if (shape.reasoning === 0 && shape.output > 0 && split.reasoning > 0 && split.total > 0) {
        estReasoning = Math.min(shape.output, Math.round(shape.output * (split.reasoning / split.total)));
      }
      histEstReasoning += estReasoning;
      const step = stepFromMessage(message, estReasoning);
      if (step) steps.push(step);
      if (split.total > 0 && !(shape.reasoning > 0 && split.reasoning === 0)) {
        calibChars += split.total;
        calibTokens += shape.output + shape.reasoning;
      }
    }
    collector.knownSteps = Math.max(collector.knownSteps, totals.steps);
    if (!stepsOnly) {
      const cumulative = collector.totalsFrom === 'usage';
      collector.totals = raisedTotals(collector.totals, totals, totals.cost, totals.steps);
      if (!cumulative) collector.totalsFrom = 'history';
    }
    const seen = new Set(steps.map((step) => step.id));
    let unseenEst = 0;
    for (const step of collector.steps) {
      if (step.id && !seen.has(step.id)) {
        steps.push(step);
        unseenEst += step.estReasoning ?? 0;
      }
    }
    steps.sort((a, b) => a.at - b.at);
    collector.steps = steps.slice(-MAX_STEPS);
    collector.model = collector.stream?.model ?? steps.at(-1)?.model ?? collector.model;
    collector.provider = collector.stream?.provider ?? steps.at(-1)?.provider ?? collector.provider;
    syncModelCalibration(collector);
    collector.stepsSeq += 1;
    collector.lastStep = [...collector.steps].reverse().find((step) => step.tps) ?? null;
    collector.lastTtftMs = [...collector.steps].reverse().find((step) => step.ttftMs > 0)?.ttftMs ?? null;
    collector.estimatedReasoning = Math.max(collector.estimatedReasoning, histEstReasoning + unseenEst);
    if (calibTokens > 0 && calibChars > 0) calibrate(collector, calibChars, calibTokens, { direct: calibTokens >= 200 });
    collector.historyPartial = !complete;
    collector.historyCut = cutByDeadline;
    collector.historyAt = Date.now();
    collector.error = null;
    return complete;
  })()
    .catch((error) => {
      collector.error = error?.message ?? String(error);
      collector.historyPartial = true;
      collector.historyCut = false;
      return false;
    })
    .finally(() => {
      collector.loading = null;
    });
  collector.loading = run;
  return run;
}

function messageCharsSplit(message) {
  let total = 0;
  let reasoning = 0;
  if (!Array.isArray(message?.content)) return { total, reasoning };
  for (const part of message.content) {
    if (part?.type === 'reasoning') {
      const len =
        typeof part.text === 'string' ? part.text.length : typeof part.content === 'string' ? part.content.length : 0;
      reasoning += len;
      total += len;
    } else if (typeof part?.text === 'string') total += part.text.length;
    else if (typeof part?.content === 'string') total += part.content.length;
    else if (part?.state?.input !== undefined) total += JSON.stringify(part.state.input).length;
  }
  return { total, reasoning };
}

function textChars(message) {
  return messageCharsSplit(message).total;
}

export function applyEvent(collector, event) {
  const type = event?.type;
  if (!wantsEvent(type)) return;
  const data = event.data ?? {};
  if (data.sessionID && data.sessionID !== collector.id) return;
  if (!data.sessionID && type === 'form.created' && data.form?.sessionID !== collector.id) return;
  const at = typeof event.created === 'number' ? event.created : Date.now();

  switch (type) {
    case 'session.execution.started':
      collector.turnActive = true;
      collector.status = 'streaming';
      collector.error = null;
      collector.turnStartedAt = typeof data.started === 'number' ? data.started : at;
      return;
    case 'session.tool.called':
      collector.pendingTools += 1;
      collector.status = 'tool';
      if (collector.stream) collector.stream.hadTool = true;
      return;
    case 'session.tool.success':
    case 'session.tool.failed':
      collector.pendingTools = Math.max(0, collector.pendingTools - 1);
      if (collector.pendingTools === 0 && collector.status === 'tool') {
        collector.status = collector.stream || collector.turnActive ? 'streaming' : 'idle';
      }
      return;
    case 'session.execution.succeeded':
    case 'session.execution.interrupted':
      collector.turnActive = false;
      collector.status = 'idle';
      collector.stream = null;
      collector.pendingTools = 0;
      return;
    case 'session.execution.failed':
      collector.turnActive = false;
      collector.status = 'failed';
      collector.stream = null;
      collector.pendingTools = 0;
      return;
    case 'permission.asked':
      collector.status = 'waiting-permission';
      return;
    case 'permission.replied':
      if (collector.status === 'waiting-permission') collector.status = collector.turnActive ? 'streaming' : 'idle';
      return;
    case 'form.created':
      collector.status = 'waiting-question';
      return;
    case 'form.replied':
    case 'form.cancelled':
      if (collector.status === 'waiting-question') collector.status = collector.turnActive ? 'streaming' : 'idle';
      return;
    case 'session.step.started':
      collector.pendingTools = 0;
      if (typeof data.model?.id === 'string') collector.model = data.model.id;
      if (typeof data.model?.providerID === 'string') collector.provider = data.model.providerID;
      syncModelCalibration(collector);
      collector.stream = {
        started: typeof data.started === 'number' ? data.started : at,
        startedAt: at,
        streamedAt: null,
        model: collector.model,
        provider: collector.provider,
        messageID: data.assistantMessageID ?? null,
        chars: 0,
        firstOutputAt: null,
        toolChars: new Map(),
        toolCharsRaw: 0,
        reasoningChars: 0,
        hadTool: false,
        deltaParts: new Set(),
      };
      collector.ttftMs = null;
      collector.status = 'streaming';
      return;
    case 'session.step.streamed':
      if (collector.stream && (!data.assistantMessageID || collector.stream.messageID === data.assistantMessageID)) {
        collector.stream.streamedAt = at;
      }
      return;
    case 'session.step.ended':
    case 'session.step.failed': {
      const tokens = data.tokens ? sameShape(data.tokens) : null;
      const stream = collector.stream;
      if (tokens) {
        const output = tokens.output + tokens.reasoning;
        let estReasoning = 0;
        if (tokens.reasoning === 0 && tokens.output > 0 && stream?.reasoningChars > 0) {
          if (stream.hadTool && stream.toolCharsRaw === 0) {
            estReasoning = Math.min(tokens.output, Math.round(stream.reasoningChars * collector.charsPerToken));
          } else if (stream.chars > 0) {
            estReasoning = Math.min(tokens.output, Math.round(tokens.output * (stream.reasoningChars / stream.chars)));
          } else {
            estReasoning = Math.min(tokens.output, Math.round(stream.reasoningChars * collector.charsPerToken));
          }
        }
        const startedAt = stream?.firstOutputAt ?? stream?.started ?? at;
        const endAt = stream?.streamedAt ?? at;
        const ms = Math.max(0, endAt - startedAt);
        const step = {
          id: data.assistantMessageID ?? null,
          at: endAt,
          model: stream?.model ?? collector.model,
          provider: stream?.provider ?? collector.provider,
          tokens: output,
          total: tokens.input + output,
          cost: typeof data.cost === 'number' ? data.cost : 0,
          cacheRead: tokens.cacheRead,
          cacheWrite: tokens.cacheWrite,
          ms,
          tps: ms > 150 ? Math.round((output / ms) * 1000 * 10) / 10 : null,
          ttftMs: stream?.firstOutputAt && stream?.started ? Math.max(0, stream.firstOutputAt - stream.started) : null,
          aborted: data.error?.type === 'aborted',
          measured: true,
          estReasoning,
        };
        const known = step.id && collector.steps.some((item) => item.id === step.id);
        if (!known) {
          pushStep(collector, step);
          if (collector.totalsFrom !== 'usage') {
            collector.totals = {
              input: collector.totals.input + tokens.input,
              output: collector.totals.output + tokens.output,
              reasoning: collector.totals.reasoning + tokens.reasoning,
              cacheRead: collector.totals.cacheRead + tokens.cacheRead,
              cacheWrite: collector.totals.cacheWrite + tokens.cacheWrite,
              cost: collector.totals.cost + (typeof data.cost === 'number' ? data.cost : 0),
              steps: collector.totals.steps + 1,
            };
            collector.totalsFrom = 'events';
          } else {
            collector.totals = { ...collector.totals, steps: collector.totals.steps + 1 };
          }
          collector.estimatedReasoning += estReasoning;
        }
        if (stream?.chars > 0 && !(stream.hadTool && stream.toolCharsRaw === 0)) {
          calibrate(collector, stream.chars, output, { hiddenReasoning: tokens.reasoning > 0 && stream.reasoningChars === 0 });
        }
        collector.lastStep = step;
        if (step.ttftMs > 0) collector.lastTtftMs = step.ttftMs;
      }
      collector.stream = null;
      collector.status = collector.pendingTools > 0 ? 'tool' : 'idle';
      return;
    }
    case 'session.usage.updated':
    case 'session.usage.recorded': {
      if (!data.tokens) return;
      collector.totals = raisedTotals(collector.totals, sameShape(data.tokens), data.cost, collector.steps.length);
      collector.totalsFrom = 'usage';
      return;
    }
    default:
      noteFirstOutput(collector, type, at);
      addChars(collector, type, data, at);
  }
}

function memberRate(collector, now) {
  if (collector.status !== 'streaming') return 0;
  const firstAt = collector.stream?.firstOutputAt;
  const elapsed =
    typeof firstAt === 'number' && now >= firstAt && now - firstAt < LIVE_WINDOW_MS
      ? Math.min(LIVE_WINDOW_MS, Math.max(1000, now - firstAt))
      : LIVE_WINDOW_MS;
  return (charsInWindow(collector, now) / (elapsed / 1000)) * collector.charsPerToken;
}

function addWideBucket(collector, now, value) {
  const t = now - (now % WIDE_BUCKET_MS);
  const last = collector.seriesWide[collector.seriesWide.length - 1];
  if (last && last.t > t) return;
  if (last && last.t === t) {
    last.sum += value;
    last.n += 1;
    return;
  }
  collector.seriesWide.push({ t, sum: value, n: 1 });
  if (collector.seriesWide.length > WIDE_POINTS) {
    collector.seriesWide.splice(0, collector.seriesWide.length - WIDE_POINTS);
  }
}

function addLongBucket(collector, now, value) {
  const t = now - (now % LONG_BUCKET_MS);
  const last = collector.seriesLong[collector.seriesLong.length - 1];
  if (last && last.t > t) return;
  if (last && last.t === t) {
    last.sum += value;
    last.n += 1;
    return;
  }
  collector.seriesLong.push({ t, sum: value, n: 1 });
  if (collector.seriesLong.length > LONG_POINTS) {
    collector.seriesLong.splice(0, collector.seriesLong.length - LONG_POINTS);
  }
}

function sample(collector, now, tree, force) {
  const streaming = tree.some((member) => member.status === 'streaming');
  const rate = streaming ? tree.reduce((sum, member) => sum + memberRate(member, now), 0) : 0;
  const last = collector.series[collector.series.length - 1];
  if (!last || now - last.t >= SERIES_INTERVAL_MS || (force && now > last.t)) {
    const value = Math.round(rate * 10) / 10;
    collector.series.push({ t: now, v: value });
    if (collector.series.length > SERIES_POINTS) collector.series.splice(0, collector.series.length - SERIES_POINTS);
    addLongBucket(collector, now, value);
    addWideBucket(collector, now, value);
  }
  return rate;
}

export function tick(collector, now = Date.now(), tree = [collector]) {
  return sample(collector, now, tree, false);
}

export function tickFinal(collector, now = Date.now(), tree = [collector]) {
  return sample(collector, now, tree, true);
}

function treeStatus(collector, tree) {
  const streaming = tree.some((member) => member.status === 'streaming');
  if (streaming && collector.status !== 'streaming') return { status: 'streaming', subagent: true };
  if (collector.status !== 'idle') return { status: collector.status, subagent: false };
  const waiting = tree.find((member) => member.status === 'waiting-permission' || member.status === 'waiting-question');
  if (waiting) return { status: waiting.status, subagent: true };
  if (tree.some((member) => member.status === 'tool')) return { status: 'tool', subagent: true };
  return { status: collector.status, subagent: false };
}

function modelRates(steps, model, provider = null) {
  if (!model) return null;
  const rows = [];
  for (const step of steps) {
    if (step.model !== model || !(step.cost > 0)) continue;
    if (provider && step.provider && step.provider !== provider) continue;
    const input = step.total - step.tokens;
    if (!(input >= 0) || !(step.cacheRead >= 0)) continue;
    rows.push([input, step.tokens, step.cacheRead, step.cost * 1e6]);
  }
  if (rows.length < 8 || !rows.some((row) => row[2] > 0)) return null;
  const n = 3;
  const scale = Array.from({ length: n }, (_, column) =>
    Math.sqrt(rows.reduce((sum, row) => sum + row[column] * row[column], 0) / rows.length),
  );
  if (scale.some((value) => !(value > 0))) return null;
  const a = Array.from({ length: n }, () => Array(n).fill(0));
  const b = Array(n).fill(0);
  for (const row of rows) {
    for (let i = 0; i < n; i += 1) {
      const left = row[i] / scale[i];
      b[i] += left * row[3];
      for (let j = 0; j < n; j += 1) a[i][j] += left * (row[j] / scale[j]);
    }
  }
  const maxPivot = Math.max(...a.map((row, i) => Math.abs(row[i])));
  for (let column = 0; column < n; column += 1) {
    let pivot = column;
    for (let row = column + 1; row < n; row += 1) {
      if (Math.abs(a[row][column]) > Math.abs(a[pivot][column])) pivot = row;
    }
    if (Math.abs(a[pivot][column]) < maxPivot * 1e-10) return null;
    [a[column], a[pivot]] = [a[pivot], a[column]];
    [b[column], b[pivot]] = [b[pivot], b[column]];
    for (let row = 0; row < n; row += 1) {
      if (row === column) continue;
      const factor = a[row][column] / a[column][column];
      for (let k = column; k < n; k += 1) a[row][k] -= factor * a[column][k];
      b[row] -= factor * b[column];
    }
  }
  const x = b.map((value, i) => value / a[i][i] / scale[i]);
  if (x.some((value) => !Number.isFinite(value) || value < -1e-6)) return null;
  let error = 0;
  let scaleY = 0;
  for (const row of rows) {
    const predicted = row[0] * x[0] + row[1] * x[1] + row[2] * x[2];
    error += (row[3] - predicted) ** 2;
    scaleY += row[3] ** 2;
  }
  if (scaleY <= 0) return null;
  const relative = Math.sqrt(error / rows.length) / Math.sqrt(scaleY / rows.length);
  if (relative > 1e-4) return null;
  const round = (value) => Math.round(value * 1e6) / 1e6;
  return { model, input: round(x[0]), output: round(x[1]), cacheRead: round(x[2]) };
}

export function snapshot(collector, now = Date.now(), tree = [collector], priceBook = null, overrides = null) {
  const members = tree.length ? tree : [collector];
  const totals = emptyTotals();
  for (const member of members) {
    totals.input += member.totals.input;
    if (member.totals.reasoning > 0) {
      totals.output += member.totals.output;
      totals.reasoning += member.totals.reasoning;
    } else {
      const est = Math.min(member.totals.output, member.estimatedReasoning ?? 0);
      totals.output += Math.max(0, member.totals.output - est);
      totals.reasoning += est;
    }
    totals.cacheRead += member.totals.cacheRead;
    totals.cacheWrite += member.totals.cacheWrite;
    totals.cost += member.totals.cost;
    totals.steps += member.totals.steps;
  }
  const stepsKey = members.map((member) => `${member.id}:${member.seqEpoch ?? 0}:${member.stepsSeq}:${member.steps.length}`).join('|');
  let derived = collector.derived;
  if (derived?.key !== stepsKey) {
    const steps = [];
    const subOwner = new Map();
    for (const member of members) {
      for (const step of member.steps) {
        steps.push(step);
        if (member !== collector) subOwner.set(step, member.id);
      }
    }
    steps.sort((a, b) => a.at - b.at);
    const shownSteps = steps.slice(-MAX_STEPS);
    const mainSteps = steps.filter((step) => !subOwner.has(step));
    const rates = ratesOf(steps);
    const mainRates = mainSteps.length < steps.length ? ratesOf(mainSteps) : null;
    derived = {
      key: stepsKey,
      steps,
      subOwner,
      shownSteps,
      rates,
      mainRates,
      wire: shownSteps.map((step) => ({
        tokens: step.tokens,
        in: Math.max(0, (step.total ?? step.tokens) - step.tokens),
        ms: step.ms,
        tps: step.tps,
        aborted: step.aborted,
        at: step.at,
        cost: Math.round((step.cost ?? 0) * 1e6) / 1e6,
        ...(subOwner.has(step) ? { sub: subOwner.get(step) } : {}),
      })),
      ratesByModel: new Map(),
    };
    collector.derived = derived;
  }
  const { steps, subOwner, shownSteps, rates, mainRates, wire } = derived;
  let mainWire = null;
  if (mainRates && mainRates.peak > 0) {
    const round10 = (value) => Math.round(value * 10) / 10;
    const mainAvgWire = round10(mainRates.avg);
    const mainPeakWire = round10(mainRates.peak);
    const avgDiffers = Math.round(mainAvgWire) !== Math.round(round10(rates.avg));
    const peakDiffers = Math.round(mainPeakWire) !== Math.round(round10(rates.peak));
    if (avgDiffers || peakDiffers) {
      mainWire = {
        ...(avgDiffers ? { avg: mainAvgWire } : {}),
        ...(peakDiffers ? { peak: mainPeakWire } : {}),
        ...(peakDiffers && mainRates.peakAt ? { peakAt: mainRates.peakAt } : {}),
      };
    }
  }
  const prompt = totals.input + totals.cacheRead + totals.cacheWrite;
  const generated = totals.output + totals.reasoning;
  const consumed = prompt + generated;
  const totalCost = Math.round(totals.cost * 1e6) / 1e6;
  const stepsKnown = members.reduce(
    (sum, member) => sum + Math.max(member.totals.steps, member.steps.length, member.knownSteps),
    0,
  );
  let lastTurnCost = 0;
  let turnTokens = 0;
  let turnSteps = 0;
  let turnPeak = null;
  let turnConsumed = 0;
  if (collector.turnStartedAt) {
    for (const step of steps) {
      if (step.at >= collector.turnStartedAt) {
        lastTurnCost += step.cost ?? 0;
        turnTokens += step.tokens ?? 0;
        turnConsumed += (step.total ?? 0) + (step.cacheRead ?? 0) + (step.cacheWrite ?? 0);
        turnSteps += 1;
        if (!step.aborted && step.tps > (turnPeak?.tps ?? 0)) turnPeak = step;
      }
    }
  }
  lastTurnCost = Math.round(lastTurnCost * 1e6) / 1e6;
  const live = collector.series[collector.series.length - 1]?.v ?? 0;
  const streamer = members.find((member) => member.status === 'streaming' && member.ttftMs != null);
  let lastStepRaw = null;
  let lastStepOwner = null;
  for (const member of members) {
    if (member.lastStep && (!lastStepRaw || member.lastStep.at > lastStepRaw.at)) {
      lastStepRaw = member.lastStep;
      lastStepOwner = member;
    }
  }
  const model = collector.model ?? lastStepRaw?.model ?? null;
  const modelKey = `${collector.provider ?? ''}|${model ?? ''}`;
  let modelCostRates;
  if (derived.ratesByModel.has(modelKey)) {
    modelCostRates = derived.ratesByModel.get(modelKey);
  } else {
    modelCostRates = modelRates(steps, model, collector.provider ?? null);
    derived.ratesByModel.set(modelKey, modelCostRates);
  }
  const tariff = timeTariff(collector.provider, model);
  const tiers = tariff ? tariffTiers(tariff, modelCostRates) : null;
  const pricedSteps = steps.filter((step) => step.model === model && step.cost > 0);
  const ratesNote = modelCostRates
    ? null
    : pricedSteps.length < 8
      ? 'fewSteps'
      : pricedSteps.some((step) => step.cacheRead > 0)
        ? 'nonLinear'
        : 'noCache';
  let api = null;
  let ratesCard = null;
  if (priceBook) {
    const apiKey = `${collector.provider ?? ''}|${model ?? ''}|${overrides ? 'override' : ''}`;
    if (
      !derived.api ||
      derived.apiKey !== apiKey ||
      derived.apiBook !== priceBook ||
      derived.apiOverrides !== overrides
    ) {
      const recovered = modelCostRates
        ? { model, provider: collector.provider ?? null, rates: modelCostRates }
        : null;
      derived.api = computeApiValue(priceBook, steps, {
        model,
        overrides,
        provider: collector.provider ?? null,
        recovered,
      });
      derived.apiBook = priceBook;
      derived.apiKey = apiKey;
      derived.apiOverrides = overrides;
    }
    api = derived.api;
    const lastOfModel = [...steps].reverse().find((item) => item.model === model) ?? null;
    const promptTokens = lastOfModel
      ? Math.max(0, (lastOfModel.total ?? 0) - (lastOfModel.tokens ?? 0)) +
        (lastOfModel.cacheRead ?? 0) +
        (lastOfModel.cacheWrite ?? 0)
      : 0;
    ratesCard = resolvePrice(priceBook, {
      at: now,
      model,
      overrides,
      promptTokens,
      provider: lastOfModel?.provider ?? collector.provider ?? null,
    });
    if (!ratesCard && modelCostRates) {
      ratesCard = {
        checkedAt: null,
        match: 'recovered',
        model,
        name: null,
        provider: collector.provider ?? null,
        rates: {
          cacheRead: modelCostRates.cacheRead ?? 0,
          cacheWrite: modelCostRates.cacheWrite ?? 0,
          input: modelCostRates.input,
          output: modelCostRates.output,
        },
        source: 'billed rates',
        tier: null,
        timeTier: null,
      };
    }
  }
  let apiTurn = 0;
  let billedTurn = 0;
  if (api && collector.turnStartedAt) {
    const turn = api.turnTotals(collector.turnStartedAt);
    apiTurn = turn.api;
    billedTurn = turn.billed;
  }
  const round6 = (value) => (typeof value === 'number' && Number.isFinite(value) ? Math.round(value * 1e6) / 1e6 : null);
  const tariffWire = tariff
    ? {
        provider: collector.provider,
        model,
        peak: isPeakAt(now, tariff.schedule),
        multiplier: tariff.peakMultiplier,
        window: tariff.schedule.label,
        holidayYear: tariff.schedule.holidayYear ?? null,
        holidayStale: tariff.schedule.holidayYear
          ? new Date(now).getUTCFullYear() > tariff.schedule.holidayYear
          : false,
        source: tiers.source,
        tiers: { offPeak: tiers.offPeak, peak: tiers.peak },
      }
    : null;
  const status = treeStatus(collector, members);
  const active = [];
  for (const member of members) {
    if (member === collector) continue;
    const rank = SUBAGENT_RANK[member.status];
    if (rank === undefined) continue;
    active.push({
      rank,
      item: {
        id: member.id,
        title: member.title ?? null,
        status: member.status,
        tps: Math.round(memberRate(member, now) * 10) / 10,
      },
    });
  }
  active.sort((a, b) => a.rank - b.rank || b.item.tps - a.item.tps);
  const roster = [];
  for (const member of members) {
    if (member === collector) continue;
    let lastAt = null;
    for (const step of member.steps) {
      if (typeof step.at === 'number' && (lastAt === null || step.at > lastAt)) lastAt = step.at;
    }
    const touched = Math.max(lastAt ?? 0, member.recordUpdatedAt ?? 0);
    if (touched > 0 && now - touched > ROSTER_TTL_MS) continue;
    const memberRates = ratesOf(member.steps);
    roster.push({
      id: member.id,
      title: member.title ?? null,
      status: member.status,
      tps: Math.round(memberRate(member, now) * 10) / 10,
      cost: round6(member.totals.cost),
      consumed:
        member.totals.input +
        member.totals.output +
        member.totals.reasoning +
        member.totals.cacheRead +
        member.totals.cacheWrite,
      avgTps: Math.round(memberRates.avg * 10) / 10,
      peakTps: Math.round(memberRates.peak * 10) / 10,
      lastAt,
      steps: Math.max(member.totals.steps, member.steps.length, member.knownSteps ?? 0),
    });
  }
  roster.sort((a, b) => {
    if (a.lastAt !== b.lastAt) {
      if (a.lastAt === null) return 1;
      if (b.lastAt === null) return -1;
      return b.lastAt - a.lastAt;
    }
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  const subagents = {
    count: members.length - 1,
    running: active.length,
    loading: members.filter((member) => member !== collector && member.historyAt === 0).length,
    partial: members.filter((member) => member !== collector && member.historyPartial).length,
    streaming: members.filter((member) => member !== collector && member.status === 'streaming').length,
    tool: members.filter((member) => member !== collector && member.status === 'tool').length,
    active: active.slice(0, 8).map((entry) => entry.item),
    members: roster.slice(0, ROSTER_CAP),
  };
  const series = collector.series.slice(-SERIES_POINTS);
  const seriesT0 = series.length ? series[0].t : now;
  const longSeries = collector.seriesLong.length >= LONG_MIN_POINTS ? collector.seriesLong : null;
  const wideSeries = collector.seriesWide.length >= LONG_MIN_POINTS ? collector.seriesWide : null;
  return {
    ok: true,
    session: collector.id,
    status: status.status,
    error: collector.error,
    historyPartial: Boolean(collector.historyPartial),
    totals: {
      input: totals.input,
      output: totals.output,
      reasoning: totals.reasoning,
      cacheRead: totals.cacheRead,
      cacheWrite: totals.cacheWrite,
      cost: totalCost,
      steps: totals.steps,
      prompt,
      generated,
      consumed,
      cacheHitRate: prompt > 0 ? totals.cacheRead / prompt : 0,
      source: collector.totalsFrom,
    },
    cost: priceBook
      ? {
          mode: 'api',
          total: round6(api.total),
          lastTurn: api.total === null || !collector.turnStartedAt ? null : round6(apiTurn),
          perMillion: round6(api.perMillion),
          billed: {
            lastTurn: round6(collector.turnStartedAt ? billedTurn : 0),
            perMillion: round6(api.billed.perMillion),
            total: round6(api.billed.total),
          },
          rates: ratesCard
            ? {
                provider: ratesCard.provider,
                model: ratesCard.model,
                name: ratesCard.name,
                input: ratesCard.rates.input,
                output: ratesCard.rates.output,
                cacheRead: ratesCard.rates.cacheRead,
                cacheWrite: ratesCard.rates.cacheWrite,
                source: ratesCard.source,
                match: ratesCard.match,
                checkedAt: ratesCard.checkedAt,
                tier: ratesCard.tier,
                timeTier: ratesCard.timeTier,
              }
            : null,
          ratesNote,
          priceNote: api.priceNote,
          drift: api.drift,
          coverage: Math.round(api.coverage * 1e6) / 1e6,
          lowerBound: api.lowerBound,
          ...(api.unpriced.length
            ? {
                unpriced: api.unpriced.map((entry) => ({
                  consumed: entry.consumed,
                  model: entry.model ?? null,
                  provider: entry.provider ?? null,
                })),
              }
            : {}),
          ...(api.models.length > 1
            ? {
                models: api.models.map((entry) => ({
                  apiValue: round6(entry.apiValue),
                  billed: round6(entry.billed),
                  consumed: entry.consumed,
                  coverage: Math.round(entry.coverage * 1e6) / 1e6,
                  drift: entry.drift,
                  match: entry.match,
                  model: entry.model,
                  name: entry.name,
                  provider: entry.provider,
                  rates: entry.rates,
                  source: entry.source,
                  steps: entry.steps,
                  tier: entry.tier,
                  timeTier: entry.timeTier,
                  tokens: entry.tokens,
                })),
              }
            : {}),
          tariff: tariffWire,
        }
      : {
          mode: 'billed',
          total: totalCost,
          lastTurn: collector.turnStartedAt ? lastTurnCost : null,
          perMillion: consumed > 0 ? Math.round((totalCost / consumed) * 1e6 * 1e4) / 1e4 : null,
          billed: {
            lastTurn: collector.turnStartedAt ? lastTurnCost : null,
            perMillion: consumed > 0 ? Math.round((totalCost / consumed) * 1e6 * 1e4) / 1e4 : null,
            total: totalCost,
          },
          rates: modelCostRates,
          ratesNote,
          priceNote: null,
          drift: null,
          coverage: 1,
          lowerBound: false,
          tariff: tariffWire,
        },
    turn: {
      active: Boolean(collector.turnActive),
      startedAt: collector.turnStartedAt || null,
      tokens: turnTokens,
      consumed: turnConsumed,
      steps: turnSteps,
      peakStep: turnPeak ? {
        at: turnPeak.at,
        tps: turnPeak.tps,
        tokens: turnPeak.tokens,
        ms: turnPeak.ms,
        ...(subOwner.has(turnPeak) ? { sub: subOwner.get(turnPeak) } : {}),
      } : null,
    },
    live: {
      tps: live,
      charsPerSecond: Math.round(
        members.reduce(
          (sum, member) => sum + (member.status === 'streaming' ? charsInWindow(member, now) : 0),
          0,
        ) / (LIVE_WINDOW_MS / 1000),
      ),
      charsPerToken: Math.round(collector.charsPerToken * 1000) / 1000,
      ttftMs: streamer?.ttftMs ?? collector.ttftMs ?? collector.lastTtftMs ?? lastStepRaw?.ttftMs ?? null,
      lastStep: lastStepRaw
        ? { ...lastStepRaw, sub: lastStepOwner && lastStepOwner !== collector ? lastStepOwner.id : undefined }
        : null,
      subagent: status.subagent,
      estimated: true,
    },
    subagents,
    series: {
      t0: seriesT0,
      step: SERIES_INTERVAL_MS,
      d: series.map((point) => point.t - seriesT0),
      v: series.map((point) => point.v),
    },
    ...(longSeries
      ? {
          seriesLong: {
            t0: longSeries[0].t,
            step: LONG_BUCKET_MS,
            d: longSeries.map((bucket) => bucket.t - longSeries[0].t),
            v: longSeries.map((bucket) => Math.round((bucket.sum / bucket.n) * 10) / 10),
          },
        }
      : {}),
    ...(wideSeries
      ? {
          seriesWide: {
            t0: wideSeries[0].t,
            step: WIDE_BUCKET_MS,
            d: wideSeries.map((bucket) => bucket.t - wideSeries[0].t),
            v: wideSeries.map((bucket) => Math.round((bucket.sum / bucket.n) * 10) / 10),
          },
        }
      : {}),
    stepsSeq: members.reduce((sum, member) => sum + (member.seqEpoch ?? 0) + member.stepsSeq, 0),
    steps: wire,
    stepsFrom: shownSteps[0]?.at ?? null,
    stepsKnown,
    rates: {
      avg: Math.round(rates.avg * 10) / 10,
      peak: Math.round(rates.peak * 10) / 10,
      ...(rates.peakAt ? { peakAt: rates.peakAt } : {}),
      ...(mainWire ? { main: mainWire } : {}),
    },
    generatedAt: now,
  };
}
