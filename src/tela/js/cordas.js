// Fio de corda por imagem (ver tranca.js), desenhado num quadro só.
//
// Antes cada pedacinho da corda era um elemento da página com a sua própria animação: um time com 18 fios tinha quase 2 mil
// animações e a tela caía para 12 quadros por segundo. Aqui todas as cordas do palco são pintadas num único <canvas>, que
// fica dentro do mundo (anda e dá zoom junto com os cartões, sem redesenhar) e cobre só a parte que está na janela, com uma
// margem. A corda corre porque o quadro é repintado de tempos em tempos, só o bastante para o olho não ver degrau (devagar
// quando a corda corre devagar ou o zoom está longe), e não a cada quadro do monitor.
//
// Não corre no modo leve, com "reduzir movimento" do sistema, nem com o palco fora da tela.

import { movimentoReduzido } from "./util.js";

const MARGEM = 220;     // px de tela pintados além da janela, para arrastar o palco sem mostrar a borda
const TETO = 9e6;       // pixels do quadro, no máximo (telas muito grandes pintam um pouco menos nítido)
const SOBRA = 1;        // px que cada pedaço avança sobre o vizinho, para a curva não abrir fresta
const NASCE = [500, 500]; // a corda de um fio novo espera e depois aparece (ms), como a linha dele
const MORRE = 450;

export class Cordas {
  constructor(palco) {
    this.palco = palco;
    this.tela = document.querySelector("#cordas");
    this.tela.cordas = this; // para a bateria de testes olhar o que está pintado
    this.ctx = this.tela.getContext("2d");
    this.fios = new Set();
    this.imagens = new Map(); // endereço → { img, pronta }
    this.tiras = new Map();   // imagem já na escala da tela
    this.q = null;            // onde o quadro está no mundo: { x, y, w, h, k } (k = pixels do quadro por px do mundo)
    this.pedido = 0;
    this.timer = 0;
    this.ultimo = 0;
    // fio que acende, nasce, some ou sai da tela: pinta de novo
    new MutationObserver(() => this.acordar()).observe(palco.gFios, { subtree: true, childList: true, attributes: true, attributeFilter: ["class"] });
    new MutationObserver(() => this.acordar()).observe(palco.raiz, { attributes: true, attributeFilter: ["class"] });
    document.addEventListener("visibilitychange", () => this.acordar());
  }

  // ---------------------------------------------------------------- quem tem corda

  /** O fio `f` passa a ter (ou muda) a corda de imagem do `estilo`, ao longo da `curva`. `ladrilhos` vem de tranca.js. */
  por(f, estilo, curva, ladrilhos) {
    const t = f.tranca;
    t.estilo = estilo;
    t.passo = ladrilhos.passo;
    t.lista = ladrilhos.lista;
    let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
    for (const p of t.lista) {
      const rad = p.graus * Math.PI / 180;
      p.cos = Math.cos(rad); p.sin = Math.sin(rad);
      if (p.x < x1) x1 = p.x; if (p.x > x2) x2 = p.x;
      if (p.y < y1) y1 = p.y; if (p.y > y2) y2 = p.y;
    }
    const folga = estilo.altura + t.passo + (estilo.ponta ? estilo.ponta.largura : 0);
    t.caixa = { x1: x1 - folga, y1: y1 - folga, x2: x2 + folga, y2: y2 + folga };
    // uma imagem em cada ponta do fio (conector), deitada na direção em que o fio sai do cartão e sempre de pé
    t.pontas = !estilo.ponta ? [] : [[curva.pa, curva.c1], [curva.pb, curva.c2]].map(([p, c]) => {
      let rad = Math.atan2(c.y - p.y, c.x - p.x);
      const vira = rad > Math.PI / 2 || rad < -Math.PI / 2;
      if (vira) rad += rad > 0 ? -Math.PI : Math.PI;
      return { x: p.x, y: p.y, cos: Math.cos(rad), sin: Math.sin(rad), dx: vira ? -estilo.ponta.largura : 0 };
    });
    if (t.fase === undefined) {
      t.fase = 0;
      if (f.g.classList.contains("nascendo") && !movimentoReduzido) t.nasceEm = performance.now();
    }
    if (!f.cordaOuve) {
      f.cordaOuve = true;
      f.alvo.addEventListener("pointerenter", () => { f.cordaSobre = true; this.acordar(); });
      f.alvo.addEventListener("pointerleave", () => { f.cordaSobre = false; this.acordar(); });
    }
    this.fios.add(f);
    this.imagem(estilo.imagem);
    if (estilo.ponta) this.imagem(estilo.ponta.imagem);
    this.acordar();
  }

  tirar(f) {
    if (this.fios.delete(f)) this.acordar();
  }

  imagem(endereco) {
    let i = this.imagens.get(endereco);
    if (!i) {
      i = { img: new Image(), pronta: false };
      i.img.onload = () => { i.pronta = true; this.acordar(); };
      i.img.src = endereco;
      this.imagens.set(endereco, i);
    }
    return i;
  }

  /** A imagem já no tamanho em que vai para a tela (larg × alt px do mundo, na escala k): reduzir uma vez sai mais nítido e mais barato. */
  tira(endereco, larg, alt, k) {
    const i = this.imagem(endereco);
    if (!i.pronta) return null;
    const chave = `${endereco}|${larg.toFixed(1)}|${alt}`;
    let c = this.tiras.get(chave);
    if (!c) {
      c = document.createElement("canvas");
      c.width = Math.max(1, Math.min(i.img.naturalWidth, Math.round(larg * k)));
      c.height = Math.max(1, Math.min(i.img.naturalHeight, Math.round(alt * k)));
      const x = c.getContext("2d");
      x.imageSmoothingQuality = "high";
      x.drawImage(i.img, 0, 0, c.width, c.height);
      this.tiras.set(chave, c);
    }
    return c;
  }

  // ---------------------------------------------------------------- onde o quadro fica

  /** A janela (mais a margem) em px do mundo, para uma vista { x, y, z }. */
  janela(v, margem = MARGEM) {
    return { x: (-margem - v.x) / v.z, y: (-margem - v.y) / v.z, w: (innerWidth + 2 * margem) / v.z, h: (innerHeight + 2 * margem) / v.z };
  }

  /** Põe o quadro cobrindo a janela (e também a vista `de`, quando o palco vai deslizar de uma para a outra) e pinta. */
  colocar(de = null) {
    if (!this.fios.size) return this.soltar();
    const v = this.palco.v, dpr = devicePixelRatio || 1;
    let r = this.janela(v), z = v.z;
    if (de) {
      const a = this.janela(de), x = Math.min(a.x, r.x), y = Math.min(a.y, r.y);
      r = { x, y, w: Math.max(a.x + a.w, r.x + r.w) - x, h: Math.max(a.y + a.h, r.y + r.h) - y };
      z = Math.max(z, de.z);
    }
    const k = Math.min(z * dpr, Math.sqrt(TETO / (r.w * r.h)));
    const w = Math.max(1, Math.ceil(r.w * k)), h = Math.max(1, Math.ceil(r.h * k));
    if (this.tela.width !== w || this.tela.height !== h) {
      this.tela.width = w; this.tela.height = h;
      this.tela.style.width = `${w}px`; this.tela.style.height = `${h}px`;
    }
    if (!this.q || Math.abs(this.q.k / k - 1) > .001) this.tiras.clear();
    this.q = { x: r.x, y: r.y, w: r.w, h: r.h, k, exato: !de };
    this.tela.style.transform = `translate(${r.x}px, ${r.y}px) scale(${1 / k})`;
    this.tela.hidden = false;
    this.desenhar(performance.now());
  }

  /** Sem corda nenhuma na tela, o quadro não ocupa memória. */
  soltar() {
    if (!this.q) return;
    this.q = null;
    this.tela.width = this.tela.height = 1;
    this.tela.hidden = true;
    this.tiras.clear();
  }

  /** A vista do palco mudou (arrasto, zoom, janela de outro tamanho). `animado`: o palco desliza até lá em 0,7 s. */
  aoVer(animado, de) {
    if (!this.fios.size) return;
    if (animado && !movimentoReduzido) {
      // durante o deslize o quadro cobre a saída e a chegada; no fim volta ao tamanho exato, nítido
      this.colocar(de);
      clearTimeout(this.tDeslize);
      this.tDeslize = setTimeout(() => { this.tDeslize = 0; this.colocar(); }, 800);
      return;
    }
    if (this.tDeslize) return;
    const q = this.q, v = this.palco.v, j = this.janela(v, 8), dpr = devicePixelRatio || 1;
    const cobre = q && j.x >= q.x && j.y >= q.y && j.x + j.w <= q.x + q.w && j.y + j.h <= q.y + q.h;
    const nitido = q && q.k / (v.z * dpr) > .72 && q.k / (v.z * dpr) < 1.6;
    if (!cobre || !nitido) this.colocar();
  }

  /** O gesto acabou: o quadro volta a ficar centrado na janela e na escala exata. */
  assentar() {
    if (!this.fios.size || this.tDeslize) return;
    const q = this.q, r = this.janela(this.palco.v), dpr = devicePixelRatio || 1;
    if (!q || !q.exato || Math.abs(q.k / (this.palco.v.z * dpr) - 1) > .001 || Math.abs(q.x - r.x) * q.k > MARGEM / 2 || Math.abs(q.y - r.y) * q.k > MARGEM / 2
      || Math.abs(q.w - r.w) * q.k > 2 || Math.abs(q.h - r.h) * q.k > 2) this.colocar();
  }

  // ---------------------------------------------------------------- pintar

  /** Pede uma pintura no próximo quadro do monitor (vários pedidos viram uma pintura só). */
  acordar() {
    if (this.pedido) return;
    clearTimeout(this.timer); this.timer = 0;
    this.pedido = requestAnimationFrame(agora => { this.pedido = 0; this.quadro(agora); });
  }

  parada() {
    return movimentoReduzido || document.documentElement.hasAttribute("data-leve");
  }

  quadro(agora) {
    for (const f of this.fios) if (!f.g.isConnected || f.tranca?.tipo !== "imagem") this.fios.delete(f);
    if (!this.fios.size) return this.soltar();
    if (!this.q) this.colocar();
    const visivel = !document.hidden && !this.palco.raiz.classList.contains("oculta");
    const parada = this.parada(), dt = Math.min(250, Math.max(0, agora - (this.ultimo || agora))) / 1000;
    this.ultimo = agora;
    let vmax = 0, mudando = false, ativo = false;
    for (const f of this.fios) {
      const t = f.tranca, cl = f.g.classList;
      if (cl.contains("morrendo")) { t.morreEm ??= agora; mudando = true; }
      if (t.nasceEm && (agora - t.nasceEm > NASCE[0] + NASCE[1] || !cl.contains("nascendo"))) t.nasceEm = 0;
      if (t.nasceEm) { mudando = true; continue; } // a corda de um fio novo só corre depois de aparecer
      if (parada) continue;
      const usando = cl.contains("ativo"), v = usando ? t.estilo.velAtivo : t.estilo.vel;
      t.fase += v * dt;
      if (usando) ativo = true;
      if (v > vmax) vmax = v;
    }
    if (!visivel) { this.ultimo = 0; return; } // volta a pintar quando o palco voltar (os observadores acordam)
    this.desenhar(agora);
    // quantas pinturas por segundo: o bastante para a corda andar menos de 1 px de tela por pintura
    const hz = mudando ? 60 : vmax ? Math.min(ativo ? 60 : 30, Math.max(4, vmax * this.q.k / .9)) : 0;
    if (hz) this.timer = setTimeout(() => { this.timer = 0; this.acordar(); }, Math.max(0, 1000 / hz - 6));
    else this.ultimo = 0;
  }

  desenhar(agora) {
    const q = this.q, ctx = this.ctx;
    if (!q) return;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.tela.width, this.tela.height);
    for (const f of this.fios) {
      const t = f.tranca;
      if (!t?.lista || !f.g.isConnected) continue;
      const c = t.caixa;
      if (c.x2 < q.x || c.y2 < q.y || c.x1 > q.x + q.w || c.y1 > q.y + q.h) continue;
      let alfa = 1;
      if (t.nasceEm) alfa = Math.min(1, Math.max(0, (agora - t.nasceEm - NASCE[0]) / NASCE[1]));
      if (t.morreEm) alfa *= Math.max(0, 1 - (agora - t.morreEm) / MORRE);
      if (alfa <= 0) continue;
      const e = t.estilo, tira = this.tira(e.imagem, 3 * e.periodo, e.altura, q.k);
      if (!tira) continue;
      ctx.globalAlpha = alfa;
      this.pintar(t, tira, SOBRA);
      // fio em uso ou com o mouse em cima: a corda clareia (soma um pouco dela mesma, sem a sobra para a emenda não marcar)
      if ((f.cordaSobre || f.g.classList.contains("ativo")) && e.brilho > 1) {
        ctx.globalCompositeOperation = "lighter";
        ctx.globalAlpha = alfa * (e.brilho - 1);
        this.pintar(t, tira, 0);
        ctx.globalCompositeOperation = "source-over";
        ctx.globalAlpha = alfa;
      }
      if (t.pontas.length) {
        const p = e.ponta, img = this.tira(p.imagem, p.largura, p.altura, q.k);
        if (img) for (const o of t.pontas) {
          ctx.setTransform(o.cos * q.k, o.sin * q.k, -o.sin * q.k, o.cos * q.k, (o.x - q.x) * q.k, (o.y - q.y) * q.k);
          ctx.drawImage(img, o.dx, -p.altura / 2, p.largura, p.altura);
        }
      }
    }
    ctx.globalAlpha = 1;
  }

  /**
   * Os pedaços de uma corda. A imagem tem três trechos iguais lado a lado; cada pedaço mostra a fatia dele do trecho,
   * deslocada pela fase (o quanto a corda já correu). Fio que corre da direita para a esquerda tem os pedaços de pé
   * (meia volta) e a fase ao contrário, para a luz da corda continuar vindo de cima e ela correr para o mesmo lado.
   */
  pintar(t, tira, sobra) {
    const q = this.q, ctx = this.ctx, k = q.k, e = t.estilo, fatias = e.fatias, passo = t.passo, P = passo * fatias, alt = e.altura;
    const fx = tira.width / (3 * P), larg = passo + 2 * sobra, fase = t.fase % P, n = t.lista.length;
    const x1 = q.x - larg, y1 = q.y - larg, x2 = q.x + q.w + larg, y2 = q.y + q.h + larg;
    for (let i = 0; i < n; i++) {
      const p = t.lista[i];
      if (p.x < x1 || p.y < y1 || p.x > x2 || p.y > y2) continue;
      const j = p.invertido ? fatias - 1 - i % fatias : i % fatias;
      let u = (j * passo + SOBRA - sobra + (p.invertido ? fase : -fase)) % P;
      if (u < 0) u += P;
      ctx.setTransform(p.cos * k, p.sin * k, -p.sin * k, p.cos * k, (p.x - q.x) * k, (p.y - q.y) * k);
      ctx.drawImage(tira, u * fx, 0, larg * fx, tira.height, -larg / 2, -alt / 2, larg, alt);
    }
  }
}
