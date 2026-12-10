// Servidor local (127.0.0.1) que os AGENTES usam: as ferramentas do time (MCP) e os ganchos.
// A tela não passa por aqui (ela fala com o app por IPC). Exige o token e o Host certo.

const http = require('node:http');
const crypto = require('node:crypto');
const { Readable } = require('node:stream');

const igual = (a, b) => {
  const x = Buffer.from(String(a || '')), y = Buffer.from(String(b || ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};
// cabeçalhos do MCP (Streamable HTTP) que passam pela ponte, nos dois sentidos
const VAI = ['content-type', 'accept', 'mcp-session-id', 'mcp-protocol-version', 'last-event-id'];
const VEM = ['content-type', 'mcp-session-id', 'mcp-protocol-version', 'cache-control', 'www-authenticate'];

function criarServidorLocal({ cfg, token, janelas, mcp, registrar }) {
  const hosts = new Set([`127.0.0.1:${cfg.porta}`, `localhost:${cfg.porta}`]);
  /**
   * O token do Engram vale para tudo (as janelas abertas antes da 0.9.4 ainda o têm). O token de uma janela
   * (o ENGRAM_TOKEN dela) só vale para a própria sessão, e só enquanto ela está aberta: em /mcp, a do
   * X-Engram-Sessao; em /eventos, a do corpo; na ponte, a do caminho. Nunca age como outra janela.
   */
  const autenticado = (req, sessao = null) => {
    const dado = req.headers['x-engram-token'];
    if (igual(dado, token)) return true;
    return !!sessao && janelas.ativas.has(sessao) && igual(dado, janelas.tokenDaJanela(sessao));
  };
  const responder = (res, status, corpo) => {
    if (corpo === undefined) { res.writeHead(status); res.end(); return; }
    const texto = JSON.stringify(corpo);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(texto) });
    res.end(texto);
  };

  const servidor = http.createServer((req, res) => {
    if (!hosts.has(req.headers.host || '') || req.headers.origin) return responder(res, 403, { erro: 'origem não permitida' });
    const ponte = /^\/mcp-ponte\/([^/?#]+)\/([^/?#]+)$/.exec(req.url);
    if (ponte) {
      let sessao, id;
      try { [sessao, id] = [decodeURIComponent(ponte[1]), decodeURIComponent(ponte[2])]; } catch { return responder(res, 404, { erro: 'não existe' }); }
      if (!autenticado(req, sessao) || String(req.headers['x-engram-sessao'] || '') !== sessao) return responder(res, 401, { erro: 'sem token' });
      return repassar(req, res, sessao, id).catch(e => {
        registrar(`ponte MCP ${id}: ${e.message}`);
        if (!res.headersSent) responder(res, 502, { erro: 'o MCP não respondeu' }); else res.destroy();
      });
    }
    // /eventos: a sessão vem no corpo (o gancho manda), então o token da janela é conferido depois de ler
    const sessaoPedida = req.url === '/mcp' ? String(req.headers['x-engram-sessao'] || '') : null;
    if (req.url !== '/eventos' && !autenticado(req, sessaoPedida)) return responder(res, 401, { erro: 'sem token' });
    if (req.url === '/eventos' && !req.headers['x-engram-token']) return responder(res, 401, { erro: 'sem token' });
    if (req.method === 'GET' && req.url === '/mcp') { res.writeHead(405, { Allow: 'POST' }); return res.end(); }
    if (req.method !== 'POST' || !['/mcp', '/eventos'].includes(req.url)) return responder(res, 404, { erro: 'não existe' });
    let bruto = '';
    req.setEncoding('utf8');
    req.on('data', c => { bruto += c; if (bruto.length > 2_000_000) req.destroy(); });
    req.on('end', async () => {
      let corpo;
      try { corpo = JSON.parse(bruto || '{}'); } catch { return responder(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'JSON inválido' } }); }
      if (req.url === '/eventos') {
        if (!autenticado(req, typeof corpo?.sessao === 'string' ? corpo.sessao : null)) return responder(res, 401, { erro: 'sem token' });
        let r = null;
        try { r = janelas.evento(corpo); } catch (e) { registrar(`evento: ${e.message}`); }
        return responder(res, 200, r?.negar ? { ok: true, negar: r.negar } : { ok: true }); // negar: o gancho barra a ferramenta
      }
      const sessao = String(req.headers['x-engram-sessao'] || '');
      try {
        if (Array.isArray(corpo)) {
          const respostas = [];
          for (const m of corpo) { const r = await mcp.tratar(janelas, sessao, m); if (r) respostas.push(r); }
          return respostas.length ? responder(res, 200, respostas) : responder(res, 202);
        }
        const r = await mcp.tratar(janelas, sessao, corpo);
        return r ? responder(res, 200, r) : responder(res, 202);
      } catch (e) {
        registrar(`mcp: ${e.message}`);
        return responder(res, 500, { jsonrpc: '2.0', id: corpo?.id ?? null, error: { code: -32603, message: 'erro no Engram' } });
      }
    });
  });
  /**
   * Ponte do Antigravity para um MCP HTTP: o arquivo da janela só tem este endereço local; o endereço de
   * verdade e os cabeçalhos com segredo saem do cofre agora, na memória. Só repassa para o MCP configurado.
   */
  async function repassar(req, res, sessao, id) {
    const alvo = await janelas.ponteMcp(sessao, id);
    if (!alvo) return responder(res, 404, { erro: 'MCP não ligado a esta janela' });
    let corpo;
    if (!['GET', 'HEAD', 'DELETE'].includes(req.method)) {
      const partes = [];
      let total = 0;
      for await (const c of req) { total += c.length; if (total > 8_000_000) return responder(res, 413, { erro: 'grande demais' }); partes.push(c); }
      corpo = Buffer.concat(partes);
    }
    const cab = new Headers();
    for (const k of VAI) if (req.headers[k]) cab.set(k, String(req.headers[k]));
    for (const [k, v] of Object.entries(alvo.headers)) cab.set(k, String(v));
    const parar = new AbortController();
    res.on('close', () => parar.abort());
    let url = alvo.url, r;
    for (let i = 0; ; i++) {
      r = await fetch(url, { method: req.method, headers: cab, body: corpo, redirect: 'manual', signal: parar.signal });
      const para = r.status >= 300 && r.status < 400 && r.headers.get('location');
      if (!para || i >= 3) break;
      const prox = new URL(para, url);
      if (prox.origin !== new URL(alvo.url).origin) break; // os cabeçalhos com segredo não vão para outro servidor
      url = prox.href;
    }
    const volta = {};
    for (const k of VEM) { const v = r.headers.get(k); if (v) volta[k] = v; }
    res.writeHead(r.status, volta);
    if (!r.body) return res.end();
    Readable.fromWeb(r.body).on('error', () => res.destroy()).pipe(res);
  }

  return new Promise((resolve, reject) => {
    servidor.once('error', reject);
    servidor.listen(cfg.porta, '127.0.0.1', () => resolve(servidor));
  });
}

module.exports = { criarServidorLocal };
