// Cenas: o desenho de um time guardado para recriar com um clique (aqui, num outro palco ou no computador de outra
// pessoa, por um arquivo .json). Uma cena guarda só o desenho: os agentes (nome, papel, agente/CLI e modelo), as
// ligações e quem revisa quem, os setores, as posições e, se a pessoa quiser, as automações e os post-its.
// NUNCA entra numa cena: conversa, id de sessão, pasta, arquivo, token, chave, MCP ou qualquer coisa do cofre.
//
// Cada agente pode levar um prompt inicial (opcional): a primeira mensagem que ele recebe ao nascer, em nome da pessoa.
// As "cenas prontas" (templates de fábrica: Site, Dados e relatórios, App, Conteúdo, Loja, Landing de vendas e
// Atendimento) vêm com o Engram. São só estrutura: nenhuma liga a serviço de fora (loja, WhatsApp, e-mail) nem leva
// segredo. Elas não podem ser removidas e
// abrem arrumadas como na 166 (cartões em fileira dentro do setor, sem um cobrir o outro).
//
// Recriar: num palco que já tem gente, a cena abre num lugar livre ao lado do que está lá (ninguém é fechado). Num
// palco vazio (nenhum agente, setor, automação ou post-it), ela abre como foi salva. Se a cena tem maestro e o palco
// já tem um maestro aberto, não abre outro: as ligações do maestro da cena vão para o maestro de agora.

const crypto = require('node:crypto');
const { agora, PALCOS } = require('./banco');
const { acharLugar, caixaDe } = require('./janelas');

const ESQUEMA = 'CREATE TABLE IF NOT EXISTS cenas (id TEXT PRIMARY KEY, nome TEXT NOT NULL, criada TEXT NOT NULL, dados TEXT NOT NULL)';
const MAX_JSON = 2_000_000;
const VERSAO = 1;
const LIMITES = { cartoes: 64, ligacoes: 400, setores: 40, automacoes: 40, postits: 80 };
const ETIQUETA_SETOR = 70;
const CORES = /^#[0-9a-f]{6}$/i;
const pausa = ms => new Promise(r => setTimeout(r, ms));
const PESSOA = 'pessoa';
const MAX_PROMPT = 4000;
/**
 * O prompt inicial vai ao terminal como mensagem da pessoa, sem cabeçalho. Se começasse com "/", seria digitado como
 * comando do CLI (/clear, /mcp…); com "!", o Claude Code, o Codex e o OpenCode rodam no shell, sem pedir permissão.
 * Um prefixo tira os dois casos (o texto salvo na cena não muda).
 */
const promptSeguro = p => (/^\s*[/!]/.test(p) ? `Prompt inicial: ${p.trim()}` : p);

// ---------------------------------------------------------------- cenas prontas (templates de fábrica)

// a mesma geometria da 166 (janelas.lugarNoSetor): cartão 700x470, folga de 60 dentro do setor, 60 entre cartões
const CARTAO = { w: 700, h: 470 }, FOLGA = 60, VAO = 60;
const ESPERA = 'Por enquanto, responda só "pronto" e espere a primeira tarefa.';

/**
 * Monta uma cena pronta: o maestro à esquerda e o time numa fileira dentro de um setor. Ligação com revisor (o 3º item)
 * só em quem apenas ENTREGA: tudo o que um agente com revisor manda vai ao revisor (janelas.entregarA), então quem
 * distribui trabalho ou passa adiante a um colega não pode ter revisor automático.
 */
function pronta({ id, nome, setor, cor, instrucao, maestro, time, ligacoes }) {
  const cartoes = [{ ref: 'm', nome: 'maestro', papel: 'maestro', provedor: 'claude', modelo: '', x: 0, y: FOLGA, ...CARTAO, prompt: maestro }];
  const sx = CARTAO.w + 200;
  time.forEach((a, i) => cartoes.push({ ref: a.ref, nome: a.nome, papel: a.papel, provedor: 'claude', modelo: '', x: sx + FOLGA + i * (CARTAO.w + VAO), y: FOLGA, ...CARTAO, prompt: a.prompt }));
  const setores = [{ nome: setor, cor, instrucao, x: sx, y: 0, w: FOLGA * 2 + time.length * CARTAO.w + (time.length - 1) * VAO, h: FOLGA * 2 + CARTAO.h }];
  return { id, dados: { nome, cartoes, ligacoes: ligacoes.map(([a, b, revisa = null]) => ({ a, b, revisa })), setores, automacoes: [], postits: [] } };
}

const PRONTAS = [
  pronta({
    id: 'pronta-site', nome: 'Site', setor: 'Site', cor: '#38d6f5',
    instrucao: 'Time de site. O dev faz; as entregas dele passam pelo revisor-dev, que procura bug, falha de segurança e código desnecessário e aprova ou devolve; o aprovado vai ao testador, que testa no navegador e devolve ao maestro o veredito (ou os bugs ao dev). Nada de segredo em código nem no chat.',
    maestro: `Você coordena um time de site: dev, revisor-dev e testador, no setor Site. Quando a pessoa pedir algo, divida o trabalho e passe ao dev. ${ESPERA}`,
    time: [
      { ref: 'dev', nome: 'dev', papel: 'livre', prompt: `Você é o dev do time de site: escreve o código (HTML, CSS, JavaScript e o que o projeto usar). ${ESPERA}` },
      { ref: 'rev', nome: 'revisor-dev', papel: 'revisor', prompt: `Você é o revisor-dev: revisa as entregas do dev antes de seguirem. Aprovado vai ao testador; com problema, volta ao dev. ${ESPERA}` },
      { ref: 'tst', nome: 'testador', papel: 'revisor', prompt: `Você é o testador: testa no navegador o que o revisor-dev aprovou e devolve ao maestro, com os passos e as provas. ${ESPERA}` },
    ],
    ligacoes: [['m', 'dev'], ['dev', 'rev', 'rev'], ['rev', 'm'], ['rev', 'tst'], ['tst', 'm'], ['tst', 'dev']],
  }),
  pronta({
    id: 'pronta-dados', nome: 'Dados e relatórios', setor: 'Dados', cor: '#4ade9f',
    instrucao: 'Time de planilhas, relatórios e análise de dados. O analista monta a planilha, a consulta, a análise ou o relatório; as entregas dele passam pelo revisor, que confere as contas, as fórmulas, as fontes e se as conclusões batem com os números antes de irem ao maestro.',
    maestro: `Você coordena um time de dados: analista e revisor, no setor Dados. Planilhas, relatórios e análises: quando a pessoa pedir algo, passe ao analista. ${ESPERA}`,
    time: [
      { ref: 'ana', nome: 'analista', papel: 'livre', prompt: `Você é o analista: monta planilhas, consultas, análises e relatórios, e diz de onde vem cada número. ${ESPERA}` },
      { ref: 'rev', nome: 'revisor', papel: 'revisor', prompt: `Você é o revisor do time de dados: confere contas, fórmulas, fontes e conclusões das entregas do analista. ${ESPERA}` },
    ],
    ligacoes: [['m', 'ana'], ['ana', 'rev', 'rev'], ['rev', 'm']],
  }),
  pronta({
    id: 'pronta-app', nome: 'App', setor: 'App', cor: '#8b7bff',
    instrucao: 'Time de app. O dev-1 lidera, divide o trabalho com o dev-2 e é quem fala com o maestro. As entregas do dev-2 passam pelo revisor-dev (o Engram leva), e o dev-1 manda as dele ao revisor-dev antes de seguir; o revisor aprova ou devolve; o aprovado vai ao testador, que testa e devolve ao dev-1. Cada tarefa numa branch própria; nada de push, merge ou release sem a pessoa. Nada de segredo em código nem no chat.',
    maestro: `Você coordena um time de app: dev-1 (líder), dev-2, revisor-dev e testador, no setor App. Passe o trabalho ao dev-1. ${ESPERA}`,
    time: [
      { ref: 'd1', nome: 'dev-1', papel: 'livre', prompt: `Você é o dev-1, líder do time de app: divide o trabalho com o dev-2 e devolve ao maestro. ${ESPERA}` },
      { ref: 'd2', nome: 'dev-2', papel: 'livre', prompt: `Você é o dev-2 do time de app: faz o que o dev-1 passar. ${ESPERA}` },
      { ref: 'rev', nome: 'revisor-dev', papel: 'revisor', prompt: `Você é o revisor-dev: revisa as entregas do dev-1 e do dev-2. Aprovado vai ao testador; com problema, volta a quem fez. ${ESPERA}` },
      { ref: 'tst', nome: 'testador', papel: 'revisor', prompt: `Você é o testador do time de app: testa o que o revisor-dev aprovou e devolve ao dev-1, com os passos e as provas. ${ESPERA}` },
    ],
    ligacoes: [['m', 'd1'], ['d1', 'd2'], ['d1', 'rev'], ['d2', 'rev', 'rev'], ['rev', 'tst'], ['tst', 'd1']],
  }),
  pronta({
    id: 'pronta-conteudo', nome: 'Conteúdo', setor: 'Conteúdo', cor: '#e879f9',
    instrucao: 'Time de conteúdo. O estrategista define o tema, o público e o formato e passa ao redator (texto) e ao designer (imagem). As entregas dos dois passam pelo revisor, que confere o texto, a imagem e a coerência antes de voltarem ao estrategista, que devolve ao maestro.',
    maestro: `Você coordena um time de conteúdo: estrategista, redator, designer e revisor, no setor Conteúdo. Passe os pedidos ao estrategista. ${ESPERA}`,
    time: [
      { ref: 'est', nome: 'estrategista', papel: 'livre', prompt: `Você é o estrategista: define tema, público e formato de cada peça e divide entre o redator e o designer. ${ESPERA}` },
      { ref: 'red', nome: 'redator', papel: 'redator', prompt: `Você é o redator: escreve os textos que o estrategista pedir. ${ESPERA}` },
      { ref: 'des', nome: 'designer', papel: 'livre', prompt: `Você é o designer: faz as imagens e o visual das peças que o estrategista pedir. ${ESPERA}` },
      { ref: 'rev', nome: 'revisor', papel: 'revisor', prompt: `Você é o revisor do time de conteúdo: confere texto, imagem e coerência antes de voltar ao estrategista. ${ESPERA}` },
    ],
    ligacoes: [['m', 'est'], ['est', 'red'], ['est', 'des'], ['red', 'rev', 'rev'], ['des', 'rev', 'rev'], ['rev', 'est']],
  }),
  pronta({
    id: 'pronta-loja', nome: 'Loja virtual', setor: 'Loja', cor: '#ffc857',
    instrucao: 'Time de loja virtual. O maestro divide o pedido: o dev monta a loja (páginas, carrinho, catálogo); o designer faz o visual e as imagens; o redator escreve as descrições dos produtos e os textos da loja; o maestro leva a cada um o que os outros fizeram. As entregas dos três passam pelo revisor, que confere funcionamento, texto e visual antes de irem ao maestro. Nada de segredo em código nem no chat: pagamento, frete e contas de serviços de fora quem liga é a pessoa.',
    maestro: `Você coordena um time de loja virtual: dev, designer, redator e revisor, no setor Loja. Divida o pedido da pessoa entre os três e junte o resultado. ${ESPERA}`,
    time: [
      { ref: 'dev', nome: 'dev', papel: 'livre', prompt: `Você é o dev da loja: monta as páginas, o catálogo e o carrinho. Não liga a loja a pagamento ou serviço de fora sem a pessoa. ${ESPERA}` },
      { ref: 'des', nome: 'designer', papel: 'livre', prompt: `Você é o designer da loja: cuida do visual, da marca e das imagens dos produtos. ${ESPERA}` },
      { ref: 'red', nome: 'redator', papel: 'redator', prompt: `Você é o redator da loja: escreve as descrições dos produtos e os textos das páginas. ${ESPERA}` },
      { ref: 'rev', nome: 'revisor', papel: 'revisor', prompt: `Você é o revisor da loja: confere o que o dev, o designer e o redator entregam antes de ir ao maestro. ${ESPERA}` },
    ],
    ligacoes: [['m', 'dev'], ['m', 'des'], ['m', 'red'], ['dev', 'rev', 'rev'], ['des', 'rev', 'rev'], ['red', 'rev', 'rev'], ['rev', 'm']],
  }),
  pronta({
    id: 'pronta-landing', nome: 'Landing de vendas', setor: 'Landing', cor: '#ff9d6b',
    instrucao: 'Time de landing page de vendas. Nesta ordem, com o maestro levando o resultado de um ao outro: o redator escreve a oferta (título, benefícios, provas, chamada para a ação); o designer faz o visual; o dev monta a página. As entregas passam pelo revisor, que confere a clareza da oferta, o visual e se a página funciona no celular antes de irem ao maestro. Nada de promessa que o produto não cumpre.',
    maestro: `Você coordena um time de landing page de vendas: redator, designer, dev e revisor, no setor Landing. Comece pelo redator (a oferta) e leve o texto aprovado ao designer e ao dev. ${ESPERA}`,
    time: [
      { ref: 'red', nome: 'redator', papel: 'redator', prompt: `Você é o redator da landing: escreve a oferta, os benefícios e a chamada para a ação, sem prometer o que o produto não cumpre. ${ESPERA}` },
      { ref: 'des', nome: 'designer', papel: 'livre', prompt: `Você é o designer da landing: faz o visual da página a partir do texto que o maestro trouxer. ${ESPERA}` },
      { ref: 'dev', nome: 'dev', papel: 'livre', prompt: `Você é o dev da landing: monta a página (rápida e boa no celular) com o texto e o visual do time. ${ESPERA}` },
      { ref: 'rev', nome: 'revisor', papel: 'revisor', prompt: `Você é o revisor da landing: confere a oferta, o visual e a página antes de ir ao maestro. ${ESPERA}` },
    ],
    ligacoes: [['m', 'red'], ['m', 'des'], ['m', 'dev'], ['red', 'rev', 'rev'], ['des', 'rev', 'rev'], ['dev', 'rev', 'rev'], ['rev', 'm']],
  }),
  pronta({
    id: 'pronta-atendimento', nome: 'Atendimento', setor: 'Atendimento', cor: '#38d6f5',
    instrucao: 'Time de atendimento ao cliente. Ele escreve: respostas para a pessoa mandar e a base de conhecimento (perguntas frequentes, políticas, passo a passo). Não se conecta a WhatsApp, e-mail, chat nem a nenhum serviço de fora, e não fala com cliente: quem envia é a pessoa. O atendente escreve as respostas, e elas passam pelo revisor, que confere o tom, a correção e se a resposta bate com a base. O curador mantém a base, passa ao atendente o que ele precisa e mostra ao revisor e ao maestro o que mudou.',
    maestro: `Você coordena um time de atendimento ao cliente: atendente, curador da base e revisor, no setor Atendimento. O time só escreve respostas e a base de conhecimento; não fala com cliente nem se conecta a nada de fora. ${ESPERA}`,
    time: [
      { ref: 'ate', nome: 'atendente', papel: 'redator', prompt: `Você é o atendente: escreve respostas a clientes para a pessoa enviar, com base na base de conhecimento. Você não envia nada nem se conecta a WhatsApp, e-mail ou chat. ${ESPERA}` },
      { ref: 'cur', nome: 'curador', papel: 'livre', prompt: `Você é o curador da base de conhecimento do atendimento: mantém as perguntas frequentes, as políticas e os passo a passo, e avisa o que falta. ${ESPERA}` },
      { ref: 'rev', nome: 'revisor', papel: 'revisor', prompt: `Você é o revisor do atendimento: confere tom, correção e se cada resposta bate com a base antes de ir ao maestro. ${ESPERA}` },
    ],
    ligacoes: [['m', 'ate'], ['m', 'cur'], ['cur', 'ate'], ['ate', 'rev', 'rev'], ['cur', 'rev'], ['rev', 'm']],
  }),
];

const texto = (v, max) => String(v ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, max);
const umaLinha = (v, max) => texto(v, max).replace(/\s+/g, ' ');
const numero = (v, padrao, min = -1e6, max = 1e6) => (Number.isFinite(Number(v)) ? Math.max(min, Math.min(Number(v), max)) : padrao);

class Cenas {
  constructor({ db, cfg, janelas, automacoes, avisar }) {
    Object.assign(this, { db, cfg, janelas, automacoes, avisar });
    this.cerebro = janelas.cerebro;
    this.recriando = false;
    db.exec(ESQUEMA);
    // de onde a cena veio: 'propria' (salva aqui) ou 'importada' (um .json de outra pessoa; as instruções dela são de fora)
    if (!db.prepare("PRAGMA table_info('cenas')").all().some(c => c.name === 'origem')) db.exec("ALTER TABLE cenas ADD COLUMN origem TEXT NOT NULL DEFAULT 'propria'");
  }

  palcoValido(n) { const v = Number(n); return n != null && n !== '' && Number.isInteger(v) && v >= 1 && v <= PALCOS ? v : null; }

  // ---------------------------------------------------------------- o formato (salvo e importado passam pelo mesmo filtro)

  /**
   * Deixa a cena só com o que ela pode ter, nos tamanhos certos: o que vem de fora (um .json) pode trazer qualquer
   * coisa, e o que não está aqui é jogado fora. Lança erro se não for uma cena.
   */
  normalizar(c) {
    if (!c || typeof c !== 'object' || !Array.isArray(c.cartoes)) throw new Error('este arquivo não é uma cena do Engram');
    if (c.cartoes.length > LIMITES.cartoes) throw new Error(`a cena tem ${c.cartoes.length} agentes; o máximo é ${LIMITES.cartoes}`);
    const papeis = this.cfg.papeis || {};
    const temPapel = p => typeof p === 'string' && Object.hasOwn(papeis, p);
    const temProvedor = p => typeof p === 'string' && /^[a-z0-9-]{1,20}$/.test(p) && (!this.janelas.provedores?.adaptador || !!this.janelas.provedores.adaptador(p));
    const refs = new Set();
    const cartoes = c.cartoes.map((a, i) => {
      const ref = umaLinha(a?.ref, 12).replace(/[^a-z0-9]/gi, '') || `a${i + 1}`;
      if (refs.has(ref)) throw new Error('a cena tem dois agentes com a mesma referência');
      refs.add(ref);
      const provedor = temProvedor(a?.provedor) ? a.provedor : 'claude';
      let modelo = umaLinha(a?.modelo, 80);
      if (modelo && this.janelas.provedores?.modeloValido && !this.janelas.provedores.modeloValido(provedor, modelo)) modelo = '';
      const r = { ref, nome: umaLinha(a?.nome, 40).replace(/"/g, '') || `Agente ${i + 1}`, papel: temPapel(a?.papel) ? a.papel : 'livre', provedor, modelo };
      const prompt = texto(a?.prompt, MAX_PROMPT);
      if (prompt) r.prompt = prompt;
      if (a?.x !== undefined && a?.y !== undefined) Object.assign(r, { x: numero(a.x, 0), y: numero(a.y, 0), w: numero(a.w, 700, 320, 3000), h: numero(a.h, 470, 220, 2400) });
      return r;
    });
    const ligacoes = (Array.isArray(c.ligacoes) ? c.ligacoes : []).slice(0, LIMITES.ligacoes)
      .map(l => ({ a: String(l?.a ?? ''), b: String(l?.b ?? ''), revisa: l?.revisa ? String(l.revisa) : null }))
      .filter(l => refs.has(l.a) && refs.has(l.b) && l.a !== l.b)
      .map(l => ({ ...l, revisa: l.revisa === l.a || l.revisa === l.b ? l.revisa : null }));
    const setores = (Array.isArray(c.setores) ? c.setores : []).slice(0, LIMITES.setores).map(s => ({
      nome: umaLinha(s?.nome, 24) || 'Setor', cor: CORES.test(String(s?.cor || '')) ? s.cor : '#8b7bff', instrucao: texto(s?.instrucao, 2000),
      x: numero(s?.x, 0), y: numero(s?.y, 0), w: numero(s?.w, 900, 200, 20000), h: numero(s?.h, 600, 140, 20000),
    }));
    const automacoes = (Array.isArray(c.automacoes) ? c.automacoes : []).slice(0, LIMITES.automacoes).map(a => ({
      nome: umaLinha(a?.nome, 40) || 'Automação', instrucao: texto(a?.instrucao, 4000), alvo: refs.has(String(a?.alvo)) ? String(a.alvo) : null,
      dias: (Array.isArray(a?.dias) ? a.dias : [1, 2, 3, 4, 5]).map(Number).filter(d => Number.isInteger(d) && d >= 0 && d <= 6),
      hora: /^([01]\d|2[0-3]):[0-5]\d$/.test(String(a?.hora || '')) ? a.hora : '09:00', manual: !!a?.manual,
      perdida: a?.perdida === 'pular' ? 'pular' : 'rodar', aviso: a?.aviso !== false, nota_no_cerebro: !!a?.nota_no_cerebro,
      x: numero(a?.x, 0), y: numero(a?.y, 0),
    }));
    const postits = (Array.isArray(c.postits) ? c.postits : []).slice(0, LIMITES.postits).map(p => ({ texto: texto(p?.texto, 2000), x: numero(p?.x, 0), y: numero(p?.y, 0) }));
    return { versao: VERSAO, nome: umaLinha(c.nome, 40) || 'Cena', cartoes, ligacoes, setores, automacoes, postits };
  }

  /** As instruções que viram ordem para os agentes (setores e automações): a pessoa lê antes de recriar uma cena de fora. */
  instrucoes(d) {
    return [
      ...d.cartoes.filter(a => a.prompt).map(a => ({ tipo: 'agente', nome: a.nome, texto: a.prompt })),
      ...d.setores.filter(s => s.instrucao).map(s => ({ tipo: 'setor', nome: s.nome, texto: s.instrucao })),
      ...d.automacoes.filter(a => a.instrucao).map(a => ({ tipo: 'automacao', nome: a.nome, texto: a.instrucao, quando: a.manual ? 'só no botão' : `${a.dias.join(',')} às ${a.hora}` })),
    ];
  }

  resumo(d) {
    return { agentes: d.cartoes.length, prompts: d.cartoes.filter(a => a.prompt).length, ligacoes: d.ligacoes.length, setores: d.setores.length, automacoes: d.automacoes.length, postits: d.postits.length, maestro: d.cartoes.some(c => c.papel === 'maestro'), posicoes: d.cartoes.some(c => c.x !== undefined) };
  }

  // ---------------------------------------------------------------- lista, salvar, remover, exportar, importar

  /** As cenas prontas, já pelo filtro (um papel que a pessoa apagou de Ajustes vira "livre"). */
  prontas() {
    return PRONTAS.map(p => {
      const dados = this.normalizar(p.dados);
      return { id: p.id, nome: dados.nome, criada: null, origem: 'pronta', resumo: this.resumo(dados), instrucoes: this.instrucoes(dados), dados };
    });
  }

  lista() {
    return [...this.prontas(), ...this.listaSalvas()];
  }

  listaSalvas() {
    return this.db.prepare('SELECT id, nome, criada, dados, origem FROM cenas ORDER BY criada DESC').all().map(r => {
      const dados = JSON.parse(r.dados);
      return { id: r.id, nome: r.nome, criada: r.criada, origem: r.origem, resumo: this.resumo(dados), instrucoes: this.instrucoes(dados), dados };
    });
  }

  pegar(id) {
    const p = this.prontas().find(x => x.id === String(id));
    if (p) return p;
    const r = this.db.prepare('SELECT id, nome, criada, dados, origem FROM cenas WHERE id = ?').get(String(id));
    return r ? { id: r.id, nome: r.nome, criada: r.criada, origem: r.origem, dados: JSON.parse(r.dados) } : null;
  }

  gravar(dados, origem = 'propria') {
    const id = `cena-${crypto.randomUUID().slice(0, 8)}`;
    // nome repetido ganha um número (a lista mostra as duas)
    const nomes = new Set(this.db.prepare('SELECT nome FROM cenas').all().map(r => r.nome.toLowerCase()));
    let nome = dados.nome;
    for (let n = 2; nomes.has(nome.toLowerCase()); n++) nome = `${dados.nome.slice(0, 36)} ${n}`;
    dados = { ...dados, nome };
    this.db.prepare('INSERT INTO cenas (id, nome, criada, dados, origem) VALUES (?,?,?,?,?)').run(id, nome, agora(), JSON.stringify(dados), origem);
    const c = { id, nome, criada: agora(), origem, resumo: this.resumo(dados), instrucoes: this.instrucoes(dados), dados };
    this.avisar({ tipo: 'cena', acao: 'salva', cena: c });
    return c;
  }

  /** Salva o que está num palco agora. `incluir`: { agentes, ligacoes, setores, posicoes, automacoes, postits }. */
  salvar({ nome, palco, incluir = {}, prompts = {} } = {}) {
    const n = this.palcoValido(palco) || this.cerebro.palcoAtual();
    const quer = k => incluir[k] !== undefined ? !!incluir[k] : !['automacoes', 'postits'].includes(k); // automações e post-its só se pedir
    const ids = quer('agentes') ? this.janelas.abertasNoPalco(n) : [];
    const ref = new Map(ids.map((id, i) => [id, `a${i + 1}`]));
    const cartoes = ids.map(id => {
      const s = this.cerebro.sessao(id) || {};
      const c = { ref: ref.get(id), nome: s.nome, papel: s.papel, provedor: s.provedor || 'claude', modelo: s.modelo || '' };
      // o prompt inicial é escrito pela pessoa ao salvar (nunca sai da conversa do agente)
      if (prompts && typeof prompts === 'object' && typeof prompts[id] === 'string' && prompts[id].trim()) c.prompt = prompts[id];
      const p = quer('posicoes') ? this.cerebro.posicao(id) : null;
      if (p) Object.assign(c, { x: p.x, y: p.y, w: p.w, h: p.h });
      return c;
    });
    const ligacoes = quer('ligacoes') ? this.cerebro.conexoes().filter(l => ref.has(l.a) && ref.has(l.b))
      .map(l => ({ a: ref.get(l.a), b: ref.get(l.b), revisa: l.revisa ? ref.get(l.revisa) || null : null })) : [];
    const setores = quer('setores') ? this.cerebro.setores(n).map(s => ({ nome: s.nome, cor: s.cor, instrucao: s.instrucao, x: s.x, y: s.y, w: s.w, h: s.h })) : [];
    const automacoes = quer('automacoes') ? this.automacoes.todas(n).map(a => ({
      nome: a.nome, instrucao: a.instrucao, alvo: a.alvo ? ref.get(a.alvo) || null : null, dias: a.dias, hora: a.hora, manual: a.manual,
      perdida: a.perdida, aviso: a.aviso, nota_no_cerebro: a.nota_no_cerebro, x: a.x, y: a.y,
    })) : [];
    const postits = quer('postits') ? this.automacoes.postits(n).map(p => ({ texto: p.texto, x: p.x, y: p.y })) : [];
    const dados = this.normalizar({ nome: nome || this.cerebro.palcoNome(n), cartoes, ligacoes, setores, automacoes, postits });
    if (!dados.cartoes.length && !dados.setores.length && !dados.automacoes.length && !dados.postits.length) throw new Error('o palco está vazio: não há o que guardar');
    return this.gravar(dados);
  }

  remover(id) {
    if (String(id).startsWith('pronta-')) throw new Error('as cenas prontas vêm com o Engram e não saem da lista');
    const n = this.db.prepare('DELETE FROM cenas WHERE id = ?').run(String(id)).changes;
    if (n) this.avisar({ tipo: 'cena', acao: 'removida', id });
    return { ok: true };
  }

  /** O .json que a pessoa passa adiante: o desenho e nada mais. */
  exportar(id) {
    const c = this.pegar(id);
    if (!c) throw new Error('cena não encontrada');
    return { formato: 'engram-cena', ...this.normalizar(c.dados), exportada: agora() };
  }

  /**
   * Uma cena de outra pessoa. Fica marcada como importada: as instruções dela (setores e automações) foram escritas
   * por fora e viram ordem para os agentes, então a pessoa lê antes de recriar, e as automações nascem só no botão.
   */
  importar(json) {
    let c = json;
    if (typeof c === 'string') {
      if (c.length > MAX_JSON) throw new Error('o arquivo é grande demais para ser uma cena');
      try { c = JSON.parse(c.replace(/^\uFEFF/, '')); } catch { throw new Error('o arquivo não é um JSON válido'); }
    } else {
      let tam = 0;
      try { tam = JSON.stringify(c ?? null).length; } catch { throw new Error('o arquivo não é um JSON válido'); }
      if (tam > MAX_JSON) throw new Error('o arquivo é grande demais para ser uma cena');
    }
    if (c?.formato && c.formato !== 'engram-cena') throw new Error('este arquivo não é uma cena do Engram');
    return this.gravar(this.normalizar(c), 'importada');
  }

  // ---------------------------------------------------------------- recriar

  /** Um palco está vazio quando não tem agente aberto, setor, automação nem post-it. */
  vazio(palco) {
    return !this.janelas.abertasNoPalco(palco).length && !this.cerebro.setores(palco).length
      && !this.automacoes.todas(palco).length && !this.automacoes.postits(palco).length;
  }

  /** Os palcos e se cada um serve para recriar "num palco vazio" (a tela mostra as opções). */
  destinos() {
    return this.cerebro.palcos().map(p => ({ n: p.n, nome: p.nome, vazio: this.vazio(p.n), agentes: this.janelas.abertasNoPalco(p.n).length }));
  }

  /**
   * Recria a cena. `modo`: 'ao_lado' (no palco dado, num lugar livre ao lado do que já está) ou 'vazio' (o palco
   * dado tem de estar vazio; a cena abre como foi salva). Os agentes abrem um por vez, para a pessoa ver cada um nascer.
   */
  async recriar(id, { palco, modo = 'ao_lado', confirmado = false, prompts = true } = {}) {
    const c = this.pegar(id);
    if (!c) throw new Error('cena não encontrada');
    if (this.recriando) throw new Error('já estou recriando uma cena: espere terminar');
    const deFora = c.origem === 'importada';
    if (deFora && this.instrucoes(c.dados).length && !confirmado) {
      const e = new Error('esta cena veio de outra pessoa e traz instruções escritas por ela (de setor, de automação ou o prompt inicial dos agentes): leia e confirme antes de recriar');
      e.status = 409;
      throw e;
    }
    const destino = this.palcoValido(palco) || this.cerebro.palcoAtual();
    if (modo === 'vazio' && !this.vazio(destino)) throw new Error(`o ${this.cerebro.palcoNome(destino)} não está vazio: escolha outro palco ou "ao lado"`);
    const d = c.dados;
    const maestroAqui = this.janelas.abertasNoPalco(destino).find(x => this.janelas.ehMaestro(x)) || null;
    const aAbrir = d.cartoes.filter(a => !(a.papel === 'maestro' && maestroAqui));
    const livres = this.cfg.max_janelas - this.janelas.ativas.size;
    if (aAbrir.length > livres) throw new Error(`a cena abre ${aAbrir.length} agentes e cabem só mais ${Math.max(0, livres)} (o limite de janelas soma todos os palcos; muda em Ajustes > Geral > Limites)`);

    // onde a cena fica: como foi salva (palco vazio) ou num lugar livre ao lado do que já está no palco
    const pecas = [
      ...d.cartoes.filter(a => a.x !== undefined).map(a => ({ x: a.x, y: a.y, w: a.w, h: a.h })),
      ...d.setores.map(s => ({ x: s.x, y: s.y - ETIQUETA_SETOR, w: s.w, h: s.h + ETIQUETA_SETOR })),
      ...d.automacoes.map(a => ({ x: a.x, y: a.y, w: 300, h: 170 })), ...d.postits.map(p => ({ x: p.x, y: p.y, w: 210, h: 160 })),
    ];
    let dx = 0, dy = 0;
    const ocupados = this.janelas.ocupados({ palco: destino });
    if (pecas.length && ocupados.length) {
      const caixa = caixaDe(pecas);
      const juntos = caixaDe(ocupados);
      const [x, y] = acharLugar(caixa.w, caixa.h, { x: juntos.x + juntos.w + caixa.w / 2 + 200, y: juntos.y + caixa.h / 2 }, ocupados, { folga: 160 });
      dx = x - caixa.x; dy = y - caixa.y;
    }

    this.recriando = true;
    const erros = [];
    const mapa = new Map();
    let falha = null;
    let abertosAgora = 0;
    let automacoesCriadas = 0, automacoesAtivas = 0;
    try {
      this.avisar({ tipo: 'cena', acao: 'recriando', id, palco: destino, nome: c.nome, total: aAbrir.length });
      for (const s of d.setores) {
        const setor = { id: `setor-${crypto.randomUUID().slice(0, 8)}`, ...s, x: s.x + dx, y: s.y + dy, palco: destino };
        this.cerebro.setorSalvar(setor);
        this.avisar({ tipo: 'setor', acao: 'salvo', setor });
        await pausa(220);
      }
      for (const a of d.cartoes) {
        if (a.papel === 'maestro' && maestroAqui) { mapa.set(a.ref, maestroAqui); continue; }
        try {
          const posicao = a.x !== undefined ? { x: a.x + dx, y: a.y + dy, w: a.w, h: a.h } : null;
          // o prompt inicial entra como a primeira mensagem da pessoa (fica na fila até o agente ficar pronto)
          const tarefa = prompts && a.prompt ? [PESSOA, promptSeguro(a.prompt)] : null;
          const info = await this.janelas.abrir({ nome: a.nome, modelo: a.modelo, papel: a.papel, provedor: a.provedor, posicao, palco: destino, tarefa });
          mapa.set(a.ref, info.id);
          abertosAgora++;
          this.avisar({ tipo: 'cena', acao: 'nasceu', id, sessao_id: info.id, feitos: abertosAgora, total: aAbrir.length }); // o maestro reaproveitado não conta
        } catch (e) {
          const ligacoes = d.ligacoes.filter(l => l.a === a.ref || l.b === a.ref).length;
          erros.push(`${a.nome} não abriu (${e.message})${ligacoes ? `; ${ligacoes === 1 ? 'a ligação dele ficou de fora' : `as ${ligacoes} ligações dele ficaram de fora`}` : ''}`);
        }
        await pausa(380);
      }
      for (const l of d.ligacoes) {
        const a = mapa.get(l.a), b = mapa.get(l.b);
        if (!a || !b || a === b) continue;
        if (this.cerebro.conectar(a, b)) this.avisar({ tipo: 'conexao', acao: 'criada', a, b });
        const revisor = l.revisa ? mapa.get(l.revisa) : null;
        if (revisor && this.cerebro.revisao(a, b, revisor)) this.avisar({ tipo: 'conexao', acao: 'revisao', a: [a, b].sort()[0], b: [a, b].sort()[1], revisa: revisor });
      }
      for (const a of d.automacoes) {
        try {
          let nome = a.nome;
          const existentes = new Set(this.automacoes.todas().map(x => x.nome.toLowerCase()));
          for (let n = 2; existentes.has(nome.toLowerCase()); n++) nome = `${a.nome.slice(0, 36)} ${n}`;
          // automação de cena de fora nasce só no botão, com aviso e sem gravar no cérebro: ninguém roda sem ler
          const seguro = deFora ? { manual: true, aviso: true, nota_no_cerebro: false } : {};
          this.automacoes.criar({ ...a, ...seguro, nome, alvo: a.alvo ? mapa.get(a.alvo) || null : null, x: a.x + dx, y: a.y + dy, palco: destino });
          automacoesCriadas++;
          if (!deFora && !a.manual) automacoesAtivas++;
        } catch (e) { erros.push(`automação ${a.nome}: ${e.message}`); }
      }
      for (const p of d.postits) this.automacoes.postitSalvar({ ...p, x: p.x + dx, y: p.y + dy, palco: destino });
    } catch (e) {
      falha = e; // o que já nasceu fica no palco (nunca fecha agente); a tela recebe o fim e o motivo
      erros.push(`parou no meio: ${e.message}`);
    } finally {
      this.recriando = false;
    }
    const r = { automacoes: automacoesCriadas, automacoes_ativas: automacoesAtivas, palco: destino, abertos: [...mapa.values()].filter(v => v !== maestroAqui).length, maestro_reaproveitado: !!(maestroAqui && d.cartoes.some(a => a.papel === 'maestro')), erros, completa: !falha };
    if (deFora && d.automacoes.length) r.aviso = 'as automações desta cena vieram de fora: nasceram só no botão (leia a orientação de cada uma antes de rodar)';
    if (prompts && r.maestro_reaproveitado && d.cartoes.some(a => a.papel === 'maestro' && a.prompt)) r.maestro_sem_prompt = true; // o maestro de agora não recebe o prompt da cena
    this.avisar({ tipo: 'cena', acao: 'recriada', id, ...r });
    return r;
  }

  // ---------------------------------------------------------------- pelo maestro (ferramenta aplicar_template)

  /**
   * O maestro aplica uma cena (template) quando a pessoa pede. Sem `template`, lista as que existem. `palco`: o número de
   * um palco vazio (a cena abre como foi salva) ou nada (no palco do maestro, ao lado do que está; o maestro da cena
   * é ele mesmo). Cena importada com instruções de fora não é aplicada por aqui: a pessoa lê e confirma na tela.
   */
  async aplicarPeloMaestro(de, { template = '', palco = null, a_pessoa_pediu = false, prompts = true } = {}) {
    if (!this.janelas.ehMaestro(de)) return 'Só o maestro aplica um template.';
    const todas = this.lista();
    const nomes = todas.map(c => `"${c.nome}" (${c.origem === 'pronta' ? 'pronta' : c.origem === 'importada' ? 'importada' : 'sua'}: ${c.resumo.agentes} agente${c.resumo.agentes === 1 ? '' : 's'}, ${c.resumo.setores} setor${c.resumo.setores === 1 ? '' : 'es'})`).join('; ');
    const q = String(template || '').trim().toLowerCase();
    if (!q) return `Templates disponíveis: ${nomes}. Para aplicar, passe template com o nome e a_pessoa_pediu: true.`;
    if (a_pessoa_pediu !== true) return 'Não apliquei: só aplique um template quando a pessoa pedir. Se ela pediu, chame de novo com a_pessoa_pediu: true.';
    const c = todas.find(x => x.id.toLowerCase() === q || x.nome.toLowerCase() === q) || todas.find(x => x.nome.toLowerCase().startsWith(q));
    if (!c) return `Não achei o template "${template}". Disponíveis: ${nomes}.`;
    if (c.origem === 'importada' && c.instrucoes.length) return `Não apliquei: "${c.nome}" veio de outra pessoa e traz instruções escritas por ela, que viram ordem para os agentes. A pessoa precisa ler e confirmar na tela (Cenas > Recriar).`;
    const n = palco == null || palco === '' ? null : this.palcoValido(palco);
    if (palco != null && palco !== '' && !n) return `Palco inválido: use um número de 1 a ${PALCOS}, ou deixe sem palco para abrir no seu, ao lado do que já está.`;
    let r;
    try {
      r = await this.recriar(c.id, n ? { palco: n, modo: 'vazio', prompts } : { palco: this.cerebro.palcoDe(de), modo: 'ao_lado', prompts });
    } catch (e) { return `Não apliquei "${c.nome}": ${e.message}.`; }
    const onde = n ? `no ${this.cerebro.palcoNome(n)}` : 'no seu palco, ao lado do que já estava';
    const partes = [`Apliquei "${c.nome}" ${onde}: ${r.abertos} agente${r.abertos === 1 ? '' : 's'} aberto${r.abertos === 1 ? '' : 's'}.`];
    if (r.maestro_reaproveitado) partes.push('O maestro do template é você: as ligações dele vieram para a sua janela.');
    if (r.maestro_sem_prompt) partes.push('O prompt do maestro do template não foi mandado a você.');
    if (prompts && c.resumo.prompts) partes.push('Cada agente novo recebe o prompt inicial dele ao ficar pronto.');
    if (r.automacoes) {
      const ativas = r.automacoes_ativas, noBotao = r.automacoes - ativas;
      if (ativas) partes.push(`${ativas} automaç${ativas === 1 ? 'ão criada e ativa' : 'ões criadas e ativas'}: rod${ativas === 1 ? 'a' : 'am'} no horário. Avise a pessoa.`);
      if (noBotao) partes.push(`${noBotao} automaç${noBotao === 1 ? 'ão criada' : 'ões criadas'}, só no botão.`);
    }
    if (r.erros.length) partes.push(`Problemas: ${r.erros.join('; ')}.`);
    if (r.aviso) partes.push(`Atenção: ${r.aviso}.`);
    return partes.join(' ');
  }

  registrarRotas(rota, { erro400 }) {
    rota('GET', '/api/cenas', () => ({ cenas: this.lista(), destinos: this.destinos(), atual: this.cerebro.palcoAtual() }));
    rota('POST', '/api/cenas', erro400((_, b) => this.salvar({ nome: b.nome, palco: b.palco, incluir: b.incluir || {}, prompts: b.prompts || {} })));
    rota('POST', '/api/cenas/importar', erro400((_, b) => this.importar(b.json ?? b)));
    rota('GET', '/api/cenas/:id/exportar', erro400(p => this.exportar(p.id)));
    rota('POST', '/api/cenas/:id/remover', erro400(p => this.remover(p.id)));
    rota('POST', '/api/cenas/:id/recriar', erro400(async (p, b) => this.recriar(p.id, { palco: b.palco, modo: b.modo === 'vazio' ? 'vazio' : 'ao_lado', confirmado: b.confirmado === true, prompts: b.prompts !== false })));
  }
}

module.exports = { Cenas };
