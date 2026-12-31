import { createInterface } from 'node:readline';

export function startMcpStdioServer({
  name = 'mcp-stdio-server',
  version = '0.2.0',
  tools = [],
  resources = [],
  resourceTemplates = [],
  listResources,
  onReadResource,
  onToolCall,
} = {}) {
  const toolMap = new Map(tools.map((t) => [t.name, t]));
  const hasResources = Boolean(
    (Array.isArray(resources) && resources.length > 0) ||
      (Array.isArray(resourceTemplates) && resourceTemplates.length > 0) ||
      typeof listResources === 'function' ||
      typeof onReadResource === 'function',
  );

  function log(...args) {
    try {
      process.stderr.write(`[${name}] ${args.map(String).join(' ')}\n`);
    } catch {
      /* ignore */
    }
  }

  function write(obj) {
    try {
      process.stdout.write(JSON.stringify(obj) + '\n');
    } catch (e) {
      log('stdout write failed:', e?.message || e);
    }
  }

  const ok = (id, result) => write({ jsonrpc: '2.0', id, result });
  const err = (id, code, message, data) =>
    write({ jsonrpc: '2.0', id, error: { code, message, ...(data !== undefined ? { data } : {}) } });

  async function dispatch(msg) {
    if (!msg || typeof msg !== 'object') {
      return err(null, -32600, 'Invalid Request');
    }
    const { id, method, params } = msg;
    const isNotification = id === undefined || id === null;

    try {
      switch (method) {
        case 'initialize': {
          const pv =
            typeof params?.protocolVersion === 'string' && params.protocolVersion
              ? params.protocolVersion
              : '2025-03-26';
          log('initialize from', params?.clientInfo?.name || 'unknown', 'protocolVersion=', pv);
          return ok(id, {
            protocolVersion: pv,
            capabilities: {
              tools: { listChanged: false },
              ...(hasResources ? { resources: { subscribe: false, listChanged: false } } : {}),
            },
            serverInfo: { name, version },
          });
        }
        case 'notifications/initialized':
        case 'initialized':
          return;
        case 'ping':
          return ok(id, {});
        case 'tools/list':
          return ok(id, { tools });
        case 'tools/call': {
          const toolName = params?.name;
          const args = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
          if (!toolMap.has(toolName)) {
            return err(id, -32602, `Unknown tool: ${toolName}`);
          }
          let result;
          try {
            result = await onToolCall(toolName, args);
          } catch (e) {
            const body = e?.body && typeof e.body === 'object' && !Array.isArray(e.body) ? e.body : null;
            const code =
              typeof e?.code === 'string' && e.code
                ? e.code
                : body && typeof body.code === 'string' && body.code
                  ? body.code
                  : 'TOOL_ERROR';
            const message = e?.message || String(e);
            const revision =
              e?.revision ?? body?.revision ?? body?.actualRevision ?? body?.currentRevision;
            const field = e?.field ?? body?.field;
            const detailParts = [];
            if (typeof field === 'string' && field) detailParts.push(`field=${field}`);
            if (revision !== undefined && revision !== null) detailParts.push(`revision=${revision}`);
            const detailText = detailParts.length > 0 ? ` [${detailParts.join(', ')}]` : '';
            return ok(id, {
              content: [{ type: 'text', text: `Tool error: ${message}${detailText}` }],
              structuredContent: {
                ok: false,
                code,
                message,
                error: message,
                ...(e?.status !== undefined ? { status: e.status } : {}),
                ...(revision !== undefined && revision !== null ? { revision } : {}),
                ...(typeof field === 'string' && field ? { field } : {}),
                ...(body ? { body } : {}),
              },
              isError: true,
            });
          }
          if (result && Array.isArray(result.content)) {
            return ok(id, result);
          }
          const isError = result?.isError === true || result?.ok === false;
          const text = typeof result === 'string' ? result : JSON.stringify(result);
          return ok(id, {
            content: [{ type: 'text', text }],
            ...(result && typeof result === 'object' ? { structuredContent: result } : {}),
            ...(isError ? { isError: true } : {}),
          });
        }
        case 'resources/list': {
          if (!hasResources) {
            return ok(id, { resources: [] });
          }
          const list = typeof listResources === 'function' ? await listResources() : resources;
          return ok(id, { resources: Array.isArray(list) ? list : [] });
        }
        case 'resources/templates/list': {
          return ok(id, { resourceTemplates: Array.isArray(resourceTemplates) ? resourceTemplates : [] });
        }
        case 'resources/read': {
          const uri = typeof params?.uri === 'string' ? params.uri.trim() : '';
          if (!uri) {
            return err(id, -32602, 'Resource uri is required');
          }
          if (typeof onReadResource !== 'function') {
            return err(id, -32002, `Resource not found: ${uri}`);
          }
          const res = await onReadResource(uri);
          if (!res || !Array.isArray(res.contents) || res.contents.length === 0) {
            return err(id, -32002, `Resource not found: ${uri}`);
          }
          return ok(id, res);
        }
        case 'shutdown':
          if (!isNotification) ok(id, {});
          process.exit(0);
          return;
        default:
          if (isNotification) return;
          return err(id, -32601, `Method not found: ${method}`);
      }
    } catch (e) {
      log('dispatch error:', e?.message || e);
      if (!isNotification) err(id, -32603, `Internal error: ${e?.message || String(e)}`);
    }
  }

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const s = line.trim();
    if (!s) return;
    let msg;
    try {
      msg = JSON.parse(s);
    } catch {
      return err(null, -32700, 'Parse error');
    }
    if (Array.isArray(msg)) {
      return err(null, -32600, 'Batch requests are not supported');
    }
    void dispatch(msg);
  });

  rl.on('close', () => process.exit(0));
  process.on('uncaughtException', (e) => log('uncaughtException:', e?.stack || String(e)));
  process.on('unhandledRejection', (e) => log('unhandledRejection:', e?.stack || String(e)));
}
