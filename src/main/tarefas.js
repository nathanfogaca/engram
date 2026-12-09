// Quadro de tarefas delegadas: cada mensagem que o maestro manda pelo enviar vira uma tarefa (de quem, para
// quem, assunto, quando). Ela passa por delegada → em andamento (a mensagem chegou e o colega está nela) →
// devolvida (o colega respondeu ao maestro com o enviar) → entregue (o maestro marca pela ferramenta tarefas,
// ou a pessoa marca na tela). Guarda só o começo da devolutiva; o texto inteiro fica na tabela mensagens.

const { agora, PALCOS } = require('./banco');

const ESQUEMA = `
CREATE TABLE IF NOT EXISTS tarefas (
  n INTEGER PRIMARY KEY, de TEXT NOT NULL, para TEXT NOT NULL, assunto TEXT NOT NULL, mensagem INTEGER, setor TEXT,
  criada TEXT NOT NULL, estado TEXT NOT NULL, andamento TEXT, devolvida TEXT, entregue TEXT,
  devolutiva TEXT, devolutiva_n INTEGER, devolutiva_de TEXT, marcou TEXT, palco INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS tarefas_par ON tarefas(de, para, estado);
CREATE INDEX IF NOT EXISTS tarefas_mensagem ON tarefas(mensagem);
`;
const ESTADOS = { delegada: 'delegada', andamento: 'em andamento', devolvida: 'devolvida', entregue: 'entregue' };
const ABERTAS = "('delegada','andamento')";
const TRECHO = 600; // o começo da devolutiva que o quadro guarda
const FOLGA_PARADA = 120_000; // o colega fica este tempo parado, sem nada na fila, antes de a tarefa aparecer como parada
const LIVRES = new Set(['pronta', 'esperando você']);

/**
 * Os números de tarefa citados no começo de uma devolutiva: "Tarefa 12:", "Tarefas 127 e 131:", "Tarefa 112 (e 119)",
 * "também fecha as tarefas 117, 137 e 143".
 */
function citadas(texto) {
  const nums = [];
  const re = /\btarefas?\s+(?:n[º°.]?\s*)?(\d+(?:\s*(?:,|;|\/|&|\be\b|\(e\b)\s*(?:n[º°.]?\s*)?\d+\)?)*)/gi;
  for (let m; (m = re.exec(texto));) for (const d of m[1].match(/\d+/g)) { const n = Number(d); if (!nums.includes(n)) nums.push(n); }
  return nums;
}

/** O texto sem o que o Engram acrescenta no fim (anexos e a nota do setor), numa linha só. */
function corpoDe(texto) {
  return String(texto || '').split(/\n\n\[Arquivos que |\n\n\((?:Mensagem para o setor |[^\n()]{1,60} quis mandar isto ao setor )/)[0];
}
function umaLinha(texto, max) {
  const t = String(texto || '').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}
/** Os parágrafos do começo, até `max` letras, com as quebras de linha (a tela mostra em Markdown). */
function trecho(texto, max = TRECHO) {
  const t = corpoDe(texto).trim();
  return t.length > max ? `${t.slice(0, max).replace(/\s+\S*$/, '')}…` : t;
}

class Tarefas {
  constructor({ db, janelas, avisar, diario = null }) {
    this.db = db;
    this.janelas = janelas;
    this.avisar = avisar;
    this.diario = diario;
    this.st = new Map();
    this.livreDesde = new Map(); // colega → desde quando está parado, sem nada na fila
    this.paradaVista = new Map(); // tarefa → o motivo de parada que a tela já recebeu
    this.relogios = new Map();
    db.exec(ESQUEMA);
    // o quadro é de cada palco (o do maestro que delegou)
    if (!db.prepare("PRAGMA table_info('tarefas')").all().some(c => c.name === 'palco')) db.exec('ALTER TABLE tarefas ADD COLUMN palco INTEGER NOT NULL DEFAULT 1');
    janelas.tarefas = this; // o enviar e a entrega das mensagens avisam por aqui
  }

  q(sql) {
    let s = this.st.get(sql);
    if (!s) { s = this.db.prepare(sql); this.st.set(sql, s); }
    return s;
  }

  nome(id) { return this.janelas.cerebro.sessao(id)?.nome || 'agente que saiu'; }

  /** O que a tela e a ferramenta recebem. */
  paraTela(t) {
    if (!t) return null;
    return { ...t, nome_de: this.nome(t.de), nome_para: this.nome(t.para), nome_devolutiva_de: t.devolutiva_de ? this.nome(t.devolutiva_de) : null, rotulo: ESTADOS[t.estado] || t.estado, parada: this.parada(t) };
  }

  // ---------------------------------------------------------------- tarefa aberta que não está andando

  /** O colega está parado: turno terminado, nada na fila, nada sendo colado. */
  colegaLivre(j) { return !!j && j.viva !== false && LIVRES.has(j.estado) && !j.entregando && !(j.caixa || []).length; }

  /**
   * Por que uma tarefa aberta não está andando, ou null se está. 'saiu': a janela do colega fechou. 'perdida': a
   * mensagem não está mais na fila dele e nunca chegou. 'parou': ele terminou o turno e não devolveu nada ao maestro
   * (pode ser um aviso que não pedia resposta, pode ter esquecido). Se ele mandou alguma mensagem depois de receber
   * a tarefa (ao revisor, a um colega), ela está andando com outro: não é parada, mesmo com ele livre.
   */
  parada(t) {
    if (t.estado !== 'delegada' && t.estado !== 'andamento') return null;
    const j = this.janelas.ativas?.get(t.para);
    if (!j) return 'saiu';
    if (t.estado === 'delegada') {
      const naFila = (j.caixa || []).some(([n]) => n === t.mensagem) || j.aguardando?.n === t.mensagem;
      return !naFila && !j.entregando && Date.now() - new Date(t.criada).getTime() > FOLGA_PARADA ? 'perdida' : null;
    }
    if (!this.colegaLivre(j)) return null;
    // (>=: o relógio do banco é em segundos; no mesmo segundo, melhor não marcar do que marcar errado)
    if (t.andamento && this.q('SELECT 1 FROM mensagens WHERE de = ? AND quando >= ? LIMIT 1').get(t.para, t.andamento)) return null;
    const desde = this.livreDesde.get(t.para);
    if (!desde) { this.livreDesde.set(t.para, Date.now()); this.agendar(t.para); return null; } // começa a contar agora
    return Date.now() - desde >= FOLGA_PARADA ? 'parou' : null;
  }

  /** Confere de novo as tarefas do colega quando a folga dele acabar. */
  agendar(id) {
    clearTimeout(this.relogios.get(id));
    const falta = (this.livreDesde.get(id) || Date.now()) + FOLGA_PARADA - Date.now();
    if (falta <= 0) { this.relogios.delete(id); return; }
    const r = setTimeout(() => { this.relogios.delete(id); try { this.colegaMudou(id); } catch { /* o quadro nunca atrapalha */ } }, falta + 50);
    r.unref?.();
    this.relogios.set(id, r);
  }

  /** O estado de um colega mudou (ou a janela dele fechou): as tarefas abertas dele podem ter parado ou voltado a andar. */
  colegaMudou(id) {
    const j = this.janelas.ativas?.get(id);
    if (this.colegaLivre(j)) {
      if (!this.livreDesde.has(id)) this.livreDesde.set(id, Date.now());
      this.agendar(id);
    } else {
      clearTimeout(this.relogios.get(id));
      this.relogios.delete(id);
      this.livreDesde.delete(id);
    }
    for (const t of this.q(`SELECT * FROM tarefas WHERE para = ? AND estado IN ${ABERTAS}`).all(id)) {
      const motivo = this.parada(t);
      if ((this.paradaVista.get(t.n) || null) === motivo) continue;
      this.paradaVista.set(t.n, motivo);
      this.avisarMudou(t.n, { acao: 'parada' });
    }
  }

  /** Ao abrir o Engram: começa a contar o tempo parado de quem tem tarefa aberta. */
  conferirParadas() {
    for (const r of this.q(`SELECT DISTINCT para FROM tarefas WHERE estado IN ${ABERTAS}`).all()) try { this.colegaMudou(r.para); } catch { /* segue */ }
  }

  /**
   * O que vai no fim da mensagem que abriu a tarefa `n`: o número dela e, se o colega já tem outras abertas do mesmo
   * maestro, quais são (para ele citar todas as que a resposta resolver).
   */
  nota(n) {
    const t = this.pegar(n);
    if (!t) return '';
    const outras = this.q(`SELECT n FROM tarefas WHERE de = ? AND para = ? AND n != ? AND estado IN ${ABERTAS} ORDER BY n DESC LIMIT 8`).all(t.de, t.para, n).map(r => r.n).reverse();
    let s = `\n\n(No quadro do maestro esta é a tarefa ${n}. Ao devolver o resultado, comece com "Tarefa ${n}:".`;
    if (outras.length) {
      s += ` Você ainda tem ${outras.length === 1 ? 'aberta' : 'abertas'} no quadro, do mesmo maestro: ${outras.join(', ')}. Se esta mensagem só completa ou corrige uma delas, ou se a sua resposta resolver mais de uma, cite todas no começo ("Tarefas ${outras[outras.length - 1]} e ${n}:"): o quadro fecha as que você citar.`;
    }
    return `${s})`;
  }
  /** O número da tarefa que a mensagem `mensagem` abriu no quadro (null se ela não abriu tarefa). */
  daMensagem(mensagem) { return this.q('SELECT n FROM tarefas WHERE mensagem = ?').get(mensagem)?.n ?? null; }
  /** A mesma nota, achada pelo número da mensagem (para quando a fila é remontada depois de reabrir o Engram). */
  notaDaMensagem(mensagem) {
    const t = this.q(`SELECT n FROM tarefas WHERE mensagem = ? AND estado IN ${ABERTAS}`).get(mensagem);
    return t ? this.nota(t.n) : '';
  }
  pegar(n) { const r = this.q('SELECT * FROM tarefas WHERE n = ?').get(n); return r ? { ...r } : null; }

  avisarMudou(n, extra = {}) { this.avisar({ tipo: 'tarefa', tarefa: this.paraTela(this.pegar(n)), ...extra }); }

  /** Uma linha no diário do cérebro. Delegada: maestro → colega; devolvida e entregue: colega → maestro. */
  diarioLinha(t, estado, resumo = '') {
    try {
      const ida = estado === 'delegada';
      const rotulo = estado === 'entregue' ? `entregue (marcou: ${t.marcou === 'pessoa' ? 'a pessoa' : this.nome(t.marcou)})` : ESTADOS[estado];
      this.diario?.registrar({
        de: ida ? this.nome(t.de) : this.nome(estado === 'devolvida' ? t.devolutiva_de || t.para : t.para),
        para: ida ? this.nome(t.para) : this.nome(t.de),
        estado: rotulo, assunto: t.assunto, resumo, setor: t.setor,
      });
    } catch { /* o diário nunca atrapalha o time */ }
  }

  // ---------------------------------------------------------------- o que o enviar e a caixa avisam

  /** O maestro mandou uma mensagem a um colega (já na caixa dele, com o número `mensagem`). */
  delegou(de, para, texto, mensagem, setor = null) {
    if (!this.janelas.ehMaestro(de) || !this.janelas.cerebro.sessao(para)) return null;
    const assunto = umaLinha(corpoDe(texto), 160) || '(sem texto)';
    const n = Number(this.q('INSERT INTO tarefas (de, para, assunto, mensagem, setor, criada, estado, palco) VALUES (?,?,?,?,?,?,?,?)')
      .run(de, para, assunto, mensagem ?? null, setor, agora(), 'delegada', this.janelas.cerebro.palcoDe(de)).lastInsertRowid);
    this.avisarMudou(n, { acao: 'criada' });
    this.diarioLinha(this.pegar(n), 'delegada');
    return n;
  }

  /** A mensagem `mensagem` foi colada no terminal do colega: a tarefa dela está em andamento. */
  chegou(mensagem) {
    const t = this.q("SELECT * FROM tarefas WHERE mensagem = ? AND estado = 'delegada'").get(mensagem);
    if (!t) return;
    this.q("UPDATE tarefas SET estado = 'andamento', andamento = ? WHERE n = ?").run(agora(), t.n);
    this.avisarMudou(t.n, { acao: 'andamento' });
  }

  /**
   * `de` mandou uma mensagem a `para` (o maestro). Fecha as tarefas que o maestro tinha aberto com `de`:
   * 1) as que a devolutiva cita no começo ("Tarefa 12:", "Tarefas 127 e 131:"), todas elas;
   * 2) sem número nenhum: a mais antiga em andamento (a que ainda está na fila, sem ter chegado ao colega, nunca fecha).
   * Se o número citado é de uma tarefa deste maestro que já estava fechada, ou que ele deu a outro colega, a mensagem
   * fala dela e não fecha outra no lugar (fechar o cartão errado esconde trabalho pendente). O revisor que entrega ao
   * maestro devolve a tarefa de quem ele revisa.
   */
  respondeu(de, para, texto, mensagem = null) {
    const quem = [de, ...this.janelas.cerebro.revisados(de)]; // o revisor devolve a tarefa de quem ele revisa
    const marcas = quem.map(() => '?').join(',');
    const alvos = [];
    let conhecida = false;
    for (const n of citadas(corpoDe(texto).slice(0, 600))) {
      const t = this.q('SELECT * FROM tarefas WHERE n = ? AND de = ?').get(n, para);
      if (!t) continue;
      conhecida = true;
      if (quem.includes(t.para) && (t.estado === 'delegada' || t.estado === 'andamento')) alvos.push(t);
    }
    if (!alvos.length && !conhecida) {
      const t = this.q(`SELECT * FROM tarefas WHERE de = ? AND para IN (${marcas}) AND estado = 'andamento' ORDER BY (para = ?) DESC, n LIMIT 1`).get(para, ...quem, de);
      if (t) alvos.push(t);
    }
    if (!alvos.length) return null;
    for (const t of alvos) {
      this.q("UPDATE tarefas SET estado = 'devolvida', devolvida = ?, andamento = COALESCE(andamento, ?), devolutiva = ?, devolutiva_n = ?, devolutiva_de = ? WHERE n = ?")
        .run(agora(), agora(), trecho(texto), mensagem, de, t.n);
      this.paradaVista.delete(t.n);
      this.avisarMudou(t.n, { acao: 'devolvida' });
      this.diarioLinha(this.pegar(t.n), 'devolvida', umaLinha(resumoDe(texto), 200));
    }
    return alvos[0].n;
  }

  /** O maestro (pela ferramenta) ou a pessoa (na tela) marca a tarefa como entregue. */
  entregar(n, quem = 'pessoa') {
    const t = this.pegar(Number(n));
    if (!t) throw Object.assign(new Error(`não há tarefa ${n}`), { status: 404 });
    if (t.estado === 'entregue') return this.paraTela(t);
    this.q("UPDATE tarefas SET estado = 'entregue', entregue = ?, marcou = ? WHERE n = ?").run(agora(), quem, t.n);
    this.paradaVista.delete(t.n);
    this.avisarMudou(t.n, { acao: 'entregue' });
    this.diarioLinha(this.pegar(t.n), 'entregue');
    return this.paraTela(this.pegar(t.n));
  }

  /**
   * O maestro tirou `para` do palco: anota no diário e devolve os números das tarefas dele com essa janela que
   * ainda estavam abertas (delegada ou em andamento). Elas seguem no quadro com o aviso de "não está mais aberto".
   */
  janelaFechada(de, para) {
    const abertas = this.q(`SELECT n FROM tarefas WHERE de = ? AND para = ? AND estado IN ${ABERTAS} ORDER BY n`).all(de, para).map(t => t.n);
    try {
      this.diario?.registrar({ de: this.nome(de), para: this.nome(para), estado: 'tirou do palco', resumo: abertas.length ? `tarefas abertas que não vão voltar: ${abertas.join(', ')}` : '' });
    } catch { /* o diário nunca atrapalha */ }
    return abertas;
  }

  // ---------------------------------------------------------------- leitura

  /** As abertas e devolvidas todas; as entregues dos últimos `dias`. */
  lista({ dias = 3, de = null, palco = null } = {}) {
    const desde = new Date(Date.now() - dias * 86_400_000);
    const p = x => String(x).padStart(2, '0');
    const limite = `${desde.getFullYear()}-${p(desde.getMonth() + 1)}-${p(desde.getDate())}T${p(desde.getHours())}:${p(desde.getMinutes())}:00`;
    const filtro = `${de ? 'AND de = ?' : ''} ${palco ? 'AND palco = ?' : ''}`;
    const args = [limite, ...(de ? [de] : []), ...(palco ? [palco] : [])];
    return this.q(`SELECT * FROM tarefas WHERE (estado != 'entregue' OR entregue >= ?) ${filtro} ORDER BY n DESC LIMIT 300`)
      .all(...args).map(r => this.paraTela({ ...r }));
  }

  /** O palco foi apagado: as tarefas dele saem do quadro. */
  apagarDoPalco(palco) {
    return this.q('DELETE FROM tarefas WHERE palco = ?').run(palco).changes;
  }

  /** A devolutiva inteira (a mensagem que fechou a tarefa), para o "ver tudo" da tela. */
  devolutivaInteira(n) {
    const t = this.pegar(Number(n));
    if (!t) throw Object.assign(new Error(`não há tarefa ${n}`), { status: 404 });
    const m = t.devolutiva_n ? this.db.prepare('SELECT texto FROM mensagens WHERE n = ?').get(t.devolutiva_n) : null;
    const pedido = t.mensagem ? this.db.prepare('SELECT texto FROM mensagens WHERE n = ?').get(t.mensagem) : null;
    return { ...this.paraTela(t), devolutiva_inteira: m ? corpoDe(m.texto) : t.devolutiva, pedido: pedido ? corpoDe(pedido.texto) : t.assunto };
  }

  /** A ferramenta tarefas do maestro: o quadro dele, e marcar como entregues as que ele já conferiu. */
  paraMaestro(de, { entregue = [], todas = false } = {}) {
    if (!this.janelas.ehMaestro(de)) return 'Só o maestro tem quadro de tarefas.';
    const marcadas = [], erros = [];
    for (const n of (Array.isArray(entregue) ? entregue : [entregue]).filter(x => x !== undefined && x !== null && x !== '')) {
      const t = this.pegar(Number(n));
      if (!t || t.de !== de) { erros.push(String(n)); continue; }
      this.entregar(t.n, de);
      marcadas.push(t.n);
    }
    const ha = q => { const ms = Date.now() - new Date(q).getTime(); const min = Math.round(ms / 60_000); return min < 1 ? 'agora' : min < 60 ? `${min} min` : min < 1440 ? `${Math.floor(min / 60)} h ${min % 60} min` : `${Math.floor(min / 1440)} dia(s)`; };
    const item = t => {
      const quando = t.estado === 'devolvida' ? t.devolvida : t.estado === 'andamento' ? t.andamento : t.estado === 'entregue' ? t.entregue : t.criada;
      const o = { n: t.n, para: t.nome_para, assunto: t.assunto, estado: t.rotulo, ha: ha(quando) };
      if (t.setor) o.setor = t.setor;
      if (t.devolutiva) o.devolutiva = umaLinha(t.devolutiva, 300);
      if (t.devolutiva_de && t.devolutiva_de !== t.para) o.devolvida_por = t.nome_devolutiva_de;
      if (t.parada === 'saiu') o.aviso = 'o colega não está mais aberto: esta tarefa não vai voltar; marque como entregue para tirar do quadro';
      else if (t.parada === 'perdida') o.aviso = 'a mensagem não chegou ao colega e não está mais na fila dele: mande de novo, ou marque como entregue para tirar do quadro';
      else if (t.parada === 'parou') o.aviso = 'o colega terminou o turno e não devolveu esta tarefa a você';
      return o;
    };
    const lista = this.lista({ dias: todas ? 30 : 1, de });
    const r = {
      explicacao: 'Cada mensagem que você manda pelo enviar vira uma tarefa (menos as que você manda com aviso: true): delegada → em andamento (chegou ao colega) → devolvida (ele respondeu a você) → entregue (você conferiu e passou adiante). Marque as devolvidas que já tratou com entregue: [n, ...]. A pessoa vê o mesmo quadro no palco.',
      devolvidas_esperando_voce: lista.filter(t => t.estado === 'devolvida').map(item),
      paradas_sem_devolutiva: lista.filter(t => t.parada).map(item),
      em_andamento: lista.filter(t => t.estado === 'andamento' && !t.parada).map(item),
      delegadas_ainda_na_fila: lista.filter(t => t.estado === 'delegada' && !t.parada).map(item),
      entregues: lista.filter(t => t.estado === 'entregue').slice(0, 20).map(item),
    };
    if (r.paradas_sem_devolutiva.length) r.o_que_fazer_com_as_paradas = 'O colega de cada uma está parado e a tarefa continua aberta. Marque como entregue (entregue: [n, ...]) a que já foi resolvida de outro jeito: era só um aviso ou uma correção sua, o colega já disse que acabou, ou outra devolutiva já cobriu. Cobre do colega só a que ainda falta de verdade. (Tarefa que o colega passou a um revisor ou a outro colega não aparece aqui: ela continua andando.)';
    else delete r.paradas_sem_devolutiva;
    if (marcadas.length) r.marquei_como_entregues = marcadas;
    if (erros.length) r.nao_achei = `Não há tarefa sua com o número ${erros.join(', ')}.`;
    return JSON.stringify(r, null, 2);
  }

  registrarRotas(rota) {
    rota('GET', '/api/tarefas', (p, b, q) => {
      const palco = Number(q.get('palco'));
      return this.lista({ dias: Math.min(Number(q.get('dias')) || 3, 60), palco: Number.isInteger(palco) && palco >= 1 && palco <= PALCOS ? palco : this.janelas.cerebro.palcoAtual() });
    });
    rota('GET', '/api/tarefas/:n', p => this.devolutivaInteira(p.n));
    rota('POST', '/api/tarefas/:n/entregue', p => this.entregar(p.n, 'pessoa'));
  }
}

/** A primeira linha de conteúdo, sem marcação (o mesmo jeito do resumo das automações). */
function resumoDe(texto) {
  const limpa = l => l.replace(/^[\s#>*\-•|]+/, '').replace(/[*_`]/g, '').trim();
  const linhas = corpoDe(texto).split(/\r?\n/).map(l => l.trim()).filter(l => limpa(l).length > 2 && !/^[-*_=|: ]{3,}$/.test(l) && !/^\[Engram/.test(l));
  return limpa(linhas.find(l => !l.startsWith('#')) || linhas[0] || '');
}

module.exports = { Tarefas, corpoDe, trecho, resumoDe, citadas, ESTADOS };
