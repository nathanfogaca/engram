// A lista de modelos de cada agente (Claude Code, Codex, Antigravity, OpenCode), lida do que o próprio CLI já tem,
// sem chave de API nem login novo:
// - Claude Code: o catálogo que ele mesmo guarda em ~/.claude/cache/model-catalog/*-cc.json (os modelos da seção "main").
//   É um cache interno do CLI, sem contrato público: se o formato mudar, a lista só não atualiza e fica a última boa.
// - Codex: o ~/.codex/models_cache.json que o Codex grava (os de visibility "list").
// - Antigravity: `agy models` (a lista da conta logada, "id<TAB>nome").
// - OpenCode: `opencode models` (um "provedor/modelo" por linha, só dos provedores logados ou gratuitos).
// A lista fica em disco (modelos.json na pasta de dados do Engram), atualiza ao abrir o Engram e uma vez por dia.
// Se uma fonte falha ou volta vazia, vale a última lista boa e, sem ela, a lista embutida em provedores.js.
// Nome e resumo: os conhecidos (CONHECIDOS) ou o nome que a fonte deu; para um id novo sem nome, um nome legível
// gerado do id. O resumo nunca é inventado: só os conhecidos têm.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ID_VALIDO = /^\w[\w.:/@[\]-]{0,99}$/; // não começa com "-": `--model -x` seria lido como opção
const DIA = 24 * 3600 * 1000;
const MAX_POR_AGENTE = 200;

/** "claude-fable-5-2" → "Fable 5.2"; "gemini-4-carbon-high" → "Gemini 4 Carbon High". Só para id sem nome conhecido. */
function nomeLegivel(id) {
  let s = String(id).replace(/^[^/]*\//, '').replace(/^claude-/, '').replace(/-\d{8}$/, '');
  const partes = s.split(/[-_]/).filter(Boolean);
  const fora = [];
  for (let i = 0; i < partes.length; i++) {
    const p = partes[i];
    // número seguido de número vira versão: 5-2 → 5.2
    if (/^\d+$/.test(p) && /^\d+$/.test(partes[i + 1] || '') && partes[i + 1].length <= 2) { fora.push(`${p}.${partes[++i]}`); continue; }
    fora.push(/^\d/.test(p) ? p : p.charAt(0).toUpperCase() + p.slice(1));
  }
  return fora.join(' ') || String(id);
}

class CatalogoModelos {
  /**
   * @param {{ arquivo: string, conhecidos?: object, comando: (id)=>string[]|null, rodar: Function, registrar?: Function, aoMudar?: Function, casa?: string }} o
   * `conhecidos`: { agente: [{ id, nome, resumo }] } (a lista embutida, para os nomes e resumos em português).
   */
  constructor({ arquivo, conhecidos = {}, comando, rodar, registrar = () => {}, aoMudar = () => {}, casa = os.homedir() }) {
    Object.assign(this, { arquivo, comando, rodar, registrar, aoMudar, casa });
    this.conhecidos = {};
    for (const [ag, lista] of Object.entries(conhecidos)) this.conhecidos[ag] = new Map(lista.filter(m => m.id).map(m => [m.id, m]));
    this.dados = {}; // agente → { buscado, modelos: [{ id, nome, resumo? }] }
    this.fontes = { claude: () => this.doClaude(), codex: () => this.doCodex(), antigravity: () => this.doAntigravity(), opencode: () => this.doOpencode() };
    this.carregar();
  }

  /** A lista atual do agente (sem o "Padrão"), ou null se nunca veio nada: aí vale a embutida. */
  lista(agente) { const l = this.dados[agente]?.modelos; return l?.length ? l : null; }

  carregar() {
    try {
      const j = JSON.parse(fs.readFileSync(this.arquivo, 'utf8'));
      for (const [ag, v] of Object.entries(j.agentes || {})) {
        if (this.fontes[ag] && Array.isArray(v?.modelos)) this.dados[ag] = { buscado: Number(v.buscado) || 0, tentado: Number(v.tentado) || 0, modelos: v.modelos.filter(m => m && ID_VALIDO.test(String(m.id))).slice(0, MAX_POR_AGENTE) };
      }
    } catch { /* sem arquivo ou ilegível: começa vazio */ }
  }

  salvar() {
    try {
      fs.mkdirSync(path.dirname(this.arquivo), { recursive: true });
      const tmp = `${this.arquivo}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ agentes: this.dados }, null, 1));
      fs.renameSync(tmp, this.arquivo);
    } catch (e) { this.registrar(`modelos: não deu para gravar a lista (${e.message})`); }
  }

  /** Atualiza o que tem mais de um dia (ou tudo, com `forcar`). Cada fonte falha sozinha, sem derrubar as outras. */
  async atualizar(forcar = false) {
    if (this.atualizando) return this.atualizando;
    this.atualizando = (async () => {
      let mudou = false;
      for (const ag of Object.keys(this.fontes)) {
        const d = this.dados[ag];
        // quem nunca deu certo (sem login, sem rede, sem o cache) também espera um dia para tentar de novo
        if (!forcar && d && Date.now() - Math.max(d.buscado, d.tentado || 0) < DIA) continue;
        try {
          const brutos = await this.fontes[ag]();
          const lista = this.montar(ag, brutos);
          if (!lista.length) { this.tentou(ag); continue; } // fonte vazia ou sem o CLI: fica a última lista boa
          const igual = JSON.stringify(lista) === JSON.stringify(d?.modelos);
          this.dados[ag] = { buscado: Date.now(), tentado: 0, modelos: lista };
          if (!igual) mudou = true;
        } catch (e) { this.tentou(ag); this.registrar(`modelos de ${ag}: ${e.message}`); }
      }
      this.salvar();
      if (mudou) { try { this.aoMudar(); } catch { /* a tela se atualiza na próxima */ } }
    })().finally(() => { this.atualizando = null; });
    return this.atualizando;
  }

  /** Marca a tentativa que não deu lista, mantendo a última boa (se houver). */
  tentou(ag) { this.dados[ag] = { buscado: this.dados[ag]?.buscado || 0, modelos: this.dados[ag]?.modelos || [], tentado: Date.now() }; }

  /** Ao abrir o Engram e, depois, de hora em hora confere se passou um dia. Não segura o processo aberto. */
  iniciar() {
    this.atualizar(true).catch(() => {});
    this.relogio = setInterval(() => this.atualizar().catch(() => {}), 3600 * 1000);
    this.relogio.unref?.();
  }

  parar() { clearInterval(this.relogio); }

  /** De { id, nome? }[] cru para a lista final: id válido, sem repetir, com nome e resumo. */
  montar(ag, brutos) {
    const vistos = new Set();
    const conh = this.conhecidos[ag] || new Map();
    const saida = [];
    for (const b of brutos || []) {
      const id = String(b?.id ?? '').trim();
      if (!id || !ID_VALIDO.test(id) || vistos.has(id)) continue;
      vistos.add(id);
      const c = conh.get(id);
      const m = { id, nome: c?.nome || String(b.nome || '').trim().slice(0, 80) || nomeLegivel(id) };
      if (ag === 'opencode' && !c && !b.nome) m.nome = `${nomeLegivel(id)} (${id.split('/')[0]})`;
      if (c?.resumo) m.resumo = c.resumo;
      saida.push(m);
      if (saida.length >= MAX_POR_AGENTE) break;
    }
    return saida;
  }

  // ---------------------------------------------------------------- fontes

  /** O catálogo do Claude Code: o arquivo mais recente da superfície "cc"; vale a seção principal. */
  async doClaude() {
    const dir = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(this.casa, '.claude'), 'cache', 'model-catalog');
    let melhor = null;
    for (const f of fs.readdirSync(dir).filter(x => x.endsWith('-cc.json'))) {
      try {
        const j = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
        if (j.catalog?.surface === 'cc' && Array.isArray(j.catalog.config?.models) && (!melhor || (j.fetchedAt || 0) > (melhor.fetchedAt || 0))) melhor = j;
      } catch { /* arquivo pela metade: tenta o próximo */ }
    }
    if (!melhor) return [];
    return melhor.catalog.config.models.filter(m => m.section === 'main').map(m => ({ id: m.id, nome: m.name }));
  }

  /** O cache do Codex: os modelos visíveis, na ordem de prioridade dele. */
  async doCodex() {
    const j = JSON.parse(fs.readFileSync(path.join(process.env.CODEX_HOME || path.join(this.casa, '.codex'), 'models_cache.json'), 'utf8'));
    return (j.models || []).filter(x => x.visibility === 'list').sort((a, b) => (a.priority ?? 99) - (b.priority ?? 99)).map(m => ({ id: m.slug, nome: m.display_name }));
  }

  /** `agy models`: "id<TAB>nome" por linha (as outras linhas, como "Fetching…", são ignoradas). */
  async doAntigravity() {
    const cmd = this.comando('antigravity');
    if (!cmd) return [];
    const r = await this.rodar(cmd, ['models'], { timeout: 30_000 });
    if (r.codigo !== 0) throw new Error(`agy models saiu com erro ${r.codigo}`);
    return r.saida.split(/\r?\n/).map(l => l.split('\t')).filter(p => p.length >= 2 && ID_VALIDO.test(p[0].trim())).map(p => ({ id: p[0].trim(), nome: p.slice(1).join(' ').trim() }));
  }

  /** `opencode models`: "provedor/modelo" por linha. */
  async doOpencode() {
    const cmd = this.comando('opencode');
    if (!cmd) return [];
    const r = await this.rodar(cmd, ['models'], { timeout: 45_000 });
    if (r.codigo !== 0) throw new Error(`opencode models saiu com erro ${r.codigo}`);
    return r.saida.split(/\r?\n/).map(l => l.trim()).filter(l => /^[\w.-]+\/\S+$/.test(l)).map(id => ({ id }));
  }
}

module.exports = { CatalogoModelos, nomeLegivel };
