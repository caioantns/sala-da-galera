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
  limparTexto,
  eventosSalas,
  iniciarFaxina,
} from "./salas.js";
import { iniciarBot } from "./bot.js";

const PORTA = Number(process.env.PORT) || 3000;
const URL_BASE = (
  process.env.PUBLIC_URL ||
  (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : `http://localhost:${PORTA}`)
).replace(/\/$/, "");
const CHAVE_CRIAR = process.env.CREATE_KEY || "";

const pastaPublica = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "public");
const linkDaSala = (id) => `${URL_BASE}/sala/${id}`;

// ---------- HTTP ----------
const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "10kb" }));
app.use(express.static(pastaPublica, { index: false }));

app.get("/", (_req, res) => res.sendFile(path.join(pastaPublica, "index.html")));
app.get("/sala/:id", (_req, res) => res.sendFile(path.join(pastaPublica, "sala.html")));
app.get("/health", (_req, res) => res.json({ ok: true }));

app.get("/api/config", (_req, res) => res.json({ precisaChave: Boolean(CHAVE_CRIAR) }));

app.post("/api/salas", (req, res) => {
  if (CHAVE_CRIAR && req.body?.chave !== CHAVE_CRIAR) {
    return res.status(401).json({ erro: "Chave inválida" });
  }
  const sala = criarSala({ titulo: req.body?.titulo, modo: req.body?.modo, anfitriao: req.body?.nome });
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
    const nome = limparTexto(dados?.nome, 24) || "Visitante";
    socket.data = { salaId: sala.id, nome };
    socket.join(sala.id);
    sala.participantes.set(socket.id, { id: socket.id, nome });
    sala.vaziaDesde = null;
    responder({ voce: socket.id, sala: salaPublica(sala) });
    emitirPresenca(sala);
  });

  socket.on("modo", (modo) => {
    const sala = salaDoSocket();
    if (!sala || (modo !== "youtube" && modo !== "tela")) return;
    mudarModo(sala, modo, socket.data.nome);
  });

  // YouTube: quem der play, pause, pular ou trocar de vídeo vale para todos
  socket.on("yt:atualizar", (dados) => {
    const sala = salaDoSocket();
    if (!sala || typeof dados !== "object" || dados === null) return;
    const videoId = typeof dados.videoId === "string" && /^[\w-]{11}$/.test(dados.videoId) ? dados.videoId : sala.yt.videoId;
    const tempo = Number.isFinite(dados.tempo) && dados.tempo >= 0 ? Math.min(dados.tempo, 86_400) : 0;
    if (!videoId) return;
    sala.yt = { videoId, tocando: Boolean(dados.tocando), tempo, atualizadoEm: Date.now(), por: socket.data.nome };
    if (sala.modo !== "youtube") mudarModo(sala, "youtube", socket.data.nome);
    socket.to(sala.id).emit("yt:estado", estadoYt(sala));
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
    if (sala.transmissor === socket.id) pararTransmissao(sala);
    else if (sala.transmissor) io.to(sala.transmissor).emit("tela:saiu", { id: socket.id });
    if (sala.participantes.size === 0) sala.vaziaDesde = Date.now();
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
