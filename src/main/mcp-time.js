// As ferramentas do time (MCP): equipe, enviar, ver_tela, entregar_arquivo, as do maestro (palco, criar_agente, remover_agente, aplicar_template, interromper,
// ligar, desligar, organizar_palco e os setores) e as dos fluxos.
// Cada janela manda o próprio id no cabeçalho X-Engram-Sessao.

const VERSAO_MAXIMA = '2025-06-18';

/** Os ids da lista atual do agente; lista muito longa (OpenCode) mostra só os primeiros: qualquer id do CLI vale. */
function modelosCurtos(modelos) {
  const ids = modelos.map(m => m.id).filter(Boolean);
  if (!ids.length) return 'só o padrão';
  return ids.length > 25 ? `${ids.slice(0, 25).join(', ')} (e mais ${ids.length - 25}; qualquer id aceito pelo CLI vale)` : ids.join(', ');
}

function ferramentas(janelas) {
  const papeis = Object.keys(janelas.cfg.papeis).filter(p => p !== 'maestro');
  // agentes instalados neste computador e os modelos de cada um (para o maestro escolher)
  const agentes = janelas.provedores.resumo().filter(p => p.instalado);
  const opcoes = agentes.map(p => `${p.id} (${p.nome}): ${modelosCurtos(p.modelos)}`).join('; ');
  const objeto = (props, obrig = []) => ({ type: 'object', properties: props, required: obrig, additionalProperties: false });
  return [
    { name: 'equipe', description: 'Mostra quem você é no Engram e os colegas ligados a você por uma linha no palco: nome, papel, modelo, estado ("esperando a pessoa" = parado numa pergunta do terminal, com a pergunta e desde quando: só a pessoa responde) e o que cada um está fazendo (a tarefa atual ou a última e quem mandou, há quanto tempo e a última ação). Só com esses colegas dá para falar.', inputSchema: objeto({}), annotations: { readOnlyHint: true } },
    { name: 'palco', description: 'Só para o maestro. O mapa do seu palco (a pessoa pode ter mais de um; você só vê e mexe no seu): x, y, largura e altura de cada cartão aberto (o seu também), de cada setor (com os agentes dentro), das automações e dos post-its, mais a área ocupada. Use para calcular onde pôr as coisas antes de organizar_palco ou criar_setor.', inputSchema: objeto({}), annotations: { readOnlyHint: true } },
    { name: 'tarefas', description: 'Só para o maestro. O seu quadro de tarefas: cada mensagem que você manda pelo enviar vira uma tarefa (delegada → em andamento → devolvida → entregue), com o começo da devolutiva de quem respondeu. Use para não perder o fio do que já delegou e do que já voltou; marque como entregues (entregue: [n, ...]) as devolvidas que você já conferiu e passou adiante, e também as que aparecem em paradas_sem_devolutiva e já foram resolvidas de outro jeito (era um aviso seu, o colega já disse que acabou, outra devolutiva já cobriu): tarefa resolvida não fica aberta no quadro. A pessoa vê o mesmo quadro no palco.', inputSchema: objeto({ entregue: { type: 'array', items: { type: 'integer' }, maxItems: 50, description: 'números das tarefas que você já conferiu (opcional)' }, todas: { type: 'boolean', description: 'true = inclui as entregues dos últimos 30 dias' } }) },
    { name: 'enviar', description: 'Manda uma mensagem para um colega ligado a você, ou para um setor inteiro (para = o nome do setor: cada membro ligado a você recebe a sua cópia, e a resposta diz quem recebeu). Ela entra na conversa dele como um pedido; se ele estiver ocupado, entra quando terminar o turno. Ele não vê a sua conversa: mande tudo o que ele precisa. Em arquivos, mande caminhos de arquivos para ir junto: o Engram copia cada um para a pasta recebidos/ de quem recebe e põe os caminhos no fim da mensagem (bom para um contexto longo: grave num arquivo e anexe). A soma dos arquivos respeita o limite de tamanho de Ajustes, e arquivos de segredo (chaves, .env) ou da pasta de dados do Engram não vão. Para uma automação, os arquivos só são citados pelo caminho, sem cópia. A resposta chega na sua conversa marcada com [Engram · mensagem nº ... de ...]. Se as suas entregas passam por um revisor (veja em equipe), o Engram leva tudo o que você mandar a ele. Para devolver o resultado de uma automação do palco, use para = o nome da automação.',
      inputSchema: objeto({
        para: { type: 'string', description: 'nome do colega ou do setor, como aparece em equipe' },
        mensagem: { type: 'string', description: 'a tarefa ou o resultado, completo' },
        arquivos: { type: 'array', items: { type: 'string' }, maxItems: 20, description: 'caminhos de arquivos para ir junto (opcional)' },
        aviso: { type: 'boolean', description: 'só para o maestro: true = recado que não pede resultado de volta (um aviso, uma correção ou complemento de uma tarefa que o colega já tem, um "pare", um agradecimento). A mensagem chega igual, mas não abre tarefa nova no quadro' },
      }, ['para', 'mensagem']) },
    { name: 'interromper', description: 'Só para o maestro. Para uma janela no meio do turno (como o botão Parar da pessoa) e põe a sua mensagem na FRENTE da fila dela (atrás só de mensagens da pessoa): é a primeira coisa de um colega que ela lê quando parar. Use para ordem errada ou superada (o trabalho em curso não serve mais), nunca para apressar ninguém: interromper deixa pela metade o que ela fazia. A mensagem é obrigatória: diga por que parou e o que fazer agora (ela vira tarefa no quadro, como um enviar). As mensagens que já estavam na fila entram depois. A resposta diz o que aconteceu e qual mensagem e tarefa foram interrompidas. Não interrompe janela parada numa pergunta do terminal (a pergunta é da pessoa), turno pedido pela pessoa (também digitado direto no terminal), nem agentes que não sejam Claude Code (a resposta diz isso).',
      inputSchema: objeto({
        quem: { type: 'string', description: 'nome do colega, como aparece em equipe' },
        mensagem: { type: 'string', description: 'por que parou e o que fazer agora' },
      }, ['quem', 'mensagem']) },
    { name: 'ver_tela', description: 'Mostra as últimas linhas do terminal de um colega ligado a você, para acompanhar sem interromper.',
      inputSchema: objeto({ quem: { type: 'string' }, linhas: { type: 'integer', minimum: 10, maximum: 200, default: 60 } }, ['quem']), annotations: { readOnlyHint: true } },
    { name: 'entregar_arquivo', description: 'Devolve um arquivo à pessoa: copia para a pasta entregues/ da sua janela, e ela vê na área de arquivos da sua conversa. Se você já gravou direto em entregues/, não precisa chamar.',
      inputSchema: objeto({ caminho: { type: 'string', description: 'caminho completo do arquivo' }, nome: { type: 'string', description: 'nome com que ele aparece (opcional)' } }, ['caminho']) },
    { name: 'fluxos', description: 'Mostra os fluxos do projeto (a vista Fluxos do Engram, no estilo do n8n): cada funcionalidade em blocos (tela, rota, tratamento, banco...) com ids e arquivos. Veja antes de marcar ou desenhar.', inputSchema: objeto({}), annotations: { readOnlyHint: true } },
    { name: 'fluxo_desenhar', description: 'Desenha (ou completa) um fluxo do projeto na vista Fluxos do Engram, em blocos ligados no estilo do n8n. Use para mostrar à pessoa o plano de uma funcionalidade antes de construir, ou para registrar uma que você mapeou. Bloco sem arquivos aparece como previsto (tracejado). Mesmo id = mesmo bloco: dá para completar depois.',
      // schema RASO de propósito: alguns provedores (OpenCode e os modelos atrás dele) recusam schema com mais de 10 níveis de aninhamento,
      // e o MCP do time vai inteiro a cada janela. Por isso nome, blocos e ligacoes ficam no topo (não dentro de um "fluxo"), os arquivos de
      // cada bloco vão numa string separada por vírgula e o tipo do bloco é texto (o Engram troca o desconhecido por "servico").
      inputSchema: objeto({
        nome: { type: 'string', description: 'nome do fluxo' }, id: { type: 'string', description: 'id do fluxo (opcional; o mesmo id completa o fluxo)' },
        blocos: { type: 'array', description: 'os blocos do fluxo', items: { type: 'object', properties: {
          id: { type: 'string' }, tipo: { type: 'string', description: 'um de: tela, componente, rota, servico, banco, fila, ia, externo, evento, arquivo' },
          titulo: { type: 'string' }, detalhe: { type: 'string' }, arquivos: { type: 'string', description: 'caminhos relativos à pasta do projeto, separados por vírgula (vazio = bloco previsto)' } }, required: ['id', 'tipo', 'titulo'] } },
        ligacoes: { type: 'array', description: 'setas entre blocos', items: { type: 'object', properties: { de: { type: 'string' }, para: { type: 'string' }, rotulo: { type: 'string' } }, required: ['de', 'para'] } },
      }, ['nome', 'blocos']) },
    { name: 'fluxo_marcar', description: 'Marca na vista Fluxos do Engram o bloco em que você está mexendo (trabalhando), que terminou (feito) ou que deu problema (falhou): a pessoa vê o bloco acender com o seu nome. Mande também os arquivos que você criou ou mudou nele (caminhos relativos à pasta do projeto).',
      inputSchema: objeto({ fluxo: { type: 'string', description: 'id do fluxo (veja em fluxos)' }, bloco: { type: 'string', description: 'id do bloco' }, estado: { type: 'string', enum: ['trabalhando', 'feito', 'falhou'] }, arquivos: { type: 'array', items: { type: 'string' } } }, ['fluxo', 'bloco', 'estado']) },
    { name: 'criar_agente', description: `Só para o maestro. Abre uma janela nova no seu palco, já ligada a você, e opcionalmente já manda a primeira tarefa. Modelo leve para tarefa simples, forte para análise difícil. Sem "agente", usa o mesmo agente (CLI) que você. O número máximo de janelas abertas é o que a pessoa escolheu em Ajustes e soma todos os palcos (o equipe mostra quantas estão abertas e o limite). Agentes e modelos disponíveis: ${opcoes}.`,
      inputSchema: objeto({
        nome: { type: 'string' }, papel: { type: 'string', enum: papeis },
        agente: { type: 'string', enum: agentes.map(p => p.id), description: 'qual CLI de agente abrir' },
        modelo: { type: 'string', description: 'id do modelo (vazio = padrão do agente)' }, tarefa: { type: 'string' },
        setor: { type: 'string', description: 'nome de um setor do palco (veja em equipe): o agente nasce dentro dele e recebe a instrução do setor' },
      }, ['nome', 'papel']) },
    { name: 'ligar', description: 'Só para o maestro. Liga duas janelas abertas no palco com uma linha, como a pessoa faz arrastando, para elas conversarem pelo enviar. Use os nomes como aparecem em equipe; uma das pontas pode ser você.',
      inputSchema: objeto({ a: { type: 'string', description: 'nome de uma ponta' }, b: { type: 'string', description: 'nome da outra ponta' } }, ['a', 'b']) },
    { name: 'desligar', description: 'Só para o maestro. Tira a linha entre duas janelas: elas deixam de conversar. Se a ligação tiver revisão, ela sai junto, então o Engram recusa até você confirmar com a pessoa (confirmar_revisao=true). A resposta avisa se algum colega ficou sem caminho até você.',
      inputSchema: objeto({ a: { type: 'string' }, b: { type: 'string' }, confirmar_revisao: { type: 'boolean', description: 'só depois de a pessoa concordar em apagar a revisão da ligação' } }, ['a', 'b']) },
    { name: 'organizar_palco', description: 'Só para o maestro, e só quando a pessoa pedir para organizar ou arrumar o palco: nunca por conta própria, porque muda a posição que ela deixou nos cartões. Modo "time": você no centro e os colegas em volta, agrupados por papel; quem está dentro de um setor fica onde está. Modo "lista": posições dadas por você, em posicoes [{ nome, x, y }] (pixels do palco; x, y é o canto de cima à esquerda do cartão, as mesmas coordenadas que a ferramenta palco mostra). Depois a tela enquadra o time.',
      inputSchema: objeto({
        modo: { type: 'string', enum: ['time', 'lista'] },
        posicoes: { type: 'array', items: { type: 'object', properties: { nome: { type: 'string' }, x: { type: 'number' }, y: { type: 'number' } }, required: ['nome', 'x', 'y'] }, description: 'só no modo lista' },
      }, ['modo']) },
    { name: 'renomear', description: 'Só para o maestro, quando a pessoa pedir. Muda o nome de uma janela aberta (pode ser você). O nome é único entre as janelas abertas; a conversa da janela continua a mesma.',
      inputSchema: objeto({ quem: { type: 'string', description: 'nome atual, como aparece em equipe' }, nome: { type: 'string', description: 'nome novo, até 40 letras' } }, ['quem', 'nome']) },
    { name: 'aplicar_template', description: 'Só para o maestro, e só quando a pessoa pedir. Abre um time inteiro a partir de um template (uma cena): os agentes com papel e modelo, as ligações, quem revisa quem, os setores com instrução, e o prompt inicial de cada um. Há templates prontos (Site, Dados e relatórios, App, Conteúdo, Loja virtual, Landing de vendas, Atendimento) e os que a pessoa salvou em Cenas. Sem template, lista os que existem. Sem palco, abre no seu palco, ao lado do que já está (o maestro do template é você); com palco, só num palco vazio. Nunca fecha nenhum agente.',
      inputSchema: objeto({
        template: { type: 'string', description: 'o nome do template (vazio: lista os que existem)' },
        palco: { type: 'integer', description: 'número de um palco VAZIO para abrir lá (opcional)' },
        a_pessoa_pediu: { type: 'boolean', description: 'true só se a pessoa pediu para aplicar este template' },
        prompts: { type: 'boolean', description: 'mandar o prompt inicial de cada agente (padrão: true)' },
      }) },
    { name: 'remover_agente', description: 'Só para o maestro: quando a pessoa pedir, ou por conta própria só para janelas paradas (que terminaram o trabalho e não têm mensagem na fila). Uma janela que está trabalhando, esperando a pessoa ou com fila nunca sai por iniciativa sua. Tira agentes do seu palco fechando a janela deles, como a pessoa faz no × do cartão. A conversa de cada um fica salva: você pode trazer de volta depois com retomar_agente (quando a pessoa pedir ou concordar), e ela pela gaveta Time; o que estava em andamento se perde. Ou saem todos os pedidos ou nenhum. Você não fecha a sua própria janela. Se algum estiver trabalhando, esperando a pessoa ou com mensagem na fila, o Engram recusa; só use confirmar_ocupados=true depois de a pessoa concordar; se quem sai revisa alguém que fica (as entregas desse colega passariam a ir sem revisão), recusa até confirmar_revisao=true. A resposta avisa se algum colega ficou sem caminho até você e quais tarefas do quadro estavam com quem saiu; cada saída entra no diário do palco.',
      inputSchema: objeto({
        agentes: { type: 'array', items: { type: 'string' }, description: 'nomes de quem sai, como aparecem em equipe' },
        confirmar_ocupados: { type: 'boolean', description: 'só depois de a pessoa concordar em fechar quem está no meio de um trabalho' },
        confirmar_revisao: { type: 'boolean', description: 'só depois de a pessoa concordar em deixar sem revisão quem o agente que sai revisa' },
      }, ['agentes']) },
    { name: 'retomar_agente', description: 'Só para o maestro, e só quando a pessoa pedir ou concordar (como o remover_agente). Sem agentes, lista as janelas encerradas do seu palco: nome, papel, agente, modelo e quando fechou (a mais recente de cada nome; quem já está aberto não aparece). Com agentes, reabre cada uma no seu palco com a MESMA conversa, como a pessoa faz no Time → Retomar: volta no lugar de antes e com as ligações de antes. Se houver mais de uma conversa encerrada com o mesmo nome, retoma a mais recente (não cria "nome 2"). A janela retomada pode parar numa pergunta do agente (por exemplo, o Claude perguntando se retoma a conversa inteira ou um resumo): veja com equipe e avise a pessoa.',
      inputSchema: objeto({
        agentes: { type: 'array', items: { type: 'string' }, description: 'nomes de quem volta, como aparecem na lista (sem agentes: só lista)' },
      }) },
    { name: 'destravar_janela', description: 'Só para o maestro. Responde a pergunta do terminal em que um colega do seu palco está parado ("esperando a pessoa" no equipe), mas SÓ as de uma lista fechada que não são de permissão. Hoje: o Claude Code perguntando, ao retomar uma conversa grande, se volta inteira ou de um resumo. Qualquer outra pergunta (permissão para usar ferramenta, rodar comando ou editar, confiar numa pasta, login, termos, MCP) o Engram recusa: é da pessoa, avise-a. Sem opcao, mostra a pergunta e as opções que você pode escolher; com opcao, responde. Na pergunta de retomar, o padrão é "resumo" quando a conversa daquele colega estava na faixa "renovar" (o equipe mostra a faixa) e "inteira" abaixo dela.',
      inputSchema: objeto({
        quem: { type: 'string', description: 'o colega parado na pergunta, como aparece em equipe' },
        opcao: { type: 'string', description: 'o nome da opção (por exemplo "resumo" ou "inteira") ou o número dela na tela; sem opcao: só mostra' },
      }, ['quem']) },
    { name: 'criar_setor', description: 'Só para o maestro, quando a pessoa pedir. Cria um setor no palco (uma área com nome, cor e instrução, como a pessoa desenha com o botão Setor) em volta dos agentes dados. Quem está dentro recebe a instrução do setor junto com cada tarefa, e o organizar_palco não tira ninguém de dentro. Se o retângulo em volta deles pegaria outro agente ou encostaria noutro setor, o Engram não cria e não move ninguém: a resposta diz o conflito e um lugar livre. Arrume os cartões (organizar_palco) ou, se a pessoa concordar em mudar o arranjo dela, chame de novo com juntar=true para o Engram juntar os cartões nesse lugar livre.',
      inputSchema: objeto({
        nome: { type: 'string', description: 'até 24 letras, ex.: Time NBS' },
        agentes: { type: 'array', items: { type: 'string' }, description: 'nomes dos agentes que ficam dentro, como aparecem em equipe' },
        instrucao: { type: 'string', description: 'o que esse setor faz e as regras dele (vai junto em cada tarefa)' },
        cor: { type: 'string', enum: ['violeta', 'ciano', 'magenta', 'ambar', 'verde', 'coral'], description: 'sem cor, usa uma que ainda não está em uso' },
        juntar: { type: 'boolean', description: 'só se a pessoa concordar: com conflito, move os cartões para um lugar livre' },
      }, ['nome', 'agentes']) },
    { name: 'editar_setor', description: 'Só para o maestro, quando a pessoa pedir. Muda nome, cor ou instrução de um setor; com agentes, refaz a área em volta deles (quem ficar fora sai do setor). Se a área nova pegaria outro agente ou encostaria noutro setor, recusa sem mover ninguém, como o criar_setor (juntar=true move).',
      inputSchema: objeto({
        setor: { type: 'string', description: 'nome atual do setor' }, nome: { type: 'string', description: 'nome novo' },
        instrucao: { type: 'string' }, cor: { type: 'string', enum: ['violeta', 'ciano', 'magenta', 'ambar', 'verde', 'coral'] },
        agentes: { type: 'array', items: { type: 'string' } },
        juntar: { type: 'boolean', description: 'só se a pessoa concordar: com conflito, move os cartões para um lugar livre' },
      }, ['setor']) },
    { name: 'remover_setor', description: 'Só para o maestro, quando a pessoa pedir. Tira um setor do palco; os agentes continuam onde estão.',
      inputSchema: objeto({ setor: { type: 'string', description: 'nome do setor' } }, ['setor']) },
    { name: 'ajustes', description: 'Mostra os ajustes do Engram desta pessoa: onde está o cérebro (se o servidor falhou, o erro e a dica de conserto, e se o Engram enxerga a variável do token), os MCPs cadastrados (sem segredos), o contexto que vai em todas as janelas e alguns ajustes gerais. Veja antes de pedir mudança com ajustar.',
      inputSchema: objeto({}), annotations: { readOnlyHint: true } },
    { name: 'ajustar', description: 'Pede uma mudança nos ajustes do Engram. Nada muda sem a pessoa: o pedido aparece numa janela do Engram com o antes e o depois de cada item, e ela aceita ou recusa (a resposta volta aqui em até ~50 s; se ela demorar, confira depois com ajustes). Mande só o que muda. Dá para mudar: cerebro (usar o servidor ou o local, endereço, variável do token, certificado, pasta no servidor, pasta local); mcp (cadastrar ou atualizar um MCP HTTP); contexto (o texto inteiro que vai em todas as janelas novas; o atual vem em ajustes); gerais. Segredo nunca passa por você: cabeçalho com chave cita uma variável do Windows, ex.: "Authorization": "Bearer ${NOME_DA_VARIAVEL}". Diga em motivo por que está pedindo: a pessoa lê.',
      inputSchema: objeto({
        motivo: { type: 'string', description: 'por que mudar, em uma ou duas frases (a pessoa lê na tela)' },
        cerebro: { type: 'object', properties: {
          usar: { type: 'string', enum: ['servidor', 'local'] },
          endereco: { type: 'string', description: 'URL do MCP do servidor, ex.: https://servidor.empresa.local:8766/mcp (o nome tem de ser o do certificado)' },
          variavel_do_token: { type: 'string', description: 'nome da variável do Windows com o token (não o token)' },
          certificado: { type: 'string', description: 'caminho do .crt do servidor, quando o certificado é próprio' },
          pasta_no_servidor: { type: 'string', description: 'a pasta das notas no servidor' },
          pasta_local: { type: 'string', description: 'a pasta das notas neste computador' },
        }, additionalProperties: false },
        mcp: { type: 'object', properties: {
          id: { type: 'string', description: 'nome curto (letras, números, - e _); o mesmo de um existente atualiza' },
          nome: { type: 'string' }, endereco: { type: 'string', description: 'https://.../mcp' },
          cabecalhos: { type: 'object', description: '{ "Nome": "valor" }; valor de chave só como ${VARIAVEL}; vazio tira o cabeçalho', additionalProperties: { type: 'string' } },
          agentes: { type: 'array', description: 'quais agentes recebem este MCP: todos, claude, codex, antigravity, opencode', items: { type: 'string' } },
          liberar: { type: 'boolean', description: 'true: as ferramentas dele rodam sem pedir permissão' },
          ativo: { type: 'boolean' },
        }, required: ['id'], additionalProperties: false },
        contexto: { type: 'string', description: 'o texto inteiro novo (substitui o atual)' },
        gerais: { type: 'object', properties: {
          max_janelas: { type: 'integer', minimum: 1, maximum: 64 }, pasta_trabalho: { type: 'string' },
          pensamento_no_palco: { type: 'boolean' }, atualizar_sozinho: { type: 'boolean' },
        }, additionalProperties: false },
      }, ['motivo']) },
    { name: 'pedir_segredo', description: 'Pede à pessoa valores que vão para um arquivo .env (chave de API, senha, usuário, token, string de conexão) sem que eles passem por você: aparece uma janela no Engram com um campo para cada variável, ela preenche e o Engram grava direto no arquivo. Você recebe só os nomes gravados, nunca os valores. Use sempre que o trabalho precisar de segredo: nunca peça para a pessoa colar segredo na conversa nem escreva segredo em arquivo. Depois disso o arquivo fica protegido: não leia, não mostre e não grave nele por conta própria (o Engram barra) e não imprima as variáveis; use-as pelo nome no código. Para mudar ou acrescentar variável nele, peça de novo por aqui. A resposta volta em até ~50 s; se a pessoa demorar, o resultado chega depois como mensagem.',
      inputSchema: objeto({
        motivo: { type: 'string', description: 'para que servem os valores, em uma ou duas frases (a pessoa lê na tela)' },
        arquivo: { type: 'string', description: 'o arquivo .env (ex.: .env, .env.local), relativo à sua pasta ou caminho inteiro; padrão: .env na sua pasta' },
        campos: { type: 'array', minItems: 1, maxItems: 20, items: { type: 'object', properties: {
          nome: { type: 'string', description: 'nome da variável, ex.: OPENAI_API_KEY' },
          descricao: { type: 'string', description: 'o que é e onde a pessoa acha, ex.: "chave da API, em platform.openai.com > API keys"' },
          secreto: { type: 'boolean', description: 'padrão true (campo escondido). false para o que não é segredo, como porta ou nome do banco: aí o valor volta para você' },
          valor: { type: 'string', description: 'sugestão já preenchida, só para campo com secreto=false' },
        }, required: ['nome'], additionalProperties: false } },
      }, ['motivo', 'campos']) },
  ];
}

/** O fluxo do pedido: no formato raso (nome, blocos e ligacoes no topo; arquivos em string) ou no antigo ({ fluxo: {...} }). Os arquivos viram lista. */
function fluxoDoPedido(a) {
  // modelo pequeno manda lista ou objeto como texto JSON ("blocos": "[{...}]"): tenta ler antes de desistir
  const lerJson = v => { if (typeof v !== 'string' || !/^\s*[[{]/.test(v)) return v; try { return JSON.parse(v); } catch { return v; } };
  a = { ...a, fluxo: lerJson(a.fluxo), blocos: lerJson(a.blocos), ligacoes: lerJson(a.ligacoes) };
  const f = a.fluxo && typeof a.fluxo === 'object' ? { ...a.fluxo, blocos: lerJson(a.fluxo.blocos), ligacoes: lerJson(a.fluxo.ligacoes) } : { id: a.id, nome: a.nome, blocos: a.blocos, ligacoes: a.ligacoes };
  const arquivos = v => (Array.isArray(v) ? v : String(v || '').split(/[,;\n]/)).map(x => String(x).trim()).filter(Boolean);
  return { ...f, blocos: (Array.isArray(f.blocos) ? f.blocos : []).map(b => (b && typeof b === 'object' ? { ...b, arquivos: arquivos(b.arquivos) } : b)) };
}

const texto = (t, erro = false) => ({ content: [{ type: 'text', text: t }], isError: erro });

async function tratar(janelas, sessao, m) {
  if (!m || typeof m !== 'object' || m.id === undefined || m.id === null) return null; // notificação
  const ok = result => ({ jsonrpc: '2.0', id: m.id, result });
  const p = m.params || {};
  if (m.method === 'initialize') {
    const pedida = String(p.protocolVersion || VERSAO_MAXIMA);
    return ok({ protocolVersion: pedida < VERSAO_MAXIMA ? pedida : VERSAO_MAXIMA, capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'engram', version: require('electron').app.getVersion() }, instructions: 'Ferramentas do time do Engram. Use equipe para ver com quem você pode falar e enviar para delegar ou devolver resultados.' });
  }
  if (m.method === 'ping') return ok({});
  if (m.method === 'tools/list') return ok({ tools: ferramentas(janelas) });
  if (m.method === 'tools/call') {
    const a = p.arguments || {};
    const codex = p._meta && p._meta['x-codex-turn-metadata']; // o Codex diz a id da conversa dele
    if (codex && codex.thread_id) janelas.registrarExterno(sessao, String(codex.thread_id));
    if (!janelas.ativas.has(sessao)) return ok(texto('Esta janela não está aberta no Engram.', true));
    try {
      switch (p.name) {
        case 'equipe': return ok(texto(JSON.stringify(janelas.equipe(sessao), null, 2)));
        case 'palco': return ok(texto(janelas.palco(sessao)));
        case 'tarefas': return ok(texto(janelas.tarefas ? janelas.tarefas.paraMaestro(sessao, { entregue: a.entregue, todas: !!a.todas }) : 'O quadro de tarefas não está ligado nesta versão.'));
        case 'enviar': return ok(texto(janelas.enviar(sessao, String(a.para || ''), String(a.mensagem || ''), a.arquivos, a.aviso === true)));
        case 'interromper': return ok(texto(await janelas.interromperPeloMaestro(sessao, String(a.quem || ''), String(a.mensagem || ''))));
        case 'ver_tela': return ok(texto(janelas.verTela(sessao, String(a.quem || ''), a.linhas ?? 60)));
        case 'fluxos': return ok(texto(janelas.fluxos ? janelas.fluxos.paraAgente() : 'Os fluxos não estão disponíveis.'));
        case 'fluxo_desenhar': return ok(texto(janelas.fluxos ? janelas.fluxos.desenhar(sessao, fluxoDoPedido(a)) : 'Os fluxos não estão disponíveis.'));
        case 'fluxo_marcar': return ok(texto(janelas.fluxos ? janelas.fluxos.marcar(sessao, a) : 'Os fluxos não estão disponíveis.'));
        case 'entregar_arquivo': return ok(texto(janelas.entregarArquivo(sessao, String(a.caminho || ''), a.nome)));
        case 'criar_agente': return ok(texto(await janelas.criarAgente(sessao, String(a.nome || ''), String(a.papel || 'livre'), String(a.modelo || ''), a.tarefa, a.agente ? String(a.agente) : null, a.setor ? String(a.setor) : '')));
        case 'ligar': return ok(texto(janelas.ligarJanelas(sessao, String(a.a ?? ''), String(a.b ?? ''))));
        case 'desligar': return ok(texto(janelas.desligarJanelas(sessao, String(a.a ?? ''), String(a.b ?? ''), a.confirmar_revisao === true)));
        case 'organizar_palco': return ok(texto(janelas.organizarPalco(sessao, String(a.modo || ''), a.posicoes)));
        case 'renomear': return ok(texto(janelas.renomearPeloMaestro(sessao, String(a.quem ?? ''), String(a.nome ?? ''))));
        case 'aplicar_template': return ok(texto(janelas.cenas ? await janelas.cenas.aplicarPeloMaestro(sessao, { template: a.template, palco: a.palco, a_pessoa_pediu: a.a_pessoa_pediu === true, prompts: a.prompts !== false }) : 'Os templates não estão ligados nesta versão.'));
        case 'destravar_janela': return ok(texto(await janelas.destravarJanela(sessao, a.quem, a.opcao)));
        case 'retomar_agente': return ok(texto(await janelas.retomarAgentes(sessao, a.agentes)));
        case 'remover_agente': return ok(texto(janelas.removerAgentes(sessao, a.agentes, a.confirmar_ocupados === true, a.confirmar_revisao === true)));
        case 'criar_setor': return ok(texto(janelas.criarSetor(sessao, a)));
        case 'editar_setor': return ok(texto(janelas.editarSetor(sessao, a)));
        case 'remover_setor': return ok(texto(janelas.removerSetor(sessao, a)));
        case 'ajustes': return ok(texto(janelas.ajustes ? JSON.stringify(janelas.ajustes.ver(), null, 2) : 'Os ajustes ainda não estão disponíveis: o Engram está abrindo.'));
        case 'ajustar': return ok(texto(janelas.ajustes ? await janelas.ajustes.pedir(sessao, a) : 'Os ajustes ainda não estão disponíveis: o Engram está abrindo.'));
        case 'pedir_segredo': return ok(texto(janelas.segredos ? await janelas.segredos.pedir(sessao, a) : 'Os pedidos de segredo ainda não estão disponíveis: o Engram está abrindo.'));
        default: return { jsonrpc: '2.0', id: m.id, error: { code: -32602, message: `ferramenta desconhecida: ${p.name}` } };
      }
    } catch (e) {
      return ok(texto(`Erro no Engram: ${e.message}`, true));
    }
  }
  return { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: `método desconhecido: ${m.method}` } };
}

// Os nomes das ferramentas (só as descrições dependem da pessoa e do palco). O Antigravity usa para carregá-las de saída.
// Sem os nomes (um erro aqui), a janela abre do mesmo jeito: só sem o eager.
function nomesDasFerramentas() {
  try { return ferramentas({ cfg: { papeis: {} }, provedores: { resumo: () => [] } }).map(f => f.name); } catch { return []; }
}

module.exports = { tratar, ferramentas, fluxoDoPedido, nomesDasFerramentas };
