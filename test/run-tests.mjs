#!/usr/bin/env node
// End-to-end tests: drive agent-bridge over MCP stdio, with fake `codex` and `claude` CLIs.
//   node test/run-tests.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { McpClient, textOf } from './mcp-client.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const bridge = path.resolve(here, '..', 'agent-bridge.mjs');
const fakeCodex = path.join(here, 'fake-codex.mjs');
const fakeClaude = path.join(here, 'fake-claude.mjs');

// realpath: macOS's temp folder is a symlink, and child processes report the resolved path.
const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-bridge-test-')));
const project = path.join(work, 'my project'); // a space in the path on purpose
const stateDir = path.join(work, 'state');
const logFile = path.join(work, 'calls.jsonl');
fs.mkdirSync(project);
fs.mkdirSync(stateDir);

const baseEnv = { ...process.env };
for (const key of Object.keys(baseEnv)) if (key.startsWith('AGENT_BRIDGE_')) delete baseEnv[key];
Object.assign(baseEnv, {
  AGENT_BRIDGE_HOME: path.join(work, 'private'),
  AGENT_BRIDGE_CODEX_CMD: fakeCodex,
  AGENT_BRIDGE_CLAUDE_CMD: fakeClaude,
  FAKE_LOG: logFile,
  FAKE_STATE_DIR: stateDir,
  CLAUDECODE: '1', // fake-claude refuses to run if this reaches it
});

const calls = (who) => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [])
  .filter((c) => !who || c.who === who);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const sessionOf = (text) => text.match(/session=(\S+)/)?.[1];

async function withBridge(as, extraEnv, fn, env = baseEnv) {
  const client = new McpClient(process.execPath, [bridge, '--as', as], { env: { ...env, ...extraEnv }, cwd: project });
  try {
    await client.initialize();
    await fn(client);
  } finally {
    await client.close();
  }
}

const ask = (client, tool, args, opts) => client.callTool(tool, { cwd: project, ...args }, opts);

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push(true);
    console.log(`ok    ${name}`);
  } catch (e) {
    results.push(false);
    console.log(`FAIL  ${name}\n      ${String(e.stack || e).split('\n').slice(0, 6).join('\n      ')}`);
  }
}

// ---------------------------------------------------------------------------------------------

await test('initialize and tools/list', () => withBridge('claude', {}, async (c) => {
  const init = c.responses[0].result;
  assert.equal(init.protocolVersion, '2025-06-18');
  assert.equal(init.serverInfo.name, 'agent-bridge');
  assert.match(init.instructions, /Codex/);
  const { tools } = await c.request('tools/list', {});
  assert.deepEqual(tools.map((t) => t.name), [
    'ask_codex', 'list_threads', 'read_thread', 'list_sessions', 'join_session', 'leave_session',
    'send_message', 'reply_message', 'inbox', 'wait_message', 'read_message', 'message_status',
    'acquire_resource', 'release_resource', 'renew_lease', 'list_resources',
  ]);
  assert.deepEqual(tools[0].inputSchema.required, ['message']);
}));

let firstSession;
await test('ask_codex starts a read-only Codex session in the project', () => withBridge('claude', {}, async (c) => {
  const r = await ask(c, 'ask_codex', { message: 'Please review src/app.js', thread: 'review' });
  const text = textOf(r);
  assert.ok(!r.isError, text);
  for (const s of ['FAKE-CODEX', 'turn=1', 'sandbox=read-only', 'gitcheck=skipped', 'resumed=false', 'new-session-intro=true', 'heard=[Please review src/app.js]']) {
    assert.ok(text.includes(s), `missing ${s} in: ${text}`);
  }
  assert.match(text, /thread "review" · turn 1\/12 · Codex · read-only/);
  firstSession = sessionOf(text);
  const call = calls('codex').at(-1);
  assert.equal(call.cwd, project);
  assert.equal(call.depth, '1');
  assert.ok(!call.argv.includes('resume'));
  assert.ok(fs.existsSync(path.join(project, '.agent-chat', '.gitignore')));
  assert.match(fs.readFileSync(path.join(project, '.agent-chat', 'review.md'), 'utf8'), /## Claude → Codex[\s\S]*Please review[\s\S]*## Codex → Claude/);
}));

await test('a follow-up in the same thread resumes the same Codex session', () => withBridge('claude', {}, async (c) => {
  const r = await ask(c, 'ask_codex', { message: 'What about the error handling?', thread: 'review' });
  const text = textOf(r);
  assert.ok(!r.isError, text);
  assert.equal(sessionOf(text), firstSession);
  for (const s of ['turn=2', 'resumed=true', 'new-session-intro=false', 'history=[Please review src/app.js | What about the error handling?]']) {
    assert.ok(text.includes(s), `missing ${s} in: ${text}`);
  }
  const { argv } = calls('codex').at(-1);
  assert.deepEqual(argv.slice(-3), ['resume', firstSession, '-']);
}));

await test('list_threads and read_thread', () => withBridge('claude', {}, async (c) => {
  const list = textOf(await ask(c, 'list_threads', {}));
  assert.match(list, /- review: 2 turn\(s\).*sessions with: Codex/);
  const transcript = textOf(await ask(c, 'read_thread', { thread: 'review' }));
  assert.equal((transcript.match(/## Claude → Codex/g) || []).length, 2);
  const short = textOf(await ask(c, 'read_thread', { thread: 'review', max_chars: 50 }));
  assert.match(short, /^\[Showing the last 50 of/);
  const missing = await ask(c, 'read_thread', { thread: 'nope' });
  assert.ok(missing.isError);
}));

await test('different threads get different sessions', () => withBridge('claude', {}, async (c) => {
  const text = textOf(await ask(c, 'ask_codex', { message: 'separate topic', thread: 'Other Topic' }));
  assert.ok(text.includes('turn=1') && text.includes('resumed=false'), text);
  assert.notEqual(sessionOf(text), firstSession);
  assert.ok(fs.existsSync(path.join(project, '.agent-chat', 'other-topic.md')));
}));

const nasty = 'quote " amp & pipe | pct %PATH% caret ^ lt < gt > bang !\nsecond line & echo PWNED > pwned.txt';
await test('shell metacharacters in a message reach Codex untouched', () => withBridge('claude', {}, async (c) => {
  const text = textOf(await ask(c, 'ask_codex', { message: nasty, thread: 'nasty' }));
  assert.ok(text.includes('heard=[second line & echo PWNED > pwned.txt]'), text);
  assert.ok(fs.readFileSync(path.join(project, '.agent-chat', 'nasty.md'), 'utf8').includes(nasty));
  assert.ok(!fs.existsSync(path.join(project, 'pwned.txt')));
}));

await test('write mode is refused unless the user allowed it', () => withBridge('claude', {}, async (c) => {
  const r = await ask(c, 'ask_codex', { message: 'fix it', mode: 'write' });
  assert.ok(r.isError);
  assert.match(textOf(r), /AGENT_BRIDGE_ALLOW_WRITE=1/);
}));

await test('write mode, when allowed, gives Codex workspace-write', () => withBridge('claude', { AGENT_BRIDGE_ALLOW_WRITE: '1' }, async (c) => {
  const text = textOf(await ask(c, 'ask_codex', { message: 'fix it', mode: 'write', thread: 'w' }));
  assert.ok(text.includes('sandbox=workspace-write') && text.includes('gitcheck=on'), text);
}));

await test('turn limit per thread', () => withBridge('claude', { AGENT_BRIDGE_MAX_TURNS: '2' }, async (c) => {
  assert.ok(!(await ask(c, 'ask_codex', { message: 'one', thread: 'limit' })).isError);
  assert.ok(!(await ask(c, 'ask_codex', { message: 'two', thread: 'limit' })).isError);
  const third = await ask(c, 'ask_codex', { message: 'three', thread: 'limit' });
  assert.ok(third.isError);
  assert.match(textOf(third), /limit of 2 turns/);
}));

await test('a Codex failure is reported and does not use up a turn', () => withBridge('claude', {}, async (c) => {
  const r = await ask(c, 'ask_codex', { message: 'FAKE:FAIL', thread: 'fail' });
  assert.ok(r.isError);
  assert.match(textOf(r), /Codex failed \(exit code 3\)/);
  assert.match(textOf(r), /simulated turn failure/);
  assert.match(fs.readFileSync(path.join(project, '.agent-chat', 'fail.md'), 'utf8'), /⚠ Codex didn't answer/);
  const next = textOf(await ask(c, 'ask_codex', { message: 'try again', thread: 'fail' }));
  assert.ok(next.includes('turn=1'), next);
}));

await test('reply is read from the JSON events if the -o file is missing', () => withBridge('claude', {}, async (c) => {
  const r = await ask(c, 'ask_codex', { message: 'FAKE:NO-OFILE', thread: 'events' });
  assert.ok(!r.isError, textOf(r));
  assert.match(textOf(r), /FAKE-CODEX/);
}));

await test('a timeout stops Codex and frees the thread', () => withBridge('claude', { AGENT_BRIDGE_TIMEOUT_SEC: '2' }, async (c) => {
  const r = await ask(c, 'ask_codex', { message: 'FAKE:SLEEP=20000', thread: 'slow' });
  assert.ok(r.isError);
  assert.match(textOf(r), /didn't answer within 2s/);
  const { pid } = calls('codex').at(-1);
  await sleep(1000);
  assert.ok(!isAlive(pid), `fake codex ${pid} still running`);
  assert.ok(!(await ask(c, 'ask_codex', { message: 'quick', thread: 'slow' })).isError);
}));

await test('cancelling a call stops Codex and sends no response', () => withBridge('claude', {}, async (c) => {
  const before = calls('codex').length;
  const pending = ask(c, 'ask_codex', { message: 'FAKE:SLEEP=20000', thread: 'cancel' }, { id: 999, timeoutMs: 8000 }).catch((e) => e);
  for (let i = 0; i < 50 && calls('codex').length === before; i++) await sleep(100);
  const { pid } = calls('codex').at(-1);
  c.notify('notifications/cancelled', { requestId: 999, reason: 'test' });
  await sleep(2000);
  assert.ok(!isAlive(pid), `fake codex ${pid} still running`);
  assert.ok(!c.responses.some((m) => m.id === 999), 'got a response to a cancelled request');
  assert.ok(!(await ask(c, 'ask_codex', { message: 'after cancel', thread: 'cancel' })).isError);
  await pending;
}));

await test('progress notifications while waiting', () => withBridge('claude', { AGENT_BRIDGE_PROGRESS_SEC: '1' }, async (c) => {
  const r = await ask(c, 'ask_codex', { message: 'FAKE:SLEEP=2500', thread: 'progress' }, { meta: { progressToken: 'tok-1' } });
  assert.ok(!r.isError, textOf(r));
  const progress = c.messages.filter((m) => m.method === 'notifications/progress' && m.params.progressToken === 'tok-1');
  assert.ok(progress.length >= 1, 'no progress notifications');
  assert.match(progress[0].params.message, /Waiting for Codex/);
}));

await test('a second call on a busy thread is refused', () => withBridge('claude', {}, async (c) => {
  const first = ask(c, 'ask_codex', { message: 'FAKE:SLEEP=2500', thread: 'busy' });
  await sleep(500);
  const second = await ask(c, 'ask_codex', { message: 'me too', thread: 'busy' });
  assert.ok(second.isError);
  assert.match(textOf(second), /Thread "busy" is busy: Claude is waiting on Codex/);
  assert.ok(!(await first).isError);
}));

for (const variant of ['CALLBACK', 'CALLBACK-NODEPTH']) {
  await test(`Codex can't call Claude back from inside its answer (${variant})`, () => withBridge('claude', {}, async (c) => {
    const claudeCallsBefore = calls('claude').length;
    const text = textOf(await ask(c, 'ask_codex', { message: `FAKE:${variant}`, thread: `cb-${variant.toLowerCase()}` }));
    assert.match(text, /callback=\[ERROR: Refused: you are answering a question from Claude right now/);
    assert.equal(calls('claude').length, claudeCallsBefore, 'Claude was started anyway');
  }));
}

await test("another session's call towards Claude doesn't block an unrelated Claude", async () => {
  // A live process that is not an ancestor of the bridge stands in for some other session's bridge
  // that is waiting on Claude right now.
  const { spawn } = await import('node:child_process');
  const other = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  const lock = path.join(project, '.agent-chat', 'inflight', 'someone-else.json');
  try {
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    fs.writeFileSync(lock, JSON.stringify({ id: 'x', from: 'codex', to: 'claude', thread: 'someone-else', pid: other.pid, started: Date.now(), timeoutMs: 600_000 }));
    await withBridge('claude', {}, async (c) => {
      const r = await ask(c, 'ask_codex', { message: 'unrelated question', thread: 'unrelated' });
      assert.ok(!r.isError, textOf(r));
      assert.match(textOf(r), /FAKE-CODEX/);
    });
  } finally {
    fs.rmSync(lock, { force: true });
    other.kill();
  }
});

await test('ask_claude runs a read-only Claude with no MCP servers, and resumes', () => withBridge('codex', {}, async (c) => {
  const { tools } = await c.request('tools/list', {});
  assert.equal(tools[0].name, 'ask_claude');
  const t1 = textOf(await ask(c, 'ask_claude', { message: 'Is this design sound?', thread: 'design' }));
  for (const s of ['FAKE-CLAUDE', 'turn=1', 'mode=dontAsk', 'strict=true', 'disallowed=["Edit","Write","NotebookEdit"]', '"Bash(git diff *)"', 'resumed=false']) {
    assert.ok(t1.includes(s), `missing ${s} in: ${t1}`);
  }
  assert.equal(calls('claude').at(-1).claudecode, null); // CLAUDECODE was stripped
  const t2 = textOf(await ask(c, 'ask_claude', { message: 'And the tests?', thread: 'design' }));
  assert.equal(sessionOf(t2), sessionOf(t1));
  assert.ok(t2.includes('resumed=true') && t2.includes('history=[Is this design sound? | And the tests?]'), t2);
}));

await test('Claude write mode and a custom tool list', () => withBridge('codex', {
  AGENT_BRIDGE_ALLOW_WRITE: 'yes', AGENT_BRIDGE_CLAUDE_TOOLS: 'Read, Bash(npm test *),Grep',
}, async (c) => {
  const text = textOf(await ask(c, 'ask_claude', { message: 'go', mode: 'write', thread: 'cw' }));
  assert.ok(text.includes('mode=acceptEdits') && text.includes('disallowed=[]'), text);
  assert.ok(text.includes('allowed=["Read","Bash(npm test *)","Grep"]'), text);
}));

await test('bad input is rejected with a clear message', () => withBridge('claude', {}, async (c) => {
  const expectError = async (args, pattern) => {
    const r = await c.callTool('ask_codex', args);
    assert.ok(r.isError, `expected an error for ${JSON.stringify(args)}`);
    assert.match(textOf(r), pattern);
  };
  await expectError({ message: 'x', thread: '../evil', cwd: project }, /Bad thread name/);
  await expectError({ message: 'x', thread: 'con', cwd: project }, /Bad thread name/);
  await expectError({ message: 'x', cwd: 'relative/dir' }, /absolute path/);
  await expectError({ message: 'x', cwd: path.join(work, 'missing') }, /not found/);
  await expectError({ message: '   ', cwd: project }, /message is required/);
  await expectError({ message: 'x', mode: 'admin', cwd: project }, /mode must be/);
  await assert.rejects(c.callTool('nope', {}), (e) => e.rpc.code === -32602);
  await assert.rejects(c.request('resources/list', {}), (e) => e.rpc.code === -32601);
}));

await test('a missing CLI gives an install hint', () => withBridge('claude', { AGENT_BRIDGE_CODEX_CMD: 'definitely-not-codex-xyz' }, async (c) => {
  const r = await ask(c, 'ask_codex', { message: 'hi', thread: 'missing' });
  assert.ok(r.isError);
  assert.match(textOf(r), /npm i -g @openai\/codex/);
}));

await test('doctor runs a two-turn check against both CLIs', () => {
  const dry = spawnSync(process.execPath, [bridge, 'doctor', '--dry-run'], { env: baseEnv, encoding: 'utf8' });
  assert.equal(dry.status, 0, dry.stdout + dry.stderr);
  const live = spawnSync(process.execPath, [bridge, 'doctor'], { env: baseEnv, encoding: 'utf8', timeout: 60_000 });
  assert.equal(live.status, 0, live.stdout + live.stderr);
  assert.match(live.stdout, /ok {4}Claude: answers and remembers earlier turns/);
  assert.match(live.stdout, /ok {4}Codex: answers and remembers earlier turns/);
});

if (process.platform === 'win32') {
  // How the real CLIs show up on Windows: npm's `codex.cmd` wrapper, and some other kind of .cmd.
  const shimDir = path.join(work, 'shimbin');
  fs.mkdirSync(path.join(shimDir, 'node_modules', 'fake-codex'), { recursive: true });
  fs.writeFileSync(path.join(shimDir, 'node_modules', 'fake-codex', 'codex.mjs'), `import ${JSON.stringify(pathToFileURL(fakeCodex).href)};\n`);
  fs.writeFileSync(path.join(shimDir, 'codex.cmd'), [
    '@ECHO off', 'GOTO start', ':find_dp0', 'SET dp0=%~dp0', 'EXIT /b', ':start', 'SETLOCAL', 'CALL :find_dp0', '',
    'IF EXIST "%dp0%\\node.exe" (', '  SET "_prog=%dp0%\\node.exe"', ') ELSE (', '  SET "_prog=node"', '  SET PATHEXT=%PATHEXT:;.JS;=;%', ')', '',
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\fake-codex\\codex.mjs" %*', '',
  ].join('\r\n'));
  fs.writeFileSync(path.join(shimDir, 'claude.cmd'), `@echo off\r\n"${process.execPath}" "${fakeClaude}" %*\r\n`);
  const shimEnv = { ...baseEnv };
  delete shimEnv.AGENT_BRIDGE_CODEX_CMD;
  delete shimEnv.AGENT_BRIDGE_CLAUDE_CMD;
  let originalPath = '';
  for (const key of Object.keys(shimEnv)) if (key.toUpperCase() === 'PATH') { originalPath = shimEnv[key]; delete shimEnv[key]; }
  shimEnv.Path = `${shimDir}${path.delimiter}${originalPath}`;

  await test('Windows: npm .cmd wrapper is run without cmd.exe; other .cmd files go through cmd.exe', () => {
    const dry = spawnSync(process.execPath, [bridge, 'doctor', '--dry-run'], { env: shimEnv, encoding: 'utf8' });
    assert.equal(dry.status, 0, dry.stdout + dry.stderr);
    // PATHEXT lists ".CMD", so the found name can come back as codex.CMD; Windows doesn't care.
    assert.match(dry.stdout, /Codex runs as: node ".*codex\.mjs" \(from codex\.cmd\)/i);
    assert.match(dry.stdout, /Claude runs as: cmd\.exe \/c ".*claude\.cmd"/i);
  });

  await test('Windows: conversations work through both kinds of .cmd, metacharacters intact', async () => {
    await withBridge('claude', {}, async (c) => {
      const text = textOf(await ask(c, 'ask_codex', { message: nasty, thread: 'win-codex' }));
      assert.ok(text.includes('heard=[second line & echo PWNED > pwned.txt]'), text);
    }, shimEnv);
    await withBridge('codex', {}, async (c) => {
      const t1 = textOf(await ask(c, 'ask_claude', { message: nasty, thread: 'win-claude' }));
      assert.ok(t1.includes('heard=[second line & echo PWNED > pwned.txt]'), t1);
      assert.ok(t1.includes('"Bash(git diff *)"') && t1.includes('strict=true'), t1);
      const t2 = textOf(await ask(c, 'ask_claude', { message: 'follow-up', thread: 'win-claude' }));
      assert.ok(t2.includes('resumed=true'), t2);
    }, shimEnv);
    assert.ok(!fs.existsSync(path.join(project, 'pwned.txt')));
  });
}

// ---------------------------------------------------------------------------------------------

const failed = results.filter((ok) => !ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
if (failed) {
  console.log(`Test files kept in ${work}`);
  process.exit(1);
}
fs.rmSync(work, { recursive: true, force: true });
