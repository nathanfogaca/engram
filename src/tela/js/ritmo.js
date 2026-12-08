// Ritmo das animações que não param.
//
// Uma animação que mexe em brilho, sombra, fundo ou tracejado obriga a tela a pintar de novo a cada quadro do monitor (60, 120
// ou mais vezes por segundo), mesmo andando tão devagar que o olho não vê a diferença de um quadro para o outro. Com um time
// grande trabalhando, isso sozinho derrubava a tela para 75 quadros por segundo num computador forte. Aqui essas animações
// passam a andar em 30 passos por segundo: o desenho é o mesmo (a curva de cada animação continua a dela), só que a tela é
// repintada 30 vezes por segundo em vez de 120. As que só movem, giram ou apagam (a placa de vídeo resolve sozinha, sem
// repintar) e as que já andam em passos (os bichos dos temas em pixel) ficam como estão.
//
// E todas andam no mesmo compasso: o passo de um cartão cai no mesmo quadro que o passo dos outros e o dos fios. Sem isso,
// com 16 agentes trabalhando, cada quadro do monitor tinha o passo de alguém para repintar; no compasso, a tela repinta
// 30 vezes por segundo e descansa nos outros quadros.

const RITMO = 30;
// propriedades que a placa de vídeo anima sem repintar (e os campos que não são propriedade)
const LEVES = new Set(["transform", "opacity", "translate", "scale", "rotate", "offset", "easing", "composite", "computedOffset"]);
const feitas = new WeakMap(); // animação → duração para a qual o ritmo foi calculado

/** Põe os passos da animação em cima do compasso comum (múltiplos do passo, contados do começo da página). */
function alinhar(a, passo, atraso) {
  if (a.pending) { a.ready.then(() => alinhar(a, passo, atraso), () => {}); return; }
  const t0 = a.startTime;
  if (typeof t0 !== "number" || a.playState !== "running" || a.playbackRate !== 1) return;
  const certo = Math.round((t0 + atraso) / passo) * passo - atraso;
  if (Math.abs(certo - t0) > 0.5) a.startTime = certo; // no máximo meio passo (17 ms) para lá ou para cá
}

function acertar(a) {
  if (!(a instanceof CSSAnimation) || !a.effect) return;
  const antes = feitas.get(a);
  if (antes === -1) return; // já vista: não repinta ou já anda em passos
  const t = a.effect.getTiming(), d = Number(t.duration);
  if (t.iterations !== Infinity || !(d > 0)) return;
  const n = Math.max(2, Math.round(d / 1000 * RITMO)), atraso = Number(t.delay) || 0;
  if (antes === d) { alinhar(a, d / n, atraso); return; } // já em passos: só confere o compasso (uma pausa tira do lugar)
  if (antes === undefined) {
    const q = a.effect.getKeyframes();
    const emPassos = q.length > 1 && q.slice(0, -1).every(k => /^step/.test(k.easing));
    if (emPassos || !q.some(k => Object.keys(k).some(p => !LEVES.has(p)))) { feitas.set(a, -1); return; }
  }
  feitas.set(a, d);
  a.effect.updateTiming({ easing: `steps(${n})` });
  alinhar(a, d / n, atraso);
}

function varrer() {
  if (document.hidden) return;
  for (const a of document.getAnimations()) acertar(a);
}

export function ligarRitmo() {
  // cada animação que começa (um agente ficou ocupado, um fio nasceu, o tema trocou)
  document.addEventListener("animationstart", e => {
    for (const a of e.target.getAnimations?.({ subtree: !!e.pseudoElement }) || []) acertar(a);
  }, true);
  varrer();
  // as que já estavam rodando e as que mudaram de duração sem recomeçar (o fio em uso corre mais depressa)
  setInterval(varrer, 2500);
}
