import { stdin, stdout } from "node:process";
import { tools } from "../shared/toolSchemas.js";

const bridgeUrl = (process.env.WPS_CONNECTOR_BRIDGE_URL || "http://127.0.0.1:40215").replace(/\/$/, "");
const exposeDottedTools = /^(1|true|yes|on)$/i.test(String(process.env.WPS_CONNECTOR_MCP_EXPOSE_DOTTED || ""));
const bridgeTimeoutMs = Number(process.env.WPS_CONNECTOR_MCP_TIMEOUT_MS || 65000);
// 只读工具在没有「可信对话身份」时也应当能按 sessionId/documentKey 正常工作。
// DeepSeek Harness 等宿主不注入 CODEX_* 环境变量、也不带 _meta.threadId，
// 若把所有工具都卡在 MCP_TRUSTED_CONTEXT_REQUIRED 上，调用方只能退化成显式传参。
const contextOptionalTools = new Set([
  "wps.list_sessions",
  "wps.connection_status",
  "wps.open_pane",
  "wps.list_et_wpp_data_sources",
  "wps.list_et_wpp_table_syncs",
  "et.read_selection",
  "et.list_worksheets",
  "et.read_range",
  "et.read_format_sample",
  "et.read_row_outline",
  "et.inspect_sheet_overlays",
  "et.find_cells",
  "et.verify_range",
  "wpp.read_selection",
  "wpp.read_document_identity",
  "wpp.read_document_text",
  "wpp.read_format",
  "wpp.read_images",
  "wpp.read_comments",
  "wpp.read_revisions",
  "wpp.read_tables",
  "wpp.list_tables",
  "wpp.read_table",
  "wpp.read_table_cell",
  "wpp.read_table_cell_styles",
  "wpp.read_table_format",
  "wpp.read_table_structure",
  "wpp.read_column_widths",
  "wpp.read_row_heights",
  "wpp.read_merged_cells",
  "wpp.read_paragraph_format",
  "wpp.read_text_format",
  "wpp.read_cell_format",
  "wpp.read_table_format_sample",
  "wpp.read_table_format_range",
  "wpp.list_paragraphs",
  "wpp.list_styles",
  "wpp.list_table_format_templates",
  "wpp.find_text",
  "wpp.find_block",
  "wpp.get_paragraph_range",
  "wpp.get_selection_range",
  "wpp.read_document_structure",
]);

function writeMessage(message, framing = "line") {
  const payload = JSON.stringify(message);
  if (framing === "content-length") {
    stdout.write(`Content-Length: ${Buffer.byteLength(payload, "utf8")}\r\n\r\n${payload}`);
    return;
  }
  stdout.write(`${payload}\n`);
}

function textResult(payload) {
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    ...(payload?.ok === false ? { isError: true } : {}),
  };
}

function normalizeToolName(name) {
  let text = String(name || "");
  const wrapped = /^mcp__wps[_-]connector__(.+)$/i.exec(text);
  if (wrapped) text = wrapped[1];
  text = text.replace(/_[0-9a-f]{8,64}$/i, "");
  if (tools.some((tool) => tool.name === text)) return text;
  const match = /^(wps|wpp|et)_(.+)$/.exec(text);
  if (!match) return text;
  const dotted = match[1] + "." + match[2];
  return tools.some((tool) => tool.name === dotted) ? dotted : text;
}
function toolAliases() {
  return tools.map((tool) => ({ ...tool, name: tool.name.replace(".", "_"), description: String(tool.description || "") + " Alias for " + tool.name + "." })).filter((tool, index) => tool.name !== tools[index].name);
}

function firstText(...values) {
  for (const value of values) {
    const text = String(value || "").trim();
    if (text) return text;
  }
  return "";
}

function trustedCallContext(request) {
  const meta = request?.params?._meta && typeof request.params._meta === "object" ? request.params._meta
    : request?._meta && typeof request._meta === "object" ? request._meta
      : {};
  // DeepSeek Harness 等宿主既不注入 CODEX_*，也不带 _meta.threadId，
  // 因此这里补 DSH_* 兜底，让通用 MCP 通道在 DSH 下也能拿到对话身份。
  const dshThread = firstText(
    process.env.DSH_SESSION_ID,
    process.env.DSH_THREAD_ID,
    process.env.DSH_CONVERSATION_ID,
    meta.dshSessionId,
    meta.dsh_session_id,
    meta.dshThreadId,
    meta.dsh_thread_id,
  );
  const dshProject = firstText(process.env.DSH_PROJECT_PATH, process.env.DSH_CWD, meta.dshProjectPath, meta.dsh_project_path);
  return {
    threadId: firstText(
      meta.threadId,
      meta.thread_id,
      meta.codexThreadId,
      meta.codex_thread_id,
      meta["codex/threadId"],
      process.env.CODEX_THREAD_ID,
      process.env.CODEX_THREAD,
      dshThread,
    ),
    conversationId: firstText(
      meta.conversationId,
      meta.conversation_id,
      meta.codexConversationId,
      meta.codex_conversation_id,
      meta["codex/conversationId"],
      process.env.CODEX_CONVERSATION_ID,
      dshThread,
    ),
    projectPath: firstText(
      meta.codex_cwd,
      meta.codexCwd,
      meta.cwd,
      meta.projectPath,
      meta.project_path,
      process.env.CODEX_CWD,
      process.env.CODEX_PROJECT_PATH,
      dshProject,
    ),
    agentProvider: firstText(process.env.DSH_SESSION_ID ? "deepseek" : "", process.env.CODEX_THREAD_ID ? "codex" : "", meta.agentProvider),
  };
}

function bindingOverrideError(field, requested, trusted) {
  return {
    ok: false,
    error: {
      code: "CALLER_BINDING_OVERRIDE_REFUSED",
      message: `Tool arguments cannot override the current conversation ${field}.`,
      details: { field, requested, trusted },
    },
  };
}

// 调用方有时会把这些字段塞进 arguments 里自称身份。它们永远不可信，
// 只能用于「发现伪造」，不能被当作路由依据。
const CALLER_BINDING_FIELDS = ["bindingId", "conversationId", "projectId", "projectName", "projectPath", "threadId"];

function suppliedBindingFields(args, nested) {
  const found = {};
  for (const field of CALLER_BINDING_FIELDS) {
    const value = firstText(args[field], nested?.[field]);
    if (value) found[field] = value;
  }
  return found;
}

function prepareTrustedArguments(canonicalName, input, request) {
  const args = input && typeof input === "object" && !Array.isArray(input) ? { ...input } : {};
  const nested = args.binding && typeof args.binding === "object" && !Array.isArray(args.binding) ? { ...args.binding } : null;
  const trusted = trustedCallContext(request);
  const supplied = suppliedBindingFields(args, nested);
  const hasTrusted = Boolean(trusted.threadId || trusted.conversationId);
  const readOnly = contextOptionalTools.has(canonicalName);

  // 情况一：宿主没有给出可信对话身份。
  // 此时调用方只要自带任何绑定字段，就是在伪造身份 —— 不论工具是否只读，一律拒绝。
  // 若只给了目标文档（sessionId/documentKey/documentName）而不自称身份，
  // 只读工具放行（按 sessionId 直查是安全的），写工具仍然拒绝。
  if (!hasTrusted) {
    const forged = Object.keys(supplied).length > 0;
    if (forged || !readOnly) {
      return {
        ok: false,
        error: {
          code: "MCP_TRUSTED_CONTEXT_REQUIRED",
          message: `${canonicalName} requires the current conversation identity from MCP metadata or environment (CODEX_* / DSH_*). Caller-supplied binding fields are not trusted. For read-only tools pass only sessionId/documentKey instead, or set DSH_SESSION_ID.`,
          details: forged ? { rejectedFields: Object.keys(supplied) } : undefined,
        },
      };
    }
    return { ok: true, args, trusted };
  }

  // 情况二：宿主给出了可信身份。可信身份始终覆盖调用方传入的值 —— 这是唯一的身份来源。
  // 只读工具不做「拒绝」处理：用宿主身份去比对目标文档的归属，
  // 只会制造假的 SESSION_BINDING_MISMATCH（「传得越规范越失败」的另一半）；
  // 直接覆盖成可信身份，等于以本对话的身份执行，不存在越权。
  // 写工具必须显式拒绝，否则本地任意进程都能借 MCP 改动别的对话的文档。
  const overwrite = (field, value) => {
    const current = firstText(args[field], nested?.[field]);
    if (current && current !== value && !readOnly) return bindingOverrideError(field, current, value);
    args[field] = value;
    if (nested) nested[field] = value;
    return null;
  };

  for (const [field, value] of [["threadId", trusted.threadId], ["conversationId", trusted.conversationId]]) {
    if (!value) continue;
    const error = overwrite(field, value);
    if (error) return error;
  }
  if (trusted.projectPath) {
    const error = overwrite("projectPath", trusted.projectPath);
    if (error) return error;
  }
  if (nested) args.binding = nested;
  return { ok: true, args, trusted };
}

async function callBridgeTool(name, args) {
  const canonicalName = normalizeToolName(name);
  const path = canonicalName.replaceAll(".", "/");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), bridgeTimeoutMs);
  try {
    const response = await fetch(`${bridgeUrl}/api/tools/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(args || {}),
      signal: controller.signal,
    });
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

async function handleRequest(request) {
  const { id, method, params } = request;
  if (method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "wps-connector", version: "0.2.3" },
      },
    };
  }
  if (method === "tools/list") return { jsonrpc: "2.0", id, result: { tools: exposeDottedTools ? [...tools, ...toolAliases()] : toolAliases() } };
  if (method === "tools/call") {
    const requestedName = params?.name;
    const canonicalName = normalizeToolName(requestedName);
    if (!tools.some((tool) => tool.name === canonicalName)) throw new Error(`Unknown tool: ${requestedName}`);
    const prepared = prepareTrustedArguments(canonicalName, params?.arguments || {}, request);
    if (!prepared.ok) return { jsonrpc: "2.0", id, result: textResult(prepared) };
    const result = await callBridgeTool(canonicalName, prepared.args);
    return { jsonrpc: "2.0", id, result: textResult(result) };
  }
  if (method === "notifications/initialized") return null;
  throw new Error(`Unsupported method: ${method}`);
}

let inputBuffer = Buffer.alloc(0);
let processing = Promise.resolve();

function takeMessages() {
  const messages = [];
  while (inputBuffer.length) {
    // MCP stdio uses Content-Length framing. Keep newline JSON as a compatibility
    // path for the existing local smoke tests and older agent gateways.
    const headerEnd = inputBuffer.indexOf(Buffer.from("\r\n\r\n"));
    const firstLineEnd = inputBuffer.indexOf(0x0a);
    const firstBytes = inputBuffer.subarray(0, Math.max(firstLineEnd, 0)).toString("utf8").trim();
    if (/^content-length\s*:/i.test(firstBytes)) {
      if (headerEnd < 0) break;
      const headers = inputBuffer.subarray(0, headerEnd).toString("ascii").split(/\r?\n/);
      const lengthHeader = headers.find((header) => /^content-length\s*:/i.test(header));
      const contentLength = Number(lengthHeader?.split(":").slice(1).join(":").trim());
      if (!Number.isSafeInteger(contentLength) || contentLength < 0) {
        inputBuffer = inputBuffer.subarray(headerEnd + 4);
        messages.push({ error: new Error("Invalid MCP Content-Length header"), framing: "content-length" });
        continue;
      }
      const bodyStart = headerEnd + 4;
      if (inputBuffer.length < bodyStart + contentLength) break;
      const body = inputBuffer.subarray(bodyStart, bodyStart + contentLength).toString("utf8");
      inputBuffer = inputBuffer.subarray(bodyStart + contentLength);
      messages.push({ body, framing: "content-length" });
      continue;
    }
    if (firstLineEnd < 0) break;
    const line = inputBuffer.subarray(0, firstLineEnd).toString("utf8").trim();
    inputBuffer = inputBuffer.subarray(firstLineEnd + 1);
    if (line) messages.push({ body: line, framing: "line" });
  }
  return messages;
}

async function processMessage(message) {
  let request;
  try {
    if (message.error) throw message.error;
    request = JSON.parse(message.body);
    const response = await handleRequest(request);
    if (response) writeMessage(response, message.framing);
  } catch (error) {
    writeMessage({
      jsonrpc: "2.0",
      id: request?.id ?? null,
      error: { code: error.rpcCode || -32000, message: error.message, data: error.data || error.details || {} },
    }, message.framing);
  }
}

function drainInput() {
  for (const message of takeMessages()) {
    processing = processing.then(() => processMessage(message)).catch(() => {});
  }
}

stdin.on("data", (chunk) => {
  inputBuffer = Buffer.concat([inputBuffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
  drainInput();
});
