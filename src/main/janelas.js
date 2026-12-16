// Janelas do Engram: cada uma é um agente de verdade (CLI) num terminal que vive no MOTOR.
// Fechar ou atualizar o app não derruba o time: ao subir, o app reencontra quem está rodando e reabre
// (com --resume) quem devia estar aberto e caiu. Linhas no palco = conexões: só janelas ligadas
// trocam mensagens, que entram no terminal do colega (colar + Enter) quando ele termina o turno.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { MotorCliente, MotorErro } = require('./motor-cliente');
const { Arquivos } = require('./arquivos');
const conversa = require('./conversa');
const conversaCodex = require('./conversa-codex');
const { idDoCaminho } = require('./notas');
const { TelaVirtual } = require('./tela-virtual');
const { PALCOS } = require('./banco');

const EVENTOS_GANCHO = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop', 'SubagentStop', 'Notification', 'SessionEnd'];
const ESTADO_POR_EVENTO = { SessionStart: 'pronta', UserPromptSubmit: 'pensando', PreToolUse: 'trabalhando', PostToolUse: 'pensando', Stop: 'esperando você', Notification: 'precisa de você' };
const LIVRE = new Set(['pronta', 'esperando você']);
const ID_SESSAO = /^[0-9a-f-]{36}$/; // id de conversa do Claude Code e do Codex
const { PERGUNTA_GERAL: PERGUNTA_TELA } = require('./provedores');
const { lerPergunta, TECLAS, TRABALHANDO, trabalhandoNaTela, caixaDeEntrada } = require('./pergunta');
const destravar = require('./destravar');
const { notasDoComando, analisarCodex, resolver, trechosDoPatch, desescapar } = require('./notas-tocadas'); // linhas do cérebro e bolha do palco
const OCUPADO_ESTADO = new Set(['pensando', 'trabalhando']);
// agentes em que o maestro pode interromper: o Esc para o turno e o Engram percebe, e o gancho do Claude diz quando o turno
// foi digitado direto pela pessoa. O Codex fica de fora até ser provado com um agente de verdade (0.9.3).
const INTERROMPE = new Set(['claude']);
const FERRAMENTAS_TIME = ['equipe', 'palco', 'tarefas', 'enviar', 'ver_tela', 'criar_agente', 'ligar', 'desligar', 'organizar_palco', 'renomear', 'remover_agente', 'retomar_agente', 'destravar_janela', 'interromper', 'aplicar_template', 'criar_setor', 'editar_setor', 'remover_setor', 'entregar_arquivo', 'fluxos', 'fluxo_desenhar', 'fluxo_marcar', 'ajustes', 'ajustar', 'pedir_segredo'];
// as cores dos setores, as mesmas da tela (src/tela/js/setores.js)
const CORES_SETOR = { violeta: '#8b7bff', ciano: '#38d6f5', magenta: '#e879f9', ambar: '#ffc857', verde: '#4ade9f', coral: '#ff7a6b' };
const PESSOA = 'pessoa'; // remetente das mensagens que a pessoa digita na vista Conversa
const MAX_BUFFER = 400_000;
const TAMANHO_PADRAO = [700, 470];
const FILEIRA_MAX = 5; // cartões por fileira num setor antes de ele abrir uma fileira nova (em vez de crescer para o lado)
// o tamanho dos outros objetos do palco (src/tela/automacoes.css); a altura deles varia, então é aproximada
const TAMANHO_AUTOMACAO = [300, 170], TAMANHO_POSTIT = [210, 160];
const ETIQUETA_SETOR = 70; // a etiqueta com o nome do setor fica em cima da área
const MAX_ANEXOS = 20;
const MONTAR_TELA = 3000; // depois do SessionStart (ou de confiar na pasta), quanto esperar antes de colar
// comando do CLI digitado pela pessoa (/clear, /compact, /resume...): uma linha só, começando com "/"
const COMANDO = /^\/[\w:.-]+(?: [^\n]*)?$/;
const CONFIRMAR = 8000; // sem UserPromptSubmit nesse tempo depois de colar, a entrega é conferida na tela
// o Claude Code não avisa (Stop) o fim de um turno interrompido: parado na tela tanto tempo = acabou. Logo depois
// de um Esc (botão Parar ou tecla no terminal) basta um instante; sem Esc nenhum, só bem mais tarde e sem gancho
const PARADO_INTERROMPIDO = 1200, PARADO_SEM_GANCHO = 20_000, VALE_INTERRUPCAO = 120_000;
const ONDE_MUDAR_LIMITE = 'Ajustes > Geral > Limites, "Janelas abertas ao mesmo tempo"';
// janela que parou sem a pessoa fechar pelo Engram: espera isso antes de gravar "encerrada"; várias que
// param com até JUNTAS_MS de diferença foram derrubadas juntas (o Windows saindo da conta), não fechadas
const ESPERA_QUEDA = 5000, JUNTAS_MS = 3000;
const COLAR_INICIO = '\x1b[200~', COLAR_FIM = '\x1b[201~';
const VARIAVEIS_FORA = new Set(['CLAUDECODE', 'CLAUDE_PID', 'CLAUDE_EFFORT', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_EXECPATH', 'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN', 'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_SSE_PORT', 'ELECTRON_RUN_AS_NODE', 'ELECTRON_NO_ATTACH_CONSOLE',
  'APPIMAGE', // Linux: é do Engram aberto como AppImage, não dos programas que os agentes abrem
  // o que é do Engram não vaza de um ambiente para outro (o Engram aberto de dentro de uma janela, por exemplo)
  'ENGRAM_TOKEN', 'ENGRAM_SESSAO', 'ENGRAM_URL', 'ENGRAM_MOTOR_TOKEN', 'ENGRAM_MOTOR_PORTA']);

/** Token do motor: derivado do token do Engram, com outro rótulo que o das janelas ("janela:<id>"). */
const tokenDoMotor = token => crypto.createHmac('sha256', String(token)).update('motor').digest('hex');

class Janela {
  constructor(id, motor, provedor = 'claude') {
    this.id = id;
    this.motor = motor;
    this.provedor = provedor;
    // agentes sem ganchos: o estado sai da tela (o que mudou e quando) e do aviso de fim de turno
    this.telaAnterior = '';
    this.telaMudouEm = Date.now();
    this.ocupadoAte = 0;
    this.teveTurno = false;
    this.procurouEm = 0;
    this.saida = [];
    this.tamanho = 0;
    this.ouvintes = new Set();
    this.viva = true;
    this.estado = 'iniciando';
    this.caixa = []; // [n, de, texto formatado]
    this.entregando = false;
    this.tela = new TelaVirtual(100, 28);
    this.conversa = null;
    this.conversaTam = -1;
    this.arquivosAssinatura = '';
    this.criadaEm = Date.now();
    this.pergunta = null; // o agente está esperando uma resposta no terminal (confiar na pasta, etc.)
    this.ultimaAcao = null; // agentes sem ganchos: a última ferramenta, lida da conversa ({ o_que, quando })
  }
  // o estado guarda desde quando vale (o equipe mostra "trabalhando há 3 min")
  get estado() { return this._estado; }
  set estado(v) { if (v !== this._estado) { this._estado = v; this.estadoDesde = Date.now(); } }
  escrever(texto) { if (this.viva) this.motor.mandar('escrever', { id: this.id, dados: texto }); }
  guardar(texto) {
    this.saida.push(texto);
    this.tamanho += texto.length;
    while (this.tamanho > MAX_BUFFER && this.saida.length > 1) this.tamanho -= this.saida.shift().length;
    this.tela.escrever(texto);
  }
  historico() { return this.saida.join(''); }
}

class Janelas {
  constructor({ cfg, cerebro, fonte, token, caminhos, avisar, provedores, mcps, skills }) {
    this.cfg = cfg;
    this.cerebro = cerebro;
    this.fonte = fonte;
    this.token = token;
    this.caminhos = caminhos;
    this.avisar = avisar;
    this.ativas = new Map();
    this.auxiliares = new Map(); // terminais de apoio (login, instalação): fora do palco e do time
    this.terminais = new Map(); // terminais da vista Código (shell na pasta do projeto)
    this.arquivos = new Arquivos(caminhos.arquivos);
    fs.mkdirSync(caminhos.janelas, { recursive: true });
    this.arquivoGanchos = path.join(caminhos.dados, 'ganchos.json');
    // o motor tem token próprio (derivado: continua o mesmo quando o app reinicia e o motor segue de pé).
    // O token antigo (o do Engram) só serve para falar com um motor que já rodava antes da 0.9.4.
    this.motor = new MotorCliente(cfg, { atual: tokenDoMotor(token), antigo: token }, {
      aoSaida: (id, d) => this.motorSaida(id, d), aoFim: (id, codigo) => this.motorFim(id, codigo), aoCair: () => this.motorCaiu(), dados: caminhos.dados,
    });
    this.quedas = []; // janelas que pararam sem a pessoa fechar pelo Engram (para ver se pararam juntas)
    this.saindoDoSistemaEm = 0; // o Windows avisou que vai sair da conta ou desligar (index.js)
    this.provedores = provedores;
    this.mcps = mcps;
    this.skills = skills;
    this.reconectando = false;
  }

  // ---------------------------------------------------------------- início

  async iniciar() {
    this.escreverGanchos();
    await this.motor.conectar();
    await this.reconciliar();
    try { this.cerebro.posicoesLimpar(); } catch { /* fica para a próxima */ }
  }

  escreverGanchos() {
    const r = this.motor.runtime;
    const comando = `"${r.node.replace(/\\/g, '/')}" "${r.gancho.replace(/\\/g, '/')}"`;
    const hooks = {};
    for (const ev of EVENTOS_GANCHO) {
      const regra = { hooks: [{ type: 'command', command: comando, timeout: 5 }] };
      if (ev === 'PreToolUse' || ev === 'PostToolUse') regra.matcher = '*';
      hooks[ev] = [regra];
    }
    // MCPs marcados como "liberar sem perguntar" entram inteiros (mcp__<nome>)
    const permitir = [...FERRAMENTAS_TIME.map(f => `mcp__engram__${f}`), ...(this.cfg.permitir || []), ...(this.mcps ? this.mcps.liberados().map(id => `mcp__${id}`) : [])];
    // statusLine: o gancho repassa ao Engram os limites do plano (rate_limits) e mostra o statusLine da pessoa, se ela
    // tiver um (o --settings do Engram passaria por cima dele)
    const statusLine = { type: 'command', command: `${comando} StatusLine`, padding: 0 };
    fs.writeFileSync(this.arquivoGanchos, JSON.stringify({ hooks, statusLine, permissions: { allow: permitir } }, null, 2));
  }

  async reconciliar() {
    const lista = await this.motor.pedir('listar');
    const vivos = new Set(lista.terminais.filter(t => t.viva).map(t => t.id));
    // login ou instalação que ficou aberto quando o app fechou: ninguém mais olha para ele
    for (const t of lista.terminais) if (/^(aux|cod)-/.test(t.id)) { this.motor.mandar('fechar', { id: t.id }); this.motor.mandar('esquecer', { id: t.id }); }
    const retomar = [];
    for (const s of this.cerebro.sessoes(500)) {
      if (vivos.has(s.id)) { if (!this.ativas.has(s.id)) await this.reanexar(s); }
      else if (s.manter) retomar.push(s);
      else if (!s.encerrada) this.cerebro.sessaoEncerrar(s.id);
    }
    const ondeParou = [], doZero = [], falhas = [];
    for (const s of retomar) {
      try {
        const r = await this.abrir({ nome: s.nome, modelo: s.modelo, papel: s.papel, provedor: s.provedor || 'claude', retomar: s.id });
        (r.conversa_nova ? doZero : ondeParou).push(s.nome);
      } catch (e) {
        this.cerebro.sessaoEncerrar(s.id);
        falhas.push(`${s.nome} (${String(e.message).slice(0, 80)})`);
      }
    }
    // um aviso por grupo (com o time inteiro reaberto, um por agente empilhava em cima dos cartões)
    const juntar = nomes => (nomes.length > 4 ? `${nomes.slice(0, 4).join(', ')} e mais ${nomes.length - 4}` : nomes.join(', '));
    if (ondeParou.length) this.avisar({ tipo: 'aviso', texto: ondeParou.length === 1 ? `${ondeParou[0]} foi reaberto onde parou` : `${ondeParou.length} agentes foram reabertos onde pararam: ${juntar(ondeParou)}` });
    if (doZero.length) this.avisar({ tipo: 'aviso', texto: doZero.length === 1 ? `${doZero[0]} foi reaberto (não tinha conversa gravada, então começou uma nova)` : `${doZero.length} agentes foram reabertos com conversa nova (não tinham conversa gravada): ${juntar(doZero)}` });
    if (falhas.length) this.avisar({ tipo: 'aviso', texto: `não deu para reabrir ${juntar(falhas)}` });
    this.recolocarMensagens();
    this.limparPastasSobrando();
  }

  // ---------------------------------------------------------------- o que a janela deixa em disco

  /**
   * Token que só vale para esta janela (e só enquanto ela está aberta: servidor-local confere). É o
   * ENGRAM_TOKEN da janela em todos os CLIs (e vai no arquivo de MCPs do Antigravity, que não lê variável de
   * ambiente). O token do Engram e o do motor nunca vão para uma janela. Enquanto a janela está aberta, quem
   * ler o arquivo dela age COMO ela (com as ferramentas de maestro, se for).
   * Derivado do token do Engram: continua valendo se o Engram reiniciar com a janela aberta no motor.
   */
  tokenDaJanela(id) {
    return crypto.createHmac('sha256', String(this.token)).update(`janela:${id}`).digest('hex');
  }

  /** Para a ponte de MCP (servidor-local): o MCP HTTP desta janela, já com os segredos, ou null. */
  async ponteMcp(sessao, mcpId) {
    const j = this.ativas.get(sessao);
    if (!j || !this.mcps) return null;
    this.pontes ||= new Map();
    if (!this.pontes.has(sessao)) {
      const s = this.cerebro.sessao(sessao);
      let escolhidos = null;
      try { escolhidos = s?.mcps ? JSON.parse(s.mcps) : null; } catch { /* todos os ativos */ }
      // só o sucesso fica guardado: se o cofre falhar uma vez, o próximo pedido tenta de novo
      const p = this.mcps.paraJanela(j.provedor, escolhidos).catch(() => { if (this.pontes?.get(sessao) === p) this.pontes.delete(sessao); return []; });
      this.pontes.set(sessao, p);
    }
    const lista = await this.pontes.get(sessao);
    const m = lista.find(x => x.id === mcpId && x.tipo === 'http');
    return m ? { url: m.url, headers: m.headers || {} } : null;
  }

  /** A pasta que o Antigravity lê (prompt, MCPs, ganchos) só existe enquanto a janela está aberta. */
  limparPastaDaJanela(id) {
    this.pontes?.delete(id);
    try { fs.rmSync(path.join(this.caminhos.janelas, `${id}.antigravity`), { recursive: true, force: true }); } catch { /* fica para o próximo início */ }
  }

  /** No início: apaga as pastas de janelas que não estão abertas (as das versões 0.8.2 a 0.9.3 tinham segredo). */
  limparPastasSobrando() {
    let nomes = [];
    try { nomes = fs.readdirSync(this.caminhos.janelas); } catch { return; }
    for (const n of nomes) {
      const m = /^(.+)\.antigravity$/.exec(n);
      if (m && !this.ativas.has(m[1]) && !this.abrindo?.has(m[1])) this.limparPastaDaJanela(m[1]);
    }
  }

  async reanexar(s) {
    const j = new Janela(s.id, this.motor, s.provedor || 'claude');
    j.arquivosAssinatura = this.arquivos.assinatura(s.id);
    j.teveTurno = !['iniciando', 'pronta'].includes(s.estado);
    const h = await this.motor.pedir('historico', { id: s.id });
    j.guardar(h.dados || '');
    // "iniciando" continua iniciando: pode estar parado numa pergunta do CLI (verificarPergunta olha a tela)
    j.estado = s.estado === 'encerrada' ? 'esperando você' : s.estado === 'precisa de você' && !j.pergunta ? 'iniciando' : s.estado;
    j.criadaEm = Date.now() - 3000;
    j.pasta = s.pasta || '';
    this.ativas.set(s.id, j);
    this.cerebro.sessaoReabrir(s.id, j.estado);
  }

  recolocarMensagens() {
    for (const m of this.cerebro.mensagensPendentes()) {
      const j = this.ativas.get(m.para);
      if (!j || j.caixa.some(([n]) => n === m.n)) continue;
      // a orientação de uma automação volta com o formato dela (e some se a automação saiu do palco)
      const daAutomacao = String(m.de).startsWith('auto:');
      const texto = daAutomacao ? this.automacoes?.refazerMensagem(m.de.slice(5))
        : this.revisorAtivo(m.de) === m.para ? this.paraRevisao(m.de, m.para, m.texto, null, m) : this.formatar(m.de, m.texto, m.para, m);
      if (!texto) { this.cerebro.mensagemEntregue(m.n); continue; }
      const comando = m.de === PESSOA && COMANDO.test(texto);
      let nota = '';
      if (!comando) try { nota = this.tarefas?.notaDaMensagem(m.n) || ''; } catch { /* o quadro nunca atrapalha a entrega */ }
      j.caixa.push([m.n, m.de, texto + nota, 0, comando]);
    }
    for (const j of this.ativas.values()) this.tentarEntregar(j, 1000);
    try { this.tarefas?.conferirParadas(); } catch { /* o quadro nunca atrapalha */ }
  }

  async motorCaiu() {
    if (this.reconectando) return;
    this.reconectando = true;
    for (const mapa of [this.ativas, this.auxiliares, this.terminais]) {
      for (const j of mapa.values()) {
        j.viva = false;
        for (const cb of j.ouvintes) cb(null);
      }
      mapa.clear();
    }
    this.avisar({ tipo: 'aviso', texto: 'o motor dos agentes caiu: reabrindo o time' });
    for (;;) {
      try { await this.motor.conectar(); await this.reconciliar(); break; } catch { await new Promise(r => setTimeout(r, 5000)); }
    }
    this.reconectando = false;
    for (const s of this.cerebro.sessoes(50)) this.avisar({ tipo: 'sessao', sessao: this.info(s.id) });
    this.avisarLigacoes([...this.ativas.keys()]);
  }

  // ---------------------------------------------------------------- abrir e fechar

  info(id) {
    const s = this.cerebro.sessao(id);
    if (!s) return null;
    s.posicao = this.cerebro.posicao(id);
    s.aberta = this.ativas.has(id);
    if (s.aberta) { const j = this.ativas.get(id); s.estado = j.estado; s.pergunta = j.pergunta; s.estado_desde = Math.max(j.estadoDesde || 0, j.perguntaDesde || 0) || null; }
    s.provedor = (s.provedor === 'gemini' ? 'antigravity' : s.provedor) || 'claude';
    s.palco = s.palco || 1;
    s.agente = this.provedores.adaptador(s.provedor)?.nome || s.provedor;
    s.nome_modelo = this.provedores.nomeModelo(s.provedor, s.modelo);
    s.tem_conversa = ['claude', 'codex'].includes(s.provedor);
    s.uso = this.uso?.resumo(id) || null; // tokens da conversa e de hoje (o chip do cartão)
    s.limite = this.limiteDe?.get(id) || null; // perto do limite de gasto / pausada por limite (o aviso do cartão)
    s.mcps = s.mcps ? JSON.parse(s.mcps) : null;
    return s;
  }

  /**
   * O que impede abrir uma janela, antes de mexer em qualquer coisa (o criar_agente confere antes de escolher o lugar
   * no setor, que pode esticar o setor e descer o palco). Devolve { adaptador, comando } ou lança o motivo.
   */
  conferirAbrir(provedor, modelo, papel) {
    const adaptador = this.provedores.adaptador(provedor);
    if (!adaptador) throw new Error('agente desconhecido');
    if (!this.provedores.modeloValido(provedor, modelo)) throw new Error('nome de modelo inválido');
    if (!Object.hasOwn(this.cfg.papeis, String(papel))) throw new Error('papel desconhecido');
    if (this.ativas.size >= this.cfg.max_janelas) throw new Error(`o Engram está no limite de ${this.cfg.max_janelas} janelas abertas ao mesmo tempo (abertas agora: ${this.ativas.size}). Para mudar o número: ${ONDE_MUDAR_LIMITE}`);
    const comando = this.provedores.comando(provedor);
    if (!comando) throw new Error(`o ${adaptador.nome} não está instalado neste computador (veja em Contas)`);
    return { adaptador, comando };
  }

  async abrir({ nome, modelo = '', papel = 'livre', provedor = 'claude', retomar = null, posicao = null, ligarA = null, tarefa = null, mcps = undefined, palco = null }) {
    provedor = (provedor === 'gemini' ? 'antigravity' : provedor) || 'claude';
    nome = String(nome || '').replace(/[\x00-\x1f\x7f"]/g, '').trim().slice(0, 40) || 'agente';
    modelo = String(modelo || '').trim();
    const { adaptador, comando } = this.conferirAbrir(provedor, modelo, papel);
    if (retomar !== null) {
      if (!/^[0-9a-f-]{36}$/.test(retomar) || !this.cerebro.sessao(retomar)) throw new Error('sessão para retomar não encontrada');
      if (this.ativas.has(retomar)) throw new Error('essa sessão já está aberta');
    }
    const nomes = new Set([...this.ativas.keys()].map(i => this.cerebro.sessao(i).nome.toLowerCase()));
    for (let base = nome, n = 2; nomes.has(nome.toLowerCase()); n++) nome = `${base} ${n}`;
    const id = retomar || crypto.randomUUID();
    const pastaArquivos = this.arquivos.pasta(id);
    // Retomar volta na pasta em que a conversa começou (o Claude só acha a conversa a partir dela). Agente
    // que nunca recebeu mensagem não tem conversa gravada: aí começa uma nova, com o mesmo id e no mesmo lugar.
    let cwd = this.cfg.pasta_trabalho;
    let continuar = !!retomar;
    // depois de um /clear (ou de um /resume de outra conversa), o Claude passou a gravar outra sessão: é ela que
    // volta, e não a conversa de antes do /clear. Só quando o arquivo dela existe: sem ele (um /clear sem mensagem
    // depois, ou um id estranho), volta a conversa da janela, como antes.
    let sessaoClaude = null;
    if (retomar) {
      const s = this.cerebro.sessao(retomar);
      if (provedor === 'claude' && ID_SESSAO.test(s.externo || '') && s.externo !== retomar && conversa.achar(s.externo)) sessaoClaude = s.externo;
      const arq = provedor === 'claude' ? conversa.achar(sessaoClaude || retomar) : null;
      const onde = (arq && conversa.pastaDe(arq)) || s.pasta;
      if (onde && fs.existsSync(onde)) cwd = onde;
      if (provedor === 'claude') { if (!arq || cwd !== onde) continuar = false; }
      else if (!(['codex', 'antigravity'].includes(provedor) && s.externo)) continuar = false; // Codex e Antigravity (com o id da conversa) também retomam
    }

    let prompt = this.cfg.prompt_base.replaceAll('{nome}', nome).replaceAll('{pasta}', pastaArquivos)
      .replaceAll('{cerebro}', this.fonte.descricao()).replaceAll('{contexto}', this.cfg.contexto ? `\n${this.cfg.contexto}\n` : '');
    const extra = this.cfg.papeis[papel].prompt;
    if (extra) prompt += `\n${extra}\n`;
    const arqPrompt = path.join(this.caminhos.janelas, `${id}.prompt.md`);
    fs.writeFileSync(arqPrompt, prompt, 'utf8');
    const anterior = retomar ? this.cerebro.sessao(retomar) : null;
    // MCPs da janela: os que a pessoa escolheu ao abrir (guardados para quando ela for reaberta) ou todos os ativos
    let escolhidos = mcps === undefined ? (anterior?.mcps ? JSON.parse(anterior.mcps) : null) : Array.isArray(mcps) ? mcps.map(String) : null;
    const listaMcps = this.mcps ? await this.mcps.paraJanela(provedor, escolhidos) : [];
    (this.abrindo ||= new Set()).add(id); // a pasta dela já existe, mas ainda não está em ativas: a limpeza não mexe
    const montado = adaptador.montar({
      id, nome, modelo, prompt, arqPrompt, retomar: continuar, externo: anterior?.externo || null, sessaoClaude,
      pastas: [pastaArquivos, ...this.pastasDoCerebro()],
      mcpUrl: `http://127.0.0.1:${this.cfg.porta}/mcp`, tokenJanela: this.tokenDaJanela(id), dirJanelas: this.caminhos.janelas,
      arquivoGanchos: this.arquivoGanchos, runtime: this.motor.runtime, chave: await this.provedores.chaveParaJanela(provedor),
      mcps: listaMcps, soEngram: !!this.mcps?.estado.so_engram,
      pluginSkills: this.skills?.pluginParaClaude() || null,
      pluginSkillsAntigravity: this.skills?.pluginParaAntigravity() || null,
    });
    const argv = [...comando, ...montado.argv];

    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !VARIAVEIS_FORA.has(k.toUpperCase())));
    const semProxy = (env.NO_PROXY || '').split(',').filter(Boolean);
    env.NO_PROXY = [...new Set([...semProxy, '127.0.0.1', 'localhost'])].join(',');
    // a janela recebe o token DELA, não o do Engram: só age como ela mesma e não fala com o motor
    Object.assign(env, montado.env, { ENGRAM_URL: `http://127.0.0.1:${this.cfg.porta}`, ENGRAM_TOKEN: this.tokenDaJanela(id), ENGRAM_SESSAO: id });

    try { await this.motor.pedir('abrir', { id, argv, cwd, env, linhas: 28, colunas: 100 }); } finally { this.abrindo.delete(id); } // sem await até o ativas.set
    const j = new Janela(id, this.motor, provedor);
    j.arquivosAssinatura = this.arquivos.assinatura(id);
    j.pasta = cwd;
    j.conversaNova = !continuar; // conversa que começa agora: as linhas do cérebro valem desde o início dela
    // conversa do Claude retomada: o menu "Resuming the full session…" o Engram responde sozinho (responderRetomada)
    if (continuar && provedor === 'claude') j.retomada = {};
    this.ativas.set(id, j);
    // o palco do cartão: o de quem o criou (o maestro), o que a tela pediu, o da janela retomada ou o que a tela mostra
    const noPalco = ligarA && this.cerebro.sessao(ligarA) ? this.cerebro.palcoDe(ligarA) : palcoValido(palco) || anterior?.palco || this.cerebro.palcoAtual();
    const mudouDePalco = !!anterior && (anterior.palco || 1) !== noPalco;
    this.cerebro.sessaoCriar(id, nome, provedor, modelo, papel, cwd, noPalco);
    this.cerebro.sessaoCerebroPrompt(id, this.fonte.chave); // o prompt que acabou de ser escrito descreve a fonte em uso
    // conversa nova: o nome dela é o deste prompt; retomada: continua o nome com que ela começou
    if (!continuar || !anterior?.nome_prompt) this.cerebro.sessaoNomePrompt(id, nome);
    if (mcps !== undefined) this.cerebro.sessaoMcps(id, escolhidos);
    const antiga = mudouDePalco ? null : this.cerebro.posicao(id); // retomada em outro palco: o lugar antigo era do outro
    if (posicao) this.cerebro.posicaoSalvar(id, ...posicaoValida(posicao));
    else if (!antiga) this.cerebro.posicaoSalvar(id, ...this.lugarLivre(ligarA, { proprio: id, palco: noPalco }));
    else if (this.sobrepoe(antiga, id)) {
      // retomada: enquanto ela estava encerrada, outro cartão ocupou o lugar dela. Vai para o lugar livre mais
      // perto; se estava num setor, para outro lugar dentro dele (continua no setor)
      const setor = this.cerebro.setorDe(id);
      const p = setor ? this.lugarNoSetor(setor, id) : null;
      if (p) this.cerebro.posicaoSalvar(id, p.x, p.y, p.w, p.h);
      else this.cerebro.posicaoSalvar(id, ...this.lugarLivre(null, { proprio: id, w: antiga.w, h: antiga.h, perto: antiga, palco: noPalco }));
    }
    if (ligarA && this.ativas.has(ligarA)) this.cerebro.conectar(ligarA, id);
    if (tarefa) {
      const infoT = {};
      this.enfileirar(j, tarefa[0], tarefa[1], null, infoT);
      try {
        if (this.ehMaestro(tarefa[0])) {
          const tn = this.tarefas?.delegou(tarefa[0], id, tarefa[1], infoT.n, null);
          const item = tn ? j.caixa.find(([n]) => n === infoT.n) : null;
          if (item) item[2] += this.tarefas.nota(tn);
        }
      } catch { /* o quadro nunca atrapalha a entrega */ }
    }
    const info = this.info(id);
    if (retomar && !continuar) info.conversa_nova = true;
    this.avisar({ tipo: 'sessao', sessao: info });
    // as linhas só depois do cartão (a tela só desenha entre cartões que existem); vale também para a retomada
    this.avisarLigacoes([id]);
    return info;
  }

  /** Avisa a tela das ligações destas janelas com outras abertas (e da revisão de cada uma). */
  avisarLigacoes(ids) {
    const quais = new Set(ids);
    for (const c of this.cerebro.conexoes()) {
      if (!(quais.has(c.a) || quais.has(c.b)) || !this.ativas.has(c.a) || !this.ativas.has(c.b)) continue;
      this.avisar({ tipo: 'conexao', acao: 'criada', a: c.a, b: c.b });
      if (c.revisa) this.avisar({ tipo: 'conexao', acao: 'revisao', a: c.a, b: c.b, revisa: c.revisa });
    }
  }

  /**
   * O que já ocupa lugar num palco: os cartões ABERTOS dele (janela encerrada não ocupa: a posição dela fica
   * guardada só para quando for retomada), os setores com a etiqueta em cima, as automações e os post-its.
   * `ignorar`: ids de cartões ou de setores que não contam (os que estão sendo mudados de lugar).
   */
  ocupados({ ignorar = [], setores = true, extras = true, palco, comFechando = false } = {}) {
    if (!palco) throw new Error('ocupados: diga de qual palco'); // sem padrão: o palco da tela não é o do agente
    const fora = new Set(ignorar);
    const r = [];
    for (const id of this.ativas.keys()) {
      if (fora.has(id) || this.cerebro.palcoDe(id) !== palco) continue;
      const fechando = this.fechando(id);
      if (fechando && !comFechando) continue;
      const p = this.cerebro.posicao(id);
      if (p) r.push({ x: p.x, y: p.y, w: p.w, h: p.h, tipo: 'cartao', id, ...(fechando ? { fechando: true } : {}) });
    }
    // o lugar de um cartão que o criar_agente já escolheu e que ainda está abrindo (dois criar_agente seguidos)
    for (const [, v] of this.reservas || []) if (v.palco === palco && Date.now() < v.ate) r.push({ ...v.lugar, tipo: 'cartao' });
    if (setores) for (const s of this.cerebro.setores(palco)) if (!fora.has(s.id)) r.push({ x: s.x, y: s.y - ETIQUETA_SETOR, w: s.w, h: s.h + ETIQUETA_SETOR, tipo: 'setor', id: s.id });
    if (extras && this.automacoes) {
      for (const a of this.automacoes.todas(palco)) r.push({ x: a.x, y: a.y, w: TAMANHO_AUTOMACAO[0], h: TAMANHO_AUTOMACAO[1], tipo: 'automacao' });
      for (const p of this.automacoes.postits(palco)) r.push({ x: p.x, y: p.y, w: TAMANHO_POSTIT[0], h: TAMANHO_POSTIT[1], tipo: 'postit' });
    }
    return r;
  }

  /**
   * A janela recebeu o pedido de fechar e o processo ainda não saiu (o fechar é assíncrono): o lugar dela já está
   * livre para um cartão novo (o maestro tira e cria logo em seguida). Passados 30 s sem sair, volta a ocupar.
   */
  fechando(id) {
    const desde = this.fechandoDesde?.get(id);
    return !!desde && Date.now() - desde < 30_000;
  }

  /** A posição guardada deste cartão bate em outro cartão aberto (ou numa automação ou post-it)? */
  sobrepoe(p, id) {
    return this.ocupados({ ignorar: [id], setores: false, palco: this.cerebro.palcoDe(id) }).some(o => toca(p, o, 0));
  }

  /**
   * Lugar livre para um cartão novo: ao lado de `pertoDe` (o maestro que o criou) ou de `perto` (a posição
   * antiga de quem foi retomado), sem encostar em cartão aberto, setor, automação ou post-it. Sem âncora,
   * perto do meio do time.
   */
  lugarLivre(pertoDe, { proprio = null, w = TAMANHO_PADRAO[0], h = TAMANHO_PADRAO[1], perto = null, palco = null } = {}) {
    palco ??= pertoDe ? this.cerebro.palcoDe(pertoDe) : proprio ? this.cerebro.palcoDe(proprio) : this.cerebro.palcoAtual();
    const ocupados = this.ocupados({ ignorar: proprio ? [proprio] : [], palco });
    const base = perto || (pertoDe ? this.cerebro.posicao(pertoDe) : null);
    const preferidos = base && !perto
      ? [[base.x + base.w + 140, base.y], [base.x + base.w + 140, base.y + h + 80], [base.x + base.w + 140, base.y - h - 80], [base.x, base.y + base.h + 120]]
      : [];
    const cartoes = ocupados.filter(o => o.tipo === 'cartao');
    const ancora = base ? centro(base) : cartoes.length ? centro(caixaDe(cartoes)) : { x: w / 2, y: h / 2 };
    return [...acharLugar(w, h, ancora, ocupados, { preferidos }), w, h];
  }

  // ---------------------------------------------------------------- palcos
  // Cada janela é de um palco. As ferramentas do maestro valem para o palco dele, e uma linha só liga cartões do
  // mesmo palco. Os nomes são únicos entre as janelas abertas de todos os palcos (assim ninguém fala com o errado).

  abertasNoPalco(palco) { return [...this.ativas.keys()].filter(id => this.cerebro.palcoDe(id) === palco); }

  /** Uma janela aberta deste palco, pelo nome ou id (null se não há ou se está em outro palco). */
  acharNoPalco(quem, palco) {
    const id = this.achar(quem);
    return id && this.cerebro.palcoDe(id) === palco ? id : null;
  }

  /** Por que o nome não serve neste palco: não existe ou está em outro palco. */
  naoAchei(quem, palco) {
    const id = this.achar(quem);
    if (id) return `${this.nomeDe(id)} está em outro palco (${this.cerebro.palcoNome(this.cerebro.palcoDe(id))}). Você só fala e mexe com quem está no seu palco (${this.cerebro.palcoNome(palco)}).`;
    return `Não há janela aberta chamada "${quem}". Veja os nomes com equipe.`;
  }

  /**
   * A pasta local do cérebro entra sempre nas pastas que o agente lê e grava (--add-dir), mesmo com o cérebro no
   * servidor: assim, se a pessoa trocar para o Local no meio da conversa, ele consegue gravar as notas lá.
   */
  pastasDoCerebro() {
    const p = this.fonte.tipo === 'pasta' ? this.fonte.pasta : this.cfg.cerebro?.pasta;
    if (!p) return [];
    try { fs.mkdirSync(p, { recursive: true }); } catch { return []; }
    return [p];
  }

  /**
   * O prompt da conversa descreve o cérebro de quando ela começou (o --append-system-prompt só vale na abertura).
   * Se a pessoa trocou a fonte depois, a próxima mensagem entregue leva o aviso, uma vez só.
   */
  avisoDeCerebro(id) {
    const s = this.cerebro.sessao(id);
    const chave = this.fonte.chave;
    if (!s || s.cerebro_prompt === chave) return '';
    this.cerebro.sessaoCerebroPrompt(id, chave);
    if (!s.cerebro_prompt) return ''; // sem registro (não deveria acontecer): só anota
    const onde = this.fonte.tipo === 'remoto' ? 'no servidor' : 'numa pasta deste computador';
    return `\n\n(Aviso do Engram: a pessoa trocou o cérebro, que agora fica ${onde}. ${this.fonte.descricao()} Vale a partir desta mensagem: esqueça o que o começo da conversa dizia sobre onde ficam as notas. Se não conseguir ler ou gravar lá, avise a pessoa.)`;
  }

  fechar(id) {
    if (!this.ativas.has(id)) {
      // parou sozinha e ficou guardada para voltar no próximo início: a pessoa tirou do palco, então não volta
      const s = this.cerebro.sessao(id);
      if (s && !s.encerrada) { this.confirmarEncerrada(id); return; }
      throw new Error('janela não está aberta');
    }
    this.cerebro.sessaoManter(id, false); // foi a pessoa que encerrou: não reabre sozinho
    (this.fechandoDesde ??= new Map()).set(id, Date.now());
    this.motor.mandar('fechar', { id });
  }

  // ---------------------------------------------------------------- terminais de apoio

  /** Login, logout ou instalação de um CLI, num terminal que a pessoa vê e usa (fica no motor). */
  async abrirAuxiliar(argv, { aoFim = null } = {}) {
    if (this.auxiliares.size >= 3) throw new Error('já há terminais de conta abertos: feche um antes');
    const id = `aux-${crypto.randomUUID()}`;
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !VARIAVEIS_FORA.has(k.toUpperCase())));
    await this.motor.pedir('abrir', { id, argv, cwd: require('node:os').homedir(), env, linhas: 24, colunas: 100 });
    const j = new Janela(id, this.motor, 'aux');
    j.aoFim = aoFim;
    this.auxiliares.set(id, j);
    return id;
  }

  fecharAuxiliar(id) {
    if (this.auxiliares.has(id)) this.motor.mandar('fechar', { id });
  }

  janela(id) { return this.ativas.get(id) || this.auxiliares.get(id) || this.terminais.get(id); }

  /** Terminal da vista Código: um shell de verdade no motor, na pasta do projeto. */
  async abrirTerminal(argv, cwd) {
    if (this.terminais.size >= 8) throw new Error('já há 8 terminais abertos: feche um antes');
    const id = `cod-${crypto.randomUUID()}`;
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !VARIAVEIS_FORA.has(k.toUpperCase())));
    Object.assign(env, { TERM_PROGRAM: 'Engram', COLORTERM: 'truecolor' });
    await this.motor.pedir('abrir', { id, argv, cwd, env, linhas: 24, colunas: 100 });
    this.terminais.set(id, new Janela(id, this.motor, 'terminal'));
    return id;
  }

  fecharTerminal(id) { if (this.terminais.has(id)) this.motor.mandar('fechar', { id }); }

  // ---------------------------------------------------------------- terminal

  /** Um endereço local (http://localhost:5173...) apareceu na saída de um terminal: avisa a tela uma vez. */
  detectarEnderecos(id, texto) {
    this.caudas ||= new Map();
    this.enderecosVistos ||= new Map();
    // o código de controle vira espaço: o terminal posiciona o cursor em vez de quebrar a linha
    const limpo = ((this.caudas.get(id) || '') + texto).replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, ' ');
    this.caudas.set(id, limpo.slice(-300));
    const proprias = new Set([this.cfg.porta, this.cfg.motor_porta].map(String));
    for (const m of limpo.matchAll(/https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):(\d{2,5})(?:\/[^\s\\"'<>)\]]*)?/g)) {
      if (proprias.has(m[1])) continue;
      const url = m[0].replace('0.0.0.0', 'localhost').replace(/[.,;:]+$/, '');
      if (Date.now() - (this.enderecosVistos.get(url) || 0) < 10 * 60_000) continue;
      this.enderecosVistos.set(url, Date.now());
      this.avisar({ tipo: 'previa', evento: 'servidor', url, sessao: id });
    }
  }

  motorSaida(id, texto) {
    const j = this.janela(id);
    if (!j) return;
    if (texto.includes('://')) try { this.detectarEnderecos(id, texto); } catch { /* segue */ }
    j.guardar(texto);
    for (const cb of j.ouvintes) cb(texto);
  }

  motorFim(id, codigo = null) {
    const term = this.terminais.get(id);
    if (term) {
      this.terminais.delete(id);
      this.motor.mandar('esquecer', { id });
      term.viva = false;
      const texto = '\r\n\x1b[2m[terminal encerrado]\x1b[0m\r\n';
      term.guardar(texto);
      for (const cb of term.ouvintes) { cb(texto); cb(null); }
      this.avisar({ tipo: 'codigo', evento: 'terminal-fim', id });
      return;
    }
    const aux = this.auxiliares.get(id);
    if (aux) {
      this.auxiliares.delete(id);
      this.motor.mandar('esquecer', { id });
      aux.viva = false;
      const texto = '\r\n\x1b[2m[terminal encerrado]\x1b[0m\r\n';
      aux.guardar(texto);
      for (const cb of aux.ouvintes) { cb(texto); cb(null); }
      try { aux.aoFim?.(); } catch { /* segue */ }
      this.avisar({ tipo: 'auxiliar', id, fim: true });
      return;
    }
    const j = this.ativas.get(id);
    this.ativas.delete(id);
    this.fechandoDesde?.delete(id);
    this.motor.mandar('esquecer', { id });
    this.limparPastaDaJanela(id);
    if (!j) return;
    j.viva = false;
    const s = this.cerebro.sessao(id);
    const nome = s?.nome || 'a janela';
    const pelaPessoa = !!s && !s.manter; // o × do Engram (fechar) tira o "manter" antes de mandar fechar
    const cedo = Date.now() - j.criadaEm < 60_000;
    if (cedo && !pelaPessoa && !this.sistemaSaindo()) {
      // fechou logo ao abrir: quase sempre é erro do CLI (opção, login, versão). Mostra o que ele disse.
      const disse = j.tela.texto(40).split('\n').map(l => l.trim()).filter(Boolean).slice(-6).join(' · ').slice(0, 400);
      require('./config').registrar(`${nome} (${j.provedor}) fechou logo ao abrir: ${disse}`);
      this.avisar({ tipo: 'aviso', texto: `${nome} fechou logo ao abrir${disse ? `: ${disse.slice(0, 200)}` : ''}` });
    }
    const texto = '\r\n\x1b[2m[janela encerrada]\x1b[0m\r\n';
    j.guardar(texto);
    for (const cb of j.ouvintes) { cb(texto); cb(null); }
    if (pelaPessoa) { this.confirmarEncerrada(id); return; }
    // Parou sem a pessoa fechar pelo Engram: pode ser /exit no terminal, mas também o Windows saindo da
    // conta ou desligando (ele derruba os agentes um a um e o Engram ainda vê alguns caírem). Só grava
    // "encerrada" depois de um tempo, e nunca quando várias param juntas ou o Windows está saindo:
    // nesses casos a janela continua aberta no banco e volta sozinha quando o Engram abrir de novo.
    this.avisar({ tipo: 'sessao', sessao: this.info(id) }); // o cartão já mostra parado, com Retomar
    const q = { id, nome, quando: Date.now(), codigo, cedo };
    this.quedas = [...this.quedas.filter(o => q.quando - o.quando < 60_000), q];
    setTimeout(() => this.decidirQueda(q), ESPERA_QUEDA);
  }

  sistemaSaindo() { return Date.now() - this.saindoDoSistemaEm < 3 * 60_000; }

  /** Decide, uns segundos depois, se a janela que parou sozinha conta como encerrada pela pessoa. */
  decidirQueda(q) {
    q.decidida = true;
    const s = this.cerebro.sessao(q.id);
    if (!s || s.encerrada || this.ativas.has(q.id)) return; // já encerrada, ou a pessoa já retomou
    const juntas = this.quedas.filter(o => Math.abs(o.quando - q.quando) <= JUNTAS_MS);
    const tombo = !q.cedo && q.codigo !== null && q.codigo !== 0; // /exit sai com 0; morto à força, com outro código
    if (!this.sistemaSaindo() && juntas.length < 2 && !tombo) { this.confirmarEncerrada(q.id); return; }
    // não foi a pessoa: fica aberta no banco (volta no próximo início) e avisa uma vez por grupo
    if (q.avisada) return;
    for (const o of juntas) o.avisada = true;
    const nomes = juntas.map(o => o.nome);
    const lista = nomes.length > 4 ? `${nomes.slice(0, 4).join(', ')} e mais ${nomes.length - 4}` : nomes.join(', ');
    const porque = this.sistemaSaindo() ? 'o Windows está saindo da conta ou desligando' : juntas.length > 1 ? 'pararam juntos, sem você fechar' : `parou sozinho (código ${q.codigo})`;
    require('./config').registrar(`${lista}: ${porque}; continuam no time para reabrir (códigos: ${juntas.map(o => o.codigo ?? '?').join(', ')})`);
    if (this.sistemaSaindo()) return;
    this.avisar({ tipo: 'aviso', texto: `${lista} ${juntas.length > 1 ? 'pararam juntos' : 'parou'} sem você fechar. A conversa ficou salva: clique em Retomar no cartão, ou ${juntas.length > 1 ? 'eles voltam' : 'ele volta'} sozinho${juntas.length > 1 ? 's' : ''} quando o Engram abrir de novo.` });
  }

  confirmarEncerrada(id) {
    this.cerebro.sessaoEncerrar(id); // saiu com o app rodando (/exit, ×): conta como encerrada
    // a posição dela fica (dá para retomar pela gaveta); a de quem saiu do histórico, não
    try { this.cerebro.posicoesLimpar(); } catch { /* fica para a próxima */ }
    // tirar: o maestro tirou a janela do palco (remover_agente): o cartão some da tela, em vez de ficar parado como "encerrada"
    this.avisar({ tipo: 'sessao', sessao: this.info(id), tirar: !!this.tirados?.delete(id) });
    try { this.tarefas?.colegaMudou(id); } catch { /* o quadro nunca atrapalha */ }
  }

  escrever(id, texto) {
    const j = this.janela(id);
    if (!j) return;
    // Esc ou Ctrl+C digitado no terminal interrompe o turno como o botão Parar (e o Claude também não avisa o fim)
    if ((texto === '\x1b' || texto === '\x03') && this.ativas.has(id)) this.marcarInterrupcao(j);
    j.escrever(texto);
  }

  redimensionar(id, colunas, linhas) {
    const j = this.janela(id);
    if (!j || !j.viva) return;
    linhas = Math.max(5, Math.min(linhas | 0, 300));
    colunas = Math.max(20, Math.min(colunas | 0, 500));
    this.motor.mandar('tamanho', { id, linhas, colunas });
    j.tela.redimensionar(colunas, linhas);
    // quem só espelha este terminal (a janela Visualizar trabalho) precisa do mesmo tamanho, senão a tela embaralha
    this.avisar({ tipo: 'terminal', evento: 'tamanho', id, colunas, linhas });
  }

  /** Assina a saída do terminal: devolve o histórico e uma função para parar. */
  ouvir(id, cb) {
    const j = this.janela(id);
    if (!j) return null;
    j.ouvintes.add(cb);
    return { historico: j.historico(), colunas: j.tela.colunas, linhas: j.tela.linhas, parar: () => j.ouvintes.delete(cb) };
  }

  // ---------------------------------------------------------------- conversa e arquivos

  digitar(id, texto) {
    const j = this.ativas.get(id);
    if (!j) throw new Error('janela não está aberta');
    texto = String(texto || '').trim();
    if (!texto) throw new Error('mensagem vazia');
    return this.enfileirar(j, PESSOA, texto.slice(0, 20_000));
  }

  /**
   * O botão Parar: um Esc no terminal. O Claude Code não dispara o Stop quando o turno é interrompido; quem
   * percebe que ele parou é o conferirParada. Um Esc por clique duplo: Esc Esc com a caixa vazia abre o
   * "voltar na conversa" do Claude.
   */
  interromper(id) {
    const j = this.ativas.get(id);
    if (!j || !j.viva) return;
    if (!this.estaTrabalhando(j)) return; // já está parado: não há o que interromper
    const agora = Date.now();
    if (agora - (j.escEm || 0) >= 1500) { j.escrever('\x1b'); j.escEm = agora; }
    this.marcarInterrupcao(j);
  }

  /** No meio de um turno: pelo estado, ou pela tela (o spinner do Claude, o "esc to interrupt" dos outros). */
  estaTrabalhando(j) {
    const a = this.provedores.adaptador(j.provedor) || {};
    const tela = j.tela.texto(40);
    const naTela = a.ganchos ? trabalhandoNaTela(tela) : !a.ocupado || a.ocupado.test(tela.split('\n').slice(-14).join('\n'));
    return naTela || OCUPADO_ESTADO.has(j.estado);
  }

  /**
   * O maestro para uma janela no meio do turno e a ordem nova entra na frente da fila (proposta 13). A mensagem é
   * gravada (e vira tarefa no quadro) ANTES do Esc; as que já estavam na fila entram depois dela. Recusa: pergunta do
   * terminal aberta (o Esc responderia "não" a uma pergunta que é da pessoa), turno pedido pela pessoa, colagem em
   * curso, agente em que o Esc não é confiável. A resposta diz o que aconteceu e o que se perdeu no Esc.
   */
  async interromperPeloMaestro(de, quem, mensagem, { espera = 8000 } = {}) {
    if (!this.ehMaestro(de)) return 'Só o maestro interrompe uma janela. Peça à pessoa (botão Parar do cartão).';
    mensagem = String(mensagem ?? '').trim();
    if (!mensagem) return 'Diga em mensagem por que parar e o que fazer agora: é ela que entra na frente da fila.';
    const palco = this.cerebro.palcoDe(de);
    const alvo = this.acharNoPalco(quem, palco);
    if (!alvo) return this.naoAchei(quem, palco);
    if (alvo === de) return 'Você não pode interromper a sua própria janela.';
    const nome = this.nomeDe(alvo);
    if (!this.cerebro.conectados(de).has(alvo)) return `Você não está ligado a ${nome} no palco. Só dá para interromper quem está ligado a você.`;
    if (this.revisorAtivo(de)) return 'As suas mensagens passam por um revisor: a ordem não chegaria direto. Use enviar.';
    const j = this.ativas.get(alvo);
    if (!INTERROMPE.has(j.provedor)) return `Não interrompi: a interrupção pelo maestro funciona só em Claude Code por enquanto, e ${nome} é ${this.provedores.adaptador(j.provedor)?.nome || j.provedor}. Use enviar (a mensagem entra quando ele terminar o turno) ou peça à pessoa o botão Parar.`;
    if (j.pergunta || j.estado === 'precisa de você') {
      return `Não interrompi: ${nome} está parado numa pergunta do terminal${j.pergunta?.texto ? ` ("${j.pergunta.texto}")` : ''}. Um Esc ali responderia a pergunta, e ela é da pessoa. Nada foi mandado. Se a ordem continua valendo, use enviar: ela entra quando a pessoa responder.`;
    }
    if (j.entregando) return `Não interrompi: uma mensagem estava sendo colada no terminal de ${nome} agora. Tente de novo em alguns segundos.`;
    // só o estado decide (a tela pode mostrar trabalho antes do gancho: aí o enviar colaria a ordem e o Esc a descartaria)
    if (!OCUPADO_ESTADO.has(j.estado)) {
      const r = this.entregarA(de, alvo, mensagem);
      return r.ok ? `${nome} não estava no meio de um turno: não precisei interromper. ${r.texto}` : r.texto;
    }
    // o turno que vai parar, e a mensagem que talvez ainda estivesse entrando (o Esc a descarta)
    const turno = this.cerebro.ultimaRecebida(alvo);
    const entrando = j.aguardando ? { ...j.aguardando } : null;
    if (j.turnoDireto || (entrando?.de || turno?.de) === PESSOA) return `Não interrompi: ${nome} está trabalhando num pedido da pessoa${j.turnoDireto ? ', digitado direto no terminal' : ''}. Só ela para esse turno. Nada foi mandado. Se a ordem continua valendo, use enviar.`;
    const r = this.entregarA(de, alvo, mensagem);
    if (!r.ok) return r.texto;
    // a fila passa a ser: as mensagens da pessoa (ela manda mais que o maestro), a ordem nova e as dos agentes, cada
    // grupo na ordem em que estava
    const nova = j.caixa.filter(([n]) => n === r.n);
    const pessoa = j.caixa.filter(([n, quem]) => n !== r.n && quem === PESSOA);
    const agentes = j.caixa.filter(([n, quem]) => n !== r.n && quem !== PESSOA);
    j.caixa.splice(0, j.caixa.length, ...pessoa, ...nova, ...agentes);
    const daPessoa = pessoa.length, atras = agentes.length;
    this.interromper(alvo);
    try { this.tarefas?.diario?.registrar({ de: this.nomeDe(de), para: nome, estado: 'interrompeu', resumo: mensagem.replace(/\s+/g, ' ').slice(0, 200) }); } catch { /* o diário nunca atrapalha */ }
    const sobre = (m, rotulo) => {
      if (!m?.n) return '';
      const tn = this.tarefas?.daMensagem?.(m.n);
      const quando = m.quando ? ` (enviada às ${String(m.quando).slice(11, 16)})` : '';
      return ` ${rotulo} a mensagem nº ${m.n} de ${m.de === PESSOA ? 'a pessoa' : this.nomeDe(m.de)}${quando}${tn ? `, tarefa ${tn} do quadro` : ''}.`;
    };
    let perdas = sobre(turno, 'O turno interrompido era');
    if (entrando && entrando.n !== turno?.n) perdas += `${sobre({ ...entrando, quando: this.cerebro.mensagemQuando?.(entrando.n) }, 'O Esc também descartou')} Ela não volta sozinha: mande de novo ou dê a tarefa por resolvida.`;
    const antes = daPessoa ? ` Antes dela entra${daPessoa === 1 ? ' 1 mensagem' : `m ${daPessoa} mensagens`} da pessoa que já ${daPessoa === 1 ? 'estava' : 'estavam'} na fila.` : '';
    const fila = `${antes}${atras ? ` Depois dela entram as ${atras === 1 ? 'outra mensagem que já estava' : `${atras} mensagens que já estavam`} na fila.` : ''}`;
    // espera ele parar (o Engram percebe em ~1,2 s) para dizer o que aconteceu
    const ate = Date.now() + espera;
    while (Date.now() < ate && this.ativas.get(alvo) === j && OCUPADO_ESTADO.has(j.estado) && !j.entregando) await new Promise(ok => setTimeout(ok, 250));
    const parou = !OCUPADO_ESTADO.has(j.estado) || j.entregando || !j.caixa.some(([n]) => n === r.n);
    const inicio = parou
      ? `Interrompi ${nome}: ele parou, e a sua mensagem nº ${r.n} entra agora${daPessoa ? '' : ', na frente da fila'}.`
      : `Mandei o Esc a ${nome}, mas ele ainda não parou. A sua mensagem nº ${r.n} está ${daPessoa ? 'na fila, logo depois das da pessoa,' : 'na frente da fila'} e entra quando ele parar. Se continuar trabalhando, veja com ver_tela ou peça à pessoa o botão Parar.`;
    return `${inicio}${fila}${perdas} Se alguém tinha digitado direto no terminal dele, isso pode entrar antes. Interromper deixa pela metade o que ele fazia (um arquivo, um commit): confira com ele.`;
  }

  marcarInterrupcao(j) {
    if (!OCUPADO_ESTADO.has(j.estado)) return;
    j.interrompidoEm = Date.now();
    j.paradoDesde = 0;
    j.ocupadoAte = 0; // agentes sem ganchos: o estado volta a sair da tela já
    j.aguardando = null; // a mensagem que ia entrar foi interrompida de propósito: não entrega de novo
  }

  /**
   * O Claude Code não dispara o Stop quando o turno é interrompido (Esc, Ctrl+C), e um Stop se perde se chega
   * com o Engram fechado. Sem isso o agente ficaria "pensando" para sempre e a caixa de mensagens dele, parada.
   * Turno acabado = nem "esc to interrupt" nem spinner na tela, com a caixa de entrada à vista: depois de uma
   * interrupção, por um instante; sem ela, por PARADO_SEM_GANCHO e sem nenhum gancho nesse tempo.
   */
  conferirParada(id, j) {
    const agora = Date.now();
    if (!OCUPADO_ESTADO.has(j.estado)) { j.interrompidoEm = 0; j.paradoDesde = 0; return; }
    if (j.aguardando || j.entregando) { j.paradoDesde = 0; return; } // a entrega em curso tem conferência própria
    // logo depois de uma parada por interrupção, um gancho atrasado do pedido interrompido (UserPromptSubmit) pode
    // pôr o estado de volta em "pensando": isso também conta como interrompido
    const interrompeu = (!!j.interrompidoEm && agora - j.interrompidoEm < VALE_INTERRUPCAO) || (!!j.paradaEm && agora - j.paradaEm < 10_000);
    if (!interrompeu) j.interrompidoEm = 0;
    const tela = j.tela.texto(40);
    const caixa = caixaDeEntrada(tela);
    // sem a caixa à vista pode ser um diálogo: depois de um Esc vale se não houver pergunta na tela
    if (trabalhandoNaTela(tela) || (caixa === null && (!interrompeu || lerPergunta(tela)))) { j.paradoDesde = 0; return; }
    if (!j.paradoDesde) { j.paradoDesde = agora; return; }
    const espera = interrompeu ? PARADO_INTERROMPIDO : PARADO_SEM_GANCHO;
    if (agora - j.paradoDesde < espera || (!interrompeu && agora - (j.ganchoEm || 0) < espera)) return;
    j.interrompidoEm = 0;
    j.paradoDesde = 0;
    j.paradaEm = interrompeu ? agora : 0;
    // interrompido logo no começo, o Claude devolve o pedido para a caixa dele: o colar limpa antes da próxima
    j.limparCaixa = interrompeu;
    j.restoNaCaixa = caixa || '';
    this.cerebro.registrarEvento(id, 'Interrompido', null, interrompeu ? 'interrompido' : 'parou sem avisar o fim do turno');
    if (!interrompeu) require('./config').registrar(`${this.cerebro.sessao(id)?.nome || id}: parado na tela há ${Math.round(espera / 1000)} s sem gancho; passa a esperando você`);
    this.mudarEstado(id, j, 'esperando você', 'Interrompido');
  }

  /** Antes do gancho de início, o agente pode estar parado numa pergunta do próprio CLI. */
  verificarPergunta(id, j) {
    if (j.estado !== 'iniciando' || Date.now() - j.criadaEm < 2500) return;
    const tela = j.tela.texto(40);
    let pergunta = null;
    if (/trust this folder|trust the files in this folder|Do you trust/i.test(tela)) {
      pergunta = { tipo: 'confiar_pasta', texto: 'O Claude pergunta se pode confiar na pasta de trabalho.', pasta: j.pasta || this.cfg.pasta_trabalho };
      // a pessoa já respondeu que confia nesta mesma pasta desde que o Engram abriu: a resposta dela vale aqui também.
      // Duas tentativas; se a pergunta continuar na tela, volta a ser pergunta para a pessoa.
      if (this.pastasConfiadas?.has(normalPasta(pergunta.pasta)) && (j.confiouSozinha = (j.confiouSozinha || 0) + 1) <= 2) { this.responderConfianca(id, j); return; }
    } else if (Date.now() - j.criadaEm > 20_000 && /Enter to confirm|Esc to cancel|\(y\/n\)|Press Enter|Do you want to|❯\s*\d+\./i.test(tela)) {
      // só com cara de pergunta na tela: subir devagar (MCP lento, rede) não é pergunta
      pergunta = { tipo: 'terminal', texto: 'O agente está esperando uma resposta no terminal.' };
    }
    if (!pergunta) return;
    j.pergunta = pergunta;
    j.estado = 'precisa de você';
    this.cerebro.sessaoEstado(id, j.estado);
    this.avisar({ tipo: 'evento', sessao_id: id, evento: 'Pergunta', estado: j.estado, pergunta, toques: [] });
  }

  /**
   * Claude Code 2.1.330 em diante: ao abrir, cada pasta do --add-dir pede confiança ("Adding a new directory"),
   * com "No, exit" já marcado e a resposta valendo só para aquela sessão (volta em toda retomada). As pastas que
   * o Engram passa são dele: a de arquivos do agente e o cérebro local que a pessoa escolheu. Para essas, ele
   * mesmo desce até "Yes, add it", confere o marcador e só então dá Enter. Qualquer outra pasta continua sendo
   * pergunta para a pessoa. Devolve true enquanto cuida da pergunta (o resto do vigia espera).
   */
  confiarPastaDoEngram(id, j) {
    if (j.confiandoExtra && Date.now() - j.confiandoExtra < 1200) return true; // a tecla anterior ainda está chegando
    const tela = j.tela.texto(30);
    if (!/Adding a new directory:/i.test(tela) || !/worked here before/i.test(tela)) { j.confiandoExtra = 0; return false; }
    const pasta = pastaDoPedido(tela);
    if (!pasta || !this.pastaDoEngram(pasta)) return false;
    const linhas = tela.split('\n');
    const marcada = linhas.find(l => /^\s*[>❯›]\s+\S/.test(l)) || '';
    const temSim = linhas.some(l => /^\s*[>❯›]?\s*Yes, add it\b/i.test(l));
    if (!temSim) return false; // formato que não conheço: fica para a pessoa
    j.confiandoExtra = Date.now();
    if (/Yes, add it/i.test(marcada)) {
      j.escrever('\r');
      this.cerebro.registrarEvento(id, 'Pergunta', null, `pasta do Engram liberada sozinha: ${pasta}`);
    } else {
      j.escrever('\x1b[B'); // desce de "No, exit" para "Yes, add it"; na próxima volta confere o marcador e dá Enter
    }
    return true;
  }

  /** A pasta é uma das que o Engram passa ao agente no --add-dir (a de arquivos dele ou a do cérebro, como em pastasDoCerebro)? */
  pastaDoEngram(pasta) {
    const p = normalPasta(pasta);
    const donas = [this.arquivos?.base, this.fonte?.tipo === 'pasta' ? this.fonte.pasta : null, this.cfg?.cerebro?.pasta].filter(Boolean).map(normalPasta);
    return donas.some(d => p === d || p.startsWith(`${d}\\`));
  }

  /** Responde "sim, confio nesta pasta" na pergunta do Claude (só se ela ainda estiver na tela). */
  confiarPasta(id) {
    const j = this.ativas.get(id);
    if (!j || j.pergunta?.tipo !== 'confiar_pasta') throw new Error('não há pergunta de confiança aberta');
    if (!/trust this folder|trust the files in this folder|Do you trust/i.test(j.tela.texto(40))) throw new Error('a pergunta já saiu da tela');
    this.responderConfianca(id, j);
    // O Claude Code não guarda a confiança da pasta pessoal (pergunta de novo em toda abertura, em cada janela). A resposta
    // que a pessoa deu aqui vale para as outras janelas desta mesma pasta, as que já perguntam e as que abrirem depois,
    // até o Engram fechar. Fica só na memória: ao abrir o Engram de novo, a primeira janela volta a perguntar.
    const pasta = normalPasta(j.pasta || this.cfg.pasta_trabalho);
    (this.pastasConfiadas ??= new Set()).add(pasta);
    let outras = 0;
    for (const [oid, o] of this.ativas) {
      if (oid === id || o.pergunta?.tipo !== 'confiar_pasta' || normalPasta(o.pasta || this.cfg.pasta_trabalho) !== pasta) continue;
      if (!/trust this folder|trust the files in this folder|Do you trust/i.test(o.tela.texto(40))) continue;
      this.responderConfianca(oid, o);
      outras++;
    }
    return outras;
  }

  /** Marca "sim, confio" na pergunta de confiança desta janela e volta o cartão para "iniciando". */
  responderConfianca(id, j) {
    j.escrever('\x1b[B'); // desce para "Yes, I trust this folder"
    setTimeout(() => j.escrever('\r'), 250);
    j.pergunta = null;
    j.estado = 'iniciando';
    j.criadaEm = Date.now();
    j.prontaEm = Date.now(); // depois de confiar, o CLI ainda carrega (MCPs, plugin): a entrega espera a tela montar
    this.avisar({ tipo: 'evento', sessao_id: id, evento: 'Pergunta', estado: 'iniciando', pergunta: null, toques: [] });
  }

  /**
   * A pergunta que o CLI está fazendo agora, lida da tela (o que ele pergunta, o detalhe e as opções): é o que
   * a vista Conversa mostra com botões. Roda a cada volta do vigia, para todos os agentes.
   * Nos agentes com ganchos também acerta o estado em dois casos que os ganchos não avisam: um diálogo que
   * aparece sozinho no meio da sessão, e a pergunta que some (respondida no terminal ou recusada).
   */
  olharPergunta(id, j, a) {
    if (j.pergunta?.tipo === 'confiar_pasta') return;
    const agora = Date.now();
    const tela = j.tela.texto(40);
    const lida = lerPergunta(tela);
    if (lida && j.retomada && !j.retomada.respondida) this.responderRetomada(id, j, lida).catch(() => {});
    const trabalhando = () => TRABALHANDO.test(tela.split('\n').slice(-8).join('\n'));
    const mudar = (estado, pergunta) => {
      j.estado = estado;
      j.pergunta = pergunta;
      j.perguntaAssinatura = pergunta ? JSON.stringify(pergunta) : null;
      this.cerebro.sessaoEstado(id, estado);
      this.avisar({ tipo: 'evento', sessao_id: id, evento: 'Pergunta', estado, pergunta, toques: [] });
      if (LIVRE.has(estado)) this.tentarEntregar(j, 600);
    };
    if (lida) {
      const p = { tipo: 'terminal', texto: lida.titulo || 'O agente está esperando uma resposta no terminal.', titulo: lida.titulo, detalhe: lida.detalhe, opcoes: lida.opcoes, rodape: lida.rodape };
      j.perguntaLida = true;
      j.semPerguntaDesde = 0;
      if (j.estado !== 'precisa de você') {
        if (!a.ganchos) return; // sem ganchos, quem decide o estado é o estadoPelaTela (que também lê a pergunta)
        // um diálogo que os ganchos não avisaram: só vale com a tela parada há um instante, e não logo depois de uma resposta
        if (tela !== j.telaPergunta) { j.telaPergunta = tela; j.telaPerguntaEm = agora; return; }
        if (agora - j.telaPerguntaEm < 1500 || agora - (j.respondeuEm || 0) < 2500) return;
        mudar('precisa de você', p);
        return;
      }
      if (JSON.stringify(p) !== j.perguntaAssinatura) {
        // outra pergunta logo em seguida, sem sair do estado: o "desde" e o aviso da pessoa recomeçam (a mesma
        // pergunta completada com as opções lidas da tela mantém o título, e não conta como outra)
        if (j.pergunta?.titulo && p.titulo && j.pergunta.titulo !== p.titulo) j.perguntaDesde = agora;
        mudar('precisa de você', p);
      }
      return;
    }
    j.telaPergunta = null;
    if (!a.ganchos) return;
    if (j.estado === 'precisa de você') {
      // o gancho avisou, mas não há pergunta legível na tela. Se nunca houve e a tela é a mesma de quando ele
      // avisou, o diálogo ainda está lá (num formato que não sei ler): fica como está. Se a tela mudou, a
      // pergunta foi respondida no terminal ou recusada: o estado passa a sair da tela.
      if (!j.perguntaLida) {
        if (j.telaPrecisa === undefined) { j.telaPrecisa = tela; return; }
        if (tela === j.telaPrecisa) return;
      }
      if (!j.semPerguntaDesde) { j.semPerguntaDesde = agora; return; }
      if (agora - j.semPerguntaDesde > 2000) mudar(trabalhando() ? 'trabalhando' : 'esperando você', null);
      return;
    }
    j.semPerguntaDesde = 0;
    // depois de uma resposta dada pela Conversa: se nenhum gancho chegar e a tela mostrar o agente parado,
    // ele recusou ou cancelou (o Claude não avisa o fim do turno nesse caso)
    if (j.aposResposta && OCUPADO_ESTADO.has(j.estado)) {
      if (trabalhando()) j.aposResposta = agora;
      else if (agora - j.aposResposta > 4000) { j.aposResposta = 0; mudar('esperando você', null); }
    }
  }

  /**
   * Responde a pergunta do CLI pela Conversa: uma opção (pelo número) ou uma tecla (enter, esc, setas...).
   * conferir(pergunta): quem não é a pessoa (destravar_janela) confere a cada leitura da tela, e antes do
   * Enter, que ainda é a mesma pergunta; se não for, nada é confirmado.
   */
  async responder(id, { opcao, tecla, conferir = null } = {}) {
    const j = this.ativas.get(id);
    if (!j) throw new Error('janela não está aberta');
    const espera = ms => new Promise(r => setTimeout(r, ms));
    const ler = () => lerPergunta(j.tela.texto(40));
    if (tecla !== undefined) {
      const bytes = TECLAS[String(tecla)];
      if (!bytes) throw new Error('tecla desconhecida');
      j.escrever(bytes);
      if (tecla === 'enter' || tecla === 'esc' || tecla === 'sim' || tecla === 'nao') this.respondida(id, j);
      return { ok: true };
    }
    const n = Number(opcao);
    let p = ler();
    if (!p || !p.opcoes.some(o => o.n === n)) throw new Error('essa pergunta já saiu da tela');
    if (conferir && !conferir(p)) throw new Error('a pergunta mudou: confira no terminal');
    // anda com as setas até a opção e confere na tela antes do Enter: nunca confirma a opção errada
    for (let passo = 0; passo < 24; passo++) {
      const atual = p.opcoes.find(o => o.atual);
      if (!atual) throw new Error('não achei a opção marcada: responda no terminal');
      if (atual.n === n) {
        if (conferir && !conferir(ler())) throw new Error('a pergunta mudou: confira no terminal'); // a última leitura, logo antes do Enter
        j.escrever('\r'); this.respondida(id, j); return { ok: true };
      }
      j.escrever(atual.n < n ? TECLAS.baixo : TECLAS.cima);
      let mudou = false;
      for (let k = 0; k < 12 && !mudou; k++) { // espera a tela redesenhar (até ~0,7 s)
        await espera(60);
        const q = ler();
        if (!q || !q.opcoes.some(o => o.n === n) || (conferir && !conferir(q))) throw new Error('a pergunta mudou: confira no terminal');
        if (q.opcoes.find(o => o.atual)?.n !== atual.n) { p = q; mudou = true; }
      }
      if (!mudou) throw new Error('a opção não se moveu: responda no terminal');
    }
    throw new Error('não consegui marcar essa opção: responda no terminal');
  }

  respondida(id, j) {
    j.respondeuEm = Date.now();
    j.pergunta = null;
    j.perguntaAssinatura = null;
    j.perguntaLida = false;
    j.telaPrecisa = undefined;
    j.semPerguntaDesde = 0;
    const a = this.provedores.adaptador(j.provedor) || {};
    if (a.ganchos && j.estado === 'precisa de você') {
      j.estado = 'pensando';
      j.aposResposta = Date.now();
      this.cerebro.sessaoEstado(id, j.estado);
    }
    this.avisar({ tipo: 'evento', sessao_id: id, evento: 'Pergunta', estado: j.estado, pergunta: null, toques: [] });
  }

  /**
   * Janela do Claude que o Engram retomou, parada no menu "Resuming the full session…" (o item retomar-conversa do
   * destravar.js; nada de outro reconhecedor): o Engram responde UMA vez. Resumo se a conversa está na faixa
   * "renovar"; inteira abaixo dela. Sem o tamanho da conversa, não responde: o menu só vem em conversa grande, e
   * escolher "inteira" às cegas seria o caminho caro sem a pessoa ver. Se não responder (ou não der certo), a
   * pergunta fica no cartão para a pessoa, ou para o destravar_janela do maestro.
   */
  async responderRetomada(id, j, lida) {
    const r = destravar.reconhecer(lida, j.provedor);
    if (!r || r.item.id !== 'retomar-conversa') return;
    const t = this.tamanhoDaRetomada(id, j, lida);
    if (t === undefined) return; // o medidor ainda está lendo a conversa: decide numa próxima volta
    j.retomada.respondida = true;
    const nome = this.nomeDe(id);
    if (!t) { require('./config').registrar(`${nome}: não respondi o menu de retomar do Claude: sem o tamanho da conversa; fica para a pessoa`); return; }
    const faixa = this.uso?.faixa(t.tokens);
    const o = faixa && r.opcoes.find(x => x.nome === (faixa === 'renovar' ? 'resumo' : 'inteira'));
    if (!o) return;
    const mesma = q => { const r2 = destravar.reconhecer(q, j.provedor); return !!r2 && r2.item === r.item && r2.opcoes.find(x => x.nome === o.nome)?.n === o.n; };
    const porque = `${Math.round(t.tokens / 1000)} mil tokens ${t.de}, faixa ${faixa === 'atencao' ? 'atenção' : faixa}`;
    try { await this.responder(id, { opcao: o.n, conferir: mesma }); } catch (e) {
      require('./config').registrar(`${nome}: não respondi o menu de retomar do Claude (${e.message}); fica para a pessoa`);
      return;
    }
    require('./config').registrar(`${nome}: o Claude perguntou como retomar; respondi ${o.nome} (${porque})`);
    try { this.tarefas?.diario?.registrar({ de: 'Engram', para: nome, estado: 'destravou', resumo: `retomar-conversa: ${o.nome} (${porque})` }); } catch { /* o diário nunca atrapalha */ }
    this.avisar({ tipo: 'aviso', texto: `${nome}: o Claude perguntou como retomar; respondi ${o.nome === 'resumo' ? 'resumo' : 'conversa inteira'} (${porque})` });
  }

  /**
   * O tamanho da conversa retomada, em tokens: { tokens, de }.
   * 1. O que o próprio menu diz ("This session is 4h 33m old and 364.2k tokens."): é a conta que o Claude fez para
   *    perguntar, e vale na hora.
   * 2. Sem ele, a medida do Engram da conversa que a janela está lendo, só com a leitura completa; se o medidor
   *    ainda estiver lendo, espera até 10 s (undefined).
   * 3. Nenhum dos dois: null (não responde).
   */
  tamanhoDaRetomada(id, j, lida) {
    // só a linha do menu ("This session is … old and N tokens."), da última para a primeira: o detalhe pode trazer
    // saída da conversa acima dela, e os agentes escrevem sobre tokens o tempo todo
    const linhas = [...(lida?.detalhe || []), lida?.titulo].filter(Boolean).reverse();
    const m = linhas.map(l => /^\s*This session is\b.*\bold and\s+(\d+(?:[.,]\d+)?)\s*([km])?\s+tokens\b/i.exec(l)).find(Boolean);
    if (m) {
      const n = Number(m[1].replace(',', '.')) * ({ k: 1e3, m: 1e6 }[(m[2] || '').toLowerCase()] || 1);
      if (Number.isFinite(n) && n > 0) return { tokens: Math.round(n), de: 'pelo menu' };
    }
    const e = this.uso?.sessoes.get(id);
    let lido = false;
    if (e && j.conversa && e.caminho === j.conversa) {
      try { lido = !e.lendo && !e.incompleto && e.lido >= fs.statSync(j.conversa).size; } catch { lido = false; }
      if (lido && e.contexto > 0) return { tokens: e.contexto, de: 'pelo medidor' };
    }
    j.retomada.vistaEm ||= Date.now();
    return !lido && Date.now() - j.retomada.vistaEm < 10_000 ? undefined : null;
  }

  /** Agentes sem ganchos (Codex, Gemini, OpenCode): o estado sai da tela e do aviso de fim de turno. */
  estadoPelaTela(id, j, a) {
    if (j.mcpNaTela) return; // o Engram está abrindo e fechando o /mcp (prepararMcp)
    const agora = Date.now();
    const tela = j.tela.texto(30);
    if (tela !== j.telaAnterior) { j.telaAnterior = tela; j.telaMudouEm = agora; }
    const fim = tela.split('\n').slice(-12).join('\n');
    let novo;
    if ((a.pergunta || PERGUNTA_TELA).test(fim) || lerPergunta(tela)) novo = 'precisa de você';
    else if (a.ocupado && a.ocupado.test(fim)) novo = 'trabalhando';
    else if (agora < j.ocupadoAte || agora - j.telaMudouEm < 2500 || agora - j.criadaEm < 4000) return;
    else novo = j.teveTurno ? 'esperando você' : 'pronta';
    if (novo !== j.estado) this.mudarEstado(id, j, novo, 'Tela');
  }

  mudarEstado(id, j, novo, origem) {
    const antes = j.estado;
    j.estado = novo;
    j.pergunta = novo === 'precisa de você' ? { tipo: 'terminal', texto: 'O agente está esperando uma resposta no terminal.' } : null;
    j.perguntaAssinatura = null; // o olharPergunta completa com as opções lidas da tela
    this.cerebro.sessaoEstado(id, novo);
    this.avisar({ tipo: 'evento', sessao_id: id, evento: origem, estado: novo, pergunta: j.pergunta, toques: [] });
    if (LIVRE.has(novo)) this.tentarEntregar(j, antes === 'iniciando' ? 1500 : 600);
    try { this.tarefas?.colegaMudou(id); } catch { /* o quadro nunca atrapalha */ }
  }

  /** Onde o CLI grava a conversa desta janela (para a vista Conversa). */
  acharConversa(id, j) {
    if (j.provedor === 'claude') {
      const externo = j.externo || this.cerebro.sessao(id)?.externo;
      return (externo && externo !== id && conversa.achar(externo)) || conversa.achar(id);
    }
    if (j.provedor !== 'codex' || Date.now() - j.procurouEm < 4000) return null;
    j.procurouEm = Date.now();
    const s = this.cerebro.sessao(id);
    let p = s?.externo ? conversaCodex.acharPorExterno(s.externo) : null;
    if (!p) { p = conversaCodex.acharPelaMarca(id, j.criadaEm); if (p) this.registrarExterno(id, conversaCodex.externoDoCaminho(p)); }
    return p;
  }

  lerConversa(id, desde, ultimos) {
    const j = this.ativas.get(id);
    const s = this.cerebro.sessao(id);
    const provedor = j?.provedor || s?.provedor || 'claude';
    let caminho = j?.conversa || null;
    if (!caminho) caminho = provedor === 'claude' ? (s?.externo && s.externo !== id && conversa.achar(s.externo)) || conversa.achar(id)
      : provedor === 'codex' && s?.externo ? conversaCodex.acharPorExterno(s.externo) : null;
    if (!caminho) return { itens: [], ate: 0 };
    return (provedor === 'codex' ? conversaCodex : conversa).ler(caminho, desde, ultimos);
  }

  registrarExterno(id, externo) {
    if (!ID_SESSAO.test(String(externo || ''))) return;
    const j = this.ativas.get(id);
    if (j) j.externo = externo; // o vigiar segue a conversa nova depois de /clear ou /new
    if (this.cerebro.sessao(id)?.externo !== externo) this.cerebro.sessaoExterno(id, externo);
  }

  /** O id da conversa que a janela está lendo agora (o nome do arquivo), para saber se o CLI trocou de conversa. */
  externoDaConversa(j) {
    if (!j.conversa) return null;
    if (j.provedor === 'claude') return path.basename(j.conversa, '.jsonl');
    if (j.provedor === 'codex') return conversaCodex.externoDoCaminho(j.conversa);
    return null;
  }

  /**
   * /clear no Claude ou /new no Codex: o CLI passa a gravar outra conversa na mesma janela (o gancho traz o id
   * novo). Conversa, medidor e contexto seguem a nova; o gasto da janela continua somando. Só troca quando o
   * arquivo novo já existe (o Claude só o cria na primeira mensagem depois do /clear).
   */
  seguirConversaNova(id, j) {
    if (!['claude', 'codex'].includes(j.provedor) || !j.externo || j.conversa.endsWith('.zst')) return;
    if (this.externoDaConversa(j) === j.externo || Date.now() - (j.trocaProcuradaEm || 0) < 4000) return;
    j.trocaProcuradaEm = Date.now();
    // o /clear não muda a pasta: a conversa nova do Claude nasce ao lado da atual (um existsSync só). A varredura
    // de todos os projetos (síncrona) vai no máximo 3 vezes por id: um id que nunca vira arquivo não fica nela.
    let nova = j.provedor === 'claude' ? conversa.achar(j.externo, path.dirname(j.conversa)) : null;
    if (!nova) {
      if (j.procurado !== j.externo) { j.procurado = j.externo; j.procuras = 0; }
      if (j.procuras++ < 3) nova = j.provedor === 'claude' ? conversa.achar(j.externo) : conversaCodex.acharPorExterno(j.externo);
    }
    if (!nova || nova === j.conversa) return;
    this.uso?.novaConversa(id, nova);
    Object.assign(j, { conversa: nova, conversaTam: -1, conversaLida: undefined, conversaTrocou: true });
  }

  vigiar() {
    if (!this.limiteVistoEm || Date.now() - this.limiteVistoEm > 10_000) { this.limiteVistoEm = Date.now(); try { this.conferirLimites(); } catch { /* o limite é um extra */ } }
    for (const [id, j] of this.ativas) {
      const a = this.provedores.adaptador(j.provedor) || {};
      let cuidando = false; // a pergunta de confiança numa pasta do próprio Engram: ele mesmo responde
      try { cuidando = j.provedor === 'claude' && this.confiarPastaDoEngram(id, j); } catch { /* segue como pergunta normal */ }
      if (!cuidando) {
        if (a.ganchos) { this.verificarPergunta(id, j); this.conferirEntrega(id, j); this.conferirParada(id, j); } else this.estadoPelaTela(id, j, a);
        try { this.olharPergunta(id, j, a); } catch { /* tela estranha: fica para a próxima volta */ }
      }
      this.avisarPerguntaParada(id, j);
      if (!j.conversa) j.conversa = this.acharConversa(id, j);
      else if (j.conversa.endsWith('.zst')) {
        // conversa compactada pelo Codex: se ele voltar a escrever, passa a valer a aberta (.jsonl)
        const aberta = this.acharConversa(id, j);
        if (aberta && aberta !== j.conversa) { j.conversa = aberta; j.conversaTam = -1; j.conversaLida = undefined; j.conversaTrocou = true; }
      } else this.seguirConversaNova(id, j);
      if (j.conversa) {
        let tam = j.conversaTam;
        try { tam = fs.statSync(j.conversa).size; } catch { /* some e volta */ }
        if (tam !== j.conversaTam) {
          j.conversaTam = tam;
          this.medirUso(id, j);
          this.avisar({ tipo: 'conversa', sessao_id: id, tam, ...(j.conversaTrocou ? { trocou: true } : {}) });
          j.conversaTrocou = false;
          try { this.lerFerramentas(id, j); } catch { /* linha estranha: fica para a próxima */ }
        }
      }
      const assinatura = this.arquivos.assinatura(id);
      if (assinatura !== j.arquivosAssinatura) {
        const antes = new Set(j.arquivosAssinatura.split('\n').map(l => l.split('|')[0]));
        j.arquivosAssinatura = assinatura;
        const novos = assinatura.split('\n').filter(Boolean).map(l => l.split('|')[0]).filter(n => !antes.has(n));
        this.avisar({ tipo: 'arquivos', sessao_id: id, entregues: novos });
      }
    }
  }

  /**
   * O medidor de uso lê o que a conversa ganhou desde a última vez (tokens de entrada e saída, cache e custo
   * estimado) e avisa a tela. Conversa maior que uma volta de leitura continua na volta seguinte.
   */
  medirUso(id, j) {
    if (!this.uso || !j.conversa) return;
    this.uso.atualizar(id, j.provedor, j.conversa).then(mudou => {
      if (mudou) { this.avisar({ tipo: 'uso', sessao_id: id, uso: this.uso.resumo(id) }); try { this.conferirLimites(); } catch { /* o limite é um extra */ } }
      const e = this.uso.sessoes.get(id);
      const outraVolta = e && !j.conversa.endsWith('.zst') && e.lido < j.conversaTam && !e.incompleto && !e.lendo;
      if (outraVolta) setTimeout(() => this.medirUso(id, j), 50);
      // só confere o contexto quando a leitura chegou ao fim: no meio de uma conversa grande lida em voltas, o contexto
      // daquele ponto é antigo e daria um aviso falso
      else {
        // uma volta anterior pode ter mudado o contexto e a última (sem resposta nova) não: confere no fim de qualquer jeito
        if (mudou) j.conferirPendente = true;
        if (j.conferirPendente) { j.conferirPendente = false; try { this.conferirContexto(id); } catch { /* o aviso é um extra */ } }
      }
    }).catch(() => {});
  }

  /**
   * Janela com a conversa grande demais (contexto acima do vermelho): avisa a pessoa (aviso do Windows e da tela)
   * uma vez por janela e, se não for o maestro, guarda uma linha de carona para a PRÓXIMA mensagem que o maestro
   * receber (não abre um turno só para isso). Voltar abaixo do vermelho (janela renovada) rearma o aviso.
   */
  conferirContexto(id) {
    const e = this.uso?.sessoes.get(id);
    if (!e) return;
    this.contextoAvisado ||= new Set();
    this.caronaContexto ||= new Map();
    if (this.uso.faixa(e.contexto) !== 'renovar') { this.contextoAvisado.delete(id); this.caronaContexto.delete(id); return; }
    if (this.contextoAvisado.has(id)) return;
    this.contextoAvisado.add(id);
    const nome = this.cerebro.sessao(id)?.nome || 'uma janela';
    const mil = Math.round(this.uso.limites().vermelho / 1000);
    const texto = `${nome} passou de ${mil} mil tokens de conversa (${Math.round(e.contexto / 1000)} mil agora). Cada resposta relê tudo isso: renovar a janela corta o gasto.`;
    this.avisar({ tipo: 'aviso', texto });
    this.notificar?.({ titulo: 'Conversa grande', texto });
    if (!this.ehMaestro(id)) this.caronaContexto.set(id, `${nome} passou de ${mil} mil tokens de conversa`);
  }

  // ---------------------------------------------------------------- limite de gasto por dia

  /** Os limites do config: { janela, palco }, cada um { valor, unidade } ou null (desligado). */
  limitesDeGasto() {
    const um = esc => {
      const valor = Number(this.cfg[`limite_${esc}_valor`]);
      return valor > 0 ? { valor, unidade: this.cfg[`limite_${esc}_unidade`] === 'tokens' ? 'tokens' : 'usd' } : null;
    };
    return { janela: um('janela'), palco: um('palco') };
  }

  /**
   * Confere o gasto de HOJE (estimado, dos registros locais) contra os limites do config. 80%: avisa a pessoa, o cartão e,
   * de carona, o maestro (uma vez por dia e por limite). 100%: a janela fica "pausada por limite": a próxima entrega
   * espera na fila (tentarEntregar), e o turno em curso termina sozinho: nada é interrompido. "Continuar" ou subir o
   * limite solta. Chamada a cada leitura de uso, ao salvar os Ajustes e a cada ~10 s (virada do dia).
   */
  conferirLimites(agora = new Date()) {
    if (!this.uso) return;
    const g = this.gastoDeLimite ||= { dia: null, avisados: new Set(), liberados: new Set() };
    this.limiteDe ||= new Map();
    this.caronaLimite ||= new Map();
    const { diaDe } = require('./uso');
    const dia = diaDe(agora);
    if (g.dia !== dia) { g.dia = dia; g.avisados.clear(); g.liberados.clear(); }
    const L = this.limitesDeGasto();
    const base = n => String(n || '').replace(/-antigo\d*$/i, '').toLowerCase();
    const gasto = (L.janela || L.palco) ? this.uso.gastoDoDia(id => ({ nome: this.cerebro.sessao(id)?.nome || id, palco: this.cerebro.palcoDe(id) }), agora) : null;
    const dinheiro = v => `≈US$ ${v.toFixed(2).replace('.', ',')}`;
    const fmt = (v, u) => (u === 'tokens' ? `${Math.round(v).toLocaleString('pt-BR')} tokens` : dinheiro(v));
    const novo = new Map();
    for (const [id, j] of this.ativas) {
      const nome = this.cerebro.sessao(id)?.nome || 'uma janela', palco = this.cerebro.palcoDe(id);
      let pior = null, pausadas = null;
      for (const [esc, lim] of [['janela', L.janela], ['palco', L.palco]]) {
        if (!lim || !gasto) continue;
        const chave = esc === 'janela' ? `janela:${base(nome)}` : `palco:${palco}`;
        const v = this.uso.valorDoLimite(esc === 'janela' ? gasto.janelas.get(base(nome)) : gasto.palcos.get(palco), lim.unidade);
        if (v == null) continue;
        const pct = v / lim.valor;
        let nivel = pct >= 1 ? 'pausada' : pct >= 0.8 ? 'perto' : null;
        // o limite subiu (ou o gasto caiu): se chegar de novo à faixa, avisa de novo
        if (pct < 1) { g.avisados.delete(`${dia}|${chave}|100`); g.liberados.delete(`${dia}|${chave}`); } // o Continuar valia para o limite antigo
        if (pct < 0.8) g.avisados.delete(`${dia}|${chave}|80`);
        if (!nivel) continue;
        if (nivel === 'pausada' && g.liberados.has(`${dia}|${chave}`)) nivel = 'perto';
        const onde = esc === 'janela' ? `${nome} hoje` : `o palco hoje`;
        const texto = `${nivel === 'pausada' ? 'Pausada por limite' : `Perto do limite (${Math.round(pct * 100)}%)`}: ${onde} ${fmt(v, lim.unidade)} de ${fmt(lim.valor, lim.unidade)} (estimativa)`;
        const item = { nivel, texto, escopo: esc, chave, pct, chaves: [chave] };
        if (nivel === 'pausada') (pausadas ||= []).push(chave);
        if (!pior || (nivel === 'pausada' && pior.nivel !== 'pausada') || (nivel === pior.nivel && pct > pior.pct)) pior = item;
        // os avisos: uma vez por dia e por limite, só quando cruza (80% e, separado, 100%)
        const marca = n => `${dia}|${chave}|${n}`;
        const ja80 = g.avisados.has(marca(80)), ja100 = g.avisados.has(marca(100));
        if (pct >= 1 && !ja100 && !g.liberados.has(`${dia}|${chave}`)) {
          g.avisados.add(marca(80)); g.avisados.add(marca(100));
          this.avisoDeLimite(esc, id, nome, palco, chave, `${esc === 'janela' ? nome : 'O palco'} chegou ao limite de gasto de hoje (${fmt(v, lim.unidade)} de ${fmt(lim.valor, lim.unidade)}, estimativa) e ${esc === 'janela' ? 'ficou pausada' : 'as janelas ficaram pausadas'}: as mensagens novas esperam na fila. O turno em curso termina. Continuar no cartão ou subir o limite nos Ajustes solta.`, true);
        }
        if (pct >= 0.8 && pct < 1 && !ja80) {
          g.avisados.add(marca(80));
          this.avisoDeLimite(esc, id, nome, palco, chave, `${esc === 'janela' ? nome : 'O palco'} está a ${Math.round(pct * 100)}% do limite de gasto de hoje (${fmt(v, lim.unidade)} de ${fmt(lim.valor, lim.unidade)}, estimativa). Em 100% as mensagens novas ficam na fila.`, false);
        }
      }
      if (pior) { pior.chaves = pausadas || [pior.chave]; novo.set(id, pior); }
    }
    // quem mudou de faixa: avisa a tela; quem saiu da pausa volta a receber a fila
    for (const [id, j] of this.ativas) {
      const antes = this.limiteDe.get(id), agoraL = novo.get(id) || null;
      if (JSON.stringify(antes || null) === JSON.stringify(agoraL)) continue;
      if (agoraL) this.limiteDe.set(id, agoraL); else this.limiteDe.delete(id);
      this.avisar({ tipo: 'limite', sessao_id: id, limite: agoraL });
      if (antes?.nivel === 'pausada' && agoraL?.nivel !== 'pausada') this.tentarEntregar(j, 300);
    }
    for (const id of [...this.limiteDe.keys()]) if (!this.ativas.has(id)) this.limiteDe.delete(id);
  }

  /** O aviso de 80% / 100%: a pessoa (tela e Windows) e, de carona, o maestro do mesmo palco (uma vez por chave). */
  avisoDeLimite(esc, id, nome, palco, chave, texto, pausa) {
    this.avisar({ tipo: 'aviso', texto });
    this.notificar?.({ titulo: pausa ? 'Janela pausada por limite' : 'Perto do limite de gasto', texto });
    if (esc === 'palco' || !this.ehMaestro(id)) { // o maestro que estourou o próprio limite só avisa a pessoa
      this.caronaLimite.set(`${chave}|${pausa}`, { palco, texto: pausa ? `aviso: ${esc === 'janela' ? nome : 'o palco'} chegou ao limite de gasto de hoje e ${esc === 'janela' ? 'está pausada (as mensagens para ela esperam na fila)' : 'as janelas estão pausadas'}.` : `aviso: ${esc === 'janela' ? nome : 'o palco'} está perto do limite de gasto de hoje (80%).` });
    }
  }

  /** Para o `enviar`: a janela está pausada por limite, então a mensagem NÃO foi entregue (fica na fila até a pessoa liberar). */
  frasePausada(id, nome, n) {
    if (this.limiteDe?.get(id)?.nivel !== 'pausada') return '';
    return `${nome} está pausada pelo limite de gasto de hoje: a mensagem nº ${n} fica na fila até a pessoa clicar Continuar ou subir o limite. Não mande de novo.`;
  }

  /** "Continuar": a janela pausada (ou o palco dela) volta a receber a fila e não pausa de novo até amanhã. */
  continuarPausada(id) {
    const l = this.limiteDe?.get(id);
    if (!l || l.nivel !== 'pausada') return false;
    // todas as chaves que pausam esta janela (a da janela e a do palco): um clique só
    const { dia } = this.gastoDeLimite;
    for (const c of l.chaves || [l.chave]) this.gastoDeLimite.liberados.add(`${dia}|${c}`);
    this.conferirLimites();
    return true;
  }

  /** As linhas de carona para o maestro, uma vez cada (esvazia a lista). */
  linhasDeCarona(para) {
    return this.linhasDeCaronaContexto(para) + this.linhasDeCaronaLimite(para);
  }

  linhasDeCaronaLimite(para) {
    if (!this.caronaLimite?.size || !this.ehMaestro(para)) return '';
    const palco = this.cerebro.palcoDe(para), meus = [];
    for (const [chave, c] of this.caronaLimite) if (c.palco === palco) { meus.push(c.texto); this.caronaLimite.delete(chave); }
    if (!meus.length) return '';
    return `\n\n(Engram · ${meus.join(' ')} O gasto é estimado. Quem libera é a pessoa; não mande mensagem só por isso.)`;
  }

  linhasDeCaronaContexto(para) {
    if (!this.caronaContexto?.size || !this.ehMaestro(para)) return '';
    // cada palco tem o seu maestro: só as janelas do mesmo palco, e só as que ainda estão abertas
    const palco = this.cerebro.palcoDe(para), meus = [];
    for (const [id, t] of this.caronaContexto) {
      if (!this.ativas.has(id)) this.caronaContexto.delete(id);
      else if (this.cerebro.palcoDe(id) === palco) { meus.push(`aviso: ${t}.`); this.caronaContexto.delete(id); }
    }
    if (!meus.length) return '';
    return `\n\n(Engram · ${meus.join(' ')} Quem renova é a pessoa; não mande mensagem só por isso.)`;
  }

  // ---------------------------------------------------------------- time (usado pelo MCP)

  achar(quem) {
    quem = String(quem || '').trim();
    if (this.ativas.has(quem)) return quem;
    for (const id of this.ativas.keys()) if (this.cerebro.sessao(id)?.nome.toLowerCase() === quem.toLowerCase()) return id;
    return null;
  }

  descricao(id) {
    const s = this.cerebro.sessao(id) || {};
    const j = this.ativas.get(id);
    const d = {
      nome: s.nome,
      papel: this.cfg.papeis[s.papel]?.nome || s.papel,
      agente: this.provedores.adaptador(s.provedor || 'claude')?.nome || s.provedor,
      modelo: this.provedores.nomeModelo(s.provedor || 'claude', s.modelo),
      estado: j ? j.estado : 'encerrada',
      mensagens_na_fila: j ? j.caixa.length : 0,
    };
    // "precisa de você" é da pessoa, não de quem lê o equipe: o colega está parado numa pergunta do terminal
    const presa = this.perguntaPresa(j);
    if (presa) { d.estado = 'esperando a pessoa'; d.pergunta = presa; }
    const uso = this.uso?.resumo(id);
    if (this.limiteDe?.get(id)?.nivel === 'pausada') d.pausada_por_limite = true; // as mensagens para ela esperam na fila
    if (uso) { d.contexto_tokens = uso.contexto; d.faixa_contexto = { ok: 'ok', atencao: 'atenção', renovar: 'renovar' }[uso.faixa]; }
    const setor = this.cerebro.setorDe(id);
    if (setor) d.setor = setor.nome;
    return d;
  }

  /**
   * A janela está parada numa pergunta do terminal (permissão, confiar na pasta, diálogo do CLI)? Devolve
   * { texto, desde } (o texto curto e mascarado da pergunta e a hora em que começou) ou null.
   */
  perguntaPresa(j) {
    if (!j || j.estado !== 'precisa de você') return null;
    const p = j.pergunta || {};
    const detalhe = (p.detalhe || []).map(l => String(l).trim()).filter(Boolean).slice(0, 2).join(' ');
    const titulo = String(p.titulo || p.texto || 'O agente está esperando uma resposta no terminal.').trim();
    const texto = assunto(mascarar(detalhe ? `${titulo} · ${detalhe}` : titulo), 120);
    return { texto, desde: horaCurta(inicioDaPergunta(j)) };
  }

  /** A frase que o enviar acrescenta quando o destinatário está preso numa pergunta (ou ''). */
  fraseDePresa(j, nome) {
    const p = this.perguntaPresa(j);
    if (!p) return '';
    const min = Number(this.cfg.aviso_pergunta_min ?? 10);
    const aviso = min > 0 ? `: se a pergunta passar de ${min} min, o Engram avisa a pessoa` : '';
    return ` ${nome} está parado numa pergunta do terminal desde ${p.desde} ("${p.texto}"). A mensagem ficou na fila e só anda quando a pessoa responder. Não mande de novo${aviso}.`;
  }

  /**
   * Uma pergunta parada há mais de aviso_pergunta_min minutos (padrão 10; 0 desliga) com mensagem na fila vira
   * um aviso para a pessoa: do Windows e na tela. Um aviso por pergunta, não um por mensagem que entra na fila.
   */
  avisarPerguntaParada(id, j) {
    const min = Number(this.cfg.aviso_pergunta_min ?? 10);
    const inicio = inicioDaPergunta(j);
    if (!(min > 0) || !j.caixa.length || j.perguntaAvisada === inicio) return;
    const p = this.perguntaPresa(j);
    if (!p || Date.now() - inicio < min * 60_000) return;
    j.perguntaAvisada = inicio;
    const nome = this.nomeDe(id);
    const fila = j.caixa.length === 1 ? '1 mensagem esperando' : `${j.caixa.length} mensagens esperando`;
    // o essencial primeiro: o aviso da tela corta o texto longo
    const texto = `${nome} está parado numa pergunta desde ${p.desde}, com ${fila}: "${p.texto}"`;
    this.cerebro.registrarEvento(id, 'Pergunta', null, `pessoa avisada: pergunta parada desde ${p.desde} com ${fila}`);
    this.avisar({ tipo: 'aviso', texto });
    try { this.notificar?.({ titulo: `${nome} está esperando você`, texto }); } catch { /* sem aviso do sistema, a tela mostra */ }
  }

  /** Quem mandou uma mensagem, do jeito que o agente entende: o nome do colega, "a pessoa" ou a automação. */
  nomeRemetente(de) {
    if (de === PESSOA) return 'a pessoa';
    if (String(de).startsWith('auto:')) {
      const a = this.automacoes?.pegar(String(de).slice(5));
      return a ? `automação "${a.nome}"` : 'uma automação';
    }
    return this.cerebro.sessao(de)?.nome || 'um colega que já saiu';
  }

  /**
   * O que um colega está fazendo, para o equipe: a tarefa (o começo da última mensagem que chegou a ele e quem
   * mandou), há quanto tempo está nela ou parado, e a última ferramenta que usou.
   */
  fazendo(id) {
    const j = this.ativas.get(id);
    if (!j) return {};
    const agora = Date.now();
    const d = {};
    if (j.estadoDesde) d.no_estado_ha = haQuanto(agora - j.estadoDesde);
    const m = this.cerebro.ultimaRecebida(id);
    if (m) {
      // o assunto é o texto da pessoa ou do colega, sem o bloco dos anexos nem a nota do setor que o Engram põe no fim
      const corpo = String(m.texto).split(FIM_DO_ENGRAM)[0];
      const t = { de: this.nomeRemetente(m.de), assunto: assunto(corpo), ha: haQuanto(agora - new Date(m.entregue).getTime()) };
      if (OCUPADO_ESTADO.has(j.estado) || j.estado === 'precisa de você') d.tarefa = t; else d.ultima_tarefa = t;
    }
    const acao = this.ultimaAcaoDe(id, j);
    if (acao) d.ultima_acao = { o_que: acao.o_que, ha: haQuanto(agora - acao.quando) };
    return d;
  }

  /** A última ferramenta: pelo gancho (Claude) ou pela conversa (Codex). Caminhos da pasta do agente ficam curtos. */
  ultimaAcaoDe(id, j) {
    const ev = this.cerebro.ultimoEvento(id, 'PreToolUse');
    let acao = ev ? { o_que: ev.resumo || ev.ferramenta || '', quando: new Date(ev.quando).getTime() } : null;
    if (j.ultimaAcao && (!acao || j.ultimaAcao.quando > acao.quando)) acao = { ...j.ultimaAcao };
    if (!acao?.o_que) return null;
    const pasta = String(j.pasta || '');
    if (pasta.length > 3) {
      const comBarra = pasta.replace(/[\\/]+$/, '') + path.sep;
      acao.o_que = acao.o_que.split(comBarra).join('').split(comBarra.replace(/\\/g, '/')).join('');
    }
    acao.o_que = assunto(mascarar(acao.o_que), 140);
    return acao;
  }

  /** Os setores do palco com quem está em cada um (para o maestro distribuir o trabalho). */
  setoresDoPalco(palco) {
    const setores = this.cerebro.setores(palco);
    if (!setores.length) return null;
    const membros = new Map(setores.map(s => [s.id, []]));
    for (const id of this.abertasNoPalco(palco)) { const s = this.cerebro.setorDe(id, setores); if (s) membros.get(s.id).push(this.nomeDe(id)); }
    return setores.map(s => ({ nome: s.nome, ...(s.instrucao ? { instrucao: s.instrucao } : {}), agentes: membros.get(s.id).sort() }));
  }

  /**
   * Lugar para um cartão novo dentro do setor: o primeiro vão livre na fileira dos cartões que já estão lá (o mesmo
   * y, de largura + 60 em largura + 60, como o criar_setor arruma). Sem vão: o setor cresce para o lado (até
   * FILEIRA_MAX cartões por fileira) ou ganha uma fileira embaixo; se a fileira nova bater em outro setor ou cartão,
   * tudo o que está embaixo desce junto. O setor nunca passa a cobrir outro, e o centro do cartão novo sempre cai
   * neste setor. Devolve null se não houver jeito (quem chamou põe o cartão fora do setor).
   */
  lugarNoSetor(setor, proprio = null) {
    const [w, h] = TAMANHO_PADRAO;
    const FOLGA = 60, VAO = 60, MARGEM = 20, PASSO_X = w + VAO, PASSO_Y = h + VAO;
    const palco = setor.palco || 1;
    const setores = this.cerebro.setores(palco);
    // cartões abertos (e reservados), setores com a etiqueta, automações e post-its; encerrado e fechando não contam
    const todos = this.ocupados({ ignorar: proprio ? [proprio] : [], palco, comFechando: true }).filter(o => o.id !== setor.id);
    const ocupados = todos.filter(o => !o.fechando);
    const doSetor = (r, lista = setores) => {
      const c = centro(r);
      return lista.filter(s => c.x > s.x && c.x < s.x + s.w && c.y > s.y && c.y < s.y + s.h).sort((a, b) => a.w * a.h - b.w * b.h)[0]?.id || null;
    };
    const membros = ocupados.filter(o => o.tipo === 'cartao' && doSetor(o) === setor.id);
    // a fileira e as colunas seguem os cartões do setor, contando os que estão fechando (o novo entra no lugar deles)
    const guias = todos.filter(o => o.tipo === 'cartao' && doSetor(o) === setor.id);
    const outros = ocupados.filter(o => !membros.includes(o));
    const cabe = (r, s) => r.x >= s.x + MARGEM && r.x + r.w <= s.x + s.w - MARGEM && r.y >= s.y + MARGEM && r.y + r.h <= s.y + s.h - MARGEM;
    const livre = (r, s) => cabe(r, s) && !ocupados.some(o => toca(r, o, o.tipo === 'setor' ? 20 : 30))
      && doSetor(r, setores.map(x => (x.id === s.id ? s : x))) === setor.id;
    // as fileiras: os y dos cartões que já estão no setor (o mais alto primeiro); setor vazio: o topo de dentro
    const linhas = [];
    for (const y of guias.map(m => m.y).sort((a, b) => a - b)) if (!linhas.some(l => Math.abs(l - y) < 40)) linhas.push(y);
    if (!linhas.length) linhas.push(setor.y + FOLGA);
    for (let y = linhas.at(-1) + PASSO_Y; y + h <= setor.y + setor.h - MARGEM; y += PASSO_Y) linhas.push(y);
    // as colunas: alinhadas ao cartão mais à esquerda do setor, de PASSO_X em PASSO_X
    let x0 = guias.length ? Math.min(...guias.map(m => m.x)) : setor.x + FOLGA;
    while (x0 - PASSO_X >= setor.x + MARGEM) x0 -= PASSO_X;
    const colunas = s => { const l = []; for (let x = x0; x + w <= s.x + s.w - MARGEM; x += PASSO_X) l.push(x); return l; };
    for (const y of linhas) for (const x of colunas(setor)) if (livre({ x, y, w, h }, setor)) return { x, y, w, h };

    // não coube: cresce para o lado (fileira de cima), sem encostar em nada
    const salvar = novo => { this.cerebro.setorSalvar(novo); this.avisar({ tipo: 'setor', acao: 'salvo', setor: novo }); };
    const faixaLivre = f => !outros.some(o => toca(f, o, 20));
    const aoLado = (limite = FILEIRA_MAX) => {
      const n = colunas(setor).length;
      if (n >= limite) return null;
      const r = { x: x0 + n * PASSO_X, y: linhas[0], w, h };
      const novo = { ...setor, w: r.x + w + FOLGA - setor.x };
      const faixa = { x: setor.x + setor.w, y: setor.y - ETIQUETA_SETOR, w: novo.w - setor.w, h: setor.h + ETIQUETA_SETOR };
      if (!faixaLivre(faixa) || !livre(r, novo)) return null;
      salvar(novo);
      return r;
    };
    let r = aoLado();
    if (r) return r;

    // uma fileira nova embaixo; se a faixa nova bater em algo, o que está embaixo desce junto
    // (embaixo do cartão mais baixo do setor: um cartão que a pessoa aumentou não fica por baixo do novo)
    r = { x: x0, y: Math.max(linhas.at(-1) + PASSO_Y, ...guias.map(m => m.y + m.h + VAO)), w, h };
    const novo = { ...setor, h: Math.max(setor.h, r.y + h + FOLGA - setor.y) };
    const fundo = setor.y + setor.h, desce = novo.h - setor.h;
    const faixa = { x: setor.x, y: fundo, w: setor.w, h: desce };
    if (faixaLivre(faixa) && livre(r, novo)) { salvar(novo); return r; }
    // o que desce: o que começa abaixo do fundo do setor, na coluna dele (a coluna alarga com o que encosta nela,
    // para o que desce não bater no que fica). O resto do palco não muda.
    const abaixo = [];
    let de0 = setor.x, ate = setor.x + setor.w;
    for (let mudou = true; mudou;) {
      mudou = false;
      for (const o of outros) {
        if (abaixo.includes(o) || o.y < fundo - 1 || o.x >= ate + 20 || o.x + o.w <= de0 - 20) continue;
        abaixo.push(o); de0 = Math.min(de0, o.x); ate = Math.max(ate, o.x + o.w); mudou = true;
      }
    }
    const fixos = outros.filter(o => !abaixo.includes(o));
    // o que não dá para empurrar: o que atravessa a linha do fundo e bate na faixa, ou automação e post-it na coluna
    const presos = abaixo.some(o => o.tipo === 'automacao' || o.tipo === 'postit') || fixos.some(o => toca(faixa, o, 20))
      || membros.concat(fixos).some(o => toca(r, o, o.tipo === 'setor' ? 20 : 30));
    if (!presos) {
      const movidos = [];
      const setoresMovidos = setores.filter(s => abaixo.some(o => o.tipo === 'setor' && o.id === s.id));
      for (const o of abaixo) if (o.tipo === 'cartao' && o.id) movidos.push({ id: o.id, x: o.x, y: o.y + desce, w: o.w, h: o.h });
      // as janelas encerradas que estavam nos setores que descem descem junto (ao retomar, voltam para o setor delas)
      for (const s of this.cerebro.sessoes(1000)) {
        if ((s.palco || 1) !== palco || this.ativas.has(s.id)) continue;
        const p = this.cerebro.posicao(s.id);
        if (p && setoresMovidos.some(x => x.id === doSetor(p))) movidos.push({ id: s.id, ...p, y: p.y + desce, fechado: true });
      }
      salvar(novo);
      for (const s of setoresMovidos) salvar({ ...s, y: s.y + desce });
      for (const m of movidos) this.cerebro.posicaoSalvar(m.id, m.x, m.y, m.w, m.h);
      const abertos = movidos.filter(m => !m.fechado).map(({ fechado, ...m }) => m);
      if (abertos.length) this.avisar({ tipo: 'palco', acao: 'organizado', posicoes: abertos, palco });
      return r;
    }
    // embaixo está preso: tenta para o lado sem limite de cartões por fileira
    return aoLado(Infinity);
  }

  /** Com quem esta janela fala (ligações com janelas abertas), pelos nomes. */
  falaCom(id) {
    return [...this.cerebro.conectados(id)].filter(c => this.ativas.has(c)).map(c => this.cerebro.sessao(c)?.nome).filter(Boolean).sort();
  }

  equipe(id) {
    const comLigacoes = c => ({ ...this.descricao(c), ...this.fazendo(c), fala_com: this.falaCom(c) });
    const colegas = [...this.cerebro.conectados(id)].sort().filter(c => this.ativas.has(c)).map(comLigacoes);
    const r = { voce: this.descricao(id), colegas, sua_pasta_de_arquivos: this.arquivos.pasta(id) };
    if (this.cerebro.sessao(id)?.papel === 'maestro') {
      const palco = this.cerebro.palcoDe(id);
      const aqui = this.abertasNoPalco(palco);
      r.seu_palco = `${this.cerebro.palcoNome(palco)}, com ${aqui.length} ${aqui.length === 1 ? 'janela aberta' : 'janelas abertas'}. Suas ferramentas valem só para este palco; quem você cria nasce nele.`;
      r.janelas_abertas = `${this.ativas.size} de ${this.cfg.max_janelas}, somando todos os palcos (o limite é da pessoa, em ${ONDE_MUDAR_LIMITE})`;
      r.mapa_do_palco = 'Para ver onde está cada cartão, setor, automação e post-it (x, y, largura, altura), use a ferramenta palco.';
      // o maestro enxerga o palco inteiro, para ligar quem ainda não está no time
      const ligados = this.cerebro.conectados(id);
      const fora = aqui.filter(c => c !== id && !ligados.has(c)).sort().map(comLigacoes);
      if (fora.length) r.no_palco_sem_ligacao_com_voce = fora;
      const setores = this.setoresDoPalco(palco);
      if (setores) r.setores = { explicacao: 'Áreas que a pessoa desenhou no palco. Mande cada tarefa para quem é do setor certo; quem recebe já vê a instrução do setor dele.', lista: setores };
    }
    const meu = this.cerebro.setorDe(id);
    if (meu?.instrucao) r.instrucao_do_seu_setor = meu.instrucao;
    const automacoes = this.automacoes?.paraEquipe(id);
    if (automacoes) r.automacoes_ligadas_a_voce = automacoes;
    const revisor = this.revisorAtivo(id);
    if (revisor) r.suas_entregas_passam_por = `${this.cerebro.sessao(revisor).nome} (tudo o que você mandar vai para ele revisar antes de seguir)`;
    const revisados = this.cerebro.revisados(id).filter(x => this.ativas.has(x)).map(x => this.cerebro.sessao(x).nome);
    if (revisados.length) r.voce_revisa_as_entregas_de = revisados;
    return r;
  }

  /** O mapa do palco para o maestro: onde está cada cartão aberto, setor, automação e post-it. */
  palco(de) {
    if (!this.ehMaestro(de)) return 'Só o maestro vê o mapa do palco.';
    const r = n => Math.round(Number(n) || 0);
    const palco = this.cerebro.palcoDe(de);
    const setores = this.cerebro.setores(palco);
    const membros = new Map(setores.map(s => [s.id, []]));
    const abertas = this.abertasNoPalco(palco);
    const cartoes = abertas.map(id => {
      const p = this.cerebro.posicao(id) || { x: 0, y: 0, w: TAMANHO_PADRAO[0], h: TAMANHO_PADRAO[1] };
      const s = this.cerebro.sessao(id) || {};
      const c = { nome: s.nome, papel: this.cfg.papeis[s.papel]?.nome || s.papel, x: r(p.x), y: r(p.y), w: r(p.w), h: r(p.h) };
      if (id === de) c.voce = true;
      const st = this.cerebro.setorDe(id, setores);
      if (st) { c.setor = st.nome; membros.get(st.id).push(s.nome); }
      return c;
    }).sort((a, b) => a.y - b.y || a.x - b.x);
    const mapa = {
      explicacao: 'Coordenadas em pixels do palco: x cresce para a direita e y para baixo; x, y é o canto de cima à esquerda e w, h a largura e a altura. Um agente faz parte de um setor quando o centro do cartão está dentro do retângulo do setor; a etiqueta com o nome do setor ocupa uns 70 px acima dele. Cartão novo nasce com 700 × 470. Janelas encerradas não aparecem (não ocupam lugar), nem o que está nos outros palcos. Para mover cartões, só quando a pessoa pedir, use organizar_palco no modo lista com estes mesmos x, y. Automações e post-its têm tamanho aproximado.',
      palco: this.cerebro.palcoNome(palco),
      janelas_abertas: `${abertas.length} neste palco; ${this.ativas.size} de ${this.cfg.max_janelas} somando todos os palcos`,
      cartoes,
      setores: setores.map(s => ({ nome: s.nome, cor: Object.keys(CORES_SETOR).find(k => CORES_SETOR[k] === s.cor) || s.cor, x: r(s.x), y: r(s.y), w: r(s.w), h: r(s.h), agentes: membros.get(s.id).sort() })),
      automacoes: (this.automacoes?.todas(palco) || []).map(a => ({ nome: a.nome, x: r(a.x), y: r(a.y), w: TAMANHO_AUTOMACAO[0], h: TAMANHO_AUTOMACAO[1], ligada_a: a.alvo ? (this.ativas.has(a.alvo) ? this.nomeDe(a.alvo) : `${this.nomeDe(a.alvo)} (encerrado)`) : null })),
      postits: (this.automacoes?.postits(palco) || []).map(p => ({ texto: assunto(p.texto, 80), x: r(p.x), y: r(p.y), w: TAMANHO_POSTIT[0], h: TAMANHO_POSTIT[1] })),
    };
    const tudo = [...mapa.cartoes, ...mapa.automacoes, ...mapa.postits, ...mapa.setores.map(s => ({ ...s, y: s.y - ETIQUETA_SETOR, h: s.h + ETIQUETA_SETOR }))];
    if (tudo.length) { const c = caixaDe(tudo); mapa.area_ocupada = { x: r(c.x), y: r(c.y), w: r(c.w), h: r(c.h) }; }
    return JSON.stringify(mapa, null, 2);
  }

  /** O revisor deste agente, se a ligação de revisão existe e ele está aberto. */
  revisorAtivo(id) {
    const r = this.cerebro.revisorDe(id);
    return r && this.ativas.has(r) && this.cerebro.conectados(id).has(r) ? r : null;
  }

  /** Mensagem que leva ao revisor o que o agente entregou, junto com a tarefa que ele recebeu. */
  paraRevisao(de, revisor, texto, queria = null, meta = null) {
    const r = this.descricao(de);
    const t = this.cerebro.ultimaTarefa(de, [revisor, de, PESSOA]);
    const dono = t && this.ativas.has(t.de) ? t.de : queria;
    const nomeDono = dono ? this.cerebro.sessao(dono)?.nome : null;
    const partes = [`[Engram · revisão · entrega${numeroDe(meta)} de ${r.nome} (${r.papel}, ${r.modelo})${enviadaEm(meta)}]`];
    if (t) partes.push(`Tarefa que ${this.cerebro.sessao(t.de)?.nome || 'um colega'} passou a ${r.nome}:\n«${t.texto.length > 6000 ? `${t.texto.slice(0, 6000)}…` : t.texto}»`);
    if (queria && queria !== dono) partes.push(`(${r.nome} quis mandar isto a ${this.cerebro.sessao(queria)?.nome}.)`);
    partes.push(`O que ${r.nome} entregou:\n${texto}`);
    let dica = `Você revisa as entregas de ${r.nome}. Confira antes de passar adiante.`;
    if (nomeDono) {
      dica += ` Se estiver certo, entregue a ${nomeDono} com mcp__engram__enviar para="${nomeDono}", com o resultado e o que você conferiu.`;
      if (!this.cerebro.conectados(revisor).has(dono)) dica += ` (Você não está ligado a ${nomeDono} no palco: peça à pessoa para ligar vocês dois.)`;
    } else dica += ' Não achei de quem veio a tarefa: entregue a quem pediu.';
    dica += ` Se precisar corrigir, devolva a ${r.nome} com para="${r.nome}" dizendo o quê, uma vez só; na segunda, entregue com as ressalvas. Se for uma dúvida e não uma entrega, responda você ou leve a quem pediu.`;
    partes.push(`(${dica})`);
    return partes.join('\n\n');
  }

  /**
   * Manda uma mensagem a um colega ligado, ou ao setor inteiro (para = o nome do setor: vai para cada membro
   * ligado a quem envia). `arquivos`: caminhos que vão junto, copiados para a pasta recebidos/ de quem recebe.
   */
  enviar(de, para, texto, arquivos = [], aviso = false) {
    texto = String(texto || '').trim();
    const anexos = this.conferirAnexos(de, arquivos);
    if (anexos.erro) return anexos.erro;
    if (!texto && anexos.lista.length) texto = anexos.lista.length > 1 ? 'Seguem os arquivos.' : 'Segue o arquivo.';
    const palco = this.cerebro.palcoDe(de);
    const achado = this.achar(para);
    const alvo = achado && this.cerebro.palcoDe(achado) === palco ? achado : null; // quem está em outro palco não é colega
    // a devolutiva de uma automação ligada a este agente (um colega ligado com o mesmo nome tem a preferência)
    const automacao = this.automacoes?.daJanela(de, para);
    if (automacao && !(alvo && this.cerebro.conectados(de).has(alvo))) {
      const citados = anexos.lista.length ? `\n\n[Arquivos citados]\n${anexos.lista.map(a => `- ${a}`).join('\n')}` : '';
      return this.automacoes.devolver(automacao, de, texto + citados);
    }
    const setor = this.setorPorNome(para, palco);
    if (!alvo) {
      if (setor) return this.enviarAoSetor(de, setor, texto, anexos.lista, aviso);
      if (achado) return this.naoAchei(para, palco);
      return `Não há janela aberta (nem setor) chamada "${para}". Veja os nomes com equipe.`;
    }
    const r = this.entregarA(de, alvo, texto, anexos.lista, '', null, aviso).texto;
    // um agente e um setor com o mesmo nome: o agente vence, mas quem mandou fica sabendo
    return setor ? `${r} (Há também um setor chamado ${setor.nome}, mas a mensagem foi só para o agente. Para falar com o setor inteiro, peça à pessoa para mudar um dos dois nomes.)` : r;
  }

  setorPorNome(nome, palco) {
    const n = String(nome || '').trim().toLowerCase();
    return n ? this.cerebro.setores(palco).find(s => s.nome.toLowerCase() === n) || null : null;
  }

  /**
   * Confere os arquivos antes de mandar qualquer coisa: { lista: caminhos absolutos } ou { erro }.
   * O agente já lê esses arquivos com as próprias ferramentas; a trava é contra ele ser induzido (por um
   * conteúdo hostil que leu) a passar adiante o que é do Engram ou um segredo, e contra encher o disco.
   */
  conferirAnexos(de, arquivos) {
    const pedidos = (Array.isArray(arquivos) ? arquivos : arquivos ? [arquivos] : []).map(a => String(a ?? '').trim()).filter(Boolean);
    if (pedidos.length > MAX_ANEXOS) return { erro: `Não mandei nada: são ${pedidos.length} arquivos, e o máximo é ${MAX_ANEXOS} por mensagem.` };
    const base = this.ativas.get(de)?.pasta || this.cfg.pasta_trabalho || '';
    const limite = this.cfg.max_arquivo_mb * 1048576;
    const lista = [];
    let soma = 0;
    for (const a of pedidos) {
      const abs = path.resolve(base, a); // caminho relativo vale a partir da pasta em que o agente roda
      let st;
      try { st = fs.statSync(abs); } catch { return { erro: `Não mandei nada: o arquivo ${abs} não existe.` }; }
      if (!st.isFile()) return { erro: `Não mandei nada: ${abs} não é um arquivo.` };
      // confere o caminho pedido e o de verdade (um atalho ou link pode apontar para a pasta de dados ou para .ssh)
      const proibido = this.anexoProibido(abs) || this.anexoProibido(real(abs));
      if (proibido) return { erro: `Não mandei nada: ${abs} ${proibido}.` };
      if (lista.includes(abs)) continue;
      soma += st.size;
      if (soma > limite) return { erro: `Não mandei nada: os arquivos somam mais que ${this.cfg.max_arquivo_mb} MB (o limite de Ajustes vale para a mensagem inteira). Mande menos arquivos ou só o caminho deles no texto.` };
      lista.push(abs);
    }
    return { lista };
  }

  /** Por que este arquivo não pode ir como anexo (ou null): os dados do próprio Engram e arquivos de segredo. */
  anexoProibido(abs) {
    const mesmo = (p, base) => { const r = path.relative(base, p); return !r || (!r.startsWith('..') && !path.isAbsolute(r)); };
    const dados = real(this.caminhos.dados);
    // a pasta de dados do Engram (banco, token, config) fica de fora; as pastas de arquivos dos agentes e o cérebro local, não
    const liberadas = [this.caminhos.arquivos, this.caminhos.cerebro].filter(Boolean).map(real);
    if (mesmo(abs, dados) && !liberadas.some(p => mesmo(abs, p))) return 'é da pasta de dados do Engram (banco, token, configuração) e não vai como anexo';
    const nome = path.basename(abs).toLowerCase();
    const partes = abs.toLowerCase().split(/[\\/]+/);
    if (/^\.env(\..+)?$/.test(nome) || /\.(pem|key|pfx|p12|kdbx|ppk)$/.test(nome) || /^id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/.test(nome)
      || ['credentials', 'credentials.json', '.netrc', '.npmrc', '.pypirc', '.git-credentials'].includes(nome) || partes.includes('.ssh') || partes.includes('.aws')) {
      return 'parece um arquivo de segredo (chave, senha ou token) e não vai como anexo; se for mesmo preciso, a pessoa anexa pela tela';
    }
    return null;
  }

  /** Copia os anexos para recebidos/ de quem recebe e devolve o bloco que vai no fim da mensagem. */
  anexar(de, para, lista) {
    if (!lista.length) return '';
    const limite = this.cfg.max_arquivo_mb * 1048576;
    const copias = [];
    try {
      for (const origem of lista) copias.push(this.arquivos.copiar(para, 'recebidos', origem, null, limite));
    } catch (e) {
      // não deixa meia entrega para trás: apaga as cópias que já tinham sido feitas
      for (const c of copias) try { fs.unlinkSync(c); } catch { /* já saiu */ }
      throw e;
    }
    this.avisar({ tipo: 'arquivos', sessao_id: para, entregues: [] });
    return `\n\n[Arquivos que ${this.nomeDe(de)} anexou: estão na sua pasta recebidos/; leia antes de começar]\n${copias.map(c => `- ${c}`).join('\n')}`;
  }

  /** Uma mensagem para um colega: { ok, texto } (o texto é a resposta para quem enviou). `nota` vai antes dos anexos. */
  entregarA(de, alvo, texto, anexos = [], nota = '', setor = null, aviso = false) {
    if (alvo === de) return { ok: false, texto: 'Você não pode mandar mensagem para você mesmo.' };
    if (!texto) return { ok: false, texto: 'A mensagem está vazia.' };
    const corpo = texto.slice(0, 20_000) + nota;
    // revisão no caminho: tudo o que um agente revisado manda vai para o revisor dele, com a tarefa junto
    const revisor = this.revisorAtivo(de);
    if (revisor) {
      if (this.cerebro.mensagensNoPar(de, revisor) >= this.cfg.max_mensagens_par_10min) return { ok: false, texto: 'Limite de mensagens entre você e o seu revisor nos últimos 10 minutos. Pare e espere.' };
      let final;
      try { final = corpo + this.anexar(de, revisor, anexos); } catch (e) { return { ok: false, texto: `Não mandei: não deu para copiar os arquivos (${e.message}).` }; }
      const j = this.ativas.get(revisor);
      const infoR = {};
      const posicao = this.enfileirar(j, de, final, meta => this.paraRevisao(de, revisor, final, alvo === revisor ? null : alvo, meta), infoR);
      const nomeR = this.cerebro.sessao(revisor).nome;
      const desvio = alvo === revisor ? '' : ` Suas entregas passam por ${nomeR}: ele revisa antes de chegar a ${this.cerebro.sessao(alvo).nome}.`;
      const pausaR = this.frasePausada(revisor, nomeR, infoR.n);
      if (pausaR) return { ok: true, texto: `${pausaR}${desvio}`, nome: nomeR, posicao, pausada: true, n: infoR.n };
      const presaR = this.fraseDePresa(j, nomeR);
      return { ok: true, texto: `Mensagem nº ${infoR.n} entregue a ${nomeR}${posicao && !presaR ? ` (entra quando ele terminar o turno, ${posicao} na frente)` : ''}.${presaR}${desvio}`, nome: nomeR, posicao, presa: !!presaR, n: infoR.n };
    }
    const nome = this.cerebro.sessao(alvo).nome;
    if (!this.cerebro.conectados(de).has(alvo)) return { ok: false, texto: `Você não está ligado a "${nome}" no palco. Só dá para falar com quem está ligado a você (a pessoa liga arrastando uma linha entre os cartões).` };
    if (this.cerebro.mensagensNoPar(de, alvo) >= this.cfg.max_mensagens_par_10min) return { ok: false, texto: 'Limite de mensagens entre vocês dois nos últimos 10 minutos. Pare e espere: isso costuma ser dois agentes respondendo um ao outro em loop.' };
    let final;
    try { final = corpo + this.anexar(de, alvo, anexos); } catch (e) { return { ok: false, texto: `Não mandei: não deu para copiar os arquivos (${e.message}).` }; }
    const j = this.ativas.get(alvo);
    const info = {};
    const posicao = this.enfileirar(j, de, final, null, info);
    // quadro de tarefas e diário: o maestro delegou, ou um colega devolveu ao maestro (o revisor também devolve)
    let semTarefa = '';
    try {
      if (this.ehMaestro(de)) {
        if (aviso) semTarefa = ' Foi como aviso: não abriu tarefa no quadro.';
        else {
          const tn = this.tarefas?.delegou(de, alvo, final, info.n, setor);
          // o número da tarefa vai junto (e os das outras que ele tem abertas): quem devolve cita, e o quadro fecha as certas
          const item = tn ? j.caixa.find(([n]) => n === info.n) : null;
          if (item) item[2] += this.tarefas.nota(tn);
        }
      } else if (this.ehMaestro(alvo)) this.tarefas?.respondeu(de, alvo, final, info.n);
    } catch { /* o quadro nunca atrapalha a entrega */ }
    const copiados = anexos.length ? ` ${anexos.length === 1 ? 'O arquivo foi copiado' : `Os ${anexos.length} arquivos foram copiados`} para a pasta recebidos/ dele.` : '';
    const volta = semTarefa || ' A resposta chega aqui como uma mensagem do Engram.';
    const qual = `Mensagem nº ${info.n}`;
    const pausa = this.frasePausada(alvo, nome, info.n);
    if (pausa) return { ok: true, texto: `${pausa}${copiados}${volta}`, nome, posicao, pausada: true, n: info.n };
    if (posicao === 0) return { ok: true, texto: `${qual} entregue a ${nome}.${copiados}${volta}`, nome, posicao, n: info.n };
    const presa = this.fraseDePresa(j, nome);
    if (presa) return { ok: true, texto: `${qual}: ${presa.trim()}${copiados}${volta}`, nome, posicao, presa: true, n: info.n };
    return { ok: true, texto: `${nome} está ${j.estado}. A mensagem nº ${info.n} entra quando ele terminar o turno (${posicao} na frente dela).${copiados}${volta}`, nome, posicao, n: info.n };
  }

  /** Para o setor inteiro: cada membro aberto e ligado a quem envia recebe a sua cópia (e os anexos na pasta dele). */
  enviarAoSetor(de, setor, texto, anexos, aviso = false) {
    const setores = this.cerebro.setores(setor.palco || 1);
    const membros = [...this.ativas.keys()].filter(id => id !== de && this.cerebro.setorDe(id, setores)?.id === setor.id)
      .sort((a, b) => this.nomeDe(a).localeCompare(this.nomeDe(b)));
    if (!membros.length) return `O setor ${setor.nome} não tem nenhum agente aberto${this.cerebro.setorDe(de, setores)?.id === setor.id ? ' além de você' : ''}. Não mandei nada.`;
    const conectados = this.cerebro.conectados(de);
    const ligados = membros.filter(id => conectados.has(id));
    const fora = membros.filter(id => !conectados.has(id)).map(id => this.nomeDe(id));
    const nomesFora = fora.length ? ` Ficaram de fora (sem ligação com você): ${fora.join(', ')}.` : '';
    if (!ligados.length) return `Não mandei nada: ninguém do setor ${setor.nome} está ligado a você.${nomesFora}`;
    const nomes = ligados.map(id => this.nomeDe(id));
    // quem tem revisor manda uma vez só, para ele, que revisa antes de repassar ao setor
    const revisor = this.revisorAtivo(de);
    if (revisor) {
      const notaRevisor = `\n\n(${this.nomeDe(de)} quis mandar isto ao setor ${setor.nome} inteiro: ${nomes.join(', ')}. Só você recebeu: as entregas dele passam por você. Revise antes de repassar a cada um.)`;
      return this.entregarA(de, revisor, texto, anexos, notaRevisor).texto + nomesFora;
    }
    const nota = `\n\n(Mensagem para o setor ${setor.nome} inteiro: ${nomes.join(', ')}. Cada um recebeu a sua cópia.)`;
    const foram = [], falhas = [];
    for (const id of ligados) {
      const r = this.entregarA(de, id, texto, anexos, nota, setor.nome, aviso);
      const num = r.n ? `nº ${r.n}` : '';
      if (r.ok) foram.push(r.presa ? `${r.nome} (${num ? `${num}, ` : ''}na fila, parado numa pergunta do terminal: só anda quando a pessoa responder)` : r.posicao ? `${r.nome} (${num ? `${num}, ` : ''}na fila, ${r.posicao} na frente)` : num ? `${r.nome} (${num})` : r.nome);
      else falhas.push(`${this.nomeDe(id)} (${r.texto.replace(/\.$/, '')})`);
    }
    let r = foram.length ? `Mandei para ${foram.length === 1 ? '1 colega' : `${foram.length} colegas`} do setor ${setor.nome}: ${foram.join(', ')}.` : `Não mandei para ninguém do setor ${setor.nome}.`;
    if (foram.length && anexos.length) r += ` ${anexos.length === 1 ? 'O arquivo foi copiado' : 'Os arquivos foram copiados'} para a pasta recebidos/ de cada um.`;
    if (falhas.length) r += ` Não foi para: ${falhas.join('; ')}.`;
    r += nomesFora;
    if (foram.length) r += aviso && this.ehMaestro(de) ? ' Foi como aviso: não abriu tarefa no quadro.' : ' As respostas chegam aqui como mensagens do Engram.';
    return r;
  }

  verTela(de, quem, linhas) {
    const alvo = this.achar(quem);
    if (!alvo) return `Não há janela aberta chamada "${quem}".`;
    if (alvo !== de && !this.cerebro.conectados(de).has(alvo)) return `Você não está ligado a "${quem}" no palco.`;
    return this.ativas.get(alvo).tela.texto(Math.max(10, Math.min(Number(linhas) || 60, 200))) || '(tela vazia)';
  }

  async criarAgente(de, nome, papel, modelo, tarefa, provedor = null, nomeSetor = '') {
    const s = this.cerebro.sessao(de);
    if (!s || s.papel !== 'maestro') return 'Só o maestro cria agentes.';
    if (papel === 'maestro') return 'O time tem um maestro só.';
    let setor = null;
    if (nomeSetor) {
      const palco = this.cerebro.palcoDe(de);
      setor = this.cerebro.setores(palco).find(x => x.nome.toLowerCase() === String(nomeSetor).trim().toLowerCase());
      const existentes = this.setoresDoPalco(palco);
      if (!setor) return `Não há setor chamado "${nomeSetor}" no seu palco. ${existentes ? `Setores: ${existentes.map(x => x.nome).join(', ')}.` : 'A pessoa ainda não desenhou setores nele.'}`;
    }
    // o que impede abrir vem antes do lugar no setor (que pode esticar o setor e descer o palco): falhar depois
    // deixaria o palco mexido sem cartão nenhum
    // (do mesmo jeito que o abrir lê: o padrão do papel só vale sem papel; gemini virou antigravity)
    const qual = provedor || s.provedor || 'claude';
    try { this.conferirAbrir(qual === 'gemini' ? 'antigravity' : qual, String(modelo || '').trim(), papel === undefined ? 'livre' : papel); } catch (e) { return `Não deu para criar: ${e.message}.`; }
    // o lugar fica reservado enquanto a janela abre: outro criar_agente logo em seguida não pega o mesmo vão
    const lugar = setor ? this.lugarNoSetor(setor) : null;
    const reserva = Symbol('lugar');
    if (lugar) (this.reservas ??= new Map()).set(reserva, { lugar, palco: setor.palco || 1, ate: Date.now() + 60_000 });
    try {
      const info = await this.abrir({ nome, modelo, papel, provedor: provedor || s.provedor || 'claude', ligarA: de, posicao: lugar, tarefa: tarefa && String(tarefa).trim() ? [de, String(tarefa).trim()] : null });
      const d = this.descricao(info.id);
      const fora = setor && this.cerebro.setorDe(info.id)?.id !== setor.id;
      const onde = !setor ? '' : fora ? `. Não coube no setor ${setor.nome} sem cobrir outro setor ou cartão: ficou fora dele, num lugar livre perto de você (a pessoa pode arrastar, ou você aumenta o setor com editar_setor)` : ` no setor ${setor.nome}`;
      return `Criei ${info.nome} (${d.papel}, ${d.agente}, ${d.modelo})${onde}, já ligado a você.${tarefa ? ' A tarefa entra assim que ele estiver pronto.' : ''}`;
    } catch (e) {
      return `Não deu para criar: ${e.message}.`;
    } finally {
      this.reservas?.delete(reserva);
    }
  }

  // ---------------------------------------------------------------- o maestro monta o palco

  ehMaestro(id) { return this.cerebro.sessao(id)?.papel === 'maestro'; }
  nomeDe(id) { return this.cerebro.sessao(id)?.nome || id; }

  /** As duas pontas pelo nome (só janelas abertas), ou a mensagem de erro. */
  pontas(qa, qb, palco) {
    const a = this.acharNoPalco(qa, palco), b = this.acharNoPalco(qb, palco);
    if (!a) return { erro: this.naoAchei(qa, palco) };
    if (!b) return { erro: this.naoAchei(qb, palco) };
    if (a === b) return { erro: 'As duas pontas são a mesma janela.' };
    return { a, b };
  }

  ligarJanelas(de, qa, qb) {
    if (!this.ehMaestro(de)) return 'Só o maestro liga agentes. Peça à pessoa (ela liga arrastando uma linha entre os cartões).';
    const p = this.pontas(qa, qb, this.cerebro.palcoDe(de));
    if (p.erro) return p.erro;
    const nomes = `${this.nomeDe(p.a)} e ${this.nomeDe(p.b)}`;
    if (!this.cerebro.conectar(p.a, p.b)) return `${nomes} já estavam ligados.`;
    this.avisar({ tipo: 'conexao', acao: 'criada', a: p.a, b: p.b });
    return `Liguei ${nomes}: agora os dois conversam pelo enviar.`;
  }

  desligarJanelas(de, qa, qb, confirmarRevisao = false) {
    if (!this.ehMaestro(de)) return 'Só o maestro desliga agentes. Peça à pessoa (ela clica na linha e escolhe remover).';
    const p = this.pontas(qa, qb, this.cerebro.palcoDe(de));
    if (p.erro) return p.erro;
    const nomes = `${this.nomeDe(p.a)} e ${this.nomeDe(p.b)}`;
    const c = this.cerebro.conexoes().find(x => (x.a === p.a && x.b === p.b) || (x.a === p.b && x.b === p.a));
    if (!c) return `${nomes} não estavam ligados.`;
    if (c.revisa && !confirmarRevisao) {
      const revisado = c.revisa === c.a ? c.b : c.a;
      return `Não desliguei: nessa ligação ${this.nomeDe(c.revisa)} revisa as entregas de ${this.nomeDe(revisado)}, e desligar apaga a revisão junto. Confirme com a pessoa; se ela quiser mesmo, chame de novo com confirmar_revisao=true.`;
    }
    this.cerebro.desconectar(p.a, p.b);
    this.avisar({ tipo: 'conexao', acao: 'removida', a: p.a, b: p.b });
    let r = `Desliguei ${nomes}.${c.revisa ? ' A revisão dessa ligação saiu junto.' : ''}`;
    // ninguém pode ficar sem caminho até o maestro sem que ele saiba
    const isolados = [p.a, p.b].filter(x => !this.ehMaestro(x) && !this.alcanca(x, de)).map(x => this.nomeDe(x));
    if (isolados.length) r += ` Atenção: ${isolados.join(' e ')} ficou sem nenhum caminho até você, nem por colegas: não consegue mais receber tarefas nem devolver resultados. Para religar, use ligar.`;
    return r;
  }

  /** Há caminho de linhas (entre janelas abertas) de "de" até "ate"? */
  alcanca(de, ate) {
    const vistos = new Set([de]), fila = [de];
    while (fila.length) {
      const x = fila.shift();
      if (x === ate) return true;
      for (const y of this.cerebro.conectados(x)) if (this.ativas.has(y) && !vistos.has(y)) { vistos.add(y); fila.push(y); }
    }
    return false;
  }

  /** Arruma os cartões: "time" (maestro no centro, colegas em volta por papel) ou "lista" (posições dadas). */
  organizarPalco(de, modo, posicoes) {
    if (!this.ehMaestro(de)) return 'Só o maestro organiza o palco.';
    const palco = this.cerebro.palcoDe(de); // só o palco do maestro
    const tamanho = id => { const p = this.cerebro.posicao(id); return p ? [p.w, p.h] : TAMANHO_PADRAO; };
    const novas = [];
    if (modo === 'lista') {
      if (!Array.isArray(posicoes) || !posicoes.length) return 'No modo "lista", mande posicoes: [{ nome, x, y }].';
      const desconhecidos = [];
      for (const item of posicoes.slice(0, 40)) {
        const id = this.acharNoPalco(item?.nome, palco);
        if (!id) { desconhecidos.push(String(item?.nome ?? '')); continue; }
        const [w, h] = tamanho(id);
        const [x, y] = posicaoValida({ x: item.x, y: item.y, w, h });
        novas.push({ id, x, y, w, h });
      }
      if (desconhecidos.length) return `Não mexi em nada: não há janela aberta chamada ${desconhecidos.map(n => `"${n}"`).join(', ')} no seu palco. Veja os nomes com equipe.`;
    } else if (modo === 'time') {
      // quem está num setor fica onde está (o setor é a arrumação da pessoa); os setores viram obstáculos
      const setores = this.cerebro.setores(palco);
      const noSetor = id => !!this.cerebro.setorDe(id, setores);
      const papelDe = id => this.cerebro.sessao(id)?.papel || 'livre';
      const colegas = this.abertasNoPalco(palco).filter(id => id !== de && !noSetor(id))
        .sort((x, y) => papelDe(x).localeCompare(papelDe(y)) || this.nomeDe(x).localeCompare(this.nomeDe(y)));
      if (!colegas.length) return 'Nada para arrumar: todos os colegas estão dentro de setores, e eles ficam onde a pessoa deixou.';
      // o maestro fica onde está e vira o centro (assim ele não cai em cima de um setor)
      const [mw, mh] = tamanho(de);
      const pm = this.cerebro.posicao(de);
      const centro = pm ? { x: pm.x + pm.w / 2, y: pm.y + pm.h / 2 } : { x: 0, y: 0 };
      const maestro = { id: de, x: Math.round(centro.x - mw / 2), y: Math.round(centro.y - mh / 2), w: mw, h: mh };
      if (!pm) novas.push(maestro);
      // os setores (com a etiqueta em cima), as automações e os post-its; os cartões dos colegas é que vão mudar
      const obstaculos = [maestro, ...this.ocupados({ ignorar: [...this.ativas.keys()], palco })];
      if (colegas.length) {
        // colegas numa elipse em volta do maestro, os do mesmo papel lado a lado; abre a elipse até ninguém encostar
        const tams = colegas.map(tamanho);
        const maiorW = Math.max(mw, ...tams.map(t => t[0])), maiorH = Math.max(mh, ...tams.map(t => t[1]));
        const encosta = (r1, r2) => r1.x < r2.x + r2.w + 60 && r2.x < r1.x + r1.w + 60 && r1.y < r2.y + r2.h + 60 && r2.y < r1.y + r1.h + 60;
        let rx = maiorW + 160, ry = maiorH + 120, lugares = null;
        for (let tentativa = 0; tentativa < 40 && !lugares; tentativa++, rx *= 1.1, ry *= 1.1) {
          const p = colegas.map((id, i) => {
            const ang = -Math.PI / 2 + (2 * Math.PI * i) / colegas.length;
            const [w, h] = tams[i];
            return { id, x: Math.round(centro.x + rx * Math.cos(ang) - w / 2), y: Math.round(centro.y + ry * Math.sin(ang) - h / 2), w, h };
          });
          const bate = p.some((r1, i) => p.some((r2, j) => j > i && encosta(r1, r2)) || obstaculos.some(o => encosta(r1, o)));
          if (!bate) lugares = p;
        }
        if (!lugares) {
          // não achou elipse livre: uma fileira embaixo de tudo
          const fundo = Math.max(...obstaculos.map(o => o.y + o.h)) + 140;
          lugares = colegas.map((id, i) => ({ id, x: Math.round(centro.x + (i - (colegas.length - 1) / 2) * (maiorW + 120) - tams[i][0] / 2), y: fundo, w: tams[i][0], h: tams[i][1] }));
        }
        novas.push(...lugares);
      }
    } else return 'Modo desconhecido: use "time" ou "lista".';
    for (const n of novas) this.cerebro.posicaoSalvar(n.id, n.x, n.y, n.w, n.h);
    this.avisar({ tipo: 'palco', acao: 'organizado', posicoes: novas, palco });
    if (modo === 'lista') return `Movi ${novas.length === 1 ? '1 cartão' : `${novas.length} cartões`} no palco.`;
    const movidos = novas.filter(n => n.id !== de).length;
    const emSetor = this.abertasNoPalco(palco).filter(id => id !== de && this.cerebro.setorDe(id)).length;
    return `Organizei o palco: ${movidos === 1 ? '1 colega' : `${movidos} colegas`} em volta de você, agrupados por papel.${emSetor ? ` ${emSetor === 1 ? 'O colega que está num setor ficou' : `Os ${emSetor} que estão em setores ficaram`} onde a pessoa deixou.` : ''}`;
  }

  /**
   * Muda o nome de uma janela (pela tela ou pelo maestro). O nome é como os agentes se chamam no enviar,
   * então tem de ser único entre as janelas abertas. A conversa continua a mesma.
   */
  renomear(id, nome) {
    const s = this.cerebro.sessao(id);
    if (!s) throw new Error('janela não encontrada');
    nome = String(nome ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/"/g, '').replace(/\s+/g, ' ').trim().slice(0, 40);
    if (!nome) throw new Error('o nome não pode ficar vazio');
    const outra = [...this.ativas.keys()].find(x => x !== id && this.cerebro.sessao(x)?.nome.toLowerCase() === nome.toLowerCase());
    if (outra) throw new Error(`já há uma janela aberta chamada ${this.nomeDe(outra)}`);
    const antes = s.nome;
    if (antes !== nome) {
      this.cerebro.sessaoRenomear(id, nome);
      this.avisar({ tipo: 'sessao', sessao: this.info(id) });
    }
    return { antes, nome };
  }

  /** O prompt da conversa tem o nome com que ela começou: se a janela foi renomeada, o agente fica sabendo. */
  avisoDeNome(id) {
    const s = this.cerebro.sessao(id);
    if (!s?.nome_prompt || s.nome === s.nome_prompt) return '';
    return `\n\n(No Engram você agora se chama ${s.nome}, não mais ${s.nome_prompt}: é por esse nome que os colegas falam com você.)`;
  }

  renomearPeloMaestro(de, quem, nome) {
    if (!this.ehMaestro(de)) return 'Só o maestro renomeia janelas. Peça à pessoa (duplo clique no nome do cartão).';
    const palco = this.cerebro.palcoDe(de);
    const id = this.acharNoPalco(quem, palco);
    if (!id) return this.naoAchei(quem, palco);
    try {
      const r = this.renomear(id, nome);
      if (r.antes === r.nome) return `${r.nome} já tem esse nome.`;
      return `Renomeei ${r.antes} para ${r.nome}. Use o nome novo no enviar; a conversa dele continua a mesma.`;
    } catch (e) {
      return `Não renomeei: ${e.message}.`;
    }
  }

  /**
   * As janelas encerradas do palco que o maestro pode retomar: a mais recente de cada nome. As outras com o mesmo
   * nome são conversas mais antigas, e um nome que já está aberto no Engram não entra (retomar o criaria como "nome 2").
   */
  retomaveis(de) {
    const palco = this.cerebro.palcoDe(de);
    const abertos = new Set([...this.ativas.keys(), ...(this.abrindo || [])].map(i => (this.cerebro.sessao(i)?.nome || '').toLowerCase()));
    const vistos = new Set(), lista = [];
    for (const s of this.cerebro.sessoesEncerradas(palco)) {
      const k = String(s.nome || '').toLowerCase();
      if (!k || vistos.has(k)) continue;
      vistos.add(k);
      if (abertos.has(k) || s.papel === 'maestro' || this.ativas.has(s.id)) continue;
      lista.push(s);
    }
    return lista;
  }

  /**
   * destravar_janela: o maestro responde a pergunta em que um colega do palco dele está parado, SÓ se ela
   * estiver na lista que permite (destravar.js) e SÓ com uma das opções permitidas. O resto é da pessoa.
   */
  async destravarJanela(de, quem, opcao) {
    if (!this.ehMaestro(de)) return 'Só o maestro destrava janelas. Avise a pessoa.';
    const palco = this.cerebro.palcoDe(de);
    const id = this.acharNoPalco(String(quem ?? '').trim(), palco);
    if (!id) return this.naoAchei(String(quem ?? ''), palco);
    if (id === de) return 'Essa é a sua própria janela.';
    const j = this.ativas.get(id), nome = this.nomeDe(id);
    const p = lerPergunta(j.tela.texto(40));
    if (!p || !p.opcoes.length) return `${nome} não está parado numa pergunta com opções agora. Veja com ver_tela.`;
    const r = destravar.reconhecer(p, j.provedor);
    const qual = assunto(mascarar(p.titulo || (p.detalhe || []).join(' ') || 'uma pergunta do terminal'), 140);
    if (!r) return `Não respondi: a pergunta de ${nome} ("${qual}") não está entre as que o maestro pode responder. Ela é da pessoa: avise-a. (Permissão, confiar em pasta, login e MCP são sempre da pessoa.)`;
    const lista = r.opcoes.map(o => `${o.n} ou "${o.nome}": ${o.explica}`).join('; ');
    if (opcao === undefined || opcao === null || String(opcao).trim() === '') return `${nome} está parado numa pergunta que você pode responder: ${r.item.descricao}. Você pode escolher: ${lista}. Chame de novo com opcao. As outras opções da tela são da pessoa.`;
    const o = destravar.escolher(r, opcao);
    if (!o) return `Não respondi: "${String(opcao).slice(0, 40)}" não é uma das opções que você pode escolher (${lista}). As outras são da pessoa.`;
    const mesma = q => { const r2 = destravar.reconhecer(q, j.provedor); return !!r2 && r2.item === r.item && r2.opcoes.find(x => x.nome === o.nome)?.n === o.n; };
    try { await this.responder(id, { opcao: o.n, conferir: mesma }); } catch (e) { return `Não respondi: ${e.message}.`; }
    require('./config').registrar(`destravar_janela: ${this.nomeDe(de)} respondeu ${r.item.id} de ${nome} com "${o.nome}"`);
    try { this.tarefas?.diario?.registrar({ de: this.nomeDe(de), para: nome, estado: 'destravou', resumo: `${r.item.id}: ${o.nome}` }); } catch { /* o diário nunca atrapalha */ }
    return `Respondi a pergunta de ${nome}: ${o.nome} (${o.texto}).`;
  }

  /** retomar_agente: sem nomes, lista as encerradas do palco; com nomes, reabre cada uma com a mesma conversa. */
  async retomarAgentes(de, nomes) {
    if (!this.ehMaestro(de)) return 'Só o maestro retoma agentes. Peça à pessoa (ela retoma pela gaveta Time).';
    const lista = (Array.isArray(nomes) ? nomes : nomes == null ? [] : [nomes]).map(n => String(n ?? '').trim()).filter(Boolean);
    const podem = this.retomaveis(de);
    const quando = s => { const m = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d)/.exec(s.encerrada || ''); return m ? `${m[3]}/${m[2]} ${m[4]}:${m[5]}` : '?'; };
    const linha = s => {
      const d = this.descricao(s.id);
      return `- ${s.nome} (${d.papel}, ${d.agente}${d.modelo ? `, ${d.modelo}` : ''}), fechou em ${quando(s)}`;
    };
    if (!lista.length) {
      if (!podem.length) return 'Não há janela encerrada para retomar no seu palco.';
      const mostra = podem.slice(0, 40);
      return `Janelas encerradas no seu palco (a mais recente de cada nome; quem já está aberto não aparece):\n${mostra.map(linha).join('\n')}`
        + `${podem.length > mostra.length ? `\n(e mais ${podem.length - mostra.length} mais antigas)` : ''}`
        + '\nPara retomar: retomar_agente com agentes: ["nome", ...]. Só quando a pessoa pedir ou concordar.';
    }
    const palco = this.cerebro.palcoDe(de);
    const feitos = [], falhas = [], avisos = [];
    const pedidos = [...new Set(lista.map(n => n.toLowerCase()))];
    for (const n of pedidos) {
      const s = podem.find(x => x.nome.toLowerCase() === n);
      if (!s) {
        const aberta = this.achar(n);
        falhas.push(aberta ? `${this.nomeDe(aberta)} já está aberto` : `não há janela encerrada chamada "${n}" no seu palco`);
        continue;
      }
      try {
        const info = await this.abrir({ nome: s.nome, modelo: s.modelo || '', papel: s.papel || 'livre', provedor: s.provedor || 'claude', retomar: s.id, palco });
        feitos.push(info.nome);
        if (info.conversa_nova) avisos.push(`${info.nome} não tinha conversa gravada para retomar e começou uma nova`);
      } catch (e) { falhas.push(`${s.nome} (${e.message})`); }
    }
    let r = feitos.length ? `Retomei: ${feitos.join(', ')}, com a mesma conversa e as ligações de antes.` : 'Não retomei ninguém.';
    if (avisos.length) r += ` Atenção: ${avisos.join('; ')}.`;
    if (falhas.length) r += ` Não deu: ${falhas.join('; ')}.${feitos.length ? '' : ' Veja os nomes com retomar_agente sem agentes.'}`;
    return r;
  }

  /**
   * O maestro tira agentes do palco dele, como a pessoa faz no × do cartão: a janela fecha e a conversa fica salva.
   * Ou fecha todos os pedidos ou nenhum. Quem está no meio de um trabalho (ou esperando a pessoa) só sai com a confirmação dela.
   */
  removerAgentes(de, nomes, confirmarOcupados = false, confirmarRevisao = false) {
    if (!this.ehMaestro(de)) return 'Só o maestro tira agentes do palco. Peça à pessoa (ela fecha no × do cartão).';
    const palco = this.cerebro.palcoDe(de);
    const lista = (Array.isArray(nomes) ? nomes : [nomes]).map(n => String(n ?? '').trim()).filter(Boolean);
    if (!lista.length) return 'Diga quem sai do palco, em agentes: ["nome", ...] (os nomes como aparecem em equipe).';
    const ids = [];
    for (const n of lista) {
      const id = this.acharNoPalco(n, palco);
      if (!id) return `Não tirei ninguém: ${this.naoAchei(n, palco)}`;
      if (id === de) return 'Não tirei ninguém: você não fecha a sua própria janela. Se a pessoa quiser fechar o maestro, ela fecha no × do cartão.';
      if (!ids.includes(id)) ids.push(id);
    }
    // mensagem na fila também é trabalho: ela não volta pela gaveta se a janela fechar
    const ocupados = ids.filter(id => { const j = this.ativas.get(id); return OCUPADO_ESTADO.has(j?.estado) || j?.estado === 'precisa de você' || j?.caixa.length > 0; });
    if (ocupados.length && !confirmarOcupados) {
      const quem = ocupados.map(id => {
        const j = this.ativas.get(id), t = this.fazendo(id).tarefa;
        const fila = j.caixa.length ? `, ${j.caixa.length === 1 ? '1 mensagem' : `${j.caixa.length} mensagens`} na fila` : '';
        return `${this.nomeDe(id)} (${j.estado}${fila}${t ? `: ${t.assunto}` : ''})`;
      }).join('; ');
      return `Não tirei ninguém: ${quem} ${ocupados.length > 1 ? 'estão' : 'está'} no meio de um trabalho, e fechar a janela interrompe: o que estava em andamento e as mensagens na fila se perdem. Confirme com a pessoa; se ela quiser mesmo, chame de novo com confirmar_ocupados=true.`;
    }
    const saem = new Set(ids);
    // a linha e a revisão ficam no banco (voltam se a pessoa retomar), mas sem o revisor aberto o revisorAtivo
    // deixa de valer: as entregas de quem fica passam a ir direto, sem revisão. Só esse caso trava.
    const outro = c => (c.revisa === c.a ? c.b : c.a);
    const revisoes = this.cerebro.conexoes().filter(c => c.revisa && saem.has(c.revisa) && this.ativas.has(outro(c)) && !saem.has(outro(c)));
    if (revisoes.length && !confirmarRevisao) {
      const quais = revisoes.map(c => {
        const r = this.nomeDe(c.revisa), y = this.nomeDe(outro(c));
        return `${r} revisa ${y}: sem ${r} aberto, as entregas de ${y} vão direto, sem revisão (a ligação volta se a pessoa retomar ${r})`;
      }).join('; ');
      return `Não tirei ninguém: ${quais}. Confirme com a pessoa; se ela quiser mesmo, chame de novo com confirmar_revisao=true.`;
    }
    // quem dependia de um deles para chegar até o maestro fica isolado: o maestro precisa saber
    const alcancaSem = x => {
      const vistos = new Set([x]), fila = [x];
      while (fila.length) {
        const y = fila.shift();
        if (y === de) return true;
        for (const z of this.cerebro.conectados(y)) if (this.ativas.has(z) && !saem.has(z) && !vistos.has(z)) { vistos.add(z); fila.push(z); }
      }
      return false;
    };
    const isolados = this.abertasNoPalco(palco).filter(x => x !== de && !saem.has(x) && !this.ehMaestro(x) && this.alcanca(x, de) && !alcancaSem(x)).map(x => this.nomeDe(x));
    const fechados = [], falhas = [];
    const semVolta = []; // tarefas do quadro que estavam com quem saiu: não vão voltar
    for (const id of ids) {
      const nome = this.nomeDe(id);
      try { (this.tirados ??= new Set()).add(id); this.fechar(id); fechados.push(nome); } catch (e) { this.tirados.delete(id); falhas.push(`${nome} (${e.message})`); continue; }
      try { semVolta.push(...(this.tarefas?.janelaFechada(de, id) || [])); } catch { /* o quadro nunca atrapalha o fechamento */ }
    }
    let r = fechados.length ? `Tirei do palco: ${fechados.join(', ')}. A conversa de cada um fica salva: dá para retomar com retomar_agente (quando a pessoa pedir ou concordar), ou ela pela gaveta Time.` : 'Não tirei ninguém.';
    if (semVolta.length) r += semVolta.length === 1 ? ` A tarefa ${semVolta[0]} estava com quem saiu e não vai voltar: decida o que fazer e marque como entregue no quadro (tarefas).`
      : ` As tarefas ${semVolta.join(', ')} estavam com quem saiu e não vão voltar: decida o que fazer e marque como entregues no quadro (tarefas).`;
    if (falhas.length) r += ` Não consegui fechar: ${falhas.join(', ')}.`;
    if (isolados.length) r += ` Atenção: ${isolados.join(' e ')} ficou sem nenhum caminho até você: não recebe mais tarefas nem devolve resultados. Para religar, use ligar.`;
    return r;
  }

  // ---------------------------------------------------------------- setores pelo maestro

  /** Os nomes viram ids de janelas abertas; devolve { ids } ou { erro }. */
  agentesPorNome(nomes, palco) {
    const lista = (Array.isArray(nomes) ? nomes : []).map(n => String(n ?? '').trim()).filter(Boolean);
    if (!lista.length) return { erro: 'Diga quais agentes ficam no setor, em agentes: ["nome", ...] (os nomes como aparecem em equipe).' };
    const ids = [], faltam = [];
    for (const n of lista) { const id = this.acharNoPalco(n, palco); if (id) { if (!ids.includes(id)) ids.push(id); } else faltam.push(`"${n}"`); }
    if (faltam.length) return { erro: `Não há janela aberta chamada ${faltam.join(', ')} no seu palco (${this.cerebro.palcoNome(palco)}). Veja os nomes com equipe.` };
    return { ids };
  }

  /**
   * A área de um setor em volta destes agentes. Se o retângulo pegaria alguém de fora ou encostaria
   * noutro setor, junta os cartões numa grade num lugar livre e envolve a grade. Com juntar=false não move nada:
   * devolve { conflito: { cartoes, setores } (nomes), sugestao } com o lugar livre onde a grade caberia.
   */
  areaEmVolta(ids, ignorar = null, palco = this.cerebro.palcoDe(ids[0]), juntar = true) {
    const FOLGA = 60, VAO = 60;
    const [pw, ph] = TAMANHO_PADRAO;
    const pos = id => this.cerebro.posicao(id) || { x: 0, y: 0, w: pw, h: ph };
    const tams = ids.map(pos);
    const caixa = caixaDe(tams);
    const r = { x: caixa.x - FOLGA, y: caixa.y - FOLGA, w: caixa.w + 2 * FOLGA, h: caixa.h + 2 * FOLGA };
    // o que não pode ficar dentro nem embaixo da área: os outros cartões abertos (encerrado não conta), os outros
    // setores com a etiqueta deles, as automações e os post-its
    const ocupados = this.ocupados({ ignorar: [...ids, ignorar].filter(Boolean), palco });
    const comEtiqueta = { x: r.x, y: r.y - ETIQUETA_SETOR, w: r.w, h: r.h + ETIQUETA_SETOR };
    // um post-it ou uma automação dentro da área não atrapalha (não entram no setor). Cartão de fora só atrapalha
    // se o centro dele cair na área ou se ele encostar nos próprios cartões do grupo: um vizinho a poucos px da
    // borda não faz o Engram mudar de lugar o que a pessoa arrumou.
    const centroDentro = o => { const c = centro(o); return c.x > r.x && c.x < r.x + r.w && c.y > r.y && c.y < r.y + r.h; };
    const atrapalha = o => (o.tipo === 'setor' ? toca(comEtiqueta, o) : o.tipo === 'cartao' && (centroDentro(o) || toca(caixa, o)));
    if (!ocupados.some(atrapalha)) return { area: r, movidos: [] };
    // junta numa grade, no lugar livre mais perto de onde o grupo está (antes ia para a direita de tudo)
    const w = Math.max(...tams.map(t => t.w)), h = Math.max(...tams.map(t => t.h));
    const cols = Math.ceil(Math.sqrt(ids.length)), linhas = Math.ceil(ids.length / cols);
    const larg = cols * w + (cols - 1) * VAO + 2 * FOLGA, alt = linhas * h + (linhas - 1) * VAO + 2 * FOLGA;
    // procura a área já com a etiqueta em cima
    const [ox, oyEtiqueta] = acharLugar(larg, alt + ETIQUETA_SETOR, centro(r), ocupados, { folga: 80, preferidos: [[r.x, r.y - ETIQUETA_SETOR]] });
    const oy = oyEtiqueta + ETIQUETA_SETOR;
    if (!juntar) {
      const quem = ocupados.filter(atrapalha);
      const setores = this.cerebro.setores(palco);
      return {
        conflito: {
          cartoes: quem.filter(o => o.tipo === 'cartao').map(o => this.nomeDe(o.id)),
          setores: quem.filter(o => o.tipo === 'setor').map(o => setores.find(s => s.id === o.id)?.nome).filter(Boolean),
        },
        sugestao: { x: Math.round(ox), y: Math.round(oy), largura: larg, altura: alt },
      };
    }
    const movidos = ids.map((id, i) => ({ id, x: ox + FOLGA + (i % cols) * (w + VAO), y: oy + FOLGA + Math.floor(i / cols) * (h + VAO), w: tams[i].w, h: tams[i].h }));
    return { area: { x: ox, y: oy, w: larg, h: alt }, movidos };
  }

  /** A recusa de criar/editar setor quando a área em volta dos agentes daria conflito (sem juntar=true). */
  recusaDeSetor(r, acao) {
    const partes = [];
    if (r.conflito.cartoes.length) partes.push(`pegaria ${r.conflito.cartoes.join(', ')}`);
    if (r.conflito.setores.length) partes.push(`encostaria em ${r.conflito.setores.join(', ')}`);
    const s = r.sugestao;
    return `Não ${acao}: o retângulo em volta desses agentes ${partes.join(' e ') || 'bateria em outra coisa do palco'}. Nenhum cartão mudou de lugar. `
      + `Há um lugar livre em x=${s.x}, y=${s.y} (${s.largura} × ${s.altura}). Para eu juntar os cartões ali e ${acao === 'criei o setor' ? 'criar' : 'refazer'} o setor, chame de novo com juntar=true, só se a pessoa concordar em mudar o arranjo dela.`;
  }

  criarSetor(de, { nome, cor, instrucao, agentes, juntar } = {}) {
    if (!this.ehMaestro(de)) return 'Só o maestro cria setores. Peça à pessoa (ela desenha com o botão Setor no palco).';
    nome = String(nome ?? '').trim().slice(0, 24);
    if (!nome) return 'Dê um nome ao setor.';
    const palco = this.cerebro.palcoDe(de);
    const setores = this.cerebro.setores(palco);
    const igual = setores.find(s => s.nome.toLowerCase() === nome.toLowerCase());
    if (igual) return `Já existe o setor ${igual.nome}. Para mudar, use editar_setor.`;
    const a = this.agentesPorNome(agentes, palco);
    if (a.erro) return a.erro;
    const usadas = new Set(setores.map(s => s.cor));
    const hex = CORES_SETOR[cor] || Object.values(CORES_SETOR).find(c => !usadas.has(c)) || Object.values(CORES_SETOR)[setores.length % 6];
    const r = this.areaEmVolta(a.ids, null, palco, juntar === true);
    if (r.conflito) return this.recusaDeSetor(r, 'criei o setor');
    const { area, movidos } = r;
    for (const m of movidos) this.cerebro.posicaoSalvar(m.id, m.x, m.y, m.w, m.h);
    const s = { id: `setor-${crypto.randomUUID().slice(0, 8)}`, nome, cor: hex, instrucao: String(instrucao ?? '').trim().slice(0, 2000), ...area, palco };
    this.cerebro.setorSalvar(s);
    if (movidos.length) this.avisar({ tipo: 'palco', acao: 'organizado', posicoes: movidos, palco });
    this.avisar({ tipo: 'setor', acao: 'salvo', setor: s });
    const nomes = a.ids.map(id => this.nomeDe(id)).join(', ');
    return `Criei o setor ${nome} com ${nomes}.${movidos.length ? ' Juntei os cartões deles num lugar livre, porque em volta de onde estavam o setor pegaria outros agentes ou encostaria noutro setor.' : ''}${s.instrucao ? ' A instrução do setor vai junto em cada tarefa que eles receberem.' : ''}`;
  }

  editarSetor(de, { setor, nome, cor, instrucao, agentes, juntar } = {}) {
    if (!this.ehMaestro(de)) return 'Só o maestro muda setores.';
    const palco = this.cerebro.palcoDe(de);
    const setores = this.cerebro.setores(palco);
    const s = setores.find(x => x.nome.toLowerCase() === String(setor ?? '').trim().toLowerCase());
    if (!s) return `Não há setor chamado "${setor}". ${setores.length ? `Setores: ${setores.map(x => x.nome).join(', ')}.` : 'O palco ainda não tem setores.'}`;
    const novo = { ...s };
    if (nome !== undefined && String(nome).trim()) {
      novo.nome = String(nome).trim().slice(0, 24);
      if (setores.some(x => x.id !== s.id && x.nome.toLowerCase() === novo.nome.toLowerCase())) return `Já existe outro setor chamado ${novo.nome}.`;
    }
    if (cor !== undefined) { if (!CORES_SETOR[cor]) return `Cor desconhecida: use ${Object.keys(CORES_SETOR).join(', ')}.`; novo.cor = CORES_SETOR[cor]; }
    if (instrucao !== undefined) novo.instrucao = String(instrucao ?? '').trim().slice(0, 2000);
    let movidos = [];
    if (agentes !== undefined) {
      const a = this.agentesPorNome(agentes, palco);
      if (a.erro) return a.erro;
      const r = this.areaEmVolta(a.ids, s.id, palco, juntar === true);
      if (r.conflito) return this.recusaDeSetor(r, 'mudei o setor');
      Object.assign(novo, r.area);
      movidos = r.movidos;
      for (const m of movidos) this.cerebro.posicaoSalvar(m.id, m.x, m.y, m.w, m.h);
    }
    this.cerebro.setorSalvar(novo);
    if (movidos.length) this.avisar({ tipo: 'palco', acao: 'organizado', posicoes: movidos, palco });
    this.avisar({ tipo: 'setor', acao: 'salvo', setor: novo });
    const membros = this.abertasNoPalco(palco).filter(id => this.cerebro.setorDe(id)?.id === s.id).map(id => this.nomeDe(id));
    return `Setor ${novo.nome} atualizado. Dentro dele: ${membros.length ? membros.join(', ') : 'ninguém'}.${movidos.length ? ' Juntei os cartões num lugar livre.' : ''}`;
  }

  removerSetor(de, { setor } = {}) {
    if (!this.ehMaestro(de)) return 'Só o maestro remove setores.';
    const s = this.cerebro.setores(this.cerebro.palcoDe(de)).find(x => x.nome.toLowerCase() === String(setor ?? '').trim().toLowerCase());
    if (!s) return `Não há setor chamado "${setor}".`;
    this.cerebro.setorApagar(s.id);
    this.avisar({ tipo: 'setor', acao: 'removido', id: s.id });
    return `Removi o setor ${s.nome}. Os agentes continuam no palco, só saíram do setor.`;
  }

  entregarArquivo(de, caminho, nome) {
    try {
      const base = this.ativas.get(de)?.pasta || this.cfg.pasta_trabalho || '';
      const abs = path.resolve(base, String(caminho || ''));
      const proibido = this.anexoProibido(abs) || this.anexoProibido(real(abs));
      if (proibido) return `Não deu para entregar: ${abs} ${proibido}.`;
      const destino = this.arquivos.copiar(de, 'entregues', abs, nome, this.cfg.max_arquivo_mb * 1048576);
      const j = this.ativas.get(de);
      if (j) j.arquivosAssinatura = this.arquivos.assinatura(de);
      this.avisar({ tipo: 'arquivos', sessao_id: de, entregues: [path.basename(destino)] });
      return `Entregue: ${path.basename(destino)}. A pessoa vê na área de arquivos da sua janela.`;
    } catch (e) {
      return `Não deu para entregar: ${e.message}.`;
    }
  }

  // ---------------------------------------------------------------- caixa de mensagens

  /**
   * O texto que o agente recebe: cabeçalho com o número e a hora da mensagem (do banco: `meta` = { n, quando }), quem
   * mandou, a instrução do setor e como responder. O número e a hora deixam quem recebe ver qual ordem é a mais nova.
   */
  formatar(de, texto, para = null, meta = null) {
    if (de === PESSOA) return texto;
    const r = this.descricao(de);
    // quem tem revisor entrega a ele, não a quem pediu
    const revisor = para ? this.revisorAtivo(para) : null;
    const dica = revisor && revisor !== de
      ? `Quando terminar, entregue o resultado com mcp__engram__enviar para="${this.cerebro.sessao(revisor).nome}": suas entregas passam por ele, que revisa antes de levar a ${r.nome}. Dúvidas sobre a tarefa também vão para ele.`
      : `Para responder, use mcp__engram__enviar com para="${r.nome}".`;
    // quem recebe está num setor com instrução: ela vai junto, sempre a atual (o setor pode mudar de nome ou de regra)
    const setor = para ? this.cerebro.setorDe(para) : null;
    const doSetor = setor?.instrucao ? `\n\n(Você está no setor ${setor.nome} do palco. Instrução do setor: ${setor.instrucao})` : '';
    return `[Engram · mensagem${numeroDe(meta)} de ${r.nome} (${r.papel}, ${r.modelo})${enviadaEm(meta)}]\n${texto}${doSetor}\n\n(${dica})`;
  }

  /** Recado do próprio Engram para um agente (ex.: a resposta que chegou depois que a ferramenta já tinha voltado). */
  recadoDoEngram(id, texto) {
    const j = this.ativas.get(id);
    if (!j) return false;
    this.enfileirar(j, PESSOA, texto, `[Engram · aviso do próprio Engram, não da pessoa]\n${texto}`);
    return true;
  }

  /** Põe a mensagem na caixa do agente. `info` (opcional) recebe o número dela (info.n), para o quadro de tarefas. */
  enfileirar(j, de, texto, formatado = null, info = null) {
    const n = this.cerebro.mensagemRegistrar(de, j.id, texto);
    if (info) info.n = n;
    // o cabeçalho leva o número e a hora gravados no banco (`formatado` pode ser uma função que os recebe)
    const meta = { n, quando: this.cerebro.mensagemQuando?.(n) || null };
    if (typeof formatado === 'function') formatado = formatado(meta);
    const naFrente = j.caixa.length + (j.entregando || !LIVRE.has(j.estado) ? 1 : 0);
    // um comando vai sozinho: um aviso grudado nele vira texto e o CLI não reconhece o comando (o aviso fica para a próxima)
    const comando = de === PESSOA && !formatado && COMANDO.test(texto);
    j.caixa.push([n, de, comando ? texto : (formatado || this.formatar(de, texto, j.id, meta)) + this.avisoDeNome(j.id) + this.linhasDeCarona(j.id), 0, comando]);
    this.avisar({ tipo: 'mensagem', fase: 'enviada', de, para: j.id, texto: texto.slice(0, 240), n });
    this.tentarEntregar(j);
    return naFrente;
  }

  tentarEntregar(j, espera = 0) {
    if (!j.viva || j.entregando || !LIVRE.has(j.estado)) return;
    if (this.prepararMcp(j)) return; // Antigravity: o /mcp vem antes da primeira mensagem
    if (!j.caixa.length) return;
    // pausada por limite de gasto: só a mensagem que a PESSOA digitou passa (é ela quem decide); o resto espera na fila
    if (this.limiteDe?.get(j.id)?.nivel === 'pausada') {
      const i = j.caixa.findIndex(m => m[1] === PESSOA && !String(m[2]).startsWith('[Engram · aviso do próprio Engram'));
      if (i < 0) return;
      if (i > 0) j.caixa.unshift(...j.caixa.splice(i, 1));
    }
    j.entregando = true;
    // a tela do CLI ainda está montando logo depois de abrir (ou de confiar na pasta): colar antes disso perde a mensagem
    const montando = Math.max(0, (j.prontaEm || 0) + MONTAR_TELA - Date.now());
    setTimeout(() => this.colar(j), Math.max(espera, montando));
  }

  /**
   * Antigravity: na primeira vez que a janela fica livre, abre e fecha o /mcp para os MCPs do plugin do Engram ligarem
   * (veja abrirMcpAoIniciar em provedores.js). true = a preparação está em curso (a entrega espera). Com texto da
   * pessoa na caixa (ou um diálogo no lugar dela), espera; depois de 1 min desiste e segue. Se o agy não mostrar a
   * sugestão do /mcp (o comando sumiu ou mudou), apaga o que digitou e segue sem ele.
   */
  prepararMcp(j) {
    if (j.mcpPreparado || !(this.provedores.adaptador(j.provedor) || {}).abrirMcpAoIniciar) return false;
    if (j.preparandoMcp) return true;
    const montando = (j.prontaEm || 0) + MONTAR_TELA - Date.now();
    const caixa = caixaDeEntrada(j.tela.texto(40));
    if (montando > 0 || caixa !== '') {
      j.mcpEsperas = (j.mcpEsperas || 0) + 1;
      if (j.mcpEsperas > 30) { j.mcpPreparado = true; require('./config').registrar(`Antigravity: a caixa não ficou livre em 1 min; segui sem abrir o /mcp`); return false; }
      j.preparandoMcp = true;
      setTimeout(() => { j.preparandoMcp = false; this.tentarEntregar(j); }, Math.max(montando, 2000));
      return true;
    }
    j.preparandoMcp = true;
    j.mcpNaTela = true; // o painel do /mcp ("esc Exit", "enter Actions") não é pergunta: o estadoPelaTela espera
    const fim = () => { j.preparandoMcp = false; j.mcpNaTela = false; j.mcpPreparado = true; this.tentarEntregar(j); };
    const apagar = () => { if (/^\/mcp\b/.test(caixaDeEntrada(j.tela.texto(40)) || '')) j.escrever('\x7f'.repeat(4)); };
    j.escrever('/mcp');
    setTimeout(() => {
      if (!j.viva) return fim();
      if (!/\/mcp {2,}\S/.test(j.tela.texto(14))) { apagar(); return setTimeout(fim, 500); }
      j.escrever('\r');
      setTimeout(() => {
        j.escrever('\x1b'); // fecha o painel; os MCPs seguem ligando
        setTimeout(() => {
          if (j.viva && caixaDeEntrada(j.tela.texto(40)) === null) j.escrever('\x1b'); // o painel ainda aberto
          setTimeout(() => { if (j.viva) apagar(); fim(); }, 800);
        }, 1200);
      }, 4000);
    }, 800);
    return true;
  }

  /**
   * Agente com ganchos (Claude): o UserPromptSubmit confirma que a mensagem entrou. Sem ele em CONFIRMAR ms, olha a
   * tela: trabalhando = entrou (o gancho é que não veio); texto parado na caixa = o Enter não pegou, manda de novo;
   * caixa vazia = a colagem se perdeu, volta para a frente da fila (até 2 vezes; depois avisa a pessoa).
   */
  conferirEntrega(id, j) {
    const g = j.aguardando;
    if (!g || !j.viva || Date.now() - g.em < CONFIRMAR) return;
    const tela = j.tela.texto(16);
    if (TRABALHANDO.test(tela.split('\n').slice(-8).join('\n'))) { j.aguardando = null; return; }
    // só a caixa de entrada (as últimas linhas): o histórico acima repete o que já foi enviado
    const caixa = tela.split('\n').slice(-6).join(' ').replace(/\s+/g, ' ');
    const inicio = g.texto.replace(/\s+/g, ' ').trim().slice(0, 28);
    const naCaixa = /\[Pasted text/i.test(caixa) || (inicio && caixa.includes(inicio));
    if (naCaixa && !g.enterDeNovo) { j.escrever('\r'); g.enterDeNovo = true; g.em = Date.now(); return; }
    j.aguardando = null;
    // um comando local (/clear...) não dispara o UserPromptSubmit nem põe o agente a trabalhar: caixa vazia = entrou.
    // Colar de novo repetiria o comando (três /clear seguidos apagam a conversa nova)
    if (g.comando && !naCaixa) { this.mudarEstado(id, j, 'esperando você', 'entrega'); return; }
    // depois do Enter de novo, caixa vazia = entrou (os ganchos é que não vieram): nunca cola outra vez, para não duplicar
    if (g.enterDeNovo && !naCaixa) { this.mudarEstado(id, j, 'esperando você', 'entrega'); return; } // não trava a caixa em "pensando"
    const nome = this.cerebro.sessao(id)?.nome || 'o agente';
    if (naCaixa || g.tentativas >= 2) {
      this.mudarEstado(id, j, 'esperando você', 'entrega');
      this.avisar({ tipo: 'aviso', texto: `A mensagem para ${nome} não entrou no terminal dele. Confira a janela e mande de novo, se precisar.` });
      return;
    }
    require('./config').registrar(`${nome}: a colagem não entrou (sem UserPromptSubmit e caixa vazia); entrego de novo (tentativa ${g.tentativas + 2})`);
    j.caixa.unshift([g.n, g.de, g.texto, g.tentativas + 1, g.comando]);
    this.mudarEstado(id, j, 'esperando você', 'entrega');
    this.tentarEntregar(j, 1500);
  }

  colar(j) {
    if (!j.viva || !j.caixa.length || !LIVRE.has(j.estado)) { j.entregando = false; return; }
    if (j.limparCaixa) {
      // o pedido interrompido voltou para a caixa do Claude: colar agora grudaria a mensagem nova nele. Ctrl+C
      // limpa a caixa; um só, e só se o que está nela for esse pedido (o texto visto na parada, o começo da
      // última mensagem colada ou a etiqueta de colagem) — com a caixa vazia, dois Ctrl+C fecham o Claude
      j.limparCaixa = false;
      const agora = caixaDeEntrada(j.tela.texto(40));
      if (agora && (/^\[Pasted text #\d+/i.test(agora) || comecoDe(agora, j.restoNaCaixa) || comecoDe(agora, j.ultimaColada))) {
        j.escrever('\x03');
        setTimeout(() => this.colar(j), 700);
        return;
      }
    }
    const [n, de, naFila, tentativas = 0, comando = false] = j.caixa.shift();
    const texto = tentativas || comando ? naFila : naFila + this.avisoDeCerebro(j.id); // na recolocação o aviso já está no texto
    j.escrever(COLAR_INICIO + texto.replace(/\r\n/g, '\n') + COLAR_FIM);
    j.ultimaColada = texto;
    j.turnoDireto = false; // o turno que começa é de uma mensagem do Engram, não de algo digitado direto no terminal
    j.estado = 'pensando'; // até o gancho confirmar, ninguém mais cola por cima
    j.teveTurno = true;
    const a = this.provedores.adaptador(j.provedor) || {};
    // o Codex no Windows trata um Enter colado logo depois do texto como parte da colagem (vira quebra de linha)
    const espera = a.enterDepois || 400;
    j.ocupadoAte = Date.now() + espera + 5000;
    setTimeout(() => {
      if (!j.viva) { j.entregando = false; return; }
      j.escrever('\r');
      j.entregando = false;
      this.cerebro.mensagemEntregue(n);
      try { this.tarefas?.chegou(n); this.tarefas?.colegaMudou(j.id); } catch { /* o quadro nunca atrapalha a entrega */ }
      this.cerebro.sessaoEstado(j.id, 'pensando');
      this.avisar({ tipo: 'mensagem', fase: 'entregue', de, para: j.id, n });
      if (a.ganchos) j.aguardando = { n, de, texto, em: Date.now(), tentativas, comando };
      if (a.ocupado && !a.ganchos) {
        // se não começou a trabalhar, o Enter não pegou: manda de novo (numa caixa vazia, Enter não faz nada)
        setTimeout(() => {
          if (j.viva && !a.ocupado.test(j.tela.texto(14))) j.escrever('\r');
        }, 2500);
      }
    }, espera);
  }

  // ---------------------------------------------------------------- eventos dos ganchos

  evento(dados) {
    const id = String(dados.sessao || '');
    const j = this.ativas.get(id);
    if (!j) return;
    const evento = String(dados.evento || '');
    // o statusLine do Claude Code: só os limites do plano (o widget); não é um evento do turno
    if (evento === 'StatusLine') { try { this.usoPlano?.claude(dados.limites); } catch { /* o widget nunca atrapalha */ } return null; }
    if (dados.externo) this.registrarExterno(id, dados.externo);
    if (evento === 'Stop') { j.teveTurno = true; j.ocupadoAte = 0; j.retomada = null; } // o 1º turno passou: o menu de retomar já não vem
    else if (['UserPromptSubmit', 'PreToolUse', 'PostToolUse'].includes(evento)) j.ocupadoAte = Date.now() + 30_000;
    j.ganchoEm = Date.now();
    // o UserPromptSubmit do pedido interrompido pode chegar depois do Esc: não apaga a interrupção (ela vence
    // sozinha, e o colar só limpa a caixa se o texto nela for o do pedido interrompido)
    if (evento === 'SessionStart') { j.interrompidoEm = 0; j.paradaEm = 0; j.limparCaixa = false; }
    const ferramenta = dados.ferramenta || null;
    const entrada = dados.entrada && typeof dados.entrada === 'object' ? dados.entrada : {};
    // arquivo com segredo que a pessoa preencheu (pedir_segredo): o gancho do Claude Code barra a ferramenta
    let negar = null;
    if (evento === 'PreToolUse') try { negar = this.segredos?.bloqueio(ferramenta, entrada, j.pasta) || null; } catch { /* nunca trava o agente */ }
    let estado = ESTADO_POR_EVENTO[evento] || null;
    if (evento === 'Notification' && !pedePermissao(dados)) {
      // "parado há um tempo": o agente espera entrada; não trava a caixa e ainda destrava entrega
      estado = j.estado === 'precisa de você' ? null : 'esperando você';
    }
    if (estado) { j.estado = estado; this.cerebro.sessaoEstado(id, estado); }
    if (evento === 'SessionStart' || evento === 'UserPromptSubmit') j.pergunta = null;
    // pedido sem colagem do Engram esperando confirmação: a pessoa digitou direto no terminal (o turno é dela). O gancho
    // atrasado do pedido que acabou de ser interrompido não conta.
    if (evento === 'UserPromptSubmit') j.turnoDireto = !j.aguardando && !j.entregando && Date.now() - Math.max(j.interrompidoEm || 0, j.paradaEm || 0) > 10_000;
    else if (evento === 'Stop' || evento === 'SessionStart') j.turnoDireto = false;
    if (evento === 'UserPromptSubmit' || evento === 'Stop') j.aguardando = null; // a mensagem entrou
    if (evento === 'SessionStart') j.prontaEm = Date.now();
    j.aposResposta = 0; // chegou um gancho: o estado volta a vir deles
    let semPergunta; // undefined = a tela não mexe na pergunta que está mostrando
    if (estado === 'precisa de você') {
      // começa um pedido: o vigia lê a pergunta e as opções da tela (olharPergunta)
      if (!j.pergunta) { j.perguntaLida = false; j.telaPrecisa = undefined; j.semPerguntaDesde = 0; j.perguntaAssinatura = null; }
    } else if (estado && j.pergunta?.tipo === 'terminal') {
      j.pergunta = null; j.perguntaAssinatura = null; semPergunta = null; // o agente seguiu: a pergunta sai da Conversa
    }
    const resumo = negar ? `barrado: mexer num arquivo com segredos (${ferramenta})` : resumoEvento(evento, ferramenta, entrada, String(dados.mensagem || ''));
    if (['UserPromptSubmit', 'PreToolUse', 'Stop', 'Notification', 'SessionStart'].includes(evento)) this.cerebro.registrarEvento(id, evento, ferramenta, resumo);
    const toques = evento === 'PostToolUse' ? this.registrarToques(id, this.toques(ferramenta, entrada, j.pasta)) : [];
    this.avisar({ tipo: 'evento', sessao_id: id, evento, estado, ferramenta, resumo, toques: toques.map(([d, t]) => ({ destino: d, tipo: t })), ...(semPergunta === null ? { pergunta: null } : {}) });
    try { this.aoEvento?.(id, evento, ferramenta, entrada); } catch { /* quem acompanha não atrapalha o agente */ }
    if (evento === 'SessionStart') this.tentarEntregar(j, 2000); // a tela do agente ainda está montando
    else if (evento === 'Stop' || evento === 'Notification') this.tentarEntregar(j, 600);
    return negar ? { negar } : null;
  }

  /**
   * O que a ferramenta tocou: notas do cérebro e servidores MCP. `base`: a pasta em que o agente roda, para os
   * caminhos relativos dos comandos de terminal.
   */
  toques(ferramenta, entrada, base = '') {
    if (!ferramenta) return [];
    const saida = [];
    if (this.fonte.tipo === 'pasta') {
      if (['Read', 'Write', 'Edit', 'MultiEdit', 'read_file', 'write_file', 'edit_file'].includes(ferramenta)) {
        const n = this.nota(entrada.file_path);
        if (n) saida.push([n[0], (ferramenta === 'Read' || ferramenta === 'read_file') ? 'leu' : 'gravou', n[1]]);
      } else if (ferramenta === 'Grep' && entrada.path) {
        const n = this.nota(entrada.path);
        if (n) saida.push([n[0], 'leu', n[1]]);
      } else if (['Bash', 'PowerShell', 'run_command'].includes(ferramenta) && entrada.command) {
        // o agente abriu ou gravou a nota por comando (Get-Content, cat, Set-Content, redirecionamento...)
        saida.push(...this.notasCitadas(notasDoComando(entrada.command, [base])));
      }
    }
    const m = /^mcp__([^_]+(?:[-_][^_]+)*?)__(.+)$/.exec(ferramenta);
    if (m && !mesmoServidor(m[1], 'engram')) {
      const [, servidor, nomeF] = m;
      if (this.fonte.tipo === 'remoto' && mesmoServidor(servidor, this.fonte.servidor) && /^arquivos_(ler|gravar|editar)$/.test(nomeF)) {
        const n = this.nota(entrada.caminho);
        if (n) saida.push([n[0], nomeF === 'arquivos_ler' ? 'leu' : 'gravou', n[1]]);
      } else if (!/^arquivos_/.test(nomeF)) {
        saida.push([servidor, 'consultou', null]);
      }
    }
    return saida;
  }

  /** [id, caminho relativo] da nota, ou null se o caminho é de fora do cérebro. */
  nota(caminho) {
    const rel = this.fonte.relativo(caminho);
    return rel ? [idDoCaminho(rel), rel] : null;
  }

  /** Dos .md citados num comando, os que são notas do cérebro: [id, 'leu' | 'gravou', rel]. */
  notasCitadas(candidatos) {
    const saida = [];
    for (const c of candidatos) {
      const abs = resolver(c, p => { try { return fs.statSync(p).isFile(); } catch { return false; } });
      const n = abs && this.nota(abs);
      if (n) saida.push([n[0], c.tipo, n[1]]);
    }
    return saida;
  }

  /** Registra os toques (sem repetir no mesmo lote), sincroniza as notas gravadas e devolve a lista. */
  registrarToques(id, toques) {
    const vistos = new Set();
    const lista = toques.filter(([d, t]) => !vistos.has(`${d}|${t}`) && vistos.add(`${d}|${t}`));
    for (const [destino, tipo, rel] of lista) {
      this.cerebro.registrarToque(id, destino, tipo);
      if (tipo === 'gravou' && rel) this.cerebro.sincronizarArquivo(rel).then(erro => this.avisar({ tipo: 'cerebro', mudou: rel, erro })).catch(() => {});
    }
    return lista;
  }

  /**
   * Agentes sem ganchos (Codex): as notas e os MCPs que as ferramentas tocaram, lidos da conversa que o CLI grava.
   * Conta quando a ferramenta termina (a nota gravada já está no disco). Conversa nova é lida desde o começo;
   * a retomada, só do ponto em que o Engram a encontrou.
   */
  lerFerramentas(id, j) {
    if (j.provedor !== 'codex' || !j.conversa || j.conversa.endsWith('.zst')) return; // a compactada não muda
    if (j.conversaLida === undefined) {
      let tam = 0;
      try { tam = fs.statSync(j.conversa).size; } catch { /* ainda não existe */ }
      j.conversaLida = j.conversaNova ? 0 : tam;
      j.chamadasAbertas = new Map();
    }
    const { itens, ate } = conversaCodex.chamadas(j.conversa, j.conversaLida);
    j.conversaLida = ate;
    const toques = [];
    for (const it of itens) {
      if (it.tipo === 'chamada') {
        j.ultimaAcao = { o_que: resumoCodex(it), quando: Date.now() }; // para o equipe ("última ação")
        try { this.pensamentoCodex(id, j, it); } catch { /* patch estranho: sem bolha */ }
        if (it.id) j.chamadasAbertas.set(it.id, it);
        else toques.push(...this.toquesCodex(it, j));
      } else if (it.tipo === 'fim' && j.chamadasAbertas.has(it.ref)) {
        toques.push(...this.toquesCodex(j.chamadasAbertas.get(it.ref), j));
        j.chamadasAbertas.delete(it.ref);
      }
    }
    if (j.chamadasAbertas.size > 100) j.chamadasAbertas = new Map([...j.chamadasAbertas].slice(-20)); // chamada que nunca terminou
    if (!toques.length) return;
    const lista = this.registrarToques(id, toques);
    this.avisar({ tipo: 'evento', sessao_id: id, evento: 'Ferramenta', estado: null, ferramenta: null, resumo: null, toques: lista.map(([d, t]) => ({ destino: d, tipo: t })) });
  }

  /** A bolha do palco no Codex: o que o apply_patch vai escrever, lido da conversa (o Codex não tem ganchos). */
  pensamentoCodex(id, j, chamada) {
    if (this.cfg.pensamento_no_palco === false || !/\*\*\* (Add|Update|Delete) File:/.test(chamada.texto)) return;
    const base = j.pasta || this.cfg.pasta_trabalho || '';
    const corta = l => (l.length > 160 ? `${l.slice(0, 160)}…` : l);
    for (const t of trechosDoPatch(chamada.escapado ? desescapar(chamada.texto) : chamada.texto)) {
      const r = path.relative(base, path.resolve(base, t.arquivo));
      const rel = r && !r.startsWith('..') && !path.isAbsolute(r) ? r.split(path.sep).join('/') : t.arquivo;
      this.avisar({ tipo: 'pensamento', sessao: id, fase: 'escreveu', rel, linha: null, contexto: [], novas: t.novas.slice(0, 60).map(corta), mais: t.novas.length, menos: t.menos, cortado: t.novas.length > 60 });
    }
  }

  toquesCodex(chamada, j) {
    const { arquivos, mcps } = analisarCodex({ nome: chamada.nome, texto: chamada.texto, escapado: chamada.escapado, base: chamada.base || j.pasta });
    const saida = this.fonte.tipo === 'pasta' ? this.notasCitadas(arquivos) : [];
    // MCP: "mcp__servidor__ferramenta" ou, no Codex novo, "servidor__ferramenta" de um servidor conhecido
    const conhecidos = ['engram', this.fonte.servidor, ...(this.mcps?.estado.servidores || []).map(s => s.id)].filter(Boolean);
    for (const m of mcps) {
      let nome = m.ferramenta;
      if (!nome.startsWith('mcp__')) {
        const servidor = nome.slice(0, nome.indexOf('__'));
        if (!conhecidos.some(s => mesmoServidor(s, servidor))) continue; // web__run, image_gen__...: do próprio Codex
        nome = `mcp__${nome}`;
      }
      saida.push(...this.toques(nome, m.entrada));
    }
    return saida;
  }
}

/** O Codex troca "-" por "_" no nome do servidor MCP: "meu-servidor" e "meu_servidor" são o mesmo. */
function mesmoServidor(a, b) {
  const n = s => String(s || '').toLowerCase().replace(/-/g, '_');
  return n(a) === n(b);
}

function pedePermissao(d) {
  const tipo = String(d.tipo_aviso || '').toLowerCase();
  if (tipo) return tipo.includes('permission');
  const t = String(d.mensagem || '').toLowerCase();
  return t.includes('permission') || t.includes('permissão') || t.includes('approve');
}

// ---------------------------------------------------------------- geometria do palco (x, y = canto de cima à esquerda)

/** Os dois retângulos se encostam (com `folga` de distância mínima)? */
function toca(a, b, folga = 0) {
  return a.x < b.x + b.w + folga && b.x < a.x + a.w + folga && a.y < b.y + b.h + folga && b.y < a.y + a.h + folga;
}
function centro(r) { return { x: r.x + r.w / 2, y: r.y + r.h / 2 }; }

// ---------------------------------------------------------------- número e hora no cabeçalho das mensagens

function numeroDe(meta) { return meta?.n ? ` nº ${meta.n}` : ''; }
/** " · enviada às 17:42" (de hoje) ou " · enviada em 08/12 às 23:50"; `quando` é a hora local do banco (2026-12-09T17:42:05). */
function enviadaEm(meta) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(String(meta?.quando || ''));
  if (!m) return '';
  const hoje = new Date(), p = n => String(n).padStart(2, '0');
  const mesmoDia = Number(m[1]) === hoje.getFullYear() && Number(m[2]) === hoje.getMonth() + 1 && Number(m[3]) === hoje.getDate();
  return ` · enviada ${mesmoDia ? '' : `em ${m[3]}/${m[2]}${Number(m[1]) === hoje.getFullYear() ? '' : `/${m[1]}`} `}às ${m[4]}:${m[5]}`;
}
function caixaDe(rs) {
  const x = Math.min(...rs.map(r => r.x)), y = Math.min(...rs.map(r => r.y));
  return { x, y, w: Math.max(...rs.map(r => r.x + r.w)) - x, h: Math.max(...rs.map(r => r.y + r.h)) - y };
}

/**
 * O lugar livre mais perto da âncora para um retângulo w × h: primeiro os `preferidos`, depois em anéis cada vez
 * maiores em volta da âncora (o centro do retângulo procurado), sem encostar em nenhum ocupado. Devolve [x, y].
 */
function acharLugar(w, h, ancora, ocupados, { folga = 60, preferidos = [], passo = 40, aneis = 150 } = {}) {
  const livre = (x, y) => !ocupados.some(o => toca({ x, y, w, h }, o, folga));
  for (const [x, y] of preferidos) if (livre(x, y)) return [Math.round(x), Math.round(y)];
  const x0 = ancora.x - w / 2, y0 = ancora.y - h / 2;
  if (livre(x0, y0)) return [Math.round(x0), Math.round(y0)];
  for (let anel = 1; anel <= aneis; anel++) {
    const pontos = [];
    for (let i = -anel; i <= anel; i++) {
      pontos.push([i, -anel], [i, anel]);
      if (Math.abs(i) < anel) pontos.push([-anel, i], [anel, i]);
    }
    // o palco é mais largo que alto: um passo para o lado custa menos que um para cima ou para baixo
    pontos.sort((a, b) => Math.hypot(a[0], a[1] * 1.5) - Math.hypot(b[0], b[1] * 1.5));
    for (const [i, k] of pontos) {
      const x = x0 + i * passo, y = y0 + k * passo;
      if (livre(x, y)) return [Math.round(x), Math.round(y)];
    }
  }
  // nada livre num raio de 6000 px: embaixo de tudo
  return [Math.round(x0), Math.round(Math.max(y0, ...ocupados.map(o => o.y + o.h)) + folga * 2)];
}

/** O caminho de verdade (segue atalhos e links, nome longo do Windows); sem acesso, o caminho resolvido. */
function real(p) {
  try { return fs.realpathSync.native(path.resolve(String(p))); } catch { return path.resolve(String(p)); }
}

// o que o Engram acrescenta no fim de uma mensagem (anexos, nota do setor): o "assunto" para antes disso
const FIM_DO_ENGRAM = /\n\n\[Arquivos que |\n\n\((?:Mensagem para o setor |[^\n()]{1,60} quis mandar isto ao setor )/;

/**
 * Esconde o que parece segredo num comando antes de mostrar a outro agente (a última ação no equipe): valor
 * depois de token=, senha=, Authorization:, Bearer, --password..., e sequências longas que parecem chave.
 */
function mascarar(texto) {
  return String(texto || '')
    // Authorization: Bearer xxx / Basic xxx (o esquema fica, o valor sai)
    .replace(/((?:proxy-)?authorization["']?\s*[:=]\s*["']?(?:bearer|basic|token|digest)?\s*)[^\s"']+/gi, '$1•••')
    .replace(/(\b(?:bearer|basic)\s+)(?!•)[^\s"']+/gi, '$1•••')
    .replace(/((?:token|access[_-]?token|api[_-]?key|apikey|secret|senha|password|passwd|pwd|chave)["']?\s*(?:[:=]|\s)\s*["']?)[^\s"'&;,]+/gi, '$1•••')
    .replace(/(--(?:password|senha|token|key|api-key)(?:=|\s+))[^\s"']+/gi, '$1•••')
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/[^\s:@/]+:)[^\s@/]+@/gi, '$1•••@') // https://usuario:senha@servidor
    .replace(/((?:\s-u|--user)(?:=|\s+)["']?[^\s:"']+:)[^\s"']+/gi, '$1•••') // curl -u usuario:senha
    .replace(/(\s-p)(?=[^\s-])\S+/g, '$1•••') // mysql -pSEGREDO (com espaço, como em mkdir -p, não é senha)
    .replace(/[A-Za-z0-9_-]{32,}/g, '•••'); // sequência longa sem separador: chave, token (caminhos têm barras e ficam)
}

/** "40 s", "12 min", "2 h 5 min", "3 dias". */
function haQuanto(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  const min = Math.floor(s / 60);
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  if (h < 24) return min % 60 ? `${h} h ${min % 60} min` : `${h} h`;
  const d = Math.floor(h / 24);
  return d === 1 ? '1 dia' : `${d} dias`;
}

/** "01:40" (hoje) ou "08/12 23:40" (outro dia): a hora local de um instante (ms). */
function horaCurta(ms) {
  const d = new Date(ms), dois = n => String(n).padStart(2, '0');
  const hora = `${dois(d.getHours())}:${dois(d.getMinutes())}`;
  return d.toDateString() === new Date().toDateString() ? hora : `${dois(d.getDate())}/${dois(d.getMonth() + 1)} ${hora}`;
}

/** Quando começou a pergunta em que a janela está parada: a entrada no estado ou a troca de pergunta, a mais nova. */
function inicioDaPergunta(j) {
  return Math.max(j.estadoDesde || 0, j.perguntaDesde || 0) || Date.now();
}

/** O começo de uma mensagem, numa linha só (o "assunto" que o equipe mostra). */
function assunto(texto, max = 160) {
  const t = String(texto || '').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

/** O caminho que a pergunta "Adding a new directory:" mostra (o terminal pode quebrá-lo em mais de uma linha). */
function pastaDoPedido(tela) {
  const m = /Adding a new directory:\s*([\s\S]*?)\s*This session hasn/i.exec(String(tela || ''));
  return m ? m[1].split('\n').map(l => l.trim()).join('') : null;
}

/**
 * O texto da caixa de entrada do Claude é o começo de `ref`? (compara sem as quebras e os recuos que o terminal
 * põe; a caixa pode mostrar só o começo de um texto longo)
 */
function comecoDe(caixa, ref) {
  const n = t => String(t || '').replace(/\s+/g, ' ').trim();
  const c = n(caixa).slice(0, 80);
  return c.length >= 4 && n(ref).startsWith(c);
}

/** Caminho para comparar: sem espaço de quebra, com \, sem barra no fim, minúsculo e com ~ trocado pela pasta do usuário. */
function normalPasta(p) {
  let s = String(p || '').replace(/^~(?=[\\/]|$)/, require('node:os').homedir());
  s = s.replace(/\s+/g, '').replace(/\//g, '\\').replace(/\\+$/, '');
  return s.toLowerCase();
}

/** Número de palco válido (1 a PALCOS) ou null. */
function palcoValido(n) {
  const v = Number(n);
  return n != null && n !== '' && Number.isInteger(v) && v >= 1 && v <= PALCOS ? v : null;
}

function posicaoValida(p) {
  const num = (v, padrao, a, b) => (Number.isFinite(Number(v)) ? Math.max(a, Math.min(Number(v), b)) : padrao);
  return [num(p.x, 0, -1e6, 1e6), num(p.y, 0, -1e6, 1e6), num(p.w, TAMANHO_PADRAO[0], 360, 2400), num(p.h, TAMANHO_PADRAO[1], 240, 1600)];
}

/** A ferramenta que o Codex chamou, numa linha: o arquivo do apply_patch ou o comando. */
function resumoCodex(chamada) {
  const texto = String(chamada.texto || '');
  const patch = /\*\*\* (?:Add|Update|Delete) File: ([^\n\\]+)/.exec(texto);
  if (patch) return `apply_patch ${patch[1].trim()}`;
  return `${chamada.nome || 'ferramenta'} ${texto.replace(/\\n/g, ' ')}`.replace(/\s+/g, ' ').trim().slice(0, 200);
}

function resumoEvento(evento, ferramenta, e, mensagem) {
  if (evento === 'Notification') return mensagem.slice(0, 200);
  if (!ferramenta) return '';
  const nome = ferramenta.replace(/^mcp__[^_]+(?:[-_][^_]+)*?__/, '');
  const alvo = ['para', 'nome', 'caminho', 'pasta', 'sistema', 'id', 'tabela', 'file_path', 'pattern', 'description', 'command'].map(k => e[k]).find(Boolean) || '';
  return `${nome} ${alvo}`.trim().slice(0, 200);
}

module.exports = { Janelas, FERRAMENTAS_TIME, posicaoValida, palcoValido, acharLugar, caixaDe, mascarar, MotorErro, VARIAVEIS_FORA };
