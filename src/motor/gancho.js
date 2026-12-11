// Gancho dos agentes: o CLI chama este script a cada evento (início, pedido, ferramenta, fim de turno)
// com um JSON na entrada. Ele manda um resumo curto para o Engram, que desenha o estado e as linhas.
// O Codex chama o mesmo script pelo "notify", com o JSON como último argumento (fim de turno).
// Regras: nunca falha (sai sempre com 0) e nunca manda conteúdo, só o alvo. A única saída com efeito é a de barrar
// quando o Engram pede (ferramenta mexendo num arquivo com segredo da pessoa), no PreToolUse do Claude Code e
// do Antigravity.
// O Antigravity (agy) exige uma resposta JSON em todo evento, e no PreToolUse ela precisa de "decision": sem ela,
// o agy nega a ferramenta ("tool call denied by pre-tool hook"). O gancho responde "ask", que segue a política de
// permissão do próprio agy, igual a não ter gancho (as regras, o "sempre permitir" e a pergunta à pessoa), e
// "deny" quando o Engram barra. Nunca "allow", que passaria por cima das permissões do agy.

const http = require('node:http');

const CAMPOS = ['caminho', 'pasta', 'sistema', 'id', 'tabela', 'termo', 'file_path', 'path', 'pattern',
  'description', 'command', 'url', 'subagent_type', 'para', 'nome'];

const CAMINHOS = new Set(['caminho', 'pasta', 'file_path', 'path']);

function curto(entrada) {
  const saida = {};
  if (entrada && typeof entrada === 'object') {
    const norm = { ...entrada };
    if (norm.Path && !norm.file_path) norm.file_path = norm.Path;
    if (norm.CommandLine && !norm.command) norm.command = norm.CommandLine;
    if (norm.toolSummary && !norm.description) norm.description = norm.toolSummary;
    for (const c of CAMPOS) {
      const v = norm[c];
      // o comando vai mais inteiro (o Engram procura nele as notas que o agente abriu ou gravou), e o caminho também:
      // no Windows ele passa fácil de 200 letras, e cortado ele aponta para outro arquivo
      const max = c === 'command' ? 4000 : CAMINHOS.has(c) ? 1000 : 200;
      if (['string', 'number'].includes(typeof v)) saida[c] = String(v).slice(0, max);
    }
  }
  return saida;
}

const { ENGRAM_URL: url, ENGRAM_TOKEN: token, ENGRAM_SESSAO: sessao } = process.env;

// O que o CLI espera ler antes de o gancho sair (a decisão do PreToolUse do Antigravity). Toda saída passa por
// sair(), para que a resposta vá mesmo quando o Engram não responde, dá erro ou demora. Só a primeira chamada vale:
// as seguintes (o 'error' depois do timeout, o catch depois de sair sem variáveis) não cortam a escrita em andamento.
let paraOCli = null, saindo = false;
function sair() {
  if (saindo) return;
  saindo = true;
  if (paraOCli === null) process.exit(0);
  try { process.stdout.write(paraOCli, () => process.exit(0)); } catch { process.exit(0); }
}

// barrar: 'claude' ou 'antigravity', só no PreToolUse. Se o Engram responder "negar" (arquivo com segredo que a
// pessoa preencheu), a ferramenta não roda e o agente lê o motivo. Qualquer erro aqui deixa a decisão com o CLI.
function mandar(corpo, barrar = null) {
  try {
    corpo = JSON.stringify(corpo);
    const req = http.request(`${url.replace(/\/$/, '')}/eventos`, {
      method: 'POST', timeout: 2000,
      headers: { 'Content-Type': 'application/json', 'X-Engram-Token': token, 'Content-Length': Buffer.byteLength(corpo) },
    }, res => {
      let resposta = '';
      res.setEncoding('utf8');
      res.on('data', c => { if (resposta.length < 20000) resposta += c; });
      res.on('end', () => {
        let negar = null;
        if (barrar) try { negar = JSON.parse(resposta).negar || null; } catch { /* deixa passar */ }
        if (negar) {
          const motivo = String(negar).slice(0, 1000);
          paraOCli = JSON.stringify(barrar === 'antigravity' ? { decision: 'deny', reason: motivo }
            : { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: motivo } }) + '\n';
        }
        sair();
      });
    });
    req.on('error', sair);
    req.on('timeout', () => { req.destroy(); sair(); });
    req.end(corpo);
  } catch {
    sair();
  }
}

/**
 * statusLine do Claude Code (o Engram o põe no --settings das janelas): manda ao Engram só os números dos limites
 * do plano (rate_limits: % usado e quando renova) e mostra o statusLine da pessoa, se ela tiver um (o --settings do
 * Engram passaria por cima dele). Procura como o Claude Code: settings.local.json e settings.json do projeto, depois
 * o do usuário. O comando dela roda com a mesma entrada, no bash do Git (como o Claude Code no Windows) ou no
 * shell padrão, por no máximo 3 s.
 */
function statusLine(bruto) {
  const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
  let d = {};
  try { d = JSON.parse(bruto || '{}') || {}; } catch { d = {}; }
  let saida = '';
  const feitos = new Set(); // 'engram' e 'dono': cada um conta uma vez (o erro pode vir depois do fim)
  const pronto = qual => { feitos.add(qual); if (feitos.size === 2) { paraOCli = saida; sair(); } };
  // 1. os limites, só números
  const rl = d.rate_limits && typeof d.rate_limits === 'object' ? d.rate_limits : null;
  const limites = {};
  if (rl) for (const [k, v] of Object.entries(rl).slice(0, 8)) {
    if (!v || typeof v !== 'object' || !Number.isFinite(Number(v.used_percentage))) continue;
    const r = v.resets_at;
    limites[String(k).slice(0, 40)] = { used_percentage: Number(v.used_percentage), resets_at: typeof r === 'number' ? r : typeof r === 'string' ? r.slice(0, 40) : null };
  }
  if (url && token && sessao && Object.keys(limites).length) {
    const corpo = JSON.stringify({ sessao, evento: 'StatusLine', limites });
    try {
      const req = http.request(`${url.replace(/\/$/, '')}/eventos`, {
        method: 'POST', timeout: 2000,
        headers: { 'Content-Type': 'application/json', 'X-Engram-Token': token, 'Content-Length': Buffer.byteLength(corpo) },
      }, res => { res.resume(); res.on('end', () => pronto('engram')); });
      req.on('error', () => pronto('engram'));
      req.on('timeout', () => { req.destroy(); });
      req.end(corpo);
    } catch { pronto('engram'); }
  } else pronto('engram');
  // 2. o statusLine da pessoa
  const dono = (() => {
    const proj = [d.workspace?.project_dir, d.workspace?.current_dir, d.cwd].find(x => typeof x === 'string' && x);
    const base = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
    const arqs = [...(proj ? [path.join(proj, '.claude', 'settings.local.json'), path.join(proj, '.claude', 'settings.json')] : []), path.join(base, 'settings.json')];
    for (const a of arqs) {
      try {
        const s = JSON.parse(fs.readFileSync(a, 'utf8').replace(/^\uFEFF/, ''))?.statusLine;
        if (s && typeof s.command === 'string' && s.command.trim()) return { comando: s.command, pasta: proj };
      } catch { /* segue */ }
    }
    return null;
  })();
  if (!dono || /gancho\.js["']?\s+StatusLine/i.test(dono.comando)) return pronto('dono'); // o próprio Engram: não chama de novo
  try {
    const { spawn } = require('node:child_process');
    const bash = [process.env.CLAUDE_CODE_GIT_BASH_PATH, path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'bin', 'bash.exe')]
      .find(b => process.platform === 'win32' && b && fs.existsSync(b));
    const filho = bash
      ? spawn(bash, ['-c', dono.comando], { cwd: dono.pasta || undefined, windowsHide: true })
      : spawn(dono.comando, { shell: true, cwd: dono.pasta || undefined, windowsHide: true });
    // a árvore inteira (no Windows, matar o bash deixaria o comando da pessoa vivo, um a cada atualização da linha)
    const matar = () => { try { if (process.platform === 'win32') spawn('taskkill', ['/pid', String(filho.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); else filho.kill(); } catch { /* segue */ } };
    const fim = setTimeout(matar, 3000);
    filho.stdout.on('data', c => { if (saida.length < 65536) saida += c; });
    filho.on('error', () => { clearTimeout(fim); pronto('dono'); });
    filho.on('close', () => { clearTimeout(fim); pronto('dono'); });
    filho.stdin.on('error', () => {});
    filho.stdin.end(bruto);
  } catch { pronto('dono'); }
}

const ultimo = process.argv[process.argv.length - 1];
if (process.argv[2] === 'StatusLine') {
  let bruto = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', c => { if (bruto.length < 1_000_000) bruto += c; });
  process.stdin.on('end', () => statusLine(bruto));
} else if (process.argv.length > 2 && ultimo.trim().startsWith('{')) {
  // Codex (notify): {"type":"agent-turn-complete","thread-id":...}
  if (!url || !token || !sessao) process.exit(0);
  let d = {};
  try { d = JSON.parse(ultimo); } catch { process.exit(0); }
  if (d && typeof d === 'object' && d.type === 'agent-turn-complete') mandar({ sessao, evento: 'Stop', externo: String(d['thread-id'] || '').slice(0, 80) });
  else process.exit(0);
} else {
  let bruto = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', c => { bruto += c; });
  process.stdin.on('end', () => {
    let d = {};
    try { if (bruto.trim()) d = JSON.parse(bruto); } catch { process.exit(0); }
    if (!d || typeof d !== 'object') process.exit(0);
    if (d.hookEventName === 'PreToolUse') paraOCli = '{"decision":"ask"}\n'; // Antigravity: sai em qualquer caminho
    else if (d.hookEventName) {
      try { process.stdout.write('{}\n'); } catch { /* segue */ }
    }
    if (!url || !token || !sessao) return sair();
    const argEv = process.argv[2] && !process.argv[2].trim().startsWith('{') ? process.argv[2].trim() : '';
    const evento = argEv || d.hook_event_name || (d.hookEventName === 'PreInvocation' ? 'UserPromptSubmit' : d.hookEventName) || '';
    const ferramenta = d.tool_name || d.toolCall?.name || null;
    const entradaBruta = (d.tool_input && typeof d.tool_input === 'object' ? d.tool_input : null)
      || (d.toolCall?.args && typeof d.toolCall.args === 'object' ? d.toolCall.args : {});
    const externo = String(d.session_id || d.conversationId || '').slice(0, 80);
    mandar({
      sessao, evento, ferramenta, entrada: curto(entradaBruta), ...(externo ? { externo } : {}),
      mensagem: String(d.message || '').slice(0, 300), tipo_aviso: String(d.notification_type || '').slice(0, 60),
    }, d.hookEventName === 'PreToolUse' ? 'antigravity' : d.hook_event_name === 'PreToolUse' ? 'claude' : null);
  });
}
// o agy espera até 5 s (timeout do hooks.json): a resposta sai antes; se a escrita travou, encerra assim mesmo
setTimeout(() => (saindo ? process.exit(0) : sair()), 4000);
