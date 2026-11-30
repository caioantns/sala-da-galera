// Busca título e canal dos vídeos pelo oEmbed do YouTube (não precisa de chave de API).
// Guarda em cache e limita a 4 buscas ao mesmo tempo, para playlists grandes.

const cache = new Map(); // videoId -> { titulo, canal }
const esperando = [];
let ativas = 0;
const MAX_ATIVAS = 4;
const VAZIO = { titulo: "", canal: "" };

async function buscar(videoId) {
  const url = `https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(`https://www.youtube.com/watch?v=${videoId}`)}`;
  try {
    const resp = await fetch(url, { signal: AbortSignal.timeout(6000) });
    if (!resp.ok) return VAZIO;
    const dados = await resp.json();
    return {
      titulo: typeof dados.title === "string" ? dados.title.slice(0, 200) : "",
      canal: typeof dados.author_name === "string" ? dados.author_name.slice(0, 100) : "",
    };
  } catch {
    return VAZIO;
  }
}

function proximo() {
  while (ativas < MAX_ATIVAS && esperando.length) {
    const { videoId, resolver } = esperando.shift();
    ativas += 1;
    buscar(videoId)
      .then((info) => {
        if (info.titulo) {
          if (cache.size > 5000) cache.clear();
          cache.set(videoId, info);
        }
        resolver(info);
      })
      .finally(() => {
        ativas -= 1;
        proximo();
      });
  }
}

export function infoEmCache(videoId) {
  return cache.get(videoId) || VAZIO;
}

export function buscarInfo(videoId) {
  if (cache.has(videoId)) return Promise.resolve(cache.get(videoId));
  return new Promise((resolver) => {
    esperando.push({ videoId, resolver });
    proximo();
  });
}
