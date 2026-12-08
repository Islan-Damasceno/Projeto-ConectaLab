ConectaLab — Pegou, usou, devolveu.

App de aluguel de objetos para estudantes da UFABC (calculadora científica, jaleco, powerbank e carregador USB-C), com retirada e devolução em armários inteligentes no campus.

O protótipo tem três telas, servidas pelo mesmo programa:

Tela	Endereço	Para quê
App do aluno	/app/login	O que o visitante usa no celular: login, catálogo, Pix, retirada e devolução
Simulador do armário	/locker	Faz o papel do armário de verdade, no notebook ou no projetor do stand
Painel admin	/admin	Indicadores, abertura de porta e liberação de itens em higienização
1. O que instalar (só na primeira vez)
Node.js: em nodejs.org, baixe a versão LTS e instale clicando em Avançar até o fim.
Git: em git-scm.com, baixe e instale clicando em Avançar até o fim.

Para conferir, abra o PowerShell (tecla Windows → digite "PowerShell") e rode node -v e git --version. Os dois devem mostrar um número de versão.

2. Baixar o projeto (só na primeira vez)

No PowerShell, uma linha de cada vez:

powershell
cd ~\Documents
git clone https://github.com/Islan-Damasceno/Projeto-ConectaLab.git
cd Projeto-ConectaLab
npm install

Avisos em amarelo e o texto vulnerabilities são normais. Não rode npm audit fix --force.

Se o npm install mostrar um aviso de install-scripts citando better-sqlite3 (acontece nas versões novas do npm), libere a instalação do banco de dados:

powershell
npm install-scripts approve better-sqlite3
npm rebuild better-sqlite3

Por fim, crie o banco com os dados de demonstração (armários, portas e objetos):

powershell
npm run db:reset
3. Rodar o app
powershell
cd ~\Documents\Projeto-ConectaLab
npm run start:demo

Espere aparecer Rodando em http://localhost:3000 e deixe essa janela aberta (fechar a janela desliga o app). Depois abra no navegador, em duas janelas lado a lado:

localhost:3000/app/login: o celular do aluno
localhost:3000/locker: o armário
Abrir no celular dos visitantes (opcional)

Em outro PowerShell, com o app ligado:

powershell
cloudflared tunnel --url http://localhost:3000

Ele mostra um endereço https://….trycloudflare.com. No celular, abra esse endereço com /app/login no final. O endereço muda toda vez que o comando é rodado. O cloudflared precisa estar instalado no notebook (instruções).

No Android, pelo menu ⋮ → Instalar app do Chrome, o ConectaLab ganha ícone na tela inicial e abre em tela cheia. No iPhone, use Compartilhar → Adicionar à Tela de Início.

4. Roteiro da demonstração
No app, toque em Lucas Andrade (demonstração rápida) e em Entrar.
Escolha um objeto, o plano (por hora ou diária) e toque em Reservar.
Na tela do Pix, toque em Simular pagamento.
Toque em Destravar porta: a porta abre no armário, com som (clique antes em Ativar Som do Armário).
No armário, clique em Simular Fechamento, que representa a pessoa fechando a porta: o app mostra o cronômetro.
Toque em Devolver objeto e clique de novo em Simular Fechamento: o app mostra o recibo.

Para o próximo visitante: toque em Recomeçar demonstração no recibo, ou clique em ↺ Recomeçar demo no armário. Todas as portas ficam livres e o app volta para o login.

O login aceita só e-mail da UFABC (nome.sobrenome@aluno.ufabc.edu.br) e RA com 11 números começando com 11 + ano de ingresso (ex.: 11202412345).

5. Problemas comuns
O que aconteceu	O que fazer
Erro citando better-sqlite3 ao ligar	Rode os dois comandos do better-sqlite3 do passo 2 e tente de novo
address already in use / porta 3000 ocupada	O app já está ligado em outra janela: use aquela, ou feche-a e ligue de novo
Jaleco ou powerbank aparece "Higienizando"	É de propósito (limpeza/recarga após a devolução). Libere em /admin no botão Liberar Porta, ou use Recomeçar demo
A porta não aparece no armário	No armário, escolha o bloco certo (Bloco A / Bloco B)
Tela estranha depois de muitos testes	Recomeçar demo no armário, ou pare o app (Ctrl + C) e rode npm run db:reset
6. Para quem desenvolve
Comando	O que faz
npm run dev	Servidor (:3000) + front com recarga automática (:5173)
npm run dev:client	Só o front, em modo de teste (sem servidor, dados no navegador) em localhost:5173
npm run start:demo	Monta o front e liga tudo na porta 3000 (modo da feira)
npm run db:reset	Volta o banco aos dados de demonstração
npm test	Testes automáticos do backend
npm run typecheck	Checagem de tipos do TypeScript

Em npm run dev / dev:client aparece uma barra de desenvolvimento no topo, com atalhos para as telas e a troca entre Mock local (modo de teste) e Backend real. No start:demo ela não aparece e o app usa sempre o servidor.

📚 Documentação
Especificação funcional e de produto: requisitos, regras de negócio, jornadas e telas
Arquitetura técnica: stack, diagramas, banco de dados, API e WebSocket
Plano de trabalho dos 3 devs: divisão de arquivos e cards
Backend — core comercial (Dev 2)
Backend — tempo real e IoT (Dev 3)
