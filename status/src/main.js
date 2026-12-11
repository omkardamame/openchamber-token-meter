import { HostRequestError, connectHost } from '@openchamber/sdk';
import { applyHostReady, mountBanner } from '@openchamber/sdk/ui';
import { seconds } from '../../shared/summary.js';
import { compress, createCurveMotion, drawDue, easeToward, nextScale, seriesPoints, smoothPath } from '../../shared/chart.js';
import { dotState, mountCells, paintCells } from '../../shared/cells.js';
import { el } from '../../shared/dom.js';
import { speedTier } from '../../shared/speed-color.js';

const host = connectHost();
const root = document.querySelector('#root');
if (!root) throw new Error('Missing #root');

const POLL_MS = 500;
const IDLE_DRAW_MS = 200;

let sessionId = null;
let timer = null;
let inflight = false;
let mounted = false;
let notice = null;
let banner = null;
let ui = null;
let current = null;
let cellNodes = new Map();
let failures = 0;
let pollGeneration = 0;
let lastHeight = 0;
let receivedAt = 0;
let sparkScale = 1;
let lastIdleDrawAt = -Infinity;
let sparkDrawAt = null;
let sparkNodes = null;
const animateCurve = createCurveMotion();
let lastStepsSeq = -1;
let targetTps = 0;
let shownTps = 0;
let lastRounded = -1;
let streamingNow = false;
let lastTier = '';

const REDUCED_MOTION =
  typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

function animateSpeed(dt) {
  if (!ui) return;
  shownTps = REDUCED_MOTION ? targetTps : easeToward(shownTps, targetTps, dt);
  const rounded = Math.round(shownTps);
  if (rounded !== lastRounded) {
    lastRounded = rounded;
    ui.tps.textContent = String(rounded);
  }
  paintTier();
}

function paintTier() {
  const tier = ui && streamingNow && lastRounded >= 0 ? speedTier(lastRounded) : '';
  if (tier === lastTier) return;
  lastTier = tier;
  if (tier) ui.tps.dataset.tier = tier;
  else delete ui.tps.dataset.tier;
}

function projectedNow(data) {
  return (data.generatedAt || Date.now()) + Math.min(1500, performance.now() - receivedAt);
}

function fitHeight() {
  const content = ui?.app ? ui.app.scrollHeight : 0;
  const noticeHeight = notice ? notice.scrollHeight : 0;
  const measured = Math.ceil(content + noticeHeight) + 6;
  const next = Math.min(320, Math.max(24, measured));
  if (next === lastHeight) return;
  lastHeight = next;
  void host.setHeight(next).catch((error) => {
    if (lastHeight === next) lastHeight = 0;
    console.warn('token meter: setHeight was refused', error);
  });
}

function build() {
  notice = el('div', 'notice');
  root.append(notice);
  const app = el('div', 'mini');
  app.innerHTML = `
    <div class="line">
      <span class="dot"></span>
      <div class="speed">
        <span class="speed-value" title="the session and every streaming subagent, added together"><b class="tps">0</b><span class="unit">t/s</span></span>
        <span class="last"><span class="last-rate"></span><span class="last-rest"></span></span>
      </div>
      <svg class="spark" data-chart="spark" height="30" aria-hidden="true"></svg>
    </div>
    <div class="grid totals-grid"></div>
  `;
  root.append(app);
  return {
    app,
    dot: app.querySelector('.dot'),
    tps: app.querySelector('.tps'),
    lastRate: app.querySelector('.last-rate'),
    lastRest: app.querySelector('.last-rest'),
    spark: app.querySelector('[data-chart="spark"]'),
    grid: app.querySelector('.grid'),
  };
}

function drawSpark(data) {
  const svg = ui.spark;
  const width = Math.max(60, svg.clientWidth || 120);
  const height = 30;
  svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
  if (!sparkNodes) {
    svg.innerHTML = `<defs><linearGradient id="tm-spark-fill" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="var(--oc-primary)" stop-opacity="0.4" /><stop offset="100%" stop-color="var(--oc-primary)" stop-opacity="0" /></linearGradient></defs>` +
      `<line data-role="spark-baseline" x1="0" y1="29" y2="29" stroke="var(--oc-primary)" stroke-width="1.2" opacity="0.4" />` +
      `<path data-role="spark-fill" fill="url(#tm-spark-fill)" />` +
      `<path data-role="spark-line" fill="none" stroke="var(--oc-primary)" stroke-width="1.3" stroke-linejoin="round" />`;
    sparkNodes = {
      baseline: svg.querySelector('[data-role="spark-baseline"]'),
      fill: svg.querySelector('[data-role="spark-fill"]'),
      line: svg.querySelector('[data-role="spark-line"]'),
    };
  }
  const series = Array.isArray(data.points) ? data.points : [];
  const now = projectedNow(data);
  const from = now - 60_000;
  const visible = series.filter((point) => point.t >= from && point.t <= now);
  const ranked = visible.map((point) => point.v).sort((a, b) => a - b);
  const typical = ranked.length ? ranked[Math.min(ranked.length - 1, Math.floor(ranked.length * 0.92))] : 0;
  const at = performance.now();
  const dt = sparkDrawAt === null ? 100 : Math.min(200, Math.max(0, at - sparkDrawAt));
  sparkDrawAt = at;
  sparkScale = nextScale(sparkScale, [typical * 1.15, 1], dt);
  const max = Math.max(sparkScale, 1);
  let smoothed = 0;
  const plotted = animateCurve(visible.map((point, index) => {
    smoothed = index === 0 ? point.v : smoothed + (point.v - smoothed) * 0.3;
    return { t: point.t, v: compress(smoothed, max) };
  }), at, REDUCED_MOTION);
  if (visible.length < 2) {
    sparkNodes.baseline.setAttribute('x2', width);
    sparkNodes.baseline.setAttribute('visibility', 'visible');
    sparkNodes.line.removeAttribute('d');
    sparkNodes.fill.removeAttribute('d');
    return;
  }
  sparkNodes.baseline.setAttribute('visibility', 'hidden');
  const points = plotted.map((point) => {
    return {
      x: ((point.t - from) / 60_000) * width,
      y: height - 1 - point.v * (height - 3),
    };
  });
  const line = smoothPath(points);
  const first = points[0];
  const last = points[points.length - 1];
  sparkNodes.fill.setAttribute('d', `${line} L ${last.x.toFixed(1)},${height} L ${first.x.toFixed(1)},${height} Z`);
  sparkNodes.line.setAttribute('d', line);
}

function clearNotice() {
  banner?.dispose();
  banner = null;
  if (notice) notice.textContent = '';
}

function render(data) {
  if (data.ok === false) {
    if (!banner) {
      banner = mountBanner(notice, {
        tone: 'warning',
        title: 'Token meter is not reading OpenCode',
        body: data.error || 'Allow the extension in Settings → Extensions.',
      });
    }
    fitHeight();
    requestAnimationFrame(fitHeight);
    return;
  }
  clearNotice();
  paintCells(cellNodes, data);
  const streaming = data.status === 'streaming';
  ui.dot.dataset.state = dotState(data.status);
  const quiet = (data.live?.charsPerSecond ?? 0) < 5;
  targetTps = streaming ? (data.live?.tps ?? 0) : 0;
  if (lastRounded === -1) {
    shownTps = targetTps;
    lastRounded = Math.round(shownTps);
    ui.tps.textContent = String(lastRounded);
  }
  const quietRate = streaming && quiet;
  streamingNow = streaming && !quiet;
  ui.tps.classList.toggle('quiet', quietRate);
  paintTier();
  const lastStep = data.live?.lastStep;
  const lastSub = lastStep?.sub ? ' · sub' : '';
  if (data.status === 'tool') {
    ui.lastRate.textContent = '';
    delete ui.lastRate.dataset.tier;
    ui.lastRest.textContent = data.live?.subagent ? 'subagent tool' : 'running a tool';
  } else if (lastStep?.tps) {
    ui.lastRate.textContent = `last ${Math.round(lastStep.tps)} t/s`;
    ui.lastRate.dataset.tier = speedTier(Math.round(lastStep.tps));
    ui.lastRest.textContent = lastSub;
  } else {
    ui.lastRate.textContent = '';
    delete ui.lastRate.dataset.tier;
    ui.lastRest.textContent = lastStep ? `last step ${seconds(lastStep.ms)} · too short to rate${lastSub}` : 'no finished step yet';
  }

  drawSpark(data);
  fitHeight();
}

async function poll() {
  if (!sessionId || inflight || document.hidden) return;
  const asked = sessionId;
  inflight = true;
  try {
    const result = await host.serviceRequest({
      method: 'GET',
      path: '/state',
      query: { session: asked, steps: String(lastStepsSeq), surface: 'status' },
    });
    if (asked !== sessionId) return;
    const data = JSON.parse(result.body);
    if (typeof data.stepsSeq === 'number') lastStepsSeq = data.stepsSeq;
    data.points = seriesPoints(data);
    current = data;
    receivedAt = performance.now();
    failures = 0;
    render(data);
  } catch (error) {
    if (asked !== sessionId) return;
    failures += 1;
    const code = error instanceof HostRequestError ? error.code : '';
    if (!banner) {
      banner = mountBanner(notice, {
        tone: 'warning',
        title: 'Token meter is not running',
        body:
          code === 'SERVICE_FAILED'
            ? `The local service stopped: ${error instanceof Error ? error.message : String(error)}`
            : 'Open Settings → Extensions → Token Meter and allow the local service.',
      });
      fitHeight();
      requestAnimationFrame(fitHeight);
    }
  } finally {
    inflight = false;
  }
}

function stopPolling() {
  pollGeneration += 1;
  if (timer) clearTimeout(timer);
  timer = null;
}

function startPolling() {
  stopPolling();
  if (!sessionId) return;
  const generation = pollGeneration;
  const loop = async () => {
    if (generation !== pollGeneration) return;
    await poll();
    if (generation !== pollGeneration || !sessionId) return;
    const delay = failures > 0 ? Math.min(5_000, POLL_MS * 2 ** Math.min(4, failures)) : POLL_MS;
    timer = setTimeout(() => void loop(), delay);
  };
  void loop();
}

host.onReady((ctx) => {
  applyHostReady(ctx, document.documentElement);
  if (!mounted) {
    mounted = true;
    ui = build();
    cellNodes = mountCells(ui.grid);
    const observer = new ResizeObserver(() => {
      if (current) drawSpark(current);
    });
    observer.observe(ui.spark);
    let lastFrame = 0;
    const paint = (stamp) => {
      requestAnimationFrame(paint);
      const dt = lastFrame ? Math.min(200, stamp - lastFrame) : 16;
      lastFrame = stamp;
      if (!document.hidden) {
        animateSpeed(dt);
        const at = performance.now();
        if (current && !REDUCED_MOTION && drawDue(streamingNow, lastIdleDrawAt, at, IDLE_DRAW_MS)) {
          lastIdleDrawAt = at;
          drawSpark(current);
        }
      }
    };
    requestAnimationFrame(paint);
    fitHeight();
  }
  const nextSession = ctx.session?.id ?? null;
  if (nextSession === sessionId) return;
  targetTps = 0;
  shownTps = 0;
  lastRounded = 0;
  streamingNow = false;
  lastTier = '';
  sparkScale = 1;
  sparkDrawAt = null;
  ui.tps.textContent = '0';
  delete ui.tps.dataset.tier;
  ui.lastRate.textContent = '';
  ui.lastRest.textContent = 'no finished step yet';
  delete ui.lastRate.dataset.tier;
  ui.dot.dataset.state = dotState('idle');
  lastStepsSeq = -1;
  sessionId = nextSession;
  current = null;
  clearNotice();
  paintCells(cellNodes, {});
  drawSpark({ points: [] });
  fitHeight();
  if (!sessionId) {
    stopPolling();
    ui.app.style.display = 'none';
    if (!banner) notice.replaceChildren(el('span', 'empty-note', 'Open a chat to read its usage.'));
    fitHeight();
    return;
  }
  ui.app.style.display = '';
  startPolling();
});

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) void poll();
});
