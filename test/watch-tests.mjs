import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';

const script = fileURLToPath(new URL('../agent-bridge.mjs', import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-watch-'));
const project = path.join(tmp, 'project one');
const chat = path.join(project, '.agent-chat');
fs.mkdirSync(chat, { recursive: true });

const env = { ...process.env, AGENT_BRIDGE_HOME: path.join(tmp, 'private') };
for (const key of ['FORCE_COLOR', 'NO_COLOR', 'AGENT_BRIDGE_DEPTH']) delete env[key];
process.env.AGENT_BRIDGE_HOME = env.AGENT_BRIDGE_HOME;
const { projectDir } = await import('../live.mjs');
const mailbox = projectDir(project).dir;
fs.mkdirSync(mailbox, { recursive: true });

const sides = { stores: { name: 'stores', as: 'claude' }, api: { name: 'api', as: 'codex' }, docs: { name: 'docs', as: 'claude' } };
function note(from, to, message, sent, extra = {}) {
  const id = randomUUID();
  fs.writeFileSync(path.join(mailbox, id + '.note'), JSON.stringify({ id, sent, from: sides[from], to: sides[to], message, ...extra }));
}
function run(args, environment = env) {
  return spawnSync(process.execPath, [script, 'watch', '--cwd', project, ...args], { env: environment, encoding: 'utf8', timeout: 10_000 });
}
const snapshot = () => fs.readdirSync(tmp, { recursive: true }).map(String).sort();
const ok = label => console.log('ok    ' + label);
let follower;

try {
  note('api', 'stores', 'second', '2026-01-01T10:01:00.000Z', { replyTo: randomUUID() });
  note('stores', 'api', 'first', '2026-01-01T10:00:00.000Z');
  note('docs', 'api', 'third', '2026-01-01T10:02:00.000Z');
  fs.writeFileSync(path.join(mailbox, 'sessions.json'), JSON.stringify([
    { ...sides.api, until: Date.now() + 60_000 },
    { ...sides.stores, until: Date.now() + 60_000, pid: process.pid },
    { ...sides.docs, until: 0, pid: process.pid },
  ]));
  fs.writeFileSync(path.join(chat, 'review.md'), 'old review text\n');

  const before = snapshot();
  const all = run(['--once']);
  assert.equal(all.status, 0, all.stderr);
  assert.ok(all.stdout.indexOf('first') < all.stdout.indexOf('second') && all.stdout.indexOf('second') < all.stdout.indexOf('third'));
  assert.match(all.stdout, /api \(codex\) -> stores \(claude\) {2}\(reply\)\n {2}second/);
  assert.match(all.stdout, /Registered sessions: api \(codex\), stores \(claude\)\n/);
  assert.match(all.stdout, /Review threads: review/);
  assert.ok(!all.stdout.includes('old review text') && !all.stdout.includes('\x1b'));
  assert.deepEqual(snapshot(), before);
  ok('history in order, active sessions only, and nothing written or marked as read');

  const limited = run(['--once', '--last', '1']).stdout;
  assert.ok(limited.includes('third') && !limited.includes('second'));
  const only = run(['--once', '--only', 'stores']).stdout;
  assert.ok(only.includes('first') && only.includes('second') && !only.includes('third'));
  assert.ok(run(['--once'], { ...env, FORCE_COLOR: '1' }).stdout.includes('\x1b[36mapi (codex)\x1b[0m'));
  ok('--last, --only and colour');

  for (const [args, error] of [[['--bogus', 'x'], /Invalid option/], [['--last', '-1'], /whole number/], [['--cwd', path.join(tmp, 'none')], /not found/]]) {
    const result = run(args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, error);
  }
  ok('bad options are refused');

  follower = spawn(process.execPath, [script, 'watch', '--cwd', project, '--last', '0'], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  let live = '';
  follower.stdout.setEncoding('utf8').on('data', d => { live += d; });
  const until = async (text) => {
    for (let i = 0; i < 100 && !live.includes(text); i++) await sleep(100);
    assert.ok(live.includes(text), `never saw ${JSON.stringify(text)} in:\n${live}`);
  };
  await until('watching for new messages');
  note('stores', 'api', 'fresh \x1b[2J\x07note مرحبا\nline two', new Date().toISOString());
  await until('  fresh [2Jnote مرحبا\n  line two');
  fs.appendFileSync(path.join(chat, 'review.md'), 'new review text\n');
  await until('[review: review]\nnew review text');
  assert.ok(!live.includes('old review text') && !live.includes('third') && !/[\x07\x1b]/.test(live));
  ok('new notes and review text appear live, with control characters removed');
} finally {
  if (follower) {
    const closed = new Promise(resolve => follower.once('close', resolve));
    follower.kill();
    await closed;
  }
  fs.rmSync(tmp, { recursive: true, force: true });
}
