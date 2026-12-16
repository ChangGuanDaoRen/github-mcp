// github-mcp：多 agent 共用的 GitHub MCP Server（stdio，官方 MCP SDK v2）。
// 令牌只从 vault.json 读取；默认只读，只有显式 GITHUB_MCP_READONLY=0/false 才注册写工具。
import { Server } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { createGitHubClient, redactSecrets, VERSION } from './github.mjs';
import { callTool, isReadOnly, listTools } from './tools.mjs';
import { pathToFileURL } from 'node:url';

function errorPayload(cause) {
  const code = cause?.code ?? 'GITHUB_ERROR';
  const message = redactSecrets(cause?.message ?? String(cause));
  const payload = { ok: false, error: message, code };
  if (cause?.status !== null && cause?.status !== undefined) payload.status = cause.status;
  if (cause?.outcome) payload.outcome = cause.outcome;
  if (cause?.retryable) payload.retryable = true;
  if (cause?.retryAfterSeconds !== null && cause?.retryAfterSeconds !== undefined) {
    payload.retry_after_seconds = cause.retryAfterSeconds;
  }
  if (cause?.resetAt) payload.reset_at = cause.resetAt;
  if (cause?.rateLimit) payload.rate_limit = cause.rateLimit;
  if (cause?.requestId) payload.request_id = cause.requestId;
  return payload;
}

export function createGitHubMcpServer({ gh = createGitHubClient(), readonly = isReadOnly(), version = VERSION } = {}) {
  const server = new Server(
    { name: 'github-mcp', version },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler('tools/list', async () => ({ tools: listTools({ readonly }) }));

  server.setRequestHandler('tools/call', async (request, ctx) => {
    const name = request?.params?.name;
    const args = request?.params?.arguments ?? {};
    try {
      const value = await callTool(gh, name, args, { readonly, signal: ctx?.mcpReq?.signal ?? null });
      const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
      const isObject = value !== null && typeof value === 'object' && !Array.isArray(value);
      return {
        content: [{ type: 'text', text }],
        ...(isObject ? { structuredContent: value } : {}),
      };
    } catch (cause) {
      const payload = errorPayload(cause);
      return {
        content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
        isError: true,
      };
    }
  });

  return server;
}

async function main() {
  const server = createGitHubMcpServer();
  const rawBuffer = process.env.GITHUB_MCP_MAX_BUFFER_BYTES;
  let maxBufferSize = 16 * 1024 * 1024;
  if (rawBuffer !== undefined && String(rawBuffer).trim() !== '') {
    if (!/^\d+$/.test(String(rawBuffer).trim()) || Number(rawBuffer) < 1) {
      throw new Error('GITHUB_CONFIG_INVALID: GITHUB_MCP_MAX_BUFFER_BYTES 必须是正整数');
    }
    maxBufferSize = Number(rawBuffer);
  }
  const transport = new StdioServerTransport(undefined, undefined, { maxBufferSize });
  await server.connect(transport);
  const close = async () => { try { await server.close(); } catch { /* 退出中 */ } process.exit(0); };
  process.on('SIGINT', close);
  process.on('SIGTERM', close);
}

// 仅在被直接执行时启动（被测试 import 时不连 stdio）
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main();
  } catch (cause) {
    process.stderr.write(`${redactSecrets(cause?.message ?? String(cause))}\n`);
    process.exit(1);
  }
}
