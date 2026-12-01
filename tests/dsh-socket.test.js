// DSH 插件 socket 协议回归：验证 tools/call 已放行（修复前会回 Unsupported request）。
// 不依赖真实 WPS 文档：只断言协议层放行/拒绝，不断言 bridge 业务结果。
import { mkdtemp, rm } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const runtimeDir = process.env.RUNTIME_DIR || dirname(here);
const { startServer } = await import(join(runtimeDir, 'deepseek/index.js'));
const { normalizeToolNameForSocket } = await import(join(runtimeDir, 'deepseek/wpsTools.js'));

const dir = await mkdtemp(join(tmpdir(), 'wps-dsh-socket-'));
const sock = join(dir, 'test.sock');
const fakeCtx = {
  tools: { definitions: () => [{ name: 'wpp_read_document_text' }, { name: 'et_read_range' }, { name: 'other_tool' }] },
  typertGateway: { invoke: async () => ({ sessions: [] }) },
  connection: { browserPeer: {} },
  logger: { error: () => {} },
  effect: () => {},
};

let failed = 0;
const check = (label, ok, extra = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra ? '  | ' + extra : ''}`);
  if (!ok) failed++;
};

function ask(payload) {
  return new Promise((resolve, reject) => {
    const client = createConnection(sock);
    let buf = '';
    client.setEncoding('utf8');
    client.on('connect', () => client.write(JSON.stringify(payload) + '\n'));
    client.on('data', (chunk) => { buf += chunk; });
    client.on('end', () => { try { resolve(JSON.parse(buf)); } catch { reject(new Error('bad json: ' + buf)); } });
    client.on('error', reject);
  });
}

const close = await startServer(fakeCtx, sock);
try {
  const status = await ask({ method: 'tools/status' });
  check('tools/status 仍工作且只暴露 wpp_/et_ 白名单',
    status.ok === true && Array.isArray(status.value?.names) && status.value.names.length === 2,
    JSON.stringify(status.value?.names));

  const list = await ask({ method: 'session/list' });
  check('session/list 仍工作', list.ok === true);

  const call = await ask({ method: 'tools/call', tool: 'wpp_read_document_text', threadId: 'session-none', args: { maxLength: 10 } });
  check('tools/call 被协议层放行（不再 Unsupported request）',
    call.error?.message !== 'Unsupported request',
    JSON.stringify(call.error || {}).slice(0, 120));
  // 归一化本身单独验：bridge 只认 dotted，underscore 必须在协议层被转换。
  check('underscore 工具名被归一为 dotted',
    normalizeToolNameForSocket('wpp_read_document_text') === 'wpp.read_document_text'
      && normalizeToolNameForSocket('et.read_range') === 'et.read_range',
    normalizeToolNameForSocket('wpp_read_document_text'));

  const dotted = await ask({ method: 'tools/call', tool: 'et.read_range', threadId: 'session-none', args: {} });
  check('tools/call 接受 dotted 写法', dotted.error?.message !== 'Unsupported request');

  const missing = await ask({ method: 'tools/call', threadId: 'session-none', args: {} });
  check('tools/call 缺 tool 被拒', missing.ok === false);

  const badArgs = await ask({ method: 'tools/call', tool: 'et.read_range', threadId: 'session-none', args: 'nope' });
  check('tools/call args 非对象被拒', badArgs.ok === false);

  const evil = await ask({ method: 'evil/method' });
  check('未知 method 被拒', evil.ok === false);

  const extra = await ask({ method: 'tools/status', hack: 1 });
  check('tools/status 带额外字段仍被拒', extra.ok === false);
} finally {
  await close();
  await rm(dir, { recursive: true, force: true });
}

console.log(failed ? `\n${failed} failed` : '\ndsh-socket test ok');
process.exit(failed ? 1 : 0);
