// A conversa de uma janela, lida do arquivo que o próprio Claude Code grava
// (~/.claude/projects/<pasta>/<id>.jsonl). Não chama o modelo: não gasta token.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PROJETOS = path.join(os.homedir(), '.claude', 'projects');
const COLADO = /<\/?pasted_content[^>]*>/g;
const LEMBRETE = /<system-reminder>[\s\S]*?<\/system-reminder>/g;
const COMANDO = /<(command-name|command-message|command-args|local-command-stdout|local-command-caveat)>[\s\S]*?<\/\1>/g;
// o cabeçalho de mensagem de colega: "[Engram · mensagem nº 512 de maestro (Maestro, Opus 5.5) · enviada às 02:05]"
// (desde a 0.9.3; as conversas gravadas antes não têm o número nem a hora). O Codex perde o que não é ASCII quando
// a mensagem é colada no Windows ("[Engram  mensagem n 512 de ...  enviada s 02:05]"): nada disso é exigido.
const ENGRAM = /\[Engram\s*·?\s*mensagem (?:n\S?\s*(\d+)\s+)?de (.+?) \(([^,()]+), ([^()]+)\)(?:\s*·?\s*enviada[^\]\n]*)?\]\s*/;
const RESPONDER = /\s*\(Para responder, use mcp__engram__enviar com para="[^"]*"\.\)\s*$/;
const ID = /^[0-9a-f-]{36}$/;
// o resumo que o Claude Code grava quando a conversa enche (versões antigas não marcam isCompactSummary)
const RESUMO = /^\s*This session is being continued from a previous conversation/;

/** O arquivo da conversa `sessao`. Com `pasta`, olha só nela (barato: um existsSync), sem varrer os projetos. */
function achar(sessao, pasta = null) {
  if (!ID.test(sessao || '')) return null;
  if (pasta) { const p = path.join(pasta, `${sessao}.jsonl`); return fs.existsSync(p) ? p : null; }
  try {
    for (const dir of fs.readdirSync(PROJETOS)) {
      const p = path.join(PROJETOS, dir, `${sessao}.jsonl`);
      if (fs.existsSync(p)) return p;
    }
  } catch { /* sem pasta de projetos */ }
  return null;
}

/** A pasta em que a conversa rodou: o Claude grava "cwd" nas linhas e só a retoma dessa mesma pasta. */
function pastaDe(caminho) {
  try {
    const fd = fs.openSync(caminho, 'r');
    const buf = Buffer.alloc(256 * 1024);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    for (const linha of buf.subarray(0, n).toString('utf8').split('\n')) {
      if (!linha.includes('"cwd"')) continue;
      try { const d = JSON.parse(linha); if (d.cwd) return d.cwd; } catch { /* linha cortada no fim do bloco */ }
    }
  } catch { /* sem acesso */ }
  return null;
}

function ler(caminho, desde = 0, ultimos = null) {
  let dados;
  try {
    const fd = fs.openSync(caminho, 'r');
    const tam = fs.fstatSync(fd).size;
    const n = Math.max(0, tam - desde);
    dados = Buffer.alloc(n);
    fs.readSync(fd, dados, 0, n, desde);
    fs.closeSync(fd);
  } catch { return { itens: [], ate: desde }; }
  const fim = dados.lastIndexOf(0x0a);
  if (fim < 0) return { itens: [], ate: desde };
  let itens = [];
  for (const linha of dados.subarray(0, fim + 1).toString('utf8').split('\n')) {
    if (!linha.trim()) continue;
    let r;
    try { r = JSON.parse(linha); } catch { continue; }
    itens.push(...itensDe(r));
  }
  if (ultimos) itens = itens.slice(-ultimos);
  return { itens, ate: desde + fim + 1 };
}

function itensDe(d) {
  if (d.isSidechain || d.isMeta) return [];
  const quando = d.timestamp;
  const conteudo = d.message?.content;
  if (d.type === 'user') {
    // o resumo da compactação vem como mensagem "do usuário", mas ninguém digitou: não vira balão da pessoa
    const bruto = typeof conteudo === 'string' ? conteudo : (conteudo || []).filter(b => b.type === 'text').map(b => b.text || '').join('\n');
    if (d.isCompactSummary || RESUMO.test(bruto)) return [{ tipo: 'resumo', texto: bruto.replace(LEMBRETE, '').trim().slice(0, 60000), quando }];
    if (typeof conteudo === 'string') return textoUsuario(conteudo, quando);
    const saida = [];
    for (const b of conteudo || []) {
      if (b.type === 'text') saida.push(...textoUsuario(b.text || '', quando));
      else if (b.type === 'tool_result') saida.push({ tipo: 'resultado', ref: b.tool_use_id, erro: !!b.is_error, texto: textoResultado(b.content).slice(0, 6000), quando });
    }
    return saida;
  }
  if (d.type === 'assistant') {
    const saida = [];
    for (const b of conteudo || []) {
      if (b.type === 'text' && (b.text || '').trim()) saida.push({ tipo: 'agente', texto: b.text, quando });
      else if (b.type === 'tool_use') {
        const entrada = b.input && typeof b.input === 'object' ? b.input : {};
        saida.push({ tipo: 'ferramenta', id: b.id, nome: b.name || '?', resumo: resumoEntrada(entrada), entrada: JSON.stringify(entrada, null, 1).slice(0, 3000), quando });
      }
    }
    return saida;
  }
  if (d.type === 'system' && d.subtype === 'compact_boundary') return [{ tipo: 'marco', texto: 'conversa compactada', quando }];
  return [];
}

function textoUsuario(texto, quando) {
  texto = String(texto || '').replace(LEMBRETE, '').replace(COMANDO, '').replace(COLADO, '').trim();
  if (!texto) return [];
  if (texto.startsWith('[Request interrupted')) return [{ tipo: 'marco', texto: 'interrompido', quando }];
  const m = ENGRAM.exec(texto);
  if (m && m.index < 40) {
    return [{ tipo: 'colega', de: m[2], papel: m[3], modelo: m[4], ...(m[1] ? { n: Number(m[1]) } : {}), texto: texto.slice(m.index + m[0].length).replace(RESPONDER, '').trim(), quando }];
  }
  return [{ tipo: 'voce', texto, quando }];
}

function textoResultado(c) {
  if (typeof c === 'string') return c;
  return (c || []).map(b => (b.type === 'text' ? b.text || '' : b.type === 'tool_reference' ? `(carregou ${b.tool_name || 'ferramenta'})` : b.type === 'image' ? '(imagem)' : '')).join('\n');
}

function resumoEntrada(e) {
  for (const k of ['para', 'quem', 'nome', 'tabela', 'caminho', 'pasta', 'sistema', 'id', 'texto', 'termo', 'file_path', 'pattern', 'command', 'description', 'query', 'sql', 'where']) {
    const v = e[k];
    if (['string', 'number'].includes(typeof v) && String(v).trim()) return String(v).replace(/\n/g, ' ').slice(0, 140);
  }
  return '';
}

module.exports = { achar, pastaDe, ler, textoUsuario, resumoEntrada };
