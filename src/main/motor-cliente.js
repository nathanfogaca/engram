// Cliente do motor (o processo que segura os terminais dos agentes), usado pelo app.
// No app instalado, o motor roda de uma cópia em %LOCALAPPDATA%\Engram\motor\v<N> (fora do Windows,
// ~/.local/share/Engram/motor/v<N>): assim a
// atualização troca os arquivos do app sem derrubar os agentes. Em desenvolvimento, roda do código.

const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { app } = require('electron');
const { WIN, pastaLocal, acharNoPath } = require('./plataforma');

const VERSAO_MOTOR = 1;

/** Onde estão o node e os scripts do motor (e do gancho) que os agentes vão usar. */
function runtimeDoMotor() {
  if (app.isPackaged) {
    const origem = path.join(process.resourcesPath, 'motor');
    const { id } = JSON.parse(fs.readFileSync(path.join(origem, 'package.json'), 'utf8'));
    const base = path.join(pastaLocal(), 'Engram', 'motor');
    const destino = path.join(base, `v${VERSAO_MOTOR}-${id}`);
    const completo = () => fs.existsSync(path.join(destino, '.pronto')) && fs.existsSync(path.join(destino, 'modulos', '@lydell', 'node-pty'));
    if (!completo()) {
      // copia numa pasta temporária e só então renomeia: nunca fica uma cópia pela metade
      const temp = `${destino}.tmp-${process.pid}`;
      fs.rmSync(temp, { recursive: true, force: true });
      fs.cpSync(origem, temp, { recursive: true });
      if (!WIN) fs.chmodSync(path.join(temp, 'node'), 0o755); // o node que vai junto tem de poder rodar
      fs.writeFileSync(path.join(temp, '.pronto'), new Date().toISOString());
      fs.rmSync(destino, { recursive: true, force: true });
      fs.renameSync(temp, destino);
    }
    return { node: path.join(destino, WIN ? 'node.exe' : 'node'), motor: path.join(destino, 'motor.js'), gancho: path.join(destino, 'gancho.js'), cwd: destino, modulos: path.join(destino, 'modulos') };
  }
  let node = process.env.ENGRAM_NODE || '';
  if (!node) node = acharNoPath('node') || 'node';
  const dir = path.resolve(__dirname, '..', 'motor');
  return { node, motor: path.join(dir, 'motor.js'), gancho: path.join(dir, 'gancho.js'), cwd: path.resolve(__dirname, '..', '..') };
}

// bash: fecha todo descritor herdado (acima do 2) e vira o programa pedido, com o mesmo pid
const FECHAR_E_TROCAR = 'for f in /dev/fd/*; do n=${f##*/}; case $n in *[!0-9]*) continue;; esac; [ "$n" -gt 2 ] && eval "exec $n>&-" 2>/dev/null; done; exec "$@"';

// sem bash: roda no Node do motor, antes do motor.js (process.argv[1])
const LARGAR_HERANCA = `
const fs = require('node:fs');
try {
  for (const nome of fs.readdirSync('/dev/fd')) {
    const fd = Number(nome);
    if (!(fd > 2)) continue;
    try { const s = fs.fstatSync(fd); if (s.isFile() || s.isSocket() || s.isDirectory()) fs.closeSync(fd); } catch { /* já fechado */ }
  }
} catch { /* sem /dev/fd: segue com o que herdou */ }
require(process.argv[1]);
`;

class MotorErro extends Error {}

class MotorCliente {
  /** tokens: { atual, antigo }. O motor novo nasce com o atual; o antigo só para um motor de antes da 0.9.4. */
  constructor(cfg, tokens, { aoSaida, aoFim, aoCair, dados }) {
    this.cfg = cfg;
    this.tokens = typeof tokens === 'string' ? { atual: tokens, antigo: null } : tokens;
    this.token = this.tokens.atual;
    this.aoSaida = aoSaida;
    this.aoFim = aoFim;
    this.aoCair = aoCair;
    this.dados = dados;
    this.sock = null;
    this.refs = 0;
    this.esperando = new Map();
    this.fechando = false;
    this.runtime = runtimeDoMotor();
  }

  get ligado() { return !!this.sock; }

  tentar() {
    return new Promise((resolve, reject) => {
      const s = net.connect(this.cfg.motor_porta, '127.0.0.1');
      s.once('connect', () => resolve(s));
      s.once('error', reject);
    });
  }

  async conectar() {
    const candidatos = [this.tokens.atual, this.tokens.antigo].filter(Boolean);
    for (let i = 0; i < 60; i++) {
      let s;
      try { s = await this.tentar(); } catch {
        if (i === 0) this.subir();
        await new Promise(r => setTimeout(r, 250));
        continue;
      }
      // o motor fecha a conexão em silêncio se o token não bate: confere com um "versao" antes de seguir
      let r = await this.autenticar(s, candidatos[0]);
      for (const outro of candidatos.slice(1)) {
        if (r) break;
        try { s = await this.tentar(); } catch { break; }
        r = await this.autenticar(s, outro);
      }
      if (!r) throw new MotorErro('o motor desta porta não aceitou o token do Engram (veja motor.log)');
      this.sock = s;
      this.ler(s, r.resto);
      return;
    }
    throw new MotorErro('o motor não subiu (veja motor.log)');
  }

  /** Manda o token e um "versao"; devolve { resto } (o que chegou depois da resposta) ou null se recusou. */
  autenticar(s, token) {
    s.setEncoding('utf8');
    return new Promise(resolve => {
      let buffer = '';
      const fim = r => { clearTimeout(prazo); s.removeListener('data', dados); s.removeListener('close', fechou); s.removeListener('error', fechou); resolve(r); };
      const fechou = () => fim(null);
      const prazo = setTimeout(() => { s.destroy(); fim(null); }, 5000);
      const dados = pedaco => {
        buffer += pedaco;
        let i;
        while ((i = buffer.indexOf('\n')) >= 0) {
          const linha = buffer.slice(0, i);
          buffer = buffer.slice(i + 1);
          let m = null;
          try { m = JSON.parse(linha); } catch { /* segue */ }
          if (m?.ev === 'versao' && m.ref === 0) return fim({ resto: buffer });
          // saída de terminal que chegou antes da resposta: entrega como sempre
          if (m?.ev === 'saida') this.aoSaida(m.id, m.dados);
          else if (m?.ev === 'fim') this.aoFim(m.id, Number.isInteger(m.codigo) ? m.codigo : null);
        }
      };
      s.on('data', dados);
      s.once('close', fechou);
      s.once('error', fechou);
      s.write(`${JSON.stringify({ token })}\n${JSON.stringify({ op: 'versao', ref: 0 })}\n`);
    });
  }

  subir() {
    const r = this.runtime;
    const env = { ...process.env, ENGRAM_MOTOR_PORTA: String(this.cfg.motor_porta), ENGRAM_MOTOR_TOKEN: this.token, ENGRAM_DADOS: this.dados };
    delete env.ELECTRON_RUN_AS_NODE;
    if (r.modulos) env.NODE_PATH = r.modulos; // no app instalado o node-pty fica em motor/<id>/modulos
    if (WIN) {
      // Pelo shell do Windows (Start-Process): o motor nasce SEM herdar handles do app. Herdando, ele
      // seguraria arquivos e portas do app, e a atualização não conseguiria trocar os arquivos.
      const aspas = s => `'${String(s).replace(/'/g, "''")}'`;
      const comando = `Start-Process -FilePath ${aspas(r.node)} -ArgumentList ${aspas(`"${r.motor}"`)} -WorkingDirectory ${aspas(r.cwd)} -WindowStyle Hidden`;
      const psExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const ps = spawn(fs.existsSync(psExe) ? psExe : 'powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', comando], { env, windowsHide: true, stdio: 'ignore' });
      ps.on('error', () => {});
      ps.unref();
      return;
    }
    // Fora do Windows o filho herda tudo o que o app tem aberto (os .pak, o app.asar, soquetes e, no AppImage,
    // o cano que mantém o pacote montado). O motor vive mais que o app, então larga tudo isso antes de começar.
    // Com bash, fecha tudo acima do 2 e só então vira o Node; sem bash, o próprio Node fecha o que dá para saber
    // que é herança (arquivo, pasta ou soquete).
    const comBash = fs.existsSync('/bin/bash');
    const filho = comBash
      ? spawn('/bin/bash', ['-c', FECHAR_E_TROCAR, 'engram-motor', r.node, r.motor], { cwd: r.cwd, detached: true, stdio: 'ignore', env })
      : spawn(r.node, ['-e', LARGAR_HERANCA, r.motor], { cwd: r.cwd, detached: true, stdio: 'ignore', env });
    filho.on('error', () => {});
    filho.unref();
  }

  ler(s, inicio = '') {
    let buffer = '';
    const chegou = pedaco => {
      buffer += pedaco;
      let i;
      while ((i = buffer.indexOf('\n')) >= 0) {
        const linha = buffer.slice(0, i);
        buffer = buffer.slice(i + 1);
        let m;
        try { m = JSON.parse(linha); } catch { continue; }
        if (!m || typeof m !== 'object') continue;
        if (m.ev === 'saida') this.aoSaida(m.id, m.dados);
        else if (m.ev === 'fim') this.aoFim(m.id, Number.isInteger(m.codigo) ? m.codigo : null); // motor antigo não manda o código
        else {
          const p = this.esperando.get(m.ref);
          if (p) { this.esperando.delete(m.ref); m.ev === 'erro' ? p.reject(new MotorErro(m.erro)) : p.resolve(m); }
        }
      }
    };
    s.on('data', chegou);
    if (inicio) chegou(inicio);
    const caiu = () => {
      if (this.sock !== s) return;
      this.sock = null;
      for (const p of this.esperando.values()) p.reject(new MotorErro('o motor caiu'));
      this.esperando.clear();
      if (!this.fechando) setImmediate(() => this.aoCair());
    };
    s.on('close', caiu);
    s.on('error', () => {});
  }

  mandarBruto(msg) {
    if (!this.sock) throw new MotorErro('sem conexão com o motor');
    this.sock.write(JSON.stringify(msg) + '\n');
  }

  pedir(op, dados = {}) {
    const ref = ++this.refs;
    return new Promise((resolve, reject) => {
      const prazo = setTimeout(() => { this.esperando.delete(ref); reject(new MotorErro('o motor não respondeu')); }, 20_000);
      this.esperando.set(ref, { resolve: v => { clearTimeout(prazo); resolve(v); }, reject: e => { clearTimeout(prazo); reject(e); } });
      try { this.mandarBruto({ op, ref, ...dados }); } catch (e) { this.esperando.delete(ref); clearTimeout(prazo); reject(e); }
    });
  }

  mandar(op, dados = {}) {
    try { this.mandarBruto({ op, ...dados }); } catch { /* sem motor: o próximo conectar resolve */ }
  }

  fechar() {
    this.fechando = true;
    this.sock?.end();
  }
}

module.exports = { MotorCliente, MotorErro, runtimeDoMotor, VERSAO_MOTOR };
