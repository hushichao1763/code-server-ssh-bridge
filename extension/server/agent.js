#!/usr/bin/env node
/**
 * Code-Server SSH Bridge — remote Node agent.
 * Bundled inside the VSIX and installed to ~/.vscode-server/bridge/<version>/
 * over SFTP on first connect. Never downloads anything from the internet.
 *
 * Line-delimited JSON protocol over stdin/stdout.
 */
'use strict';

const cp = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const VERSION = '__VERSION__';
const watches = new Map();
let watchSeq = 0;

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

function runCapture(command, cwd) {
  return new Promise((resolve) => {
    cp.exec(command, { cwd, timeout: 5000, env: process.env }, (err, stdout, stderr) => {
      resolve({ code: err ? (err.code || 1) : 0, stdout: (stdout || '').trim(), stderr: (stderr || '').trim() });
    });
  });
}

async function probe(cwd) {
  const checks = {
    node: 'node -v',
    npm: 'npm -v',
    python3: 'python3 --version',
    pip3: 'pip3 --version',
    gcc: 'gcc --version | head -1',
    gxx: 'g++ --version | head -1',
    cmake: 'cmake --version | head -1',
    make: 'make --version | head -1',
    git: 'git --version',
    java: 'java -version 2>&1 | head -1',
    go: 'go version',
    docker: 'docker --version',
    cargo: 'cargo --version',
  };
  const tools = {};
  for (const [name, cmd] of Object.entries(checks)) {
    const r = await runCapture(cmd, cwd);
    tools[name] = r.code === 0 ? (r.stdout || r.stderr).split('\n')[0] : null;
  }
  return {
    agent: 'node',
    version: VERSION,
    platform: process.platform,
    arch: process.arch,
    hostname: os.hostname(),
    homedir: os.homedir(),
    cwd: process.cwd(),
    shell: process.env.SHELL || null,
    path: process.env.PATH || '',
    envCount: Object.keys(process.env).length,
    tools,
    pid: process.pid,
    uptime: Math.round(os.uptime()),
    totalMem: os.totalmem(),
    freeMem: os.freemem(),
  };
}

function dirSignature(target) {
  try {
    const st = fs.statSync(target);
    if (!st.isDirectory()) {
      return `f:${st.size}:${st.mtimeMs}`;
    }
    const entries = fs.readdirSync(target).sort();
    return 'd:' + entries.map((name) => {
      const s = fs.statSync(path.join(target, name));
      return `${name}:${s.size}:${s.mtimeMs}`;
    }).join('|');
  } catch (err) {
    return `err:${err.code || 'unknown'}`;
  }
}

function startWatch(id, target, intervalMs) {
  const interval = Math.max(200, Math.min(60000, intervalMs || 1500));
  const initial = dirSignature(target);
  const timer = setInterval(() => {
    const current = dirSignature(target);
    if (current !== initial) {
      send({ id, event: 'change', data: { path: target, signature: current } });
      watches.get(id).last = current;
      watches.get(id).timer.refresh?.();
    }
    const w = watches.get(id);
    if (w) w.last = current;
  }, interval);
  watches.set(id, { timer, last: initial, path: target });
}

function stopWatch(id) {
  const w = watches.get(id);
  if (w) {
    clearInterval(w.timer);
    watches.delete(id);
  }
}

function handleExec(id, msg, cwd) {
  const command = msg.command;
  if (typeof command !== 'string' || !command) {
    send({ id, ok: false, error: 'command is required' });
    return;
  }
  const childCwd = msg.cwd && path.isAbsolute(msg.cwd) ? msg.cwd : cwd;
  const env = Object.assign({}, process.env, msg.env || {});
  const child = cp.spawn('/bin/sh', ['-lc', command], {
    cwd: childCwd,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let settled = false;
  const finish = (payload) => {
    if (!settled) {
      settled = true;
      if (timer) clearTimeout(timer);
      send(Object.assign({ id }, payload));
    }
  };
  const timer = msg.timeout
    ? setTimeout(() => {
        child.kill('SIGKILL');
        finish({ ok: false, error: `Command timed out after ${msg.timeout}ms` });
      }, msg.timeout)
    : null;

  child.stdout.on('data', (buf) => send({ id, event: 'stdout', data: buf.toString('utf8') }));
  child.stderr.on('data', (buf) => send({ id, event: 'stderr', data: buf.toString('utf8') }));
  child.on('error', (err) => finish({ ok: false, error: err.message }));
  child.on('close', (code, signal) => finish({ ok: true, data: { code: code ?? -1, signal: signal || null } }));
}

async function handleMessage(line) {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch (err) {
    send({ id: null, ok: false, error: 'Invalid JSON: ' + err.message });
    return;
  }
  const id = msg.id;
  const cwd = process.cwd();
  try {
    switch (msg.op) {
      case 'hello':
        send({ id, ok: true, data: { agent: 'node', version: VERSION, pid: process.pid, cwd, platform: process.platform, arch: process.arch, home: os.homedir() } });
        break;
      case 'probe':
        send({ id, ok: true, data: await probe(cwd) });
        break;
      case 'exec':
        handleExec(id, msg, cwd);
        break;
      case 'watch':
        watchSeq += 1;
        startWatch(watchSeq, msg.path, msg.intervalMs);
        send({ id, ok: true, data: { watchId: watchSeq } });
        break;
      case 'stopWatch':
        stopWatch(msg.watchId);
        send({ id, ok: true, data: {} });
        break;
      case 'quit':
        send({ id, ok: true, data: {} });
        for (const w of watches.values()) clearInterval(w.timer);
        watches.clear();
        setTimeout(() => process.exit(0), 50);
        break;
      default:
        send({ id, ok: false, error: `Unknown op: ${msg.op}` });
    }
  } catch (err) {
    send({ id, ok: false, error: err.message });
  }
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (line) void handleMessage(line);
  }
});
process.stdin.on('end', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));

send({ event: 'ready', data: { agent: 'node', version: VERSION, pid: process.pid } });
