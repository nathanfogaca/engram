// Cérebro: o grafo de notas como uma rede de neurônios dentro de dois hemisférios (vistos de cima).
// Cada nota é um neurônio (corpo, núcleo e dendritos); as ligações são fibras curvas; impulsos correm
// pelas fibras quando um agente toca uma nota (pulso/cometa) e, de vez em quando, sozinhos.
//
// Desempenho (centenas de notas, milhares de fibras): três camadas uma sobre a outra — fundo e córtex;
// fibras, desenhadas na placa de vídeo (fibras-gl.js); neurônios, impulsos e rótulos (esta tela). Os neurônios
// vêm prontos de um atlas, só é desenhado o que aparece na tela e a reação em cadeia dos impulsos tem teto.

import { COR_TIPO, corModelo, nomeModelo, limitar, movimentoReduzido, NOME_TIPO_UM } from "./util.js";
import { FibrasGL } from "./fibras-gl.js";

// de que lado mora cada tipo: esquerdo (casos e memória) e direito (estrutura)
const LADO = { chamado: -1, padrao: -1, guia: -1, sessao: -1, pendente: -1, sistema: 1, tabela: 1, projeto: 1 };
const RAIO = { sistema: 6.5, padrao: 5.5, chamado: 4.6, tabela: 5, projeto: 5.5, guia: 4.5, sessao: 4, pendente: 3, agente: 9 };
const COMPRIMENTO = 110;

function semente(s) { return () => { s = (s * 16807) % 2147483647; return (s - 1) / 2147483646; }; }
function hashTexto(t) { let h = 2166136261; for (let i = 0; i < t.length; i++) { h ^= t.charCodeAt(i); h = Math.imul(h, 16777619); } return (h >>> 0) % 2147483646 + 1; }
function hexRgb(h) { const n = parseInt(String(h).replace("#", "").slice(0, 6), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; }
const rgba = (h, a) => { const [r, g, b] = hexRgb(h); return `rgba(${r},${g},${b},${a})`; };
const mistura = (h, alvo, k) => { const a = hexRgb(h), b = hexRgb(alvo); return "#" + a.map((v, i) => Math.round(v + (b[i] - v) * k).toString(16).padStart(2, "0")).join(""); };
const ladoDe = n => LADO[n.tipo] || -1;

export class Cerebro {
  constructor(tela, { aoAbrir, aoAgente }) {
    this.tela = tela;
    this.ctx = tela.getContext("2d");
    this.aoAbrir = aoAbrir;
    this.aoAgente = aoAgente;
    this.nos = new Map();
    this.arestas = [];
    this.vizinhos = new Map();
    this.adj = new Map(); // id -> [{ no, e }]
    this.v = { x: 0, y: 0, z: 1 };
    this.calor = 1;
    this.sobre = null;
    this.selecionado = null;
    this.destaque = null; // Set de ids (busca)
    this.ocultos = new Set();
    this.impulsos = [];
    this.aneis = [];
    this.lotes = new Map(); // fibras em repouso, por cor: um traço só por lote
    this.acesas = [];
    this.candidatos = [];
    this.ocupados = [];
    this.halos = new Map(); // cor → brilho redondo pronto
    this.atlasLonge = this.novoAtlas(0.9);
    this.atlasPerto = this.novoAtlas(2);
    this.filaPerto = new Map(); // neurônios à espera da imagem de resolução alta
    this.porCor = new Map(); // cor → neurônios (os halos saem agrupados por cor)
    this.ativo = false;
    this.ajustado = false;
    this.dpr = 1;
    this.tamHemi = 260;
    this.cortex = null;
    this.fundo = null;
    this.mouse = { x: innerWidth / 2, y: innerHeight / 2 };
    this.proximoDisparo = 0;
    this.geoSuja = true; // alguma posição mudou: as fibras precisam ser refeitas
    // três camadas, uma sobre a outra: fundo e córtex; fibras (na placa de vídeo); neurônios e rótulos (esta tela)
    this.telaTras = document.createElement("canvas");
    this.telaTras.className = "cerebro-camada";
    this.ctxTras = this.telaTras.getContext("2d");
    tela.before(this.telaTras);
    try { this.gl = new FibrasGL(); this.gl.tela.className = "cerebro-camada"; tela.before(this.gl.tela); }
    catch { this.gl = null; } // sem WebGL2: as fibras saem no desenho comum, na camada de trás
    this.trasChave = "";
    this.instalar();
    this.redimensionar();
  }

  // ---------------------------------------------------------------- dados

  definir(grafo) {
    const antigos = this.nos;
    const novos = new Map();
    for (const n of grafo.nos) {
      const v = antigos.get(n.id);
      novos.set(n.id, {
        ...n, x: v?.x, y: v?.y, vx: 0, vy: 0,
        fase: v?.fase ?? Math.random() * Math.PI * 2, act: v?.act || 0, pot: 0, refr: 0,
        brilho: v ? v.brilho : 0, // neurônio novo nasce apagado e acende
        grau: 0, preso: false,
        cor: n.tipo === "agente" ? corModelo(n.modelo) : COR_TIPO[n.tipo] || "#8b95aa",
      });
    }
    this.nos = novos;
    this.arestas = grafo.arestas
      .filter(a => novos.has(a.origem) && novos.has(a.destino) && a.origem !== a.destino)
      .map(a => {
        const de = novos.get(a.origem), para = novos.get(a.destino);
        return {
          ...a, de, para, sinal: hashTexto(a.origem + a.destino) % 2 ? 1 : -1, brilho: 0,
          c0: de.cor, c1: para.cor, cm: mistura(de.cor, para.cor, .5),
          guia: de.tipo === "guia" || para.tipo === "guia", agente: de.tipo === "agente" || para.tipo === "agente",
        };
      });
    this.vizinhos = new Map();
    this.adj = new Map([...novos.keys()].map(id => [id, []]));
    for (const a of this.arestas) {
      a.de.grau++; a.para.grau++;
      if (!this.vizinhos.has(a.origem)) this.vizinhos.set(a.origem, new Set());
      if (!this.vizinhos.has(a.destino)) this.vizinhos.set(a.destino, new Set());
      this.vizinhos.get(a.origem).add(a.destino);
      this.vizinhos.get(a.destino).add(a.origem);
      this.adj.get(a.origem).push({ no: a.para, e: a });
      this.adj.get(a.destino).push({ no: a.de, e: a });
    }
    for (const n of novos.values()) {
      n.r = (RAIO[n.tipo] || 4.5) + (n.tipo === "agente" || n.tipo === "pendente" ? 0 : Math.min(7, Math.sqrt(n.grau) * 1.6));
    }
    this.geoSuja = true;
    this.porCor = new Map();
    for (const n of novos.values()) { if (!this.porCor.has(n.cor)) this.porCor.set(n.cor, []); this.porCor.get(n.cor).push(n); }
    // sobrou desenho de neurônio que não existe mais (ou mudou de tamanho): recomeça os atlas
    for (const a of ["atlasLonge", "atlasPerto"]) if (this[a].vagas.size > novos.size * 1.6 + 60) { this[a] = this.novoAtlas(this[a].res); this.filaPerto.clear(); }
    const tamAntes = this.tamHemi;
    this.medirHemisferios();
    if (!this.cortex || Math.abs(this.tamHemi - tamAntes) / tamAntes > 0.08) this.cortex = null;
    for (const n of novos.values()) if (n.x === undefined) this.posicaoInicial(n);
    const adicionados = [...novos.keys()].filter(k => !antigos.has(k)).length;
    const mudou = novos.size !== antigos.size || adicionados > 0;
    if (mudou) this.calor = Math.max(this.calor, antigos.size ? 0.5 : 1);
    // primeira carga ou muita nota nova de uma vez (importação, sincronização grande): reorganiza tudo
    // antes do próximo quadro, senão a simulação esfria antes de espalhar e os neurônios ficam embolados
    if (!antigos.size || adicionados > Math.max(8, novos.size * 0.2)) {
      this.calor = 1;
      this.assentar(360);
    }
    if (this.florescerAte && performance.now() < this.florescerAte) this.florescer();
  }

  // ---------------------------------------------------------------- troca da fonte (Local <-> Servidor)

  /**
   * A fonte do cérebro está trocando: as camadas recuam, esmaecem e desfocam ("trocando"); quando a troca termina
   * ("trocado"), a próxima carga do grafo volta com brilho, uma onda de impulsos e o enquadramento novo.
   */
  trocouFonte(m) {
    const acao = m?.acao;
    if (acao === "trocando") { this.esmaecer(true); return; }
    if (acao === "falhou") { this.florescerAte = 0; this.esmaecer(false); return; }
    if (acao !== "trocado") return;
    this.florescerAte = performance.now() + 5000;
    clearTimeout(this.timerFlorescer);
    // se o grafo não chegar logo, volta assim mesmo: o cérebro nunca fica apagado
    this.timerFlorescer = setTimeout(() => { if (this.florescerAte) this.florescer(); }, 2500);
  }

  camadas() { return [this.tela, this.telaTras, this.gl?.tela].filter(Boolean); }

  esmaecer(sim) {
    const dur = movimentoReduzido ? 120 : sim ? 380 : 900;
    for (const c of this.camadas()) {
      c.style.transition = `opacity ${dur}ms ease, filter ${dur}ms ease, transform ${dur}ms cubic-bezier(.2,.8,.2,1)`;
      c.style.transformOrigin = "50% 55%";
      c.style.opacity = sim ? ".28" : "";
      c.style.filter = sim ? "blur(5px) saturate(1.6) brightness(1.4)" : "";
      c.style.transform = sim && !movimentoReduzido ? "scale(.94)" : "";
    }
  }

  florescer() {
    this.florescerAte = 0;
    clearTimeout(this.timerFlorescer);
    this.esmaecer(false);
    if (movimentoReduzido) { if (this.ativo) this.enquadrar(false); return; }
    // uma onda de impulsos e anéis atravessa o cérebro novo, do centro para fora
    const notas = [...this.nos.values()].filter(n => n.tipo !== "agente" && !this.ocultos.has(n.tipo))
      .sort((a, b) => Math.hypot(a.x, a.y) - Math.hypot(b.x, b.y));
    const passo = Math.max(1, Math.floor(notas.length / 14));
    notas.filter((_, i) => i % passo === 0).slice(0, 14).forEach((n, i) => setTimeout(() => {
      this.aneis.push({ n, cor: n.cor, t0: performance.now() });
      n.refr = 0;
      this.disparar(n, 1.1, null, 220);
    }, 120 + i * 90));
    for (const n of this.nos.values()) { n.vx += (Math.random() - 0.5) * 14; n.vy += (Math.random() - 0.5) * 14; }
    this.calor = Math.max(this.calor, 0.6);
    if (this.ativo) setTimeout(() => this.enquadrar(), 250);
  }

  /**
   * Roda `passos` passos da simulação para o cérebro se espalhar. Num cérebro pequeno isso cabe antes do próximo quadro,
   * como sempre foi. Num cérebro grande levava segundos com a tela (e o app inteiro) travada: agora o que não coube segue
   * em fatias curtas, com a tela respondendo entre uma e outra, e o cérebro se arruma à vista.
   */
  assentar(passos) {
    this.faltam = passos;
    if (this.assentando) return;
    this.assentando = true;
    this.fatiaDeAssentar(40); // a primeira já dá forma ao grafo
    // com a vista do cérebro aberta, o resto vai um pouco a cada quadro (no laço de desenho, sem tirar o tempo de desenhar);
    // com ela fechada, em fatias curtas e espaçadas, para o resto do app nem sentir
    const fora = () => {
      if (!this.assentando) return;
      if (!this.ativo) this.fatiaDeAssentar(8);
      if (this.assentando) setTimeout(fora, this.ativo ? 120 : 20);
    };
    if (this.assentando) setTimeout(fora, 20);
  }

  fatiaDeAssentar(ms) {
    const fim = performance.now() + ms;
    do { this.passo(true); this.faltam--; } while (this.faltam > 0 && performance.now() < fim);
    if (this.faltam > 0) return;
    this.assentando = false;
    this.ajustado = false;
    if (this.ativo) this.enquadrar();
  }

  posicaoInicial(n) {
    if (n.tipo === "agente") { n.x = 0; n.y = this.tamHemi * 1.22; return; }
    // perto de um vizinho que já tem lugar e mora do mesmo lado
    for (const { no } of this.adj.get(n.id) || []) {
      if (no.x !== undefined && no.tipo !== "agente" && ladoDe(no) === ladoDe(n)) { n.x = no.x + (Math.random() - .5) * 50; n.y = no.y + (Math.random() - .5) * 50; return; }
    }
    const h = this.hemisferios()[ladoDe(n) < 0 ? 0 : 1];
    n.x = h.cx + (Math.random() - .5) * h.rx; n.y = h.cy + (Math.random() - .5) * h.ry * 1.3;
  }

  // ---------------------------------------------------------------- forma: dois hemisférios
  medirHemisferios() {
    const visiveis = [...this.nos.values()].filter(n => n.tipo !== "agente" && !this.ocultos.has(n.tipo));
    const porLado = Math.max(1, ...[-1, 1].map(l => visiveis.filter(n => ladoDe(n) === l).length));
    this.tamHemi = Math.max(200, Math.sqrt(porLado * COMPRIMENTO * COMPRIMENTO / Math.PI) * 1.2);
  }

  hemisferios() {
    const ry = this.tamHemi, rx = ry * 0.62, sep = ry * 0.07;
    return [{ cx: -rx - sep, cy: 0, rx, ry, lado: -1 }, { cx: rx + sep, cy: 0, rx, ry, lado: 1 }];
  }

  // contorno no ângulo a: mais estreito na frente (em cima), achatado na fissura, com ondas do córtex
  pontoContorno(h, a, esc = 1, ondas = true) {
    const medial = Math.cos(a) * -h.lado > 0 ? 0.82 + 0.18 * (1 - Math.abs(Math.cos(a))) : 1;
    const frente = 1 + 0.1 * Math.sin(a);
    const onda = ondas ? 1 + 0.022 * Math.sin(a * 13 + h.lado) + 0.012 * Math.sin(a * 29) : 1;
    return [h.cx + Math.cos(a) * h.rx * medial * frente * onda * esc, h.cy + Math.sin(a) * h.ry * onda * esc];
  }

  conter(n, hs) {
    const h = hs[ladoDe(n) < 0 ? 0 : 1];
    const a = Math.atan2((n.y - h.cy) / h.ry, (n.x - h.cx) / h.rx);
    const [bx, by] = this.pontoContorno(h, a, 0.86, false);
    const dn = Math.hypot(n.x - h.cx, n.y - h.cy), db = Math.hypot(bx - h.cx, by - h.cy);
    if (dn > db) { n.x = h.cx + (n.x - h.cx) * db / dn; n.y = h.cy + (n.y - h.cy) * db / dn; n.vx *= .3; n.vy *= .3; }
    if (h.lado < 0 && n.x > -8) n.x = -8;
    if (h.lado > 0 && n.x < 8) n.x = 8;
  }

  // ---------------------------------------------------------------- simulação

  passo(forcar = false) {
    const ocultos = this.ocultos;
    const alfa = this.calor;
    if (alfa > 0.05 || forcar) {
      const notas = [];
      for (const n of this.nos.values()) if (n.tipo !== "agente" && !ocultos.has(n.tipo)) notas.push(n);
      this.geoSuja = true;
      const rep = 5200 * Math.max(alfa, .2);
      // os neurônios se empurram até 400 px de distância
      const empurrar = (a, b) => {
        let dx = a.x - b.x, dy = a.y - b.y;
        let d2 = dx * dx + dy * dy;
        if (d2 > 160000) return;
        if (d2 < 0.01) { dx = Math.random() - .5; dy = Math.random() - .5; d2 = .25; }
        const d = Math.sqrt(d2), f = rep / d2;
        a.vx += dx / d * f; a.vy += dy / d * f; b.vx -= dx / d * f; b.vy -= dy / d * f;
      };
      if (notas.length < 300) {
        for (let i = 0; i < notas.length; i++) for (let j = i + 1; j < notas.length; j++) empurrar(notas[i], notas[j]);
      } else {
        // cérebro grande: comparar todos com todos custa o quadrado do número de notas. Uma grade de 400 px deixa cada
        // neurônio olhar só os da casa dele e das casas vizinhas, que são os únicos que podem estar a menos de 400 px
        const grade = new Map();
        for (const n of notas) {
          n.gx = Math.floor(n.x / 400); n.gy = Math.floor(n.y / 400);
          const k = n.gx * 65536 + n.gy, casa = grade.get(k);
          if (casa) casa.push(n); else grade.set(k, [n]);
        }
        for (const casa of grade.values()) {
          const { gx, gy } = casa[0];
          for (let i = 0; i < casa.length; i++) for (let j = i + 1; j < casa.length; j++) empurrar(casa[i], casa[j]);
          // metade das vizinhas (direita e as três de baixo): cada par de casas é visto uma vez só
          for (const [ox, oy] of [[1, 0], [-1, 1], [0, 1], [1, 1]]) {
            const outra = grade.get((gx + ox) * 65536 + gy + oy);
            if (outra) for (const a of casa) for (const b of outra) empurrar(a, b);
          }
        }
      }
      for (const e of this.arestas) {
        const a = e.de, b = e.para;
        if (this.ocultos.has(a.tipo) || this.ocultos.has(b.tipo)) continue;
        // fibras entre hemisférios, dos agentes e do guia não puxam: são só desenhadas
        if (a.tipo === "agente" || b.tipo === "agente" || a.tipo === "guia" || b.tipo === "guia" || ladoDe(a) !== ladoDe(b)) continue;
        const dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy) || 1, f = (d - COMPRIMENTO) * 0.012;
        a.vx += dx / d * f; a.vy += dy / d * f; b.vx -= dx / d * f; b.vy -= dy / d * f;
      }
      const hs = this.hemisferios();
      for (const n of notas) {
        const h = hs[ladoDe(n) < 0 ? 0 : 1];
        n.vx += (h.cx - n.x) * 0.0006; n.vy += (h.cy - n.y) * 0.0006; // atração leve: os neurônios se espalham até a borda
        const perto = Math.abs(n.x);
        if (perto < h.rx * 0.35) n.vx += h.lado * (h.rx * 0.35 - perto) * 0.02; // a fissura empurra para fora
        if (n.preso) { n.vx = n.vy = 0; continue; }
        const lim = 9 * Math.max(alfa, .1) + .4;
        n.x += limitar(n.vx, -lim, lim); n.y += limitar(n.vy, -lim, lim);
        n.vx *= 0.6; n.vy *= 0.6;
        this.conter(n, hs);
      }
      this.calor = Math.max(0.03, this.calor * 0.985);
    }
    // agentes em fila embaixo, como o tronco que lê o cérebro
    let total = 0, i = 0;
    for (const n of this.nos.values()) if (n.tipo === "agente" && !ocultos.has(n.tipo)) total++;
    for (const n of this.nos.values()) {
      if (n.tipo !== "agente" || ocultos.has(n.tipo)) continue;
      const x = (i - (total - 1) / 2) * 130, y = this.tamHemi * 1.22 + (i % 2) * 26;
      if (n.x !== x || n.y !== y) { n.x = x; n.y = y; this.geoSuja = true; }
      i++;
    }
  }

  // ---------------------------------------------------------------- impulsos

  /**
   * O neurônio dispara: acende e manda impulsos pelas fibras dele. Num cérebro cheio isso virava uma
   * tempestade (cada disparo provocava outros, sem parar), então há dois limites: um neurônio muito ligado
   * sorteia até 12 fibras por disparo, e há um teto de impulsos correndo ao mesmo tempo ("teto": o disparo
   * que vem de um agente passa de um teto bem mais alto).
   */
  disparar(n, forca = 1, cor = null, teto = 150) {
    const agora = performance.now();
    if (!n || agora < n.refr) return;
    n.act = Math.min(1.4, n.act + forca); n.refr = agora + 700; n.pot = 0;
    if (n.tipo === "guia") return;
    const vizinhos = this.adj.get(n.id) || [];
    const passo = Math.max(1, vizinhos.length / 12);
    for (let k = Math.random() * passo; k < vizinhos.length; k += passo) {
      if (this.impulsos.length >= teto) break;
      const { no, e } = vizinhos[Math.floor(k)];
      if (this.ocultos.has(no.tipo) || no.tipo === "guia") continue;
      this.lancar(e, n, no, cor || n.cor);
    }
  }

  lancar(e, de, para, cor) {
    const d = Math.hypot(para.x - de.x, para.y - de.y);
    this.impulsos.push({ e, de, para, cor, ini: performance.now(), dur: Math.max(300, d / 380 * 1000) });
  }

  chegou(imp) {
    imp.e.brilho = 1;
    const alvo = imp.para;
    alvo.pot += 0.75;
    if (imp.cometa) { alvo.act = Math.min(1.4, alvo.act + .9); return; }
    if (alvo.pot >= 1 && Math.random() < 0.5 && this.impulsos.length < 70) this.disparar(alvo, .9); // a cadeia só segue se o cérebro não estiver cheio de impulsos
    else alvo.act = Math.min(1, alvo.act + .35);
  }

  /** Um agente tocou a nota: o neurônio dispara e um anel se abre em volta. */
  pulso(id, cor) {
    const n = this.nos.get(id);
    if (!n) return;
    this.aneis.push({ n, cor: cor || n.cor, t0: performance.now() });
    n.refr = 0;
    this.disparar(n, 1.2, cor, 400);
  }

  /** Um impulso corre de um nó a outro (agente → nota, colega → colega). */
  cometa(deId, paraId, cor) {
    const de = this.nos.get(deId), para = this.nos.get(paraId);
    if (!de || !para) return;
    const e = this.arestas.find(a => (a.de === de && a.para === para) || (a.de === para && a.para === de)) || { de, para, sinal: 1, brilho: 0 };
    this.impulsos.push({ e, de, para, cor: cor || de.cor, ini: performance.now(), dur: 1100, cometa: true });
    de.act = Math.min(1.4, de.act + .8);
  }

  realcarBusca(ids) {
    this.destaque = ids && ids.length ? new Set(ids) : null;
  }

  focar(id) {
    const n = this.nos.get(id);
    if (!n) return;
    this.selecionado = id;
    this.animarVista(innerWidth / 2 - n.x * 1.3, innerHeight / 2 - n.y * 1.3, 1.3);
  }

  enquadrar(animado = true) {
    const nos = [...this.nos.values()].filter(n => !this.ocultos.has(n.tipo));
    if (!nos.length) return;
    const hs = this.hemisferios();
    const x1 = Math.min(hs[0].cx - hs[0].rx * 1.1, ...nos.map(n => n.x)) - 30, x2 = Math.max(hs[1].cx + hs[1].rx * 1.1, ...nos.map(n => n.x)) + 30;
    const y1 = Math.min(-hs[0].ry * 1.05, ...nos.map(n => n.y)) - 30, y2 = Math.max(hs[0].ry * 1.05, ...nos.map(n => n.y)) + 50;
    const z = limitar(Math.min((innerWidth - 120) / (x2 - x1), (innerHeight - 220) / (y2 - y1)), 0.2, 1.6);
    const x = innerWidth / 2 - ((x1 + x2) / 2) * z, y = (innerHeight + 40) / 2 - ((y1 + y2) / 2) * z;
    if (animado) this.animarVista(x, y, z);
    else this.v = { x, y, z };
  }

  agitar() {
    for (const n of this.nos.values()) { n.vx += (Math.random() - 0.5) * 40; n.vy += (Math.random() - 0.5) * 40; }
    this.calor = 1;
    // e uma onda de impulsos, para o cérebro "acordar"
    const notas = [...this.nos.values()].filter(n => n.tipo !== "agente" && !this.ocultos.has(n.tipo));
    for (let i = 0; i < Math.min(6, notas.length); i++) setTimeout(() => this.disparar(notas[Math.floor(Math.random() * notas.length)], 1), i * 180);
    setTimeout(() => this.enquadrar(), 1400);
  }

  animarVista(x, y, z) {
    const de = { ...this.v }, t0 = performance.now(), dur = movimentoReduzido ? 1 : 700;
    this.anima = agora => {
      const t = limitar((agora - t0) / dur, 0, 1), e = 1 - Math.pow(1 - t, 3);
      this.v = { x: de.x + (x - de.x) * e, y: de.y + (y - de.y) * e, z: de.z + (z - de.z) * e };
      if (t >= 1) this.anima = null;
    };
  }

  // ---------------------------------------------------------------- laço

  ligar() {
    if (this.ativo) return;
    this.ativo = true;
    this.refazerGl();
    this.redimensionar();
    if (!this.ajustado && this.nos.size) { this.enquadrar(false); this.ajustado = true; }
    const quadro = agora => {
      if (!this.ativo) return;
      this.anima?.(agora);
      if (this.assentando) this.fatiaDeAssentar(6); else this.passo();
      this.desenhar(agora);
      requestAnimationFrame(quadro);
    };
    requestAnimationFrame(quadro);
  }

  desligar() {
    this.ativo = false;
  }

  /** O navegador derruba o desenho por GPU mais antigo quando há muitos abertos (16 terminais, por exemplo).
   *  Se foi o das fibras, monta outro ao voltar para o cérebro, em vez de ficar no desenho comum, que pesa mais. */
  refazerGl() {
    if (!this.gl?.perdido) return;
    const velha = this.gl.tela;
    try { const nova = new FibrasGL(); nova.tela.className = "cerebro-camada"; velha.replaceWith(nova.tela); this.gl = nova; this.geoSuja = true; }
    catch { /* continua no desenho comum */ }
  }

  redimensionar() {
    this.dpr = Math.min(devicePixelRatio || 1, 2);
    this.tela.width = Math.floor(innerWidth * this.dpr);
    this.tela.height = Math.floor(innerHeight * this.dpr);
    this.telaTras.width = this.tela.width; this.telaTras.height = this.tela.height;
    this.gl?.tamanho(this.tela.width, this.tela.height);
    this.fundo = null;
    this.trasChave = "";
  }

  // ---------------------------------------------------------------- desenho pré-pronto (neurônio, córtex, fundo)

  // Os neurônios ficam prontos num atlas: poucas imagens grandes com todos dentro, em vez de uma imagem por
  // neurônio (com centenas de notas, trocar de imagem a cada neurônio era o que mais pesava no quadro).
  // Dois atlas: "longe" (resolução baixa, todos os neurônios) e "perto" (resolução alta, feito aos poucos
  // só para quem aparece na tela com zoom).

  novoAtlas(res) { return { res, paginas: [], vagas: new Map(), obra: [], emObra: new Set(), ocioso: 0 }; }

  vaga(atlas, lado) {
    const TAM = 2048;
    let p = atlas.paginas[atlas.paginas.length - 1];
    if (p && p.x + lado > TAM) { p.x = 0; p.y += p.linha; p.linha = 0; }
    if (!p || p.y + lado > TAM) {
      const canvas = document.createElement("canvas"); canvas.width = canvas.height = TAM;
      p = { canvas, ctx: canvas.getContext("2d"), x: 0, y: 0, linha: 0 };
      atlas.paginas.push(p);
    }
    const v = { canvas: p.canvas, ctx: p.ctx, x: p.x, y: p.y, lado };
    p.x += lado; p.linha = Math.max(p.linha, lado);
    return v;
  }

  /** A imagem pronta do neurônio: { canvas, x, y, lado, tam } (o pedaço do atlas e o tamanho no mundo). */
  neuronio(n, perto = false, soPronto = false) {
    const chave = this.chaveDoAtlas(n);
    if (perto) {
      const s = this.atlasPerto.vagas.get(chave);
      if (s) return s;
      // entra na fila: construirPerto() faz fora do desenho; até lá (e enquanto a página não fica pronta) vale o de longe
      if (!this.atlasPerto.emObra.has(chave)) this.filaPerto.set(chave, n);
    }
    return this.atlasLonge.vagas.get(chave) || (soPronto ? null : this.pintarNoAtlas(this.atlasLonge, n, chave, true));
  }

  /** O nome do desenho do neurônio no atlas (guardado no nó: montar o texto de novo a cada quadro, para cada nota, pesa). */
  chaveDoAtlas(n) {
    if (n.chaveR !== n.r || n.chaveCor !== n.cor) { n.chaveR = n.r; n.chaveCor = n.cor; n.chave = `${n.id}|${n.r}|${n.cor}`; }
    return n.chave;
  }

  /**
   * Pinta no atlas os neurônios que ainda não estão lá, um tanto por quadro, ANTES de o quadro usar o atlas. Pintar no meio
   * do desenho (como era) fazia o navegador mandar o atlas inteiro de novo para a placa de vídeo a cada neurônio novo: abrir
   * a vista com 3.000 notas travava a tela por 2,4 segundos. Quem ainda não tem desenho aparece nos quadros seguintes.
   */
  prepararAtlas(ocultos) {
    const vagas = this.atlasLonge.vagas, prazo = performance.now() + 10;
    for (const n of this.nos.values()) {
      if (n.tipo === "pendente" || ocultos.has(n.tipo)) continue;
      const chave = this.chaveDoAtlas(n);
      if (vagas.has(chave)) continue;
      if (performance.now() > prazo) return;
      this.pintarNoAtlas(this.atlasLonge, n, chave, true);
    }
  }

  pintarNoAtlas(atlas, n, chave, publicar) {
    const tam = Math.ceil((n.r * 5.1 + n.r * 2) * 2 + 8);
    const lado = Math.ceil(tam * atlas.res) + 2; // 1 ponto de folga de cada lado: o vizinho não vaza na ampliação
    const v = this.vaga(atlas, lado);
    const x = v.ctx;
    x.save();
    x.beginPath(); x.rect(v.x + 1, v.y + 1, lado - 2, lado - 2); x.clip();
    x.translate(v.x + lado / 2, v.y + lado / 2); x.scale(atlas.res, atlas.res);
    this.pintarNeuronio(x, n);
    x.restore();
    const s = { canvas: v.canvas, x: v.x + 1, y: v.y + 1, lado: lado - 2, tam: (lado - 2) / atlas.res };
    if (publicar) atlas.vagas.set(chave, s);
    return s;
  }

  /** Faz, alguns por quadro, os neurônios de resolução alta pedidos; a página só entra em uso quando fica pronta. */
  construirPerto() {
    const a = this.atlasPerto;
    const publicar = () => {
      for (const [chave, s] of a.obra) a.vagas.set(chave, s);
      a.obra = [];
      const p = a.paginas[a.paginas.length - 1];
      if (p) p.y = 4096; // a página publicada não recebe mais nada: a próxima leva vai para uma nova
    };
    if (!this.filaPerto.size) {
      if (a.obra.length && ++a.ocioso > 4) publicar();
      return;
    }
    if (a.paginas.length > 10) { this.atlasPerto = this.novoAtlas(a.res); this.filaPerto.clear(); return; } // demais na memória: recomeça
    a.ocioso = 0;
    let feitos = 0;
    for (const [chave, n] of this.filaPerto) {
      this.filaPerto.delete(chave);
      if (a.vagas.has(chave) || a.emObra.has(chave)) continue;
      const antes = a.paginas[a.paginas.length - 1];
      const s = this.pintarNoAtlas(a, n, chave, false);
      if (antes && s.canvas !== antes.canvas && a.obra.length) { for (const [k, v] of a.obra) a.vagas.set(k, v); a.obra = []; } // a página anterior encheu: entra em uso
      a.obra.push([chave, s]);
      a.emObra.add(chave);
      if (++feitos >= 16) break;
    }
  }

  /** Desenha um neurônio (dendritos, corpo e núcleo) centrado em 0,0. O mesmo id dá sempre o mesmo desenho. */
  pintarNeuronio(x, n) {
    const c = n.cor, rnd = semente(hashTexto(n.id));
    const agente = n.tipo === "agente";
    const alcance = n.r * 5.1;
    x.lineCap = "round";
    // dendritos: ramos que saem do corpo e se dividem, mais finos a cada divisão
    const ramo = (px, py, ang, comp, larg, prof) => {
      const curva = (rnd() - .5) * 0.9;
      const mx = px + Math.cos(ang + curva) * comp * .55, my = py + Math.sin(ang + curva) * comp * .55;
      const ex = px + Math.cos(ang) * comp, ey = py + Math.sin(ang) * comp;
      const grad = x.createLinearGradient(px, py, ex, ey);
      grad.addColorStop(0, rgba(c, 0.55 - prof * 0.12)); grad.addColorStop(1, rgba(c, 0.04));
      x.strokeStyle = grad; x.lineWidth = larg;
      x.beginPath(); x.moveTo(px, py); x.quadraticCurveTo(mx, my, ex, ey); x.stroke();
      if (prof <= 1) { // espinhas dendríticas
        x.fillStyle = rgba(c, 0.35);
        for (let k = 0; k < 3; k++) {
          const t = .3 + rnd() * .6;
          const sx = (1 - t) * (1 - t) * px + 2 * (1 - t) * t * mx + t * t * ex, sy = (1 - t) * (1 - t) * py + 2 * (1 - t) * t * my + t * t * ey;
          x.beginPath(); x.arc(sx + (rnd() - .5) * 3, sy + (rnd() - .5) * 3, .7, 0, 6.28); x.fill();
        }
      }
      if (prof < 2 && comp > 6) {
        const filhos = 1 + (rnd() < .6 ? 1 : 0);
        for (let f = 0; f < filhos; f++) ramo(ex, ey, ang + (rnd() - .5) * 1.3, comp * (.5 + rnd() * .25), larg * .58, prof + 1);
      }
    };
    if (!agente) {
      const ramos = Math.round(6 + rnd() * 2);
      for (let k = 0; k < ramos; k++) {
        const ang = (k / ramos) * Math.PI * 2 + (rnd() - .5) * .7;
        ramo(Math.cos(ang) * n.r * .7, Math.sin(ang) * n.r * .7, ang, alcance * (.45 + rnd() * .35), n.r * .42, 0);
      }
    }
    // corpo celular irregular, com membrana iluminada e núcleo
    const corpoCor = agente ? "#eafff7" : c;
    const pts = 14, forma = [];
    for (let k = 0; k < pts; k++) { const a = k / pts * Math.PI * 2; forma.push([Math.cos(a) * n.r * (.84 + rnd() * .3), Math.sin(a) * n.r * (.84 + rnd() * .3)]); }
    x.beginPath();
    for (let k = 0; k < pts; k++) {
      const [ax, ay] = forma[k], [bx, by] = forma[(k + 1) % pts], mx = (ax + bx) / 2, my = (ay + by) / 2;
      if (k === 0) x.moveTo(mx, my); else x.quadraticCurveTo(ax, ay, mx, my);
    }
    x.closePath();
    const corpo = x.createRadialGradient(-n.r * .3, -n.r * .3, n.r * .1, 0, 0, n.r * 1.15);
    corpo.addColorStop(0, mistura(corpoCor, "#ffffff", .75)); corpo.addColorStop(.45, corpoCor); corpo.addColorStop(1, mistura(corpoCor, "#000000", .55));
    x.fillStyle = corpo; x.fill();
    x.strokeStyle = rgba(mistura(corpoCor, "#ffffff", .5), .6); x.lineWidth = .8; x.stroke();
    x.fillStyle = rgba("#ffffff", agente ? .95 : .8);
    x.beginPath(); x.arc(n.r * .08, n.r * .05, n.r * (agente ? .42 : .3), 0, 6.28); x.fill();
  }

  desenharCortex() {
    const hs = this.hemisferios(), pad = 60;
    const largura = (hs[1].cx + hs[1].rx * 1.15) * 2 + pad * 2, altura = hs[0].ry * 2.3 + pad * 2;
    const res = Math.min(2, 2400 / largura);
    const oc = document.createElement("canvas"); oc.width = Math.ceil(largura * res); oc.height = Math.ceil(altura * res);
    const x = oc.getContext("2d"); x.scale(res, res); x.translate(largura / 2, altura / 2);
    const rnd = semente(3);
    const caminho = (h, esc, amp = 0, ondas = 0, fase = 0) => {
      x.beginPath();
      for (let k = 0; k <= 180; k++) {
        const a = k / 180 * Math.PI * 2;
        const [px, py] = this.pontoContorno(h, a, esc + (amp ? Math.sin(a * ondas + fase) * amp : 0));
        if (k === 0) x.moveTo(px, py); else x.lineTo(px, py);
      }
      x.closePath();
    };
    for (const h of hs) {
      x.save();
      caminho(h, 1);
      const fundo = x.createRadialGradient(h.cx, h.cy - h.ry * .25, 10, h.cx, h.cy, h.ry * 1.05);
      fundo.addColorStop(0, "rgba(120,110,255,.085)"); fundo.addColorStop(.7, "rgba(80,90,200,.035)"); fundo.addColorStop(1, "rgba(60,70,160,.015)");
      x.fillStyle = fundo; x.fill();
      x.strokeStyle = "rgba(170,180,255,.2)"; x.lineWidth = 1.5; x.shadowColor = "rgba(139,123,255,.7)"; x.shadowBlur = 18; x.stroke();
      x.clip();
      x.shadowBlur = 0;
      // giros e sulcos: curvas onduladas que acompanham o contorno, cada vez mais para dentro
      for (let k = 0; k < 30; k++) {
        caminho(h, .2 + k / 30 * .82, .025 + rnd() * .03, 6 + Math.floor(rnd() * 7), rnd() * 6.28);
        x.strokeStyle = `rgba(150,160,255,${.025 + rnd() * .04})`; x.lineWidth = 1 + rnd() * 1.8; x.stroke();
      }
      x.restore();
    }
    // tronco: um brilho suave embaixo, de onde vêm os agentes
    const tr = x.createRadialGradient(0, hs[0].ry * 1.2, 4, 0, hs[0].ry * 1.2, hs[0].ry * .45);
    tr.addColorStop(0, "rgba(126,242,200,.08)"); tr.addColorStop(1, "rgba(126,242,200,0)");
    x.fillStyle = tr; x.fillRect(-largura / 2, 0, largura, altura / 2);
    this.cortex = { canvas: oc, largura, altura };
  }

  desenharFundo() {
    const W = innerWidth, H = innerHeight;
    const oc = document.createElement("canvas"); oc.width = W; oc.height = H;
    const x = oc.getContext("2d"), rnd = semente(99);
    x.filter = "blur(3px)";
    for (let k = 0; k < 60; k++) {
      const px = rnd() * W, py = rnd() * H, r = 1.5 + rnd() * 3, c = ["#6a7bff", "#38d6f5", "#b794ff"][k % 3];
      x.strokeStyle = rgba(c, .08); x.lineWidth = 1;
      for (let b = 0; b < 5; b++) {
        const a = rnd() * 6.28, l = 20 + rnd() * 50;
        x.beginPath(); x.moveTo(px, py); x.quadraticCurveTo(px + Math.cos(a + .4) * l * .6, py + Math.sin(a + .4) * l * .6, px + Math.cos(a) * l, py + Math.sin(a) * l); x.stroke();
      }
      x.fillStyle = rgba(c, .25); x.beginPath(); x.arc(px, py, r, 0, 6.28); x.fill();
    }
    this.fundo = oc;
  }

  // ---------------------------------------------------------------- desenho de cada quadro

  foco() {
    // o que está em evidência: selecionado/sobre + vizinhos, ou o resultado da busca
    const centro = this.sobre || this.selecionado;
    if (centro) return new Set([centro, ...(this.vizinhos.get(centro) || [])]);
    return this.destaque;
  }

  /** A parte do mundo que aparece na tela, com folga: o que está fora não é desenhado. */
  janela(folga = 0) {
    const { x, y, z } = this.v;
    return [-x / z - folga, -y / z - folga, (innerWidth - x) / z + folga, (innerHeight - y) / z + folga];
  }

  /** O brilho redondo de uma cor, pronto (um por cor): desenhar a imagem é bem mais leve que um degradê por neurônio. */
  halo(cor) {
    let h = this.halos.get(cor);
    if (!h) {
      h = document.createElement("canvas"); h.width = h.height = 128;
      const x = h.getContext("2d"), g = x.createRadialGradient(64, 64, 0, 64, 64, 64);
      g.addColorStop(0, rgba(cor, 1)); g.addColorStop(1, rgba(cor, 0));
      x.fillStyle = g; x.fillRect(0, 0, 128, 128);
      this.halos.set(cor, h);
    }
    return h;
  }

  /** Guarda um trecho de fibra no lote da cor dele (todos os trechos de um lote saem num traço só). */
  porNoLote(cor, alfa, x0, y0, cx, cy, x1, y1) {
    const chave = alfa > 0.15 ? `${cor}a` : cor;
    let l = this.lotes.get(chave);
    if (!l) { l = { cor, alfa, p: [], n: 0 }; this.lotes.set(chave, l); }
    const p = l.p; let n = l.n;
    p[n++] = x0; p[n++] = y0; p[n++] = cx; p[n++] = cy; p[n++] = x1; p[n++] = y1;
    l.n = n;
  }

  /** As fibras no desenho comum (2D): reserva para quando a placa de vídeo não tem WebGL2. */
  fibras2d(ctx, foco, z, tempo, jx0, jy0, jx1, jy1) {
    const ocultos = this.ocultos, raizZ = Math.sqrt(z);
    // ---- fibras. As que estão em repouso (quase todas) saem em lotes por cor, num traço só por lote; a troca de
    // cor ao longo da fibra é feita em três trechos (ponta, meio, ponta). Só as acesas (foco, impulso recente,
    // leitura ao vivo) são desenhadas uma a uma, com o degradê. Fibra fora da tela não é desenhada.
    for (const l of this.lotes.values()) l.n = 0;
    const acesas = this.acesas; acesas.length = 0;
    const fraca = foco ? .2 : 1;
    for (const e of this.arestas) {
      if (e.brilho > 0.002) e.brilho *= 0.965; else e.brilho = 0;
      const a = e.de, b = e.para;
      if (ocultos.has(a.tipo) || ocultos.has(b.tipo)) continue;
      const acesa = foco ? foco.has(e.origem) && foco.has(e.destino) : false;
      if (e.guia && !acesa) continue;
      const k = 0.18 * e.sinal, cx = (a.x + b.x) / 2 - (b.y - a.y) * k, cy = (a.y + b.y) / 2 + (b.x - a.x) * k;
      if ((a.x < jx0 && b.x < jx0 && cx < jx0) || (a.x > jx1 && b.x > jx1 && cx > jx1) || (a.y < jy0 && b.y < jy0 && cy < jy0) || (a.y > jy1 && b.y > jy1 && cy > jy1)) continue;
      if (acesa || e.ao_vivo || (!foco && e.brilho > 0.04)) { e.cx = cx; e.cy = cy; e.acesa = acesa; acesas.push(e); continue; }
      const alfa = e.agente ? .2 : .12;
      if (e.c0 === e.c1) { this.porNoLote(e.c0, alfa, a.x, a.y, cx, cy, b.x, b.y); continue; }
      // três trechos da mesma curva: 0–1/3 na cor de uma ponta, 1/3–2/3 na mistura, 2/3–1 na cor da outra
      const q0x = a.x + (cx - a.x) / 3, q0y = a.y + (cy - a.y) / 3, q1x = cx + (b.x - cx) / 3, q1y = cy + (b.y - cy) / 3;
      const s1x = q0x + (q1x - q0x) / 3, s1y = q0y + (q1y - q0y) / 3;
      const rax = (s1x + q1x) / 2, ray = (s1y + q1y) / 2, rbx = (q1x + b.x) / 2, rby = (q1y + b.y) / 2;
      const s2x = (rax + rbx) / 2, s2y = (ray + rby) / 2;
      this.porNoLote(e.c0, alfa, a.x, a.y, q0x, q0y, s1x, s1y);
      this.porNoLote(e.cm, alfa, s1x, s1y, rax, ray, s2x, s2y);
      this.porNoLote(e.c1, alfa, s2x, s2y, rbx, rby, b.x, b.y);
    }
    ctx.lineWidth = 1.1 / raizZ;
    for (const l of this.lotes.values()) {
      if (!l.n) continue;
      ctx.globalAlpha = l.alfa * fraca; ctx.strokeStyle = l.cor;
      const p = l.p;
      for (let i = 0; i < l.n; i += 6) { ctx.beginPath(); ctx.moveTo(p[i], p[i + 1]); ctx.quadraticCurveTo(p[i + 2], p[i + 3], p[i + 4], p[i + 5]); ctx.stroke(); }
    }
    for (const e of acesas) {
      const basico = e.ao_vivo ? .5 : e.agente ? .2 : .12;
      ctx.globalAlpha = Math.min(1, foco ? (e.acesa ? .6 : basico * .2) : basico + e.brilho * .45);
      const gr = ctx.createLinearGradient(e.de.x, e.de.y, e.para.x, e.para.y);
      gr.addColorStop(0, e.c0); gr.addColorStop(1, e.c1);
      ctx.strokeStyle = gr;
      ctx.lineWidth = (e.acesa ? 1.9 : 1.1 + e.brilho * 1.2 + (e.ao_vivo ? .6 : 0)) / raizZ;
      if (e.ao_vivo) { ctx.setLineDash([6, 6]); ctx.lineDashOffset = -tempo * 40; }
      ctx.beginPath(); ctx.moveTo(e.de.x, e.de.y); ctx.quadraticCurveTo(e.cx, e.cy, e.para.x, e.para.y); ctx.stroke();
      if (e.ao_vivo) ctx.setLineDash([]);
    }
  }

  desenhar(agora) {
    const { ctx, dpr } = this;
    const { x: vx, y: vy, z } = this.v;
    const t = agora / 1000;
    const res = movimentoReduzido ? 0 : 1;
    const ocultos = this.ocultos;
    const visivel = n => !ocultos.has(n.tipo);
    if (!this.cortex) this.desenharCortex();
    if (!this.fundo) this.desenharFundo();

    // atividade espontânea: de vez em quando um neurônio dispara sozinho
    if (res && agora > this.proximoDisparo) {
      const notas = [...this.nos.values()].filter(n => n.tipo !== "agente" && n.tipo !== "pendente" && n.tipo !== "guia" && visivel(n));
      if (notas.length) this.disparar(notas[Math.floor(Math.random() * notas.length)], .9);
      this.proximoDisparo = agora + 1600 + Math.random() * 2200;
    }

    const base = () => ctx.setTransform(dpr * z, 0, 0, dpr * z, dpr * vx, dpr * vy);
    // camada de trás (fundo e córtex): só é refeita quando a vista ou o mouse mudam
    const tras = this.ctxTras, comGl = this.gl && !this.gl.perdido;
    const fx = (this.mouse.x - innerWidth / 2) * -0.012 * res, fy = (this.mouse.y - innerHeight / 2) * -0.012 * res;
    const chave = `${vx}|${vy}|${z}|${fx}|${fy}`;
    if (!comGl || chave !== this.trasChave) {
      this.trasChave = chave;
      tras.setTransform(dpr, 0, 0, dpr, 0, 0);
      tras.clearRect(0, 0, innerWidth, innerHeight);
      tras.drawImage(this.fundo, fx, fy);
      tras.setTransform(dpr * z, 0, 0, dpr * z, dpr * vx, dpr * vy);
      tras.drawImage(this.cortex.canvas, -this.cortex.largura / 2, -this.cortex.altura / 2, this.cortex.largura, this.cortex.altura);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, innerWidth, innerHeight);
    ctx.globalAlpha = 1;
    base();
    const foco = this.foco();
    const [jx0, jy0, jx1, jy1] = this.janela(24);
    const raizZ = Math.sqrt(z);

    // ---- fibras
    ctx.globalCompositeOperation = "lighter";
    const arestas = this.arestas;
    if (comGl) {
      // na placa de vídeo, na camada do meio: todas num lote só. Aqui só se decide, fibra a fibra, o brilho, a largura e o tracejado.
      if (this.geoSuja || this.gl.nFibras !== arestas.length) { this.gl.geometria(arestas); this.geoSuja = false; }
      const est = this.gl.estado;
      for (let i = 0, j = 0; i < arestas.length; i++, j += 4) {
        const e = arestas[i];
        if (e.brilho > 0.002) e.brilho *= 0.965; else e.brilho = 0;
        const acesa = foco ? foco.has(e.origem) && foco.has(e.destino) : false;
        if (ocultos.has(e.de.tipo) || ocultos.has(e.para.tipo) || (e.guia && !acesa)) { est[j] = 0; continue; }
        const basico = e.ao_vivo ? .5 : e.agente ? .2 : .12;
        const alfa = foco ? (acesa ? .6 : basico * .2) : basico + e.brilho * .45;
        const largura = acesa ? 1.9 : 1.1 + e.brilho * 1.2 + (e.ao_vivo ? .6 : 0);
        est[j] = Math.max(1, Math.min(255, Math.round(alfa * 255)));
        est[j + 1] = Math.min(255, Math.round(largura / 4 * 255));
        est[j + 2] = e.ao_vivo ? 255 : 0;
      }
      this.gl.desenhar({ x: vx, y: vy, z, dpr, traco: t * 40 * res });
    } else {
      tras.globalCompositeOperation = "lighter";
      this.fibras2d(tras, foco, z, t * res, jx0, jy0, jx1, jy1);
      tras.globalCompositeOperation = "source-over";
      tras.globalAlpha = 1;
    }

    // ---- impulsos correndo pelas fibras, com rastro
    const vivos = [];
    for (const imp of this.impulsos) {
      const k = (agora - imp.ini) / imp.dur;
      if (k >= 1) { this.chegou(imp); continue; }
      if (!visivel(imp.de) || !visivel(imp.para)) continue;
      vivos.push(imp);
      const fib = imp.e, a = fib.de, b = fib.para, ida = imp.de === a;
      const kc = 0.18 * (fib.sinal || 1), ccx = (a.x + b.x) / 2 - (b.y - a.y) * kc, ccy = (a.y + b.y) / 2 + (b.x - a.x) * kc;
      let q = ida ? k : 1 - k, u = 1 - q;
      const hx = u * u * a.x + 2 * u * q * ccx + q * q * b.x, hy = u * u * a.y + 2 * u * q * ccy + q * q * b.y;
      if (hx < jx0 || hx > jx1 || hy < jy0 || hy > jy1) continue;
      ctx.fillStyle = imp.cor;
      for (let i = 6; i >= 1; i--) {
        q = Math.max(0, k - i * 0.025); if (!ida) q = 1 - q; u = 1 - q;
        ctx.globalAlpha = .5 * (1 - i / 7);
        ctx.beginPath(); ctx.arc(u * u * a.x + 2 * u * q * ccx + q * q * b.x, u * u * a.y + 2 * u * q * ccy + q * q * b.y, (2.1 - i * .2) / raizZ, 0, 6.28); ctx.fill();
      }
      ctx.globalAlpha = .95; ctx.fillStyle = "#ffffff";
      ctx.beginPath(); ctx.arc(hx, hy, 2.6 / raizZ, 0, 6.28); ctx.fill();
      ctx.globalAlpha = .5;
      ctx.drawImage(this.halo(imp.cor), hx - 13, hy - 13, 26, 26);
    }
    this.impulsos = vivos;

    // ---- halo de cada neurônio (cresce quando ele dispara)
    for (const [cor, lista] of this.porCor) {
      const imagem = this.halo(cor);
      for (const n of lista) {
      if (ocultos.has(n.tipo)) continue;
      n.brilho = Math.min(1, n.brilho + 0.03);
      if (n.tipo === "pendente") continue;
      n.act *= 0.955; n.pot *= 0.985;
      const raio = n.r * (3.2 + n.act * 4) * (this.sobre === n.id ? 1.3 : 1);
      if (n.x + raio < jx0 || n.x - raio > jx1 || n.y + raio < jy0 || n.y - raio > jy1) continue;
      const apagado = foco && !foco.has(n.id);
      ctx.globalAlpha = Math.min(1, ((apagado ? .04 : .2) + n.act * .5) * n.brilho);
      ctx.drawImage(imagem, n.x - raio, n.y - raio, raio * 2, raio * 2);
      }
    }

    // ---- anéis: onde um agente acabou de mexer
    this.aneis = this.aneis.filter(p => agora - p.t0 < 1600);
    for (const p of this.aneis) {
      const k = (agora - p.t0) / 1600;
      for (const atraso of [0, .25]) {
        const q = limitar(k - atraso, 0, 1);
        if (!q) continue;
        ctx.globalAlpha = (1 - q) * .9; ctx.strokeStyle = p.cor; ctx.lineWidth = 2.5 * (1 - q) + .5;
        ctx.beginPath(); ctx.arc(p.n.x, p.n.y, p.n.r + q * 70, 0, 6.28); ctx.stroke();
      }
    }
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = "source-over";

    // ---- neurônios: corpo e dendritos (pré-desenhados), balançando de leve
    const dz = dpr * z, ex = dpr * vx, ey = dpr * vy;
    const perto = dz > 0.95; // com zoom, vale o atlas de resolução alta
    this.prepararAtlas(ocultos);
    let naBase = false, alfa = -1;
    for (const n of this.nos.values()) {
      if (ocultos.has(n.tipo)) continue;
      const apagado = foco && !foco.has(n.id);
      if (n.tipo === "pendente") {
        // nota citada que ainda não existe: um neurônio fantasma
        if (n.x < jx0 || n.x > jx1 || n.y < jy0 || n.y > jy1) continue;
        if (!naBase) { base(); naBase = true; } // o fantasma é desenhado nas medidas do mundo, não nas do neurônio anterior
        ctx.globalAlpha = alfa = (apagado ? .15 : .55) * n.brilho;
        ctx.setLineDash([2.5, 2.5]); ctx.strokeStyle = "#8b95aa"; ctx.lineWidth = 1.2;
        ctx.beginPath(); ctx.arc(n.x, n.y, n.r * 1.4, 0, 6.28); ctx.stroke(); ctx.setLineDash([]);
        continue;
      }
      const s = this.neuronio(n, perto, true);
      if (!s) continue; // o desenho dele entra no atlas num dos próximos quadros
      const escala = (1 + n.act * .12 + (n.tipo === "agente" ? Math.sin(t * 2.4 + n.fase) * .05 * res : 0)) * (this.sobre === n.id ? 1.18 : 1);
      const meio = s.tam / 2 * escala;
      if (n.x + meio < jx0 || n.x - meio > jx1 || n.y + meio < jy0 || n.y - meio > jy1) continue;
      const a = (apagado ? .22 : 1) * n.brilho;
      if (a !== alfa) ctx.globalAlpha = alfa = a;
      if (meio * dz < 16 && n.tipo !== "agente") {
        // neurônio com menos de 32 pontos na tela (cérebro grande visto de longe): o balanço de 3 graus mexe menos de 1 ponto, e sem
        // ele o neurônio é desenhado direto, sem mudar a transformação do quadro para cada um (era 1/4 do custo do quadro)
        if (!naBase) { base(); naBase = true; }
        ctx.drawImage(s.canvas, s.x, s.y, s.lado, s.lado, n.x - meio, n.y - meio, meio * 2, meio * 2);
        continue;
      }
      // a posição, o balanço e a escala numa conta só (sem save/restore por neurônio)
      const giro = Math.sin(t * .5 + n.fase) * .05 * res, co = Math.cos(giro) * dz * escala, si = Math.sin(giro) * dz * escala;
      ctx.setTransform(co, si, -si, co, dz * n.x + ex, dz * n.y + ey);
      naBase = false;
      ctx.drawImage(s.canvas, s.x, s.y, s.lado, s.lado, -s.tam / 2, -s.tam / 2, s.tam, s.tam);
      if (n.tipo === "agente") {
        base(); naBase = true;
        const r = n.r * 1.9 + Math.sin(t * 2.4 + n.fase) * 2 * res;
        ctx.strokeStyle = rgba(n.cor, .55 + Math.sin(t * 2.4 + n.fase) * .3 * res); ctx.lineWidth = 1.6;
        ctx.beginPath(); ctx.arc(n.x, n.y, r, 0, 6.28); ctx.stroke();
        if (["pensando", "trabalhando"].includes(n.estado)) {
          const a0 = t * 4 * res;
          ctx.strokeStyle = n.cor; ctx.lineWidth = 2;
          ctx.beginPath(); ctx.arc(n.x, n.y, r + 6, a0, a0 + Math.PI * 1.2); ctx.stroke();
        }
      }
    }
    base();
    this.construirPerto();

    // ---- rótulos: só os que cabem na tela; os mais importantes primeiro, e quem colide com um já desenhado
    // fica para quando aproximar
    ctx.textAlign = "center"; ctx.textBaseline = "top";
    const candidatos = this.candidatos; candidatos.length = 0;
    for (const n of this.nos.values()) {
      if (ocultos.has(n.tipo)) continue;
      const emFoco = foco ? foco.has(n.id) : false;
      const mostra = n.tipo === "agente" || emFoco || z > 1.15 || n.grau >= 5 || n.tipo === "sistema" || n.tipo === "padrao";
      if (!mostra || (foco && !emFoco)) continue;
      if (n.x < jx0 - 120 || n.x > jx1 + 120 || n.y < jy0 - 40 || n.y > jy1) continue;
      n.pesoRotulo = (n.id === this.sobre ? 1e6 : 0) + (n.tipo === "agente" ? 1e5 : 0) + (emFoco ? 1e4 : 0) + n.grau;
      n.emFoco = emFoco;
      candidatos.push(n);
    }
    candidatos.sort((a, b) => b.pesoRotulo - a.pesoRotulo);
    const ocupados = this.ocupados; ocupados.length = 0;
    let fonteAtual = "";
    for (const n of candidatos) {
      const emFoco = n.emFoco, forte = n.tipo === "agente" || emFoco;
      const texto = n.tipo === "agente" ? `${n.titulo} · ${nomeModelo(n.modelo, n.provedor)}`
        : ["chamado", "tabela", "pendente"].includes(n.tipo) ? n.id : encurtarRotulo(n.titulo);
      const tam = (n.tipo === "agente" ? 12.5 : emFoco ? 12 : 11) / raizZ;
      // a largura do texto é medida uma vez só (numa letra de 100 px) e guardada no neurônio
      if (n.rotTexto !== texto) { n.rotTexto = texto; n.larg5 = n.larg6 = 0; }
      const campo = forte ? "larg6" : "larg5";
      if (!n[campo]) { ctx.font = `${forte ? 650 : 500} 100px "Segoe UI Variable Text", "Segoe UI", sans-serif`; fonteAtual = ""; n[campo] = ctx.measureText(texto).width / 100; }
      const y = n.y + n.r * 2.1, larg = n[campo] * tam, folga = 3 / z;
      const x0 = n.x - larg / 2 - folga, y0 = y - folga, x1 = n.x + larg / 2 + folga, y1 = y + tam * 1.25 + folga;
      if (n.id !== this.sobre) {
        let bate = false;
        for (let i = 0; i < ocupados.length; i += 4) if (x0 < ocupados[i + 2] && x1 > ocupados[i] && y0 < ocupados[i + 3] && y1 > ocupados[i + 1]) { bate = true; break; }
        if (bate) continue;
      }
      ocupados.push(x0, y0, x1, y1);
      const fonte = `${forte ? 650 : 500} ${tam}px "Segoe UI Variable Text", "Segoe UI", sans-serif`;
      if (fonte !== fonteAtual) { ctx.font = fonte; fonteAtual = fonte; }
      ctx.globalAlpha = n.brilho;
      ctx.lineWidth = 3.5 / raizZ;
      ctx.strokeStyle = "rgba(4,6,10,.92)";
      ctx.strokeText(texto, n.x, y);
      ctx.fillStyle = forte ? "#ffffff" : "#c9d1e2";
      ctx.fillText(texto, n.x, y);
    }
    ctx.globalAlpha = 1;
  }

  // ---------------------------------------------------------------- interação

  noPonto(cx, cy) {
    const x = (cx - this.v.x) / this.v.z, y = (cy - this.v.y) / this.v.z;
    let melhor = null, dist = Infinity;
    for (const n of this.nos.values()) {
      if (this.ocultos.has(n.tipo)) continue;
      const d = Math.hypot(n.x - x, n.y - y);
      if (d < Math.max(n.r * 1.7, 10 / this.v.z) && d < dist) { melhor = n; dist = d; }
    }
    return melhor;
  }

  instalar() {
    const tela = this.tela;
    let gesto = null;
    tela.addEventListener("pointerdown", e => {
      const n = this.noPonto(e.clientX, e.clientY);
      tela.setPointerCapture(e.pointerId);
      gesto = n
        ? { tipo: "no", n, x: e.clientX, y: e.clientY, moveu: false }
        : { tipo: "pan", x: e.clientX, y: e.clientY, vx: this.v.x, vy: this.v.y, moveu: false };
      if (n) n.preso = true;
      tela.classList.add("arrastando");
    });
    tela.addEventListener("pointermove", e => {
      this.mouse = { x: e.clientX, y: e.clientY };
      if (gesto) {
        const dx = e.clientX - gesto.x, dy = e.clientY - gesto.y;
        if (Math.abs(dx) + Math.abs(dy) > 3) gesto.moveu = true;
        if (gesto.tipo === "pan") { this.v.x = gesto.vx + dx; this.v.y = gesto.vy + dy; }
        else if (gesto.n.tipo !== "agente") {
          gesto.n.x = (e.clientX - this.v.x) / this.v.z;
          gesto.n.y = (e.clientY - this.v.y) / this.v.z;
          this.geoSuja = true;
          this.calor = Math.max(this.calor, 0.25);
        }
        return;
      }
      const n = this.noPonto(e.clientX, e.clientY);
      this.sobre = n ? n.id : null;
      tela.classList.toggle("sobre", !!n);
      this.dica(n, e.clientX, e.clientY);
    });
    tela.addEventListener("pointerup", () => {
      if (!gesto) return;
      tela.classList.remove("arrastando");
      if (gesto.tipo === "no") {
        gesto.n.preso = false;
        if (!gesto.moveu) {
          this.selecionado = gesto.n.id;
          gesto.n.refr = 0;
          this.disparar(gesto.n, 1.3, null, 400);
          if (gesto.n.tipo === "agente") this.aoAgente(gesto.n.id.slice("sessao:".length));
          else this.aoAbrir(gesto.n.id);
        }
      } else if (!gesto.moveu) {
        this.selecionado = null;
      }
      gesto = null;
    });
    tela.addEventListener("pointerleave", () => { this.sobre = null; this.dica(null); });
    tela.addEventListener("wheel", e => {
      e.preventDefault();
      const f = Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0016));
      const z = limitar(this.v.z * f, 0.15, 4), k = z / this.v.z;
      this.v.x = e.clientX - (e.clientX - this.v.x) * k;
      this.v.y = e.clientY - (e.clientY - this.v.y) * k;
      this.v.z = z;
    }, { passive: false });
    window.addEventListener("resize", () => this.redimensionar());
  }

  dica(n) {
    const caixa = document.getElementById("cerebro-info");
    if (!n) {
      caixa.dataset.sobre = "";
      this.mostrarResumo();
      return;
    }
    caixa.dataset.sobre = "1";
    const tipo = n.tipo === "agente" ? `Agente · ${nomeModelo(n.modelo, n.provedor)} · ${n.estado || ""}` : `${NOME_TIPO_UM[n.tipo] || n.tipo} · ${n.id}`;
    caixa.replaceChildren();
    const b = document.createElement("b");
    b.textContent = n.titulo || n.id;
    caixa.append(b, document.createTextNode(`${tipo}${n.situacao ? " · " + n.situacao : ""} · ${this.vizinhos.get(n.id)?.size || 0} ligações`));
  }

  mostrarResumo() {
    const caixa = document.getElementById("cerebro-info");
    if (caixa.dataset.sobre === "1") return;
    const notas = [...this.nos.values()].filter(n => n.tipo !== "agente" && n.tipo !== "pendente").length;
    const pendentes = [...this.nos.values()].filter(n => n.tipo === "pendente").length;
    caixa.replaceChildren();
    const b = document.createElement("b");
    b.textContent = `${notas} ${notas === 1 ? "nota" : "notas"} · ${this.arestas.length} ${this.arestas.length === 1 ? "ligação" : "ligações"}`;
    caixa.append(b, document.createTextNode(`${pendentes} a documentar`));
  }
}

function encurtarRotulo(t) {
  t = t || "";
  return t.length > 34 ? t.slice(0, 33) + "…" : t;
}
