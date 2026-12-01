#!/usr/bin/env node
// TaskPilot — professional automation relay: Architect (any AI/model) ↔ GLM (ZCode)
// All commands: node taskpilot.mjs help
import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import {
  TOOL_ROOT, DATA_DIR, ensureDirs, loadConfig, loadApps, addApp, removeApp,
  getApiKey, defaultKeyEnvName,
} from './lib/config.js';
import { log } from './lib/log.js';
import {
  createTask, loadTasks, loadState, saveState,
} from './lib/store.js';
import { getClipboard, setClipboard } from './lib/clipboard.js';
import { listTabs, readTab, tabToTaskBody } from './lib/tabs.js';
import { getProvider, assertProviderReady, providerLabel } from './lib/providers.js';
import { loadConversation } from './lib/chat.js';
import { runCycle, deliverArchitectReply, sendOperatorAnswer, sendMessageToArchitect, buildSystemPrompt } from './lib/cycle.js';

// ---------- helpers ----------
function parseArgs(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--watch' || a === '--dry') { flags[a.slice(2)] = true; continue; }
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) { flags[key] = true; continue; }
      flags[key] = next;
      i++;
      continue;
    }
    positional.push(a);
  }
  return { flags, positional };
}

function die(msg) {
  console.error(`\n❌ ${msg}\n`);
  process.exit(1);
}

function ok(msg) {
  console.log(`\n✅ ${msg}\n`);
}

function requireApp(flags) {
  const cfg = loadConfig();
  const name = flags.app || cfg.defaultApp;
  if (!name) {
    die('No target app specified. Use --app <name>, or set "defaultApp" in config.json.\nRegistered apps: ' +
      (loadApps().map((a) => a.name).join(', ') || '(none — run `taskpilot app add` first)'));
  }
  return name;
}

async function run() {
  const [cmd = 'help', ...rest] = process.argv.slice(2);
  const { flags, positional } = parseArgs(rest);
  ensureDirs();

  switch (cmd) {
    // ================= setup =================
    case 'init': {
      const cfg = loadConfig();
      if (!fs.existsSync(path.join(TOOL_ROOT, 'config.json'))) saveConfig(cfg);
      if (!fs.existsSync(path.join(TOOL_ROOT, '.env'))) {
        fs.copyFileSync(path.join(TOOL_ROOT, '.env.example'), path.join(TOOL_ROOT, '.env'));
      }
      ok([
        'TaskPilot initialized.',
        `  Tool root: ${TOOL_ROOT}`,
        `  Data dir:  ${DATA_DIR}`,
        `  Mode:      ${cfg.provider} (${providerLabel(cfg)})`,
        '',
        '  Next steps:',
        '    1. node taskpilot.mjs app add <name> <project-folder-path>',
        '    2. Auto mode: set API key + model — easiest via Dashboard → Settings tab',
        '       (or edit .env + config.json manually — see README-bn.md)',
        '    3. Start a GLM (ZCode) session in your project folder — copy-paste prompt in README-bn.md',
        '    4. node server.mjs  →  Dashboard: http://127.0.0.1:7860',
      ].join('\n'));
      break;
    }

    case 'doctor': {
      await doctor();
      break;
    }

    // ================= apps =================
    case 'app': {
      const sub = positional[0];
      if (sub === 'add') {
        const name = positional[1];
        const appPath = positional[2];
        if (!name || !appPath) die('Usage: node taskpilot.mjs app add <name> <project-folder-path>');
        const app = addApp(name, appPath);
        ok(`App registered: ${app.name} → ${app.path}\n  Tasks will land in: ${path.join(app.path, 'taskpilot', 'inbox')}`);
      } else if (sub === 'list' || sub === undefined) {
        const apps = loadApps();
        if (!apps.length) { console.log('\nNo apps registered yet — run: app add <name> <path>\n'); break; }
        console.log('\nRegistered apps:');
        for (const a of apps) {
          const nTasks = loadTasks().filter((t) => t.app === a.name).length;
          console.log(`  • ${a.name}  →  ${a.path}  (tasks: ${nTasks})`);
        }
        console.log('');
      } else if (sub === 'remove') {
        const removed = removeApp(positional[1]);
        ok(`App removed: ${removed.name} (folder was NOT deleted)`);
      } else {
        die('Usage: app add <name> <path> | app list | app remove <name>');
      }
      break;
    }

    // ================= tasks =================
    case 'task': {
      const sub = positional[0];
      if (sub === 'add') {
        const body = positional[1];
        if (!body) die('Usage: node taskpilot.mjs task add "what to do" --app <name> [--source user|architect] [--title "title"]');
        const app = requireApp(flags);
        const task = createTask({
          app,
          source: flags.source || 'user',
          body,
          title: flags.title,
        });
        ok(`Task created: ${task.id} → ${task.file}\n  GLM report expected at: ${path.join(path.dirname(path.dirname(task.file)), 'outbox', `report-${task.id}.md`)}`);
      } else if (sub === 'list' || sub === undefined) {
        const tasks = loadTasks();
        if (!tasks.length) { console.log('\nNo tasks yet.\n'); break; }
        console.log('\nTasks:');
        for (const t of tasks) {
          console.log(`  ${t.id}  [${t.status}]  app: ${t.app}  source: ${t.source}  — ${t.title}`);
        }
        console.log('');
      } else {
        die('Usage: task add "..." --app <name> | task list');
      }
      break;
    }

    // ================= capture (clipboard) =================
    case 'capture': {
      const source = flags.source === 'architect' ? 'architect' : 'user';
      let text;
      try {
        text = getClipboard();
      } catch (err) {
        die(`Failed to read clipboard: ${err.message}`);
      }
      if (!text || !text.trim()) die('Clipboard is empty — select text, press Ctrl+C, then try again.');

      if (source === 'architect') {
        const result = await deliverArchitectReply(text);
        ok('Architect reply processed:');
        console.log(describeResult(result));
      } else {
        const app = requireApp(flags);
        const task = createTask({ app, source: 'user', body: text.trim(), title: flags.title });
        ok(`Task created from clipboard: ${task.id} → app "${task.app}"`);
      }
      break;
    }

    // ================= browser tab reader =================
    case 'browser': {
      if (positional[0] === 'start') {
        browserStart();
      } else {
        die('Usage: browser start — launches Chrome/Edge in tab-reading mode');
      }
      break;
    }

    case 'tabs': {
      const cfg = loadConfig();
      const tabs = await listTabs(cfg.cdpPort);
      console.log(`\nBrowser tabs (port ${cfg.cdpPort}):`);
      for (const t of tabs) {
        console.log(`  #${t.index}  ${t.title}\n      ${t.url}`);
      }
      console.log('');
      break;
    }

    case 'tab-read': {
      const cfg = loadConfig();
      const tab = await readTab(cfg.cdpPort, positional[0]);
      console.log('\n' + '─'.repeat(60));
      console.log(`Tab:  ${tab.title}`);
      console.log(`URL:  ${tab.url}`);
      if (tab.selection && tab.selection.trim()) {
        console.log('\n[Selection]');
        console.log(tab.selection.trim());
      } else {
        console.log('\n[Page content — first part]');
        console.log((tab.text || '').trim().slice(0, 3000));
      }
      console.log('─'.repeat(60) + '\n');
      break;
    }

    case 'tab-task': {
      const cfg = loadConfig();
      const app = requireApp(flags);
      const tab = await readTab(cfg.cdpPort, positional[0]);
      const body = tabToTaskBody(tab, flags.prompt || '');
      const task = createTask({ app, source: flags.source === 'architect' ? 'architect' : 'user', body, title: `From tab: ${tab.title.slice(0, 60)}` });
      ok(`Task created from tab: ${task.id} → app "${task.app}" (${tab.url})`);
      break;
    }

    // ================= architect / relay =================
    case 'cycle': {
      if (flags.watch) {
        const cfg = loadConfig();
        const minutes = Number(cfg.pollMinutes) || 5;
        console.log(`\n🔁 Watch mode ON — cycling every ${minutes} min. Press Ctrl+C to stop.\n`);
        for (;;) {
          try {
            const r = await runCycle();
            console.log(`[${new Date().toLocaleTimeString()}] ${r.message || r.kind}`);
          } catch (err) {
            console.error(`[${new Date().toLocaleTimeString()}] ⚠️ Cycle error: ${err.message} — will retry in ${minutes} min`);
          }
          await new Promise((r) => setTimeout(r, minutes * 60000));
        }
      } else {
        const r = await runCycle();
        ok(describeResult(r));
      }
      break;
    }

    case 'message': {
      const text = positional.join(' ');
      if (!text.trim()) die('Usage: node taskpilot.mjs message "your message / project brief to the architect"');
      const r = await sendMessageToArchitect(text.trim());
      ok(r.mode === 'manual' ? r.message : 'Message sent to the architect; reply processed.');
      if (r.reply) console.log('\n── Architect reply (first part) ──\n' + r.reply.slice(0, 1500) + '\n');
      break;
    }

    case 'answer': {
      const text = positional.join(' ');
      if (!text.trim()) die('Usage: node taskpilot.mjs answer "your reply to the architect\'s question"');
      const r = await sendOperatorAnswer(text.trim());
      ok(r.mode === 'manual' ? r.message : 'Answer sent to the architect; reply processed.');
      if (r.reply) console.log('\n── Architect reply (first part) ──\n' + r.reply.slice(0, 1500) + '\n');
      break;
    }

    case 'models': {
      const cfg = loadConfig();
      assertProviderReady(cfg);
      const provider = getProvider(cfg);
      const models = await provider.listModels({ baseUrl: cfg.baseUrl, apiKey: getApiKey(cfg), model: cfg.model });
      if (!models.length) { console.log('\n(Could not list models for this provider — check the provider documentation.)\n'); break; }
      console.log(`\n${provider.label} — models available to your key:`);
      for (const m of models) console.log(`  • ${m}`);
      console.log(`\nPick one and set it in config.json → "model": "<name>"  (or Dashboard → Settings)\n`);
      break;
    }

    case 'config': {
      if (positional[0] === 'show' || positional[0] === undefined) {
        const cfg = loadConfig();
        const keyName = cfg.apiKeyEnv || defaultKeyEnvName(cfg.provider);
        const keySet = Boolean(getApiKey(cfg));
        console.log('\nconfig.json (current):');
        console.log(JSON.stringify(cfg, null, 2));
        console.log(`\nAPI key (${keyName}): ${keySet ? '✅ set (.env)' : '❌ missing — put it in .env or Dashboard → Settings'}`);
        console.log('Provider: ' + providerLabel(cfg) + '\n');
      } else {
        die('Usage: config show — (edit config.json directly to change settings)');
      }
      break;
    }

    // ================= control =================
    case 'status': {
      status();
      break;
    }
    case 'pause': {
      const s = loadState();
      s.paused = true;
      saveState(s);
      ok('Paused — no cycles or automatic sends will run. Resume with: resume');
      break;
    }
    case 'resume': {
      const s = loadState();
      s.paused = false;
      saveState(s);
      ok('Resumed.');
      break;
    }

    case 'serve': {
      const serverPath = path.join(TOOL_ROOT, 'server.mjs');
      console.log('\nStarting dashboard… (server.mjs)');
      const child = spawn(process.execPath, [serverPath], { stdio: 'inherit' });
      child.on('exit', (code) => process.exit(code ?? 0));
      break;
    }

    case 'copy-report': {
      const tasks = loadTasks();
      const t = tasks.find((x) => x.id === positional[0] || (positional[0] === 'latest' && x.reportFile));
      if (!t || !t.reportFile) die('No report found — GLM must write one first, then run `cycle`.');
      setClipboard(fs.readFileSync(t.reportFile, 'utf8'));
      ok(`Report ${t.id} copied to clipboard.`);
      break;
    }

    case 'endpoints':
    case 'send': {
      // Command Bridge — talks to the running server (it owns the executor + driver lane)
      const base = `http://127.0.0.1:${loadConfig().port}`;
      const call = async (p, body) => {
        let res;
        try {
          res = await fetch(base + p, body ? { method: 'POST', headers: { 'content-type': 'application/json; charset=utf-8' }, body: JSON.stringify(body) } : undefined);
        } catch { die(`Server not running — start it first: node server.mjs`); }
        const j = await res.json();
        if (!j.ok) die(j.error || 'request failed');
        return j;
      };
      if (cmd === 'endpoints') {
        const s = await call('/api/bridge/state');
        if (!s.endpoints.length) { console.log('No endpoints — add them in the dashboard (Bridge tab).'); break; }
        for (const e of s.endpoints) {
          console.log(`${e.kind === 'browser' ? '🌐' : '🖥️ '} ${e.id.padEnd(18)} ${e.name}  ${e.kind === 'browser' ? e.urlMatch : `window "${e.windowTitle}" · input ${e.input ? 'ok' : 'NOT calibrated'}`}`);
        }
        break;
      }
      const to = positional[0];
      let text = positional.slice(1).join(' ');
      if (!to) die('Usage: send <endpoint-id> "text" [--forward <endpoint-id>] [--clipboard] [--capture] [--wait]');
      if (flags.clipboard) text = getClipboard();
      const r = await call('/api/bridge/send', { to, text, forwardTo: flags.forward || null, readOnly: Boolean(flags.capture), from: 'cli' });
      ok(`${r.command.id} queued → ${to}`);
      if (flags.wait) {
        // poll until the command finishes, then print the reply (handy for scripts)
        for (;;) {
          await new Promise((res) => setTimeout(res, 1500));
          const s = await call('/api/bridge/state');
          const c = s.commands.find((x) => x.id === r.command.id);
          if (c && ['done', 'failed', 'cancelled'].includes(c.status)) {
            if (c.status !== 'done') die(`${c.id} ${c.status}: ${c.error || ''}`);
            if (c.reply) console.log(c.reply);
            break;
          }
        }
      }
      break;
    }

    case 'watch': {
      const { startWatcher } = await import('./lib/watcher.js');
      startWatcher();
      console.log('\n👀 Workspace watcher running — monitoring .taskpilot/STATUS.json in every registered app.');
      console.log('   Agent writes "DONE"/"ERROR" → report synthesized → packaged → architect. Ctrl+C to stop.\n');
      setInterval(() => {}, 60000); // keep the process alive (watchers use persistent:false)
      break;
    }

    case 'agent-rules': {
      const name = positional[0] || loadConfig().defaultApp;
      if (!name) die('Usage: node taskpilot.mjs agent-rules <app-name>  (or set defaultApp in config.json)');
      const { writeAgentRules } = await import('./lib/workspace.js');
      const { initWorkspace } = await import('./lib/workspace.js');
      const app = loadApps().find((a) => a.name.toLowerCase() === name.toLowerCase());
      if (!app) die(`App "${name}" is not registered.`);
      try { initWorkspace(app.path); } catch { /* ignore */ }
      const results = writeAgentRules(name);
      ok('Agent rules written:\n' + results.map((r) => `  • ${r.file} (${r.updated})`).join('\n'));
      break;
    }

    case 'help': {
      help();
      break;
    }

    default:
      die(`Unknown command: "${cmd}" — run node taskpilot.mjs help`);
  }
}

function describeResult(r) {
  if (!r) return '';
  if (r.message) return r.message;
  if (r.kind === 'paused') return 'Tool is paused.';
  if (r.type === 'question') return `Architect asked a question: "${r.question}" — answer with: taskpilot answer "..."`;
  if (r.type === 'task') return `New task created: ${r.task.id} → app "${r.task.app}"`;
  return JSON.stringify(r).slice(0, 300);
}

function status() {
  const cfg = loadConfig();
  const s = loadState();
  const tasks = loadTasks();
  const conv = loadConversation();
  const keyName = cfg.apiKeyEnv || defaultKeyEnvName(cfg.provider);
  console.log('\n══ TaskPilot Status ══');
  console.log(`Mode:       ${cfg.provider}${cfg.model ? ` (${cfg.model})` : ''}  ${s.paused ? '⏸️ PAUSED' : '▶️ running'}`);
  console.log(`API key:    ${cfg.provider === 'manual' ? '— (manual mode, not needed)' : getApiKey(cfg) ? `✅ ${keyName}` : `❌ missing (${keyName})`}`);
  console.log(`Apps:       ${loadApps().map((a) => a.name).join(', ') || '—'}`);
  console.log(`Tasks:      total ${tasks.length} — ${tasks.filter((t) => t.status === 'queued').length} queued, ${tasks.filter((t) => t.status === 'reported').length} reported, ${tasks.filter((t) => t.status === 'sent').length} sent, ${tasks.filter((t) => t.status === 'reviewed').length} reviewed`);
  console.log(`Conversation: ${conv.history.length} messages`);
  console.log(`Open question: ${s.pendingQuestion ? `"${s.pendingQuestion.question}" (answer with: answer "...")` : 'none'}`);
  console.log(`Ready report: ${s.readyReport ? `${s.readyReport.taskId} (copied to clipboard — paste into AI Studio)` : 'none'}`);
  console.log(`Dashboard:  http://127.0.0.1:${cfg.port}  (start: node server.mjs)`);
  console.log('');
}

function browserStart() {
  const cfg = loadConfig();
  const profile = path.join(DATA_DIR, 'browser-profile');
  const args = [`--remote-debugging-port=${cfg.cdpPort}`, `--user-data-dir=${profile}`, '--no-first-run', 'about:blank'];
  const tryBrowsers = ['msedge.exe', 'chrome.exe'];
  let launched = false;
  for (const exe of tryBrowsers) {
    try {
      execFile('cmd.exe', ['/c', 'start', 'TaskPilot', exe, ...args], { windowsHide: true });
      launched = true;
      break;
    } catch {
      // try next browser
    }
  }
  if (!launched) die('Could not launch Edge/Chrome — run manually:\n  start msedge --remote-debugging-port=' + cfg.cdpPort + ' --user-data-dir="' + profile + '"');
  ok([
    `Launching browser in tab-reading mode (port ${cfg.cdpPort}, isolated profile).`,
    '  Log in once to any site you need (e.g. aistudio.google.com) in THIS browser —',
    '  the profile will remember it. Then run: node taskpilot.mjs tabs',
  ].join('\n'));
}

async function doctor() {
  const cfg = loadConfig();
  const lines = [];
  const push = (icon, text) => lines.push(`${icon}  ${text}`);

  const nodeMajor = Number(process.versions.node.split('.')[0]);
  push(nodeMajor >= 18 ? '✅' : '❌', `Node.js ${process.versions.node} ${nodeMajor >= 18 ? '(OK, 18+ required)' : '(too old — 18+ required)'}`);

  const keySet = Boolean(getApiKey(cfg));
  push(
    cfg.provider === 'manual' ? 'ℹ️ ' : keySet ? '✅' : '⚠️ ',
    `Provider: ${cfg.provider} (${providerLabel(cfg)}) ${cfg.model ? `model: ${cfg.model}` : 'no model set'} ${cfg.provider === 'manual' ? '— manual mode, no key needed' : keySet ? `— key found (${cfg.apiKeyEnv || defaultKeyEnvName(cfg.provider)})` : `— key MISSING! Put "${cfg.apiKeyEnv || defaultKeyEnvName(cfg.provider)}" in .env or Dashboard → Settings`}`
  );

  const apps = loadApps();
  if (!apps.length) push('⚠️ ', 'No apps registered — run: app add <name> <path>');
  for (const a of apps) {
    push(fs.existsSync(a.path) ? '✅' : '❌', `App "${a.name}" → ${a.path}${fs.existsSync(a.path) ? '' : ' (path missing!)'}`);
  }

  try {
    const t = 'probe-' + Date.now();
    setClipboard(t);
    const got = getClipboard();
    push(got.trim() === t ? '✅' : '⚠️ ', 'Clipboard read/write works');
  } catch (err) {
    push('⚠️ ', `Clipboard check failed: ${err.message} (requires PowerShell)`);
  }

  try {
    await fetch(`http://127.0.0.1:${cfg.cdpPort}/json/version`, { signal: AbortSignal.timeout(1500) });
    push('✅', `Browser tab-reader port ${cfg.cdpPort} is up`);
  } catch {
    push('ℹ️', `Browser tab-reader port ${cfg.cdpPort} is off — when needed: browser start`);
  }

  try {
    await fetch(`http://127.0.0.1:${cfg.port}`, { signal: AbortSignal.timeout(1500) });
    push('✅', `Dashboard is running: http://127.0.0.1:${cfg.port}`);
  } catch {
    push('ℹ️', `Dashboard is off — start it: node server.mjs (port ${cfg.port})`);
  }

  if (cfg.provider !== 'manual') {
    try {
      const provider = getProvider(cfg);
      const models = await provider.listModels({ baseUrl: cfg.baseUrl, apiKey: getApiKey(cfg) });
      push('✅', `API connection OK — ${models.length} models available`);
    } catch (err) {
      push('⚠️ ', `API check failed: ${err.message}`);
    }
  }

  console.log('\n══ Doctor ══');
  for (const l of lines) console.log(l);
  console.log('');
}

function help() {
  console.log(`
══════════════════════ TaskPilot v2.0 ══════════════════════
Automation relay: Architect (any AI/model) ↔ GLM (ZCode executor)
────────────────────────────────────────────────────────────
Setup:
  init                        first-time setup (folders/config)
  doctor                      health check (node/key/apps/clipboard/ports)
  app add <name> <path>       register a project/app
  app list | app remove <name>

Command Bridge (browser ↔ desktop — needs: node server.mjs):
  endpoints                   list bridge endpoints
  send <endpoint> "text"      send a command (also --clipboard, --forward <id>,
                              --capture = read a desktop app's text, --wait = print reply)

Tasks:
  task add "..." --app <name>  prompt → task
  task list
  capture [--source user|architect] [--app name]
                              clipboard → task (user) / architect reply (architect)

Browser tab reader:
  browser start               launch Chrome/Edge in tab-reading mode
  tabs                        list all tabs
  tab-read <n>                read a tab's content
  tab-task <n> --app name     tab content → task

Architect / relay:
  cycle                       one relay cycle (reports ↔ architect)
  cycle --watch               auto-loop (pollMinutes interval)
  message "..."               send a message / project brief to the architect
  answer "..."                reply to the architect's open question
  models                      list models available to your key

Workspace handshake (Stage 3):
  watch                       watch .taskpilot/STATUS.json in all apps (agent DONE/ERROR → architect)
  agent-rules <app>           write/update .cursorrules + .roorules with the .taskpilot protocol

Control:
  status | pause | resume | doctor
  copy-report <id|latest>     copy a report to clipboard
  serve                       start dashboard (http://127.0.0.1:7860)

Guide: README-bn.md (বাংলা) — full step-by-step walkthrough.
════════════════════════════════════════════════════════════
`);
}

run().catch((err) => die(err.stack || err.message));
