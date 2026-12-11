// Medidor de uso por agente: tokens de entrada e de saída na conversa inteira e no dia, e um custo estimado
// quando o modelo tem preço conhecido. Lê só o que os CLIs já gravam no disco, sem chamar modelo:
// - Claude Code: o "usage" de cada resposta no .jsonl da conversa. A mesma resposta aparece em várias linhas
//   (uma por bloco), todas com o mesmo usage: conta uma vez por id de mensagem.
// - Codex: os eventos token_count do rollout (last_token_usage de cada um; o modelo vem do turn_context).
// - Antigravity e OpenCode: ainda não (não gravam a conversa num arquivo que o Engram lê).
// O custo é o preço de tabela da API: quem usa a assinatura (conta) não paga por token, então é só uma
// referência de tamanho. A pessoa pode trocar ou acrescentar preços no config.json (precos).

const fsp = require('node:fs/promises');
const zlib = require('node:zlib');

// US$ por milhão de tokens: [entrada, saída, leitura de cache]. Escrita de cache: 1,25 × a entrada (5 min) ou 2 × (1 h).
// Preços da API em 03/11/2026; o que não está aqui aparece só em tokens.
const PRECOS = {
  'claude-fable-5-2': [8, 40, 0.2], 'claude-mythos-5-2': [8, 40, 0.2],
  'claude-fable-5-1': [10, 50, 1], 'claude-mythos-5-1': [10, 50, 1], 'claude-fable-5': [10, 50, 1],
  'claude-opus-5-5': [4, 20, 0.2], 'claude-opus-5': [5, 25, 0.5], 'claude-opus-4-8': [5, 25, 0.5], 'claude-opus-4-7': [5, 25, 0.5], 'claude-opus-4-6': [5, 25, 0.5],
  'claude-sonnet-5-5': [2, 10, 0.1], 'claude-sonnet-5': [2, 10, 0.2], 'claude-sonnet-4-6': [3, 15, 0.3],
  'claude-haiku-5-5': [0.1, 0.5, 0.01], 'claude-haiku-4-5': [1, 5, 0.1],
};
// Faixas do tamanho do contexto (tokens que a última resposta releu): ok, atenção, renovar. Padrões em config: contexto_atencao / contexto_vermelho.
const LIMITE_ATENCAO = 200_000, LIMITE_VERMELHO = 300_000;
const MAX_LEITURA = 16 * 1024 * 1024; // por volta; a conversa enorme é lida em várias voltas

const dois = n => String(n).padStart(2, '0');
const diaDe = d => `${d.getFullYear()}-${dois(d.getMonth() + 1)}-${dois(d.getDate())}`;
const vazio = () => ({ entrada: 0, cache_escrita: 0, cache_lida: 0, saida: 0, custo: 0, sem_preco: 0, estimado: 0, respostas: 0 });

/** "claude-fable-5-3" → { familia: 'fable', versao: 5.3 }; sem número de versão, null. A data no fim (20251001) não conta. */
function familiaVersao(id) {
  const m = /^(?:[a-z]+\/)?(?:claude-)?([a-z]+(?:-[a-z]+)*?)-(\d+)(?:[-.](\d{1,2}))?(?![\d])/.exec(String(id));
  return m ? { familia: m[1], versao: Number(m[2]) + Number(m[3] || 0) / 100 } : null;
}

/** O preço da versão mais próxima da mesma família na tabela (empate: a mais antiga, que costuma custar mais). Nada se inventa: família sem preço na tabela dá null. */
function precoDaFamilia(id, tabela) {
  const alvo = familiaVersao(id);
  if (!alvo) return null;
  let melhor = null;
  for (const [k, v] of Object.entries(tabela)) {
    const f = familiaVersao(k);
    if (!f || f.familia !== alvo.familia) continue;
    const d = Math.abs(f.versao - alvo.versao);
    if (!melhor || d < melhor.d || (d === melhor.d && f.versao < melhor.versao)) melhor = { d, versao: f.versao, v };
  }
  return melhor?.v || null;
}

function somar(alvo, t) { for (const k of Object.keys(alvo)) alvo[k] += t[k] || 0; }

class Uso {
  constructor(cfg = {}) {
    this.cfg = cfg;
    this.sessoes = new Map(); // id → { caminho, lido, ids: Set, total, dias: Map, modelo, provedor }
  }

  /** O preço do modelo: o do config (precos) ou o da tabela; aceita nome com sufixo ([1m], data...). Sem o id exato, ver precoDaFamilia. */
  preco(modelo) { return this.precoComOrigem(modelo)?.preco || null; }

  /** { preco, estimado }: `estimado` quando o preço é herdado da versão mais próxima da mesma família (modelo novo sem preço na tabela). */
  precoComOrigem(modelo) {
    const m = String(modelo || '').toLowerCase().replace(/\[.*?\]/g, '').replace(/^[a-z0-9.-]+\//, '').trim(); // sem o "provedor/" do OpenCode
    const proprios = this.cfg.precos || {};
    const tabela = { ...PRECOS, ...proprios };
    if (tabela[m]) return { preco: tabela[m], estimado: false };
    // o prefixo vale para sufixo (data, [1m]); "fable-5-3" NÃO é o "fable-5" com sufixo: o que sobra não pode ser mais um número de versão
    const chave = Object.keys(tabela).sort((a, b) => b.length - a.length).find(k => m.startsWith(k) && !/^[-.]\d{1,2}(?!\d)/.test(m.slice(k.length)));
    if (chave) return { preco: tabela[chave], estimado: false };
    const herdado = precoDaFamilia(m, tabela);
    return herdado ? { preco: herdado, estimado: true } : null;
  }

  /** Os tokens de uma resposta, já com o custo. `t`: { entrada, cache_escrita_5m, cache_escrita_1h, cache_lida, saida }. */
  conta(modelo, t) {
    const o = this.precoComOrigem(modelo);
    const p = o?.preco;
    const escrita = (t.cache_escrita_5m || 0) + (t.cache_escrita_1h || 0);
    const r = { entrada: t.entrada || 0, cache_escrita: escrita, cache_lida: t.cache_lida || 0, saida: t.saida || 0, custo: 0, sem_preco: 0, respostas: 1, estimado: o?.estimado ? 1 : 0 };
    if (p) {
      const [e, s, l] = p;
      r.custo = (r.entrada * e + (t.cache_escrita_5m || 0) * e * 1.25 + (t.cache_escrita_1h || 0) * e * 2 + r.cache_lida * (l ?? e * 0.1) + r.saida * s) / 1e6;
    } else r.sem_preco = 1;
    return r;
  }

  estado(id, provedor, caminho) {
    let e = this.sessoes.get(id);
    if (!e || e.caminho !== caminho) {
      e = { caminho, lido: 0, ids: new Map(), total: vazio(), dias: new Map(), contexto: 0, modelo: e?.modelo || null, provedor };
      this.sessoes.set(id, e);
    }
    return e;
  }

  /**
   * A janela passou a gravar outra conversa (/clear no Claude, /new no Codex): o gasto da janela continua somando,
   * mas a leitura e o contexto recomeçam no arquivo novo. Voltar a um arquivo já lido (/resume da conversa de
   * antes) continua de onde a leitura dele parou, com o contexto dele: nada é contado duas vezes. No Claude, os ids
   * das respostas valem para a janela toda (uma conversa retomada pode trazer cópias das mesmas respostas).
   */
  novaConversa(id, caminho) {
    const e = this.sessoes.get(id);
    if (!e || e.caminho === caminho) return;
    e.lidos ??= new Map();
    e.lidos.set(e.caminho, { lido: e.lido, contexto: e.contexto });
    const antes = e.lidos.get(caminho);
    Object.assign(e, { caminho, lido: antes?.lido || 0, contexto: antes?.contexto || 0, incompleto: false });
  }

  registrar(e, quando, modelo, tokens, novaResposta = true) {
    const r = this.conta(modelo, tokens);
    if (!novaResposta) r.respostas = 0; // a mesma resposta crescendo não conta como outra
    somar(e.total, r);
    const d = diaDe(quando instanceof Date && !Number.isNaN(quando.getTime()) ? quando : new Date());
    if (!e.dias.has(d)) e.dias.set(d, vazio());
    somar(e.dias.get(d), r);
    if (modelo) e.modelo = modelo;
  }

  /**
   * Lê o que a conversa ganhou desde a última vez. Devolve true se algo mudou. Assíncrono: a primeira leitura de
   * uma conversa grande pode demorar segundos (disco frio, antivírus) e não pode travar o app.
   */
  async atualizar(id, provedor, caminho) {
    if (!caminho || !['claude', 'codex'].includes(provedor)) return false;
    const e = this.estado(id, provedor, caminho);
    if (e.lendo) return false;
    e.lendo = true;
    try { return await this.ler(e, id, provedor, caminho); } finally { e.lendo = false; }
  }

  async ler(e, id, provedor, caminho) {
    let texto;
    if (caminho.endsWith('.zst')) {
      if (e.lido > 0) return false; // compactada: não muda mais
      try { texto = zlib.zstdDecompressSync(await fsp.readFile(caminho)).toString('utf8'); } catch { return false; }
      if (e.caminho !== caminho) return false; // trocou de conversa durante a leitura
      e.lido = 1;
    } else {
      let tam;
      try { tam = (await fsp.stat(caminho)).size; } catch { return false; }
      if (e.caminho !== caminho) return false; // trocou de conversa durante o stat: o lido já é de outro arquivo
      if (tam < e.lido) { // o arquivo recomeçou: conta de novo do zero
        Object.assign(e, { lido: 0, ids: new Map(), lidos: new Map(), total: vazio(), dias: new Map(), contexto: 0 });
      }
      if (tam === e.lido) return false;
      const n = Math.min(tam - e.lido, MAX_LEITURA);
      const buf = Buffer.alloc(n);
      const fh = await fsp.open(caminho, 'r');
      try { await fh.read(buf, 0, n, e.lido); } finally { await fh.close(); }
      if (e.caminho !== caminho) return false; // trocou de conversa durante a leitura: o lido já é do arquivo novo
      const fim = buf.lastIndexOf(0x0a); // só linhas inteiras; o resto fica para a próxima
      if (fim < 0) {
        if (n === MAX_LEITURA) e.lido += n; // linha única maior que 16 MB: pula para não travar a leitura
        else e.incompleto = true;
        return false;
      }
      e.incompleto = false;
      texto = buf.subarray(0, fim + 1).toString('utf8');
      e.lido += fim + 1;
    }
    let mudou = false;
    for (const linha of texto.split('\n')) {
      if (!linha) continue;
      if (provedor === 'claude' ? !linha.includes('"usage"') : !linha.includes('token_count') && !linha.includes('turn_context')) continue;
      let d;
      try { d = JSON.parse(linha); } catch { continue; }
      if (provedor === 'claude') mudou = this.linhaClaude(e, d) || mudou;
      else mudou = this.linhaCodex(e, d) || mudou;
    }
    return mudou;
  }

  linhaClaude(e, d) {
    const m = d.message;
    const u = m?.usage;
    if (!u || d.type !== 'assistant') return false;
    const chave = m.id || d.requestId || d.uuid;
    const c = u.cache_creation || {};
    const h1 = c.ephemeral_1h_input_tokens || 0;
    const m5 = c.ephemeral_5m_input_tokens ?? Math.max(0, (u.cache_creation_input_tokens || 0) - h1);
    const agora = { entrada: u.input_tokens || 0, cache_escrita_5m: m5, cache_escrita_1h: h1, cache_lida: u.cache_read_input_tokens || 0, saida: u.output_tokens || 0 };
    // a mesma resposta aparece em várias linhas (uma por bloco) e, no streaming, a saída pode vir crescendo:
    // vale o maior valor de cada campo, e só a diferença entra na conta
    const antes = chave ? e.ids.get(chave) : null;
    const delta = {};
    let algum = false;
    for (const k of Object.keys(agora)) { delta[k] = Math.max(0, agora[k] - (antes?.[k] || 0)); if (delta[k]) algum = true; }
    const mesclado = antes ? Object.fromEntries(Object.keys(agora).map(k => [k, Math.max(agora[k], antes[k] || 0)])) : agora;
    if (chave) e.ids.set(chave, mesclado);
    // o contexto é o que a ÚLTIMA resposta releu (entrada + cache lida + cache escrita), não o acumulado; subagentes não contam
    if (!d.isSidechain) e.contexto = mesclado.entrada + mesclado.cache_escrita_5m + mesclado.cache_escrita_1h + mesclado.cache_lida;
    if (antes && !algum) return false;
    this.registrar(e, new Date(d.timestamp), m.model, delta, !antes);
    return true;
  }

  linhaCodex(e, d) {
    const p = d.payload || {};
    if (d.type === 'turn_context' && p.model) { e.modelo = p.model; return false; }
    if (p.type !== 'token_count' || !p.info?.last_token_usage) return false;
    const u = p.info.last_token_usage;
    const lida = u.cached_input_tokens || 0, escrita = u.cache_write_input_tokens || 0;
    e.contexto = u.input_tokens || 0; // já inclui o cache; é o que a última chamada releu
    // no Codex, input_tokens já inclui o que veio do cache
    this.registrar(e, new Date(d.timestamp), e.modelo, { entrada: Math.max(0, (u.input_tokens || 0) - lida - escrita), cache_escrita_5m: escrita, cache_lida: lida, saida: u.output_tokens });
    return true;
  }

  /** O uso de uma janela: a conversa inteira e hoje. */
  resumo(id, dia = diaDe(new Date())) {
    const e = this.sessoes.get(id);
    if (!e) return null;
    return { modelo: e.modelo, conversa: { ...e.total }, hoje: { ...(e.dias.get(dia) || vazio()) }, contexto: e.contexto || 0, faixa: this.faixa(e.contexto || 0) };
  }

  /** Os dois limites (config, com padrão 200 mil e 300 mil); valor estranho volta ao padrão. */
  limites() {
    const a = Number(this.cfg.contexto_atencao), v = Number(this.cfg.contexto_vermelho);
    const atencao = a > 0 ? a : LIMITE_ATENCAO;
    return { atencao, vermelho: v > atencao ? v : Math.max(LIMITE_VERMELHO, atencao + 1) };
  }

  /** 'ok' | 'atencao' | 'renovar' */
  faixa(tokens) {
    const l = this.limites();
    return tokens > l.vermelho ? 'renovar' : tokens > l.atencao ? 'atencao' : 'ok';
  }

  /**
   * A tabela "por janela": soma os dias de todas as conversas acompanhadas (a mesma conta do cartão, dia a dia),
   * agrupando pelo NOME da janela (uma janela renovada tem várias sessões) e separando por plano: Claude e Codex
   * não dividem o mesmo limite. `periodo`: 'hoje' ou '30d' (dias do calendário, contando hoje).
   * A parte de cada janela é do custo estimado do plano; sem preço (Codex), dos tokens.
   */
  porJanela(periodo, nomeDe, agora = new Date()) {
    const corte = periodo === '30d' ? diaDe(new Date(agora.getFullYear(), agora.getMonth(), agora.getDate() - 29)) : diaDe(agora);
    const planos = { claude: new Map(), codex: new Map() };
    for (const [id, e] of this.sessoes) {
      const mapa = planos[e.provedor];
      if (!mapa) continue;
      // a renovação do time renomeia a antiga para "<nome>-antigo" e cria a nova com o nome original: é a mesma janela
      const nome = (nomeDe(id) || 'janela removida').replace(/-antigo\d*$/i, '');
      const t = vazio();
      for (const [dia, v] of e.dias) if (dia >= corte && dia <= diaDe(agora)) somar(t, v);
      if (!t.respostas) continue;
      const l = mapa.get(nome) || { ...vazio(), sessoes: 0 };
      somar(l, t); l.sessoes++; // somar() percorre as chaves de l: o nome entra depois, para não virar "nome0"
      mapa.set(nome, l);
    }
    const saida = {};
    for (const [plano, mapa] of Object.entries(planos)) {
      const linhas = [...mapa].map(([nome, l]) => ({ nome, ...l, tokens: l.entrada + l.cache_lida + l.cache_escrita + l.saida }));
      const total = vazio();
      for (const l of linhas) somar(total, l);
      const porCusto = total.custo > 0;
      const base = porCusto ? total.custo : linhas.reduce((s, l) => s + l.tokens, 0);
      for (const l of linhas) l.parte = base ? (porCusto ? l.custo : l.tokens) / base : 0;
      linhas.sort((a, b) => (porCusto ? b.custo - a.custo : 0) || b.tokens - a.tokens);
      saida[plano] = { linhas, total: { ...total, tokens: linhas.reduce((s, l) => s + l.tokens, 0) }, base: porCusto ? 'custo' : 'tokens' };
    }
    return saida;
  }

  /**
   * O gasto de HOJE por janela (nome sem o "-antigo": uma janela renovada soma junto) e por palco, para os limites.
   * `quemE(id)` → { nome, palco }. Cada item: { custo, tokens, sem_preco, estimado } (o custo é estimativa dos registros locais).
   */
  gastoDoDia(quemE, agora = new Date()) {
    const dia = diaDe(agora), janelas = new Map(), palcos = new Map();
    const juntar = (mapa, chave, v) => {
      const l = mapa.get(chave) || { ...vazio() };
      somar(l, v); mapa.set(chave, l);
    };
    for (const [id, e] of this.sessoes) {
      const v = e.dias.get(dia);
      if (!v || !v.respostas) continue;
      const q = quemE(id) || {};
      juntar(janelas, String(q.nome || id).replace(/-antigo\d*$/i, '').toLowerCase(), v);
      juntar(palcos, q.palco ?? 1, v);
    }
    for (const m of [janelas, palcos]) for (const l of m.values()) l.tokens = l.entrada + l.cache_lida + l.cache_escrita + l.saida;
    return { dia, janelas, palcos };
  }

  /**
   * O valor que o limite compara: 'usd' = custo estimado (null quando o plano não tem preço, como o Codex: aí só
   * vale limite em tokens); 'tokens' = tudo que a janela leu e escreveu.
   */
  valorDoLimite(gasto, unidade) {
    if (!gasto) return null;
    if (unidade === 'tokens') return gasto.tokens;
    return gasto.custo > 0 || !gasto.sem_preco ? gasto.custo : null;
  }

  /** Tokens e respostas de um provedor (todas as janelas dele): hoje e nos últimos 7 dias (o widget do plano). */
  porProvedor(provedor, agora = new Date()) {
    const hoje = diaDe(agora), corte = diaDe(new Date(agora.getFullYear(), agora.getMonth(), agora.getDate() - 6));
    const r = { hoje: { respostas: 0, tokens: 0 }, semana: { respostas: 0, tokens: 0 } };
    for (const e of this.sessoes.values()) {
      if (e.provedor !== provedor) continue;
      for (const [dia, v] of e.dias) {
        if (dia < corte || dia > hoje) continue;
        const tk = v.entrada + v.cache_lida + v.cache_escrita + v.saida;
        r.semana.respostas += v.respostas; r.semana.tokens += tk;
        if (dia === hoje) { r.hoje.respostas += v.respostas; r.hoje.tokens += tk; }
      }
    }
    return r;
  }

  /** Hoje, somando todas as janelas acompanhadas (o rodapé do painel). */
  hoje(dia = diaDe(new Date())) {
    const t = vazio();
    for (const e of this.sessoes.values()) if (e.dias.has(dia)) somar(t, e.dias.get(dia));
    return t;
  }
}

module.exports = { Uso, PRECOS, familiaVersao, precoDaFamilia, diaDe };
