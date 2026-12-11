#!/usr/bin/env node

const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { stderr, stdout } = require('node:process');

const script = path.join(__dirname, 'calliper_host_check.js');
const args = ['compare', ...process.argv.slice(2)];
const result = spawnSync(process.execPath, [script, ...args], {
  encoding: 'utf8',
  maxBuffer: 64 * 1024 * 1024,
});
if (result.stderr) stderr.write(result.stderr);
if (result.status !== 0) {
  process.exitCode = result.status || 1;
  return;
}
try {
  const payload = JSON.parse(result.stdout || '{}');
  const markdown = typeof payload.markdown === 'string' ? payload.markdown : result.stdout;
  stdout.write(markdown);
  if (!String(markdown).endsWith('\n')) stdout.write('\n');
  if (payload.compare_id) {
    stderr.write(`[pd-router-calliper-markdown] compare_id=${payload.compare_id}\n`);
  }
} catch {
  stdout.write(result.stdout || '');
}
