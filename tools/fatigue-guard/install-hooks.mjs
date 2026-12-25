import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PROJECT_DIR } from './state.mjs';

const HOOK_KEY = 'fatigue-guard';

function parseArgs(argv) {
  const args = {
    dryRun: false,
    uninstall: false,
    status: false,
    target: path.join(os.homedir(), '.gemini', 'config', 'hooks.json')
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') args.dryRun = true;
    else if (a === '--uninstall') args.uninstall = true;
    else if (a === '--status') args.status = true;
    else if (a === '--target' && argv[i + 1]) args.target = path.resolve(argv[++i]);
  }
  return args;
}

export function buildHookEntry() {
  const hookScript = path.join(PROJECT_DIR, 'hook.mjs');
  // Only quote path when it contains spaces so Windows `cmd /c` never escapes quotes into literal \"
  const formattedScript = /\s/.test(hookScript) ? `"${hookScript}"` : hookScript;
  const command = `node ${formattedScript}`;
  const handler = {
    type: 'command',
    command,
    timeout: 5
  };

  // Pure sidecar: SessionStart + PreInvocation + Stop ONLY (no PreToolUse / PostToolUse)
  return {
    enabled: true,
    SessionStart: [handler],
    PreInvocation: [handler],
    Stop: [handler]
  };
}

function readExistingHooks(targetPath) {
  if (!fs.existsSync(targetPath)) return {};
  const raw = fs.readFileSync(targetPath, 'utf8').trim();
  if (!raw) return {};
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid hooks.json structure at ${targetPath}`);
  }
  return parsed;
}

function main() {
  const args = parseArgs(process.argv.slice(2));

  if (args.status) {
    const exists = fs.existsSync(args.target);
    if (!exists) {
      console.log(`未安装（${args.target} 不存在）`);
      return;
    }
    const current = readExistingHooks(args.target);
    if (current[HOOK_KEY]) {
      console.log(`已安装到 ${args.target}（enabled=${current[HOOK_KEY].enabled !== false}）`);
    } else {
      console.log(`未安装（${args.target} 中无 "${HOOK_KEY}" 条目）`);
    }
    return;
  }

  const current = readExistingHooks(args.target);

  if (args.uninstall) {
    if (!(HOOK_KEY in current)) {
      console.log(`无需卸载：${args.target} 中未找到 "${HOOK_KEY}"。`);
      return;
    }
    delete current[HOOK_KEY];
    if (args.dryRun) {
      console.log('[dry-run] 卸载后的 hooks.json:');
      console.log(JSON.stringify(current, null, 2));
      return;
    }
    if (Object.keys(current).length === 0) {
      fs.rmSync(args.target, { force: true });
      console.log(`已移除 "${HOOK_KEY}" 并清理空的 ${args.target}（干净卸载完成）。`);
    } else {
      fs.writeFileSync(args.target, JSON.stringify(current, null, 2) + '\n', 'utf8');
      console.log(`已从 ${args.target} 移除 "${HOOK_KEY}"（其他 Hook 保持不变）。`);
    }
    return;
  }

  const next = {
    ...current,
    [HOOK_KEY]: buildHookEntry()
  };

  if (args.dryRun) {
    console.log(`[dry-run] 目标文件: ${args.target}`);
    console.log(JSON.stringify(next, null, 2));
    return;
  }

  fs.mkdirSync(path.dirname(args.target), { recursive: true });
  fs.writeFileSync(args.target, JSON.stringify(next, null, 2) + '\n', 'utf8');
  console.log(`已将纯旁路 "${HOOK_KEY}" Hook 写入 ${args.target}`);
  console.log('新开启的 Antigravity 会话将自动生效（如需停用可运行 node install-hooks.mjs --uninstall）。');
}

const isDirectRun =
  process.argv[1] && process.argv[1].toLowerCase().endsWith('install-hooks.mjs');
if (isDirectRun) {
  main();
}
