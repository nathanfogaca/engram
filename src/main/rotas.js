// O que a tela pede ao app, por IPC (sem porta de rede): os mesmos caminhos da versão web.

const { posicaoValida, palcoValido } = require('./janelas');
const { PALCOS } = require('./banco');
const { AjustesDoAgente } = require('./ajustes-agente');
const { Segredos } = require('./segredos');

class ErroRota extends Error {
  constructor(status, mensagem) { super(mensagem); this.status = status; }
}

function criarRotas({ cfg, cerebro, trocaCerebro, tarefas, cenas, janelas, provedores, mcps, skills, escolherArquivo, definirTema, sincronizar, estadoSinc, versao, caminhos, salvarConfig, reiniciar, atualizador, codigo, fluxos, extensoes, previa, linguagens, trabalho, automacoes, celular, abrirTrabalho }) {
  const importador = require('./importar');
  const rotas = [];
  const rota = (metodo, padrao, fn) => {
    const nomes = [];
    const re = new RegExp('^' + padrao.replace(/:(\w+)/g, (_, n) => { nomes.push(n); return '([^/]+)'; }) + '$');
    rotas.push({ metodo, re, nomes, fn });
  };
  const exigir = (cond, status, msg) => { if (!cond) throw new ErroRota(status, msg); };

  rota('GET', '/api/estado', () => ({
    versao,
    modelos: provedores.modelosDe('claude'),
    provedores: provedores.resumo(),
    mcps: mcps.estado.servidores.filter(s => s.ativo).map(s => ({ id: s.id, nome: s.nome, agentes: s.agentes })),
    papeis: Object.entries(cfg.papeis).map(([id, p]) => ({ id, nome: p.nome, resumo: p.resumo || '' })),
    cerebro: { ...cerebro.resumo(), fonte: cerebro.fonte.tipo },
    sinc: estadoSinc,
    max_janelas: cfg.max_janelas,
    tema: cfg.tema,
    modo_leve: !!cfg.modo_leve,
    temas: Object.entries(require('./config').TEMAS).map(([id, t]) => ({ id, nome: t.nome })),
    padrao_agente: cfg.padrao_agente || null,
    padrao_modelo: cfg.padrao_modelo ?? null,
    // primeiro uso: ninguém passou pelo guia, não veio do Engram antigo e nunca abriu uma janela
    primeiro_uso: !cfg.primeiro_uso_feito && !cfg.importado_engram_antigo && cerebro.sessoes(1).length === 0,
  }));
  // um palco (sem ?palco=, o que a tela está mostrando): cartões abertos, linhas, setores, automações e post-its
  rota('GET', '/api/palco', (p, b, q) => {
    const palco = palcoValido(q.get('palco')) || cerebro.palcoAtual();
    const abertas = new Set(janelas.abertasNoPalco(palco));
    return {
      palco,
      janelas: [...abertas].map(id => janelas.info(id)),
      conexoes: cerebro.conexoes().filter(c => abertas.has(c.a) && abertas.has(c.b)),
      setores: cerebro.setores(palco),
      automacoes: automacoes.lista(palco),
      postits: automacoes.postits(palco),
    };
  });
  // ---------------------------------------------------------------- palcos (a pessoa alterna na barra de baixo)
  // Trocar de palco na tela não encerra ninguém: os agentes de todos os palcos seguem rodando no motor.
  rota('GET', '/api/palcos', () => {
    const porPalco = new Map();
    for (const [id, j] of janelas.ativas) {
      const s = cerebro.sessao(id);
      if (!s) continue;
      const n = s.palco || 1;
      if (!porPalco.has(n)) porPalco.set(n, []);
      porPalco.get(n).push({ id, nome: s.nome, estado: j.estado });
    }
    return { atual: cerebro.palcoAtual(), max: PALCOS, lista: cerebro.palcos().map(p => ({ ...p, agentes: porPalco.get(p.n) || [] })) };
  });
  rota('POST', '/api/palcos/atual', (_, b) => {
    const n = palcoValido(b.n);
    exigir(n, 400, `palco inválido: use de 1 a ${PALCOS}`);
    cerebro.palcoAtualDefinir(n);
    return { atual: n };
  });
  rota('PUT', '/api/palcos/:n', (p, b) => {
    const n = palcoValido(p.n);
    exigir(n, 404, 'palco não encontrado');
    const nome = String(b.nome ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 24);
    exigir(nome, 400, 'o palco precisa de um nome');
    cerebro.palcoRenomear(n, nome);
    janelas.avisar({ tipo: 'palcos', acao: 'nome', n, nome });
    return { n, nome };
  });
  // Apagar um palco: o lugar continua (são PALCOS fixos), vazio e com o nome de fábrica. Os agentes dele são
  // encerrados (a conversa de cada um fica salva e dá para retomar pela gaveta Time); setores, automações,
  // post-its e tarefas dele saem.
  rota('POST', '/api/palcos/:n/apagar', p => {
    const n = palcoValido(p.n);
    exigir(n, 404, 'palco não encontrado');
    const agentes = janelas.abertasNoPalco(n);
    for (const id of agentes) { try { janelas.fechar(id); } catch { /* já tinha saído */ } }
    const setores = cerebro.setores(n);
    for (const s of setores) if (cerebro.setorApagar(s.id)) janelas.avisar({ tipo: 'setor', acao: 'removido', id: s.id });
    const autos = automacoes.lista(n);
    for (const a of autos) automacoes.remover(a.id);
    const notas = automacoes.postits(n);
    for (const x of notas) automacoes.postitRemover(x.id);
    const tarefasFora = tarefas?.apagarDoPalco ? tarefas.apagarDoPalco(n) : 0;
    const nome = `Palco ${n}`;
    cerebro.palcoRenomear(n, nome);
    janelas.avisar({ tipo: 'palcos', acao: 'nome', n, nome });
    janelas.avisar({ tipo: 'palcos', acao: 'apagado', n, agentes });
    return { n, nome, agentes: agentes.length, setores: setores.length, automacoes: autos.length, postits: notas.length, tarefas: tarefasFora };
  });
  // automações do palco (cartão com orientação e horário, ligado a um agente) e post-its
  const comErro = fn => (...a) => { try { return fn(...a); } catch (e) { throw e instanceof ErroRota ? e : new ErroRota(400, e.message); } };
  rota('POST', '/api/automacoes', comErro((_, b) => automacoes.criar(b)));
  rota('PUT', '/api/automacoes/:id', comErro((p, b) => automacoes.editar(p.id, b)));
  rota('POST', '/api/automacoes/:id/remover', p => automacoes.remover(p.id));
  rota('POST', '/api/automacoes/:id/rodar', comErro(p => automacoes.rodar(p.id, 'botão')));
  rota('GET', '/api/automacoes/:id/rodadas', p => automacoes.rodadas(p.id, 30));
  rota('POST', '/api/postits', comErro((_, b) => automacoes.postitSalvar(b)));
  rota('PUT', '/api/postits/:id', comErro((p, b) => automacoes.postitSalvar(b, p.id)));
  rota('POST', '/api/postits/:id/remover', p => automacoes.postitRemover(p.id));
  // setores do palco: áreas com nome, cor e instrução; o centro do cartão dentro = faz parte
  const setorValido = (b, atual = {}) => {
    const nome = String(b.nome ?? atual.nome ?? '').trim().slice(0, 24);
    exigir(nome, 400, 'o setor precisa de um nome');
    const cor = String(b.cor ?? atual.cor ?? '#8b7bff');
    exigir(/^#[0-9a-f]{6}$/i.test(cor), 400, 'cor inválida');
    const num = (v, padrao, min, max) => (Number.isFinite(Number(v)) ? Math.max(min, Math.min(Number(v), max)) : padrao);
    return {
      nome, cor, instrucao: String(b.instrucao ?? atual.instrucao ?? '').trim().slice(0, 2000),
      x: num(b.x, atual.x ?? 0, -1e6, 1e6), y: num(b.y, atual.y ?? 0, -1e6, 1e6),
      w: num(b.w, atual.w ?? 900, 200, 20000), h: num(b.h, atual.h ?? 600, 140, 20000),
    };
  };
  rota('GET', '/api/setores', (p, b, q) => cerebro.setores(palcoValido(q.get('palco'))));
  rota('POST', '/api/setores', (_, b) => {
    const s = { id: `setor-${require('node:crypto').randomUUID().slice(0, 8)}`, ...setorValido(b), palco: palcoValido(b.palco) || cerebro.palcoAtual() };
    cerebro.setorSalvar(s);
    janelas.avisar({ tipo: 'setor', acao: 'salvo', setor: s });
    return s;
  });
  rota('PUT', '/api/setores/:id', (p, b) => {
    const atual = cerebro.setor(p.id);
    exigir(atual, 404, 'setor não encontrado');
    const s = { id: p.id, ...setorValido(b, atual), palco: atual.palco || 1 };
    cerebro.setorSalvar(s);
    janelas.avisar({ tipo: 'setor', acao: 'salvo', setor: s });
    return s;
  });
  rota('POST', '/api/setores/:id/remover', p => {
    if (cerebro.setorApagar(p.id)) janelas.avisar({ tipo: 'setor', acao: 'removido', id: p.id });
    return { ok: true };
  });
  rota('POST', '/api/conexoes', (_, b) => {
    exigir(b.a && b.b && b.a !== b.b && janelas.ativas.has(b.a) && janelas.ativas.has(b.b), 400, 'as duas pontas têm de ser janelas abertas e diferentes');
    exigir(cerebro.palcoDe(b.a) === cerebro.palcoDe(b.b), 400, 'uma linha só liga cartões do mesmo palco');
    if (cerebro.conectar(b.a, b.b)) janelas.avisar({ tipo: 'conexao', acao: 'criada', a: b.a, b: b.b });
    return { ok: true };
  });
  rota('POST', '/api/conexoes/revisao', (_, b) => {
    exigir(!b.revisor || b.revisor === b.a || b.revisor === b.b, 400, 'o revisor tem de ser uma das pontas da ligação');
    exigir(cerebro.revisao(b.a, b.b, b.revisor || null), 404, 'essas duas janelas não estão ligadas');
    for (const c of cerebro.conexoes()) janelas.avisar({ tipo: 'conexao', acao: 'revisao', a: c.a, b: c.b, revisa: c.revisa || null });
    return { ok: true };
  });
  rota('POST', '/api/conexoes/remover', (_, b) => {
    if (cerebro.desconectar(b.a, b.b)) janelas.avisar({ tipo: 'conexao', acao: 'removida', a: b.a, b: b.b });
    return { ok: true };
  });
  rota('PUT', '/api/posicoes/:id', (p, b) => {
    exigir(cerebro.sessao(p.id), 404, 'janela não encontrada');
    cerebro.posicaoSalvar(p.id, ...posicaoValida(b));
    return { ok: true };
  });
  rota('POST', '/api/sincronizar', async () => sincronizar(true));
  rota('GET', '/api/grafo', () => cerebro.grafo());
  rota('GET', '/api/nota/:id', p => { const n = cerebro.nota(p.id); exigir(n, 404, 'nota não encontrada'); return n; });
  rota('GET', '/api/busca', (p, b, q) => cerebro.buscar(String(q.get('q') || '').slice(0, 300)));
  rota('POST', '/api/consulta', async (_, b) => {
    try { return await cerebro.consultar(String(b.sql || '').slice(0, 20_000)); } catch (e) { throw new ErroRota(400, e.message); }
  });

  rota('GET', '/api/sessoes', () => cerebro.sessoes());
  rota('POST', '/api/sessoes', async (_, b) => {
    try {
      const anterior = b.retomar ? cerebro.sessao(b.retomar) : null;
      return await janelas.abrir({
        nome: b.nome, modelo: b.modelo || '', papel: b.papel || 'livre', provedor: anterior?.provedor || b.provedor || 'claude',
        retomar: b.retomar || null, posicao: b.posicao || null, mcps: Array.isArray(b.mcps) ? b.mcps : undefined,
        palco: palcoValido(b.palco), // sem palco: o que a tela está mostrando (retomada pelo app: o palco de antes)
      });
    } catch (e) { throw new ErroRota(400, e.message); }
  });
  rota('POST', '/api/sessoes/:id/encerrar', p => {
    try { janelas.fechar(p.id); } catch (e) { throw new ErroRota(404, e.message); }
    return { ok: true };
  });
  rota('PUT', '/api/sessoes/:id/nome', (p, b) => {
    try { return janelas.renomear(p.id, b.nome); } catch (e) { throw new ErroRota(400, e.message); }
  });
  rota('GET', '/api/sessoes/:id/eventos', p => cerebro.eventos(p.id));
  rota('GET', '/api/sessoes/:id/conversa', (p, b, q) => {
    return janelas.lerConversa(p.id, Number(q.get('desde')) || 0, Number(q.get('ultimos')) || null);
  });
  rota('POST', '/api/sessoes/:id/prompt', (p, b) => {
    try { return { na_frente: janelas.digitar(p.id, b.texto) }; } catch (e) { throw new ErroRota(400, e.message); }
  });
  rota('POST', '/api/sessoes/:id/continuar', p => { janelas.continuarPausada(p.id); return { ok: true }; });
  rota('POST', '/api/sessoes/:id/interromper', p => { janelas.interromper(p.id); return { ok: true }; });
  rota('POST', '/api/sessoes/:id/confiar', p => {
    let outras = 0;
    try { outras = janelas.confiarPasta(p.id) || 0; } catch (e) { throw new ErroRota(400, e.message); }
    return { ok: true, outras };
  });
  // responder, pela Conversa, a pergunta que o CLI do agente está fazendo no terminal (opção ou tecla)
  rota('POST', '/api/sessoes/:id/responder', async (p, b) => {
    try { return await janelas.responder(p.id, { opcao: b.opcao, tecla: b.tecla }); } catch (e) { throw new ErroRota(400, e.message); }
  });
  rota('GET', '/api/sessoes/:id/arquivos', p => {
    exigir(cerebro.sessao(p.id), 404, 'janela não encontrada');
    return janelas.arquivos.listar(p.id);
  });
  rota('POST', '/api/sessoes/:id/arquivos', (p, b) => {
    exigir(cerebro.sessao(p.id), 404, 'janela não encontrada');
    const limite = cfg.max_arquivo_mb * 1048576;
    try {
      const destino = b.origem
        ? janelas.arquivos.copiar(p.id, 'recebidos', String(b.origem), b.nome, limite)
        : janelas.arquivos.gravar(p.id, String(b.nome || 'arquivo'), Buffer.from(b.bytes || []), limite);
      janelas.avisar({ tipo: 'arquivos', sessao_id: p.id, entregues: [] });
      return { nome: require('node:path').basename(destino), caminho: destino };
    } catch (e) { throw new ErroRota(400, e.message); }
  });

  // ---------------------------------------------------------------- contas e provedores
  const provedorValido = id => { exigir(provedores.adaptador(id), 404, 'agente desconhecido'); return id; };
  rota('GET', '/api/contas', async (p, b, q) => provedores.todos(q.get('atualizar') === '1'));
  rota('POST', '/api/contas/:id/terminal', async (p, b) => {
    const id = provedorValido(p.id);
    const acao = String(b.acao || '');
    exigir(['entrar', 'sair', 'instalar'].includes(acao), 400, 'ação desconhecida');
    let argv;
    try { argv = provedores.comandoDe(id, acao); } catch (e) { throw new ErroRota(400, e.message); }
    try {
      const terminal = await janelas.abrirAuxiliar(argv, {
        aoFim: () => { provedores.esquecerCache(id); janelas.avisar({ tipo: 'contas', id }); },
      });
      return { terminal };
    } catch (e) { throw new ErroRota(400, e.message); }
  });
  rota('POST', '/api/terminais/:id/fechar', p => { janelas.fecharAuxiliar(p.id); return { ok: true }; });
  rota('POST', '/api/contas/:id/chave', async (p, b) => {
    const id = provedorValido(p.id);
    try { await provedores.guardarChave(id, b.chave); } catch (e) { throw new ErroRota(400, e.message); }
    return provedores.info(id, true);
  });
  rota('POST', '/api/contas/:id/chave/remover', async p => {
    const id = provedorValido(p.id);
    try { await provedores.esquecerChave(id); } catch (e) { throw new ErroRota(400, e.message); }
    return provedores.info(id, true);
  });
  rota('POST', '/api/contas/:id/modo', async (p, b) => {
    const id = provedorValido(p.id);
    exigir(['conta', 'chave'].includes(b.modo), 400, 'modo desconhecido');
    provedores.mudarModo(id, b.modo);
    return provedores.info(id, true);
  });

  // ---------------------------------------------------------------- MCPs
  // erro com status próprio (ex.: 409 da cena de fora sem confirmação) mantém o status; o resto vira 400
  const erro400 = fn => async (...a) => { try { return await fn(...a); } catch (e) { throw e instanceof ErroRota ? e : new ErroRota(Number.isInteger(e.status) ? e.status : 400, e.message); } };
  const mudouMcps = () => { janelas.escreverGanchos(); janelas.avisar({ tipo: 'mcps' }); return mcps.listar(); };
  // os ajustes pelas mãos de um agente (ferramentas ajustes e ajustar): a mudança só vale se a pessoa aceitar
  janelas.ajustes = new AjustesDoAgente({ cfg, mcps, trocaCerebro, janelas, avisar: m => janelas.avisar(m), salvarConfig, mudouMcps, versao });
  rota('GET', '/api/ajustes/pedido', () => janelas.ajustes.pendente());
  rota('POST', '/api/ajustes/pedido/:id', erro400(async (p, b) => janelas.ajustes.responder(p.id, b.aceitar === true)));
  // segredos que a pessoa digita (ferramenta pedir_segredo): o valor vai da tela direto para o .env, nunca ao agente
  janelas.segredos = new Segredos({ cfg, cerebro, janelas, avisar: m => janelas.avisar(m) });
  rota('GET', '/api/segredos/pedido', () => janelas.segredos.pendente());
  // modo dispatch: o app do Engram no celular, pela rede local (Ajustes > Celular)
  rota('GET', '/api/celular', () => celular.estado());
  rota('POST', '/api/celular', erro400(async (_, b) => celular.ligar(b.ligado === undefined ? undefined : b.ligado === true, b.ip === undefined ? undefined : String(b.ip || ''))));
  rota('POST', '/api/celular/codigo', erro400(() => { exigir(celular.servidor, 400, 'ligue o celular primeiro'); return celular.novoCodigo(); }));
  rota('POST', '/api/celular/aparelhos/:id/remover', erro400(p => celular.remover(p.id)));
  rota('POST', '/api/segredos/pedido/:id', erro400(async (p, b) => janelas.segredos.responder(p.id, b.aceitar === true, b.valores)));
  rota('GET', '/api/mcps', () => mcps.listar());
  rota('GET', '/api/mcps/encontrados', erro400(() => mcps.encontrados()));
  rota('POST', '/api/mcps', erro400(async (_, b) => { await mcps.salvar(b.def || {}, b.segredos || {}, b.id_antigo || null); return mudouMcps(); }));
  rota('POST', '/api/mcps/testar', erro400((_, b) => mcps.testar(b.id || b.def, b.segredos || {})));
  rota('POST', '/api/mcps/opcoes', erro400((_, b) => { mcps.opcoes(b); return mudouMcps(); }));
  rota('POST', '/api/mcps/escolher-ca', async () => ({ caminho: await escolherArquivo({ titulo: 'Certificado (CA) do servidor', filtros: [{ name: 'Certificado', extensions: ['pem', 'crt', 'cer'] }] }) }));
  rota('POST', '/api/mcps/:id/remover', erro400(async p => { await mcps.remover(p.id); return mudouMcps(); }));
  rota('POST', '/api/mcps/:id/ativo', erro400((p, b) => { mcps.alternar(p.id, b.ativo); return mudouMcps(); }));
  rota('POST', '/api/mcps/:id/importar', erro400(async p => { await mcps.importar(p.id); return mudouMcps(); }));

  // ---------------------------------------------------------------- skills
  const mudouSkills = () => { janelas.avisar({ tipo: 'skills' }); return { skills: skills.listar(), encontradas: skills.encontradas() }; };
  rota('GET', '/api/skills', () => ({ skills: skills.listar(), encontradas: skills.encontradas(), pasta: skills.dir }));
  rota('POST', '/api/skills', erro400((_, b) => { const s = skills.criar(b.nome, b.descricao); mudouSkills(); return s; }));
  rota('POST', '/api/skills/importar', erro400(async (_, b) => { const s = await skills.importar(b.origem); mudouSkills(); return s; }));
  rota('POST', '/api/skills/escolher', async (_, b) => ({
    caminho: await escolherArquivo({
      titulo: b.pasta ? 'Pasta da skill' : 'Skill (.zip, .skill ou SKILL.md)', pasta: !!b.pasta,
      filtros: [{ name: 'Skill', extensions: ['zip', 'skill', 'md'] }],
    }),
  }));
  rota('GET', '/api/skills/:nome', erro400(p => skills.ler(p.nome)));
  rota('POST', '/api/skills/:nome/salvar', erro400((p, b) => { const s = skills.salvar(p.nome, b.texto); mudouSkills(); return s; }));
  rota('POST', '/api/skills/:nome/remover', erro400(p => { skills.remover(p.nome); return mudouSkills(); }));
  rota('POST', '/api/skills/:nome/ajustar', erro400((p, b) => { skills.ajustar(p.nome, b); return mudouSkills(); }));
  rota('POST', '/api/skills/:nome/abrir-pasta', erro400(p => { require('electron').shell.openPath(skills.caminho(p.nome)); return { ok: true }; }));

  // ---------------------------------------------------------------- geral, tema e primeiro uso
  const CAMPOS_GERAIS = ['pasta_trabalho', 'max_janelas', 'max_mensagens_par_10min', 'max_arquivo_mb', 'contexto', 'atualizar_sozinho', 'padrao_agente', 'padrao_modelo', 'pensamento_no_palco', 'diario_no_cerebro', 'modo_leve', 'aviso_pergunta_min', 'contexto_atencao', 'contexto_vermelho', 'limite_janela_valor', 'limite_janela_unidade', 'limite_palco_valor', 'limite_palco_unidade'];
  // o cérebro: as duas configurações (pasta e servidor) ficam guardadas, e a fonte em uso troca na hora
  rota('GET', '/api/cerebro/fonte', () => trocaCerebro.estado());
  rota('POST', '/api/cerebro/fonte', erro400(async (_, b) => trocaCerebro.trocar(String(b.fonte || ''))));
  rota('GET', '/api/config', () => ({
    ...Object.fromEntries(CAMPOS_GERAIS.map(k => [k, cfg[k] ?? null])),
    atualizar_sozinho: cfg.atualizar_sozinho !== false,
    pensamento_no_palco: cfg.pensamento_no_palco !== false,
    diario_no_cerebro: cfg.diario_no_cerebro !== false, // ligado por padrão
    modo_leve: !!cfg.modo_leve, // desligado por padrão
    cerebro: { ...cfg.cerebro, fonte: cerebro.fonte.tipo }, cerebro_pendente: false,
    cerebro_fonte_ativa: cerebro.fonte.tipo, cerebro_servidor: trocaCerebro.estado().servidor, dados: caminhos.dados, versao,
  }));
  rota('POST', '/api/config', erro400(async (_, b) => {
    const fs = require('node:fs');
    const parcial = {};
    const numero = (k, a, z) => {
      if (b[k] === undefined) return;
      const n = Math.round(Number(b[k]));
      exigir(Number.isFinite(n) && n >= a && n <= z, 400, `${k.replace(/_/g, ' ')}: use um número entre ${a} e ${z}`);
      parcial[k] = n;
    };
    if (b.pasta_trabalho !== undefined) {
      const p = String(b.pasta_trabalho).trim();
      exigir(p && fs.existsSync(p) && fs.statSync(p).isDirectory(), 400, 'a pasta de trabalho não existe');
      parcial.pasta_trabalho = p;
    }
    numero('max_janelas', 1, 64);
    numero('max_mensagens_par_10min', 5, 300);
    numero('max_arquivo_mb', 1, 2000);
    numero('aviso_pergunta_min', 0, 1440); // 0 desliga
    numero('contexto_atencao', 10_000, 2_000_000);
    numero('contexto_vermelho', 10_000, 5_000_000);
    // limites de gasto por dia (0 desliga): em US$ (aceita centavos) ou em tokens (inteiro)
    for (const esc of ['janela', 'palco']) {
      const u = b[`limite_${esc}_unidade`];
      if (u !== undefined) { exigir(u === 'usd' || u === 'tokens', 400, `limite ${esc}: a unidade é usd ou tokens`); parcial[`limite_${esc}_unidade`] = u; }
      if (b[`limite_${esc}_valor`] !== undefined) {
        const n = Number(b[`limite_${esc}_valor`] === '' ? 0 : b[`limite_${esc}_valor`]);
        const unid = parcial[`limite_${esc}_unidade`] ?? cfg[`limite_${esc}_unidade`] ?? 'usd';
        exigir(Number.isFinite(n) && n >= 0 && n <= 1e12 && (unid === 'usd' || Number.isInteger(n)), 400, `limite ${esc}: use um número maior ou igual a 0${unid === 'tokens' ? ' (inteiro)' : ''}; 0 desliga`);
        parcial[`limite_${esc}_valor`] = unid === 'usd' ? Math.round(n * 100) / 100 : n;
      }
    }
    // a faixa de atenção tem de ficar abaixo da vermelha (conferido com o que já está salvo, se só um dos dois veio)
    // só quando o pedido mexe nos limites: um par estranho no config.json não pode travar quem salva outra coisa
    if (parcial.contexto_atencao !== undefined || parcial.contexto_vermelho !== undefined) exigir((parcial.contexto_atencao ?? cfg.contexto_atencao ?? 200_000) < (parcial.contexto_vermelho ?? cfg.contexto_vermelho ?? 300_000), 400, 'o limite de atenção tem de ser menor que o vermelho');
    if (b.contexto !== undefined) parcial.contexto = String(b.contexto).slice(0, 20_000);
    if (b.atualizar_sozinho !== undefined) parcial.atualizar_sozinho = !!b.atualizar_sozinho;
    if (b.pensamento_no_palco !== undefined) parcial.pensamento_no_palco = !!b.pensamento_no_palco;
    if (b.diario_no_cerebro !== undefined) parcial.diario_no_cerebro = !!b.diario_no_cerebro;
    if (b.modo_leve !== undefined) parcial.modo_leve = !!b.modo_leve;
    if (b.padrao_agente !== undefined) { exigir(!b.padrao_agente || provedores.adaptador(b.padrao_agente), 400, 'agente desconhecido'); parcial.padrao_agente = b.padrao_agente || null; }
    if (b.padrao_modelo !== undefined) parcial.padrao_modelo = String(b.padrao_modelo || '');
    // o cérebro é conferido antes de gravar qualquer coisa: um erro de preenchimento nele não deixa metade gravada
    const cerebroValidado = b.cerebro ? trocaCerebro.validarAjuste(b.cerebro) : null;
    salvarConfig(parcial);
    for (const [k, v] of Object.entries(parcial)) cfg[k] = v;
    try { janelas.conferirLimites?.(); } catch { /* os limites nunca travam o salvar */ }
    // o cérebro grava a pasta e o servidor juntos e, se a fonte em uso mudou, troca na hora (sem reiniciar).
    // Servidor que não responde volta como aviso (o resto ficou salvo).
    const r = b.cerebro ? await trocaCerebro.ajustar(b.cerebro, cerebroValidado) : null;
    return { ok: true, reiniciar: false, cerebro: b.cerebro ? { ...cfg.cerebro, fonte: cerebro.fonte.tipo } : null, aviso: r?.aviso || null };
  }));
  rota('POST', '/api/tema', erro400((_, b) => {
    // hasOwn: "constructor" e "__proto__" existem em todo objeto e passavam por tema
    exigir(typeof b.tema === 'string' && Object.hasOwn(require('./config').TEMAS, b.tema), 400, 'tema desconhecido');
    cfg.tema = b.tema;
    salvarConfig({ tema: b.tema });
    definirTema(b.tema);
    return { tema: b.tema };
  }));
  // pasta de trabalho na pasta do usuário ou na raiz do disco: a tela avisa e oferece uma subpasta
  rota('POST', '/api/pasta-trabalho/conferir', (_, b) => ({ arriscada: require('./config').pastaArriscada(String(b.caminho || '').trim()) }));
  rota('POST', '/api/pasta-trabalho/subpasta', erro400((_, b) => {
    const base = String(b.caminho || '').trim();
    exigir(require('./config').pastaArriscada(base), 400, 'só cria subpasta na pasta do usuário ou na raiz do disco');
    const nova = require('./config').subpastaLivre(base);
    exigir(nova, 400, 'a subpasta Engram-agentes já existe com conteúdo: escolha outra pasta');
    return { caminho: nova };
  }));
  rota('POST', '/api/escolher-pasta', async (_, b) => ({ caminho: await escolherArquivo({ titulo: String(b.titulo || 'Escolha uma pasta'), pasta: true }) }));
  rota('POST', '/api/reiniciar', () => { reiniciar(); return { ok: true }; });
  rota('POST', '/api/primeiro-uso/feito', () => { cfg.primeiro_uso_feito = new Date().toISOString(); salvarConfig({ primeiro_uso_feito: cfg.primeiro_uso_feito }); return { ok: true }; });

  rota('GET', '/api/atualizacao', () => atualizador.estado);
  rota('POST', '/api/atualizacao/verificar', async () => atualizador.verificar());
  rota('POST', '/api/atualizacao/instalar', () => {
    try { atualizador.instalar(); } catch (e) { throw new ErroRota(400, e.message); }
    return { ok: true };
  });

  rota('GET', '/api/importar/engram-antigo', (p, b, q) => ({
    ...importador.verificar(q.get('pasta') || importador.PADRAO),
    ja_importado: cfg.importado_engram_antigo || null,
  }));
  rota('POST', '/api/importar/engram-antigo', (_, b) => {
    try {
      const r = importador.importar({
        cerebro, caminhos, dir: b.pasta || importador.PADRAO, pararAntigo: b.parar_antigo !== false, reabrir: b.reabrir !== false,
        salvarConfig: extra => salvarConfig({ ...extra, importado_engram_antigo: new Date().toISOString() }),
      });
      if (b.reiniciar !== false) reiniciar();
      return r;
    } catch (e) { throw new ErroRota(400, e.message); }
  });

  tarefas?.registrarRotas(rota); // quadro de tarefas do maestro (Lote 2)
  cenas?.registrarRotas(rota, { erro400 }); // cenas: salvar o time e recriar (Lote 3)
  // medidor de uso: tokens e custo estimado de cada janela aberta e o total de hoje (Lote 3)
  rota('GET', '/api/uso', () => {
    const uso = janelas.uso;
    const sessoes = {};
    for (const [id, j] of janelas.ativas) sessoes[id] = { provedor: j.provedor, uso: uso?.resumo(id) || null, mede: ['claude', 'codex'].includes(j.provedor) };
    return {
      sessoes, hoje: uso ? uso.hoje() : null,
      explicacao: 'Tokens lidos das conversas que o Claude Code e o Codex gravam no disco. O custo é o preço de tabela da API (quem usa a conta/assinatura não paga por token): é só uma referência de tamanho. Antigravity e OpenCode ainda não gravam a conversa num arquivo que o Engram lê, então ficam sem medidor.',
    };
  });
  // uso do PLANO de cada CLI (o widget do canto superior esquerdo); atualizar = ao expandir, relê o que estiver velho
  rota('GET', '/api/uso-plano', () => (janelas.usoPlano ? janelas.usoPlano.resumo() : { clis: [] }));
  rota('POST', '/api/uso-plano/atualizar', () => { janelas.usoPlano?.atualizar(); return { ok: true }; });
  // a tabela "por janela": soma as sessões de cada janela, Claude e Codex separados
  rota('GET', '/api/uso/janelas', (_, __, q) => {
    const periodo = q?.get('periodo') === '30d' ? '30d' : 'hoje';
    return { periodo, planos: janelas.uso ? janelas.uso.porJanela(periodo, id => cerebro.sessao(id)?.nome) : {} };
  });
  codigo?.registrarRotas(rota); // vista Código: arquivos, git e terminais da pasta aberta
  fluxos?.registrarRotas(rota); // vista Fluxos: o mapa do projeto em blocos, estilo n8n
  extensoes?.registrarRotas(rota); // extensões do VS Code (Open VSX): temas, ícones, realce e snippets
  previa?.registrarRotas(rota, { shell: require('electron').shell }); // prévias de HTML, imagens, vídeo, PDF...
  linguagens?.registrarRotas(rota); // servidores de linguagem (LSP): o IntelliSense de verdade no editor
  trabalho?.registrarRotas(rota, { abrirJanela: abrirTrabalho }); // "Visualizar trabalho": ver o agente escrevendo

  return async function tratar(metodo, caminho, corpo) {
    const url = new URL(caminho, 'engram://app');
    for (const r of rotas) {
      if (r.metodo !== metodo) continue;
      const m = r.re.exec(url.pathname);
      if (!m) continue;
      try {
        const params = Object.fromEntries(r.nomes.map((n, i) => [n, decodeURIComponent(m[i + 1])]));
        return { ok: true, dados: await r.fn(params, corpo || {}, url.searchParams) };
      } catch (e) {
        return { ok: false, status: e instanceof URIError ? 400 : (e.status || 500), erro: e.message || 'erro no Engram' };
      }
    }
    return { ok: false, status: 404, erro: `não existe: ${metodo} ${url.pathname}` };
  };
}

module.exports = { criarRotas };
