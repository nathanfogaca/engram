// O que muda de um sistema para o outro fica aqui: onde procurar os programas dos agentes e onde
// guardar o que é só desta máquina. O resto do app pergunta a este arquivo em vez de supor Windows.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const WIN = process.platform === 'win32';
const CASA = os.homedir();

/** Pasta do que é local da máquina: %LOCALAPPDATA% no Windows, ~/.local/share (XDG) fora dele. */
function pastaLocal() {
  if (WIN) return process.env.LOCALAPPDATA || path.join(CASA, 'AppData', 'Local');
  const xdg = process.env.XDG_DATA_HOME;
  return xdg && path.isAbsolute(xdg) ? xdg : path.join(CASA, '.local', 'share');
}

// Onde os instaladores dos CLIs põem o programa fora do Windows. Um app aberto pelo menu do sistema
// não lê o ~/.bashrc, então essas pastas podem não estar no PATH dele.
const PASTAS_DE_CLI = ['.local/bin', '.npm-global/bin', '.opencode/bin', '.bun/bin', '.cargo/bin', '.volta/bin', '.deno/bin']
  .map(p => path.join(CASA, p)).concat(['/usr/local/bin', '/snap/bin', '/opt/homebrew/bin']);

let pathCompleto = false;

/**
 * Aberto como AppImage, o app nasce com variáveis que apontam para dentro do próprio pacote
 * (PATH, LD_LIBRARY_PATH...). O app já carregou o que precisava; se elas seguissem para o motor e
 * para os agentes, os programas deles procurariam bibliotecas num pacote que some quando o app fecha.
 * O APPIMAGE fica: é por ele que a atualização acha o arquivo a trocar.
 */
function limparAmbienteDoAppImage() {
  const pacote = process.env.APPDIR;
  if (!pacote || !process.env.APPIMAGE) return;
  const deDentro = p => p === pacote || p.startsWith(pacote + path.sep);
  for (const nome of ['PATH', 'LD_LIBRARY_PATH', 'XDG_DATA_DIRS', 'GSETTINGS_SCHEMA_DIR', 'PYTHONPATH', 'PERLLIB', 'QT_PLUGIN_PATH', 'GST_PLUGIN_SYSTEM_PATH', 'GST_PLUGIN_SYSTEM_PATH_1_0']) {
    if (process.env[nome] === undefined) continue;
    const resto = process.env[nome].split(path.delimiter).filter(p => p && !deDentro(p));
    if (resto.length) process.env[nome] = resto.join(path.delimiter); else delete process.env[nome];
  }
  for (const nome of ['APPDIR', 'ARGV0', 'OWD']) delete process.env[nome];
}

/**
 * Fora do Windows, junta ao PATH do app o PATH do terminal da pessoa (nvm, fnm, asdf... entram por
 * lá) e as pastas dos instaladores. Uma vez só, logo na partida; se o shell demorar, segue sem ele.
 */
function completarPath() {
  if (WIN || pathCompleto) return;
  pathCompleto = true;
  limparAmbienteDoAppImage();
  const atual = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  let doShell = [];
  try {
    const shell = process.env.SHELL && path.isAbsolute(process.env.SHELL) ? process.env.SHELL : '/bin/bash';
    const saida = execFileSync(shell, ['-ilc', 'printf "\\n__ENGRAM_PATH__%s__FIM__\\n" "$PATH"'],
      { encoding: 'utf8', timeout: 4000, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, TERM: 'dumb' } });
    const m = /__ENGRAM_PATH__(.*)__FIM__/.exec(saida);
    if (m) doShell = m[1].split(path.delimiter).filter(p => path.isAbsolute(p));
  } catch { /* shell diferente, lento ou sem -i: ficam as pastas conhecidas */ }
  const vistos = new Set();
  const todas = [...atual, ...doShell, ...PASTAS_DE_CLI.filter(p => fs.existsSync(p))].filter(p => !vistos.has(p) && vistos.add(p));
  process.env.PATH = todas.join(path.delimiter);
}

function executavel(arquivo) {
  try { fs.accessSync(arquivo, fs.constants.X_OK); return fs.statSync(arquivo).isFile(); } catch { return false; }
}

/** O caminho de um programa pelo nome, como o terminal acharia (null se não houver). */
function acharNoPath(nome) {
  if (WIN) {
    try {
      const linhas = execFileSync('where.exe', [nome], { encoding: 'utf8', windowsHide: true, timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).split(/\r?\n/).map(s => s.trim()).filter(Boolean);
      return linhas.find(l => /\.exe$/i.test(l)) || linhas.find(l => /\.(cmd|bat)$/i.test(l)) || linhas[0] || null;
    } catch { return null; }
  }
  completarPath();
  if (!nome || /[\\/]/.test(nome)) return null;
  for (const pasta of String(process.env.PATH || '').split(path.delimiter)) {
    if (!pasta) continue;
    const arquivo = path.join(pasta, nome);
    if (executavel(arquivo)) return arquivo;
  }
  return null;
}

module.exports = { WIN, CASA, pastaLocal, completarPath, acharNoPath };
