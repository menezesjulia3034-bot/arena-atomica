# Arena Atômica

Jogo educativo de Química para dois jogadores. As rodadas combinam perguntas de múltipla escolha com combates em uma arena voxel. O objetivo é incentivar a prática de recuperação de conteúdo e oferecer uma revisão explicada após o duelo. O banco atual é voltado a estudantes que estão revisando química orgânica e biomoléculas no nível do Simulado P2.

## Rodando o jogo

Com Docker:

```sh
docker compose up --build -d
```

Sem Docker, com Python 3.14:

```sh
python3 server.py --port 8000
```

Abra `http://localhost:8000`. Para testar um duelo local, use duas contas em perfis separados do navegador ou em uma janela normal e uma anônima. No Docker, o SQLite fica no volume `reacao-data`. Sem Docker, o arquivo padrão é `reacao.sqlite3`. Use `REACAO_PORT` para mudar a porta publicada pelo Compose.

## Como jogar

1. Entre na sua conta e selecione **Ir para a arena** no painel. Escolha um químico e clique em **Ficar pronto**. A fila reúne dois jogadores prontos e inicia uma contagem de três segundos.
2. Responda clicando em uma alternativa ou com as teclas **1 a 4**. Há 35 segundos para a primeira resposta. Depois dela, o outro jogador recebe 15 segundos.
3. Cada acerto vale um ponto. Se só um acertar, o outro perde vida. A cada três acertos, o jogador carrega um especial. Os dois acertando, ambos esquivam.
4. Vence quem derrubar o oponente ou terminar a décima rodada com mais vida. Vidas iguais dão empate. A pontuação serve para acompanhar o desempenho no quiz.
5. Consulte as explicações em **O que você aprendeu?**. O histórico exibe os duelos em páginas de dez, com filtro por resultado, busca pelo nome do adversário, filtro por período, detalhes das partidas e sugestões de revisão a partir dos erros recentes. **Jogar novamente** volta à fila geral. Em **Perfil**, edite seu nome de exibição e consulte o total de duelos, pontos, precisão e acertos, erros e questões em branco por assunto. Clique em um assunto para abrir a aula correspondente.

## Ranking de duelos

Entre na conta e abra **Ranking**. O pódio mostra os últimos químicos escolhidos pelos jogadores nas três primeiras colocações. Clique em um boneco ou em um nome da lista para abrir os números do jogador. A classificação considera os duelos concluídos entre contas. Selecione **Geral**, **Últimos 7 dias** ou **Últimos 30 dias**. Pontos e desempates usam os duelos do período selecionado. Vitória vale 3 pontos, empate vale 1 e derrota vale 0. Os desempates usam, em ordem, os pontos em confrontos diretos entre os empatados na pontuação geral, os acertos em questões difíceis e as vitórias após ficar pelo menos 25 PV atrás. Se a igualdade persistir, os jogadores dividem a posição. A lista mostra até 50 jogadores. Busque por parte do nome para localizar alguém sem alterar a posição original. Sua posição aparece separadamente quando fica fora dos resultados. Use **Minha posição** para ir direto à sua linha ou abra **Ver minha posição no ranking** ao fim de um duelo.

## Contas e dados antigos

Cadastre um nome de exibição, e-mail e senha com pelo menos 12 caracteres. Use o mesmo e-mail e senha em outro navegador para abrir o mesmo perfil. Cada sessão dura até 30 dias e pode ser encerrada pelo perfil. A senha é derivada com scrypt e sal aleatório. A consulta pública de estado não cria jogadores.

No cadastro, **Transferir os duelos do perfil antigo deste navegador** aparece se houver um cookie antigo válido. Marque para vincular esse perfil à nova conta. O vínculo é único e mantém as referências das partidas. Registros antigos sem prova de titularidade ficam preservados no banco.

## Laboratório e treino solo

O painel pós-login mostra quantas aulas e treinos você concluiu e quantas questões acertou no treino solo. As **Sugestões de revisão** levam direto às aulas dos temas em que você mais errou nos duelos recentes.

Abra **Laboratório de estudos** no lobby ou clique em um tema recomendado no histórico. O laboratório oferece oito aulas com conceitos e exemplos. Além dos cinco temas do Simulado P2, você pode revisar funções orgânicas, polaridade e solubilidade e ligações peptídicas. As aulas também ficam disponíveis para visitantes. Ao entrar na conta, use **Marcar como concluída** para acompanhar seu progresso e **Desmarcar conclusão** para desfazer a marcação. O atalho **Continuar estudos** no painel abre a primeira aula pendente. Dentro do laboratório, **Próxima aula pendente** avança para outro assunto ainda em aberto. O botão **Praticar** abre o treino do assunto correspondente ou de um tema relacionado. Também é possível entrar pelo botão **Treinar sozinho**.

O banco solo tem 24 questões autorais, organizadas por assunto e dificuldade. No treino por assunto, cada resposta traz uma explicação. O modo **Simulado** sorteia uma questão por assunto na dificuldade escolhida e mostra o resultado e a revisão de erros ao final. O servidor corrige as respostas e salva os resultados na conta. Se você sair durante uma atividade, use **Retomar atividade** para voltar à primeira questão sem resposta, inclusive em outro navegador. Começar outro treino substitui a tentativa em andamento. Abra **Painel → Histórico de treinos** ou clique em **Ver histórico** após concluir uma atividade. Navegue pelas tentativas em páginas de dez e filtre por modo. Você pode reabrir a revisão de qualquer tentativa concluída, inclusive em outro navegador. **Voltar ao histórico** mantém a página e o filtro que você estava consultando. Use **Refazer questões erradas** para praticar só os erros daquele resultado. A nova tentativa fica registrada separadamente.

## Arquitetura e dados

- `index.html`, `style.css` e `game.js` implementam lobby, duelo e revisão. `arena.js` desenha personagens, cenários e efeitos com Canvas 2D.
- `server.py` serve a interface e a API HTTP. O navegador consulta o estado periodicamente. Prazos, respostas, pontuação e resultado são decididos e validados no servidor.
- O SQLite guarda `accounts`, `sessions`, `players` e `matches`. Cada conta tem um identificador permanente e vincula um jogador às suas atividades. O banco armazena somente o hash dos tokens de sessão. Uma partida referencia dois jogadores e persiste seu estado e as rodadas em JSON. A ordem das alternativas é comum aos dois jogadores da rodada e fica registrada para reabrir o gabarito. Duelos anteriores ao embaralhamento usam a ordem original.
- `questions.json` contém as 90 questões derivadas do `Simulado_P2_90_questoes.pdf`, com dificuldade, tema, alternativa correta e explicação. A fonte informa a origem do banco. A revisão científica independente ainda está pendente.

## Publicação com HTTPS

O servidor Python fala HTTP. Para disponibilizá-lo em HTTPS, use um proxy reverso que termine TLS e configure a origem pública exata, incluindo a porta se ela não for padrão.

```sh
REACAO_PUBLIC_ORIGIN=https://arena.exemplo.com docker compose up --build -d
```

Sem Docker, use a mesma variável ou `--public-origin https://arena.exemplo.com`. Com origem HTTPS configurada, o servidor emite cookies `Secure` e rejeita requisições de escrita de outra origem quando o navegador informa a origem. Restrinja o acesso direto à porta do aplicativo no ambiente de publicação. O acesso local por HTTP continua disponível sem essa configuração.

## Testes

```sh
python3 -B -m unittest discover -s tests -v
node --check game.js
node --check arena.js
docker compose config --quiet
```

A suíte cobre contagem regressiva, cancelamento, respostas simultâneas, duplicidade, timeout, privacidade da resposta antes da revelação, reconexão, revisão de duelos antigos e persistência do resultado. Os testes por HTTP também verificam os cookies, a validação do corpo das requisições e o acesso ao histórico. Use duas sessões no navegador para conferir foco, mensagens, efeitos, navegação e responsividade.

## Recuperação de senha

Configure `REACAO_PUBLIC_ORIGIN` com a URL HTTPS pública. Configure também `REACAO_SMTP_HOST`, `REACAO_SMTP_FROM` e, se o serviço exigir autenticação, `REACAO_SMTP_USER` e `REACAO_SMTP_PASSWORD`. Defina `REACAO_SMTP_PORT` se o servidor usar uma porta diferente de 465. A conexão usa TLS implícito. No Docker Compose, esses valores podem ser fornecidos pelo ambiente ou por um `.env` local. Mantenha a senha SMTP fora do repositório.

Depois de configurar o envio, abra **Esqueci minha senha** na tela de entrada. O link vale 30 minutos e só pode ser usado uma vez. A redefinição encerra as sessões abertas da conta. Teste o recebimento do e-mail no serviço escolhido antes de disponibilizar o fluxo.

## Limitações

XP, conquistas e desafios são módulos futuros. Exposição pública ainda exige um proxy HTTPS e avaliação de limites de requisição, retenção de dados e capacidade sob carga.
