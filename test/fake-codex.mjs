#!/usr/bin/env node
// Test stand-in for `codex exec`. Emits the documented --json events (thread.started, item.completed
// with an agent_message, turn.completed) and writes the -o file. Exits 9 on arguments it doesn't expect.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyHooks, lastLine, openSession, readStdin, record } from './fake-common.mjs';
import { McpClient, textOf } from './mcp-client.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
record('codex', argv);

const bad = (why) => { process.stderr.write(`fake-codex: ${why}\n`); process.exit(9); };
if (argv[0] !== 'exec') bad('expected "exec" first');
if (argv.at(-1) !== '-') bad('expected "-" (prompt from stdin) last');
if (!argv.includes('--json')) bad('expected --json');
const value = (flag) => { const i = argv.indexOf(flag); return i >= 0 ? argv[i + 1] : null; };
const outFile = value('-o');
const sandbox = value('--sandbox');
if (!outFile || !sandbox) bad('expected -o and --sandbox');
const resumeAt = argv.indexOf('resume');
const resumeId = resumeAt >= 0 ? argv[resumeAt + 1] : null;
if (resumeAt >= 0 && argv.slice(1, resumeAt).some((a) => a === '-')) bad('options must come before resume');

const input = await readStdin();
const { fail } = await applyHooks(input);
if (fail) {
  process.stderr.write('simulated codex failure\n');
  console.log(JSON.stringify({ type: 'turn.failed', error: { message: 'simulated turn failure' } }));
  process.exit(3);
}

let extra = '';
if (input.includes('FAKE:CALLBACK')) {
  // Act like a Codex that has agent-bridge registered and tries to ask Claude back mid-answer.
  const env = { ...process.env };
  if (input.includes('FAKE:CALLBACK-NODEPTH')) delete env.AGENT_BRIDGE_DEPTH; // Codex may not pass env through
  const client = new McpClient(process.execPath, [path.join(here, '..', 'agent-bridge.mjs'), '--as', 'codex'], { env, cwd: process.cwd() });
  await client.initialize();
  const result = await client.callTool('ask_claude', { message: 'callback attempt', cwd: process.cwd() });
  extra = ` callback=[${result.isError ? 'ERROR' : 'OK'}: ${textOf(result)}]`;
  await client.close();
}

const session = openSession('codex', resumeId);
session.state.history.push(lastLine(input));
session.save();
const turn = session.state.history.length;
const text = `FAKE-CODEX session=${session.id} turn=${turn} sandbox=${sandbox} gitcheck=${argv.includes('--skip-git-repo-check') ? 'skipped' : 'on'} `
  + `resumed=${Boolean(resumeId)} new-session-intro=${input.includes('is consulting you')} heard=[${lastLine(input)}] `
  + `history=[${session.state.history.join(' | ')}]${extra}`;

const emit = (ev) => console.log(JSON.stringify(ev));
emit({ type: 'thread.started', thread_id: session.id });
emit({ type: 'turn.started' });
emit({ type: 'item.completed', item: { id: 'item_0', type: 'reasoning', text: 'thinking' } });
emit({ type: 'item.completed', item: { id: 'item_1', type: 'agent_message', text } });
emit({ type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 5, reasoning_output_tokens: 0 } });
if (!input.includes('FAKE:NO-OFILE')) fs.writeFileSync(outFile, text);
