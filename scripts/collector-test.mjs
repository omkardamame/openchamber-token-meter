import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCollector, applyRecord, loadHistory, applyEvent, tick, tickFinal, snapshot } from '../service/src/collector.js';
import { compress, easeToward, ratesOf } from '../shared/chart.js';
import { dotState } from '../shared/cells.js';
import { isPeakAt, timeTariff } from '../shared/pricing.js';
import { FIXTURE_BOOK } from './fixtures/price-book.js';
import { speedTier } from '../shared/speed-color.js';

const MANAGED = path.join(os.homedir(), '.config', 'openchamber', 'managed-opencode');

function discover() {
  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.json')) files.push(full);
    }
  };
  walk(MANAGED);
  files.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  if (!files.length) throw new Error('no managed OpenCode server json found');
  const managed = JSON.parse(readFileSync(files[0], 'utf8'));
  const env = execFileSync('ps', ['eww', '-p', String(managed.pid)], { encoding: 'utf8' });
  const match = env.match(/OPENCODE_PASSWORD=(\S+)/);
  if (!match) throw new Error('no OPENCODE_PASSWORD for the managed OpenCode process');
  return { base: `http://127.0.0.1:${managed.port}`, password: match[1] };
}

const { base, password } = discover();
const basic = `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`;
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) process.exitCode = 1;
};

const realFetch = (url, init = {}) => fetch(url, { ...init, headers: { ...(init.headers ?? {}), authorization: basic } });

async function pickSession() {
  const answer = await (await realFetch(`${base}/api/session`)).json();
  const sessions = Array.isArray(answer?.data) ? answer.data : [];
  const candidates = [];
  for (const session of sessions.slice(0, 40)) {
    const messages = await (
      await realFetch(`${base}/api/session/${session.id}/message?type=assistant&limit=40`)
    ).json();
    const rows = (messages?.data ?? []).filter((message) => message.tokens);
    const quiet = !session.time?.busy || (session.time?.idle && session.time.idle >= session.time.busy);
    if (rows.length && quiet) candidates.push({ session, rows });
  }
  candidates.sort((a, b) => b.rows.length - a.rows.length);
  for (const candidate of candidates.slice(0, 12)) {
    const children = await (
      await realFetch(`${base}/api/session?parentID=${encodeURIComponent(candidate.session.id)}&limit=1`)
    ).json();
    if (!Array.isArray(children?.data) || children.data.length === 0) return candidate;
  }
  if (!candidates.length) throw new Error('no session with assistant token usage found');
  return candidates[0];
}

async function independentTotals(sessionId) {
  const totals = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, steps: 0, tps: [] };
  let cursor = null;
  for (let page = 0; page < 10; page += 1) {
    const query = new URLSearchParams({ type: 'assistant', limit: '100' });
    if (cursor) query.set('cursor', cursor);
    else query.set('order', 'desc');
    const answer = await (await realFetch(`${base}/api/session/${sessionId}/message?${query}`)).json();
    for (const message of answer?.data ?? []) {
      if (!message.tokens) continue;
      totals.input += message.tokens.input ?? 0;
      totals.output += message.tokens.output ?? 0;
      totals.reasoning += message.tokens.reasoning ?? 0;
      totals.cacheRead += message.tokens.cache?.read ?? 0;
      totals.cacheWrite += message.tokens.cache?.write ?? 0;
      totals.steps += 1;
      const ms = (message.time?.streamed ?? 0) - (message.time?.created ?? 0);
      if (ms > 150) totals.tps.push(((message.tokens.output + message.tokens.reasoning) / ms) * 1000);
    }
    cursor = answer?.cursor?.next ?? null;
    if (!cursor) break;
  }
  return totals;
}

const { session, rows } = await pickSession();
const expected = await independentTotals(session.id);
const recorded = session.tokens ?? {};
const baseline = {
  input: Math.max(expected.input, recorded.input ?? 0),
  output: Math.max(expected.output, recorded.output ?? 0),
  reasoning: Math.max(expected.reasoning, recorded.reasoning ?? 0),
  cacheRead: Math.max(expected.cacheRead, recorded.cache?.read ?? 0),
  cacheWrite: Math.max(expected.cacheWrite, recorded.cache?.write ?? 0),
};

const collector = createCollector(session.id);
await loadHistory(collector, async (pathname) => (await realFetch(`${base}${pathname}`)).json());
const snap = snapshot(collector);

check('session picked has usage', rows.length > 0, `${session.id} · ${session.title?.slice(0, 40) ?? ''}`);
check(
  'the page holds what the history read asked for',
  rows.length > 0 && rows.length <= 100 && snap.totals.steps >= rows.length,
  `${rows.length} newest steps read, ${snap.totals.steps} in the session`,
);
check('input total matches OpenCode', snap.totals.input === expected.input, `${snap.totals.input} vs ${expected.input}`);
check(
  'generated total matches OpenCode (output and reasoning conserved)',
  snap.totals.generated === expected.output + expected.reasoning,
  `${snap.totals.generated} vs ${expected.output + expected.reasoning}`,
);
check(
  'output and reasoning match OpenCode when it reported reasoning',
  expected.reasoning === 0 || (snap.totals.output === expected.output && snap.totals.reasoning === expected.reasoning),
  `${snap.totals.output}/${snap.totals.reasoning} vs ${expected.output}/${expected.reasoning}`,
);
check('cache hit total matches OpenCode', snap.totals.cacheRead === expected.cacheRead, `${snap.totals.cacheRead} vs ${expected.cacheRead}`);
check('cache write total matches OpenCode', snap.totals.cacheWrite === expected.cacheWrite, `${snap.totals.cacheWrite} vs ${expected.cacheWrite}`);
check('step count matches', snap.totals.steps === expected.steps, `${snap.totals.steps} vs ${expected.steps}`);
check('cache hit rate is a share', snap.totals.cacheHitRate >= 0 && snap.totals.cacheHitRate <= 1, `${(snap.totals.cacheHitRate * 100).toFixed(2)}%`);
check(
  'consumed counts prompt and generated, cache included',
  snap.totals.consumed === snap.totals.prompt + snap.totals.generated &&
    snap.totals.prompt === snap.totals.input + snap.totals.cacheRead + snap.totals.cacheWrite,
  `${snap.totals.consumed} tokens`,
);
check(
  'the wire carries only the fields the frame reads',
  snap.steps.length <= 1000 &&
    snap.steps.every((step) => {
      const keys = Object.keys(step).sort().join(',');
      return keys === 'aborted,at,cost,in,ms,tokens,tps' || keys === 'aborted,at,cost,in,ms,tokens,tps,sub';
    }),
  `${snap.steps.length} steps, ${Object.keys(snap.steps[0] ?? {}).length} fields`,
);
check(
  'the wire carries every step the chart draws',
  snap.steps.length === Math.min(collector.steps.length, 1000),
  `${snap.steps.length} of ${collector.steps.length} kept steps`,
);
check(
  'the drawn rates cover every step, not just the ones on the wire',
  snap.rates.peak === ratesOf(collector.steps).peak && Math.abs(snap.rates.avg - ratesOf(collector.steps).avg) <= 0.05,
  `avg ${snap.rates.avg.toFixed(1)}, peak ${snap.rates.peak}`,
);
check('per-step tps is plausible', snap.steps.every((step) => !step.tps || (step.tps > 1 && step.tps < 5000)), `${snap.steps.filter((s) => s.tps).length} timed steps`);
check('chars per token seeded from history', collector.charsPerToken > 0.02 && collector.charsPerToken <= 6, `${collector.charsPerToken.toFixed(2)} tokens per char`);

const live = createCollector('ses_live_test');
const at = Date.now();
const emit = (type, data, offset = 0) => applyEvent(live, { type, created: at + offset, data: { sessionID: 'ses_live_test', ...data } });

emit('session.execution.started', {});
const started = tick(live, at);
check('idle rate is zero before output', started === 0, `${started}`);
emit('session.step.started', { assistantMessageID: 'msg_1', started: at });
emit('session.text.started', { assistantMessageID: 'msg_1', ordinal: 0 }, 120);
check('time to first token recorded', live.ttftMs === 120, `${live.ttftMs} ms`);
for (let i = 0; i < 20; i += 1) emit('session.text.delta', { assistantMessageID: 'msg_1', ordinal: 0, delta: 'x'.repeat(50) }, 200 + i * 100);
const rate = tick(live, at + 2200);
check('live rate follows the deltas', rate > 0, `${rate.toFixed(0)} tok/s from ${live.charsPerToken.toFixed(2)} chars/token`);
const seriesSnap = snapshot(live, at + 2200).series;
check('live series grows on tick', seriesSnap.v.length > 0, `${seriesSnap.v.length} points, step ${seriesSnap.step}`);
check(
  'a settling sample lands despite the cadence gate and never duplicates its time',
  (() => {
    const settled = createCollector('ses_settle');
    tick(settled, 1_000);
    settled.chars.push({ t: 1_000, n: 28 });
    settled.status = 'streaming';
    tick(settled, 1_100);
    const before = settled.series.length;
    settled.status = 'idle';
    tickFinal(settled, 1_150);
    const appended = settled.series.length === before + 1 && settled.series.at(-1).v === 0;
    tickFinal(settled, 1_150);
    return appended && settled.series.length === before + 1;
  })(),
  'zero added once at the end',
);
check(
  'the series travels as values plus each sample’s offset from t0',
  seriesSnap.v.length === live.series.length &&
    seriesSnap.t0 === live.series[0].t &&
    seriesSnap.step === 250 &&
    seriesSnap.d.length === seriesSnap.v.length &&
    seriesSnap.d.every((offset, index) => offset === live.series[index].t - seriesSnap.t0),
  `t0 + ${seriesSnap.d.at(-1)} ms (step ${seriesSnap.step})`,
);
const drifted = createCollector('ses_drift_test');
const driftStart = at;
const driftGap = 312;
for (let index = 0; index < 240; index += 1) tick(drifted, driftStart + index * driftGap);
const driftSnap = snapshot(drifted, driftStart + 240 * driftGap).series;
check(
  'a slower cadence keeps its own times on the wire',
  driftSnap.d.length === 240 &&
    driftSnap.d.at(-1) === 239 * driftGap &&
    driftSnap.t0 + driftSnap.d.at(-1) === drifted.series.at(-1).t,
  `last sample ${driftSnap.d.at(-1)} ms vs nominal ${(driftSnap.d.length - 1) * driftSnap.step} ms`,
);
emit('session.step.streamed', { assistantMessageID: 'msg_1' }, 2300);
emit(
  'session.step.ended',
  { assistantMessageID: 'msg_1', finish: 'stop', cost: 0.12, tokens: { input: 900, output: 300, reasoning: 100, cache: { read: 12_000, write: 40 } } },
  2400,
);
const afterStep = snapshot(live, at + 2600);
check('settled step adds measured tokens', afterStep.totals.output === 300 && afterStep.totals.reasoning === 100, `${afterStep.totals.output}/${afterStep.totals.reasoning}`);
check('settled step is a chart point', afterStep.steps.length === 1 && afterStep.steps[0].tps === 183.5, `${afterStep.steps[0]?.tps} tok/s over ${afterStep.steps[0]?.ms} ms`);
check('hidden reasoning skips calibration', live.charsPerToken === 0.24 && !live.calibrated, live.charsPerToken.toFixed(3));
emit('session.usage.updated', { cost: 0.12, tokens: { input: 900, output: 400, reasoning: 100, cache: { read: 12_000, write: 40 } } }, 2500);
const afterUsage = snapshot(live, at + 2700);
check('usage event overrides totals', afterUsage.totals.output === 400 && afterUsage.totals.source === 'usage', `${afterUsage.totals.output}`);
emit('session.execution.succeeded', {}, 3000);
check('turn end clears the live rate', snapshot(live, at + 3200).status === 'idle');

const treeParent = createCollector('ses_tree_parent');
const treeChild = createCollector('ses_tree_child');
applyRecord(treeParent, {
  id: 'ses_tree_parent',
  cost: 0.01,
  tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 300, write: 0 } },
  time: {},
});
applyRecord(treeChild, {
  id: 'ses_tree_child',
  parentID: 'ses_tree_parent',
  title: 'SA-2 store+route',
  cost: 0.02,
  tokens: { input: 50, output: 10, reasoning: 2, cache: { read: 70, write: 0 } },
  time: { busy: 100, idle: 90 },
});
const treeSnap = snapshot(treeParent, Date.now(), [treeParent, treeChild]);
check(
  'a parent totals its subagents',
  treeSnap.totals.input === 150 && treeSnap.totals.output === 30 && treeSnap.totals.reasoning === 7,
  JSON.stringify({ in: treeSnap.totals.input, out: treeSnap.totals.output, think: treeSnap.totals.reasoning }),
);
check('a parent totals its subagents cost', Math.abs(treeSnap.totals.cost - 0.03) < 1e-9, `$${treeSnap.totals.cost}`);
check(
  'a parent names how many subagents it has',
  treeSnap.subagents.count === 1 && treeSnap.subagents.streaming === 1 && treeSnap.subagents.loading === 1,
  JSON.stringify(treeSnap.subagents),
);
check(
  'a streaming subagent keeps the parent generating',
  treeSnap.status === 'streaming' && treeSnap.live.subagent === true,
  `${treeSnap.status} (${treeSnap.live.subagent})`,
);
check(
  'a running subagent is listed with its title',
  treeSnap.subagents.running === 1 &&
    treeSnap.subagents.active.length === 1 &&
    treeSnap.subagents.active[0].title === 'SA-2 store+route' &&
    treeSnap.subagents.active[0].status === 'streaming',
  JSON.stringify(treeSnap.subagents.active[0]),
);
const stale = createCollector('ses_stale');
stale.status = 'streaming';
stale.turnActive = true;
applyRecord(stale, { time: { busy: 10, idle: 20 } });
check('an idle record clears a stuck generating state', stale.status === 'idle' && stale.turnActive === false, stale.status);
check('a busy record marks the session active', treeChild.turnActive === true, String(treeChild.turnActive));
const liveStream = createCollector('ses_live_stream');
liveStream.status = 'streaming';
liveStream.stream = {};
applyRecord(liveStream, { time: { busy: 10, idle: 20 } });
check('an idle record never interrupts an in-flight step', liveStream.status === 'streaming', liveStream.status);
const staleStream = createCollector('ses_stale_stream');
staleStream.status = 'streaming';
staleStream.turnActive = true;
staleStream.stream = { startedAt: 5 };
applyRecord(staleStream, { time: { busy: 10, idle: 20 } });
check(
  'an idle record drops a step missed at the stream cut',
  staleStream.status === 'idle' && staleStream.stream === null,
  staleStream.status,
);
const failedTurn = createCollector('ses_failed_turn');
failedTurn.status = 'failed';
applyRecord(failedTurn, { time: { busy: 10, idle: 20 } });
check('an idle record does not erase a failed turn', failedTurn.status === 'failed', failedTurn.status);

const treeAt = Date.now();
const emitTree = (collector, id, type, data, offset = 0) =>
  applyEvent(collector, { type, created: treeAt + offset, data: { sessionID: id, ...data } });
for (const [collector, id] of [
  [treeParent, treeParent.id],
  [treeChild, treeChild.id],
]) {
  emitTree(collector, id, 'session.execution.started', {});
  emitTree(collector, id, 'session.step.started', { assistantMessageID: `msg_${id}`, started: treeAt });
  emitTree(collector, id, 'session.text.started', { assistantMessageID: `msg_${id}`, ordinal: 0 }, 120);
  for (let i = 0; i < 10; i += 1) {
    emitTree(collector, id, 'session.text.delta', { assistantMessageID: `msg_${id}`, ordinal: 0, delta: 'q'.repeat(40) }, 200 + i * 100);
  }
}
const ownRate = tick(treeParent, treeAt + 2200, [treeParent]);
const childRate = tick(treeChild, treeAt + 2200, [treeChild]);
const bothRate = tick(treeParent, treeAt + 2200, [treeParent, treeChild]);
check(
  'a parent headline adds its subagents live rate',
  Math.abs(bothRate - (ownRate + childRate)) < 0.5 && bothRate > ownRate,
  `${ownRate.toFixed(1)} + ${childRate.toFixed(1)} = ${bothRate.toFixed(1)} t/s`,
);
const liveTreeSnap = snapshot(treeParent, treeAt + 2200, [treeParent, treeChild]);
check(
  'a subagent row carries its own live rate',
  Math.round(liveTreeSnap.subagents.active[0]?.tps) === Math.round(childRate),
  `${liveTreeSnap.subagents.active[0]?.tps} vs ${childRate.toFixed(1)}`,
);

emitTree(treeChild, treeChild.id, 'session.step.streamed', { assistantMessageID: `msg_${treeChild.id}` }, 2300);
emitTree(
  treeChild,
  treeChild.id,
  'session.step.ended',
  {
    assistantMessageID: `msg_${treeChild.id}`,
    finish: 'stop',
    cost: 0,
    tokens: { input: 1, output: 40, reasoning: 0, cache: { read: 0, write: 0 } },
  },
  2400,
);
const afterChildStep = snapshot(treeParent, treeAt + 2600, [treeParent, treeChild]);
check(
  'a subagent step reaches the parent chart, marked as one',
  afterChildStep.steps.some((step) => typeof step.sub === 'string' && step.tps > 0) &&
    typeof afterChildStep.live.lastStep?.sub === 'string',
  JSON.stringify(afterChildStep.steps.at(-1)),
);
{
  const ownerRoot = createCollector('ses_owner_root');
  const ownerChild = createCollector('ses_owner_child');
  ownerChild.parentId = ownerRoot.id;
  const at = Date.now();
  applyEvent(ownerRoot, { type: 'session.step.ended', created: at - 9_000, data: { sessionID: ownerRoot.id, assistantMessageID: 'msg_r', tokens: { input: 10, output: 50 } } });
  applyEvent(ownerChild, { type: 'session.step.ended', created: at - 1_000, data: { sessionID: ownerChild.id, assistantMessageID: 'msg_empty', tokens: { input: 900, output: 0 }, error: { type: 'aborted' } } });
  const empty = snapshot(ownerRoot, at, [ownerRoot, ownerChild]);
  const again = { type: 'session.step.ended', created: at - 500, data: { sessionID: ownerChild.id, assistantMessageID: 'msg_twice', tokens: { input: 5, output: 40 } } };
  applyEvent(ownerChild, again);
  applyEvent(ownerChild, again);
  const twice = snapshot(ownerRoot, at, [ownerRoot, ownerChild]);
  const own = snapshot(ownerRoot, at, [ownerRoot]);
  check(
    'the last step names its subagent even when the chart never held it',
    empty.live.lastStep?.sub === ownerChild.id && twice.live.lastStep?.sub === ownerChild.id && own.live.lastStep?.sub === undefined,
    `${empty.live.lastStep?.sub} · ${twice.live.lastStep?.sub} · ${own.live.lastStep?.sub}`,
  );
}
check(
  'the step sequence sums the tree so the client refetches the list',
  afterChildStep.stepsSeq === treeParent.stepsSeq + treeChild.stepsSeq,
  `${afterChildStep.stepsSeq} = ${treeParent.stepsSeq} + ${treeChild.stepsSeq}`,
);
check(
  'a step does not double count on top of a cumulative usage record',
  afterChildStep.totals.output === 30,
  `${afterChildStep.totals.output} tokens out`,
);
applyEvent(treeChild, {
  type: 'session.usage.updated',
  created: treeAt + 2700,
  data: {
    sessionID: treeChild.id,
    cost: 0.02,
    tokens: { input: 50, output: 50, reasoning: 2, cache: { read: 70, write: 0 } },
  },
});
const afterUsageTree = snapshot(treeParent, treeAt + 2800, [treeParent, treeChild]);
check(
  'a usage event raises a subagent total once',
  afterUsageTree.totals.output === 70,
  `${afterUsageTree.totals.output} tokens out`,
);
applyEvent(treeChild, { type: 'permission.asked', created: treeAt + 2900, data: { sessionID: treeChild.id } });
emitTree(treeParent, treeParent.id, 'session.execution.succeeded', {}, 2850);
const waitingTree = snapshot(treeParent, treeAt + 3000, [treeParent, treeChild]);
check(
  'a subagent waiting on the user keeps the parent waiting',
  waitingTree.status === 'waiting-permission' && waitingTree.live.subagent === true,
  waitingTree.status,
);

const endedRun = createCollector('ses_ended_test');
const endedAt = Date.now();
const emitEnded = (type, data, offset = 0) =>
  applyEvent(endedRun, { type, created: endedAt + offset, data: { sessionID: 'ses_ended_test', ...data } });
emitEnded('session.execution.started', {});
emitEnded('session.step.started', { assistantMessageID: 'msg_ended', started: endedAt });
emitEnded('session.text.started', { assistantMessageID: 'msg_ended', ordinal: 0 }, 50);
for (let i = 0; i < 4; i += 1) {
  emitEnded('session.text.delta', { assistantMessageID: 'msg_ended', ordinal: 0, delta: 'x'.repeat(50) }, 100 + i * 50);
}
emitEnded('session.text.ended', { assistantMessageID: 'msg_ended', ordinal: 0, text: 'x'.repeat(200) }, 400);
const streamedChars = endedRun.chars.reduce((sum, bucket) => sum + bucket.n, 0);
check('a streamed part is counted once, not again at its end', streamedChars === 200, `${streamedChars} chars`);
emitEnded('session.text.started', { assistantMessageID: 'msg_whole', ordinal: 1 }, 500);
emitEnded('session.text.ended', { assistantMessageID: 'msg_whole', ordinal: 1, text: 'y'.repeat(120) }, 600);
const wholeChars = endedRun.chars.reduce((sum, bucket) => sum + bucket.n, 0);
check('a part sent whole at its end still counts', wholeChars === 320, `${wholeChars} chars`);

const ttftParent = createCollector('ses_ttft_parent');
const ttftChild = createCollector('ses_ttft_child');
ttftParent.lastTtftMs = 9_000;
ttftChild.status = 'streaming';
ttftChild.ttftMs = 250;
check(
  'a streaming subagent supplies the first-token wait',
  snapshot(ttftParent, Date.now(), [ttftParent, ttftChild]).live.ttftMs === 250,
  `${snapshot(ttftParent, Date.now(), [ttftParent, ttftChild]).live.ttftMs}`,
);
check('an idle parent keeps its own last first-token wait', snapshot(ttftParent).live.ttftMs === 9_000, `${snapshot(ttftParent).live.ttftMs}`);

const costRun = createCollector('ses_cost_test');
const costAt = 1_794_000_000_000;
const emitCost = (type, data = {}, offset = 0) =>
  applyEvent(costRun, { type, created: costAt + offset, data: { sessionID: 'ses_cost_test', ...data } });
const costStep = (id, cost) => ({
  assistantMessageID: id,
  finish: 'stop',
  cost,
  tokens: { input: 10, output: 90, reasoning: 0, cache: { read: 0, write: 0 } },
});
emitCost('session.execution.started', { started: costAt });
emitCost('session.step.started', { assistantMessageID: 'msg_cost_1', started: costAt }, 100);
emitCost('session.step.ended', costStep('msg_cost_1', 0.02), 1_000);
emitCost('session.step.started', { assistantMessageID: 'msg_cost_2', started: costAt + 1_100 }, 1_100);
emitCost('session.step.ended', costStep('msg_cost_2', 0.03), 2_000);
const costSnap = snapshot(costRun, costAt + 2_100);
check('the last-turn cost is the sum of its steps', costSnap.cost.lastTurn === 0.05, `$${costSnap.cost.lastTurn}`);
check(
  'the effective rate is the cost per million tokens processed',
  costSnap.cost.perMillion === 250,
  `$${costSnap.cost.perMillion} per 1M`,
);
emitCost('session.execution.started', { started: costAt + 3_000 }, 3_000);
emitCost('session.step.started', { assistantMessageID: 'msg_cost_3', started: costAt + 3_100 }, 3_100);
emitCost('session.step.ended', costStep('msg_cost_3', 0.01), 4_000);
const nextTurn = snapshot(costRun, costAt + 4_100);
check('a new turn resets the last-turn cost', nextTurn.cost.lastTurn === 0.01, `$${nextTurn.cost.lastTurn}`);

const zeroRun = createCollector('ses_zero_output');
const zeroAt = Date.now();
const emitZero = (type, data, offset = 0) =>
  applyEvent(zeroRun, { type, created: zeroAt + offset, data: { sessionID: 'ses_zero_output', ...data } });
emitZero('session.execution.started', { started: zeroAt });
emitZero('session.step.started', { assistantMessageID: 'msg_zero', started: zeroAt }, 100);
emitZero('session.step.ended', {
  assistantMessageID: 'msg_zero',
  finish: 'stop',
  cost: 0.4,
  tokens: { input: 100_000, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
}, 500);
const zeroSnap = snapshot(zeroRun, zeroAt + 600);
check(
  'a live step with no generated tokens still reaches the list and the turn',
  zeroSnap.steps.length === 1 && zeroSnap.turn.steps === 1 && zeroSnap.cost.total === 0.4 && zeroSnap.turn.tokens === 0,
  `steps ${zeroSnap.steps.length}, turn ${JSON.stringify(zeroSnap.turn)}, total ${zeroSnap.cost.total}`,
);
const noTurnCollector = createCollector('ses_no_turn');
const noTurn = snapshot(noTurnCollector, Date.now(), [noTurnCollector], null);
check('with no known turn the last-turn cost is unknown, not zero', noTurn.cost.lastTurn === null, String(noTurn.cost.lastTurn));

const cacheRun = createCollector('ses_cache_test');
const cacheAt = Date.now();
const emitCache = (type, data, offset = 0) =>
  applyEvent(cacheRun, { type, created: cacheAt + offset, data: { sessionID: 'ses_cache_test', ...data } });
emitCache('session.execution.started', {});
emitCache('session.step.started', { assistantMessageID: 'msg_cache_1', started: cacheAt }, 10);
emitCache('session.step.streamed', { assistantMessageID: 'msg_cache_1' }, 1_000);
emitCache(
  'session.step.ended',
  { assistantMessageID: 'msg_cache_1', finish: 'stop', cost: 0, tokens: { input: 0, output: 300, reasoning: 100, cache: { read: 0, write: 0 } } },
  1_100,
);
const cacheFirst = snapshot(cacheRun, cacheAt + 1_200);
const cacheSecond = snapshot(cacheRun, cacheAt + 1_300);
check(
  'a quiet collector reuses its derived step list',
  cacheFirst.steps === cacheSecond.steps && cacheSecond.steps.length === 1,
  `${cacheSecond.steps.length} steps, ${cacheSecond.steps === cacheFirst.steps ? 'same array' : 'rebuilt'}`,
);
emitCache('session.step.started', { assistantMessageID: 'msg_cache_2', started: cacheAt + 2_000 }, 2_000);
emitCache('session.step.streamed', { assistantMessageID: 'msg_cache_2' }, 3_000);
emitCache(
  'session.step.ended',
  { assistantMessageID: 'msg_cache_2', finish: 'stop', cost: 0, tokens: { input: 0, output: 800, reasoning: 200, cache: { read: 0, write: 0 } } },
  3_100,
);
const cacheThird = snapshot(cacheRun, cacheAt + 3_200);
check(
  'a new step rebuilds the derived list',
  cacheThird.steps !== cacheFirst.steps && cacheThird.steps.length === 2,
  `${cacheThird.steps.length} steps`,
);

const turnRun = createCollector('ses_turn_test');
const turnAt = Date.now();
const emitTurn = (type, data, offset = 0) =>
  applyEvent(turnRun, { type, created: turnAt + offset, data: { sessionID: 'ses_turn_test', ...data } });
const freshTurn = snapshot(turnRun, turnAt).turn;
check(
  'a fresh collector has no turn',
  freshTurn.active === false && freshTurn.startedAt === null && freshTurn.tokens === 0 && freshTurn.steps === 0,
  JSON.stringify(freshTurn),
);
emitTurn('session.execution.started', {});
emitTurn('session.step.started', { assistantMessageID: 'msg_turn', started: turnAt }, 10);
emitTurn('session.step.streamed', { assistantMessageID: 'msg_turn' }, 900);
emitTurn(
  'session.step.ended',
  { assistantMessageID: 'msg_turn', finish: 'stop', cost: 0, tokens: { input: 0, output: 700, reasoning: 300, cache: { read: 0, write: 0 } } },
  1_000,
);
const runningTurn = snapshot(turnRun, turnAt + 1_100).turn;
check(
  'the turn counts the steps it has finished',
  runningTurn.active === true && runningTurn.startedAt === turnAt && runningTurn.tokens === 1_000 && runningTurn.steps === 1,
  JSON.stringify(runningTurn),
);
emitTurn('session.execution.succeeded', {}, 2_000);
const doneTurn = snapshot(turnRun, turnAt + 2_100).turn;
check(
  'a finished turn keeps its numbers and stops being active',
  doneTurn.active === false && doneTurn.startedAt === turnAt && doneTurn.tokens === 1_000 && doneTurn.steps === 1,
  JSON.stringify(doneTurn),
);

const rateRun = createCollector('ses_rate_test');
rateRun.model = 'rate-model';
const rateAt = 1_794_000_000_000;
for (let i = 0; i < 12; i += 1) {
  const input = 1000 + i * 137;
  const output = 100 + (i % 5) * 17;
  const cacheRead = 5000 + i * 311;
  rateRun.steps.push({
    id: `msg_rate_${i}`,
    at: rateAt + i * 1000,
    model: 'rate-model',
    tokens: output,
    total: input + output,
    cost: (input * 0.15 + output * 0.6 + cacheRead * 0.003) / 1e6,
    cacheRead,
    cacheWrite: 0,
    ms: 1000,
    tps: output,
    aborted: false,
  });
}
rateRun.stepsSeq = rateRun.steps.length;
rateRun.lastStep = rateRun.steps.at(-1);
const rateSnap = snapshot(rateRun);
check(
  'the model rates are recovered from its step costs',
  rateSnap.cost.rates?.input === 0.15 &&
    rateSnap.cost.rates?.output === 0.6 &&
    rateSnap.cost.rates?.cacheRead === 0.003,
  JSON.stringify(rateSnap.cost.rates),
);
const tieredRun = createCollector('ses_rate_tiered');
tieredRun.model = 'tiered-model';
for (let i = 0; i < 12; i += 1) {
  const input = 1000 + i * 137;
  const output = 100 + (i % 5) * 17;
  const cacheRead = 5000 + i * 311;
  tieredRun.steps.push({
    id: `msg_tier_${i}`,
    at: rateAt + i * 1000,
    model: 'tiered-model',
    tokens: output,
    total: input + output,
    cost: ((input * 0.15 + output * 0.6 + cacheRead * 0.003) / 1e6) * (i % 2 ? 1.2 : 1),
    cacheRead,
    cacheWrite: 0,
    ms: 1000,
    tps: output,
    aborted: false,
  });
}
check('a non-linear cost yields no rate instead of a guess', snapshot(tieredRun).cost.rates === null, JSON.stringify(snapshot(tieredRun).cost.rates));
check(
  'a failed fit says whether it was short of steps or saw tiers',
  snapshot(costRun).cost.ratesNote === 'fewSteps' &&
    snapshot(tieredRun).cost.ratesNote === 'nonLinear' &&
    snapshot(rateRun).cost.ratesNote === null,
  `${snapshot(costRun).cost.ratesNote}/${snapshot(tieredRun).cost.ratesNote}/${snapshot(rateRun).cost.ratesNote}`,
);
const noCacheRun = createCollector('ses_rate_nocache');
noCacheRun.model = 'no-cache-model';
noCacheRun.steps = rateRun.steps.map((step) => {
  const input = step.total - step.tokens;
  return {
    ...step,
    model: 'no-cache-model',
    cacheRead: 0,
    cost: (input * 0.15 + step.tokens * 0.6) / 1e6,
  };
});
noCacheRun.stepsSeq = noCacheRun.steps.length;
check(
  'a fit with no cache reads says so',
  snapshot(noCacheRun).cost.rates === null && snapshot(noCacheRun).cost.ratesNote === 'noCache',
  JSON.stringify(snapshot(noCacheRun).cost.ratesNote),
);

check(
  'peak windows are UTC weekday hours and end-exclusive',
  isPeakAt(Date.UTC(2026, 10, 11, 1, 0)) &&
    isPeakAt(Date.UTC(2026, 10, 11, 3, 59)) &&
    !isPeakAt(Date.UTC(2026, 10, 11, 4, 0)) &&
    isPeakAt(Date.UTC(2026, 10, 11, 6, 0)) &&
    isPeakAt(Date.UTC(2026, 10, 11, 9, 59)) &&
    !isPeakAt(Date.UTC(2026, 10, 11, 10, 0)) &&
    !isPeakAt(Date.UTC(2026, 10, 14, 2, 0)),
  'Wed 01:00 / 03:59 / 04:00 / 06:00 / 09:59 / 10:00 and Sat 02:00 UTC',
);
check(
  'time tariffs are keyed by provider and model',
  Boolean(timeTariff('opencode-go', 'deepseek-v4.1-flash')) &&
    Boolean(timeTariff('opencode-go', 'deepseek-v4-pro')) &&
    Boolean(timeTariff('deepseek', 'deepseek-flash')) &&
    Boolean(timeTariff('deepseek', 'deepseek-v4-pro')) &&
    timeTariff('opencode-go', 'glm-5.3-flash') === null &&
    timeTariff('deepseek', 'deepseek-v4.1-flash') === null &&
    timeTariff('requesty', 'deepseek-v4.1-flash') === null,
  'Go and official DeepSeek only',
);

const officialTariff = timeTariff('deepseek', 'deepseek-flash');
check(
  'the official DeepSeek schedule exempts Chinese public holidays',
  isPeakAt(Date.UTC(2026, 9, 1, 2, 0), officialTariff.schedule) === false &&
    isPeakAt(Date.UTC(2026, 9, 1, 2, 0)) === true &&
    isPeakAt(Date.UTC(2026, 9, 8, 2, 0), officialTariff.schedule) === true,
  'Oct 1 holiday vs Oct 8 normal Thursday',
);

const peakAt = Date.UTC(2026, 10, 11, 2, 0);
const offPeakAt = Date.UTC(2026, 10, 11, 4, 30);
const tariffRun = createCollector('ses_tariff_test');
tariffRun.model = 'deepseek-v4.1-flash';
tariffRun.provider = 'opencode-go';
const peakTariff = snapshot(tariffRun, peakAt).cost.tariff;
check(
  'a peak snapshot marks the peak side and doubles the off-peak card',
  peakTariff?.peak === true &&
    peakTariff.multiplier === 2 &&
    peakTariff.tiers.offPeak.input === 0.15 &&
    peakTariff.tiers.peak.input === 0.3 &&
    peakTariff.tiers.peak.output === 1.2 &&
    peakTariff.tiers.peak.cacheRead === 0.006,
  JSON.stringify(peakTariff),
);
const offPeakTariff = snapshot(tariffRun, offPeakAt).cost.tariff;
check(
  'an off-peak snapshot marks the off-peak side and keeps the pair',
  offPeakTariff?.peak === false &&
    offPeakTariff.tiers.offPeak.output === 0.6 &&
    offPeakTariff.tiers.peak.output === 1.2,
  JSON.stringify(offPeakTariff),
);

const officialRun = createCollector('ses_tariff_official');
officialRun.model = 'deepseek-flash';
officialRun.provider = 'deepseek';
const officialPeak = snapshot(officialRun, Date.UTC(2026, 9, 8, 2, 0)).cost.tariff;
check(
  'the official DeepSeek provider gets its own card and window',
  officialPeak?.peak === true &&
    officialPeak.holidayYear === 2026 &&
    /excluding Chinese public holidays/.test(officialPeak.window),
  JSON.stringify(officialPeak),
);
const officialHoliday = snapshot(officialRun, Date.UTC(2026, 9, 1, 2, 0)).cost.tariff;
check(
  'a Chinese public holiday is off-peak on the official API',
  officialHoliday?.peak === false,
  JSON.stringify(officialHoliday),
);
const officialLater = snapshot(officialRun, Date.UTC(2027, 0, 5, 2, 0)).cost.tariff;
check(
  'the official holiday calendar flags a later year',
  officialLater?.holidayStale === true,
  JSON.stringify(officialLater),
);

const recoveredTariff = createCollector('ses_tariff_recovered');
recoveredTariff.model = 'deepseek-v4.1-flash';
recoveredTariff.provider = 'opencode-go';
recoveredTariff.steps = rateRun.steps.map((step) => ({ ...step, model: 'deepseek-v4.1-flash' }));
recoveredTariff.stepsSeq = recoveredTariff.steps.length;
const recoveredSnap = snapshot(recoveredTariff, peakAt).cost.tariff;
check(
  'recovered off-peak rates fill both sides of the tariff',
  recoveredSnap?.source === 'recovered' &&
    recoveredSnap.tiers.offPeak.input === 0.15 &&
    recoveredSnap.tiers.peak.input === 0.3,
  JSON.stringify(recoveredSnap),
);
const peakOnlyRun = createCollector('ses_tariff_peak_only');
peakOnlyRun.model = 'deepseek-v4.1-flash';
peakOnlyRun.provider = 'opencode-go';
peakOnlyRun.steps = rateRun.steps.map((step) => ({ ...step, model: 'deepseek-v4.1-flash', cost: step.cost * 2 }));
peakOnlyRun.stepsSeq = peakOnlyRun.steps.length;
const peakOnlySnap = snapshot(peakOnlyRun, peakAt).cost.tariff;
check(
  'a session that only ran at peak does not double its peak rate',
  peakOnlySnap?.source === 'recovered' &&
    peakOnlySnap.tiers.peak.input === 0.3 &&
    peakOnlySnap.tiers.offPeak.input === 0.15,
  JSON.stringify(peakOnlySnap),
);

const flatRun = createCollector('ses_tariff_flat');
flatRun.model = 'glm-5.3-flash';
flatRun.provider = 'opencode-go';
check('a flat-priced model has no tariff', snapshot(flatRun, peakAt).cost.tariff === null, JSON.stringify(snapshot(flatRun, peakAt).cost.tariff));
check(
  'a tariff without a model provider stays flat',
  snapshot(Object.assign(createCollector('ses_tariff_noprovider'), { model: 'deepseek-v4.1-flash' }), peakAt).cost.tariff === null,
  'no provider',
);

const otherProvider = createCollector('ses_tariff_other_provider');
otherProvider.model = 'deepseek-flash';
otherProvider.provider = 'requesty';
otherProvider.steps = rateRun.steps.map((step) => {
  const input = step.total - step.tokens;
  return {
    ...step,
    model: 'deepseek-flash',
    cost: (input * 0.2 + step.tokens * 0.8 + step.cacheRead * 0.004) / 1e6,
  };
});
otherProvider.stepsSeq = otherProvider.steps.length;
const otherSnap = snapshot(otherProvider, peakAt);
check(
  'a different provider keeps its own recovered cost, not the card',
  otherSnap.cost.tariff === null &&
    otherSnap.cost.rates?.input === 0.2 &&
    otherSnap.cost.rates?.output === 0.8 &&
    otherSnap.cost.rates?.cacheRead === 0.004,
  JSON.stringify(otherSnap.cost.rates),
);

const rateReused = snapshot(rateRun);
const rateReusedAgain = snapshot(rateRun);
check(
  'recovered rates ride with the cached step list',
  rateReused.steps === rateReusedAgain.steps && rateReusedAgain.steps.length === 12,
  `${rateReusedAgain.steps.length} steps`,
);
rateRun.model = 'another-model';
const rateOtherModel = snapshot(rateRun);
check(
  'a model change re-derives the rates without rebuilding the steps',
  rateOtherModel.steps === rateReused.steps && rateOtherModel.cost.rates === null,
  JSON.stringify(rateOtherModel.cost.rates),
);
rateRun.model = 'rate-model';

const priceStep = (at, provider, model, input, generated, cacheRead, cost, cacheWrite = 0) => ({
  aborted: false,
  at,
  cacheRead,
  cacheWrite,
  cost,
  model,
  ms: 0,
  provider,
  tokens: generated,
  total: input + generated,
  tps: null,
});
const withPrices = (id, provider, model, steps) => {
  const collector = createCollector(id);
  collector.provider = provider;
  collector.model = model;
  collector.steps = steps;
  collector.stepsSeq = steps.length;
  return collector;
};
const priced = (collector, now, book = FIXTURE_BOOK) => snapshot(collector, now, [collector], book);
const bookAt = Date.UTC(2026, 10, 14, 12, 0, 0);

const claudeRun = withPrices('ses_price_book', 'claude-agent', 'claude-opus-5-5', [
  priceStep(bookAt, 'claude-agent', 'claude-opus-5-5', 1e6, 0, 0, 0),
]);
const claudeSnap = priced(claudeRun, bookAt);
check(
  'SN-01 the book prices the total as API value',
  claudeSnap.cost.mode === 'api' && claudeSnap.cost.total === 4 && claudeSnap.cost.billed.total === 0,
  `${claudeSnap.cost.mode}, $${claudeSnap.cost.total} API, $${claudeSnap.cost.billed.total} billed`,
);
const firstApi = claudeRun.derived.api;

const legacySnap = snapshot(claudeRun, bookAt);
check(
  'SN-02 without a book the total is still the billed cost',
  legacySnap.cost.mode === 'billed' && legacySnap.cost.total === 0 && legacySnap.cost.priceNote === null && legacySnap.cost.lowerBound === false,
  `${legacySnap.cost.mode}, $${legacySnap.cost.total}, priceNote ${legacySnap.cost.priceNote}`,
);

check(
  'SN-03 a plan session shows API value with nothing billed',
  claudeSnap.cost.billed.total === 0 && claudeSnap.cost.total > 0 && claudeSnap.cost.priceNote === 'noBilledCost',
  claudeSnap.cost.priceNote,
);

const unknownRun = withPrices('ses_price_unknown', 'nowhere', 'unknown/model', [
  priceStep(bookAt, 'nowhere', 'unknown/model', 1e6, 0, 0, 0),
]);
const unknownSnap = priced(unknownRun, bookAt);
check(
  'SN-04 an unpriced model is null, not zero',
  unknownSnap.cost.total === null && unknownSnap.cost.priceNote === 'noPrice' && unknownSnap.cost.rates === null,
  `${unknownSnap.cost.total}, ${unknownSnap.cost.priceNote}`,
);

const partialRun = withPrices('ses_price_partial', 'anthropic', 'claude-opus-5-5', [
  priceStep(bookAt, 'anthropic', 'claude-opus-5-5', 1e6, 0, 0, 0),
  priceStep(bookAt + 1, 'nowhere', 'unknown/model', 1e6, 0, 0, 0),
]);
const partialSnap = priced(partialRun, bookAt + 2);
check(
  'SN-05 a partially priced tree is a lower bound',
  partialSnap.cost.lowerBound === true && partialSnap.cost.coverage === 0.5 && partialSnap.cost.total === 4,
  `coverage ${partialSnap.cost.coverage}, $${partialSnap.cost.total}`,
);
check(
  'SN-19 the lower bound names what it could not price',
  Array.isArray(partialSnap.cost.unpriced) &&
    partialSnap.cost.unpriced.length === 1 &&
    partialSnap.cost.unpriced[0].model === 'unknown/model' &&
    partialSnap.cost.unpriced[0].provider === 'nowhere',
  JSON.stringify(partialSnap.cost.unpriced),
);

const goPeakAt = Date.UTC(2026, 10, 16, 2, 0, 0);
const goRun = withPrices('ses_price_go', 'opencode-go', 'deepseek-v4.1-flash', [
  priceStep(goPeakAt, 'opencode-go', 'deepseek-v4.1-flash', 1e6, 0, 0, 0),
]);
const goSnap = priced(goRun, goPeakAt);
check(
  'SN-06 the active tariff side prices the step',
  Math.abs(goSnap.cost.total - 0.3) < 1e-9 && goSnap.cost.tariff?.peak === true && goSnap.cost.rates?.timeTier === 'peak',
  `$${goSnap.cost.total}, ${goSnap.cost.rates?.timeTier}`,
);

check(
  'SN-07 the rates line is the current model card',
  claudeSnap.cost.rates?.provider === 'anthropic' &&
    claudeSnap.cost.rates?.model === 'claude-opus-5-5' &&
    claudeSnap.cost.rates?.input === 4 &&
    claudeSnap.cost.rates?.source === 'Anthropic list' &&
    claudeSnap.cost.rates?.checkedAt === '2026-11-14',
  JSON.stringify(claudeSnap.cost.rates),
);

const switchRun = withPrices('ses_price_switch', 'anthropic', 'claude-opus-5-5', [
  priceStep(bookAt, 'anthropic', 'claude-opus-5-5', 1e6, 0, 0, 0),
  priceStep(bookAt + 1, 'openai', 'gpt-6.1-terra', 1e6, 0, 0, 0),
]);
const switchSnap = priced(switchRun, bookAt + 2);
check(
  'SN-08 a tree on two models lists both, dearest first',
  Array.isArray(switchSnap.cost.models) &&
    switchSnap.cost.models.length === 2 &&
    switchSnap.cost.models[0].model === 'claude-opus-5-5' &&
    switchSnap.cost.models.every((entry) => entry.rates),
  `${switchSnap.cost.models?.length} models`,
);

priced(claudeRun, bookAt + 10);
check('SN-09 the value rides with the cached step list', Boolean(firstApi) && claudeRun.derived.api === firstApi);

claudeRun.steps = [...claudeRun.steps, priceStep(bookAt + 2, 'anthropic', 'claude-opus-5-5', 1e6, 0, 0, 0)];
claudeRun.stepsSeq += 1;
const rebuilt = priced(claudeRun, bookAt + 20);
check(
  'SN-10 a new step rebuilds the value',
  claudeRun.derived.api !== firstApi && rebuilt.cost.total === 8,
  `$${rebuilt.cost.total}`,
);

claudeRun.model = 'gpt-6.1-terra';
claudeRun.provider = 'openai';
const switched = priced(claudeRun, bookAt + 30);
check(
  'SN-11 a model switch carries no stale card',
  switched.cost.rates?.model === 'gpt-6.1-terra' && switched.cost.rates?.provider === 'openai',
  String(switched.cost.rates?.model),
);
claudeRun.model = 'claude-opus-5-5';
claudeRun.provider = 'anthropic';

const turnPriceRun = withPrices('ses_price_turn', 'anthropic', 'claude-opus-5-5', [
  priceStep(bookAt, 'anthropic', 'claude-opus-5-5', 1e6, 0, 0, 0),
  priceStep(bookAt + 5_000, 'anthropic', 'claude-opus-5-5', 1e6, 0, 0, 0),
]);
turnPriceRun.turnStartedAt = bookAt + 1_000;
const turnPriceSnap = priced(turnPriceRun, bookAt + 6_000);
check(
  'SN-12 the turn is a filter over the priced steps',
  turnPriceSnap.cost.lastTurn === 4 && turnPriceSnap.cost.total === 8,
  `$${turnPriceSnap.cost.lastTurn} of $${turnPriceSnap.cost.total}`,
);

const driftRun = withPrices('ses_price_drift', 'anthropic', 'claude-opus-5-5', [
  priceStep(bookAt, 'anthropic', 'claude-opus-5-5', 1e6, 0, 0, 12.24),
]);
const costDriftSnap = priced(driftRun, bookAt);
check(
  'SN-13 recorded drift is flagged and the total stays API value',
  costDriftSnap.cost.drift !== null && costDriftSnap.cost.total === 4 && costDriftSnap.cost.priceNote === 'drift',
  costDriftSnap.cost.drift ? `${(costDriftSnap.cost.drift.relative * 100).toFixed(1)}%` : 'none',
);

const freeRun = withPrices('ses_price_free', 'opencode', 'muse-spark-1.3-contributor-free', [
  priceStep(bookAt, 'opencode', 'muse-spark-1.3-contributor-free', 1e6, 0, 0, 0),
]);
const freeSnap = priced(freeRun, bookAt);
check(
  'SN-14 a free model is zero, not unknown',
  freeSnap.cost.total === 0 && freeSnap.cost.priceNote === 'free' && freeSnap.cost.coverage === 1,
  `${freeSnap.cost.total}, ${freeSnap.cost.priceNote}`,
);

check(
  'SN-15 an unknown model invents nothing',
  unknownSnap.cost.rates === null && unknownSnap.cost.models === undefined && unknownSnap.cost.coverage === 0,
);

const REBOOKED = {
  ...FIXTURE_BOOK,
  providers: {
    ...FIXTURE_BOOK.providers,
    anthropic: {
      ...FIXTURE_BOOK.providers.anthropic,
      models: {
        ...FIXTURE_BOOK.providers.anthropic.models,
        'claude-opus-5-5': {
          ...FIXTURE_BOOK.providers.anthropic.models['claude-opus-5-5'],
          cost: { cacheRead: 0.2, cacheWrite: 5, input: 10, output: 20 },
        },
      },
    },
  },
};
const rebookRun = withPrices('ses_price_rebook', 'anthropic', 'claude-opus-5-5', [
  priceStep(bookAt, 'anthropic', 'claude-opus-5-5', 1e6, 0, 0, 0),
]);
const beforeBook = priced(rebookRun, bookAt);
const afterBook = priced(rebookRun, bookAt, REBOOKED);
check(
  'SN-17 a new book re-prices the same steps',
  beforeBook.cost.total === 4 && afterBook.cost.total === 10 && afterBook.cost.rates.input === 10,
  `${beforeBook.cost.total} → ${afterBook.cost.total}, card ${afterBook.cost.rates.input}`,
);

const OVERRIDDEN = { 'anthropic/claude-opus-5-5': { cacheRead: 0.18, cacheWrite: 4.5, input: 3.5, output: 18 } };
const CHEAPER = { 'anthropic/claude-opus-5-5': { cacheRead: 1, cacheWrite: 1, input: 1, output: 1 } };
const overrideFirst = snapshot(rebookRun, bookAt, [rebookRun], FIXTURE_BOOK, OVERRIDDEN);
const overrideSecond = snapshot(rebookRun, bookAt, [rebookRun], FIXTURE_BOOK, CHEAPER);
check(
  'SN-18 a new override map re-prices the same steps',
  overrideFirst.cost.total === 3.5 && overrideSecond.cost.total === 1 && overrideSecond.cost.rates.match === 'override',
  `${overrideFirst.cost.total} → ${overrideSecond.cost.total}`,
);

const peakAgeRun = createCollector('ses_peak_age');
peakAgeRun.steps = [
  { aborted: false, at: 1_000, cacheRead: 0, cacheWrite: 0, cost: 0, model: 'm', ms: 1_000, tokens: 10, total: 10, tps: 10 },
  { aborted: false, at: 9_000, cacheRead: 0, cacheWrite: 0, cost: 0, model: 'm', ms: 1_000, tokens: 50, total: 50, tps: 50 },
  { aborted: false, at: 5_000, cacheRead: 0, cacheWrite: 0, cost: 0, model: 'm', ms: 1_000, tokens: 30, total: 30, tps: 30 },
];
peakAgeRun.stepsSeq = 1;
const peakAgeSnap = snapshot(peakAgeRun, 10_000);
check(
  'SN-20 the wire says when the peak step ran',
  peakAgeSnap.rates.peak === 50 && peakAgeSnap.rates.peakAt === 9_000,
  JSON.stringify(peakAgeSnap.rates),
);

const mainRatesRun = createCollector('ses_main_rates');
const mainRatesChild = createCollector('ses_main_rates_child');
mainRatesChild.parentId = mainRatesRun.id;
mainRatesRun.steps = [
  { aborted: false, at: 1_000, ms: 1_000, tokens: 20, tps: 20 },
  { aborted: false, at: 2_000, ms: 1_000, tokens: 40, tps: 40 },
];
mainRatesRun.stepsSeq = 1;
mainRatesChild.steps = [{ aborted: false, at: 1_500, ms: 1_000, tokens: 200, tps: 200 }];
mainRatesChild.stepsSeq = 1;
const mainRatesSnap = snapshot(mainRatesRun, 10_000, [mainRatesRun, mainRatesChild]);
{
  const root = createCollector('ses_long_turn_peak');
  const child = createCollector('ses_long_turn_peak_child');
  root.turnStartedAt = 1_000;
  root.steps = [
    { at: 1_001, tps: 900, tokens: 900, ms: 1_000 },
    ...Array.from({ length: 999 }, (_, index) => ({ at: 1_002 + index, tps: 10, tokens: 10, ms: 1_000 })),
  ];
  child.steps = [{ at: 3_000, tps: 20, tokens: 20, ms: 1_000 }];
  const longTurn = snapshot(root, 4_000, [root, child]);
  check('turn peak survives the merged chart row cap',
    longTurn.steps.length === 1_000 && !longTurn.steps.some((step) => step.tps === 900) &&
    longTurn.turn.peakStep?.tps === 900 && longTurn.turn.peakStep?.at === 1_001,
    JSON.stringify(longTurn.turn));
}
check(
  'SN-21 the wire says what the main session alone averaged and peaked',
  mainRatesSnap.rates.avg === 86.7 &&
    mainRatesSnap.rates.peak === 200 &&
    mainRatesSnap.rates.main?.avg === 30 &&
    mainRatesSnap.rates.main?.peak === 40 &&
    mainRatesSnap.rates.main?.peakAt === 2_000,
  JSON.stringify(mainRatesSnap.rates),
);
const recreatedMainChild = createCollector(mainRatesChild.id);
recreatedMainChild.seqEpoch = 1_000_000;
recreatedMainChild.stepsSeq = mainRatesChild.stepsSeq;
recreatedMainChild.steps = [{ aborted: false, at: 1_500, ms: 1_000, tokens: 900, tps: 900 }];
const recreatedMainSnap = snapshot(mainRatesRun, 10_000, [mainRatesRun, recreatedMainChild]);
check(
  'recreating a child invalidates cached tree rates and step rows',
  recreatedMainSnap.rates.peak === 900 &&
    recreatedMainSnap.rates.main?.peak === 40 &&
    recreatedMainSnap.steps.some((step) => step.sub === mainRatesChild.id && step.tps === 900),
  JSON.stringify(recreatedMainSnap.rates),
);
check(
  'SN-22 a session with no subagent steps sends no separate main pair',
  snapshot(mainRatesRun, 10_000, [mainRatesRun]).rates.main === undefined,
  JSON.stringify(snapshot(mainRatesRun, 10_000, [mainRatesRun]).rates),
);
const quietMainChild = createCollector('ses_main_rates_quiet');
quietMainChild.steps = [{ aborted: true, at: 3_000, ms: 1_000, tokens: 90, tps: 90 }];
quietMainChild.stepsSeq = 1;
check(
  'SN-23 a subagent step that cannot be rated adds no duplicate main pair',
  snapshot(mainRatesRun, 10_000, [mainRatesRun, quietMainChild]).rates.main === undefined,
  JSON.stringify(snapshot(mainRatesRun, 10_000, [mainRatesRun, quietMainChild]).rates),
);
const mainRatesGrandchild = createCollector('ses_main_rates_grandchild');
mainRatesGrandchild.parentId = mainRatesChild.id;
mainRatesGrandchild.steps = [{ aborted: false, at: 2_500, ms: 1_000, tokens: 500, tps: 500 }];
mainRatesGrandchild.stepsSeq = 1;
const grandMainSnap = snapshot(mainRatesRun, 10_000, [mainRatesRun, mainRatesChild, mainRatesGrandchild]);
check(
  'SN-24 a grandchild moves the tree but not the main pair',
  grandMainSnap.rates.peak === 500 &&
    grandMainSnap.rates.main?.avg === 30 &&
    grandMainSnap.rates.main?.peak === 40,
  JSON.stringify(grandMainSnap.rates),
);
const avgOnlyRun = createCollector('ses_main_avg_only');
const avgOnlyChild = createCollector('ses_main_avg_only_child');
avgOnlyRun.steps = [{ aborted: false, at: 1_000, ms: 1_000, tokens: 100, tps: 100 }];
avgOnlyRun.stepsSeq = 1;
avgOnlyChild.steps = [{ aborted: false, at: 1_500, ms: 1_000, tokens: 10, tps: 10 }];
avgOnlyChild.stepsSeq = 1;
const avgOnlySnap = snapshot(avgOnlyRun, 10_000, [avgOnlyRun, avgOnlyChild]);
check(
  'SN-25 a moved average travels without a duplicate peak line',
  avgOnlySnap.rates.main?.avg === 100 && avgOnlySnap.rates.main?.peak === undefined,
  JSON.stringify(avgOnlySnap.rates),
);
const mainPeakOnlyRun = createCollector('ses_main_peak_only');
const mainPeakOnlyChild = createCollector('ses_main_peak_only_child');
mainPeakOnlyRun.steps = [
  { aborted: false, at: 1_000, ms: 1_000, tokens: 50, tps: 50 },
  { aborted: false, at: 2_000, ms: 1_000, tokens: 50, tps: 50 },
];
mainPeakOnlyRun.stepsSeq = 1;
mainPeakOnlyChild.steps = [
  { aborted: false, at: 1_500, ms: 1_000, tokens: 150, tps: 150 },
  { aborted: false, at: 1_800, ms: 2_000, tokens: 1, tps: 0.5 },
];
mainPeakOnlyChild.stepsSeq = 1;
const mainPeakOnlySnap = snapshot(mainPeakOnlyRun, 10_000, [mainPeakOnlyRun, mainPeakOnlyChild]);
check(
  'SN-26 a moved peak travels without a duplicate average line',
  mainPeakOnlySnap.rates.main?.avg === undefined &&
    mainPeakOnlySnap.rates.main?.peak === 50 &&
    mainPeakOnlySnap.rates.main?.peakAt === 1_000,
  JSON.stringify(mainPeakOnlySnap.rates),
);
const samePrintRun = createCollector('ses_main_same_print');
const samePrintChild = createCollector('ses_main_same_print_child');
samePrintRun.steps = [{ aborted: false, at: 1_000, ms: 10_000, tokens: 794, tps: 79.4 }];
samePrintRun.stepsSeq = 1;
samePrintChild.steps = [{ aborted: false, at: 1_500, ms: 10_000, tokens: 786, tps: 78.6 }];
samePrintChild.stepsSeq = 1;
const samePrintSnap = snapshot(samePrintRun, 10_000, [samePrintRun, samePrintChild]);
check(
  'SN-27 a pair that prints the same whole numbers as the tree is not sent',
  samePrintSnap.rates.avg === 79 && samePrintSnap.rates.peak === 79.4 && samePrintSnap.rates.main === undefined,
  JSON.stringify(samePrintSnap.rates),
);
const unratedMainRun = createCollector('ses_main_unrated');
const unratedMainChild = createCollector('ses_main_unrated_child');
unratedMainRun.steps = [{ aborted: false, at: 1_000, ms: 100, tokens: 0, tps: null }];
unratedMainRun.stepsSeq = 1;
unratedMainChild.steps = [{ aborted: false, at: 1_500, ms: 1_000, tokens: 300, tps: 300 }];
unratedMainChild.stepsSeq = 1;
check(
  'SN-28 a main session with no rated step claims no number instead of zero',
  snapshot(unratedMainRun, 10_000, [unratedMainRun, unratedMainChild]).rates.main === undefined,
  JSON.stringify(snapshot(unratedMainRun, 10_000, [unratedMainRun, unratedMainChild]).rates),
);

const longRun = createCollector('ses_series_long');
const longAt = Date.UTC(2026, 10, 15, 9, 0, 0);
applyEvent(longRun, { created: longAt, data: { sessionID: longRun.id }, type: 'session.execution.started' });
applyEvent(longRun, {
  created: longAt,
  data: { assistantMessageID: 'msg_long', sessionID: longRun.id, started: longAt },
  type: 'session.step.started',
});
const longSamples = [];
for (let index = 0; index <= 1600; index += 1) {
  const t = longAt + index * 250;
  applyEvent(longRun, {
    created: t,
    data: { assistantMessageID: 'msg_long', delta: 'x'.repeat(40 + (index % 7) * 10), ordinal: 0, sessionID: longRun.id },
    type: 'session.text.delta',
  });
  longSamples.push({ t, v: Math.round(tick(longRun, t) * 10) / 10 });
}
const longBuckets = [];
for (const sample of longSamples) {
  const t = sample.t - (sample.t % 1000);
  const bucket = longBuckets[longBuckets.length - 1];
  if (bucket && bucket.t === t) {
    bucket.sum += sample.v;
    bucket.n += 1;
  } else {
    longBuckets.push({ n: 1, sum: sample.v, t });
  }
}
const keptBuckets = longBuckets.slice(-300);
const longSnap = snapshot(longRun, longAt + 400_000).seriesLong;
const shortRun = createCollector('ses_series_short');
for (let index = 0; index < 240; index += 1) tick(shortRun, longAt + index * 250);
const shortSnap = snapshot(shortRun, longAt + 60_000);
const longLastOffset = keptBuckets.at(-1).t - keptBuckets[0].t;
check(
  'SN-21 the coarse series keeps five minutes of one-second averages',
  longSnap?.step === 1000 &&
    longSnap.v.length === 300 &&
    longSnap.t0 === keptBuckets[0].t &&
    longSnap.v.at(-1) === longSamples.at(-1).v &&
    longSnap.v.every((value, index) => value === Math.round((keptBuckets[index].sum / keptBuckets[index].n) * 10) / 10) &&
    Array.isArray(longSnap.d) &&
    longSnap.d.length === longSnap.v.length &&
    longSnap.d[0] === 0 &&
    longSnap.d.every((offset, index) => index === 0 || offset >= longSnap.d[index - 1]) &&
    longSnap.d.at(-1) === longLastOffset &&
    shortSnap.seriesLong === undefined,
  `${longSnap?.v.length} of ${longBuckets.length} buckets kept, t0 +${longSnap ? (longSnap.t0 - longAt) / 1000 : '?'} s, offsets 0…${longSnap?.d?.at(-1)} ms of ${longLastOffset}, 60 s ${shortSnap.seriesLong === undefined ? 'omitted' : 'sent'}`,
);

const snRoot = createCollector('ses_sn_root');
const snChild = createCollector('ses_sn_child');
const snQuiet = createCollector('ses_sn_quiet');
snRoot.turnStartedAt = 4_000;
applyRecord(snChild, {
  id: 'ses_sn_child',
  title: 'SN-22 child',
  cost: 0.0123456789,
  tokens: { input: 100, output: 40, reasoning: 10, cache: { read: 60, write: 5 } },
  time: {},
});
snQuiet.title = 'SN-22 quiet';
const snStep = (id, at, input, generated, cacheRead, cacheWrite) => ({
  aborted: false,
  at,
  cacheRead,
  cacheWrite,
  cost: 0.001,
  id,
  model: 'sn-model',
  ms: 1_000,
  tokens: generated,
  total: input + generated,
  tps: generated,
});
snRoot.steps = [snStep('msg_sn_turn', 4_500, 700, 300, 2_000, 40), snStep('msg_sn_before', 500, 900, 100, 0, 0)];
snRoot.stepsSeq = snRoot.steps.length;
snChild.steps = [snStep('msg_sn_child', 6_000, 200, 80, 400, 0)];
snChild.stepsSeq = snChild.steps.length;
const snSnap = snapshot(snRoot, 7_000, [snRoot, snChild, snQuiet]);
const snTurnSteps = [...snRoot.steps, ...snChild.steps].filter((step) => step.at >= snRoot.turnStartedAt);
const snWireStep = snSnap.steps.find((step) => step.at === 4_500);
const snMember = snSnap.subagents.members.find((member) => member.id === snChild.id);
const snChildRates = ratesOf(snChild.steps);
check(
  'SN-22 a step row carries its input, the turn its consumed, the tree its whole roster',
  snWireStep?.in === 700 &&
    snSnap.turn.consumed === snTurnSteps.reduce((sum, step) => sum + step.total + step.cacheRead + step.cacheWrite, 0) &&
    snSnap.subagents.members.length === 2 &&
    snSnap.subagents.members.every((member) => member.id !== snRoot.id) &&
    snSnap.subagents.members[0].id === snChild.id &&
    snMember?.title === 'SN-22 child' &&
    snMember?.consumed === 215 &&
    snMember?.avgTps === Math.round(snChildRates.avg * 10) / 10 &&
    snMember?.peakTps === Math.round(snChildRates.peak * 10) / 10 &&
    snMember?.lastAt === 6_000 &&
    snMember?.steps === Math.max(snChild.totals.steps, snChild.steps.length, snChild.knownSteps ?? 0) &&
    snSnap.subagents.members[1].lastAt === null,
  `${snWireStep?.in} in, turn consumed ${snSnap.turn.consumed}, roster ${JSON.stringify(snSnap.subagents.members.map((member) => [member.id, member.lastAt]))}`,
);
const snUnderflowRun = createCollector('ses_sn_underflow');
snUnderflowRun.steps = [{ ...snStep('msg_sn_underflow', 8_500, 700, 300, 0, 0), total: 100 }];
snUnderflowRun.stepsSeq = snUnderflowRun.steps.length;
const snUnderflowStep = snapshot(snUnderflowRun, 9_000).steps.find((step) => step.at === 8_500);
check(
  'SN-22 a step billed below its own tokens reads zero input, never a negative',
  snUnderflowStep?.in === 0,
  `${snUnderflowStep?.in} in from total 100 − tokens 300`,
);

const wideRun = createCollector('ses_wide_series');
applyEvent(wideRun, { created: 1_000, data: { sessionID: wideRun.id }, type: 'session.execution.started' });
for (let second = 0; second < 3_700; second += 1) {
  applyEvent(wideRun, {
    created: 1_000 + second * 1_000,
    data: { assistantMessageID: `msg_wide_${second}`, sessionID: wideRun.id },
    type: 'session.step.streamed',
  });
  tick(wideRun, 1_000 + second * 1_000);
}
const wideSnap = snapshot(wideRun, 1_000 + 3_700_000);
check(
  'SN-24 the wide series keeps one hour of ten-second buckets',
  wideSnap.seriesWide?.step === 10_000 &&
    wideSnap.seriesWide.v.length === 360 &&
    wideSnap.seriesWide.d.length === 360 &&
    wideSnap.seriesWide.d[0] === 0 &&
    wideSnap.seriesWide.d.at(-1) === 359 * 10_000,
  `${wideSnap.seriesWide?.v.length} buckets, last offset ${wideSnap.seriesWide?.d.at(-1)}`,
);

const ttlRoot = createCollector('ses_ttl_root');
const ttlFresh = createCollector('ses_ttl_fresh');
ttlFresh.parentId = ttlRoot.id;
ttlFresh.recordUpdatedAt = Date.now() - 5 * 60_000;
ttlFresh.touchedAt = Date.now();
const ttlOld = createCollector('ses_ttl_old');
ttlOld.parentId = ttlRoot.id;
ttlOld.recordUpdatedAt = Date.now() - 2 * 60 * 60_000;
ttlOld.touchedAt = Date.now();
const ttlUnknown = createCollector('ses_ttl_unknown');
ttlUnknown.parentId = ttlRoot.id;
const ttlSnap = snapshot(ttlRoot, Date.now(), [ttlRoot, ttlFresh, ttlOld, ttlUnknown]);
check(
  'SN-23 the roster is an hour wide',
  ttlSnap.subagents.members.map((member) => member.id).join(',') === 'ses_ttl_fresh,ses_ttl_unknown',
  ttlSnap.subagents.members.map((member) => member.id).join(','),
);

const knownRun = createCollector('ses_known_test');
knownRun.knownSteps = 450;
knownRun.steps = [
  { id: 'msg_known', at: 1, model: null, tokens: 1, total: 1, cost: 0, cacheRead: 0, cacheWrite: 0, ms: 0, tps: null, aborted: false },
];
check('the step count includes steps older than the kept list', snapshot(knownRun).stepsKnown === 450, `${snapshot(knownRun).stepsKnown}`);

emit('session.usage.updated', { cost: 0.01, tokens: { input: 900, output: 399, reasoning: 100, cache: { read: 12_000, write: 40 } } }, 3300);
const merged = snapshot(live, at + 3400);
check('a lower usage reading never shrinks a counter', merged.totals.output === 400 && merged.totals.input === 900, `out ${merged.totals.output}`);

const paging = createCollector('ses_paging_test');
const queries = [];
const pageOf = (index) => ({
  data: [
    {
      id: `msg_page_${index}`,
      type: 'assistant',
      time: { created: index * 10_000, streamed: index * 10_000 + 2_000 },
      tokens: { input: 10, output: 100, reasoning: 0, cache: { read: 0, write: 0 } },
      content: [],
    },
  ],
  cursor: { previous: null, next: index < 2 ? `CUR${index}` : null },
});
let pageIndex = 0;
await loadHistory(paging, async (pathname) => {
  queries.push(pathname);
  return pageOf(pageIndex++);
});
const searchOf = (pathname) => new URL(pathname, 'http://local').search;
check(
  'history pages with a cursor and no order',
  queries.length === 3 && queries.every((q, i) => (i === 0 ? q.includes('order=desc') && !q.includes('cursor=') : q.includes('cursor=') && !q.includes('order='))),
  queries.map(searchOf).join(' | '),
);
check('history keeps more than one page of steps', paging.totals.steps === 3, `${paging.totals.steps} steps`);

const capped = createCollector('ses_capped_history');
let cappedPage = 0;
await loadHistory(capped, async () => {
  cappedPage += 1;
  return {
    data: [
      {
        id: `msg_cap_${cappedPage}`,
        type: 'assistant',
        time: { created: cappedPage, streamed: cappedPage + 1 },
        tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
        content: [],
      },
    ],
    cursor: { next: `CAP${cappedPage}` },
  };
});
check(
  'a page-capped history is marked partial',
  capped.historyPartial === true && capped.knownSteps === 20,
  `${capped.historyPartial}/${capped.knownSteps}`,
);

const cut = createCollector('ses_cut_history');
const cutEndless = async () => ({
  data: [
    {
      id: 'msg_cut',
      type: 'assistant',
      time: { created: 1, streamed: 2 },
      tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
      content: [],
    },
  ],
  cursor: { next: 'CUT1' },
});
const cutResult = await loadHistory(cut, cutEndless, Date.now() - 1);
check(
  'a load cut by its deadline is flagged for a retry',
  cutResult === false && cut.historyPartial === true && cut.historyCut === true,
  `${cutResult}/${cut.historyPartial}/${cut.historyCut}`,
);
const cutDone = await loadHistory(cut, async () => ({
  data: [
    {
      id: 'msg_cut_done',
      type: 'assistant',
      time: { created: 3, streamed: 4 },
      tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
      content: [],
    },
  ],
  cursor: { next: null },
}));
check(
  'a full reload clears the deadline cut flag',
  cutDone === true && cut.historyCut === false && cut.historyPartial === false,
  `${cutDone}/${cut.historyCut}/${cut.historyPartial}`,
);

const mergeRun = createCollector('ses_merge_history');
mergeRun.steps = [
  { id: 'msg_live_merge', at: 2, model: null, tokens: 1, total: 1, cost: 0, cacheRead: 0, cacheWrite: 0, ms: 1, tps: 1, aborted: false },
];
await loadHistory(mergeRun, async () => ({
  data: [
    {
      id: 'msg_hist_merge',
      type: 'assistant',
      time: { created: 1, streamed: 2 },
      tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
      content: [],
    },
  ],
  cursor: { next: null },
}));
check(
  'a history load keeps a live step it does not carry',
  mergeRun.steps.length === 2 && mergeRun.steps.some((step) => step.id === 'msg_live_merge'),
  `${mergeRun.steps.length} steps`,
);

const hotTokens = createCollector('ses_hot_test');
const hotAt = Date.now();
const emitHot = (type, data, offset = 0) =>
  applyEvent(hotTokens, { type, created: hotAt + offset, data: { sessionID: 'ses_hot_test', ...data } });
emitHot('session.execution.started', {});
emitHot('session.step.started', { assistantMessageID: 'msg_hot', started: hotAt });
for (let i = 0; i < 4; i += 1) {
  emitHot('session.reasoning.delta', { assistantMessageID: 'msg_hot', ordinal: 0, delta: 'z'.repeat(50) }, 100 + i * 100);
}
emitHot('session.step.streamed', { assistantMessageID: 'msg_hot' }, 900);
emitHot(
  'session.step.ended',
  { assistantMessageID: 'msg_hot', finish: 'stop', cost: 0, tokens: { input: 0, output: 800, reasoning: 200, cache: { read: 0, write: 0 } } },
  1_000,
);
check('calibration clamps high ratios', hotTokens.charsPerToken === 0.55, `${hotTokens.charsPerToken.toFixed(2)} tokens per char`);

const calibrationStep = (collector, id, chars, tokens, at) => {
  applyEvent(collector, { type: 'session.execution.started', created: at, data: { sessionID: collector.id, started: at } });
  applyEvent(collector, { type: 'session.step.started', created: at, data: { sessionID: collector.id, assistantMessageID: id, started: at } });
  applyEvent(collector, { type: 'session.text.ended', created: at + 50, data: { sessionID: collector.id, assistantMessageID: id, ordinal: 0, text: 'x'.repeat(chars) } });
  applyEvent(collector, { type: 'session.step.ended', created: at + 100, data: { sessionID: collector.id, assistantMessageID: id, tokens } });
};
const freshCalibration = createCollector('ses_calibration_fresh');
check('a fresh collector uses the 0.24 default', freshCalibration.charsPerToken === 0.24 && !freshCalibration.calibrated && freshCalibration.calibrationKey === null && freshCalibration.modelCalibration === null);
const firstCalibration = createCollector('ses_calibration_first');
calibrationStep(firstCalibration, 'msg_cal_1', 200, { input: 0, output: 100, reasoning: 0, cache: { read: 0, write: 0 } }, 1_000_000);
check('the first normal text step directly measures the ratio', firstCalibration.charsPerToken === 0.5 && firstCalibration.calibrated, `${firstCalibration.charsPerToken}`);
calibrationStep(firstCalibration, 'msg_cal_2', 200, { input: 0, output: 80, reasoning: 0, cache: { read: 0, write: 0 } }, 1_000_200);
check('the second normal text step applies the 65/35 blend', Math.abs(firstCalibration.charsPerToken - 0.465) < 1e-9, `${firstCalibration.charsPerToken}`);
const tinyTokens = createCollector('ses_calibration_tiny_tokens');
calibrationStep(tinyTokens, 'msg_tiny_tokens', 200, { input: 0, output: 39, reasoning: 0, cache: { read: 0, write: 0 } }, 1_001_000);
const tinyChars = createCollector('ses_calibration_tiny_chars');
calibrationStep(tinyChars, 'msg_tiny_chars', 119, { input: 0, output: 100, reasoning: 0, cache: { read: 0, write: 0 } }, 1_001_000);
check('tiny steps skip calibration', tinyTokens.charsPerToken === 0.24 && !tinyTokens.calibrated && tinyChars.charsPerToken === 0.24 && !tinyChars.calibrated);
const hiddenCalibration = createCollector('ses_calibration_hidden');
calibrationStep(hiddenCalibration, 'msg_cal_hidden', 200, { input: 0, output: 100, reasoning: 100, cache: { read: 0, write: 0 } }, 1_002_000);
check('hidden reasoning skips calibration', hiddenCalibration.charsPerToken === 0.24 && !hiddenCalibration.calibrated);
const lowCalibration = createCollector('ses_calibration_low');
calibrationStep(lowCalibration, 'msg_cal_low', 1000, { input: 0, output: 40, reasoning: 0, cache: { read: 0, write: 0 } }, 1_003_000);
check('calibration clamps low ratios', lowCalibration.charsPerToken === 0.1, `${lowCalibration.charsPerToken}`);
const historyCalibration = createCollector('ses_calibration_history');
historyCalibration.charsPerToken = 0.4;
historyCalibration.calibrated = true;
await loadHistory(historyCalibration, async () => ({
  data: [
    {
      id: 'msg_cal_hist_normal',
      type: 'assistant',
      time: { created: 1, streamed: 2 },
      tokens: { input: 0, output: 200, reasoning: 0, cache: { read: 0, write: 0 } },
      content: [{ type: 'text', text: 'x'.repeat(400) }],
    },
    {
      id: 'msg_cal_hist_hidden',
      type: 'assistant',
      time: { created: 3, streamed: 4 },
      tokens: { input: 0, output: 100, reasoning: 100, cache: { read: 0, write: 0 } },
      content: [{ type: 'text', text: 'y'.repeat(1000) }],
    },
  ],
  cursor: { next: null },
}));
check('history calibration is direct and excludes hidden reasoning', historyCalibration.charsPerToken === 0.5 && historyCalibration.calibrated, `${historyCalibration.charsPerToken}`);
const rampRun = createCollector('ses_ramp_test');
const rampAt = 2_000_000;
applyEvent(rampRun, { type: 'session.execution.started', created: rampAt, data: { sessionID: rampRun.id, started: rampAt } });
applyEvent(rampRun, { type: 'session.step.started', created: rampAt, data: { sessionID: rampRun.id, assistantMessageID: 'msg_ramp', started: rampAt } });
applyEvent(rampRun, { type: 'session.text.delta', created: rampAt + 100, data: { sessionID: rampRun.id, assistantMessageID: 'msg_ramp', ordinal: 0, delta: 'x'.repeat(1000) } });
const rampRate = tick(rampRun, rampAt + 500);
check('the live rate uses the initial ramp-up elapsed time', rampRun.stream.firstOutputAt === rampAt + 100 && Math.abs(rampRate - 240) < 1e-9, `${rampRate}`);
const sharedCalibration = new Map();
const mapA = createCollector('ses_map_a', { modelCalibration: sharedCalibration });
const mapB = createCollector('ses_map_b', { modelCalibration: sharedCalibration });
applyRecord(mapA, { model: { id: 'map-model', providerID: 'map-provider' } });
calibrationStep(mapA, 'msg_map_a', 200, { input: 0, output: 100, reasoning: 0, cache: { read: 0, write: 0 } }, 3_000_000);
check('calibration is stored per model', sharedCalibration.get('map-provider|map-model') === 0.5, JSON.stringify([...sharedCalibration]));
applyRecord(mapB, { model: { id: 'map-model', providerID: 'map-provider' } });
check('a second collector reuses the shared model calibration', mapB.charsPerToken === 0.5 && mapB.calibrated, `${mapB.charsPerToken}/${mapB.calibrated}`);
applyRecord(mapA, { model: { id: 'other-model', providerID: 'map-provider' } });
check('changing model resets to the default', mapA.charsPerToken === 0.24 && !mapA.calibrated, `${mapA.charsPerToken}/${mapA.calibrated}`);
calibrationStep(mapA, 'msg_map_other', 200, { input: 0, output: 80, reasoning: 0, cache: { read: 0, write: 0 } }, 3_000_200);
applyRecord(mapA, { model: { id: 'map-model', providerID: 'map-provider' } });
check('changing back re-seeds the shared model calibration', mapA.charsPerToken === 0.5 && mapA.calibrated && sharedCalibration.get('map-provider|other-model') === 0.4, JSON.stringify([...sharedCalibration]));

const toolRun = createCollector('ses_tool_test');
const toolAt = Date.now();
const emitTool = (type, data, offset = 0) =>
  applyEvent(toolRun, { type, created: toolAt + offset, data: { sessionID: 'ses_tool_test', ...data } });
emitTool('session.execution.started', {});
emitTool('session.step.started', { assistantMessageID: 'msg_tool', started: toolAt });
emitTool('session.tool.input.started', { assistantMessageID: 'msg_tool', id: 'call_1' }, 100);
emitTool('session.tool.called', { assistantMessageID: 'msg_tool', id: 'call_1' }, 200);
check('a tool call is its own status', toolRun.status === 'tool', toolRun.status);
for (let i = 0; i < 4; i += 1) {
  emitTool('session.tool.input.delta', { assistantMessageID: 'msg_tool', id: 'call_1', delta: 'a'.repeat(300) }, 300 + i * 50);
}
const toolChars = toolRun.chars.reduce((sum, bucket) => sum + bucket.n, 0);
check('tool argument JSON stops counting past 200 chars', toolChars === 200, `${toolChars} chars counted`);
emitTool('session.tool.success', { assistantMessageID: 'msg_tool', id: 'call_1' }, 600);
check('a finished tool hands the status back to the running step', toolRun.status === 'streaming', toolRun.status);

const parallelRun = createCollector('ses_parallel_tools');
const parallelAt = Date.now();
const emitParallel = (type, data, offset = 0) =>
  applyEvent(parallelRun, { type, created: parallelAt + offset, data: { sessionID: 'ses_parallel_tools', ...data } });
emitParallel('session.execution.started', {});
emitParallel('session.step.started', { assistantMessageID: 'msg_par', started: parallelAt }, 10);
emitParallel('session.tool.called', { assistantMessageID: 'msg_par', id: 'call_a' }, 20);
emitParallel('session.tool.called', { assistantMessageID: 'msg_par', id: 'call_b' }, 30);
emitParallel('session.tool.success', { assistantMessageID: 'msg_par', id: 'call_a' }, 40);
check(
  'a second running tool keeps the tool state',
  parallelRun.status === 'tool' && parallelRun.pendingTools === 1,
  `${parallelRun.status}, ${parallelRun.pendingTools} pending`,
);
emitParallel('session.tool.failed', { assistantMessageID: 'msg_par', id: 'call_b' }, 50);
check('the last tool hands the status back to the turn', parallelRun.status === 'streaming', parallelRun.status);
emitParallel('session.tool.called', { assistantMessageID: 'msg_par', id: 'call_c' }, 60);
emitParallel('session.step.streamed', { assistantMessageID: 'msg_par' }, 900);
emitParallel(
  'session.step.ended',
  { assistantMessageID: 'msg_par', finish: 'stop', cost: 0, tokens: { input: 5, output: 50, reasoning: 0, cache: { read: 0, write: 0 } } },
  1_000,
);
check('a step that ends under a running tool stays in the tool state', parallelRun.status === 'tool', parallelRun.status);

const lonelyTool = createCollector('ses_lonely_tool');
applyEvent(lonelyTool, { type: 'session.tool.called', created: Date.now(), data: { sessionID: 'ses_lonely_tool', id: 'call_lone' } });
check('a tool with no turn is a tool state', lonelyTool.status === 'tool', lonelyTool.status);
applyEvent(lonelyTool, { type: 'session.tool.success', created: Date.now(), data: { sessionID: 'ses_lonely_tool', id: 'call_lone' } });
check('a tool with no turn behind it returns to idle', lonelyTool.status === 'idle', lonelyTool.status);

const spanRun = createCollector('ses_span_test');
const spanAt = 1_794_000_000_000;
const spanPages = [
  {
    data: [
      {
        id: 'msg_span_1',
        type: 'assistant',
        time: { created: spanAt, streamed: spanAt + 42_643, completed: spanAt + 43_037 },
        tokens: { input: 11, output: 660, reasoning: 2_730, cache: { read: 448_296, write: 0 } },
        cost: 0,
        content: [
          { type: 'reasoning', text: 'x', time: { created: spanAt + 16_983, completed: spanAt + 42_635 } },
          { type: 'tool', time: { created: spanAt + 39_434, ran: spanAt + 42_639, completed: spanAt + 43_034 } },
        ],
      },
    ],
    cursor: { next: null },
  },
];
await loadHistory(spanRun, async () => spanPages[0]);
const spanStep = spanRun.steps[0];
check(
  'a step rate uses the text parts, not the whole step',
  spanStep.ms === 25_652 && spanStep.tps === 132.2,
  `${spanStep.tps} tok/s over ${spanStep.ms} ms`,
);
check('time to first token is measured from the request', spanStep.ttftMs === 16_983, `${spanStep.ttftMs} ms`);
check('the last step carries its own ttft', snapshot(spanRun).live.ttftMs === 16_983, `${snapshot(spanRun).live.ttftMs}`);
applyEvent(spanRun, { type: 'session.step.started', created: spanAt + 60_000, data: { sessionID: 'ses_span_test', assistantMessageID: 'msg_span_2', started: spanAt + 60_000 } });
check(
  'a step that just started keeps the last measured ttft',
  snapshot(spanRun).live.ttftMs === 16_983,
  `${snapshot(spanRun).live.ttftMs}`,
);

const toolSpanRun = createCollector('ses_tool_span');
const toolSpanAt = 1_794_000_000_000;
await loadHistory(toolSpanRun, async () => ({
  data: [
    {
      id: 'msg_tool_span',
      type: 'assistant',
      time: { created: toolSpanAt, streamed: toolSpanAt + 2_000 },
      tokens: { input: 10, output: 100, reasoning: 0, cache: { read: 0, write: 0 } },
      cost: 0,
      content: [
        { type: 'tool', time: { created: toolSpanAt + 1_000, ran: toolSpanAt + 3_000, completed: toolSpanAt + 5_000 } },
      ],
    },
  ],
  cursor: { next: null },
}));
const toolSpanStep = toolSpanRun.steps[0];
check(
  'a tool-only step is measured over its input stream, not the tool run',
  toolSpanStep.ms === 1_000 && toolSpanStep.tps === 100,
  `${toolSpanStep.tps} tok/s over ${toolSpanStep.ms} ms`,
);
check('a tool-only step reports its first output wait', toolSpanStep.ttftMs === 1_000, `${toolSpanStep.ttftMs} ms`);

const liveSpan = createCollector('ses_live_span');
const liveAt = Date.now();
const emitSpan = (type, data, offset = 0) =>
  applyEvent(liveSpan, { type, created: liveAt + offset, data: { sessionID: 'ses_live_span', ...data } });
emitSpan('session.execution.started', {});
emitSpan('session.step.started', { assistantMessageID: 'm_span', started: liveAt }, 0);
emitSpan('session.reasoning.started', { assistantMessageID: 'm_span', ordinal: 0 }, 16_983);
emitSpan('session.reasoning.ended', { assistantMessageID: 'm_span', ordinal: 0, text: 'y'.repeat(100) }, 42_635);
emitSpan('session.step.streamed', { assistantMessageID: 'm_span' }, 42_643);
emitSpan('session.step.ended', { assistantMessageID: 'm_span', finish: 'stop', cost: 0, tokens: { input: 11, output: 660, reasoning: 2_730, cache: { read: 0, write: 0 } } }, 43_037);
const liveSpanStep = liveSpan.lastStep;
check(
  'the live step measures the same span as history',
  Math.abs(liveSpanStep.ms - 25_652) <= 50 && Math.round(liveSpanStep.tps) === 132,
  `${liveSpanStep.tps} tok/s over ${liveSpanStep.ms} ms`,
);
check('the live step reports its real time to first token', liveSpanStep.ttftMs === 16_983, `${liveSpanStep.ttftMs} ms`);


const bigTool = createCollector('ses_big_tool');
const bigAt = Date.now();
const emitBig = (type, data, offset = 0) =>
  applyEvent(bigTool, { type, created: bigAt + offset, data: { sessionID: 'ses_big_tool', ...data } });
emitBig('session.execution.started', {});
emitBig('session.step.started', { assistantMessageID: 'msg_big', started: bigAt });
emitBig('session.tool.input.delta', { assistantMessageID: 'msg_big', id: 'call_big', delta: 'a'.repeat(4000) }, 100);
emitBig(
  'session.step.ended',
  { assistantMessageID: 'msg_big', finish: 'tool-call', cost: 0, tokens: { input: 500, output: 1000, reasoning: 0, cache: { read: 0, write: 0 } } },
  300,
);
const bigWindow = bigTool.chars.reduce((sum, bucket) => sum + bucket.n, 0);
check('a large tool argument still caps the rate window at 200', bigWindow === 200, `${bigWindow} chars in the window`);
check('a large tool argument does not poison chars per token above one', bigTool.charsPerToken <= 1, `${bigTool.charsPerToken.toFixed(2)} tokens per char`);
emitBig('session.step.started', { assistantMessageID: 'msg_big2', started: bigAt + 400 });
for (let i = 0; i < 22; i += 1) emitBig('session.text.delta', { assistantMessageID: 'msg_big2', ordinal: 0, delta: 'x'.repeat(150) }, 500 + i * 100);
const bigRate = tick(bigTool, bigAt + 2700);
check('the live rate after a large tool step stays realistic', bigRate < 2000, `${bigRate.toFixed(0)} t/s`);

const unstreamedTool = createCollector('ses_unstreamed_tool');
const unstreamedAt = Date.now();
const emitUnstreamed = (type, data, offset = 0) =>
  applyEvent(unstreamedTool, { type, created: unstreamedAt + offset, data: { sessionID: 'ses_unstreamed_tool', ...data } });
emitUnstreamed('session.execution.started', {});
emitUnstreamed('session.step.started', { assistantMessageID: 'msg_unst', started: unstreamedAt });
emitUnstreamed('session.tool.called', { assistantMessageID: 'msg_unst', id: 'call_unst' }, 100);
emitUnstreamed('session.reasoning.delta', { assistantMessageID: 'msg_unst', ordinal: 0, delta: 'z'.repeat(100) }, 200);
emitUnstreamed(
  'session.step.ended',
  { assistantMessageID: 'msg_unst', finish: 'tool-call', cost: 0, tokens: { input: 100, output: 800, reasoning: 0, cache: { read: 0, write: 0 } } },
  300,
);
check('a tool with no streamed input does not calibrate the ratio', unstreamedTool.charsPerToken <= 1, `${unstreamedTool.charsPerToken.toFixed(2)} tokens per char`);

const reasonLive = createCollector('ses_reason_live');
const reasonAt = Date.now();
const emitReason = (type, data, offset = 0) =>
  applyEvent(reasonLive, { type, created: reasonAt + offset, data: { sessionID: 'ses_reason_live', ...data } });
emitReason('session.execution.started', {});
emitReason('session.step.started', { assistantMessageID: 'msg_r', started: reasonAt });
emitReason('session.reasoning.delta', { assistantMessageID: 'msg_r', ordinal: 0, delta: 'z'.repeat(2000) }, 100);
const liveReasonSnapshot = snapshot(reasonLive, reasonAt + 150);
const liveReason = liveReasonSnapshot.totals.reasoning;
check(
  'streamed reasoning stays out of measured totals before the step ends',
  liveReason === 0 &&
    liveReasonSnapshot.totals.output === 0 &&
    liveReasonSnapshot.totals.generated === 0 &&
    liveReasonSnapshot.totals.consumed === 0,
  `${liveReason} reasoning, ${liveReasonSnapshot.totals.generated} generated, ${liveReasonSnapshot.totals.consumed} consumed`,
);
emitReason('session.text.delta', { assistantMessageID: 'msg_r', ordinal: 1, delta: 'x'.repeat(500) }, 300);
emitReason(
  'session.step.ended',
  { assistantMessageID: 'msg_r', finish: 'stop', cost: 0, tokens: { input: 200, output: 700, reasoning: 0, cache: { read: 0, write: 0 } } },
  500,
);
const settledReason = snapshot(reasonLive, reasonAt + 500);
check(
  'a settled reasoning step splits reasoning out of output',
  settledReason.totals.reasoning > 0 && settledReason.totals.output > 0,
  `${settledReason.totals.output} out, ${settledReason.totals.reasoning} think`,
);
check(
  'a settled reasoning step does not double-count generated tokens',
  settledReason.totals.generated === 700 && settledReason.totals.output + settledReason.totals.reasoning === 700,
  `generated ${settledReason.totals.generated}`,
);
const settledWire = settledReason.steps.at(-1);
check('the split estimate never travels on the wire', settledWire && !('estReasoning' in settledWire), Object.keys(settledWire ?? {}).sort().join(','));
emitReason('session.usage.updated', { cost: 0, tokens: { input: 200, output: 700, reasoning: 0, cache: { read: 0, write: 0 } } }, 600);
const usageReason = snapshot(reasonLive, reasonAt + 600);
check('a usage event does not double-count the split reasoning', usageReason.totals.generated === 700, `generated ${usageReason.totals.generated}`);
applyRecord(reasonLive, { tokens: { input: 200, output: 700, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0 });
const recordReason = snapshot(reasonLive, reasonAt + 650);
check('a session record does not double-count the split reasoning', recordReason.totals.generated === 700, `generated ${recordReason.totals.generated}`);

const reasonHist = createCollector('ses_reason_hist');
await loadHistory(reasonHist, async () => ({
  data: [
    {
      id: 'msg_rh',
      type: 'assistant',
      time: { created: 1, streamed: 2 },
      tokens: { input: 200, output: 1000, reasoning: 0, cache: { read: 0, write: 0 } },
      cost: 0,
      content: [
        { type: 'reasoning', text: 'r'.repeat(600) },
        { type: 'text', text: 'x'.repeat(400) },
      ],
    },
  ],
  cursor: { next: null },
}));
const histReason = snapshot(reasonHist);
check(
  'history splits unreported reasoning out of output',
  histReason.totals.reasoning > 0 && histReason.totals.output > 0,
  `${histReason.totals.output} out, ${histReason.totals.reasoning} think`,
);
check('history keeps generated tokens conserved', histReason.totals.generated === 1000, `generated ${histReason.totals.generated}`);

const frame = 16;
let up = 0;
const upPath = [];
for (let i = 0; i < 120; i += 1) {
  up = easeToward(up, 100, frame);
  upPath.push(up);
}
check(
  'the headline eases up without overshooting',
  upPath.every((value, i) => value <= 100 && (i === 0 || value >= upPath[i - 1])) && up > 99,
  `settled at ${up.toFixed(1)} after ${(upPath.length * frame) / 1000}s`,
);
let down = 100;
const downPath = [];
for (let i = 0; i < 120; i += 1) {
  down = easeToward(down, 0, frame);
  downPath.push(down);
}
check(
  'the headline eases down the same way',
  downPath.every((value, i) => value >= 0 && (i === 0 || value <= downPath[i - 1])) && down < 1,
  `settled at ${down.toFixed(2)}`,
);
const halfLife = (() => {
  let v = 0;
  let steps = 0;
  while (v < 50 && steps < 1000) {
    v = easeToward(v, 100, frame);
    steps += 1;
  }
  return steps * frame;
})();
check('the headline covers half the gap in about 110 ms', halfLife >= 90 && halfLife <= 140, `${halfLife} ms`);

const sessionSteps = [
  { tokens: 1155, ms: 10_000, tps: 115.5 },
  { tokens: 1200, ms: 8_791, tps: 136.5 },
  { tokens: 1580, ms: 10_519, tps: 150.2 },
  { tokens: 1117, ms: 7_872, tps: 141.9 },
  { tokens: 1117, ms: 15_407, tps: 72.5 },
  { tokens: 300, ms: 0, tps: null },
];
const rates = ratesOf(sessionSteps);
check('the drawn average is tokens over stream time', Math.round(rates.avg) === 117, `${rates.avg.toFixed(1)} t/s`);
check('the drawn peak is the best measured step', rates.peak === 150.2, `${rates.peak} t/s`);
check('a step without a span counts for neither', Math.round(ratesOf([{ tokens: 9, ms: 0, tps: null }]).avg) === 0, 'no span, no rate');
const withAbort = ratesOf([...sessionSteps, { tokens: 400, ms: 231_067, tps: 1.7, aborted: true }]);
check(
  'a stopped step does not drag the average or set the peak',
  Math.round(withAbort.avg) === 117 && withAbort.peak === 150.2,
  `avg ${withAbort.avg.toFixed(1)}, peak ${withAbort.peak}`,
);

const ceiling = 100;
const atCeiling = compress(ceiling, ceiling);
const tenTimes = compress(ceiling * 10, ceiling);
const hundredTimes = compress(ceiling * 100, ceiling);
check('zero sits on the baseline', compress(0, ceiling) === 0, String(compress(0, ceiling)));
check('the ceiling sits at the end of the linear band', Math.abs(atCeiling - 0.76) < 1e-9, atCeiling.toFixed(3));
check('a spike above the ceiling stays inside the plot', tenTimes > 0.95 && tenTimes < 1, tenTimes.toFixed(3));
check('a hundredfold spike still stays inside', hundredTimes < 1 && hundredTimes > tenTimes, hundredTimes.toFixed(3));
check(
  'the mapping never goes down as the value rises',
  [0, 10, 50, 100, 200, 1_000, 10_000].every((v, i, all) => i === 0 || compress(v, ceiling) >= compress(all[i - 1], ceiling)),
  'monotonic',
);

check(
  'every session state maps to a dot state',
  dotState('streaming') === 'streaming' &&
    dotState('tool') === 'tool' &&
    dotState('waiting-permission') === 'waiting' &&
    dotState('waiting-question') === 'waiting' &&
    dotState('failed') === 'error' &&
    dotState('idle') === 'idle' &&
    dotState('something-new') === 'idle',
  'streaming, tool, waiting, error, idle',
);

const tierAt = [
  [0, 'slow'],
  [19, 'slow'],
  [19.9, 'slow'],
  [20, 'steady'],
  [49, 'steady'],
  [49.9, 'steady'],
  [50, 'fast'],
  [89, 'fast'],
  [89.9, 'fast'],
  [90, 'blazing'],
  [150, 'blazing'],
  [150.1, 'ultra'],
  [151, 'ultra'],
  [1200, 'ultra'],
];
check(
  'every speed tier starts where the range says',
  tierAt.every(([rate, tier]) => speedTier(rate) === tier),
  tierAt.map(([rate, tier]) => `${rate}:${speedTier(rate)}`).join(' '),
);

const statusHtml = readFileSync(new URL('../status/index.html', import.meta.url), 'utf8');
const statusSource = readFileSync(new URL('../status/src/main.js', import.meta.url), 'utf8');
check('the self-sizing section is never sized by its frame', !/height:\s*100%/.test(statusHtml));
check(
  'the self-sizing section measures its content, not the root that stretches',
  /ui\?\.app \? ui\.app\.scrollHeight/.test(statusSource) && !/Math\.ceil\(root\.scrollHeight\)/.test(statusSource),
);
check('the rail panel still fills its dock', /height:\s*100%/.test(readFileSync(new URL('../panel/index.html', import.meta.url), 'utf8')));

const formRun = createCollector('ses_form_test');
const formAt = Date.now();
applyEvent(formRun, { type: 'form.created', created: formAt, data: { sessionID: 'ses_form_test', form: { sessionID: 'ses_form_test' } } });
check('a question puts the session in waiting', formRun.status === 'waiting-question', formRun.status);
applyEvent(formRun, { type: 'form.replied', created: formAt + 100, data: { sessionID: 'ses_form_test', form: { sessionID: 'ses_form_test' } } });
check('an answered question clears the waiting state', formRun.status === 'idle', formRun.status);

const formTurnRun = createCollector('ses_form_turn_test');
const formTurnAt = Date.now();
const emitForm = (type, offset = 0) =>
  applyEvent(formTurnRun, {
    type,
    created: formTurnAt + offset,
    data: { sessionID: 'ses_form_turn_test', form: { sessionID: 'ses_form_turn_test' } },
  });
emitForm('session.execution.started', 0);
emitForm('form.created', 100);
check('a question mid-turn is a waiting state', formTurnRun.status === 'waiting-question', formTurnRun.status);
emitForm('form.replied', 200);
check('a question answered mid-turn returns to the running turn', formTurnRun.status === 'streaming', formTurnRun.status);
emitForm('form.created', 300);
emitForm('form.cancelled', 400);
check('a question cancelled mid-turn returns to the running turn', formTurnRun.status === 'streaming', formTurnRun.status);

const orderRun = createCollector('ses_order_test');
const orderAt = Date.now();
applyEvent(orderRun, { type: 'session.execution.started', created: orderAt, data: { sessionID: 'ses_order_test' } });
applyEvent(orderRun, { type: 'session.step.started', created: orderAt, data: { sessionID: 'ses_order_test', assistantMessageID: 'm1', started: orderAt } });
applyEvent(orderRun, { type: 'session.text.delta', created: orderAt + 500, data: { sessionID: 'ses_order_test', assistantMessageID: 'm1', delta: 'later' } });
applyEvent(orderRun, { type: 'session.text.delta', created: orderAt + 100, data: { sessionID: 'ses_order_test', assistantMessageID: 'm1', delta: 'earlier' } });
check(
  'a late event keeps the character window ordered',
  orderRun.chars.every((bucket, index) => index === 0 || bucket.t >= orderRun.chars[index - 1].t),
  JSON.stringify(orderRun.chars.map((bucket) => bucket.t - orderAt)),
);

const port = Number(process.env.COLLECTOR_TEST_PORT ?? 47821);
const token = 'test-token';
process.env.OPENCHAMBER_SERVICE_PORT = String(port);
process.env.OPENCHAMBER_SERVICE_TOKEN = token;
process.env.OPENCHAMBER_OPENCODE_URL = 'http://127.0.0.1:9';

const stream = { controller: null, chunks: [] };
const service = (await import('../service/src/main.js')).createService({
  fetchImpl: async (url, init = {}) => {
    const target = new URL(url);
    if (target.pathname === '/api/event') {
      const body = new ReadableStream({
        start(controller) {
          stream.controller = controller;
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    return realFetch(`${base}${target.pathname}${target.search}`, init);
  },
});
service.start();
await new Promise((resolve) => setTimeout(resolve, 250));

const get = async (query) => {
  const answer = await fetch(`http://127.0.0.1:${port}/state?${query}`, { headers: { authorization: `Bearer ${token}` } });
  return { status: answer.status, body: await answer.json() };
};

const unauthorised = await fetch(`http://127.0.0.1:${port}/state?session=${session.id}`);
check('service refuses a request without the bearer', unauthorised.status === 401);
const missing = await get('');
check('service asks for a session id', missing.status === 400);
const traversal = await get('session=../../etc/passwd');
check('a session id that is not one is refused', traversal.status === 400, String(traversal.body.error));
const posted = await fetch(`http://127.0.0.1:${port}/state?session=${session.id}`, {
  method: 'POST',
  headers: { authorization: `Bearer ${token}` },
});
check('service serves GET only', posted.status === 405, String(posted.status));
const wrongToken = await fetch(`http://127.0.0.1:${port}/state?session=${session.id}`, {
  headers: { authorization: 'Bearer not-the-token' },
});
check('service refuses a wrong bearer', wrongToken.status === 401, String(wrongToken.status));
const served = await get(`session=${session.id}`);
check('service answers with the same totals', served.status === 200 && served.body.totals.input === baseline.input, `${served.body.totals?.input} vs ${baseline.input}`);

const statusShaped = await get(`session=${session.id}&surface=status&steps=-1`);
check(
  'the status surface gets only what it draws',
  statusShaped.status === 200 &&
    statusShaped.body.steps === undefined &&
    statusShaped.body.seriesLong === undefined &&
    statusShaped.body.seriesWide === undefined &&
    statusShaped.body.subagents === undefined &&
    statusShaped.body.cost === undefined &&
    statusShaped.body.models === undefined &&
    statusShaped.body.turn === undefined &&
    statusShaped.body.rates === undefined &&
    statusShaped.body.recording === undefined &&
    Array.isArray(statusShaped.body.series?.v) &&
    typeof statusShaped.body.stepsSeq === 'number' &&
    statusShaped.body.live !== undefined &&
    statusShaped.body.totals?.input === baseline.input,
  `keys ${Object.keys(statusShaped.body).sort().join(',')}`,
);
const panelShaped = await get(`session=${session.id}`);
check(
  'the panel surface still receives the step list and zoom series',
  panelShaped.status === 200 &&
    Array.isArray(panelShaped.body.steps) &&
    panelShaped.body.steps.length > 0 &&
    panelShaped.body.stepsKnown >= panelShaped.body.steps.length,
  `${panelShaped.body.steps?.length} rows of ${panelShaped.body.stepsKnown}`,
);

const bookPort = 47829;
const bookService = (await import('../service/src/main.js')).createService({
  base: 'http://127.0.0.1:9',
  fetchImpl: async () => {
    throw new Error('offline');
  },
  log: () => {},
  port: bookPort,
  priceBook: FIXTURE_BOOK,
  token: 'book-token',
});
bookService.start();
await new Promise((resolve) => setTimeout(resolve, 250));
const bookAnswer = await fetch(`http://127.0.0.1:${bookPort}/state?session=ses_price_route`, {
  headers: { authorization: 'Bearer book-token' },
});
const bookBody = await bookAnswer.json();
check(
  'SN-16 the route passes the book to the snapshot',
  bookBody.cost?.priceNote === 'noPrice' && bookBody.cost?.total === null && bookBody.cost?.billed?.total === 0,
  `${bookBody.cost?.priceNote}, ${bookBody.cost?.total}`,
);
bookService.stop();

const push = (event) => stream.controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
await new Promise((resolve) => setTimeout(resolve, 100));
push({ id: 'evt_1', created: Date.now(), type: 'session.execution.started', data: { sessionID: session.id } });
push({ id: 'evt_2', created: Date.now() + 50, type: 'session.step.started', data: { sessionID: session.id, assistantMessageID: 'msg_live', agent: 'build', model: {}, started: Date.now() } });
for (let i = 0; i < 12; i += 1) {
  push({
    id: `evt_d${i}`,
    created: Date.now() + 100 + i * 80,
    type: 'session.text.delta',
    data: { sessionID: session.id, assistantMessageID: 'msg_live', ordinal: 0, delta: 'y'.repeat(90) },
  });
}
await new Promise((resolve) => setTimeout(resolve, 500));
const streaming = await get(`session=${session.id}`);
check('streamed events turn the status to generating', streaming.body.status === 'streaming', streaming.body.status);
check('streamed events build a live graph', streaming.body.series.v.some((value) => value > 0), `peak ${Math.max(...streaming.body.series.v)} tok/s`);
check('streamed events report the stream as open', streaming.body.stream.state === 'open', streaming.body.stream.state);

push({
  id: 'evt_end',
  created: Date.now() + 1200,
  type: 'session.step.ended',
  data: { sessionID: session.id, assistantMessageID: 'msg_live', finish: 'stop', cost: 0, tokens: { input: 10, output: 500, reasoning: 0, cache: { read: 0, write: 0 } } },
});
push({ id: 'evt_usage', created: Date.now() + 1250, type: 'session.usage.updated', data: { sessionID: session.id, cost: 0, tokens: { input: baseline.input + 10, output: baseline.output + 500, reasoning: baseline.reasoning, cache: { read: baseline.cacheRead, write: baseline.cacheWrite } } } });
await new Promise((resolve) => setTimeout(resolve, 400));
const ended = await get(`session=${session.id}`);
check('a finished step adds one chart point', ended.body.steps.length >= snap.steps.length, `${ended.body.steps.length} points`);
check('the new step carries a measured rate', ended.body.live.lastStep?.tokens === 500, JSON.stringify(ended.body.live.lastStep));
check(
  'totals follow the usage event',
  ended.body.totals.generated === baseline.output + baseline.reasoning + 500,
  `${ended.body.totals.generated} vs ${baseline.output + baseline.reasoning + 500}`,
);

const seqNow = (await get(`session=${session.id}`)).body.stepsSeq;
const sibling = await get(`session=${session.id}&steps=${seqNow}`);
check(
  'a current step sequence omits the list',
  sibling.body.stepsSeq !== seqNow || sibling.body.steps === undefined,
  `asked with ${seqNow}, answer has ${sibling.body.stepsSeq}`,
);
const staleSteps = await get(`session=${session.id}&steps=0`);
check('a stale step sequence carries the list', Array.isArray(staleSteps.body.steps) && staleSteps.body.steps.length > 0, `${staleSteps.body.steps?.length}`);
const freshSteps = await get(`session=${session.id}&steps=${staleSteps.body.stepsSeq}`);
check('the sequence the client just read is honoured', freshSteps.body.steps === undefined, `seq ${staleSteps.body.stepsSeq}`);

const streamUrls = [];
const fallbackPort = port + 2;
const fallback = (await import('../service/src/main.js')).createService({
  base: 'http://127.0.0.1:9',
  token,
  port: fallbackPort,
  fetchImpl: async (url) => {
    const target = new URL(url);
    if (target.pathname === '/api/event') {
      streamUrls.push(target.search);
      if (streamUrls.length === 1) return new Response('nope', { status: 400 });
      return new Response(new ReadableStream({ start() {} }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  },
});
fallback.start();
await new Promise((resolve) => setTimeout(resolve, 2600));
check(
  'a refused event filter falls back to the unfiltered stream',
  streamUrls.length >= 2 && streamUrls[0].includes('types=') && !streamUrls[1].includes('types='),
  streamUrls.map((search) => (search.includes('types=') ? 'filtered' : 'unfiltered')).join(' → '),
);
check('the filtered subscription names every type the service reads', streamUrls[0].includes('session.step.ended') && !streamUrls[0].includes('session.usage.recorded'), 'no unsubscribable type');
fallback.stop();

const offLoopbackPort = port + 1;
const offLoopback = (await import('../service/src/main.js')).createService({
  base: 'https://example.com',
  token,
  fetchImpl: async () => {
    throw new Error('must not be called');
  },
});
offLoopback.server.listen(offLoopbackPort, '127.0.0.1');
await new Promise((resolve) => setTimeout(resolve, 150));
const guarded = await fetch(`http://127.0.0.1:${offLoopbackPort}/state?session=${session.id}`, {
  headers: { authorization: `Bearer ${token}` },
});
const guardedBody = await guarded.json();
check('a non-loopback upstream is refused', guardedBody.ok === false && /loopback/.test(guardedBody.error), guardedBody.error);
offLoopback.stop();

const treePort = port + 3;
const treeStream = { controller: null };
const records = {
  ses_st_child: {
    id: 'ses_st_child',
    parentID: 'ses_st_parent',
    title: 'SA child',
    cost: 0.02,
    tokens: { input: 50, output: 10, reasoning: 2, cache: { read: 70, write: 0 } },
    time: { busy: 1, idle: 0 },
  },
  ses_st_grand: {
    id: 'ses_st_grand',
    parentID: 'ses_st_child',
    cost: 0.003,
    tokens: { input: 7, output: 3, reasoning: 1, cache: { read: 9, write: 0 } },
    time: {},
  },
};
const answerJson = (data) =>
  new Response(JSON.stringify({ data, cursor: { next: null } }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
const treeService = (await import('../service/src/main.js')).createService({
  base: 'http://127.0.0.1:9',
  token,
  port: treePort,
  fetchImpl: async (url) => {
    const target = new URL(url);
    if (target.pathname === '/api/event') {
      return new Response(
        new ReadableStream({
          start(controller) {
            treeStream.controller = controller;
          },
        }),
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
    }
    if (target.pathname === '/api/session') {
      const parentID = target.searchParams.get('parentID');
      return answerJson(Object.values(records).filter((record) => record.parentID === parentID));
    }
    const message = target.pathname.match(/^\/api\/session\/([^/]+)\/message$/);
    if (message) return answerJson([]);
    const one = target.pathname.match(/^\/api\/session\/([^/]+)$/);
    if (one) {
      const id = decodeURIComponent(one[1]);
      return answerJson(records[id] ?? { id, parentID: null });
    }
    return answerJson({});
  },
});
treeService.start();
await new Promise((resolve) => setTimeout(resolve, 200));
const treeGet = async () => {
  const answer = await fetch(`http://127.0.0.1:${treePort}/state?session=ses_st_parent`, {
    headers: { authorization: `Bearer ${token}` },
  });
  return answer.json();
};
const pushTree = (event) =>
  treeStream.controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
await treeGet();
await new Promise((resolve) => setTimeout(resolve, 600));
const seeded = await treeGet();
check('a watched parent finds its subagents', seeded.subagents?.count === 2, JSON.stringify(seeded.subagents));
check(
  'a watched parent lists its running subagent by title',
  seeded.subagents?.running === 1 && seeded.subagents?.active?.[0]?.title === 'SA child',
  JSON.stringify(seeded.subagents?.active?.[0]),
);
check(
  'a subagent that finished before the meter opened still counts',
  seeded.totals.input === 57 && seeded.totals.output === 13 && seeded.totals.reasoning === 3,
  `${seeded.totals.input} in, ${seeded.totals.output} out, ${seeded.totals.reasoning} think`,
);
check('a subagent cache read and cost are in the parent', seeded.totals.cacheRead === 79 && Math.abs(seeded.totals.cost - 0.023) < 1e-9, `${seeded.totals.cacheRead} cached, $${seeded.totals.cost}`);

const stAt = Date.now();
pushTree({
  id: 'st_1',
  created: stAt,
  type: 'session.step.started',
  data: { sessionID: 'ses_st_child', assistantMessageID: 'msg_st', started: stAt },
});
for (let i = 0; i < 12; i += 1) {
  pushTree({
    id: `st_d${i}`,
    created: stAt + 100 + i * 80,
    type: 'session.text.delta',
    data: { sessionID: 'ses_st_child', assistantMessageID: 'msg_st', ordinal: 0, delta: 'w'.repeat(60) },
  });
}
await new Promise((resolve) => setTimeout(resolve, 700));
const liveChild = await treeGet();
check(
  'a subagent makes the parent generate instead of reading zero',
  liveChild.status === 'streaming' &&
    liveChild.live.subagent === true &&
    liveChild.subagents.active?.[0]?.tps > 0 &&
    liveChild.series.v.some((value) => value > 0),
  `${liveChild.status}, subagent ${liveChild.live.subagent}, row ${liveChild.subagents.active?.[0]?.tps} t/s, peak ${Math.max(...liveChild.series.v)} t/s`,
);
pushTree({
  id: 'st_end',
  created: stAt + 1500,
  type: 'session.step.ended',
  data: {
    sessionID: 'ses_st_child',
    assistantMessageID: 'msg_st',
    finish: 'stop',
    cost: 0,
    tokens: { input: 5, output: 40, reasoning: 0, cache: { read: 0, write: 0 } },
  },
});
await new Promise((resolve) => setTimeout(resolve, 400));
const childStep = await treeGet();
check('a subagent step is not counted twice on a cumulative record', childStep.totals.output === 13, `${childStep.totals.output} out`);
check(
  'a subagent step is drawn as one',
  Array.isArray(childStep.steps) && childStep.steps.some((step) => step.sub === 'ses_st_child'),
  JSON.stringify(childStep.steps?.at(-1)),
);
pushTree({
  id: 'st_usage',
  created: stAt + 1600,
  type: 'session.usage.updated',
  data: {
    sessionID: 'ses_st_child',
    cost: 0.02,
    tokens: { input: 55, output: 50, reasoning: 2, cache: { read: 70, write: 0 } },
  },
});
await new Promise((resolve) => setTimeout(resolve, 400));
const childUsage = await treeGet();
check('a subagent usage event moves the parent total once', childUsage.totals.output === 53, `${childUsage.totals.output} out`);

records.ses_st_late = {
  id: 'ses_st_late',
  parentID: 'ses_st_child',
  cost: 0.001,
  tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
  time: {},
};
pushTree({
  id: 'st_late',
  created: stAt + 2000,
  type: 'session.step.started',
  data: { sessionID: 'ses_st_late', assistantMessageID: 'msg_late', started: stAt + 2000 },
});
await new Promise((resolve) => setTimeout(resolve, 500));
const late = await treeGet();
check('a subagent created between scans places itself', late.subagents?.count === 3, JSON.stringify(late.subagents));
pushTree({
  id: 'st_again',
  created: stAt + 3000,
  type: 'session.step.started',
  data: { sessionID: 'ses_st_child', assistantMessageID: 'msg_again', started: stAt + 3000 },
});
for (let i = 0; i < 4; i += 1) {
  pushTree({
    id: `st_again_${i}`,
    created: stAt + 3100 + i * 80,
    type: 'session.text.delta',
    data: { sessionID: 'ses_st_child', assistantMessageID: 'msg_again', ordinal: 0, delta: 'v'.repeat(40) },
  });
}
await new Promise((resolve) => setTimeout(resolve, 500));
for (let i = 1; i <= 6; i += 1) {
  await fetch(`http://127.0.0.1:${treePort}/state?session=ses_fill_${i}`, {
    headers: { authorization: `Bearer ${token}` },
  });
}
const survived = await treeGet();
check(
  'a tree with a streaming subagent is not evicted',
  survived.subagents?.count === 3 && survived.status === 'streaming',
  `${survived.subagents?.count} subagents, ${survived.status}`,
);
treeService.stop();

service.stop();
{
  const { createService: createGapService } = await import('../service/src/main.js');
  const missingId = 'ses_gap_missing';
  const outputId = 'ses_gap_output';
  const gapStreams = [];
  const gapReads = new Map([[missingId, 0], [outputId, 0]]);
  const gapMessage = (id, missing) => {
    const valid = {
      id: `msg_${id}_history`,
      type: 'assistant',
      time: { created: 1, streamed: 2 },
      tokens: { input: 10, output: 20, reasoning: 0, cache: { read: 0, write: 0 } },
      content: [{ type: 'text', text: 'x'.repeat(200) }],
      model: { id: 'history-model', providerID: 'history-provider' },
    };
    if (!missing) return [valid];
    return [
      valid,
      {
        id: `msg_${id}_missing`,
        type: 'assistant',
        time: {},
        tokens: { input: 1, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        content: [],
      },
    ];
  };
  const gapService = createGapService({
    base: 'http://127.0.0.1:9',
    token,
    port: 0,
    priceBook: null,
    autoRefreshPrices: false,
    dataDir: null,
    fetchImpl: async (url) => {
      const target = new URL(url);
      if (target.pathname === '/api/event') {
        const body = new ReadableStream({
          start(controller) {
            gapStreams.push(controller);
          },
        });
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      if (target.pathname === '/api/session') return Response.json({ data: [] });
      const message = target.pathname.match(/^\/api\/session\/([^/]+)\/message$/);
      if (message) {
        if (target.searchParams.get('type') === 'user') return Response.json({ data: [] });
        const id = decodeURIComponent(message[1]);
        gapReads.set(id, (gapReads.get(id) ?? 0) + 1);
        if (gapReads.get(id) > 1) await new Promise((resolve) => setTimeout(resolve, 250));
        return Response.json({ data: gapMessage(id, id === missingId), cursor: { next: null } });
      }
      const one = target.pathname.match(/^\/api\/session\/([^/]+)$/);
      if (one) {
        const id = decodeURIComponent(one[1]);
        return Response.json({ data: { id, parentID: null, time: {} } });
      }
      return Response.json({ data: [] });
    },
  });
  let gapPort = 0;
  const gapGet = async (id) => {
    const answer = await fetch(`http://127.0.0.1:${gapPort}/state?session=${id}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    return answer.json();
  };
  const gapPush = (id, type, data, at) => {
    const controller = gapStreams.at(-1);
    if (!controller) throw new Error('event stream is not open');
    controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ type, created: at, data: { sessionID: id, ...data } })}\n\n`));
  };
  const gapWait = async (predicate) => {
    const end = Date.now() + 6000;
    while (!(await predicate())) {
      if (Date.now() > end) throw new Error('gap fixture did not become ready');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  const wireOutput = (body) => body.steps.reduce((sum, step) => sum + (step.tokens ?? 0), 0);
  try {
    const gapServer = gapService.start();
    await new Promise((resolve) => gapServer.once('listening', resolve));
    gapPort = gapServer.address().port;
    await gapWait(() => gapStreams.length >= 1);
    const initialMissing = await gapGet(missingId);
    const initialOutput = await gapGet(outputId);
    check(
      'the gap fixture separates missing steps from output mismatches',
      initialMissing.totals.steps > initialMissing.steps.length &&
        initialMissing.totals.output + initialMissing.totals.reasoning === wireOutput(initialMissing) &&
        initialOutput.totals.steps === initialOutput.steps.length &&
        initialOutput.totals.output + initialOutput.totals.reasoning === wireOutput(initialOutput),
      JSON.stringify({ missing: [initialMissing.totals.steps, initialMissing.steps.length], output: [initialOutput.totals.output, wireOutput(initialOutput)] }),
    );
    await new Promise((resolve) => setTimeout(resolve, 5100));
    const gapAt = Date.now();
    for (const id of [missingId, outputId]) {
      gapPush(id, 'session.execution.started', { started: gapAt }, gapAt);
      gapPush(id, 'session.step.started', { assistantMessageID: `msg_${id}_live`, started: gapAt, model: { id: 'live-model', providerID: 'live-provider' } }, gapAt);
      gapPush(id, 'session.text.delta', { assistantMessageID: `msg_${id}_live`, ordinal: 0, delta: 'y'.repeat(200) }, gapAt + 10);
    }
    gapPush(outputId, 'session.usage.updated', { tokens: { input: 10, output: 100, reasoning: 0, cache: { read: 0, write: 0 } } }, gapAt + 20);
    await new Promise((resolve) => setTimeout(resolve, 50));
    gapStreams[0].close();
    await gapWait(() => gapStreams.length >= 2 && gapReads.get(missingId) >= 2 && gapReads.get(outputId) >= 2);
    const reconnectOutput = await gapGet(outputId);
    check(
      'SSE reconnect reconciles watched active collectors in the background',
      reconnectOutput.stream.state === 'open' && reconnectOutput.status === 'streaming' && gapReads.get(missingId) >= 2 && gapReads.get(outputId) >= 2,
      JSON.stringify({ streams: gapStreams.length, reads: [...gapReads] }),
    );
    await gapWait(async () => {
      const missing = await gapGet(missingId);
      const output = await gapGet(outputId);
      return !missing.loading && !output.loading;
    });
    await new Promise((resolve) => setTimeout(resolve, 5100));
    const missingBefore = gapReads.get(missingId);
    const outputBefore = gapReads.get(outputId);
    const stateMissing = await gapGet(missingId);
    const stateOutput = await gapGet(outputId);
    check(
      'state missing-step and output gaps reconcile without blocking and preserve live state',
      stateMissing.loading === true &&
        stateOutput.loading === true &&
        gapReads.get(missingId) === missingBefore + 1 &&
        gapReads.get(outputId) === outputBefore + 1 &&
        stateMissing.totals.steps > stateMissing.steps.length &&
        stateOutput.totals.output + stateOutput.totals.reasoning > wireOutput(stateOutput) &&
        stateOutput.status === 'streaming' &&
        stateOutput.stream.state === 'open',
      JSON.stringify({ missing: [stateMissing.loading, stateMissing.totals.steps, stateMissing.steps.length], output: [stateOutput.loading, stateOutput.status, stateOutput.totals.output, wireOutput(stateOutput)] }),
    );
    await gapWait(async () => !(await gapGet(outputId)).loading);
    const preservedOutput = await gapGet(outputId);
    check(
      'gap reconciliation preserves the active live stream',
      preservedOutput.status === 'streaming' && preservedOutput.stream.state === 'open' && preservedOutput.totals.output === 100,
      JSON.stringify({ status: preservedOutput.status, stream: preservedOutput.stream.state, output: preservedOutput.totals.output }),
    );
  } finally {
    const current = gapStreams.at(-1);
    if (current) {
      try {
        current.close();
      } catch {}
    }
    await gapService.stop();
  }
}
const passed = results.filter((result) => result.ok).length;
console.log(`\n${passed}/${results.length} checks passed`);
process.exit(process.exitCode ?? 0);
