// Uso do PLANO de cada CLI (o widget do canto superior esquerdo): quanto da cota da conta já foi usado. Não lê
// token nem credencial de nenhum CLI e não chama API de uso: só o que o próprio CLI grava ou mostra.
// - Claude Code: o JSON que ele manda ao statusLine (rate_limits.five_hour / seven_day), que o gancho do Engram repassa.
// - Codex: o rate_limits dos eventos token_count do rollout mais novo (~/.codex/sessions/AAAA/MM/DD/*.jsonl).
// - Antigravity: `agy usage --json` (em segundo plano, com timeout; não gasta cota).
// - OpenCode: as respostas no opencode.db (só a tabela message, só leitura): tokens do dia e da semana. O limite dos
//   modelos grátis não é publicado: fica sem dado.
// Os tokens do dia e da semana de Claude e Codex vêm do medidor de uso (uso.js), só das janelas do Engram.

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');

const MIN = 60_000;
const CODEX_A_CADA = MIN, CLI_A_CADA = 10 * MIN, AO_ABRIR = MIN; // AO_ABRIR: ao expandir, refaz o que tiver mais de 1 min
const AGY_TIMEOUT = 20_000;
const CAUDA = 512 * 1024; // do rollout, lê só o fim

const dois = n => String(n).padStart(2, '0');
const diaDe = d => `${d.getFullYear()}-${dois(d.getMonth() + 1)}-${dois(d.getDate())}`;
const pct = v => Math.max(0, Math.min(100, Math.round(Number(v) * 10) / 10));

/** Nome da janela de limite pelo tamanho em minutos (nunca supõe "5 h" ou "semana"). */
function rotuloDaJanela(min) {
  min = Number(min) || 0;
  if (min === 10080) return 'semana';
  if (min === 1440) return 'dia';
  if (min > 0 && min < 1440) return `${Math.round(min / 60)} h`;
  if (min >= 1440) return `${Math.round(min / 1440)} dias`;
  return 'limite';
}

/** Uma janela de limite já renovada (passou do resets_at) vale 0%: o número guardado é de antes. */
function janela(rotulo, usado, renova, minutos = 0, agora = Date.now()) {
  const r = renova ? new Date(renova) : null;
  const venceu = r && !Number.isNaN(r.getTime()) && r.getTime() <= agora;
  return { rotulo, usado: venceu ? 0 : pct(usado), renova: r && !Number.isNaN(r.getTime()) ? r.toISOString() : null, minutos, renovou: !!venceu };
}

// ---------------------------------------------------------------- Claude Code (statusLine)

const NOMES_CLAUDE = { five_hour: ['5 h', 300], seven_day: ['semana', 10080], seven_day_opus: ['semana (Opus)', 10080], seven_day_sonnet: ['semana (Sonnet)', 10080] };

/** rate_limits do statusLine → janelas. resets_at em segundos (epoch) ou texto ISO. */
function janelasDoClaude(limites, agora = Date.now()) {
  const saida = [];
  if (!limites || typeof limites !== 'object') return saida;
  for (const [k, v] of Object.entries(limites)) {
    if (!v || typeof v !== 'object' || !Number.isFinite(Number(v.used_percentage))) continue;
    const [rotulo, minutos] = NOMES_CLAUDE[k] || [k.replace(/_/g, ' '), 0];
    const r = typeof v.resets_at === 'number' ? v.resets_at * 1000 : v.resets_at;
    saida.push(janela(rotulo, v.used_percentage, r, minutos, agora));
  }
  return saida;
}

// ---------------------------------------------------------------- Codex (rollout)

const SESSOES_CODEX = () => path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'sessions');

/** Os rollouts mais novos (pelas pastas AAAA/MM/DD, do dia mais recente para trás), até `max`. */
async function rolloutsRecentes(base = SESSOES_CODEX(), max = 6) {
  const nums = async d => (await fsp.readdir(d).catch(() => [])).filter(n => /^\d+$/.test(n)).sort().reverse();
  const achados = [];
  for (const a of await nums(base)) for (const m of await nums(path.join(base, a))) for (const d of await nums(path.join(base, a, m))) {
    const pasta = path.join(base, a, m, d);
    const arqs = (await fsp.readdir(pasta).catch(() => [])).filter(n => n.endsWith('.jsonl'));
    const comData = await Promise.all(arqs.map(async n => ({ arq: path.join(pasta, n), quando: (await fsp.stat(path.join(pasta, n)).catch(() => null))?.mtimeMs || 0 })));
    achados.push(...comData.sort((x, y) => y.quando - x.quando));
    if (achados.length >= max) return achados.slice(0, max);
  }
  return achados;
}

/** O último rate_limits de um rollout (lê só o fim do arquivo). */
async function ultimoLimiteCodex(arq) {
  let fh;
  try {
    fh = await fsp.open(arq, 'r');
    const { size } = await fh.stat();
    const ini = Math.max(0, size - CAUDA);
    const buf = Buffer.alloc(size - ini);
    await fh.read(buf, 0, buf.length, ini);
    const linhas = buf.toString('utf8').split('\n');
    for (let i = linhas.length - 1; i >= 0; i--) {
      if (!linhas[i].includes('"rate_limits"')) continue;
      let o; try { o = JSON.parse(linhas[i]); } catch { continue; }
      const p = o.payload || o;
      if (p?.type === 'token_count' && p.rate_limits && typeof p.rate_limits === 'object') return { limites: p.rate_limits, quando: o.timestamp || null };
    }
  } catch { /* sem leitura */ } finally { await fh?.close().catch(() => {}); }
  return null;
}

function janelasDoCodex(rl, agora = Date.now()) {
  const saida = [];
  for (const k of ['primary', 'secondary']) {
    const v = rl?.[k];
    if (!v || !Number.isFinite(Number(v.used_percent))) continue;
    const r = Number.isFinite(Number(v.resets_at)) ? Number(v.resets_at) * 1000 : null;
    saida.push(janela(rotuloDaJanela(v.window_minutes), v.used_percent, r, Number(v.window_minutes) || 0, agora));
  }
  return saida;
}

// ---------------------------------------------------------------- Antigravity (agy usage --json)

function janelasDoAgy(saida, agora = Date.now()) {
  let o;
  try { o = JSON.parse(String(saida).trim()); } catch { return null; }
  const grupos = o?.command?.data?.groups;
  if (!Array.isArray(grupos)) return null;
  const lista = [];
  for (const g of grupos) for (const b of Array.isArray(g?.buckets) ? g.buckets : []) {
    if (!Number.isFinite(Number(b?.remaining_fraction))) continue;
    const minutos = b.window === 'weekly' ? 10080 : b.window === 'daily' ? 1440 : 0;
    const base = b.window === 'weekly' ? 'semana' : b.window === 'daily' ? 'dia' : String(b.name || b.id || 'limite');
    const rotulo = grupos.length > 1 && g.name ? `${base} (${String(g.name).slice(0, 30)})` : base;
    lista.push(janela(rotulo, (1 - Number(b.remaining_fraction)) * 100, b.reset_time, minutos, agora));
  }
  return lista;
}

// ---------------------------------------------------------------- OpenCode (opencode.db)

const BANCO_OPENCODE = () => path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'opencode', 'opencode.db');

/** Respostas e tokens do dia e dos últimos 7 dias, e os modelos usados. null sem o banco. */
function lerOpenCode(arq = BANCO_OPENCODE(), agora = new Date()) {
  if (!fs.existsSync(arq)) return null;
  let db;
  try {
    const { DatabaseSync } = require('node:sqlite');
    db = new DatabaseSync(arq, { readOnly: true });
    const hoje0 = new Date(agora.getFullYear(), agora.getMonth(), agora.getDate()).getTime();
    const semana0 = hoje0 - 6 * 86_400_000;
    // o filtro e a soma ficam no SQLite (json_extract): sem JSON.parse de cada mensagem no processo principal
    const tot = "COALESCE(json_extract(data, '$.tokens.total'), COALESCE(json_extract(data, '$.tokens.input'), 0) + COALESCE(json_extract(data, '$.tokens.output'), 0)"
      + " + COALESCE(json_extract(data, '$.tokens.reasoning'), 0) + COALESCE(json_extract(data, '$.tokens.cache.read'), 0) + COALESCE(json_extract(data, '$.tokens.cache.write'), 0))";
    const onde = "FROM message WHERE time_created >= ? AND json_extract(data, '$.role') = 'assistant' AND json_extract(data, '$.tokens') IS NOT NULL";
    const soma = desde => { const r = db.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(${tot}), 0) AS tk ${onde}`).get(desde); return { respostas: Number(r.n) || 0, tokens: Number(r.tk) || 0 }; };
    const hoje = soma(hoje0), semana = soma(semana0);
    const modelos = new Map(db.prepare(`SELECT json_extract(data, '$.modelID') AS m, COUNT(*) AS n ${onde} AND m IS NOT NULL GROUP BY m ORDER BY n DESC LIMIT 3`).all(semana0).map(r => [String(r.m).slice(0, 60), r.n]));
    return { hoje, semana, modelos: [...modelos.keys()] };
  } catch { return null; } finally { try { db?.close(); } catch { /* segue */ } }
}

// ---------------------------------------------------------------- o conjunto

class UsoPlano {
  /**
   * provedores: para achar o agy e saber o que está instalado; uso: o medidor (tokens por provedor);
   * avisar: o aviso ao vivo para a tela ({ tipo: 'uso-plano' }).
   */
  constructor({ provedores, uso, avisar, rodar, registrar, arquivo = null }) {
    this.provedores = provedores;
    this.uso = uso;
    this.avisar = avisar || (() => {});
    this.rodar = rodar;
    this.registrar = registrar || (() => {});
    this.dados = { claude: null, codex: null, antigravity: null, opencode: null }; // { janelas, visto, ... }
    this.lidoEm = { codex: 0, antigravity: 0, opencode: 0 };
    this.rodando = new Set();
    this.agyExe = undefined; // cache do caminho do agy (acharNoPath é síncrono)
    this.timers = [];
    // o último rate_limits do Claude fica num arquivo: ao reabrir o Engram, o widget mostra o de antes (com o
    // "visto há") até a próxima resposta de uma janela Claude. Só números e a hora.
    this.arquivo = arquivo;
    try {
      const salvo = arquivo ? JSON.parse(fs.readFileSync(arquivo, 'utf8')) : null;
      if (salvo?.limites && typeof salvo.visto === 'string' && janelasDoClaude(salvo.limites).length) this.dados.claude = { limites: salvo.limites, visto: salvo.visto };
    } catch { /* sem arquivo (ou estragado): espera a primeira resposta */ }
  }

  iniciar() {
    setTimeout(() => this.atualizar(), 5000);
    this.timers.push(setInterval(() => this.lerCodex(), CODEX_A_CADA));
    this.timers.push(setInterval(() => { if ((this.falhasAgy || 0) < 3) this.lerAgy(); this.lerOC(); }, CLI_A_CADA)); // falhando, só ao expandir
    for (const t of this.timers) t.unref?.();
  }

  parar() { for (const t of this.timers) clearInterval(t); this.timers = []; }

  /** Ao expandir o widget (e na partida): relê o que tiver mais de 1 min. */
  atualizar() {
    const velho = k => Date.now() - this.lidoEm[k] > AO_ABRIR;
    if (velho('codex')) this.lerCodex();
    if (velho('antigravity')) this.lerAgy();
    if (velho('opencode')) this.lerOC();
  }

  /** O gancho do statusLine do Claude Code (evento StatusLine): os rate_limits da conta. */
  claude(limites) {
    const janelas = janelasDoClaude(limites);
    if (!janelas.length) return;
    const antes = JSON.stringify(janelasDoClaude(this.dados.claude?.limites));
    // só os números que o janelasDoClaude usa (o gancho já manda só used_percentage e resets_at)
    const so = Object.fromEntries(Object.entries(limites).filter(([, v]) => v && typeof v === 'object')
      .slice(0, 8).map(([k, v]) => [String(k).slice(0, 40), { used_percentage: Number(v.used_percentage), resets_at: v.resets_at }]));
    this.dados.claude = { limites: so, visto: new Date().toISOString() };
    const mudouAgora = JSON.stringify(janelas) !== antes;
    this.guardarClaude(mudouAgora);
    if (mudouAgora) this.mudou();
  }

  /**
   * Grava o último % do Claude: quando os números mudam, ou no máximo a cada 60 s (o "visto há" depois de
   * reabrir fica no máximo 1 min mais velho). Uma gravação por vez: com várias janelas respondendo, a de
   * agora fica pendente e sai quando a anterior terminar.
   */
  guardarClaude(mudou) {
    if (!this.arquivo) return;
    if (!mudou && Date.now() - (this.guardadoEm || 0) < 60_000) return;
    if (this.guardando) { this.guardarDepois = true; return; }
    this.guardando = true; this.guardadoEm = Date.now();
    fs.writeFile(this.arquivo, JSON.stringify(this.dados.claude), () => {
      this.guardando = false;
      if (this.guardarDepois) { this.guardarDepois = false; this.guardarClaude(true); }
    });
  }

  async lerCodex() {
    if (this.rodando.has('codex')) return;
    this.rodando.add('codex');
    try {
      for (const { arq } of await rolloutsRecentes()) {
        const r = await ultimoLimiteCodex(arq);
        if (!r) continue;
        this.dados.codex = { janelas: janelasDoCodex(r.limites), visto: r.quando || null, plano: typeof r.limites.plan_type === 'string' ? r.limites.plan_type.slice(0, 30) : null };
        break;
      }
    } catch (e) { this.registrar(`uso do plano (Codex): ${e.message}`); }
    finally { this.rodando.delete('codex'); this.lidoEm.codex = Date.now(); this.mudou(); }
  }

  async lerAgy() {
    if (this.rodando.has('antigravity') || !this.rodar) return;
    if (this.agyExe === undefined) this.agyExe = this.provedores?.comando('antigravity') || null;
    if (!this.agyExe) { this.lidoEm.antigravity = Date.now(); return; }
    this.rodando.add('antigravity');
    try {
      const r = await this.rodar(this.agyExe, ['usage', '--json'], { timeout: AGY_TIMEOUT });
      const janelas = r.codigo === 0 ? janelasDoAgy(r.saida) : null;
      if (janelas) { this.dados.antigravity = { janelas, visto: new Date().toISOString() }; this.falhasAgy = 0; }
      else {
        this.falhasAgy = (this.falhasAgy || 0) + 1; // sem login (ou o agy mudou): 3 seguidas e a rodada de 10 min para
        this.registrar(`uso do plano (Antigravity): agy usage não respondeu (código ${r.codigo}, ${this.falhasAgy}ª vez)`);
      }
      if (r.falhou) this.agyExe = undefined; // sumiu: procura de novo da próxima vez
    } catch (e) { this.registrar(`uso do plano (Antigravity): ${e.message}`); }
    finally { this.rodando.delete('antigravity'); this.lidoEm.antigravity = Date.now(); this.mudou(); }
  }

  lerOC() {
    const r = lerOpenCode();
    if (r) this.dados.opencode = { ...r, visto: new Date().toISOString() };
    this.lidoEm.opencode = Date.now();
    this.mudou();
  }

  /** Avisa a tela só quando o resumo muda (o Codex é relido a cada minuto). */
  mudou() {
    const r = this.resumo(), s = JSON.stringify(r);
    if (s === this.ultimoAviso) return;
    this.ultimoAviso = s;
    this.avisar({ tipo: 'uso-plano', resumo: r });
  }

  /** Tokens das janelas do Engram de um provedor: hoje e últimos 7 dias. */
  tokensDo(provedor, agora = new Date()) {
    if (!this.uso?.porProvedor) return null;
    return this.uso.porProvedor(provedor, agora);
  }

  /** O que a tela mostra: uma linha por CLI, com janelas de limite, tokens do dia e da semana e "visto em". */
  resumo() {
    // provedores.resumo() pode procurar o CLI no PATH (síncrono): guardado por 10 min
    if (!this.instalados || Date.now() - this.instalados.em > CLI_A_CADA) {
      let s = null;
      try { s = new Set(this.provedores.resumo().filter(p => p.instalado).map(p => p.id)); } catch { /* mostra todos */ }
      this.instalados = { em: Date.now(), s };
    }
    const instalado = id => !this.instalados.s || this.instalados.s.has(id);
    const oc = this.dados.opencode;
    return {
      clis: [
        { id: 'claude', nome: 'Claude', janelas: janelasDoClaude(this.dados.claude?.limites), visto: this.dados.claude?.visto || null, tokens: this.tokensDo('claude'),
          semDado: this.dados.claude ? null : 'aparece depois da primeira resposta de uma janela Claude no Engram' },
        { id: 'codex', nome: 'Codex', janelas: this.dados.codex?.janelas || [], visto: this.dados.codex?.visto || null, plano: this.dados.codex?.plano || null, tokens: this.tokensDo('codex'),
          semDado: this.dados.codex ? null : 'nenhuma sessão do Codex com limites gravados' },
        { id: 'antigravity', nome: 'Antigravity', janelas: this.dados.antigravity?.janelas || [], visto: this.dados.antigravity?.visto || null, tokens: null,
          semDado: this.dados.antigravity ? null : (this.agyExe === null ? 'Antigravity CLI não encontrado' : 'agy usage ainda não respondeu') },
        { id: 'opencode', nome: 'OpenCode', janelas: [], visto: oc?.visto || null, tokens: oc ? { hoje: oc.hoje, semana: oc.semana } : null, modelos: oc?.modelos || [],
          semDado: oc ? 'o limite dos modelos grátis não é publicado' : 'sem o banco do OpenCode neste computador' },
      ].filter(c => instalado(c.id) || c.janelas.length || c.tokens),
    };
  }
}

module.exports = { UsoPlano, janelasDoClaude, janelasDoCodex, janelasDoAgy, lerOpenCode, ultimoLimiteCodex, rolloutsRecentes, rotuloDaJanela };
