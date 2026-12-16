// github-mcp：多 agent 共用的 GitHub MCP Server（stdio，官方 MCP SDK v2）。
// 令牌只从 C:/my/key/vault.json（env.GITHUB_MCP_TOKEN）读取；GITHUB_MCP_READONLY=1 时只注册只读工具。
import { Server } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { createGitHubClient, redactSecrets } from './github.mjs';
import { callTool, isReadOnly, listTools } from './tools.mjs';

export function createGitHubMcpServer({ gh = createGitHubClient(), readonly = isReadOnly(), version = '0.1.0' } = {}) {
  const server = new Server(
    { name: 'github-mcp', version },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler('tools/list', async () => ({ tools: listTools({ readonly }) }));

  server.setRequestHandler('tools/call', async (request) => {
    const name = request?.params?.name;
    const args = request?.params?.arguments ?? {};
    try {
      const value = await callTool(gh, name, args, { readonly });
      const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
      const isObject = value !== null && typeof value === 'object' && !Array.isArray(value);
      return {
        content: [{ type: 'text', text }],
        ...(isObject ? { structuredContent: value } : {}),
      };
    } catch (cause) {
      const message = redactSecrets(cause?.message ?? String(cause));
      return {
        content: [{ type: 'text', text: JSON.stringify({ ok: false, error: message, code: cause?.code ?? 'GITHUB_ERROR' }, null, 2) }],
        isError: true,
      };
    }
  });

  return server;
}

async function main() {
  const server = createGitHubMcpServer();
  const maxBufferSize = Number(process.env.GITHUB_MCP_MAX_BUFFER_BYTES) > 0 ? Number(process.env.GITHUB_MCP_MAX_BUFFER_BYTES) : 16 * 1024 * 1024;
  const transport = new StdioServerTransport(undefined, undefined, { maxBufferSize });
  await server.connect(transport);
  const close = async () => { try { await server.close(); } catch { /* 退出中 */ } process.exit(0); };
  process.on('SIGINT', close);
  process.on('SIGTERM', close);
}

import { pathToFileURL } from 'node:url';

// 仅在被直接执行时启动（被测试 import 时不连 stdio）
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
