import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { McpClient, textOf } from './mcp-client.mjs';

const script = fileURLToPath(new URL('../agent-bridge.mjs', import.meta.url));
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-resource-')));
const project = path.join(tmp, 'project one');
const other = path.join(tmp, 'project two');
const home = path.join(tmp, 'home');
const stateDir = path.join(home, 'resources');
for (const dir of [project, other]) fs.mkdirSync(dir);

const queue = path.join(tmp, 'queue.mjs'); // stands in for `codex queue`
fs.writeFileSync(queue, '');
const env = { ...process.env, AGENT_BRIDGE_HOME: home, AGENT_BRIDGE_CODEX_CMD: queue };
for (const key of ['CODEX_THREAD_ID', 'CLAUDECODE', 'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN', 'CLAUDE_PROJECT_DIR',
  'AGENT_BRIDGE_ROOT', 'AGENT_BRIDGE_DEPTH', 'AGENT_BRIDGE_AS', 'AGENT_BRIDGE_RUN', 'FORCE_COLOR']) delete env[key];
const codex = () => ({ ...env, CODEX_THREAD_ID: randomUUID() });

const children = new Set();
function start(args, { environment = env, cwd = project } = {}) {
  const child = spawn(process.execPath, [script, ...args], { cwd, env: environment, stdio: ['ignore', 'pipe', 'pipe'] });
  children.add(child);
  const run = { child, stdout: '', stderr: '' };
  child.stdout.setEncoding('utf8').on('data', d => { run.stdout += d; });
  child.stderr.setEncoding('utf8').on('data', d => { run.stderr += d; });
  run.done = new Promise(resolve => child.once('close', code => { children.delete(child); resolve({ code, stdout: run.stdout, stderr: run.stderr }); }));
  return run;
}
const cli = (args, options) => start(args, options).done;
async function agent(environment, ...args) {
  const { code, stdout, stderr } = await cli([...args, ...(args[0] === 'resources' ? [] : ['--as', 'codex'])], { environment });
  return stdout.trim() ? { code, ...JSON.parse(stdout) } : { code, error: stderr };
}
const resource = async (name, cwd = project) => JSON.parse((await cli(['resources'], { cwd })).stdout).resources.find(r => r.name === name);
async function until(check, what) {
  for (let i = 0; i < 150; i++) { if (await check()) return; await sleep(100); }
  assert.fail('timed out waiting for ' + what);
}
const newest = () => Math.max(...fs.readdirSync(stateDir).map(n => parseInt(n, 10)).filter(Number.isInteger));
const state = () => JSON.parse(fs.readFileSync(path.join(stateDir, newest() + '.json'), 'utf8'));
function rewrite(change) {
  const s = state();
  change(s);
  fs.writeFileSync(path.join(stateDir, newest() + 1 + '.json'), JSON.stringify(s));
}

const work = path.join(tmp, 'work.mjs');
fs.writeFileSync(work, `import fs from 'node:fs';
const [marker, log, ms] = process.argv.slice(2);
fs.mkdirSync(marker); // throws if someone else is inside
fs.appendFileSync(log, 'x');
setTimeout(() => fs.rmdirSync(marker), Number(ms));`);
const hammer = path.join(tmp, 'hammer.mjs');
fs.writeFileSync(hammer, `import { resourceProject } from ${JSON.stringify(pathToFileURL(path.join(path.dirname(script), 'resources.mjs')).href)};
const [cwd, name, times] = process.argv.slice(2);
const p = resourceProject(cwd, { alive: () => true });
const owner = { as: 'codex', session: name, name };
for (let i = 0; i < Number(times); i++) {
  const got = await p.acquire({ name }, owner);
  if (got.view.state !== 'held') throw Error('not held');
  p.release(name, owner);
}`);

async function group(tests) {
  const results = await Promise.allSettled(tests.map(async ([label, fn]) => { await fn(); console.log('ok    ' + label); }));
  results.forEach((r, i) => { if (r.status === 'rejected') console.log(`FAIL  ${tests[i][0]}\n      ${String(r.reason?.stack ?? r.reason).split('\n').slice(0, 8).join('\n      ')}`); });
  if (results.some(r => r.status === 'rejected')) process.exitCode = 1;
}

try {
  // On its own: it counts every change to the shared state.
  await group([['no update is lost when 6 processes change the state at once', async () => {
    const runs = Array.from({ length: 6 }, (_, i) => new Promise(resolve => {
      const child = spawn(process.execPath, [hammer, project, 'stress-' + i, '25'], { env, stdio: ['ignore', 'ignore', 'pipe'] });
      let err = '';
      child.stderr.on('data', d => { err += d; });
      child.once('close', code => resolve({ code, err }));
    }));
    for (const r of await Promise.all(runs)) assert.equal(r.code, 0, r.err);
    const s = state();
    assert.equal(s.seq, 150);
    assert.deepEqual(s.claims, []);
    const files = fs.readdirSync(stateDir);
    assert.ok(files.length <= 25 && files.filter(f => f.endsWith('.tmp')).length <= 2, files.join(' '));
  }]]);

  await group([
    ['run: 6 commands at once take turns, and exit codes pass through', async () => {
      const [marker, log] = [path.join(tmp, 'inside'), path.join(tmp, 'log')];
      const all = await Promise.all(Array.from({ length: 6 }, () => cli(['run', '--resource', 'slot', '--', process.execPath, work, marker, log, '100'])));
      for (const r of all) assert.equal(r.code, 0, r.stderr);
      assert.equal(fs.readFileSync(log, 'utf8'), 'xxxxxx');
      assert.equal((await cli(['run', '--resource', 'slot', '--', process.execPath, '-e', 'process.exit(7)'])).code, 7);
      const missing = await cli(['run', '--resource', 'slot', '--', 'no-such-program-here']);
      assert.equal(missing.code, 1);
      assert.match(missing.stderr, /Command not found/);
      assert.equal((await resource('slot')).state, 'free');
    }],

    ['run: a nested run and a run inside the session that holds it do not wait for themselves', async () => {
      const inner = ['run', '--resource', 'nest', '--wait', '5', '--', process.execPath, '-e', 'console.log("inner ran")'];
      const nested = await cli(['run', '--resource', 'nest', '--', process.execPath, script, ...inner]);
      assert.equal(nested.code, 0, nested.stderr);
      assert.match(nested.stdout, /inner ran/);
      const me = codex();
      assert.equal((await agent(me, 'acquire', '--resource', 'nest')).state, 'held');
      assert.equal((await cli(inner, { environment: me })).code, 0);
      assert.equal((await resource('nest')).state, 'held'); // still the session's
      const queued = codex();
      assert.equal((await agent(queued, 'acquire', '--resource', 'nest')).position, 1);
      const taken = start(inner, { environment: queued });
      await until(async () => (await resource('nest')).waiting[0]?.reason?.includes('inner ran'), 'the command to take its session\'s place');
      assert.equal((await resource('nest')).waiting.length, 1);
      taken.child.kill('SIGKILL');
      await taken.done;
      const blocked = await cli([...inner.slice(0, 4), '0', ...inner.slice(5)]);
      assert.equal(blocked.code, 75);
      assert.match(blocked.stderr, /not run/);
      assert.deepEqual((await resource('nest')).waiting, []);
    }],

    ['run: a killed command frees its resource', async () => {
      const held = start(['run', '--resource', 'crash', '--', process.execPath, '-e', 'setTimeout(() => {}, 4000)']);
      await until(async () => (await resource('crash'))?.state === 'held', 'the first command to hold it');
      held.child.kill('SIGKILL');
      const next = await cli(['run', '--resource', 'crash', '--wait', '10', '--', process.execPath, '-e', '']);
      assert.equal(next.code, 0, next.stderr);
    }],

    ['first come first served, priority, shared holders, and a note when your turn comes', async () => {
      const [a, b, c, d] = [codex(), codex(), codex(), codex()];
      for (const [who, name] of [[a, 'alpha'], [b, 'bravo'], [c, 'charlie'], [d, 'delta']]) await agent(who, 'join', '--name', name);
      assert.equal((await agent(a, 'acquire', '--resource', 'db', '--reason', 'migration')).state, 'held');
      const second = await agent(b, 'acquire', '--resource', 'db', '--shared');
      assert.deepEqual([second.code, second.state, second.position, second.heldBy[0].name, second.heldBy[0].reason], [75, 'queued', 1, 'alpha', 'migration']);
      await agent(c, 'acquire', '--resource', 'db');
      assert.equal((await agent(d, 'acquire', '--resource', 'db', '--shared', '--priority', 'high')).position, 1);
      assert.equal((await agent(b, 'acquire', '--resource', 'db', '--shared')).position, 2);

      const released = await agent(a, 'release', '--resource', 'db');
      assert.deepEqual(released.next, [{ resource: 'db', name: 'delta', told: true }, { resource: 'db', name: 'bravo', told: true }]);
      const [note] = JSON.parse((await cli(['inbox', '--as', 'codex'], { environment: b })).stdout);
      assert.match(note.message, /"db" is free and it is your turn/);
      assert.equal((await resource('db')).heldBy[1].confirmed, false);
      assert.equal((await agent(b, 'acquire', '--resource', 'db', '--shared')).state, 'held');
      assert.equal((await agent(c, 'acquire', '--resource', 'db')).position, 1);
      const late = await agent(codex(), 'acquire', '--resource', 'db', '--shared');
      assert.deepEqual([late.state, late.position], ['queued', 2]); // fits beside the holders, but charlie was first
      assert.match((await agent(b, 'acquire', '--resource', 'db')).error, /as shared. Release it first/);
      await agent(b, 'release', '--resource', 'db');
      await agent(d, 'release', '--resource', 'db');
      assert.equal((await agent(c, 'acquire', '--resource', 'db')).state, 'held');
      assert.match((await agent(a, 'release', '--resource', 'db')).error, /don't hold/);
    }],

    ['a lease that ran out goes to the next in line, and its old holder is told to stop', async () => {
      const [a, b] = [codex(), codex()];
      await agent(a, 'acquire', '--resource', 'lapse', '--minutes', '5');
      const renewed = await agent(a, 'renew', '--resource', 'lapse', '--minutes', '60');
      assert.ok(Date.parse(renewed.expires) > Date.now() + 55 * 60_000);
      await agent(b, 'acquire', '--resource', 'lapse');
      await until(async () => {
        rewrite(s => { const mine = s.claims.find(x => x.key.endsWith('/lapse') && x.who.session === a.CODEX_THREAD_ID); if (mine) mine.until = 0; });
        return (await agent(b, 'acquire', '--resource', 'lapse')).state === 'held';
      }, 'the lapsed lease to move on');
      assert.match((await agent(a, 'renew', '--resource', 'lapse')).error, /does\. If you were using it, stop/);
    }],

    ['a circle of waiting sessions is refused and names who holds what', async () => {
      const [a, b, c] = [codex(), codex(), codex()];
      for (const [who, name] of [[a, 'ring-a'], [b, 'ring-b'], [c, 'ring-c']]) await agent(who, 'acquire', '--resource', name);
      assert.equal((await agent(a, 'acquire', '--resource', 'ring-b')).state, 'queued');
      assert.equal((await agent(b, 'acquire', '--resource', 'ring-c')).state, 'queued');
      const refused = await agent(c, 'acquire', '--resource', 'ring-a');
      assert.equal(refused.code, 1);
      assert.match(refused.error, /Deadlock: waiting for "ring-a" would never end/);
      assert.equal((await resource('ring-a')).waiting.length, 0);
      const command = await cli(['run', '--resource', 'ring-a', '--as', 'codex', '--', process.execPath, '-e', ''], { environment: c });
      assert.match(command.stderr, /Deadlock/); // the session's own command counts as the session waiting
      await agent(c, 'release', '--resource', 'ring-c');
      assert.equal((await agent(b, 'acquire', '--resource', 'ring-c')).state, 'held');
    }],

    ['project names stay apart, machine: names are shared, and bad requests reserve nothing', async () => {
      const a = codex();
      await agent(a, 'acquire', '--resource', 'machine:gpu');
      await agent(a, 'acquire', '--resource', 'local-only');
      assert.equal((await resource('machine:gpu', other)).heldBy[0].project, 'project one');
      assert.equal(await resource('local-only', other), undefined);
      assert.match((await agent(a, 'acquire', '--resource', 'huge', '--min-free-gb', '999999')).error, /Not enough disk space/);
      assert.match((await agent(a, 'acquire', '--resource', '../x')).error, /lowercase resource name/);
      assert.match((await agent(a, 'acquire', '--resource', 'x', '--minutes', 'soon')).error, /minutes must be/);
      assert.match((await agent(a, 'acquire', '--resource', 'x', '--bogus', '1')).error, /Invalid or duplicate/);
      assert.match((await agent(env, 'acquire', '--resource', 'x')).error, /run --resource NAME/);
      assert.match((await agent({ ...a, AGENT_BRIDGE_DEPTH: '1' }, 'acquire', '--resource', 'x')).error, /headless/);
      for (const name of ['huge', 'x']) assert.equal(await resource(name), undefined);
    }],

    ['--force is for people', async () => {
      const a = codex();
      await agent(a, 'acquire', '--resource', 'stuck');
      assert.match((await cli(['release', '--resource', 'stuck', '--force'], { environment: codex() })).stderr, /Ask the user/);
      assert.equal((await cli(['release', '--resource', 'stuck', '--force'])).code, 0);
      assert.equal((await resource('stuck')).state, 'free');
    }],

    ['MCP: wait for a turn, and lose the lease when the session closes', async () => {
      const open = async () => {
        const client = new McpClient(process.execPath, [script, '--as', 'claude'], { cwd: project, env });
        await client.initialize();
        return client;
      };
      const [one, two] = [await open(), await open()];
      const call = async (client, tool, args) => { const r = await client.callTool(tool, args); return r.isError ? { error: textOf(r) } : JSON.parse(textOf(r)); };
      try {
        assert.equal((await call(one, 'acquire_resource', { name: 'mcp' })).state, 'held');
        const waiting = call(two, 'acquire_resource', { name: 'mcp', wait_seconds: 30 });
        await until(async () => (await resource('mcp')).waiting.length === 1, 'the second session to queue');
        assert.equal((await call(one, 'release_resource', { name: 'mcp' })).released, 'mcp');
        assert.equal((await waiting).state, 'held');
        assert.equal((await call(one, 'list_resources', {})).disk.freeGb > 0, true);
      } finally { await Promise.all([one.close(), two.close()]); }
      await until(async () => (await resource('mcp')).state === 'free', 'the closed session to lose its lease'); // its process is gone
    }],

    ['watch shows who holds and waits, and writes nothing', async () => {
      const viewer = start(['watch', '--last', '0']);
      await until(() => viewer.stdout.includes('watching for new messages'), 'the viewer');
      const a = codex();
      await agent(a, 'acquire', '--resource', 'seen', '--reason', 'load test');
      await until(() => /\[resource: seen\] held by codex session \w+ \(codex\) "load test"/.test(viewer.stdout), 'the lease in the viewer');
      await agent(a, 'release', '--resource', 'seen');
      await until(() => viewer.stdout.includes('[resource: seen] free'), 'the release in the viewer');
      viewer.child.kill();
      await viewer.done;
    }],

    ['MCP: a cancelled wait leaves no place in the queue behind', async () => {
      const client = new McpClient(process.execPath, [script, '--as', 'claude'], { cwd: project, env });
      try {
        await client.initialize();
        await agent(codex(), 'acquire', '--resource', 'cancel');
        client.send({ jsonrpc: '2.0', id: 'wait-1', method: 'tools/call', params: { name: 'acquire_resource', arguments: { name: 'cancel', wait_seconds: 60 } } });
        await until(async () => (await resource('cancel')).waiting.length === 1, 'the call to queue');
        client.notify('notifications/cancelled', { requestId: 'wait-1' });
        await until(async () => (await resource('cancel')).waiting.length === 0, 'the place to be given up');
      } finally { await client.close(); }
    }],
  ]);
  // Now that nothing else is running: looking is not touching.
  const look = () => fs.readdirSync(stateDir).map(n => n + fs.statSync(path.join(stateDir, n)).mtimeMs).sort();
  const before = look();
  await cli(['watch', '--once']);
  await cli(['resources']);
  assert.deepEqual(look(), before);

  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal((await cli(['--version'])).stdout.trim(), pkg.version);
} finally {
  for (const child of children) child.kill('SIGKILL');
  await sleep(200);
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
