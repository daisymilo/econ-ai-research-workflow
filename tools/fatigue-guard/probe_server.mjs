import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {
  PROJECT_DIR,
  appendTelemetry,
  ensureDataDir,
  getLockPath,
  loadConfig,
  loadState,
  makeId,
  readActiveProbeLock,
  saveState
} from './state.mjs';
import { scoreProbeResult } from './detector.mjs';

function parseArgs(argv) {
  const args = { mode: 'check', openBrowser: true, port: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--mode' && argv[i + 1]) {
      args.mode = argv[++i] === 'baseline' ? 'baseline' : 'check';
    } else if (a === 'baseline' || a === 'check') {
      args.mode = a;
    } else if (a === '--no-open') {
      args.openBrowser = false;
    } else if (a === '--port' && argv[i + 1]) {
      args.port = Number(argv[++i]);
    }
  }
  return args;
}

function findAppBrowser() {
  const candidates = [
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe')
  ];
  return candidates.find((p) => p && fs.existsSync(p)) || null;
}

function openProbeWindow(url) {
  const browserPath = findAppBrowser();
  if (browserPath) {
    const child = spawn(browserPath, [`--app=${url}`, '--window-size=700,600'], {
      detached: true,
      stdio: 'ignore',
      windowsHide: false
    });
    child.unref();
    return;
  }
  // Fallback to default Windows browser
  const child = spawn('cmd.exe', ['/c', 'start', '', url], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true
  });
  child.unref();
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1024 * 1024) {
        reject(new Error('Body too large'));
      }
    });
    req.on('end', () => resolve(raw));
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, obj) {
  const payload = JSON.stringify(obj);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(payload);
}

export function processProbeSubmission(body, nowMs = Date.now()) {
  const config = loadConfig();
  const state = loadState(nowMs);
  const mode = body.mode === 'baseline' ? 'baseline' : 'check';

  const scored = scoreProbeResult(body, state.baseline, config);
  const probeId = makeId('probe');

  // Determine attribution automatically (after_alert vs manual vs baseline)
  let triggerSource = 'manual';
  let linkedAlertId = null;
  let delayAfterAlertSec = null;

  if (mode === 'baseline') {
    triggerSource = 'baseline';
  } else if (
    state.activeAlertId &&
    state.activeAlertTs > 0 &&
    nowMs - state.activeAlertTs <= config.detection.alertLinkWindowMinutes * 60000
  ) {
    triggerSource = 'after_alert';
    linkedAlertId = state.activeAlertId;
    delayAfterAlertSec = Math.round((nowMs - state.activeAlertTs) / 1000);
  }

  const snapshotRiskScore = state.session.riskScore || 0;
  const snapshotStretchMinutes = state.session.stretchStartTs
    ? Math.round(((nowMs - state.session.stretchStartTs) / 60000) * 10) / 10
    : 0;

  if (mode === 'baseline') {
    state.baseline = {
      ts: nowMs,
      probeId,
      pvtMedianMs: scored.pvtMedianMs,
      pvtMeanMs: scored.pvtMeanMs,
      pvtLapses: scored.pvtLapses,
      commissionErrors: scored.commissionErrors,
      goMedianMs: scored.goMedianMs
    };
    state.status = 'FRESH';
    state.fatiguedSinceTs = 0;
    state.borderlineNoticePending = false;
    state.freshGraceUntilTs = nowMs + config.detection.freshGraceMinutes * 60000;
    state.session.riskScore = 0;
    state.session.consecutiveRubberStamps = 0;
  } else {
    // Both after_alert and manual checks update Hook state identically
    state.activeAlertId = '';
    state.activeAlertTs = 0;
    state.session.riskScore = 0;
    state.session.consecutiveRubberStamps = 0;

    state.lastProbe = {
      ts: nowMs,
      probeId,
      mode,
      triggerSource,
      ...scored
    };

    if (scored.verdict === 'FATIGUED') {
      state.status = 'FATIGUED';
      state.fatiguedSinceTs = nowMs;
      state.freshGraceUntilTs = 0;
      state.borderlineNoticePending = false;
    } else if (scored.verdict === 'BORDERLINE') {
      state.status = 'BORDERLINE';
      state.fatiguedSinceTs = 0;
      state.freshGraceUntilTs =
        nowMs + Math.round(config.detection.freshGraceMinutes * 0.5) * 60000;
      state.borderlineNoticePending = true;
    } else {
      state.status = 'FRESH';
      state.fatiguedSinceTs = 0;
      state.freshGraceUntilTs = nowMs + config.detection.freshGraceMinutes * 60000;
      state.borderlineNoticePending = false;
    }
  }

  state.session.lastActivityTs = nowMs;
  saveState(state);

  appendTelemetry({
    event: 'probe',
    probeId,
    mode,
    triggerSource,
    linkedAlertId,
    delayAfterAlertSec,
    snapshotRiskScore,
    snapshotStretchMinutes,
    pvtRtsMs: Array.isArray(body.pvtRtsMs) ? body.pvtRtsMs : [],
    pvtFalseStarts: Number(body.pvtFalseStarts || 0),
    goNoGoTrials: Array.isArray(body.goNoGoTrials) ? body.goNoGoTrials : [],
    ...scored
  });

  return {
    ok: true,
    probeId,
    mode,
    triggerSource,
    linkedAlertId,
    scored,
    restResetMinutes: config.detection.restResetMinutes
  };
}

function startServer() {
  const args = parseArgs(process.argv.slice(2));
  const config = loadConfig();

  // Reuse an already-running probe server if present
  const existingLock = readActiveProbeLock();
  if (existingLock && existingLock.port && args.openBrowser) {
    openProbeWindow(`http://127.0.0.1:${existingLock.port}/?mode=${args.mode}`);
    return;
  }

  const htmlPath = path.join(PROJECT_DIR, 'probe.html');
  let idleTimer = null;
  let closeTimer = null;

  const cleanupLock = () => {
    try {
      const lockPath = getLockPath();
      if (fs.existsSync(lockPath)) {
        const current = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
        if (current.pid === process.pid) {
          fs.rmSync(lockPath, { force: true });
        }
      }
    } catch {
      // ignore
    }
  };

  const resetIdleTimer = (server) => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      cleanupLock();
      server.close(() => process.exit(0));
    }, 20 * 60 * 1000);
  };

  const server = http.createServer(async (req, res) => {
    resetIdleTimer(server);
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');

    if (req.method === 'GET' && reqUrl.pathname === '/') {
      const html = fs.readFileSync(htmlPath, 'utf8');
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store'
      });
      res.end(html);
      return;
    }

    if (req.method === 'GET' && reqUrl.pathname === '/api/init') {
      const cfg = loadConfig();
      const st = loadState();
      sendJson(res, 200, {
        mode: reqUrl.searchParams.get('mode') === 'baseline' ? 'baseline' : 'check',
        config: cfg.probe,
        baseline: st.baseline,
        status: st.status,
        lastProbe: st.lastProbe
      });
      return;
    }

    if (req.method === 'POST' && reqUrl.pathname === '/api/result') {
      try {
        const raw = await readBody(req);
        const body = JSON.parse(raw);
        const result = processProbeSubmission(body);
        sendJson(res, 200, result);
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message });
      }
      return;
    }

    if (req.method === 'POST' && reqUrl.pathname === '/api/feedback') {
      try {
        const raw = await readBody(req);
        const body = JSON.parse(raw);
        if (body.probeId && (body.selfLabel === 'tired' || body.selfLabel === 'fresh')) {
          appendTelemetry({
            event: 'probe_feedback',
            probeId: String(body.probeId),
            selfLabel: body.selfLabel
          });
        }
        sendJson(res, 200, { ok: true });
      } catch {
        sendJson(res, 400, { ok: false });
      }
      return;
    }

    if (req.method === 'POST' && reqUrl.pathname === '/api/close') {
      sendJson(res, 200, { ok: true });
      if (closeTimer) clearTimeout(closeTimer);
      closeTimer = setTimeout(() => {
        cleanupLock();
        server.close(() => process.exit(0));
      }, 1200);
      return;
    }

    res.writeHead(404);
    res.end('Not Found');
  });

  const desiredPort = args.port ?? config.probePort ?? 17823;

  const onListening = () => {
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : desiredPort;
    ensureDataDir();
    fs.writeFileSync(
      getLockPath(),
      JSON.stringify({ pid: process.pid, port, ts: Date.now() }),
      'utf8'
    );
    resetIdleTimer(server);

    const url = `http://127.0.0.1:${port}/?mode=${args.mode}`;
    console.log(`PROBE_READY ${url}`);
    if (args.openBrowser) {
      openProbeWindow(url);
    }
  };

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE' && desiredPort !== 0) {
      server.listen(0, '127.0.0.1', onListening);
    } else {
      console.error(err);
      process.exit(1);
    }
  });

  process.on('SIGINT', () => {
    cleanupLock();
    process.exit(0);
  });
  process.on('SIGTERM', () => {
    cleanupLock();
    process.exit(0);
  });

  server.listen(desiredPort, '127.0.0.1', onListening);
}

// Only start HTTP server when executed directly (allows unit tests to import processProbeSubmission)
const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(PROJECT_DIR, 'probe_server.mjs');
if (isDirectRun) {
  startServer();
}
