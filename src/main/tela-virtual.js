// Tela virtual de um terminal (xterm sem tela): é dela que sai o texto limpo do ver_tela.

const { Terminal } = require('@xterm/headless');

class TelaVirtual {
  constructor(colunas, linhas) {
    this.t = new Terminal({ cols: colunas, rows: linhas, scrollback: 3000, allowProposedApi: true });
  }
  escrever(texto) {
    try { this.t.write(texto); } catch { /* sequência estranha: só aquele trecho se perde */ }
  }
  get colunas() { return this.t.cols; }
  get linhas() { return this.t.rows; }
  redimensionar(colunas, linhas) {
    try { this.t.resize(colunas, linhas); } catch { /* ignora */ }
  }
  /**
   * As últimas `linhas` linhas com texto (as em branco do fim não contam). Lê de baixo para cima e para assim
   * que tem o que foi pedido: o vigia chama isto várias vezes por segundo para cada agente, e percorrer o
   * histórico inteiro (até 3000 linhas) a cada chamada pesava no processo principal.
   */
  texto(linhas) {
    if (!(linhas > 0)) linhas = Infinity; // sem número, a tela inteira (como sempre foi)
    const b = this.t.buffer.active;
    const ler = i => b.getLine(i)?.translateToString(true) ?? '';
    let i = b.length - 1;
    let ultima = '';
    for (; i >= 0; i--) { ultima = ler(i); if (ultima.trim()) break; }
    if (i < 0) return '';
    const saida = [ultima];
    for (i--; i >= 0 && saida.length < linhas; i--) saida.push(ler(i));
    return saida.reverse().join('\n');
  }
}

module.exports = { TelaVirtual };
