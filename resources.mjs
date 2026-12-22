// Cooperative leases on named resources (a build slot, a test database) shared by local sessions.
// All state is one small JSON document, kept as numbered versions. A writer publishes version n+1
// with a hard link, which fails if another process got there first, so there is no lock to go stale.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { identity, patiently, projectDir } from './live.mjs';

const MINUTE = 60_000;
const GB = 1024 ** 3;
const KEEP = 20; // old versions left behind for slow readers and writers
const POLL_MS = 500;
const OFFER_MS = 5 * MINUTE; // how long a turn waits for a session that isn't polling
const TICKET_MS = 60 * MINUTE; // how long a place in the queue lasts without asking again
const BEAT_MS = 5 * MINUTE; // a `run` command renews well inside this
const FORGET_MS = 30 * 24 * 60 * MINUTE;
const NAME = /^(machine:)?[a-z][a-z0-9_-]{0,47}$/;
const RANK = { high: 2, normal: 1, low: 0 };

// ---------------------------------------------------------------------------------------------
// Versioned state

function openStore(dir) {
  const versions = () => {
    try { return fs.readdirSync(dir).map(n => /^(\d+)\.json$/.exec(n)).filter(Boolean).map(m => Number(m[1])); }
    catch (e) { if (e.code === 'ENOENT') return []; throw e; }
  };
  const latest = () => Math.max(0, ...versions());
  const file = n => path.join(dir, `${n}.json`);

  function read() {
    for (let i = 0; ; i++) {
      const version = latest();
      if (!version) return { version, state: { seq: 0, claims: [], known: {} } };
      try { return { version, state: JSON.parse(patiently(() => fs.readFileSync(file(version), 'utf8'))) }; }
      catch (e) { if (e.code !== 'ENOENT' || i > 50) throw e; } // replaced and tidied away while we looked
    }
  }

  // Leftovers do no harm, and the change itself is already saved, so never fail over one.
  const tidy = f => { try { fs.rmSync(f, { force: true }); } catch { /* in use; the next writer removes it */ } };

  function commit(version, state) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = path.join(dir, `${randomUUID()}.tmp`);
    fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600, flag: 'wx' });
    try { fs.linkSync(tmp, file(version)); }
    catch (e) {
      // Windows can also refuse for a moment while another program has the file open.
      if (['EEXIST', 'EPERM', 'EBUSY', 'EACCES'].includes(e.code)) return e;
      throw e;
    } finally { tidy(tmp); }
    const all = versions();
    const newest = Math.max(...all);
    // A version is only removed once it is KEEP behind. If we are that far behind, ours may have
    // filled the gap left by a removed one instead of being next in line, so do the work again.
    if (newest >= version + KEEP) return Error('fell behind');
    for (const n of all) if (n <= newest - KEEP) tidy(file(n));
    return null;
  }

  // Runs the change on the latest state and publishes it, or runs it again if someone else was first.
  function update(change) {
    const deadline = Date.now() + 10_000;
    for (;;) {
      const { version, state } = read();
      const before = JSON.stringify(state);
      const result = change(state);
      if (JSON.stringify(state) === before) return result;
      const problem = commit(version + 1, state);
      if (!problem) return result;
      if (Date.now() > deadline) throw Error(`Could not save to ${dir}: ${problem.message}`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2 + Math.random() * 20);
    }
  }
  return { read, update };
}

// ---------------------------------------------------------------------------------------------
// Rules. A claim is queued, offered (its turn has come, not yet confirmed) or held.

const conflict = (a, b) => !(a.shared && b.shared);
const order = (a, b) => RANK[b.priority] - RANK[a.priority] || a.seq - b.seq;
const label = c => c.key.slice(c.key.indexOf('/') + 1);

/** Drop claims that ran out or whose process ended, then give free resources to the next in line. */
function settle(state, alive, now = Date.now()) {
  state.claims = state.claims.filter(c => c.until > now && (!c.pid || alive(c.pid)));
  for (const [key, used] of Object.entries(state.known)) if (used < now - FORGET_MS) delete state.known[key];
  const offered = [];
  for (const key of new Set(state.claims.map(c => c.key))) {
    const here = state.claims.filter(c => c.key === key);
    const holders = here.filter(c => c.state !== 'queued');
    for (const c of here.filter(x => x.state === 'queued').sort(order)) {
      if (holders.some(h => conflict(h, c))) break; // strict order: nobody overtakes the head of the queue
      c.state = 'offered';
      c.since = now;
      if (!c.run) c.until = now + OFFER_MS;
      holders.push(c);
      offered.push(c);
    }
  }
  return offered;
}

const blockers = (state, t) => state.claims.filter(c => c !== t && c.key === t.key && conflict(c, t)
  && (c.state !== 'queued' || order(c, t) < 0));

/**
 * Would waiting for this ticket close a circle of sessions that all wait for each other?
 * A command under `run` is its own party, so two of them in one session simply take turns, but the
 * session that started it counts as waiting too.
 */
function circle(state, ticket) {
  const party = c => (c.root ? 'run:' + c.root : 'session:' + c.who.session);
  const start = new Set([party(ticket), 'session:' + ticket.who.session]);
  const waits = node => state.claims.filter(c => c.state === 'queued' && (party(c) === node || 'session:' + c.who.session === node));
  const seen = new Set();
  function follow(tickets, trail) {
    for (const t of tickets) {
      for (const b of blockers(state, t)) {
        const node = party(b);
        const step = [...trail, { waiting: t, blocker: b }];
        if (start.has(node)) return step;
        if (seen.has(node)) continue;
        seen.add(node);
        const found = follow(waits(node), step);
        if (found) return found;
      }
    }
    return null;
  }
  return follow([...new Set([...start].flatMap(waits))], []);
}

function checkedName(name) {
  if (typeof name !== 'string' || !NAME.test(name)) {
    throw Error('Use a lowercase resource name such as build or test-db. Put machine: in front to share it with every project on this computer.');
  }
  return name;
}

function checkedNumber(value, fallback, min, max, what) {
  const n = value ?? fallback;
  if (typeof n !== 'number' || !Number.isFinite(n) || n < min || n > max) throw Error(`${what} must be a number from ${min} to ${max}.`);
  return n;
}

// ---------------------------------------------------------------------------------------------

export function resourceProject(cwd, { alive, nameOf = () => null }) {
  const { root, dir, home } = projectDir(cwd);
  const project = path.basename(dir);
  const store = openStore(path.join(home, 'resources'));
  const keyOf = name => (checkedName(name).startsWith('machine:') ? 'machine/' : project + '/') + name;
  const visible = key => key.startsWith('machine/') || key.startsWith(project + '/');
  const same = owner => c => (owner.run ? c.run === owner.run : !c.run && c.who.session === owner.session);
  const title = who => nameOf(who.as, who.session) ?? who.name;
  const iso = ms => new Date(ms).toISOString();

  const person = c => ({
    name: title(c.who), agent: c.who.as ?? undefined, ...(c.key.startsWith('machine/') ? { project: c.who.project } : {}),
    mode: c.shared ? 'shared' : 'exclusive', since: iso(c.since), reason: c.reason,
  });
  const holder = c => ({ ...person(c), expires: iso(c.until), ...(c.state === 'offered' ? { confirmed: false } : {}), ...(c.run ? { command: true } : {}) });
  const queueOf = (state, key) => state.claims.filter(c => c.key === key && c.state === 'queued').sort(order);
  const holdersOf = (state, key) => state.claims.filter(c => c.key === key && c.state !== 'queued');

  function disk() {
    const s = fs.statfsSync(root);
    const freeGb = Math.round((s.bavail * s.bsize) / GB * 10) / 10;
    const lowBelowGb = Number(process.env.AGENT_BRIDGE_LOW_DISK_GB || 10);
    return { freeGb, lowBelowGb, low: freeGb < lowBelowGb };
  }
  function requireDisk(gb) {
    if (gb === undefined) return;
    checkedNumber(gb, undefined, 0, 1e6, 'min_free_gb');
    const { freeGb } = disk();
    if (freeGb < gb) throw Error(`Not enough disk space: ${freeGb} GB free where the project is, ${gb} GB asked for. Nothing was reserved.`);
  }

  function describe(state, c, extra = {}) {
    const name = label(c);
    if (c.state === 'held') return { resource: name, state: 'held', mode: c.shared ? 'shared' : 'exclusive', expires: iso(c.until), ...extra };
    return { resource: name, state: 'queued', position: queueOf(state, c.key).indexOf(c) + 1, heldBy: holdersOf(state, c.key).map(holder), ...extra };
  }

  /** Change the state. Returns the result plus the sessions whose turn came because of it. */
  function change(mutate) {
    let offered;
    const result = store.update(state => {
      offered = settle(state, alive);
      const value = mutate(state);
      offered.push(...settle(state, alive));
      return value;
    });
    return { result, offered: offered.map(c => ({ id: c.id, resource: label(c), who: c.who, run: !!c.run })) };
  }

  function attempt(state, owner, want, now = Date.now()) {
    const { name, key, shared, leaseMs } = want;
    const covers = state.claims.find(c => c.key === key && c.state !== 'queued' && owner.covers?.(c));
    if (covers) {
      if (covers.shared && !shared) throw Error(`This session holds "${name}" as shared and the command needs it exclusively. Release it first.`);
      covers.state = 'held';
      covers.until = Math.max(covers.until, now + BEAT_MS);
      return { id: covers.id, view: describe(state, covers), covered: true };
    }
    let mine = state.claims.find(c => c.key === key && same(owner)(c));
    if (mine && mine.shared !== shared) {
      throw Error(`You already ${mine.state === 'queued' ? 'queued for' : 'hold'} "${name}" as ${mine.shared ? 'shared' : 'exclusive'}. Release it first, then ask again.`);
    }
    let extra;
    if (!mine) {
      const others = Object.keys(state.known).filter(visible).map(k => k.slice(k.indexOf('/') + 1));
      if (!(key in state.known) && others.length) extra = { note: `"${name}" is a new name here. Names already in use: ${others.sort().join(', ')}.` };
      mine = {
        id: randomUUID(), key, state: 'queued', shared, priority: want.priority, seq: ++state.seq, since: now,
        until: now + (owner.run ? BEAT_MS : TICKET_MS), reason: want.reason,
        who: { as: owner.as, session: owner.session, name: owner.name, project: path.basename(root) },
        ...(owner.pid ? { pid: owner.pid } : {}), ...(owner.run ? { run: owner.run, root: owner.root } : {}),
      };
      // A command started by a session that is already in the queue takes over that place.
      const place = owner.run && state.claims.find(c => c.key === key && c.state === 'queued' && !c.run && c.who.session === owner.session);
      if (place) {
        Object.assign(mine, { seq: place.seq, priority: place.priority });
        state.claims = state.claims.filter(c => c !== place);
      }
      state.claims.push(mine);
      settle(state, alive, now);
      const loop = mine.state === 'queued' && circle(state, mine);
      if (loop) {
        const steps = loop.map(({ waiting, blocker }) => `${title(waiting.who)} would wait for "${label(waiting)}" (${title(blocker.who)})`);
        throw Error(`Deadlock: waiting for "${name}" would never end. ${steps.join(', then ')}. Release what you hold, or finish that first, then ask again.`);
      }
    }
    if (mine.state === 'queued') {
      const ttl = owner.run ? BEAT_MS : TICKET_MS;
      if (mine.until < now + ttl * 0.75) mine.until = now + ttl;
    } else {
      mine.state = 'held';
      mine.until = Math.max(mine.until, now + leaseMs);
      state.known[key] = now;
    }
    return { id: mine.id, view: describe(state, mine, extra) };
  }

  async function acquire(args, owner, { ctx, onWait, waitMs } = {}) {
    const want = {
      name: checkedName(args.name), key: keyOf(args.name), shared: args.mode === 'shared', priority: args.priority ?? 'normal',
      leaseMs: owner.run ? BEAT_MS : checkedNumber(args.minutes, 30, 1, 480, 'minutes') * MINUTE,
      reason: args.reason?.trim().slice(0, 300) || undefined,
    };
    if (!Object.hasOwn(RANK, want.priority)) throw Error('priority must be low, normal or high.');
    if (!['exclusive', 'shared', undefined].includes(args.mode)) throw Error('mode must be exclusive or shared.');
    const limit = waitMs ?? checkedNumber(args.wait_seconds, 0, 0, 120, 'wait_seconds') * 1000;
    const before = store.read().state.claims.some(c => c.key === want.key && same(owner)(c));
    const started = performance.now();
    let note;
    let told = false;
    const next = [];
    for (;;) {
      try { requireDisk(args.min_free_gb); }
      catch (e) { if (told && !before) drop(want.key, owner); throw e; }
      const { result: got, offered } = change(state => attempt(state, owner, want));
      next.push(...offered.filter(o => o.id !== got.id));
      note ??= got.view.note;
      if (ctx?.cancelled) {
        // Nobody will see this answer, so don't leave a claim behind that the caller doesn't know about.
        if (!before) drop(want.key, owner);
        throw Error('Cancelled.');
      }
      if (got.view.state === 'held') return { ...got, offered: next, view: { ...got.view, ...(note ? { note } : {}) } };
      if (!told) { told = true; onWait?.(got.view); }
      const left = limit - (performance.now() - started);
      if (left <= 0) {
        return { ...got, offered: next, view: { ...got.view, ...(note ? { note } : {}), next: 'You keep your place for an hour. Call acquire_resource again to wait, or release_resource to leave the queue. Do not use the resource yet.' } };
      }
      await sleep(Math.min(POLL_MS, left));
    }
  }

  function drop(key, owner) {
    return change(state => {
      const mine = state.claims.find(c => c.key === key && same(owner)(c));
      state.claims = state.claims.filter(c => c !== mine);
      return mine;
    });
  }

  function release(name, owner) {
    const key = keyOf(name);
    const { result: mine, offered } = drop(key, owner);
    if (!mine) throw Error(`You don't hold "${name}" and aren't waiting for it. If you held it, the lease ran out.`);
    return { released: name, was: mine.state, offered };
  }

  function renew(args, owner) {
    const key = keyOf(args.name);
    const minutes = checkedNumber(args.minutes, 30, 1, 480, 'minutes');
    return change(state => {
      const mine = state.claims.find(c => c.key === key && same(owner)(c) && c.state !== 'queued');
      if (!mine) {
        const now = holdersOf(state, key).map(c => title(c.who)).join(', ');
        throw Error(`You don't hold "${args.name}"${now ? `; ${now} does` : ''}. If you were using it, stop: the lease ran out and someone else may have used it since.`);
      }
      mine.state = 'held';
      mine.until = Date.now() + minutes * MINUTE;
      return describe(state, mine);
    }).result;
  }

  /** Extend a claim a running command depends on. False if it is gone. */
  const beat = id => change(state => {
    const c = state.claims.find(x => x.id === id);
    if (c) c.until = Math.max(c.until, Date.now() + BEAT_MS);
    return !!c;
  }).result;

  function free(name) {
    const key = keyOf(name);
    const { result, offered } = change(state => {
      const out = holdersOf(state, key);
      state.claims = state.claims.filter(c => !out.includes(c));
      return out.map(c => title(c.who));
    });
    if (!result.length) throw Error(`Nobody holds "${name}".`);
    return { freed: name, tookFrom: result, offered };
  }

  /** What everyone sees. Never writes. */
  function list() {
    const { state } = store.read();
    settle(state, alive);
    const keys = [...new Set([...Object.keys(state.known), ...state.claims.map(c => c.key)])].filter(visible).sort();
    return {
      disk: disk(),
      resources: keys.map(key => {
        const holders = holdersOf(state, key);
        return {
          name: key.slice(key.indexOf('/') + 1), state: holders.length ? 'held' : 'free', heldBy: holders.map(holder),
          waiting: queueOf(state, key).map((c, i) => ({ position: i + 1, ...person(c), ...(c.priority === 'normal' ? {} : { priority: c.priority }) })),
        };
      }),
    };
  }
  return { acquire, release, renew, beat, free, list };
}

// ---------------------------------------------------------------------------------------------
// Who is asking

// An MCP server without its host's session variables still belongs to exactly one session, so it can
// stand in for it. Its claims end with the process.
const PROCESS_SESSION = 'process-' + randomUUID();

function sessionOwner(as, nameOf, server) {
  try {
    const session = identity(as);
    return { as, session, name: nameOf(as, session) ?? `${as} session ${session.slice(0, 8)}` };
  } catch (e) {
    if (server) return { as, session: PROCESS_SESSION, name: `${as} session (process ${process.pid})`, pid: process.pid };
    throw Error(e.message + ' To hold a resource just while one command runs, use: run --resource NAME -- COMMAND');
  }
}

export function resourceTools(cwd, script) {
  const name = { type: 'string', pattern: NAME.source, description: 'Such as "build" or "test-db". Use the name others use; see list_resources. "machine:NAME" is shared with every project on this computer.' };
  const minutes = { type: 'number', minimum: 1, maximum: 480, description: 'Lease length. Default 30. Renew before it runs out.' };
  const tool = (key, description, args, required, hints = {}) => ({
    name: key, description,
    inputSchema: { type: 'object', properties: { ...args, cwd }, required, additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false, ...hints },
  });
  return [
    tool('acquire_resource',
      'Reserve something other sessions also use (a build slot, a test database, a port) before using it. Returns state "held" when it is yours. "queued" means wait: do not use it yet. Asking again keeps your place, or renews a lease you hold. Release it as soon as you are done. '
        + `For a single command, don't call this; run it as: node "${script}" run --resource NAME -- COMMAND. That waits, holds the resource and releases it by itself.`,
      {
        name,
        mode: { type: 'string', enum: ['exclusive', 'shared'], description: 'Default exclusive. Shared holders can overlap with each other only.' },
        wait_seconds: { type: 'number', minimum: 0, maximum: 120, description: 'How long to wait for your turn in this call. Default 0.' },
        minutes,
        priority: { type: 'string', enum: ['low', 'normal', 'high'], description: 'Default normal. First come, first served within a priority. Use high only if the user asked for it.' },
        min_free_gb: { type: 'number', minimum: 0, description: 'Refuse if the project\'s drive has less free space than this.' },
        reason: { type: 'string', maxLength: 300, description: 'Shown to the others.' },
      }, ['name'], { idempotentHint: true }),
    tool('release_resource', 'Give up a resource you hold, or leave its queue. The next session in line gets it.', { name }, ['name']),
    tool('renew_lease', 'Extend a lease you hold, counted from now. If it already ran out this fails: stop using the resource and acquire it again.', { name, minutes }, ['name'], { idempotentHint: true }),
    tool('list_resources', 'Show who holds and who waits for each resource, and the free disk space.', {}, [], { readOnlyHint: true }),
  ];
}

export const isResourceTool = name => ['acquire_resource', 'release_resource', 'renew_lease', 'list_resources'].includes(name);

/** `live` is the project's live routing: it knows session names and can tell a session its turn came. */
export async function invokeResource(cwd, as, tool, args, { live, alive, depth, server = false, ctx }) {
  if (depth > 0) throw Error('Resources are unavailable to a headless review.');
  const project = resourceProject(cwd, { alive, nameOf: live.nameOf });
  if (tool === 'list_resources') return project.list();
  const owner = sessionOwner(as, live.nameOf, server);
  if (tool === 'acquire_resource') {
    const { view, offered } = await project.acquire(args, owner, { ctx });
    await tellNext(offered, as, live);
    return view;
  }
  if (tool === 'renew_lease') return project.renew(args, owner);
  const { offered, ...result } = project.release(args.name, owner);
  return { ...result, ...(await tellNext(offered, as, live)) };
}

/** Best effort: a waiting session that isn't polling learns its turn came from a live note. */
async function tellNext(offered, as, live) {
  const next = [];
  for (const { resource, who, run } of offered) {
    const to = live.nameOf(who.as, who.session);
    let told = run; // a waiting command notices by itself
    if (!run && to) {
      try {
        await live.invoke(as, 'send_message', { to, message: `"${resource}" is free and it is your turn. Call acquire_resource within 5 minutes to confirm, or release_resource to pass.` });
        told = true;
      } catch { /* not registered, or no notification possible; they will see it when they ask */ }
    }
    next.push({ resource, name: to ?? who.name, told });
  }
  return next.length ? { next } : {};
}

// ---------------------------------------------------------------------------------------------
// Command line

export const resourceCommands = { acquire: 'acquire_resource', release: 'release_resource', renew: 'renew_lease', resources: 'list_resources', run: null };

const FLAGS = {
  acquire: ['wait', 'minutes', 'priority', 'min-free-gb', 'reason', 'shared'], release: ['force'], renew: ['minutes'], resources: [],
  run: ['wait', 'priority', 'min-free-gb', 'reason', 'shared'],
};

function parse(verb, argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i].slice(2);
    const known = ['as', 'cwd', ...(verb === 'resources' ? [] : ['resource']), ...FLAGS[verb]];
    if (!argv[i].startsWith('--') || !known.includes(key) || key in opts) throw Error('Invalid or duplicate option ' + argv[i]);
    if (key === 'shared' || key === 'force') { opts[key] = true; continue; }
    if (argv[++i] === undefined) throw Error(`--${key} needs a value.`);
    opts[key] = ['wait', 'minutes', 'min-free-gb'].includes(key) ? Number(argv[i]) : argv[i];
  }
  if (verb !== 'resources' && !opts.resource) throw Error('Name the resource with --resource NAME.');
  return opts;
}

const agentShell = () => process.env.CODEX_THREAD_ID || process.env.CLAUDECODE || process.env.CLAUDE_CODE_MESSAGING_SOCKET;

export async function resourceCli([verb, ...argv], { live, alive, depth, launch, resolveCwd }) {
  const split = verb === 'run' ? argv.indexOf('--') : -1;
  const opts = parse(verb, split < 0 ? argv : argv.slice(0, split));
  const cwd = resolveCwd(opts.cwd);
  const routing = live(cwd);
  const args = {
    name: opts.resource, mode: opts.shared ? 'shared' : 'exclusive', wait_seconds: opts.wait, minutes: opts.minutes,
    priority: opts.priority, min_free_gb: opts['min-free-gb'], reason: opts.reason,
  };
  if (verb === 'run') {
    const command = split < 0 ? [] : argv.slice(split + 1);
    if (!command.length) throw Error('Put the command after --, for example: run --resource build -- npm run build');
    return run(resourceProject(cwd, { alive, nameOf: routing.nameOf }), args, command, { opts, routing, launch, depth });
  }
  if (opts.force) {
    if (agentShell()) throw Error('--force takes a resource away from whoever holds it, so it is for people. Ask the user to run this in their own terminal.');
    const { offered, ...result } = resourceProject(cwd, { alive, nameOf: routing.nameOf }).free(opts.resource);
    console.log(JSON.stringify({ ...result, next: offered.map(o => routing.nameOf(o.who.as, o.who.session) ?? o.who.name) }));
    return 0;
  }
  const as = opts.as ?? process.env.AGENT_BRIDGE_AS;
  if (verb !== 'resources' && !['codex', 'claude'].includes(as)) throw Error('Specify --as codex or --as claude.');
  const result = await invokeResource(cwd, as, resourceCommands[verb], args, { live: routing, alive, depth });
  console.log(JSON.stringify(result));
  return verb === 'acquire' && result.state !== 'held' ? 75 : 0; // 75: try again later
}

/** Hold a resource exactly as long as one command runs. Works from any shell or build script. */
async function run(project, args, command, { opts, routing, launch, depth }) {
  const say = text => process.stderr.write(`[agent-bridge] ${text}\n`);
  const target = launch(command); // fail on a bad command before waiting in a queue
  const chain = (process.env.AGENT_BRIDGE_RUN || '').split(',').filter(Boolean);
  const id = randomUUID();
  const root = chain[0] ?? id;
  const as = opts.as ?? process.env.AGENT_BRIDGE_AS ?? (process.env.CODEX_THREAD_ID ? 'codex' : process.env.CLAUDE_CODE_MESSAGING_SOCKET ? 'claude' : undefined);
  let session = 'run-' + root;
  if (as && !(depth > 0)) try { session = identity(as); } catch { /* a plain terminal */ }
  const owner = {
    as, session, name: routing.nameOf(as, session) ?? `${path.basename(command[0])} (process ${process.pid})`, pid: process.pid, run: id, root,
    // Already held around us, by an outer `run` or by this session itself: use that instead of waiting for ourselves.
    covers: c => (c.run ? chain.includes(c.run) : c.who.session === session),
  };
  args.reason ??= command.join(' ').slice(0, 120);
  if (opts.wait !== undefined) checkedNumber(opts.wait, undefined, 0, 86_400, '--wait');

  let child;
  let stop = null;
  const onSignal = signal => {
    stop = signal;
    // Ctrl+C already reached the command: it shares our terminal. Other signals are for us alone.
    if (child && signal !== 'SIGINT') child.kill(signal);
  };
  const ctx = { get cancelled() { return !!stop; } };
  for (const s of ['SIGINT', 'SIGTERM']) process.on(s, onSignal);

  let got;
  try {
    got = await project.acquire(args, owner, {
      ctx, waitMs: opts.wait === undefined ? Infinity : opts.wait * 1000,
      onWait: v => {
        say(`Waiting for "${args.name}", number ${v.position} in line. Held by ${v.heldBy.map(h => h.name + (h.reason ? ` (${h.reason})` : '')).join(', ') || 'someone ahead'}.`);
        if (v.heldBy.some(h => !h.command)) say('If that is your own reservation, release it: this command reserves the resource by itself.');
      },
    });
  } catch (e) {
    if (stop) return 130;
    throw e;
  }
  const finish = async () => {
    if (got.covered) return;
    let next;
    try { next = project.release(args.name, owner).offered; } catch { return; /* already gone */ }
    if (as) await tellNext(next, as, routing);
  };
  if (stop) { await finish(); return 130; }
  if (got.view.state !== 'held') {
    await finish();
    say(`"${args.name}" is still in use after ${opts.wait}s. The command was not run.`);
    return 75;
  }
  let lost = false;
  const beat = setInterval(() => {
    let ok = true;
    try { ok = project.beat(got.id); } catch (e) { say(`Could not renew "${args.name}": ${e.message}`); }
    if (!ok && !lost) { lost = true; say(`Warning: "${args.name}" is no longer reserved for this command, which is still running.`); }
  }, 30_000);
  try {
    return await new Promise((resolve, reject) => {
      child = spawn(target.command, target.args, {
        stdio: 'inherit', windowsVerbatimArguments: target.verbatim, env: { ...process.env, AGENT_BRIDGE_RUN: [...chain, id].join(',') },
      });
      child.once('error', e => reject(Error(`Couldn't start ${command[0]}: ${e.message}`)));
      child.once('exit', (code, signal) => resolve(code ?? (signal === 'SIGINT' ? 130 : 143)));
    });
  } finally {
    clearInterval(beat);
    await finish();
  }
}
