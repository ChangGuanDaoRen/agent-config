#!/usr/bin/env node
// codex-http-headers-helper.mjs — Codex `mcp_servers.<id>.http_headers_helper` 的通用包装。
//
// Codex 要求 helper 命令在 stdout 打印一个 JSON 对象（HTTP 头名 -> 值）。
// 用法：node codex-http-headers-helper.mjs <HeaderName> <token 命令...>
//   例：node codex-http-headers-helper.mjs Authorization <node.exe> vault-token.mjs --vault <vault.json>
// 子进程 stdout 去掉首尾空白后整体作为该头的值（例如 "Bearer xxxx"）。
import { spawnSync } from 'node:child_process';

const [headerName, ...command] = process.argv.slice(2);
if (!headerName || command.length === 0) {
  process.stderr.write('usage: codex-http-headers-helper.mjs <HeaderName> <command...>\n');
  process.exit(2);
}

const result = spawnSync(command[0], command.slice(1), {
  encoding: 'utf8',
  windowsHide: true,
  timeout: 10000,
});

if (result.error) {
  process.stderr.write(`headers helper failed: ${result.error.message}\n`);
  process.exit(1);
}
if (result.status !== 0) {
  process.stderr.write(`headers helper command exited ${result.status}\n`);
  process.exit(1);
}

const value = String(result.stdout || '').trim();
if (!value) {
  process.stderr.write('headers helper command returned empty output\n');
  process.exit(1);
}

process.stdout.write(JSON.stringify({ [headerName]: value }) + '\n');
