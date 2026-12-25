import fs from 'node:fs';
import { getTelemetryPath } from './state.mjs';
import { median } from './detector.mjs';

function loadTelemetryRecords() {
  const filePath = getTelemetryPath();
  if (!fs.existsSync(filePath)) return [];
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  const records = [];
  for (const line of lines) {
    const t = line.trim();
    if (!t) continue;
    try {
      records.push(JSON.parse(t));
    } catch {
      // skip malformed lines
    }
  }
  return records;
}

function pct(num, den) {
  if (!den) return 'N/A';
  return `${Math.round((num / den) * 1000) / 10}%`;
}

function fmtMed(arr, suffix = '') {
  if (!arr || arr.length === 0) return 'N/A';
  return `${Math.round(median(arr) * 10) / 10}${suffix}`;
}

export function buildCalibrationReport(records) {
  const turns = records.filter((r) => r.event === 'turn');
  const probes = records.filter((r) => r.event === 'probe');
  const feedbacks = records.filter((r) => r.event === 'probe_feedback');

  const feedbackMap = new Map();
  for (const fb of feedbacks) {
    if (fb.probeId) feedbackMap.set(fb.probeId, fb.selfLabel);
  }

  const dates = new Set(records.map((r) => r.dateKey).filter(Boolean));
  const alerts = turns.filter((t) => t.triggeredSuspected);

  const baselineProbes = probes.filter((p) => p.triggerSource === 'baseline');
  const afterAlertProbes = probes.filter((p) => p.triggerSource === 'after_alert');
  const manualProbes = probes.filter((p) => p.triggerSource === 'manual');

  const tpStrict = afterAlertProbes.filter((p) => p.verdict === 'FATIGUED');
  const tpBorderline = afterAlertProbes.filter((p) => p.verdict === 'BORDERLINE');
  const fpAlerts = afterAlertProbes.filter((p) => p.verdict === 'FRESH');

  const fnManualFatigued = manualProbes.filter((p) => p.verdict === 'FATIGUED');
  const fnManualBorderline = manualProbes.filter((p) => p.verdict === 'BORDERLINE');
  const tnManual = manualProbes.filter((p) => p.verdict === 'FRESH');

  // Map alertId -> index in turns array to inspect the 3-turn window leading into each alert
  const alertTurnIndex = new Map();
  turns.forEach((t, idx) => {
    if (t.alertId) alertTurnIndex.set(t.alertId, idx);
  });

  function collectWindowFeatures(probeList) {
    const winTurns = [];
    for (const p of probeList) {
      if (!p.linkedAlertId || !alertTurnIndex.has(p.linkedAlertId)) continue;
      const idx = alertTurnIndex.get(p.linkedAlertId);
      const start = Math.max(0, idx - 2);
      for (let i = start; i <= idx; i++) {
        winTurns.push(turns[i]);
      }
    }
    return {
      sampleTurns: winTurns.length,
      thinkSecMed: fmtMed(winTurns.map((t) => t.thinkSec).filter((x) => typeof x === 'number'), 's'),
      readingSpeedMed: fmtMed(
        winTurns.map((t) => t.readingCharsPerSec).filter((x) => typeof x === 'number'),
        ' 字/s'
      ),
      agentCharsMed: fmtMed(
        winTurns.map((t) => t.agentOutputChars).filter((x) => typeof x === 'number' && x > 0),
        ' 字'
      ),
      userCharsMed: fmtMed(
        winTurns.map((t) => t.userInputChars).filter((x) => typeof x === 'number'),
        ' 字'
      ),
      stretchMinMed: fmtMed(
        winTurns.map((t) => t.stretchMinutes).filter((x) => typeof x === 'number'),
        ' min'
      ),
      rubberStampHitRate: pct(
        winTurns.filter((t) => t.matchedRubberStampWord).length,
        winTurns.length
      )
    };
  }

  // Optional subjective feedback alignment
  const labeledProbes = probes.filter((p) => feedbackMap.has(p.probeId));
  let alignedCount = 0;
  for (const p of labeledProbes) {
    const selfLabel = feedbackMap.get(p.probeId);
    const probeSaysTired = p.verdict === 'FATIGUED' || p.verdict === 'BORDERLINE';
    if ((selfLabel === 'tired' && probeSaysTired) || (selfLabel === 'fresh' && !probeSaysTired)) {
      alignedCount += 1;
    }
  }

  return {
    summary: {
      daysRecorded: dates.size,
      totalTurns: turns.length,
      totalSuspectedAlerts: alerts.length,
      totalProbes: probes.length,
      baselineProbes: baselineProbes.length,
      afterAlertProbes: afterAlertProbes.length,
      manualProbes: manualProbes.length
    },
    alertPrecision: {
      testedAfterAlert: afterAlertProbes.length,
      confirmedFatigued: tpStrict.length,
      borderline: tpBorderline.length,
      falsePositiveFresh: fpAlerts.length,
      strictPrecision: pct(tpStrict.length, afterAlertProbes.length),
      broadPrecision: pct(tpStrict.length + tpBorderline.length, afterAlertProbes.length),
      falsePositiveRate: pct(fpAlerts.length, afterAlertProbes.length)
    },
    manualMissedFatigue: {
      manualTotal: manualProbes.length,
      missedFatigued: fnManualFatigued.length,
      missedBorderline: fnManualBorderline.length,
      manualFresh: tnManual.length,
      missedMedianRiskScore: fmtMed(
        [...fnManualFatigued, ...fnManualBorderline].map((p) => p.snapshotRiskScore)
      ),
      missedMedianStretchMin: fmtMed(
        [...fnManualFatigued, ...fnManualBorderline].map((p) => p.snapshotStretchMinutes),
        ' min'
      )
    },
    featureComparison: {
      truePositiveWindow: collectWindowFeatures([...tpStrict, ...tpBorderline]),
      falsePositiveWindow: collectWindowFeatures(fpAlerts)
    },
    subjectiveAlignment: {
      labeledCount: labeledProbes.length,
      alignedCount,
      agreementRate: pct(alignedCount, labeledProbes.length)
    }
  };
}

function printHumanReport(report) {
  const s = report.summary;
  const p = report.alertPrecision;
  const m = report.manualMissedFatigue;
  const f = report.featureComparison;

  console.log('============================================================');
  console.log('  Fatigue Guard · 静默监测校准体检报告');
  console.log('============================================================');
  console.log(`日志路径: ${getTelemetryPath()}`);
  console.log(
    `覆盖天数: ${s.daysRecorded} 天 | 记录交互: ${s.totalTurns} 轮 | 疑似提示: ${s.totalSuspectedAlerts} 次`
  );
  console.log(
    `探针总数: ${s.totalProbes} 次（基线 ${s.baselineProbes} / 提示后复测 ${s.afterAlertProbes} / 主动抽查 ${s.manualProbes}）`
  );

  console.log('\n[1] 静默提示确凿率（Precision）');
  console.log(`  提示后完成复测 : ${p.testedAfterAlert} 次`);
  console.log(`  确凿疲劳 (TP)  : ${p.confirmedFatigued} 次  (严格确凿率: ${p.strictPrecision})`);
  console.log(`  轻度波动       : ${p.borderline} 次  (含轻度命中率: ${p.broadPrecision})`);
  console.log(`  误报清醒 (FP)  : ${p.falsePositiveFresh} 次  (误报率: ${p.falsePositiveRate})`);

  console.log('\n[2] 主动抽查漏报统计（FN）');
  console.log(`  主动抽查总数   : ${m.manualTotal} 次`);
  console.log(`  未报警但确凿疲劳: ${m.missedFatigued} 次 | 轻度波动: ${m.missedBorderline} 次 | 清醒: ${m.manualFresh} 次`);
  if (m.missedFatigued + m.missedBorderline > 0) {
    console.log(
      `  漏报当下风险分中位数: ${m.missedMedianRiskScore} | 连续工作时长中位数: ${m.missedMedianStretchMin}`
    );
  }

  console.log('\n[3] 触发前 3 轮特征对比（真命中 vs 误报，用于调规则权重）');
  const rows = [
    ['指标', '真命中 (TP)', '误报 (FP)'],
    ['样本轮次', String(f.truePositiveWindow.sampleTurns), String(f.falsePositiveWindow.sampleTurns)],
    ['思考/阅读耗时', f.truePositiveWindow.thinkSecMed, f.falsePositiveWindow.thinkSecMed],
    ['估算阅读速率', f.truePositiveWindow.readingSpeedMed, f.falsePositiveWindow.readingSpeedMed],
    ['Agent 输出字数', f.truePositiveWindow.agentCharsMed, f.falsePositiveWindow.agentCharsMed],
    ['用户输入字数', f.truePositiveWindow.userCharsMed, f.falsePositiveWindow.userCharsMed],
    ['连续专注时长', f.truePositiveWindow.stretchMinMed, f.falsePositiveWindow.stretchMinMed],
    ['短放行词命中率', f.truePositiveWindow.rubberStampHitRate, f.falsePositiveWindow.rubberStampHitRate]
  ];
  for (const [k, tp, fp] of rows) {
    console.log(`  ${k.padEnd(14, ' ')} | ${tp.padEnd(14, ' ')} | ${fp}`);
  }

  if (report.subjectiveAlignment.labeledCount > 0) {
    console.log(
      `\n[4] 可选主观标注一致率: ${report.subjectiveAlignment.alignedCount}/${report.subjectiveAlignment.labeledCount} (${report.subjectiveAlignment.agreementRate})`
    );
  }

  console.log('\n提示: 攒够约 10~20 次探针后，运行 `node analyze.mjs --json` 贴给助手即可精准校准规则。');
  console.log('============================================================');
}

const isDirectRun =
  process.argv[1] && process.argv[1].toLowerCase().endsWith('analyze.mjs');

if (isDirectRun) {
  const records = loadTelemetryRecords();
  const report = buildCalibrationReport(records);
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printHumanReport(report);
  }
}
