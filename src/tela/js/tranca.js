// Fio de corda: em vez de uma linha só, o fio pode ser uma imagem de corda repetida ao longo da curva, ou uma trança desenhada.
// Quem liga é o tema, pelo CSS:
//   --fio-imagem: url("...") com um trecho da corda repetido 3 vezes lado a lado (para poder correr), --fio-imagem-periodo
//   (px na tela de UM trecho), --fio-imagem-altura (px de grossura da corda) e --fio-imagem-fatias (em quantos pedaços cada
//   trecho é cortado para acompanhar a curva; padrão 1); --fio-auto-imagem (e -periodo, -altura, -fatias) para os fios das
//   automações; --fio-ponta (e -largura, -altura) para uma imagem em cada ponta do fio; --fio-vel e --fio-vel-ativo (px por
//   segundo que a corda corre, parada e em uso) e --fio-brilho (o quanto clareia em uso; padrão 1.18). A corda por imagem é
//   pintada num quadro só (js/cordas.js);
//   ou --fio-tranca (número de pernas: 2 = corda torcida, 3 = trança), --fio-tranca-passo (px de uma volta) e
//   --fio-tranca-abertura (px que cada perna abre para o lado).
// Sem essas variáveis, o fio continua a linha de sempre.

const VOLTA = Math.PI * 2;

/** Pontos da curva cúbica a cada `passo` px de comprimento, com a normal de cada um. */
function amostrar(p0, c1, c2, p3, passo) {
  const N = 96, bruto = [], acum = [0];
  let comp = 0;
  for (let i = 0; i <= N; i++) {
    const t = i / N, u = 1 - t;
    const x = u * u * u * p0.x + 3 * u * u * t * c1.x + 3 * u * t * t * c2.x + t * t * t * p3.x;
    const y = u * u * u * p0.y + 3 * u * u * t * c1.y + 3 * u * t * t * c2.y + t * t * t * p3.y;
    const dx = 3 * u * u * (c1.x - p0.x) + 6 * u * t * (c2.x - c1.x) + 3 * t * t * (p3.x - c2.x);
    const dy = 3 * u * u * (c1.y - p0.y) + 6 * u * t * (c2.y - c1.y) + 3 * t * t * (p3.y - c2.y);
    if (i) { comp += Math.hypot(x - bruto[i - 1].x, y - bruto[i - 1].y); acum.push(comp); }
    bruto.push({ x, y, dx, dy });
  }
  const n = Math.max(2, Math.round(comp / passo)), pts = [];
  let j = 0;
  for (let i = 0; i <= n; i++) {
    const s = comp * i / n;
    while (j < N - 1 && acum[j + 1] < s) j++;
    const a = bruto[j], b = bruto[j + 1], k = (s - acum[j]) / ((acum[j + 1] - acum[j]) || 1);
    const dx = a.dx + (b.dx - a.dx) * k, dy = a.dy + (b.dy - a.dy) * k, m = Math.hypot(dx, dy) || 1;
    pts.push({ x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k, nx: -dy / m, ny: dx / m, s });
  }
  return { pts, comp };
}

/**
 * Os traços da trança ao longo da curva p0-c1-c2-p3: { baixo, cima }, cada um um `d` de <path> com os pedaços das pernas
 * que passam por baixo e por cima. Desenhando `baixo` primeiro e `cima` depois, cada cruzamento sai com a perna certa na frente.
 */
export function trancar(p0, c1, c2, p3, { pernas = 3, passo = 44, abertura = 8 } = {}) {
  const { pts, comp } = amostrar(p0, c1, c2, p3, 2.5);
  // número inteiro de voltas, para a trança começar e acabar igual nas duas pontas
  const w = VOLTA * Math.max(1, Math.round(comp / passo)) / comp;
  // trança de três: a altura dá duas voltas a cada volta de lado (cada perna passa por cima de uma e por baixo da outra);
  // corda de duas: uma hélice simples
  const altura = pernas === 2 ? Math.cos : a => Math.sin(2 * a);
  const baixo = [], cima = [];
  for (let i = 0; i < pernas; i++) {
    const fase = VOLTA * i / pernas;
    let pedaco = null, lado = 0;
    for (const p of pts) {
      const a = w * p.s + fase, z = altura(a) >= 0 ? 1 : -1;
      // as pernas se juntam um pouco nas pontas, onde o fio entra no cartão
      const o = abertura * Math.sin(a) * Math.min(1, .45 + Math.min(p.s, comp - p.s) / 30);
      const ponto = `${(p.x + p.nx * o).toFixed(1)} ${(p.y + p.ny * o).toFixed(1)}`;
      if (z !== lado) {
        if (pedaco) pedaco.push("L" + ponto);
        pedaco = ["M" + ponto];
        (z > 0 ? cima : baixo).push(pedaco);
        lado = z;
      } else pedaco.push("L" + ponto);
    }
  }
  const junta = lista => lista.map(p => p.join("")).join("");
  return { baixo: junta(baixo), cima: junta(cima) };
}

/**
 * Onde pôr cada cópia de um trecho de corda para ela acompanhar a curva: { lista: [{ x, y, graus, invertido }], passo }.
 * O número de cópias é inteiro (o trecho estica ou encolhe um pouco para caber) e a imagem fica sempre de pé: quando o fio
 * corre da direita para a esquerda a cópia gira meia volta (`invertido`), para a luz da corda continuar vindo de cima.
 */
export function ladrilhar(p0, c1, c2, p3, periodo) {
  const { pts, comp } = amostrar(p0, c1, c2, p3, 2.5);
  const n = Math.max(1, Math.round(comp / periodo)), passo = comp / n, lista = [];
  for (let i = 0; i < n; i++) {
    const p = pts[Math.min(pts.length - 1, Math.round((i + .5) / n * (pts.length - 1)))];
    let graus = Math.atan2(-p.nx, p.ny) * 180 / Math.PI;
    const invertido = graus > 90 || graus < -90;
    if (invertido) graus += graus > 0 ? -180 : 180;
    lista.push({ x: p.x, y: p.y, graus, invertido });
  }
  return { lista, passo };
}

/**
 * O que o tema da tela pede para o fio (lido do CSS; guarde e leia de novo quando o tema trocar). Além do fio comum, o tema pode
 * dar outra imagem para os fios das automações (--fio-auto-imagem, -periodo, -altura, -fatias) e uma imagem para as duas pontas
 * do fio, como um conector (--fio-ponta, --fio-ponta-largura, --fio-ponta-altura).
 */
export function estiloDoFio() {
  const cs = getComputedStyle(document.documentElement), n = v => parseFloat(cs.getPropertyValue(v)) || 0;
  const url = v => (cs.getPropertyValue(v).match(/url\(\s*["']?([^"')]+)["']?\s*\)/) || [])[1] || "";
  const corda = pre => ({ imagem: url(pre + "imagem"), periodo: n(pre + "imagem-periodo") || 40, altura: n(pre + "imagem-altura") || 36, fatias: Math.max(1, Math.round(n(pre + "imagem-fatias"))) });
  const auto = corda("--fio-auto-");
  return {
    ...corda("--fio-"), auto: auto.imagem ? auto : null,
    ponta: url("--fio-ponta") ? { imagem: url("--fio-ponta"), largura: n("--fio-ponta-largura") || 40, altura: n("--fio-ponta-altura") || 24 } : null,
    pernas: Math.round(n("--fio-tranca")), passo: n("--fio-tranca-passo") || 44, abertura: n("--fio-tranca-abertura") || 8,
    // corda por imagem: quantos px por segundo ela corre (parada e com o fio em uso) e o quanto clareia em uso ou sob o mouse
    vel: n("--fio-vel"), velAtivo: n("--fio-vel-ativo") || n("--fio-vel"), brilho: n("--fio-brilho") || 1.18,
  };
}
