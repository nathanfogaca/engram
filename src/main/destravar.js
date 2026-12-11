// As perguntas do terminal que o maestro pode responder sozinho (destravar_janela) e o Engram ao retomar.
//
// É uma lista que PERMITE: o que não estiver aqui, ninguém além da pessoa responde. Pergunta de permissão
// (usar uma ferramenta, rodar um comando, editar um arquivo), confiar numa pasta, login, termos, MCP de fora
// e as perguntas de permissão do Antigravity e do Codex nunca entram nesta lista.
//
// Cada item:
// - provedores: em que agente ela aparece;
// - reconhece(pergunta): o texto da pergunta (título e detalhe, como o lerPergunta leu da tela);
// - todas: TODAS as opções que essa pergunta tem na tela, pelo texto. Uma opção a mais ou diferente na tela
//   quer dizer que não é essa pergunta, e nada é respondido;
// - permitidas: as que podem ser escolhidas sem a pessoa, pelo texto (nunca só pelo número).

const PERMITIDAS = [
  {
    id: 'retomar-conversa',
    provedores: ['claude'],
    descricao: 'o Claude Code perguntando, ao retomar uma conversa grande, se volta a conversa inteira ou um resumo dela',
    reconhece: p => /Resuming the full session uses a lot of your usage limits/i.test(textoDa(p)),
    // a tela real (Claude Code 2.1.345, dev-2/financeiro/revisor-dev em 10/12), em cima "This session is 4h 33m old
    // and 364.2k tokens.": "> 1. Resume from summary (instant, recommended) / 2. Resume full session as-is /
    // 3. Don't ask again" e "enter to confirm · esc to cancel". As regex ancoram só o começo do rótulo (a linha pode quebrar).
    // A 3 grava a resposta na configuração global do Claude (autoCompactOfferAnswer): é só da pessoa.
    todas: [/^Resume from summary\b/i, /^Resume full session\b/i, /^Don['’]t ask (me )?again\b/i],
    permitidas: [
      { nome: 'resumo', rotulo: /^Resume from summary\b/i, explica: 'retoma de um resumo da conversa (gasta menos do plano)' },
      { nome: 'inteira', rotulo: /^Resume full session\b/i, explica: 'retoma a conversa inteira (gasta mais do plano)' },
    ],
  },
];

const textoDa = p => [p?.titulo, ...(p?.detalhe || [])].filter(Boolean).join('\n');

/**
 * A pergunta da tela (o que o lerPergunta devolve) está na lista? Devolve { item, opcoes } com as opções
 * permitidas e o número de cada uma NA TELA, ou null. Confere tudo: o provedor, o texto e o conjunto de opções.
 */
function reconhecer(pergunta, provedor) {
  if (!pergunta || !Array.isArray(pergunta.opcoes) || !pergunta.opcoes.length) return null;
  for (const item of PERMITIDAS) {
    if (!item.provedores.includes(provedor) || !item.reconhece(pergunta)) continue;
    const opcoes = pergunta.opcoes;
    // cada opção da tela tem de ser uma das esperadas, e cada esperada aparece uma vez só
    if (opcoes.length !== item.todas.length) continue;
    if (!opcoes.every(o => item.todas.filter(r => r.test(o.texto)).length === 1)) continue;
    if (!item.todas.every(r => opcoes.filter(o => r.test(o.texto)).length === 1)) continue;
    const permitidas = item.permitidas.map(pm => ({ ...pm, n: opcoes.find(o => pm.rotulo.test(o.texto)).n, texto: opcoes.find(o => pm.rotulo.test(o.texto)).texto }));
    return { item, opcoes: permitidas };
  }
  return null;
}

/** A escolha pedida (o nome, "resumo", ou o número na tela) entre as permitidas; null se não for uma delas. */
function escolher(reconhecida, pedido) {
  if (!reconhecida) return null;
  const s = String(pedido ?? '').trim().toLowerCase();
  if (!s) return null;
  return reconhecida.opcoes.find(o => o.nome === s || String(o.n) === s) || null;
}

module.exports = { PERMITIDAS, reconhecer, escolher };
