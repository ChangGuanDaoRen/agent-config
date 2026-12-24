#!/usr/bin/env node
// codex-mcp-bridge.mjs — Codex 0.180 的 MCP 2026-07-28 发现探针兼容层。
//
// Codex 启动 stdio MCP 服务器时会先发 `server/discover`（MCP 2026-07-28 草案），
// 老服务器（例如 zotero-mcp 0.18 / FastMCP）不应答这个未知方法，Codex 就一直等
// 到启动超时 → 该 server 被当成不可用。本脚本包在真实 server 外面：
//   - 收到 `server/discover` → 立即回 JSON-RPC -32601 (Method not found)，让 Codex
//     回落到标准 `initialize` 握手；
//   - 其余 stdin/stdout/stderr 一律原样透传给真实命令。
//
// 用法：node codex-mcp-bridge.mjs <真实命令> [参数...]
import { spawn } from 'node:child_process';

const [command, ...args] = process.argv.slice(2);
if (!command) {
  process.stderr.write('usage: codex-mcp-bridge.mjs <command> [args...]\n');
  process.exit(2);
}

const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });

function replyDiscover(line) {
  let id = null;
  try { id = JSON.parse(line.toString('utf8')).id; } catch { /* fallthrough */ }
  const resp = JSON.stringify({
    jsonrpc: '2.0',
    id: id === undefined ? null : id,
    error: { code: -32601, message: 'Method not found' },
  });
  process.stdout.write(resp + '\n');
}

let inBuf = Buffer.alloc(0);
process.stdin.on('data', (chunk) => {
  inBuf = Buffer.concat([inBuf, chunk]);
  let idx;
  while ((idx = inBuf.indexOf(0x0a)) >= 0) {
    const line = inBuf.subarray(0, idx + 1);
    inBuf = inBuf.subarray(idx + 1);
    let method = null;
    try { method = JSON.parse(line.toString('utf8')).method; } catch { /* passthrough */ }
    if (method === 'server/discover') {
      replyDiscover(line);
    } else {
      child.stdin.write(line);
    }
  }
});
process.stdin.on('end', () => {
  if (inBuf.length > 0) child.stdin.write(inBuf);
  child.stdin.end();
});

child.stdout.pipe(process.stdout);
child.stderr.pipe(process.stderr);
child.on('error', (err) => {
  process.stderr.write(`codex-mcp-bridge: ${err.message}\n`);
  process.exit(1);
});
child.on('exit', (code, signal) => {
  process.exit(code === null ? 1 : code);
});
process.on('SIGTERM', () => child.kill());
process.on('SIGINT', () => child.kill());
