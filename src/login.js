import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

// Login com Discord (OAuth2, escopo "identify"): serve só para saber quem é quem,
// com o nome e o avatar do Discord. A sessão fica num cookie assinado, sem banco de dados.

const COOKIE_SESSAO = "sgs_sessao";
const COOKIE_ESTADO = "sgs_estado";
const DURACAO_SESSAO_S = 60 * 60 * 24 * 30; // 30 dias
const API = "https://discord.com/api/v10";

const CLIENT_ID = process.env.DISCORD_CLIENT_ID || "";
const CLIENT_SECRET = process.env.DISCORD_CLIENT_SECRET || "";
const SEGREDO = process.env.SESSION_SECRET || "";

export const loginAtivo = Boolean(CLIENT_ID && CLIENT_SECRET && SEGREDO.length >= 32);

const b64 = (buf) => Buffer.from(buf).toString("base64url");
const assinatura = (dados) => b64(createHmac("sha256", SEGREDO).update(dados).digest());

function assinar(obj) {
  const dados = b64(JSON.stringify(obj));
  return `${dados}.${assinatura(dados)}`;
}

function verificar(valor) {
  if (typeof valor !== "string" || !valor.includes(".")) return null;
  const [dados, sig] = valor.split(".");
  const esperado = Buffer.from(assinatura(dados));
  const recebido = Buffer.from(sig || "");
  if (esperado.length !== recebido.length || !timingSafeEqual(esperado, recebido)) return null;
  try {
    const obj = JSON.parse(Buffer.from(dados, "base64url").toString());
    if (obj.exp && obj.exp < Date.now() / 1000) return null;
    return obj;
  } catch {
    return null;
  }
}

function lerCookies(cabecalho = "") {
  const cookies = {};
  for (const parte of cabecalho.split(";")) {
    const i = parte.indexOf("=");
    if (i > 0) cookies[parte.slice(0, i).trim()] = decodeURIComponent(parte.slice(i + 1).trim());
  }
  return cookies;
}

export function usuarioDoCookie(cabecalho) {
  if (!loginAtivo) return null;
  const sessao = verificar(lerCookies(cabecalho)[COOKIE_SESSAO]);
  return sessao?.usuario ?? null;
}

function avatarDe(u) {
  if (u.avatar) {
    const ext = u.avatar.startsWith("a_") ? "gif" : "png";
    return `https://cdn.discordapp.com/avatars/${u.id}/${u.avatar}.${ext}?size=128`;
  }
  // Avatar padrão do Discord para quem não tem foto
  const indice = Number((BigInt(u.id) >> 22n) % 6n);
  return `https://cdn.discordapp.com/embed/avatars/${indice}.png`;
}

// Só aceita voltar para um caminho do próprio site (nada de redirecionar para fora)
const caminhoSeguro = (v) => (typeof v === "string" && /^\/(?!\/)[\w\-/]*$/.test(v) ? v : "/");

export function configurarLogin(app, urlBase) {
  const seguro = urlBase.startsWith("https://");
  const redirectUri = `${urlBase}/auth/discord/callback`;
  const opcoes = (maxAge) => ({ httpOnly: true, secure: seguro, sameSite: "lax", path: "/", maxAge: maxAge * 1000 });

  app.get("/api/eu", (req, res) => {
    const usuario = usuarioDoCookie(req.headers.cookie);
    if (!usuario) return res.status(401).json({ erro: "Não logado" });
    res.json(usuario);
  });

  app.get("/auth/sair", (req, res) => {
    res.clearCookie(COOKIE_SESSAO, { path: "/" });
    res.redirect(caminhoSeguro(req.query.volta));
  });

  if (!loginAtivo) {
    app.get("/auth/discord", (_req, res) => res.redirect("/"));
    return;
  }

  app.get("/auth/discord", (req, res) => {
    const estado = b64(randomBytes(18));
    const volta = caminhoSeguro(req.query.volta);
    res.cookie(COOKIE_ESTADO, assinar({ estado, volta, exp: Math.floor(Date.now() / 1000) + 600 }), opcoes(600));
    const url = new URL("https://discord.com/oauth2/authorize");
    url.search = new URLSearchParams({
      client_id: CLIENT_ID,
      response_type: "code",
      redirect_uri: redirectUri,
      scope: "identify",
      state: estado,
      prompt: "none", // quem já autorizou antes não vê a tela de novo
    }).toString();
    res.redirect(url.toString());
  });

  app.get("/auth/discord/callback", async (req, res) => {
    const guardado = verificar(lerCookies(req.headers.cookie)[COOKIE_ESTADO]);
    res.clearCookie(COOKIE_ESTADO, { path: "/" });
    const volta = guardado?.volta ?? "/";
    if (!guardado || req.query.state !== guardado.estado) return res.redirect(`${volta}?login=erro`);
    if (req.query.error || typeof req.query.code !== "string") return res.redirect(`${volta}?login=cancelado`);

    try {
      const token = await fetch(`${API}/oauth2/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: req.query.code,
          redirect_uri: redirectUri,
          client_id: CLIENT_ID,
          client_secret: CLIENT_SECRET,
        }),
        signal: AbortSignal.timeout(8000),
      }).then((r) => (r.ok ? r.json() : Promise.reject(new Error(`token ${r.status}`))));

      const u = await fetch(`${API}/users/@me`, {
        headers: { Authorization: `Bearer ${token.access_token}` },
        signal: AbortSignal.timeout(8000),
      }).then((r) => (r.ok ? r.json() : Promise.reject(new Error(`usuario ${r.status}`))));

      const usuario = {
        discordId: u.id,
        nome: String(u.global_name || u.username).slice(0, 32),
        usuario: u.username,
        avatar: avatarDe(u),
      };
      const exp = Math.floor(Date.now() / 1000) + DURACAO_SESSAO_S;
      res.cookie(COOKIE_SESSAO, assinar({ usuario, exp }), opcoes(DURACAO_SESSAO_S));
      res.redirect(volta);
    } catch (err) {
      console.error("❌ Login com Discord falhou:", err?.message ?? err);
      res.redirect(`${volta}?login=erro`);
    }
  });
}
