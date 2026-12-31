// 假的 Anthropic 接口（只给测试和 api-mode-check.mjs 用）：记下每个请求带的凭据和工具结果，按 mode 回一段。不联网。
import { createServer } from 'node:http';

/** command：第一轮让 Claude 执行的命令（为 null 就直接回话）。mode：ok、unauthorized、credit。 */
export async function fakeAnthropic({ command = null, mode = 'ok', usage = { input_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 1000, output_tokens: 20 } } = {}) {
  const seen = [];
  const server = createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      let ask = {};
      try {
        ask = JSON.parse(body);
      } catch {
        // 不是 JSON 的照样记
      }
      const results = (ask.messages ?? []).flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((c) => c.type === 'tool_result');
      seen.push({ path: req.url, apiKey: req.headers['x-api-key'] ?? null, bearer: req.headers.authorization ?? null, model: ask.model, ttl: /"ttl":"1h"/.test(body) ? '1h' : null, results: JSON.stringify(results) });
      const error = { unauthorized: [401, 'authentication_error', 'invalid x-api-key'], credit: [400, 'invalid_request_error', 'Your credit balance is too low to access the Anthropic API.'] }[mode];
      if (error) {
        res.writeHead(error[0], { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ type: 'error', error: { type: error[1], message: error[2] } }));
      }
      const shell = (ask.tools ?? []).map((t) => t.name).find((n) => n === 'Bash' || n === 'PowerShell');
      const useTool = command !== null && shell && results.length === 0;
      const id = `msg_${seen.length}`;
      if (!ask.stream) {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ id, type: 'message', role: 'assistant', model: ask.model, content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage }));
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = (type, rest) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...rest })}\n\n`);
      send('message_start', { message: { id, type: 'message', role: 'assistant', model: ask.model, content: [], stop_reason: null, usage: { ...usage, output_tokens: 1 } } });
      send('content_block_start', { index: 0, content_block: useTool ? { type: 'tool_use', id: `toolu_${seen.length}`, name: shell, input: {} } : { type: 'text', text: '' } });
      send('content_block_delta', { index: 0, delta: useTool ? { type: 'input_json_delta', partial_json: JSON.stringify({ command, description: '看环境' }) } : { type: 'text_delta', text: 'ok' } });
      send('content_block_stop', { index: 0 });
      send('message_delta', { delta: { stop_reason: useTool ? 'tool_use' : 'end_turn' }, usage: { output_tokens: usage.output_tokens } });
      send('message_stop', {});
      res.end();
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, seen, close: () => new Promise((r) => (server.close(r), server.closeAllConnections())) };
}
