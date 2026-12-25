import path from 'node:path';
import {
  PROJECT_DIR,
  appendTelemetry,
  formatLocalTime,
  loadConfig,
  loadState,
  saveState
} from './state.mjs';
import { evaluatePreInvocation, sampleLastAssistantOutput } from './detector.mjs';

function readStdin() {
  return new Promise((resolve) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      data += chunk;
    });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', () => resolve(data));
  });
}

const REMINDER_SCHEMA_VERSION = 2;

function makeUserOnlyStep(message) {
  // Uses Antigravity's native errorMessage step WITHOUT terminationBehavior:
  // displays directly to the user, sends NOTHING to the model, and never stops execution.
  return {
    errorMessage: {
      userMessage: message
    }
  };
}

function formatFatiguedBanner(state, config) {
  const probe = state.lastProbe || {};
  const details = [];
  if (typeof probe.batteryScore === 'number') {
    details.push(`电量 **${probe.batteryScore}%**`);
  }
  if (typeof probe.pvtLapses === 'number' && probe.pvtLapses > 0) {
    details.push(`失神 ${probe.pvtLapses} 次`);
  }
  if (typeof probe.commissionErrors === 'number' && probe.commissionErrors > 0) {
    details.push(`红叉误触 ${probe.commissionErrors} 次`);
  }
  if (typeof probe.rtSlowingRatio === 'number' && probe.rtSlowingRatio >= 0.1) {
    details.push(`反应变慢 ${Math.round(probe.rtSlowingRatio * 100)}%`);
  }
  const timeStr = probe.ts ? ` · 测于 ${formatLocalTime(probe.ts)}` : '';
  const detailText = details.length > 0 ? `（${details.join(' · ')}${timeStr}）` : '';
  const restMin = config.detection.restResetMinutes;
  const recheckPath = path.join(PROJECT_DIR, '快速疲劳复测.cmd');

  return `🛑 认知疲劳已确凿${detailText}：建议先离开屏幕休息 ${restMin} 分钟，暂停关键学术判断与批准。停手满 ${restMin} 分钟将自动解除提示，或休息后双击 ${recheckPath} 复测解除。`;
}

function formatSuspectedBanner(decision) {
  const reasonText =
    decision.reasons && decision.reasons.length > 0
      ? decision.reasons.join('；')
      : '检测到交互节奏出现疲劳特征';
  const recheckPath = path.join(PROJECT_DIR, '快速疲劳复测.cmd');

  return `⚠️ 疑似认知状态下降：${reasonText}。建议花 45 秒双击 ${recheckPath} 做一次 PVT + Go/No-Go 客观检验。`;
}

function formatBorderlineBanner(state) {
  const probe = state.lastProbe || {};
  const battery = typeof probe.batteryScore === 'number' ? `（电量 ${probe.batteryScore}%）` : '';
  const recheckPath = path.join(PROJECT_DIR, '快速疲劳复测.cmd');

  return `🟡 轻度认知波动${battery}：尚未达到确凿疲劳红线，但建议放慢审批节奏、重要结论多看一眼。随时可双击 ${recheckPath} 复测。`;
}

function formatBaselineReminderBanner() {
  const baselinePath = path.join(PROJECT_DIR, '开工基线测试.cmd');
  return `🧭 今日认知基线尚未校准：建议开工前花 60 秒双击 ${baselinePath} 完成 PVT + Go/No-Go 基线测试，后续疲劳判定会更精准。`;
}

function handleSessionStart(payload, config, state, nowMs) {
  // Auto-clear FATIGUED if user already rested >= restResetMinutes before opening new session
  const lastRefTs = Math.max(state.session.lastActivityTs || 0, state.session.lastStopTs || 0);
  if (
    state.status === 'FATIGUED' &&
    lastRefTs > 0 &&
    nowMs - lastRefTs >= config.detection.restResetMinutes * 60000
  ) {
    state.status = 'UNKNOWN';
    state.fatiguedSinceTs = 0;
    saveState(state);
  }
  // Keep SessionStart silent; deliver all inline user notices on PreInvocation (inv=0)
  // so they work reliably for both new sessions and resumed conversations on a new day.
  return {};
}

function handleStop(payload, state, nowMs) {
  const { assistantChars, toolSteps } = sampleLastAssistantOutput(payload.transcriptPath);
  const convId = String(payload.conversationId || '');
  state.session.lastStopTs = nowMs;
  state.session.lastActivityTs = nowMs;
  state.session.lastStopConversationId = convId;
  state.session.lastAssistantChars = assistantChars;
  state.session.lastStopStepCount = toolSteps;
  if (convId) {
    if (!state.session.stopsByConversation || typeof state.session.stopsByConversation !== 'object') {
      state.session.stopsByConversation = {};
    }
    const keys = Object.keys(state.session.stopsByConversation);
    if (keys.length > 30) {
      // Keep only recent entries
      const oldest = keys.sort(
        (a, b) => (state.session.stopsByConversation[a]?.ts || 0) - (state.session.stopsByConversation[b]?.ts || 0)
      )[0];
      delete state.session.stopsByConversation[oldest];
    }
    state.session.stopsByConversation[convId] = {
      ts: nowMs,
      assistantChars,
      toolSteps
    };
  }
  saveState(state);
  // Pure sidecar: NEVER force continuation
  return {};
}

function handlePreInvocation(payload, config, state, nowMs) {
  // Strictly debounce: only evaluate once per user turn (invocationNum === 0)
  const invNum = Number(payload.invocationNum ?? 0);
  if (invNum !== 0) {
    return {};
  }

  const { telemetry, decision } = evaluatePreInvocation(state, config, payload, nowMs);
  const conversationId = String(payload.conversationId || 'default');

  let showBaselineReminder = false;
  const remindedEntry = state.baselineRemindedSessions[conversationId];
  const alreadyReminded =
    remindedEntry &&
    typeof remindedEntry === 'object' &&
    remindedEntry.v === REMINDER_SCHEMA_VERSION;
  if (
    !decision.showFatiguedNotice &&
    !decision.triggeredSuspected &&
    !state.baseline &&
    !alreadyReminded
  ) {
    const keys = Object.keys(state.baselineRemindedSessions);
    if (keys.length > 50) {
      state.baselineRemindedSessions = {};
    }
    state.baselineRemindedSessions[conversationId] = {
      ts: nowMs,
      v: REMINDER_SCHEMA_VERSION
    };
    showBaselineReminder = true;
  }

  saveState(state);
  appendTelemetry(telemetry);

  if (decision.showFatiguedNotice) {
    return {
      injectSteps: [makeUserOnlyStep(formatFatiguedBanner(state, config))]
    };
  }

  if (decision.triggeredSuspected) {
    return {
      injectSteps: [makeUserOnlyStep(formatSuspectedBanner(decision))]
    };
  }

  if (decision.showBorderlineNotice) {
    return {
      injectSteps: [makeUserOnlyStep(formatBorderlineBanner(state))]
    };
  }

  if (showBaselineReminder) {
    return {
      injectSteps: [makeUserOnlyStep(formatBaselineReminderBanner())]
    };
  }

  return {};
}

async function main() {
  try {
    const raw = await readStdin();
    if (!raw || !raw.trim()) {
      process.stdout.write('{}');
      return;
    }

    const payload = JSON.parse(raw);
    const nowMs = Date.now();
    const config = loadConfig();
    const state = loadState(nowMs);
    const eventName = String(payload.hookEventName || '');

    let output = {};
    if (eventName === 'SessionStart') {
      output = handleSessionStart(payload, config, state, nowMs);
    } else if (eventName === 'Stop') {
      output = handleStop(payload, state, nowMs);
    } else if (eventName === 'PreInvocation') {
      output = handlePreInvocation(payload, config, state, nowMs);
    }

    process.stdout.write(JSON.stringify(output));
  } catch {
    // Strictly fail-open: never block or disturb the agent
    process.stdout.write('{}');
  }
}

main();
