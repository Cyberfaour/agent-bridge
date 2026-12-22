import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { McpClient, textOf } from './mcp-client.mjs';

const script = fileURLToPath(new URL('../agent-bridge.mjs', import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-live-'));
const project = path.join(tmp, 'project one');
const different = path.join(tmp, 'project two');
const home = path.join(tmp, 'private');
const queue = path.join(tmp, 'queue.mjs');
const log = path.join(tmp, 'queue.log');
const pipe = process.platform === 'win32' ? '\\\\.\\pipe\\agent-test-' + randomUUID() : path.join(tmp, 'notify.sock');
const token = randomUUID();
const codexId = randomUUID();
const env = { ...process.env, AGENT_BRIDGE_HOME: home, AGENT_BRIDGE_DEPTH: '0', AGENT_BRIDGE_CODEX_CMD: queue,
  AGENT_BRIDGE_CLAUDE_CMD: path.join(tmp, 'no-claude'), FAKE_QUEUE_LOG: log };
for (const key of ['CODEX_THREAD_ID', 'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN', 'AGENT_BRIDGE_ROOT', 'CLAUDE_PROJECT_DIR']) delete env[key];
const codexEnv = { ...env, CODEX_THREAD_ID: codexId };
const claudeEnv = { ...env, CLAUDE_CODE_MESSAGING_SOCKET: pipe, CLAUDE_CODE_MESSAGING_TOKEN: token };
for (const dir of [project, different]) fs.mkdirSync(dir);
fs.writeFileSync(queue, [
  "import fs from 'node:fs';",
  "if (process.argv[2] !== 'queue' || process.env.CLAUDE_CODE_MESSAGING_SOCKET || process.env.CLAUDE_CODE_MESSAGING_TOKEN || process.env.CODEX_THREAD_ID) process.exit(13);",
  "fs.appendFileSync(process.env.FAKE_QUEUE_LOG, JSON.stringify(process.argv.slice(2)) + '\\n');",
  "if (process.env.FAIL_NOTIFICATION) process.exit(1);",
].join('\n'));
const notices = [];
const server = net.createServer(s => {
  let data = '';
  s.setEncoding('utf8').on('data', part => { data += part; }).on('end', () => notices.push(data));
});
const clients = [];
async function open(as, environment) {
  const m = new McpClient(process.execPath, [script, '--as', as], { cwd: project, env: environment });
  clients.push(m);
  await m.initialize();
  return m;
}
async function call(client, tool, args = {}, expectedError) {
  const result = await client.callTool(tool, args);
  const content = textOf(result);
  if (expectedError) {
    assert.ok(result.isError, content);
    assert.match(content, expectedError);
  } else {
    assert.ok(!result.isError, content);
    return JSON.parse(content);
  }
}
function cli(environment, args, input, err) {
  const result = spawnSync(process.execPath, [script, ...args], { cwd: project, env: environment, encoding: 'utf8', input, timeout: 6000 });
  if (err) {
    assert.equal(result.status, 1);
    assert.match(result.stderr, err);
  } else {
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  }
}
const queueCalls = () => fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
const ok = label => console.log('ok    ' + label);

try {
  await new Promise((resolve, reject) => server.once('error', reject).listen(pipe, resolve));
  const codex = await open('codex', codexEnv);
  const other = await open('codex', { ...env, CODEX_THREAD_ID: randomUUID() });
  const claude = await open('claude', claudeEnv);
  cli(env, ['join', '--as', 'codex', '--name', 'octo'], '', /CODEX_THREAD_ID/);
  cli(env, ['listen', '--as', 'claude', '--name', 'cat'], '', /Claude Code Bash/);
  cli({ ...codexEnv, AGENT_BRIDGE_DEPTH: '1' }, ['join', '--as', 'codex', '--name', 'no'], '', /headless/);
  await call(codex, 'join_session', { name: '../x' }, /lowercase/);
  assert.equal(cli(codexEnv, ['join', '--as', 'codex', '--name', 'coordination']).name, 'coordination');
  await call(claude, 'join_session', { name: 'stores' });
  await call(other, 'join_session', { name: 'stores' }, /another session/);
  await call(codex, 'join_session', { name: 'newname' }, /Already registered/);
  assert.equal((await call(codex, 'list_sessions')).length, 2);
  assert.deepEqual(await call(codex, 'list_sessions', { cwd: different }), []);
  ok('explicit bindings, unique names, native identity, nested and project isolation');

  await call(codex, 'send_message', { to: 'absent', message: 'x' }, /unavailable/);
  await call(claude, 'send_message', { to: 'stores', message: 'x' }, /yourself/);
  await call(codex, 'ask_claude', { message: 'x' }, /live peer/);
  await call(codex, 'ask_claude', { target: 'stores', message: 'x', independent: true }, /live target/);
  await call(codex, 'read_message', { id: '../n' }, /UUID/);
  assert.equal(fs.existsSync(log), false);
  assert.equal(fs.existsSync(path.join(project, '.agent-chat')), false);
  ok('no fallback to a review, no self-send or project writes');

  const message = 'مرحباً, "private" | $(never-run) & %TEMP%\nsecond line';
  const waiting = call(claude, 'wait_message', { seconds: 8 });
  const sent = await call(codex, 'send_message', { to: 'stores', message });
  assert.equal((await waiting)[0].message, message);
  for (let i = 0; i < 50 && !notices.length; i++) await sleep(100);
  assert.equal(notices.length, 1);
  const [auth, line, trailing] = notices[0].split('\n');
  assert.deepEqual(JSON.parse(auth), { type: 'auth', token });
  const event = JSON.parse(line);
  assert.equal(event.type, 'user');
  assert.equal(event.message.role, 'user');
  assert.ok(event.message.content.includes('Agent Bridge peer note') && event.message.content.includes(sent.id));
  assert.ok(line.includes(sent.id) && !line.includes('never-run') && !line.includes(token));
  assert.equal(trailing, '');
  // The listener records the result just after we receive the bytes.
  for (let i = 0; i < 50 && (await call(codex, 'message_status', { id: sent.id })).notification === 'attempted'; i++) await sleep(100);
  assert.equal((await call(codex, 'message_status', { id: sent.id })).notification, 'socket-written');
  assert.equal((await call(codex, 'message_status', { id: sent.id })).readAt, null);
  await call(other, 'read_message', { id: sent.id }, /unavailable/);
  await call(codex, 'read_message', { id: sent.id }, /unavailable/);
  await call(other, 'message_status', { id: sent.id }, /unavailable/);
  assert.equal(cli(claudeEnv, ['read', '--as', 'claude', '--id', sent.id]).message, message);
  assert.ok((await call(codex, 'message_status', { id: sent.id })).readAt);
  assert.deepEqual(await call(claude, 'inbox'), []);
  ok('authenticated Claude notice, Unicode text, correct recipient and separate read receipt');

  // On Windows a file can't be replaced while another process reads it. Checking the status of a
  // note at the wrong moment used to stop the listener for good.
  for (let i = 0; i < 12; i++) {
    const { id } = await call(codex, 'send_message', { to: 'stores', message: 'busy ' + i });
    const deadline = Date.now() + 8000;
    let state;
    do state = (await call(codex, 'message_status', { id })).notification; while (state !== 'socket-written' && Date.now() < deadline);
    assert.equal(state, 'socket-written');
    cli(claudeEnv, ['read', '--as', 'claude', '--id', id]);
  }
  ok('the listener survives status checks at any moment');
  notices.length = 1;

  const reply = cli(claudeEnv, ['reply', '--as', 'claude', '--id', sent.id], message);
  assert.equal(reply.notification, 'queued');
  const [args] = queueCalls();
  assert.deepEqual(args.slice(0, 4), ['queue', '--thread', codexId, '--message']);
  assert.equal(args.length, 5);
  assert.ok(args[4].includes(reply.id) && !args[4].includes('never-run'));
  assert.equal((await call(codex, 'read_message', { id: reply.id })).replyTo, sent.id);
  assert.deepEqual(await call(codex, 'wait_message', { seconds: 1 }), []);
  assert.equal(notices.length, 1);
  ok('CLI reply to MCP sender, exact Codex UUID, no resume, duplicate or content on argv');

  cli({ ...claudeEnv, FAIL_NOTIFICATION: '1' }, ['send', '--as', 'claude', '--to', 'coordination'], 'still available', /notification failed/);
  const [failed] = await call(codex, 'inbox');
  assert.equal(failed.notification, 'failed');
  assert.equal(failed.message, 'still available');
  assert.equal(queueCalls().length, 2);
  await call(codex, 'leave_session');
  await call(other, 'join_session', { name: 'coordination' });
  await call(claude, 'reply_message', { id: sent.id, message: 'private' }, /unavailable/);
  assert.equal(queueCalls().length, 2);
  assert.deepEqual(await call(other, 'inbox'), []);
  ok('failed notifications stay visible and replies never follow a reassigned name');

  const root = path.join(home, 'live');
  const folder = path.join(root, fs.readdirSync(root)[0]);
  const registry = path.join(folder, 'sessions.json');
  const data = JSON.parse(fs.readFileSync(registry, 'utf8'));
  data.find(r => r.name === 'coordination').until = 0;
  fs.writeFileSync(registry, JSON.stringify(data));
  await call(claude, 'send_message', { to: 'coordination', message: 'expired' }, /expired/);
  await call(claude, 'leave_session');
  assert.deepEqual(await call(codex, 'list_sessions'), []);
  for (const f of fs.readdirSync(folder)) {
    const text = fs.readFileSync(path.join(folder, f), 'utf8');
    assert.ok(!text.includes(token) && !text.includes(pipe));
  }
  assert.deepEqual(fs.readdirSync(project), []);
  ok('lease expiry, clean leave, no socket credentials persisted');
} finally {
  await Promise.all(clients.map(client => client.close()));
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}
