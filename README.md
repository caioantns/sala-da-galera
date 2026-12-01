# SGStars Transmition

Sala privada para assistir junto com a galera do Discord: **YouTube sincronizado** ou **transmissão de tela**, com a voz continuando na call. O bot abre a sala com `/live abrir`, posta o link no canal e fecha tudo quando a live acaba.

O vídeo nunca passa pelo Discord. A sala é um site próprio (Express + Socket.IO), e a tela vai direto de navegador para navegador por WebRTC.

## Como funciona

| Modo | O que acontece |
| --- | --- |
| YouTube junto | Cada um toca o vídeo no próprio navegador. Play, pause e pulos de qualquer pessoa valem para todos, e quem entra no meio cai no ponto certo. Tem fila com capa, título e canal: cole vídeos ou playlists inteiras, e o próximo começa sozinho quando um acaba. |
| Busca | Digite o nome da música e escolha entre os resultados (capa, título, canal e duração), com Tocar agora ou + Fila. |
| Os dois juntos | YouTube e transmissão rodam ao mesmo tempo. Cada um escolhe a aba que quer ver, e um mixer deixa ajustar o volume de cada um (dá para ouvir os dois). Só recebe a transmissão quem abre a aba Tela. |
| Modo cinema | Esconde a lateral e aumenta o vídeo, com uma faixa de tocando/próximo. Esc sai. |
| Na sala | Reações com emoji por cima do vídeo, histórico com "Voltar" e "Já tocaram", e votação de 15 s para pular (mais de 50% dos votos; sozinho na sala, pula direto). |
| Tela | Uma pessoa transmite uma aba ou janela (Chrome/Edge no PC). O servidor só faz a sinalização; o vídeo vai direto (P2P) para cada espectador. Cada um ajusta o próprio volume da transmissão. |

## Rodar localmente

```bash
npm install
cp .env.example .env   # opcional
npm start              # http://localhost:3000
```

Sem `DISCORD_TOKEN`, roda só o site: abra a página inicial e crie uma sala.

## Variáveis de ambiente

| Variável | Para quê |
| --- | --- |
| `DISCORD_TOKEN` | Token do bot. Sem ele, o bot não liga. |
| `DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET` | Login com Discord (nome e avatar na sala). Sem o secret, a sala pede só o nome. |
| `YOUTUBE_API_KEY` | Chave da YouTube Data API v3 para buscar vídeos pelo nome. Sem ela, só funciona colando link. |
| `SESSION_SECRET` | Texto aleatório com 32+ caracteres que assina o cookie de login. |
| `GUILD_ID` | ID do servidor. O `/live` aparece na hora (sem isso, até 1 h). |
| `LIVE_ROLE_ID` | Cargo marcado quando uma live abre (opcional). |
| `PUBLIC_URL` | Endereço do site. No Railway é automático (`RAILWAY_PUBLIC_DOMAIN`). |
| `CREATE_KEY` | Exige uma chave para criar salas pela página inicial (opcional). |
| `TURN_URL`, `TURN_USERNAME`, `TURN_CREDENTIAL` | Servidor TURN para quem não consegue conectar direto na transmissão de tela. |

## Comandos do bot

| Comando | O que faz |
| --- | --- |
| `/live abrir [titulo] [modo]` | Cria a sala e posta o card com o botão **Assistir** |
| `/live parar` | Encerra a sua sala (ou a única aberta) |
| `/live lista` | Lista as salas abertas no servidor |
| `/live link` | Manda o link só para você |

A sala é excluída 30 s depois que a última pessoa sai (quem abriu pode sair à vontade). Sala que ninguém abriu fecha em 30 min, e nenhuma passa de 12 h. Quando a sala acaba, o card some do canal.

### Criar o bot

1. [Discord Developer Portal](https://discord.com/developers/applications) → **New Application** → aba **Bot** → **Reset Token** e copie para `DISCORD_TOKEN`.
2. **OAuth2 → URL Generator**: marque `bot` e `applications.commands`; permissões `View Channels`, `Send Messages`, `Embed Links`, `Mention Everyone` (só se usar `LIVE_ROLE_ID`).
3. Abra a URL gerada e adicione o bot ao servidor.

Nenhuma intent privilegiada é necessária.

### Login com Discord

Na mesma aplicação, aba **OAuth2**: copie o **Client Secret** para `DISCORD_CLIENT_SECRET` e, em **Redirects**, adicione `https://SEU-DOMINIO/auth/discord/callback`. O login usa só o escopo `identify` (nome e avatar).

## Limites

- As salas ficam na memória: um deploy ou reinício fecha as salas abertas.
- A transmissão de tela é P2P: quem transmite envia uma cópia para cada espectador, então funciona bem para poucas pessoas (algo como 3 a 5).
- Alguns vídeos do YouTube bloqueiam players externos. Para esses, use o modo Tela.
- Em algumas redes a conexão direta falha; aí é preciso configurar um TURN.
