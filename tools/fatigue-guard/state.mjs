import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const PROJECT_DIR = __dirname;

export function getDataDir() {
  if (process.env.FATIGUE_GUARD_DIR) {
    return path.resolve(process.env.FATIGUE_GUARD_DIR);
  }
  return path.join(os.homedir(), '.fatigue-guard');
}

export function getLocalDateKey(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function formatLocalTime(tsMs) {
  const date = new Date(tsMs);
  const h = String(date.getHours()).padStart(2, '0');
  const m = String(date.getMinutes()).padStart(2, '0');
  return `${h}:${m}`;
}

export function makeId(prefix) {
  return `${prefix}_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
}

function deepMerge(base, override) {
  if (!override || typeof override !== 'object' || Array.isArray(override)) {
    return base;
  }
  const result = { ...base };
  for (const [k, v] of Object.entries(override)) {
    if (
      v &&
      typeof v === 'object' &&
      !Array.isArray(v) &&
      base[k] &&
      typeof base[k] === 'object' &&
      !Array.isArray(base[k])
    ) {
      result[k] = deepMerge(base[k], v);
    } else {
      result[k] = v;
    }
  }
  return result;
}

export function loadConfig() {
  const defaultPath = path.join(PROJECT_DIR, 'config.json');
  const baseConfig = JSON.parse(fs.readFileSync(defaultPath, 'utf8'));
  const userOverridePath = path.join(getDataDir(), 'config.json');
  if (fs.existsSync(userOverridePath)) {
    try {
      const userConfig = JSON.parse(fs.readFileSync(userOverridePath, 'utf8'));
      return deepMerge(baseConfig, userConfig);
    } catch {
      return baseConfig;
    }
  }
  return baseConfig;
}

export function ensureDataDir() {
  const dir = getDataDir();
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function createInitialState(dateKey = getLocalDateKey()) {
  return {
    version: 2,
    dateKey,
    baseline: null,
    status: 'UNKNOWN', // UNKNOWN | FRESH | BORDERLINE | FATIGUED
    lastProbe: null,
    fatiguedSinceTs: 0,
    freshGraceUntilTs: 0,
    lastSuspectedAlertTs: 0,
    activeAlertId: '',
    activeAlertTs: 0,
    borderlineNoticePending: false,
    session: {
      stretchStartTs: 0,
      lastActivityTs: 0,
      lastStopTs: 0,
      lastStopConversationId: '',
      lastAssistantChars: 0,
      lastStopStepCount: 0,
      stopsByConversation: {},
      turnsInStretch: 0,
      riskScore: 0,
      consecutiveRubberStamps: 0,
      earlyPromptLengths: [],
      recentPromptLengths: [],
      lastReasons: []
    },
    baselineRemindedSessions: {}
  };
}

export function getStatePath() {
  return path.join(getDataDir(), 'state.json');
}

export function getTelemetryPath() {
  return path.join(getDataDir(), 'telemetry.jsonl');
}

export function getLockPath() {
  return path.join(getDataDir(), 'probe.lock');
}

export function loadState(nowMs = Date.now()) {
  ensureDataDir();
  const today = getLocalDateKey(new Date(nowMs));
  const statePath = getStatePath();

  if (!fs.existsSync(statePath)) {
    return createInitialState(today);
  }

  try {
    const raw = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    if (raw.dateKey !== today) {
      return createInitialState(today);
    }
    const fresh = createInitialState(today);
    return {
      ...fresh,
      ...raw,
      session: {
        ...fresh.session,
        ...(raw.session || {})
      },
      baselineRemindedSessions: raw.baselineRemindedSessions || {}
    };
  } catch {
    return createInitialState(today);
  }
}

export function saveState(state) {
  ensureDataDir();
  const statePath = getStatePath();
  const tmpPath = `${statePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2), 'utf8');
  fs.renameSync(tmpPath, statePath);
}

export function appendTelemetry(record) {
  try {
    ensureDataDir();
    const line =
      JSON.stringify({
        ts: Date.now(),
        dateKey: getLocalDateKey(),
        ...record
      }) + '\n';
    fs.appendFileSync(getTelemetryPath(), line, 'utf8');
  } catch {
    // Non-fatal: never disturb hook execution
  }
}

export function isProcessAlive(pid) {
  if (!pid || typeof pid !== 'number') return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

export function readActiveProbeLock() {
  const lockPath = getLockPath();
  if (!fs.existsSync(lockPath)) return null;
  try {
    const data = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    if (data && isProcessAlive(data.pid)) {
      return data;
    }
    fs.rmSync(lockPath, { force: true });
    return null;
  } catch {
    try {
      fs.rmSync(lockPath, { force: true });
    } catch {
      // ignore
    }
    return null;
  }
}
