// Widget do uso do PLANO de cada CLI: canto superior esquerdo, logo abaixo da barra flutuante (na faixa livre entre
// ela e o conteúdo das vistas, para não cobrir nenhum controle). Retraído: o % da semana (ou da janela mais longa)
// de cada CLI. Expandido: a janela curta e a semana de cada um, os tokens do dia e da semana e "sem dado" onde não
// há fonte. Lembra se estava aberto (localStorage). Os números vêm de GET /api/uso-plano e do aviso "uso-plano".

import { el, api } from "./util.js";
import { tokens } from "./uso.js";
import { COR_AGENTE } from "./contas.js";

const CHAVE = "engram.usoPlano.aberto";
const CURTO = { claude: "Claude", codex: "Codex", antigravity: "Agy", opencode: "OpenCode" };

const nivel = p => (p >= 95 ? "vermelho" : p >= 80 ? "ambar" : "");
const n1 = v => (Math.round(v * 10) / 10).toString().replace(".", ",");

/** A janela que o widget retraído mostra: a semana; sem ela, a mais longa. */
function principal(janelas) {
  if (!janelas?.length) return null;
  return janelas.find(j => j.rotulo === "semana") || [...janelas].sort((a, b) => (b.minutos || 0) - (a.minutos || 0))[0];
}

/** "renova hoje 14:30", "renova qua 05:11", "renova 17/12". */
function quandoRenova(iso) {
  if (!iso) return "";
  const d = new Date(iso), agora = new Date();
  const hora = d.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });
  const dias = (new Date(d.getFullYear(), d.getMonth(), d.getDate()) - new Date(agora.getFullYear(), agora.getMonth(), agora.getDate())) / 86_400_000;
  if (dias <= 0) return `renova hoje ${hora}`;
  if (dias === 1) return `renova amanhã ${hora}`;
  if (dias < 7) return `renova ${d.toLocaleDateString("pt-BR", { weekday: "short" }).replace(".", "")} ${hora}`;
  return `renova ${d.toLocaleDateString("pt-BR", { day: "2-digit", month: "2-digit" })}`;
}

function haQuanto(iso) {
  if (!iso) return "";
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (!(s >= 0)) return "";
  if (s < 90) return "visto agora";
  if (s < 3600) return `visto há ${Math.round(s / 60)} min`;
  if (s < 86400) return `visto há ${Math.round(s / 3600)} h`;
  return `visto há ${Math.round(s / 86400)} dias`;
}

export class WidgetPlano {
  constructor() {
    this.resumo = { clis: [] };
    this.aberto = (() => { try { return localStorage.getItem(CHAVE) === "1"; } catch { return false; } })();
    this.raiz = el("div", { class: "uso-plano", role: "region", "aria-label": "Uso do plano de cada agente" });
    document.body.append(this.raiz);
    this.desenhar();
    this.carregar();
    this.posicionar();
    const topo = document.querySelector(".topo");
    if (topo && "ResizeObserver" in window) new ResizeObserver(() => this.posicionar()).observe(topo);
    window.addEventListener("resize", () => this.posicionar());
    // fora do widget ou Esc: retrai
    document.addEventListener("pointerdown", e => { if (this.aberto && !this.raiz.contains(e.target)) this.alternar(false); });
    document.addEventListener("keydown", e => { if (e.key === "Escape" && this.aberto) this.alternar(false); });
    // os "visto há" e "renova" envelhecem: redesenha a cada minuto
    setInterval(() => this.desenhar(), 60_000);
  }

  async carregar() {
    try { this.resumo = await api("/api/uso-plano"); this.desenhar(); } catch { /* fica com o que tinha */ }
  }

  aoVivo(m) { if (m?.resumo) { this.resumo = m.resumo; this.desenhar(); } }

  /** Logo abaixo da barra flutuante, alinhado à esquerda dela (a barra muda de tamanho com a janela). */
  posicionar() {
    const topo = document.querySelector(".topo");
    if (!topo) return;
    const r = topo.getBoundingClientRect();
    this.raiz.style.top = `${Math.round(r.bottom + 1)}px`; // a faixa entre a barra (≈62) e o conteúdo das vistas (84)
    this.raiz.style.left = `${Math.max(14, Math.round(r.left))}px`;
  }

  alternar(abrir = !this.aberto) {
    this.aberto = abrir;
    try { localStorage.setItem(CHAVE, abrir ? "1" : "0"); } catch { /* sem armazenamento */ }
    if (abrir) api("/api/uso-plano/atualizar", { method: "POST" }).catch(() => {});
    this.desenhar();
  }

  desenhar() {
    const clis = this.resumo?.clis || [];
    this.raiz.classList.toggle("aberto", this.aberto);
    const pilula = el("button", { class: "up-pilula", type: "button", title: this.aberto ? "Recolher o uso do plano" : "Uso do plano de cada agente (clique para abrir)", "aria-expanded": String(this.aberto), onclick: () => this.alternar() },
      ...(clis.length ? clis.map(c => {
        const p = principal(c.janelas);
        // sem limite conhecido (OpenCode grátis): os tokens de hoje, em cinza
        const hoje = !p && c.tokens?.hoje?.respostas ? tokens(c.tokens.hoje.tokens) : null;
        return el("span", { class: `up-item ${p ? nivel(p.usado) : "sem"}`, style: { "--cor": COR_AGENTE[c.id] || "#9aa" },
          title: p ? `${c.nome}: ${n1(p.usado)}% da ${p.rotulo} usado` : hoje ? `${c.nome}: ${hoje} tokens hoje (o limite não é publicado)` : `${c.nome}: sem dado do limite` },
          el("i", { class: "up-ponto" }), el("span", { text: CURTO[c.id] || c.nome }), el("b", { text: p ? `${Math.round(p.usado)}%` : hoje ? `${hoje} tk` : "—" }));
      }) : [el("span", { class: "up-item sem", text: "Uso do plano" })]),
      el("span", { class: "up-seta", text: this.aberto ? "▴" : "▾" }));
    const filhos = [pilula];
    if (this.aberto) filhos.push(this.cartao(clis));
    this.raiz.replaceChildren(...filhos);
  }

  cartao(clis) {
    return el("div", { class: "up-cartao" },
      el("div", { class: "up-titulo" }, el("span", { text: "Uso do plano" }), el("small", { text: "quanto da cota da conta já foi usado" })),
      ...clis.map(c => this.linha(c)),
      el("p", { class: "up-nota", text: "Os números são os que cada agente grava ou mostra neste computador; o Engram não consulta a conta. Tokens: só das janelas do Engram (OpenCode: todas as sessões)." }));
  }

  linha(c) {
    const js = c.janelas || [];
    const semana = js.find(j => j.rotulo === "semana");
    const curtas = js.filter(j => j !== semana && (j.minutos || 0) < 10080);
    const longas = js.filter(j => j !== semana && !curtas.includes(j));
    const tk = t => (t?.respostas ? `${tokens(t.tokens)} tokens` : "");
    // uma linha: rótulo, barra (ou "sem dado"), % e, embaixo, a renovação e os tokens
    const linhaDe = (rot, j, t, extra = "") => {
      const detalhe = [j ? (j.renovou ? "renovou" : quandoRenova(j.renova)) : "", tk(t)].filter(Boolean).join(" · ");
      return el("div", { class: `up-janela ${j ? nivel(j.usado) : "sem"}` },
        el("span", { class: "up-rot", text: rot }),
        j ? el("span", { class: "up-trilho" }, el("i", { style: { width: `${Math.min(100, j.usado)}%` } })) : el("span", { class: "up-sd", text: "sem dado" }),
        el("b", { text: j ? `${n1(j.usado)}%${extra}` : "" }),
        detalhe ? el("small", { text: detalhe }) : null);
    };
    const nada = !js.length && !c.tokens?.hoje?.respostas && !c.tokens?.semana?.respostas;
    return el("section", { class: "up-cli", style: { "--cor": COR_AGENTE[c.id] || "#9aa" } },
      el("header", {}, el("i", { class: "up-ponto" }), el("strong", { text: c.nome }), c.plano ? el("small", { class: "up-plano", text: `plano ${c.plano}` }) : null,
        el("small", { class: "up-visto", text: haQuanto(c.visto) })),
      ...(nada ? [el("p", { class: "up-sem", text: `sem dado: ${c.semDado || "nenhuma fonte"}` })] : [
        linhaDe("Hoje", curtas[0], c.tokens?.hoje, curtas[0] ? ` (${curtas[0].rotulo})` : ""),
        linhaDe("Semana", semana, c.tokens?.semana),
        ...longas.map(j => linhaDe(j.rotulo, j, null)),
        c.semDado && !js.length ? el("p", { class: "up-sem", text: c.semDado }) : null,
        c.modelos?.length ? el("p", { class: "up-sem", text: `modelos: ${c.modelos.slice(0, 2).join(", ")}` }) : null]));
  }
}
