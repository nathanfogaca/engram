// Lança um MCP stdio do Antigravity sem segredo em disco.
// O mcp_config.json da janela só diz: node lancador-mcp.js ENGRAM_MCP_<n>. A definição do servidor
// (comando, args e env, com os segredos) vem nessa variável de ambiente da janela, que nunca vai para arquivo.
// As variáveis do MCP só entram no processo dele, e as definições dos outros MCPs não passam adiante.
// Roda com o node do motor do Engram: só usa a biblioteca padrão.
'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const nome = process.argv[2] || '';
let def;
try { def = JSON.parse(/^ENGRAM_MCP_\d+$/.test(nome) ? process.env[nome] || '' : ''); } catch { def = null; }
if (!def || typeof def.comando !== 'string' || !def.comando) {
  process.stderr.write(`Engram: não achei a definição do MCP (${nome || 'sem nome'}). Reabra a janela pelo Engram.\n`);
  process.exit(1);
}

const env = { ...process.env };
for (const k of Object.keys(env)) if (/^ENGRAM_MCP_\d+(_|$)/i.test(k)) delete env[k]; // nenhum valor de outro MCP passa adiante
for (const [k, v] of Object.entries(def.env || {})) {
  for (const atual of Object.keys(env)) if (process.platform === 'win32' && atual.toUpperCase() === k.toUpperCase()) delete env[atual];
  env[k] = String(v);
}
const args = (Array.isArray(def.args) ? def.args : []).map(String);

/** No Windows, acha o arquivo do comando como o Antigravity achava (PATH + PATHEXT): npx vira npx.cmd. */
function achar(cmd) {
  if (process.platform !== 'win32') return cmd;
  const pegar = k => env[Object.keys(env).find(x => x.toUpperCase() === k)] || '';
  const exts = path.extname(cmd) ? [''] : (pegar('PATHEXT') || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
  const pastas = /[\\/]/.test(cmd) ? [''] : pegar('PATH').split(';').filter(Boolean); // como o Go: não procura na pasta atual
  for (const p of pastas) for (const e of exts) {
    const f = path.resolve(p, cmd + e);
    try { if (fs.statSync(f).isFile()) return f; } catch { /* segue */ }
  }
  return cmd;
}

// .cmd/.bat só roda pelo cmd.exe: as aspas e os escapes são os do cross-spawn (o node recusa .cmd sem shell)
const META = /([()\][%!^"`<>&|;, *?])/g;
function escaparArg(a, dobrado) {
  let s = String(a).replace(/(?=(\\+?)?)\1"/g, '$1$1\\"').replace(/(?=(\\+?)?)\1$/, '$1$1');
  s = `"${s}"`.replace(META, '^$1');
  return dobrado ? s.replace(META, '^$1') : s;
}

const exe = achar(def.comando);
let filho;
if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(exe)) {
  const dobrado = /node_modules[\\/]\.bin[\\/][^\\/]+\.cmd$/i.test(exe);
  const linha = [path.normalize(exe).replace(META, '^$1'), ...args.map(a => escaparArg(a, dobrado))].join(' ');
  filho = spawn(env.ComSpec || env.COMSPEC || 'cmd.exe', ['/d', '/s', '/c', `"${linha}"`], { stdio: 'inherit', env, windowsVerbatimArguments: true, windowsHide: true });
} else {
  filho = spawn(exe, args, { stdio: 'inherit', env, windowsHide: true });
}
filho.on('error', e => { process.stderr.write(`Engram: não deu para abrir o MCP (${def.comando}): ${e.message}\n`); process.exit(1); });
filho.on('exit', (codigo, sinal) => process.exit(codigo ?? (sinal ? 1 : 0)));
for (const s of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(s, () => { try { filho.kill(s); } catch { /* já saiu */ } });
