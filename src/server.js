import "dotenv/config";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { Server } from "socket.io";
import {
  criarSala,
  pegarSala,
  encerrarSala,
  listarSalas,
  salaPublica,
  estadoYt,
  filaPublica,
  novoItem,
  LIMITE_FILA,
  limparTexto,
  eventosSalas,
  iniciarFaxina,
} from "./salas.js";
import { iniciarBot } from "./bot.js";
import { buscarInfo, infoEmCache } from "./titulos.js";
import { configurarLogin, usuarioDoCookie, loginAtivo } from "./login.js";
import { buscarVideos, buscaAtiva } from "./busca.js";

const PORTA = Number(process.env.PORT) || 3000;
const URL_BASE = (
  process.env.PUBLIC_URL ||
  (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : `http://localhost:${PORTA}`)
).replace(/\/$/, "");
const CHAVE_CRIAR = process.env.CREATE_KEY || "";
const FOLGA_SALA_VAZIA_MS = 30_000;

const pastaPublica = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "public");
const linkDaSala = (id) => `${URL_BASE}/sala/${id}`;

// ---------- HTTP ----------
const app = express();
app.disable("x-powered-by");
app.set("trust proxy", 1); // atrás do proxy do Railway: req.ip é o IP de quem acessa
app.use(express.json({ limit: "10kb" }));
app.use(express.static(pastaPublica, { index: false }));

configurarLogin(app, URL_BASE);

app.get("/", (_req, res) => res.sendFile(path.join(pastaPublica, "index.html")));
app.get("/sala/:id", (_req, res) => res.sendFile(path.join(pastaPublica, "sala.html")));
app.get("/health", (_req, res) => res.json({ ok: true }));

app.get("/api/config", (_req, res) => res.json({ precisaChave: Boolean(CHAVE_CRIAR), login: loginAtivo, busca: buscaAtiva }));

// Busca de vídeos pelo nome: no máximo 15 buscas por minuto por pessoa
const buscasRecentes = new Map(); // quem -> [instantes]
app.get("/api/busca", async (req, res) => {
  if (!buscaAtiva) return res.status(503).json({ erro: "A busca ainda não foi configurada (falta a chave da API do YouTube)." });
  const usuario = usuarioDoCookie(req.headers.cookie);
  if (loginAtivo && !usuario) return res.status(401).json({ erro: "Entre com o Discord para buscar." });
  const q = typeof req.query.q === "string" ? req.query.q.trim() : "";
  if (q.length < 2) return res.status(400).json({ erro: "Digite pelo menos 2 letras." });

  const quem = usuario?.discordId || req.ip;
  const agora = Date.now();
  const lista = (buscasRecentes.get(quem) || []).filter((t) => agora - t < 60_000);
  if (lista.length >= 15) return res.status(429).json({ erro: "Calma! Muitas buscas seguidas, espere um minutinho." });
  lista.push(agora);
  buscasRecentes.set(quem, lista);
  if (buscasRecentes.size > 1000) buscasRecentes.clear();

  try {
    res.json({ resultados: await buscarVideos(q) });
  } catch (err) {
    console.error("❌ Busca no YouTube falhou:", err?.message ?? err);
    res.status(502).json({ erro: err.cota ? "A cota diária de buscas do YouTube acabou. Volta amanhã, ou cole o link." : "O YouTube não respondeu. Tente de novo." });
  }
});

app.post("/api/salas", (req, res) => {
  if (CHAVE_CRIAR && req.body?.chave !== CHAVE_CRIAR) {
    return res.status(401).json({ erro: "Chave inválida" });
  }
  const usuario = usuarioDoCookie(req.headers.cookie);
  if (loginAtivo && !usuario) return res.status(401).json({ erro: "Entre com o Discord para abrir uma sala" });
  const sala = criarSala({ titulo: req.body?.titulo, modo: req.body?.modo, anfitriao: usuario?.nome ?? req.body?.nome });
  res.status(201).json({ id: sala.id, link: linkDaSala(sala.id) });
});

app.get("/api/salas/:id", (req, res) => {
  const sala = pegarSala(req.params.id);
  if (!sala) return res.status(404).json({ erro: "Sala não encontrada ou já encerrada" });
  res.json(salaPublica(sala));
});

app.get("/api/ice", (_req, res) => {
  const iceServers = [{ urls: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"] }];
  if (process.env.TURN_URL) {
    iceServers.push({
      urls: process.env.TURN_URL.split(",").map((u) => u.trim()).filter(Boolean),
      username: process.env.TURN_USERNAME || undefined,
      credential: process.env.TURN_CREDENTIAL || undefined,
    });
  }
  res.json({ iceServers });
});

// ---------- Tempo real ----------
const servidor = http.createServer(app);
const io = new Server(servidor, { maxHttpBufferSize: 64_000 });

const listaParticipantes = (sala) => [...sala.participantes.values()];

function emitirPresenca(sala) {
  io.to(sala.id).emit("presenca", { participantes: listaParticipantes(sala), transmissor: salaPublica(sala).transmissor });
}

function pararTransmissao(sala) {
  if (!sala.transmissor) return;
  sala.transmissor = null;
  io.to(sala.id).emit("tela:parou");
}

function pausarYt(sala, por) {
  if (!sala.yt.tocando) return;
  sala.yt = { ...sala.yt, tempo: estadoYt(sala).posicao, tocando: false, atualizadoEm: Date.now(), por };
  io.to(sala.id).emit("yt:estado", estadoYt(sala));
}

// ---- Fila do YouTube ----
const filasPendentes = new Map(); // salaId -> timeout (agrupa várias atualizações de título)

function emitirFila(sala) {
  clearTimeout(filasPendentes.get(sala.id));
  filasPendentes.delete(sala.id);
  io.to(sala.id).emit("fila", filaPublica(sala));
}

function emitirFilaDepois(sala) {
  if (filasPendentes.has(sala.id)) return;
  filasPendentes.set(sala.id, setTimeout(() => emitirFila(sala), 400));
}

const LIMITE_HISTORICO = 100;
const DURACAO_VOTACAO_MS = 15_000;
const EMOJIS = new Set(["😂", "🔥", "💀", "👏", "❤️", "😮", "😭", "🤡"]);

// registrar=false é usado pelo "voltar", que tira o vídeo do histórico em vez de pôr
function tocarItem(sala, item, por, registrar = true) {
  if (registrar && sala.atual && sala.atual !== item) {
    sala.historico.push(sala.atual);
    if (sala.historico.length > LIMITE_HISTORICO) sala.historico.shift();
  }
  cancelarVotacao(sala, "o vídeo mudou");
  sala.atual = item;
  sala.yt = { videoId: item.videoId, itemId: item.id, tocando: true, tempo: item.inicio || 0, atualizadoEm: Date.now(), por };
  if (sala.modo !== "youtube") mudarModo(sala, "youtube", por);
  io.to(sala.id).emit("yt:estado", estadoYt(sala));
}

function avancar(sala, por) {
  const proximo = sala.fila.shift();
  if (proximo) tocarItem(sala, proximo, por);
  else {
    // Fila acabou: o vídeo atual fica parado
    sala.yt = { ...sala.yt, tempo: estadoYt(sala).posicao, tocando: false, atualizadoEm: Date.now(), por };
    io.to(sala.id).emit("yt:estado", { ...estadoYt(sala), fimDaFila: true });
  }
  emitirFila(sala);
}

function voltar(sala, por) {
  const anterior = sala.historico.pop();
  if (!anterior) return false;
  if (sala.atual) sala.fila.unshift(sala.atual);
  tocarItem(sala, anterior, por, false);
  emitirFila(sala);
  return true;
}

// ---- Votação para pular ----
// Quem pede já vota sim. Acaba antes dos 15 s se a maioria da sala já decidiu;
// no fim do tempo, conta só quem votou: mais de 50% de sim pula.
function placar(sala) {
  const v = sala.votacao;
  let sim = 0;
  let nao = 0;
  for (const voto of v.votos.values()) voto ? sim++ : nao++;
  return { sim, nao, total: sala.participantes.size };
}

function estadoVotacao(sala) {
  const v = sala.votacao;
  return { id: v.id, itemId: v.itemId, titulo: v.titulo, por: v.por, restante: Math.max(0, v.fim - Date.now()), duracao: DURACAO_VOTACAO_MS, ...placar(sala), votos: Object.fromEntries(v.votos) };
}

function conferirVotacao(sala, tempoAcabou = false) {
  const v = sala.votacao;
  if (!v) return;
  const { sim, nao, total } = placar(sala);
  let aprovado = null;
  if (sim > total / 2) aprovado = true;
  else if (nao >= total / 2) aprovado = false;
  else if (tempoAcabou) aprovado = sim / (sim + nao) > 0.5;
  if (aprovado === null) {
    io.to(sala.id).emit("votacao", estadoVotacao(sala));
    return;
  }
  clearTimeout(v.timer);
  sala.votacao = null;
  io.to(sala.id).emit("votacao:fim", { id: v.id, aprovado, sim, nao, titulo: v.titulo });
  if (aprovado && sala.atual?.id === v.itemId) avancar(sala, "");
}

function cancelarVotacao(sala, motivo) {
  const v = sala.votacao;
  if (!v) return;
  clearTimeout(v.timer);
  sala.votacao = null;
  io.to(sala.id).emit("votacao:fim", { id: v.id, cancelada: true, motivo });
}

function pedirParaPular(sala, socket) {
  if (!sala.atual) return;
  if (sala.participantes.size <= 1) return avancar(sala, socket.data.nome); // sozinho: pula direto
  if (sala.votacao) {
    sala.votacao.votos.set(socket.id, true);
    return conferirVotacao(sala);
  }
  sala.votacao = {
    id: Math.random().toString(36).slice(2, 10),
    itemId: sala.atual.id,
    titulo: sala.atual.titulo || "este vídeo",
    por: socket.data.nome,
    fim: Date.now() + DURACAO_VOTACAO_MS,
    votos: new Map([[socket.id, true]]),
    timer: setTimeout(() => conferirVotacao(sala, true), DURACAO_VOTACAO_MS),
  };
  conferirVotacao(sala);
}

async function preencherTitulos(sala, itens) {
  await Promise.all(
    itens
      .filter((i) => !i.titulo)
      .map(async (item) => {
        Object.assign(item, await buscarInfo(item.videoId));
        if (item.titulo && pegarSala(sala.id)) emitirFilaDepois(sala);
      }),
  );
}

function mudarModo(sala, modo, por) {
  if (sala.modo === modo) return;
  sala.modo = modo;
  if (modo === "tela") pausarYt(sala, por);
  else pararTransmissao(sala);
  io.to(sala.id).emit("modo", { modo, por });
}

io.on("connection", (socket) => {
  const salaDoSocket = () => pegarSala(socket.data.salaId);

  socket.on("entrar", (dados, responder) => {
    if (typeof responder !== "function") return;
    const sala = pegarSala(dados?.salaId);
    if (!sala) return responder({ erro: "Sala não encontrada ou já encerrada" });
    const usuario = usuarioDoCookie(socket.handshake.headers.cookie);
    if (loginAtivo && !usuario) return responder({ erro: "login" });
    const nome = usuario?.nome || limparTexto(dados?.nome, 24) || "Visitante";
    const avatar = usuario?.avatar ?? null;
    socket.data = { salaId: sala.id, nome, avatar };
    socket.join(sala.id);
    sala.participantes.set(socket.id, { id: socket.id, nome, avatar, discordId: usuario?.discordId ?? null });
    sala.vaziaDesde = null;
    clearTimeout(sala.timerVazia); // alguém voltou antes da sala ser excluída
    sala.timerVazia = null;
    responder({ voce: socket.id, sala: salaPublica(sala), votacao: sala.votacao ? estadoVotacao(sala) : null });
    emitirPresenca(sala);
  });

  socket.on("modo", (modo) => {
    const sala = salaDoSocket();
    if (!sala || (modo !== "youtube" && modo !== "tela")) return;
    mudarModo(sala, modo, socket.data.nome);
  });

  // YouTube: play, pause e pulos no vídeo atual valem para todos
  socket.on("yt:atualizar", (dados) => {
    const sala = salaDoSocket();
    if (!sala || typeof dados !== "object" || dados === null) return;
    if (!sala.yt.videoId || dados.videoId !== sala.yt.videoId) return; // evento atrasado de um vídeo que já saiu
    const tempo = Number.isFinite(dados.tempo) && dados.tempo >= 0 ? Math.min(dados.tempo, 86_400) : 0;
    sala.yt = { ...sala.yt, tocando: Boolean(dados.tocando), tempo, atualizadoEm: Date.now(), por: socket.data.nome };
    if (sala.modo !== "youtube") mudarModo(sala, "youtube", socket.data.nome);
    socket.to(sala.id).emit("yt:estado", estadoYt(sala));
  });

  // ---- Fila ----
  socket.on("fila:adicionar", (dados) => {
    const sala = salaDoSocket();
    if (!sala || !Array.isArray(dados?.itens)) return;
    const nome = socket.data.nome;
    const itens = dados.itens
      .slice(0, 200)
      .filter((i) => typeof i?.videoId === "string" && /^[\w-]{11}$/.test(i.videoId))
      .map((i) => {
        const inicio = Number.isFinite(i.inicio) && i.inicio > 0 ? Math.min(i.inicio, 86_400) : 0;
        const item = novoItem(i.videoId, nome, inicio);
        Object.assign(item, infoEmCache(i.videoId));
        // Vindo da busca, já chega com título e canal (o servidor confere depois pelo YouTube)
        if (!item.titulo && typeof i.titulo === "string") item.titulo = limparTexto(i.titulo, 200);
        if (!item.canal && typeof i.canal === "string") item.canal = limparTexto(i.canal, 100);
        item.porAvatar = socket.data.avatar ?? null;
        return item;
      });
    if (!itens.length) return;

    if (dados.agora || !sala.atual) {
      const [primeiro, ...resto] = itens;
      sala.fila.unshift(...resto);
      tocarItem(sala, primeiro, nome);
    } else {
      sala.fila.push(...itens);
    }
    if (sala.fila.length > LIMITE_FILA) sala.fila.length = LIMITE_FILA;
    emitirFila(sala);
    preencherTitulos(sala, itens);
  });

  socket.on("fila:pular", () => {
    const sala = salaDoSocket();
    if (sala) pedirParaPular(sala, socket);
  });

  socket.on("votar", (dados) => {
    const sala = salaDoSocket();
    if (!sala?.votacao || dados?.id !== sala.votacao.id) return;
    sala.votacao.votos.set(socket.id, Boolean(dados.sim));
    conferirVotacao(sala);
  });

  socket.on("fila:voltar", () => {
    const sala = salaDoSocket();
    if (sala) voltar(sala, socket.data.nome);
  });

  // Toca de novo um vídeo do histórico (uma cópia, para a fila ter ids únicos)
  socket.on("historico:tocar", (dados) => {
    const sala = salaDoSocket();
    const antigo = sala?.historico.find((x) => x.id === dados?.itemId);
    if (!antigo) return;
    const item = novoItem(antigo.videoId, socket.data.nome);
    Object.assign(item, { titulo: antigo.titulo, canal: antigo.canal, porAvatar: socket.data.avatar ?? null });
    tocarItem(sala, item, socket.data.nome);
    emitirFila(sala);
  });

  // Reações: no máximo 6 a cada 3 s por pessoa
  socket.on("reacao", (emoji) => {
    const sala = salaDoSocket();
    if (!sala || !EMOJIS.has(emoji)) return;
    const agora = Date.now();
    socket.data.reacoes = (socket.data.reacoes || []).filter((t) => agora - t < 3000);
    if (socket.data.reacoes.length >= 6) return;
    socket.data.reacoes.push(agora);
    io.to(sala.id).emit("reacao", { emoji, nome: socket.data.nome, avatar: socket.data.avatar ?? null });
  });

  // Cada navegador avisa quando o vídeo acaba; só o primeiro aviso do vídeo atual conta
  socket.on("yt:terminou", (dados) => {
    const sala = salaDoSocket();
    if (sala?.atual && dados?.itemId === sala.atual.id) avancar(sala, "");
  });

  socket.on("fila:tocar", (dados) => {
    const sala = salaDoSocket();
    const i = sala ? sala.fila.findIndex((x) => x.id === dados?.itemId) : -1;
    if (i < 0) return;
    const [item] = sala.fila.splice(i, 1);
    tocarItem(sala, item, socket.data.nome);
    emitirFila(sala);
  });

  socket.on("fila:remover", (dados) => {
    const sala = salaDoSocket();
    const i = sala ? sala.fila.findIndex((x) => x.id === dados?.itemId) : -1;
    if (i < 0) return;
    sala.fila.splice(i, 1);
    emitirFila(sala);
  });

  socket.on("fila:mover", (dados) => {
    const sala = salaDoSocket();
    const i = sala ? sala.fila.findIndex((x) => x.id === dados?.itemId) : -1;
    const j = i + (dados?.direcao === -1 ? -1 : 1);
    if (i < 0 || j < 0 || j >= sala.fila.length) return;
    [sala.fila[i], sala.fila[j]] = [sala.fila[j], sala.fila[i]];
    emitirFila(sala);
  });

  socket.on("fila:limpar", () => {
    const sala = salaDoSocket();
    if (!sala || !sala.fila.length) return;
    sala.fila = [];
    emitirFila(sala);
  });

  // Tela: uma pessoa transmite por vez, o servidor só repassa a sinalização WebRTC
  socket.on("tela:comecar", (responder) => {
    const sala = salaDoSocket();
    const responda = typeof responder === "function" ? responder : () => {};
    if (!sala) return responda({ erro: "Sala encerrada" });
    if (sala.transmissor && sala.transmissor !== socket.id && sala.participantes.has(sala.transmissor)) {
      return responda({ erro: `${sala.participantes.get(sala.transmissor).nome} já está transmitindo` });
    }
    mudarModo(sala, "tela", socket.data.nome);
    sala.transmissor = socket.id;
    responda({ ok: true });
    socket.to(sala.id).emit("tela:comecou", { id: socket.id, nome: socket.data.nome });
    emitirPresenca(sala);
  });

  socket.on("tela:parar", () => {
    const sala = salaDoSocket();
    if (sala?.transmissor === socket.id) {
      pararTransmissao(sala);
      emitirPresenca(sala);
    }
  });

  socket.on("tela:quero-ver", () => {
    const sala = salaDoSocket();
    if (sala?.transmissor && sala.transmissor !== socket.id) {
      io.to(sala.transmissor).emit("tela:espectador", { id: socket.id });
    }
  });

  socket.on("sinal", (msg) => {
    const sala = salaDoSocket();
    if (!sala || typeof msg?.para !== "string" || !sala.participantes.has(msg.para)) return;
    io.to(msg.para).emit("sinal", { de: socket.id, dados: msg.dados });
  });

  socket.on("disconnect", () => {
    const sala = salaDoSocket();
    if (!sala) return;
    sala.participantes.delete(socket.id);
    if (sala.votacao) conferirVotacao(sala);
    if (sala.transmissor === socket.id) pararTransmissao(sala);
    else if (sala.transmissor) io.to(sala.transmissor).emit("tela:saiu", { id: socket.id });
    if (sala.participantes.size === 0) {
      // Saiu o último: exclui a sala. A folga cobre quem só recarregou a página ou teve a internet piscando.
      sala.vaziaDesde = Date.now();
      clearTimeout(sala.timerVazia);
      sala.timerVazia = setTimeout(() => {
        if (sala.participantes.size === 0) encerrarSala(sala.id, "todo mundo saiu");
      }, FOLGA_SALA_VAZIA_MS);
    }
    emitirPresenca(sala);
  });
});

eventosSalas.on("encerrada", (sala, motivo) => {
  io.to(sala.id).emit("sala:encerrada", { motivo });
  io.in(sala.id).socketsLeave(sala.id);
});

iniciarFaxina();
servidor.listen(PORTA, () => {
  console.log(`🌐 SGStars Transmition em ${URL_BASE} (porta ${PORTA})`);
  iniciarBot({ linkDaSala }).catch((err) => console.error("❌ Bot não iniciou:", err?.message ?? err));
});

// Num deploy ou reinício, fecha as salas (o bot atualiza os cards) antes de sair
let saindo = false;
for (const sinal of ["SIGTERM", "SIGINT"]) {
  process.on(sinal, () => {
    if (saindo) return;
    saindo = true;
    for (const sala of listarSalas()) encerrarSala(sala.id, "o servidor reiniciou");
    setTimeout(() => process.exit(0), 2500).unref();
    servidor.close();
  });
}
