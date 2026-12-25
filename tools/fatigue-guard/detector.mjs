import fs from 'node:fs';
import { makeId } from './state.mjs';

export function median(values) {
  if (!values || values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[mid - 1] + sorted[mid]) / 2
    : sorted[mid];
}

export function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

/**
 * Reads only the tail of transcript.jsonl (up to 48 KB) to estimate the
 * assistant's output length and tool-step count for the most recent turn.
 * Fails silently to { assistantChars: 0, toolSteps: 0 } if unavailable.
 */
export function sampleLastAssistantOutput(transcriptPath) {
  if (!transcriptPath || typeof transcriptPath !== 'string') {
    return { assistantChars: 0, toolSteps: 0 };
  }
  try {
    if (!fs.existsSync(transcriptPath)) {
      return { assistantChars: 0, toolSteps: 0 };
    }
    const stat = fs.statSync(transcriptPath);
    const maxBytes = 49152;
    const readSize = Math.min(stat.size, maxBytes);
    if (readSize <= 0) {
      return { assistantChars: 0, toolSteps: 0 };
    }

    const fd = fs.openSync(transcriptPath, 'r');
    const buf = Buffer.alloc(readSize);
    try {
      fs.readSync(fd, buf, 0, readSize, stat.size - readSize);
    } finally {
      fs.closeSync(fd);
    }

    const text = buf.toString('utf8');
    const rawLines = text.split(/\r?\n/);
    // Drop first line if we started mid-file to avoid partial JSON
    const lines = stat.size > maxBytes ? rawLines.slice(1) : rawLines;

    let assistantChars = 0;
    let toolSteps = 0;

    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }

      const typeStr = String(obj.type || obj.stepType || obj.role || '').toLowerCase();
      // Stop walking backwards once we hit the user's message that started this turn
      if (
        typeStr.includes('user_input') ||
        typeStr === 'user' ||
        obj.userInput ||
        obj.userMessage
      ) {
        break;
      }

      if (Array.isArray(obj.tool_calls) && obj.tool_calls.length > 0) {
        toolSteps += obj.tool_calls.length;
      } else if (typeStr.includes('tool') || obj.toolCall || obj.functionCall) {
        toolSteps += 1;
      }

      // Skip raw tool-output records (type === "GENERIC") so we only measure visible assistant replies
      if (typeStr === 'generic' || typeStr === 'system_message') {
        continue;
      }

      // Extract visible assistant text length without storing any raw content
      const candidates = [
        obj.text,
        obj.response,
        obj.modifiedResponse,
        obj.message,
        obj.content,
        obj.plannerResponse?.modifiedResponse,
        obj.plannerResponse?.response,
        obj.notifyUser?.message,
        obj.assistantMessage?.text
      ];

      for (const c of candidates) {
        if (typeof c === 'string' && c.length > 0) {
          assistantChars += c.length;
          break;
        }
      }
    }

    return { assistantChars, toolSteps };
  } catch {
    return { assistantChars: 0, toolSteps: 0 };
  }
}

function normalizeForRubberStamp(text) {
  return String(text || '')
    .trim()
    .toLowerCase()
    .replace(/^[，,。.!！?？~～\s]+|[，,。.!！?？~～\s]+$/g, '');
}

export function isRubberStampText(text, words) {
  const norm = normalizeForRubberStamp(text);
  if (!norm) return false;
  return words.includes(norm);
}

/**
 * Evaluates cognitive fatigue risk on a new user turn (PreInvocation, invocationNum === 0).
 * Mutates `state` in place and returns { telemetry, decision }.
 */
export function evaluatePreInvocation(state, config, payload, nowMs = Date.now()) {
  const det = config.detection;
  const session = state.session;
  const conversationId = String(payload.conversationId || '');
  const rawInput = String(payload.lastUserInput || '').trim();

  // Compute inactivity gap since last recorded activity
  const lastRefTs = Math.max(session.lastActivityTs || 0, session.lastStopTs || 0);
  const idleSec = lastRefTs > 0 ? Math.max(0, (nowMs - lastRefTs) / 1000) : null;

  let restRecovered = false;
  if (idleSec !== null && idleSec >= det.restResetMinutes * 60) {
    // User took a genuine >= 15 min break: reset stretch and clear confirmed fatigue
    session.stretchStartTs = nowMs;
    session.turnsInStretch = 0;
    session.riskScore = 0;
    session.consecutiveRubberStamps = 0;
    session.earlyPromptLengths = [];
    session.recentPromptLengths = [];
    session.lastReasons = [];
    if (state.status === 'FATIGUED') {
      state.status = 'UNKNOWN';
      state.fatiguedSinceTs = 0;
      restRecovered = true;
    }
  } else if (idleSec !== null && idleSec >= det.breakGapMinutes * 60) {
    // Mini-break (>= 8 min): reset stretch timer and decay score, but keep FATIGUED until full rest
    session.stretchStartTs = nowMs;
    session.turnsInStretch = 0;
    session.riskScore = Math.max(0, session.riskScore - 30);
    session.consecutiveRubberStamps = 0;
  }

  if (!session.stretchStartTs) {
    session.stretchStartTs = nowMs;
  }

  // Think latency: look up per-conversation stop snapshot first so multi-tab work never collides
  let thinkSec = null;
  let lastAssistantChars = 0;
  let lastToolSteps = 0;
  const stopsMap = session.stopsByConversation || {};
  const convStop = conversationId && stopsMap[conversationId] ? stopsMap[conversationId] : null;
  const stopTs = convStop ? convStop.ts : (
    session.lastStopTs > 0 && (!session.lastStopConversationId || session.lastStopConversationId === conversationId)
      ? session.lastStopTs
      : 0
  );
  if (stopTs > 0) {
    const delta = (nowMs - stopTs) / 1000;
    if (delta >= 0 && delta < det.restResetMinutes * 60) {
      thinkSec = Math.round(delta * 10) / 10;
      lastAssistantChars = convStop ? (convStop.assistantChars || 0) : (session.lastAssistantChars || 0);
      lastToolSteps = convStop ? (convStop.toolSteps || 0) : (session.lastStopStepCount || 0);
    }
  }

  // Anonymized structural features of user input (never stores raw text)
  const userInputChars = rawInput.length;
  const hasQuestionMark = /[?？]/.test(rawInput);
  const matchedRubberStampWord = isRubberStampText(rawInput, det.rubberStampWords);
  const isShortReply = userInputChars > 0 && userInputChars <= det.maxShortReplyChars;

  session.turnsInStretch += 1;
  if (session.earlyPromptLengths.length < 3 && userInputChars > 0) {
    session.earlyPromptLengths.push(userInputChars);
  }
  if (userInputChars > 0) {
    session.recentPromptLengths.push(userInputChars);
    if (session.recentPromptLengths.length > 3) {
      session.recentPromptLengths.shift();
    }
  }

  const stretchMinutes = Math.round(((nowMs - session.stretchStartTs) / 60000) * 10) / 10;
  const heavyOutput =
    lastAssistantChars >= det.minHeavyOutputChars || lastToolSteps >= det.minHeavyToolSteps;
  const readingCharsPerSec =
    thinkSec !== null && lastAssistantChars > 0
      ? Math.round(lastAssistantChars / Math.max(1, thinkSec))
      : null;

  const earlyMed =
    session.earlyPromptLengths.length >= 3 ? median(session.earlyPromptLengths) : null;
  const inputRatioVsEarly =
    earlyMed && earlyMed > 0 ? Math.round((userInputChars / earlyMed) * 100) / 100 : null;

  const featureScores = {
    rubberStamp: 0,
    readingSpeed: 0,
    entropyDrop: 0,
    continuousLoad: 0,
    decay: 0
  };
  const reasons = [];

  // Rule 1: Fast rubber-stamp after substantive output
  const hitRubberStamp =
    heavyOutput &&
    thinkSec !== null &&
    thinkSec <= det.fastApproveSeconds &&
    (matchedRubberStampWord || isShortReply);

  if (hitRubberStamp) {
    session.consecutiveRubberStamps += 1;
    featureScores.rubberStamp = 35 + (session.consecutiveRubberStamps >= 2 ? 20 : 0);
    reasons.push(
      `约 ${Math.round(thinkSec)} 秒内快速放行了较长输出（约 ${lastAssistantChars} 字${
        lastToolSteps > 0 ? ` / ${lastToolSteps} 步工具` : ''
      }）`
    );
  } else if (
    heavyOutput &&
    readingCharsPerSec !== null &&
    readingCharsPerSec >= det.impossibleReadingCharsPerSec &&
    !hasQuestionMark
  ) {
    // Rule 2: Physically impossible reading speed on heavy output
    featureScores.readingSpeed = 25;
    reasons.push(
      `阅读节奏异常偏快（约 ${lastAssistantChars} 字 / ${Math.round(thinkSec)} 秒）`
    );
  }

  // Rule 3: Prompt richness collapse compared to early stretch
  if (
    earlyMed !== null &&
    earlyMed >= 30 &&
    session.recentPromptLengths.length >= 3 &&
    Math.max(...session.recentPromptLengths) <= det.maxShortReplyChars &&
    !hasQuestionMark
  ) {
    featureScores.entropyDrop = 20;
    reasons.push(`连续 3 轮回复 ≤ ${det.maxShortReplyChars} 字（显著短于初期）`);
  }

  // Rule 4: Continuous cognitive load
  if (stretchMinutes >= det.continuousWorkMinutes + 25) {
    featureScores.continuousLoad = 35;
    reasons.push(`已连续专注约 ${Math.round(stretchMinutes)} 分钟`);
  } else if (stretchMinutes >= det.continuousWorkMinutes) {
    featureScores.continuousLoad = 25;
    reasons.push(`已连续专注约 ${Math.round(stretchMinutes)} 分钟`);
  } else if (session.turnsInStretch >= det.highTurnCountInStretch) {
    featureScores.continuousLoad = 15;
    reasons.push(`本次连续交互已达 ${session.turnsInStretch} 轮`);
  }

  // Natural decay when user clearly shows active cognitive engagement
  if (!hitRubberStamp && featureScores.readingSpeed === 0) {
    if (userInputChars >= 40 || (hasQuestionMark && userInputChars >= 15)) {
      session.consecutiveRubberStamps = 0;
      featureScores.decay = -18;
    } else if (thinkSec !== null && thinkSec >= 30 && !matchedRubberStampWord) {
      session.consecutiveRubberStamps = 0;
      featureScores.decay = -10;
    } else {
      featureScores.decay = -5;
    }
  }

  const deltaScore =
    featureScores.rubberStamp +
    featureScores.readingSpeed +
    featureScores.entropyDrop +
    featureScores.continuousLoad +
    featureScores.decay;

  session.riskScore = clamp(Math.round(session.riskScore + deltaScore), 0, 100);
  session.lastActivityTs = nowMs;
  session.lastReasons = reasons;

  // Determine alert / notice decision
  const inFreshGrace = nowMs < (state.freshGraceUntilTs || 0);
  const inSuspectedCooldown =
    nowMs - (state.lastSuspectedAlertTs || 0) < det.suspectedCooldownMinutes * 60000;

  let triggeredSuspected = false;
  let alertId = '';

  if (
    state.status !== 'FATIGUED' &&
    !inFreshGrace &&
    !inSuspectedCooldown &&
    session.riskScore >= det.suspectedThresholdScore
  ) {
    triggeredSuspected = true;
    alertId = makeId('alert');
    state.lastSuspectedAlertTs = nowMs;
    state.activeAlertId = alertId;
    state.activeAlertTs = nowMs;
    // Pull score back slightly after firing so it needs fresh evidence after cooldown
    session.riskScore = Math.min(session.riskScore, Math.max(0, det.suspectedThresholdScore - 15));
  }

  const showFatiguedNotice = state.status === 'FATIGUED';
  const showBorderlineNotice = !showFatiguedNotice && Boolean(state.borderlineNoticePending);
  if (showBorderlineNotice) {
    state.borderlineNoticePending = false;
  }

  const telemetry = {
    event: 'turn',
    turnId: makeId('turn'),
    conversationId,
    thinkSec,
    idleSec: idleSec !== null ? Math.round(idleSec * 10) / 10 : null,
    agentOutputChars: lastAssistantChars,
    agentToolSteps: lastToolSteps,
    heavyOutput,
    userInputChars,
    hasQuestionMark,
    matchedRubberStampWord,
    readingCharsPerSec,
    stretchMinutes,
    turnsInStretch: session.turnsInStretch,
    consecutiveRubberStamps: session.consecutiveRubberStamps,
    inputRatioVsEarly,
    featureScores,
    totalRiskScore: session.riskScore,
    statusSnapshot: state.status,
    restRecovered,
    triggeredSuspected,
    alertId: alertId || null,
    reasons
  };

  return {
    telemetry,
    decision: {
      showFatiguedNotice,
      showBorderlineNotice,
      triggeredSuspected,
      alertId,
      restRecovered,
      reasons,
      riskScore: session.riskScore
    }
  };
}

/**
 * Pure, deterministic scoring function for PVT + Go/No-Go probe results.
 * Shared by probe_server.mjs and analyze.mjs (for offline re-calibration).
 */
export function scoreProbeResult(rawResult, baseline, config) {
  const sc = config.probe.scoring;
  const pvtRts = Array.isArray(rawResult.pvtRtsMs)
    ? rawResult.pvtRtsMs.filter((x) => typeof x === 'number' && Number.isFinite(x) && x >= sc.pvtFalseStartMs)
    : [];
  const pvtFalseStarts = Number(rawResult.pvtFalseStarts || 0);
  const pvtLapses = pvtRts.filter((rt) => rt >= sc.pvtLapseMs).length;

  const pvtMedianMs = pvtRts.length > 0 ? Math.round(median(pvtRts)) : sc.defaultBaselineMedianMs;
  const pvtMeanMs =
    pvtRts.length > 0
      ? Math.round(pvtRts.reduce((a, b) => a + b, 0) / pvtRts.length)
      : sc.defaultBaselineMedianMs;

  const sortedDesc = [...pvtRts].sort((a, b) => b - a);
  const slowCount = Math.max(1, Math.ceil(sortedDesc.length * 0.2));
  const pvtSlowestMs =
    sortedDesc.length > 0
      ? Math.round(sortedDesc.slice(0, slowCount).reduce((a, b) => a + b, 0) / slowCount)
      : pvtMedianMs;

  const goNoGoTrials = Array.isArray(rawResult.goNoGoTrials) ? rawResult.goNoGoTrials : [];
  const goRts = [];
  let commissionErrors = 0; // Pressed on No-Go (Red X) -> rubber-stamping proxy
  let omissionErrors = 0; // Missed Go (Green circle)

  for (const t of goNoGoTrials) {
    if (t.stimulus === 'nogo' && t.responded) {
      commissionErrors += 1;
    } else if (t.stimulus === 'go') {
      if (!t.responded) {
        omissionErrors += 1;
      } else if (typeof t.rtMs === 'number' && Number.isFinite(t.rtMs)) {
        goRts.push(t.rtMs);
      }
    }
  }
  const goMedianMs = goRts.length > 0 ? Math.round(median(goRts)) : null;

  const usedDefaultBaseline = !(baseline && typeof baseline.pvtMedianMs === 'number' && baseline.pvtMedianMs > 0);
  const baselineMedianMs = usedDefaultBaseline ? sc.defaultBaselineMedianMs : baseline.pvtMedianMs;

  const rtSlowingRatio =
    Math.round(((pvtMedianMs - baselineMedianMs) / Math.max(1, baselineMedianMs)) * 1000) / 1000;

  // Cognitive battery (5 - 100)
  let battery = 100;
  if (rtSlowingRatio > 0.05) {
    battery -= (rtSlowingRatio - 0.05) * 180;
  }
  battery -= pvtLapses * 18;
  battery -= commissionErrors * 22;
  battery -= omissionErrors * 12;
  battery -= Math.max(0, pvtFalseStarts - 1) * 8;
  const batteryScore = Math.round(clamp(battery, 5, 100));

  const reasons = [];
  if (pvtLapses >= sc.fatiguedLapseCount) {
    reasons.push(`PVT 失神 ${pvtLapses} 次（≥ ${sc.pvtLapseMs}ms）`);
  } else if (pvtLapses > 0) {
    reasons.push(`PVT 失神 ${pvtLapses} 次`);
  }

  if (commissionErrors >= sc.fatiguedFalseAlarmCount) {
    reasons.push(`红叉误触 ${commissionErrors} 次（抑制控制下降）`);
  } else if (commissionErrors > 0) {
    reasons.push(`红叉误触 ${commissionErrors} 次`);
  }

  if (rtSlowingRatio >= sc.fatiguedRtSlowingRatio) {
    reasons.push(`反应时较基线变慢 ${Math.round(rtSlowingRatio * 100)}%`);
  } else if (rtSlowingRatio >= sc.borderlineRtSlowingRatio) {
    reasons.push(`反应时较基线偏慢 ${Math.round(rtSlowingRatio * 100)}%`);
  }

  if (omissionErrors >= 2) {
    reasons.push(`绿圆漏按 ${omissionErrors} 次`);
  }

  let verdict = 'FRESH';
  if (
    batteryScore < sc.fatiguedBatteryThreshold ||
    pvtLapses >= sc.fatiguedLapseCount ||
    commissionErrors >= sc.fatiguedFalseAlarmCount ||
    rtSlowingRatio >= sc.fatiguedRtSlowingRatio
  ) {
    verdict = 'FATIGUED';
  } else if (
    batteryScore < sc.borderlineBatteryThreshold ||
    pvtLapses >= 1 ||
    commissionErrors >= 1 ||
    rtSlowingRatio >= sc.borderlineRtSlowingRatio
  ) {
    verdict = 'BORDERLINE';
  }

  return {
    pvtMedianMs,
    pvtMeanMs,
    pvtSlowestMs,
    pvtLapses,
    pvtFalseStarts,
    goMedianMs,
    commissionErrors,
    omissionErrors,
    baselineMedianMs,
    usedDefaultBaseline,
    rtSlowingRatio,
    batteryScore,
    verdict,
    reasons
  };
}
