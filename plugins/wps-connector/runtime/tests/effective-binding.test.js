// 从真实 server.js 里按名抽取纯函数做行为断言（不启动服务器，不碰真数据）
//
// 覆盖：DeepSeek Harness 只会把绑定写进 agent 层（agent-provider-state.local.json），
// 不写 session.binding。修复前 bound / selectSession / connectionStatus 只看 session.binding，
// 于是「面板显示已绑定」但工具报 PROJECT_BINDING_REQUIRED。
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const runtime = process.env.RUNTIME_DIR || dirname(here);
const src = await readFile(join(runtime, 'apps/bridge/server.js'), 'utf8');

function extract(name) {
  const start = src.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`missing ${name}`);
  const i = src.indexOf('{', start);
  let depth = 0;
  for (let j = i; j < src.length; j++) {
    if (src[j] === '{') depth++;
    else if (src[j] === '}') { depth--; if (!depth) return src.slice(start, j + 1); }
  }
  throw new Error(`unbalanced ${name}`);
}

const AGENT_STATE = { threads: {} };
const helpers = ['normalizeText', 'canonicalDocumentKey', 'documentKeyFor',
  'agentStateKey', 'savedAgentThread', 'agentLayerBinding', 'effectiveBindingInfo',
  'bindingProjectFallbackMatchesWith', 'bindingProjectFallbackMatches', 'threadOnlyBindingRequested',
  'crossThreadSessionAccessAllowed', 'bindingMatches'];

const prelude = `
  const projectFallbackEnabled = () => true;
  const normalizeAgentProvider = (p) => { const t = String(p || "").trim().toLowerCase(); return t || "codex"; };
  const hasProjectBinding = (b) => Boolean(b?.projectId || b?.projectPath || b?.projectName);
  const hasBindingSelector = (b) => Boolean(b?.bindingId || b?.projectId || b?.projectPath || b?.projectName || b?.threadId || b?.conversationId);
`;
const body = helpers.map(extract).join('\n');
const factory = new Function('agentProviderState', prelude + body + `
  return { effectiveBindingInfo, bindingMatches, crossThreadSessionAccessAllowed, agentLayerBinding };
`);
const F = factory(AGENT_STATE);

const PROJECT = '/tmp/评估项目/权属资料';
const THREAD = 'session-0123456789abcdef';

// 夹具 A：agent 层有 DeepSeek 绑定，project 层无（即本 bug 的现场）
const a = { sessionId: 's-a', host: 'wpp', documentKey: '/tmp/a.docx', documentName: 'a.docx', binding: null };
AGENT_STATE.threads['deepseek::/tmp/a.docx'] = { projectPath: PROJECT, projectId: PROJECT, threadId: THREAD, threadTitle: '评估举例', agentProvider: 'deepseek' };

// 夹具 B：Codex 老绑定（只写 project 层），必须保持原行为
const b = { sessionId: 's-b', host: 'et', documentKey: '/tmp/b.xlsx', documentName: 'b.xlsx',
  binding: { bindingId: 'bid-b', projectPath: '/tmp/历史项目/城投', projectId: '/tmp/历史项目/城投', threadId: '01a1a457-4f49-7192' } };

// 夹具 C：完全未绑定
const c = { sessionId: 's-c', host: 'wpp', documentKey: '/tmp/c.docx', documentName: 'c.docx', binding: null };

let failed = 0;
const check = (label, actual, expected) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}  (got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)})`);
  if (!ok) failed++;
};

console.log('--- 夹具 A：agent 层绑定 ---');
check('effectiveBindingInfo.source', F.effectiveBindingInfo(a).source, 'agent');
check('effectiveBindingInfo 非 null（修复前为 null）', F.effectiveBindingInfo(a).binding !== null, true);
check('threadId 单键命中', F.bindingMatches(a, { threadId: THREAD }), true);
check('threadId + projectPath 仍命中（旧实现此处失败）', F.bindingMatches(a, { threadId: THREAD, projectPath: PROJECT }), true);
check('threadId + projectPath + documentKey 仍命中', F.bindingMatches(a, { threadId: THREAD, projectPath: PROJECT, documentKey: '/tmp/a.docx' }), true);
check('仅 projectPath 命中 agent 层', F.bindingMatches(a, { projectPath: PROJECT }), true);
check('仅 projectId 命中 agent 层', F.bindingMatches(a, { projectId: PROJECT }), true);
check('错误 threadId 不命中', F.bindingMatches(a, { threadId: 'other' }), false);
check('无关 projectPath 不命中', F.bindingMatches(a, { projectPath: '/tmp/nope' }), false);
check('显式 sessionId + threadId 跨线程放行', F.crossThreadSessionAccessAllowed(a, { threadId: THREAD }, true), true);
check('显式 sessionId + threadId + projectPath 跨线程放行', F.crossThreadSessionAccessAllowed(a, { threadId: THREAD, projectPath: PROJECT }, true), true);

console.log('--- 夹具 B：Codex 项目层绑定（零回归） ---');
check('effectiveBindingInfo.source', F.effectiveBindingInfo(b).source, 'project');
check('bindingId 命中', F.bindingMatches(b, { bindingId: 'bid-b' }), true);
check('projectPath 命中', F.bindingMatches(b, { projectPath: b.binding.projectPath }), true);
check('threadId 命中', F.bindingMatches(b, { threadId: '01a1a457-4f49-7192' }), true);
check('错误 bindingId 不命中', F.bindingMatches(b, { bindingId: 'bid-x' }), false);

console.log('--- 夹具 C：未绑定 ---');
check('effectiveBindingInfo.binding', F.effectiveBindingInfo(c).binding, null);
check('effectiveBindingInfo.source', F.effectiveBindingInfo(c).source, null);
check('bindingMatches 无 selector 视为命中（保持原语义）', F.bindingMatches(c, null), true);

console.log(failed ? `\nREGRESSION: ${failed} failed` : '\neffective-binding test ok');
process.exit(failed ? 1 : 0);
