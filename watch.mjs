// A live, read-only view for people: notes between running sessions, plus new text in the
// project's review transcripts. It never writes, so watching does not mark a note as read.
import fs from 'node:fs';
import path from 'node:path';
import { projectDir } from './live.mjs';
import { resourceProject } from './resources.mjs';

const COLORS = { claude: '33', codex: '36' };

function parse(argv) {
  const args = { last: 20 };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === '--once') { args.once = true; continue; }
    const value = argv[++i];
    if (!['--cwd', '--last', '--only'].includes(flag) || !value) throw Error('Invalid option ' + flag);
    args[flag.slice(2)] = value;
  }
  args.last = Number(args.last);
  if (!Number.isInteger(args.last) || args.last < 0) throw Error('--last must be a whole number, 0 or more.');
  return args;
}

// Notes come from other programs. Drop control characters so they can't drive the terminal.
const clean = text => String(text ?? '').replace(/\r\n/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');

function load(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function list(dir, ext) {
  try { return fs.readdirSync(dir).filter(name => name.endsWith(ext)); } catch { return []; }
}

export function watch(argv, { alive, out = process.stdout, env = process.env }) {
  const { cwd = process.cwd(), last, only, once } = parse(argv);
  let project;
  try { project = projectDir(cwd); } catch (e) {
    if (e.code === 'ENOENT') throw Error('Project folder not found: ' + cwd);
    throw e;
  }
  const { root, dir } = project;
  const chat = path.join(root, '.agent-chat');
  const color = !env.NO_COLOR && (env.FORCE_COLOR || out.isTTY);
  const paint = (code, text) => (color && code ? `\x1b[${code}m${text}\x1b[0m` : text);
  const print = text => out.write(text + '\n');
  const who = side => paint(COLORS[side?.as], `${clean(side?.name)} (${clean(side?.as)})`);

  function printNote(note) {
    const when = new Date(note.sent).toLocaleString('sv-SE').slice(0, 19);
    const reply = note.replyTo ? paint('2', '  (reply)') : '';
    print(`\n${paint('2', when)}  ${who(note.from)} -> ${who(note.to)}${reply}`);
    print(clean(note.message).split('\n').map(line => '  ' + line).join('\n'));
  }

  const seen = new Set();
  function newNotes() {
    const notes = [];
    for (const name of list(dir, '.note')) {
      if (seen.has(name)) continue;
      const note = load(path.join(dir, name));
      if (!note) continue; // unreadable for now, so try again on the next pass
      seen.add(name);
      if (!only || note.from?.name === only || note.to?.name === only) notes.push(note);
    }
    return notes.sort((a, b) => String(a.sent).localeCompare(String(b.sent)));
  }

  const offsets = new Map();
  function newReviewText(show) {
    for (const name of list(chat, '.md')) {
      let text;
      try { text = fs.readFileSync(path.join(chat, name)); } catch { continue; }
      const from = offsets.get(name) ?? 0;
      offsets.set(name, text.length);
      if (!show || text.length <= from) continue;
      const added = clean(text.subarray(from).toString('utf8')).trim().replace(/^---\n+/, '');
      if (added) print(`\n${paint('35', `[review: ${clean(name.slice(0, -3))}]`)}\n${added}`);
    }
  }

  const registered = () => (load(path.join(dir, 'sessions.json')) ?? [])
    .filter(s => s.until > Date.now() && (s.as === 'codex' || alive(s.pid)));
  const shared = resourceProject(root, { alive, nameOf: (as, id) => registered().find(s => s.as === as && s.id === id)?.name });
  const person = p => (p.agent ? who({ name: p.name, as: p.agent }) : clean(p.name)) + (p.reason ? paint('2', ` "${clean(p.reason)}"`) : '');
  const states = new Map();
  function changedResources() {
    const lines = [];
    let resources;
    try { ({ resources } = shared.list()); } catch { return lines; }
    for (const r of resources) {
      const text = (r.heldBy.length ? 'held by ' + r.heldBy.map(person).join(', ') : 'free')
        + (r.waiting.length ? '; waiting: ' + r.waiting.map(person).join(', ') : '');
      if (states.get(r.name) !== text) lines.push(`${paint('35', `[resource: ${r.name}]`)} ${text}`);
      states.set(r.name, text);
    }
    return lines;
  }

  const history = newNotes();
  newReviewText(false);
  const shown = last ? history.slice(-last) : [];
  const sessions = registered();
  print('agent-bridge messages for ' + root);
  print(`${history.length} saved note(s)${only ? ` involving "${clean(only)}"` : ''}, showing the last ${shown.length}`);
  print('Registered sessions: ' + (sessions.length ? sessions.map(who).join(', ') : 'none'));
  if (offsets.size) print('Review threads: ' + [...offsets.keys()].map(name => clean(name.slice(0, -3))).join(', '));
  changedResources().forEach(print);
  shown.forEach(printNote);
  if (once) return;

  print(paint('2', '\n--- watching for new messages, Ctrl+C to stop ---'));
  setInterval(() => {
    newNotes().forEach(printNote);
    newReviewText(true);
    for (const line of changedResources()) print(`\n${paint('2', new Date().toLocaleString('sv-SE'))}  ${line}`);
  }, 1000);
}
