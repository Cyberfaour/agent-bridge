// Shared bits for the fake CLIs. They record how they were called, keep a per-session history
// (so resumed sessions "remember"), and react to a few FAKE:* markers in the prompt.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export function record(who, argv) {
  if (!process.env.FAKE_LOG) return;
  fs.appendFileSync(process.env.FAKE_LOG, `${JSON.stringify({
    who,
    argv,
    pid: process.pid,
    cwd: process.cwd(),
    depth: process.env.AGENT_BRIDGE_DEPTH ?? null,
    claudecode: process.env.CLAUDECODE ?? null,
  })}\n`);
}

export async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

export function openSession(who, id) {
  const sid = id || crypto.randomUUID();
  const file = path.join(process.env.FAKE_STATE_DIR, `${who}-${sid}.json`);
  let state = { history: [] };
  try { state = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* new */ }
  return { id: sid, state, save: () => fs.writeFileSync(file, JSON.stringify(state)) };
}

export async function applyHooks(input) {
  const sleep = input.match(/FAKE:SLEEP=(\d+)/);
  if (sleep) await new Promise((r) => setTimeout(r, Number(sleep[1])));
  return { fail: input.includes('FAKE:FAIL') };
}

export const lastLine = (input) => input.trimEnd().split(/\r?\n/).pop();
