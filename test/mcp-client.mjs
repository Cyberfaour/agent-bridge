// Minimal MCP stdio client for the tests (and for fake-codex's call-back hook).
import { spawn } from 'node:child_process';
import readline from 'node:readline';

export class McpClient {
  constructor(command, args, { env, cwd } = {}) {
    this.proc = spawn(command, args, { env, cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    this.nextId = 1;
    this.pending = new Map();
    this.messages = []; // everything that wasn't a response to one of our requests
    this.responses = []; // every response, including ones nobody waits for any more
    this.stderr = '';
    this.proc.stderr.on('data', (d) => { this.stderr += d; });
    readline.createInterface({ input: this.proc.stdout }).on('line', (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (msg.method === undefined && msg.id !== undefined) {
        this.responses.push(msg);
        const waiter = this.pending.get(msg.id);
        if (!waiter) return;
        this.pending.delete(msg.id);
        if (msg.error) waiter.reject(Object.assign(new Error(msg.error.message), { rpc: msg.error }));
        else waiter.resolve(msg.result);
      } else {
        this.messages.push(msg);
      }
    });
    this.exited = new Promise((resolve) => this.proc.on('exit', (code) => resolve(code)));
  }

  send(obj) { this.proc.stdin.write(`${JSON.stringify(obj)}\n`); }

  request(method, params, { timeoutMs = 30_000, id } = {}) {
    const rid = id ?? this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(rid);
        reject(new Error(`timed out waiting for ${method} (stderr: ${this.stderr.slice(-500)})`));
      }, timeoutMs);
      this.pending.set(rid, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.send({ jsonrpc: '2.0', id: rid, method, params });
    });
  }

  notify(method, params) { this.send({ jsonrpc: '2.0', method, params }); }

  async initialize() {
    const result = await this.request('initialize', {
      protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'agent-bridge-test', version: '0' },
    });
    this.notify('notifications/initialized', {});
    return result;
  }

  callTool(name, args, { meta, ...opts } = {}) {
    return this.request('tools/call', { name, arguments: args, ...(meta ? { _meta: meta } : {}) }, opts);
  }

  async close() {
    this.proc.stdin.end();
    const code = await Promise.race([this.exited, new Promise((r) => setTimeout(() => r('timeout'), 5000))]);
    if (code === 'timeout') this.proc.kill();
    return code;
  }
}

export const textOf = (result) => result.content.map((c) => c.text).join('\n');
