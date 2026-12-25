import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PROJECT_DIR, loadState, saveState } from './state.mjs';
import { buildCalibrationReport } from './analyze.mjs';
import { processProbeSubmission } from './probe_server.mjs';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fatigue-guard-test-'));
const env = { ...process.env, FATIGUE_GUARD_DIR: tempDir };

function runHook(payload) {
  const res = spawnSync(process.execPath, [path.join(PROJECT_DIR, 'hook.mjs')], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env
  });
  assert.equal(res.status, 0, `Hook exited with ${res.status}: ${res.stderr}`);
  return JSON.parse(res.stdout);
}

function assertPureSidecarStep(out) {
  assert.ok(Array.isArray(out.injectSteps) && out.injectSteps.length === 1, 'Expected 1 injectStep');
  const step = out.injectSteps[0];
  assert.deepEqual(Object.keys(step), ['errorMessage']);
  assert.equal(typeof step.errorMessage.userMessage, 'string');
  assert.ok(step.errorMessage.userMessage.length > 10);
  assert.equal(out.terminationBehavior, undefined, 'Must omit terminationBehavior so turn never stops');
  assert.deepEqual(Object.keys(out), ['injectSteps']);
}

async function runTests() {
  console.log(`Running tests in isolated temp dir: ${tempDir}`);

  // 1. First PreInvocation without baseline -> inline reminder only
  const s0 = runHook({
    hookEventName: 'SessionStart',
    conversationId: 'conv-1',
    workspacePaths: [PROJECT_DIR]
  });
  assert.deepEqual(s0, {});

  const s1 = runHook({
    hookEventName: 'PreInvocation',
    conversationId: 'conv-1',
    invocationNum: 0,
    lastUserInput: '开始今天的研究'
  });
  assertPureSidecarStep(s1);
  assert.match(s1.injectSteps[0].errorMessage.userMessage, /认知基线尚未校准/);
  console.log('  [PASS] 1. PreInvocation baseline reminder (pure user-only errorMessage, zero model visibility)');

  // Repeated PreInvocation for same conversationId should not duplicate baseline reminder
  const s1Repeat = runHook({
    hookEventName: 'PreInvocation',
    conversationId: 'conv-1',
    invocationNum: 0,
    lastUserInput: '继续看看数据'
  });
  assert.deepEqual(s1Repeat, {});
  console.log('  [PASS] 2. PreInvocation per-session baseline deduplication');

  // 2. Live HTTP probe server test (baseline submission + /api/init + /api/feedback + /api/close)
  const serverProc = spawn(
    process.execPath,
    [path.join(PROJECT_DIR, 'probe_server.mjs'), '--mode', 'baseline', '--port', '0', '--no-open'],
    { env, stdio: ['ignore', 'pipe', 'pipe'] }
  );

  const serverUrl = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Probe server startup timeout')), 5000);
    let buf = '';
    serverProc.stdout.setEncoding('utf8');
    serverProc.stdout.on('data', (chunk) => {
      buf += chunk;
      const m = buf.match(/PROBE_READY (http:\/\/127\.0\.0\.1:\d+\/\?mode=\w+)/);
      if (m) {
        clearTimeout(timer);
        resolve(new URL(m[1]).origin);
      }
    });
    serverProc.stderr.setEncoding('utf8');
    serverProc.stderr.on('data', (c) => {
      // keep stderr visible on error
      if (c.trim()) console.error('server stderr:', c);
    });
  });

  const htmlRes = await fetch(serverUrl + '/');
  assert.equal(htmlRes.status, 200);
  const htmlText = await htmlRes.text();
  assert.match(htmlText, /PVT \+ Go\/No-Go/);

  const initRes = await fetch(serverUrl + '/api/init?mode=baseline');
  const initJson = await initRes.json();
  assert.equal(initJson.baseline, null);

  const baseRes = await fetch(serverUrl + '/api/result', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      mode: 'baseline',
      pvtRtsMs: [260, 275, 280, 290, 270, 285, 295, 265],
      pvtFalseStarts: 0,
      goNoGoTrials: [
        { stimulus: 'go', responded: true, rtMs: 310 },
        { stimulus: 'go', responded: true, rtMs: 325 },
        { stimulus: 'nogo', responded: false, rtMs: null },
        { stimulus: 'go', responded: true, rtMs: 300 }
      ]
    })
  });
  const baseJson = await baseRes.json();
  assert.equal(baseJson.ok, true);
  assert.equal(baseJson.triggerSource, 'baseline');
  assert.equal(baseJson.scored.pvtMedianMs, 278);

  const fbRes = await fetch(serverUrl + '/api/feedback', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ probeId: baseJson.probeId, selfLabel: 'fresh' })
  });
  assert.equal((await fbRes.json()).ok, true);

  await fetch(serverUrl + '/api/close', { method: 'POST' });
  await new Promise((r) => serverProc.once('exit', r));
  console.log('  [PASS] 3. Live probe HTTP server (/ , /api/init, /api/result, /api/feedback, /api/close)');

  // 3. Mock transcript + Stop hook + PreInvocation debounce
  const mockTranscript = path.join(tempDir, 'transcript.jsonl');
  const heavyText = 'A'.repeat(2100);
  fs.writeFileSync(
    mockTranscript,
    [
      JSON.stringify({ type: 'user_input', text: '请帮我分析这组对照实验的显著性差异和混杂变量控制方法？' }),
      JSON.stringify({ type: 'tool_call', toolCall: { name: 'run_command' } }),
      JSON.stringify({ type: 'tool_call', toolCall: { name: 'read_file' } }),
      JSON.stringify({ type: 'tool_call', toolCall: { name: 'read_file' } }),
      JSON.stringify({ type: 'assistant', text: heavyText })
    ].join('\n') + '\n',
    'utf8'
  );

  const stopOut = runHook({
    hookEventName: 'Stop',
    conversationId: 'conv-1',
    transcriptPath: mockTranscript,
    terminationReason: 'NO_TOOL_CALL'
  });
  assert.deepEqual(stopOut, {}, 'Stop hook MUST return empty object');

  // invocationNum > 0 must be completely skipped
  const midTool = runHook({
    hookEventName: 'PreInvocation',
    conversationId: 'conv-1',
    invocationNum: 2,
    lastUserInput: '继续'
  });
  assert.deepEqual(midTool, {}, 'invocationNum > 0 must be debounced');
  console.log('  [PASS] 4. Stop transcript sampling & PreInvocation invocationNum debounce');

  // Clear fresh grace period so we can test suspected fatigue detection right away
  process.env.FATIGUE_GUARD_DIR = tempDir;
  let st = loadState();
  st.freshGraceUntilTs = 0;
  saveState(st);

  // Two rapid rubber-stamps after heavy outputs -> should trigger SUSPECTED
  const secretPhrase = 'UNPUBLISHED_NOVEL_HYPOTHESIS_XYZ';
  const turn1 = runHook({
    hookEventName: 'PreInvocation',
    conversationId: 'conv-1',
    invocationNum: 0,
    lastUserInput: '好的'
  });
  assert.deepEqual(turn1, {}, 'Single rubber stamp (35 pts) should not trigger yet');

  // Simulate another heavy Stop right before second rubber-stamp
  runHook({
    hookEventName: 'Stop',
    conversationId: 'conv-1',
    transcriptPath: mockTranscript
  });

  const turn2 = runHook({
    hookEventName: 'PreInvocation',
    conversationId: 'conv-1',
    invocationNum: 0,
    lastUserInput: '继续'
  });
  assertPureSidecarStep(turn2);
  assert.match(turn2.injectSteps[0].errorMessage.userMessage, /疑似认知状态下降/);
  console.log('  [PASS] 5. Silent detector triggers SUSPECTED on repeated rapid rubber-stamps');

  // Cooldown prevents spamming on next turn
  const turn3 = runHook({
    hookEventName: 'PreInvocation',
    conversationId: 'conv-1',
    invocationNum: 0,
    lastUserInput: secretPhrase
  });
  assert.deepEqual(turn3, {}, 'Cooldown should suppress duplicate suspected alert');

  // Privacy check: raw user prompt MUST NOT appear anywhere in telemetry.jsonl
  const rawTelemetryText = fs.readFileSync(path.join(tempDir, 'telemetry.jsonl'), 'utf8');
  assert.equal(rawTelemetryText.includes(secretPhrase), false, 'Telemetry must never store raw prompt text');
  console.log('  [PASS] 6. Cooldown debouncing & strict privacy (no raw prompt text logged)');

  // 4. Probe submitted after alert -> FATIGUED, auto-linked to alertId!
  const probeFatigued = processProbeSubmission({
    mode: 'check',
    pvtRtsMs: [360, 540, 390, 610, 410, 380],
    pvtFalseStarts: 1,
    goNoGoTrials: [
      { stimulus: 'go', responded: true, rtMs: 390 },
      { stimulus: 'nogo', responded: true, rtMs: 280 },
      { stimulus: 'nogo', responded: true, rtMs: 310 },
      { stimulus: 'go', responded: true, rtMs: 420 }
    ]
  });
  assert.equal(probeFatigued.triggerSource, 'after_alert');
  assert.ok(probeFatigued.linkedAlertId, 'Must link back to active alertId');
  assert.equal(probeFatigued.scored.verdict, 'FATIGUED');

  // Confirmed fatigue -> EVERY subsequent user turn gets pure user_markdown reminder
  const fTurn1 = runHook({
    hookEventName: 'PreInvocation',
    conversationId: 'conv-1',
    invocationNum: 0,
    lastUserInput: '我想继续分析一下残差图的问题，能不能再帮我画一张QQ图看看？'
  });
  assertPureSidecarStep(fTurn1);
  assert.match(fTurn1.injectSteps[0].errorMessage.userMessage, /认知疲劳已确凿/);

  const fTurn2 = runHook({
    hookEventName: 'PreInvocation',
    conversationId: 'conv-1',
    invocationNum: 0,
    lastUserInput: '再跑一次敏感性分析'
  });
  assertPureSidecarStep(fTurn2);
  assert.match(fTurn2.injectSteps[0].errorMessage.userMessage, /认知疲劳已确凿/);
  console.log('  [PASS] 7. Confirmed FATIGUED links alertId and shows pure-sidecar notice on every turn');

  // 5. Proactive manual check (FRESH) clears FATIGUED state identically
  const manualFresh = processProbeSubmission({
    mode: 'check',
    pvtRtsMs: [270, 280, 275, 290, 285, 268],
    pvtFalseStarts: 0,
    goNoGoTrials: [
      { stimulus: 'go', responded: true, rtMs: 310 },
      { stimulus: 'nogo', responded: false, rtMs: null },
      { stimulus: 'go', responded: true, rtMs: 305 }
    ]
  });
  assert.equal(manualFresh.triggerSource, 'manual');
  assert.equal(manualFresh.scored.verdict, 'FRESH');

  const afterRecovery = runHook({
    hookEventName: 'PreInvocation',
    conversationId: 'conv-1',
    invocationNum: 0,
    lastUserInput: '休息好了，继续核对第三章公式推导'
  });
  assert.deepEqual(afterRecovery, {}, 'Passing manual probe must clear FATIGUED banner');

  // Proactive manual check (FATIGUED) with NO prior alert also activates per-turn rest notice!
  const manualFatigued = processProbeSubmission({
    mode: 'check',
    pvtRtsMs: [380, 560, 420, 590, 405, 395],
    pvtFalseStarts: 0,
    goNoGoTrials: [
      { stimulus: 'go', responded: true, rtMs: 410 },
      { stimulus: 'nogo', responded: true, rtMs: 290 },
      { stimulus: 'nogo', responded: true, rtMs: 300 }
    ]
  });
  assert.equal(manualFatigued.triggerSource, 'manual');
  assert.equal(manualFatigued.scored.verdict, 'FATIGUED');

  const afterManualFatigue = runHook({
    hookEventName: 'PreInvocation',
    conversationId: 'conv-1',
    invocationNum: 0,
    lastUserInput: '继续写讨论部分'
  });
  assertPureSidecarStep(afterManualFatigue);
  assert.match(afterManualFatigue.injectSteps[0].errorMessage.userMessage, /认知疲劳已确凿/);
  console.log('  [PASS] 8. Manual proactive probe updates Hook state identically to alert-triggered probe');

  // 6. Calibration report analyzer check
  const allRecords = fs
    .readFileSync(path.join(tempDir, 'telemetry.jsonl'), 'utf8')
    .trim()
    .split(/\r?\n/)
    .map((l) => JSON.parse(l));
  const report = buildCalibrationReport(allRecords);
  assert.equal(report.alertPrecision.testedAfterAlert, 1);
  assert.equal(report.alertPrecision.confirmedFatigued, 1);
  assert.equal(report.alertPrecision.strictPrecision, '100%');
  assert.equal(report.manualMissedFatigue.manualTotal, 2);
  assert.equal(report.manualMissedFatigue.missedFatigued, 1);
  console.log('  [PASS] 9. Calibration analyzer accurately computes Precision, FN, and feature windows');

  // 7. Installer dry-run + merge/uninstall preservation test
  const fakeHooksPath = path.join(tempDir, 'hooks.json');
  fs.writeFileSync(
    fakeHooksPath,
    JSON.stringify({ 'existing-other-hook': { enabled: true, Stop: [] } }, null, 2),
    'utf8'
  );
  const inst = spawnSync(
    process.execPath,
    [path.join(PROJECT_DIR, 'install-hooks.mjs'), '--target', fakeHooksPath],
    { encoding: 'utf8' }
  );
  assert.equal(inst.status, 0, inst.stderr);
  const installedJson = JSON.parse(fs.readFileSync(fakeHooksPath, 'utf8'));
  assert.ok(installedJson['existing-other-hook'], 'Must preserve existing hooks');
  assert.ok(installedJson['fatigue-guard'].SessionStart);
  assert.ok(installedJson['fatigue-guard'].PreInvocation);
  assert.ok(installedJson['fatigue-guard'].Stop);
  assert.equal(installedJson['fatigue-guard'].PreToolUse, undefined, 'Must NOT register PreToolUse');
  assert.equal(installedJson['fatigue-guard'].PostToolUse, undefined, 'Must NOT register PostToolUse');

  const uninst = spawnSync(
    process.execPath,
    [path.join(PROJECT_DIR, 'install-hooks.mjs'), '--uninstall', '--target', fakeHooksPath],
    { encoding: 'utf8' }
  );
  assert.equal(uninst.status, 0, uninst.stderr);
  const afterUninst = JSON.parse(fs.readFileSync(fakeHooksPath, 'utf8'));
  assert.ok(afterUninst['existing-other-hook']);
  assert.equal(afterUninst['fatigue-guard'], undefined);
  console.log('  [PASS] 10. Installer safely merges/uninstalls without touching other hooks');

  fs.rmSync(tempDir, { recursive: true, force: true });
  console.log('\nALL 10 END-TO-END TESTS PASSED!');
}

runTests().catch((err) => {
  console.error('TEST FAILED:', err);
  fs.rmSync(tempDir, { recursive: true, force: true });
  process.exit(1);
});
