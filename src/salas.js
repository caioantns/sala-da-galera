import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";

// Guarda as salas na memória. Se o servidor reiniciar, as salas abertas somem
// (o bot avisa no card). Para um grupo de amigos isso é suficiente.

export const eventosSalas = new EventEmitter();

const salas = new Map();
const ALFABETO = "abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const VAZIA_POR_MS = 30 * 60_000; // sala que ninguém abriu fecha depois de 30 min
const IDADE_MAXIMA_MS = 12 * 60 * 60_000; // e no máximo 12 h depois de aberta

function novoId(tamanho = 12) {
  let id = "";
  for (const byte of randomBytes(tamanho)) id += ALFABETO[byte % ALFABETO.length];
  return id;
}

export function limparTexto(valor, max) {
  if (typeof valor !== "string") return "";
  return valor.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, max);
}

export function criarSala({ titulo, modo = "youtube", anfitriao = "", discord = null } = {}) {
  let id;
  do id = novoId();
  while (salas.has(id));

  const agora = Date.now();
  const sala = {
    id,
    titulo: limparTexto(titulo, 80) || "Live da SGStars",
    modo: modo === "tela" ? "tela" : "youtube",
    anfitriao: limparTexto(anfitriao, 32),
    criadaEm: agora,
    vaziaDesde: agora,
    participantes: new Map(), // socketId -> { id, nome }
    transmissor: null, // socketId de quem está transmitindo a tela
    yt: { videoId: null, itemId: null, tocando: false, tempo: 0, atualizadoEm: agora, por: "" },
    atual: null, // item da fila que está tocando: { id, videoId, titulo, por }
    fila: [], // próximos itens
    historico: [], // o que já tocou, do mais antigo ao mais recente
    votacao: null, // votação para pular em andamento
    discord, // { guildId, canalId, mensagemId, anfitriaoId, canalVozId } quando aberta pelo bot
  };
  salas.set(id, sala);
  eventosSalas.emit("criada", sala);
  return sala;
}

export function pegarSala(id) {
  return typeof id === "string" ? salas.get(id) : undefined;
}

export function listarSalas() {
  return [...salas.values()];
}

export function encerrarSala(id, motivo = "encerrada") {
  const sala = salas.get(id);
  if (!sala) return false;
  clearTimeout(sala.timerVazia);
  clearTimeout(sala.votacao?.timer);
  salas.delete(id);
  sala.encerradaEm = Date.now();
  eventosSalas.emit("encerrada", sala, motivo);
  return true;
}

// Posição atual do vídeo, calculada no servidor, para quem entra no meio
export function posicaoYt(sala, agora = Date.now()) {
  const { yt } = sala;
  return yt.tocando ? yt.tempo + (agora - yt.atualizadoEm) / 1000 : yt.tempo;
}

export function estadoYt(sala) {
  return {
    videoId: sala.yt.videoId,
    itemId: sala.yt.itemId,
    tocando: sala.yt.tocando,
    posicao: posicaoYt(sala),
    por: sala.yt.por,
  };
}

export const LIMITE_FILA = 300;

export function novoItem(videoId, por, inicio = 0) {
  return { id: novoId(8), videoId, titulo: "", canal: "", por: limparTexto(por, 24), inicio };
}

export function filaPublica(sala) {
  const semInicio = ({ id, videoId, titulo, canal, por, porAvatar }) => ({ id, videoId, titulo, canal, por, porAvatar });
  return {
    atual: sala.atual ? semInicio(sala.atual) : null,
    proximos: sala.fila.map(semInicio),
    historico: sala.historico.slice(-50).reverse().map(semInicio), // mais recente primeiro
  };
}

export function salaPublica(sala) {
  const transmissor = sala.transmissor ? sala.participantes.get(sala.transmissor) : null;
  return {
    id: sala.id,
    titulo: sala.titulo,
    modo: sala.modo,
    anfitriao: sala.anfitriao,
    criadaEm: sala.criadaEm,
    transmissor: transmissor ? { id: transmissor.id, nome: transmissor.nome } : null,
    yt: estadoYt(sala),
    fila: filaPublica(sala),
    participantes: [...sala.participantes.values()],
  };
}

export function iniciarFaxina() {
  setInterval(() => {
    const agora = Date.now();
    for (const sala of salas.values()) {
      if (sala.participantes.size === 0 && sala.vaziaDesde && agora - sala.vaziaDesde > VAZIA_POR_MS) {
        encerrarSala(sala.id, "ninguém entrou em 30 minutos");
      } else if (agora - sala.criadaEm > IDADE_MAXIMA_MS) {
        encerrarSala(sala.id, "passou de 12 horas aberta");
      }
    }
  }, 60_000).unref();
}
