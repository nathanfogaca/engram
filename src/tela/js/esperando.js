// "Esperando você": as janelas paradas numa pergunta do terminal (permissão, confiar na pasta, diálogo do CLI).
// Um selo fixo na tela (por cima de Palco, Cérebro, Código e Fluxos) com quantas são, e uma lista com a
// pergunta inteira, a mais antiga primeiro. Clicar num item leva ao cartão e abre a Conversa, onde estão os
// botões de resposta. Não há "responder todas": cada pergunta é decidida pela pessoa, uma a uma.

import { el, api } from "./util.js";

const ESTADO = "precisa de você";

export class Esperando {
  constructor({ aoAbrir }) {
    this.aoAbrir = aoAbrir;
    this.itens = new Map(); // id -> { nome, pergunta, desde }
    this.nomes = new Map();
    this.aberta = false;
    this.selo = el("button", { type: "button", class: "esperando-selo", hidden: true, title: "Agentes parados numa pergunta do terminal", onclick: () => this.alternar() });
    this.lista = el("div", { class: "esperando-lista", hidden: true, role: "dialog", "aria-label": "Esperando você" });
    document.body.append(this.selo, this.lista);
    document.addEventListener("keydown", e => { if (e.key === "Escape" && this.aberta) this.alternar(false); });
    this.relogio = setInterval(() => { if (this.aberta) this.desenharLista(); }, 30_000);
    this.carregar();
  }

  async carregar() {
    try {
      // as janelas abertas de todos os palcos, com o estado ao vivo (o /api/sessoes traz só o que está no banco)
      const max = Number((await api("/api/palcos").catch(() => ({}))).max) || 3;
      const palcos = await Promise.all(Array.from({ length: max }, (_, i) => api(`/api/palco?palco=${i + 1}`).catch(() => ({ janelas: [] }))));
      for (const s of palcos.flatMap(p => p.janelas || [])) {
        this.nomes.set(s.id, s.nome);
        if (s.aberta && s.estado === ESTADO) this.itens.set(s.id, { pergunta: s.pergunta || null, desde: s.estado_desde || Date.now() });
      }
      this.desenhar();
    } catch { /* tenta de novo no próximo evento */ }
  }

  /** Recebe os avisos ao vivo (o mesmo fluxo do palco). */
  aoVivo(m) {
    if (m.tipo === "sessao" && m.sessao) {
      this.nomes.set(m.sessao.id, m.sessao.nome);
      if (!m.sessao.aberta && this.itens.delete(m.sessao.id)) this.desenhar();
      return;
    }
    if (m.tipo !== "evento" || !m.sessao_id) return;
    const id = m.sessao_id, item = this.itens.get(id);
    if (m.estado === ESTADO) {
      if (!item) this.itens.set(id, { pergunta: m.pergunta || null, desde: Date.now() });
      else if (m.pergunta !== undefined) {
        // outra pergunta logo em seguida (o título mudou): o "há quanto tempo" recomeça
        if (m.pergunta?.titulo && item.pergunta?.titulo && m.pergunta.titulo !== item.pergunta.titulo) item.desde = Date.now();
        item.pergunta = m.pergunta;
      }
      this.desenhar();
    } else if (m.estado && item) {
      this.itens.delete(id);
      this.desenhar();
    } else if (item && m.pergunta !== undefined && m.pergunta) {
      item.pergunta = m.pergunta;
      this.desenhar();
    }
  }

  alternar(abrir = !this.aberta) {
    this.aberta = abrir && this.itens.size > 0;
    this.lista.hidden = !this.aberta;
    this.selo.setAttribute("aria-expanded", String(this.aberta));
    if (this.aberta) this.desenharLista();
  }

  desenhar() {
    const n = this.itens.size;
    this.selo.hidden = n === 0;
    // com o selo à vista, a dica do rodapé do Palco sai e ele ocupa o lugar dela (esperando.css)
    if (n) document.documentElement.dataset.esperando = "1"; else delete document.documentElement.dataset.esperando;
    this.selo.replaceChildren(el("span", { class: "esperando-ponto" }), `${n} esperando você`);
    if (!n) this.alternar(false);
    else if (this.aberta) this.desenharLista();
  }

  desenharLista() {
    const ordem = [...this.itens].sort((a, b) => a[1].desde - b[1].desde);
    this.lista.replaceChildren(
      el("div", { class: "esperando-topo" }, el("b", { text: "Esperando você" }), el("small", { text: "a mais antiga primeiro · clique para responder na Conversa" })),
      ...ordem.map(([id, it]) => this.desenharItem(id, it)));
  }

  desenharItem(id, it) {
    const p = it.pergunta || {};
    const titulo = p.titulo || p.texto || "O agente está esperando uma resposta no terminal.";
    return el("button", { type: "button", class: "esperando-item", onclick: () => { this.alternar(false); this.aoAbrir(id); } },
      el("div", { class: "esperando-linha" }, el("b", { text: this.nomes.get(id) || "agente" }), el("small", { text: `há ${haQuanto(Date.now() - it.desde)}` })),
      el("div", { class: "esperando-pergunta", text: titulo }),
      p.detalhe?.length ? el("pre", { class: "esperando-detalhe", text: p.detalhe.join("\n") }) : null,
      p.opcoes?.length ? el("ol", { class: "esperando-opcoes" }, ...p.opcoes.map(o => el("li", { text: o.texto }))) : null,
      p.tipo === "confiar_pasta" && p.pasta ? el("small", { class: "esperando-pasta", text: p.pasta }) : null);
  }
}

function haQuanto(ms) {
  const min = Math.floor(Math.max(0, ms) / 60_000);
  if (min < 1) return "menos de 1 min";
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  return min % 60 ? `${h} h ${min % 60} min` : `${h} h`;
}
