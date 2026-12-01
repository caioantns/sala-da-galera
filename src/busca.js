// Busca de vídeos pelo nome, com a YouTube Data API v3.
// Cada busca gasta 101 de 10.000 unidades diárias grátis (~99 buscas por dia),
// então as respostas ficam em cache por 6 horas.

const CHAVE = process.env.YOUTUBE_API_KEY || "";
export const buscaAtiva = Boolean(CHAVE);

const API = "https://www.googleapis.com/youtube/v3";
const CACHE_MS = 6 * 60 * 60_000;
const cache = new Map(); // termo -> { em, resultados }

const ENTIDADES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", "#39": "'" };
const decodificar = (t = "") =>
  t.replace(/&(#\d+|#x[\da-f]+|\w+);/gi, (m, e) => {
    if (ENTIDADES[e]) return ENTIDADES[e];
    if (e[0] === "#") return String.fromCodePoint(e[1] === "x" ? parseInt(e.slice(2), 16) : Number(e.slice(1)));
    return m;
  });

// "PT1H2M10S" -> "1:02:10"; "PT3M5S" -> "3:05"
function duracao(iso = "") {
  const m = /^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(iso);
  if (!m) return "";
  const h = Number(m[1] || 0) * 24 + Number(m[2] || 0);
  const min = Number(m[3] || 0);
  const s = String(Number(m[4] || 0)).padStart(2, "0");
  if (!h && !min && s === "00") return "AO VIVO";
  return h ? `${h}:${String(min).padStart(2, "0")}:${s}` : `${min}:${s}`;
}

async function pegarJson(url) {
  const resp = await fetch(url, { signal: AbortSignal.timeout(8000) });
  const dados = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    const motivo = dados?.error?.errors?.[0]?.reason || resp.status;
    const erro = new Error(`YouTube respondeu ${motivo}`);
    erro.cota = motivo === "quotaExceeded" || motivo === "dailyLimitExceeded";
    throw erro;
  }
  return dados;
}

export async function buscarVideos(termo) {
  const q = termo.trim().replace(/\s+/g, " ").slice(0, 100);
  const chave = q.toLowerCase();
  const guardado = cache.get(chave);
  if (guardado && Date.now() - guardado.em < CACHE_MS) return guardado.resultados;

  const busca = new URL(`${API}/search`);
  busca.search = new URLSearchParams({
    part: "snippet",
    type: "video",
    videoEmbeddable: "true", // só vídeos que tocam fora do YouTube
    maxResults: "12",
    regionCode: "BR",
    relevanceLanguage: "pt",
    q,
    key: CHAVE,
  }).toString();
  const achados = await pegarJson(busca);
  const ids = (achados.items || []).map((i) => i.id?.videoId).filter((id) => /^[\w-]{11}$/.test(id || ""));
  if (!ids.length) return [];

  const detalhes = new URL(`${API}/videos`);
  detalhes.search = new URLSearchParams({ part: "contentDetails", id: ids.join(","), key: CHAVE }).toString();
  const extra = await pegarJson(detalhes).catch(() => ({ items: [] }));
  const duracoes = new Map((extra.items || []).map((v) => [v.id, duracao(v.contentDetails?.duration)]));

  const resultados = (achados.items || [])
    .filter((i) => ids.includes(i.id?.videoId))
    .map((i) => ({
      videoId: i.id.videoId,
      titulo: decodificar(i.snippet?.title).slice(0, 200),
      canal: decodificar(i.snippet?.channelTitle).slice(0, 100),
      duracao: duracoes.get(i.id.videoId) || "",
    }));

  if (cache.size > 500) cache.clear();
  cache.set(chave, { em: Date.now(), resultados });
  return resultados;
}
