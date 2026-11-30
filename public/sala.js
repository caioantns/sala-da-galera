(() => {
  "use strict";

  const $ = (s) => document.querySelector(s);
  const salaId = location.pathname.split("/").filter(Boolean)[1] || "";
  const CORES = ["#7c8cff", "#3ecf8e", "#ffb84d", "#ff7ab6", "#4dd0ff", "#c48cff", "#ff8a4d", "#a3e635"];

  let socket = null;
  let eu = null;
  let iceServers = [{ urls: "stun:stun.l.google.com:19302" }];
  let modoAtual = "youtube";
  let encerrada = false;

  // ---------------- utilidades ----------------
  function avisar(texto, ms = 4500) {
    const el = $("#aviso");
    el.textContent = texto;
    el.hidden = false;
    clearTimeout(avisar.t);
    avisar.t = setTimeout(() => (el.hidden = true), ms);
  }

  function corDe(texto) {
    let h = 0;
    for (const c of texto) h = (h * 31 + c.codePointAt(0)) >>> 0;
    return CORES[h % CORES.length];
  }

  function mostrarEncerrada(motivo) {
    if (encerrada) return;
    encerrada = true;
    $("#entrar").hidden = true;
    $("#encerrada").hidden = false;
    $("#motivo").textContent = motivo ? `Motivo: ${motivo}.` : "Essa sala não existe mais.";
    pararTransmissaoLocal(false);
    fecharTodas();
    try { player?.stopVideo?.(); } catch {}
    socket?.disconnect();
  }

  // ---------------- entrada ----------------
  async function carregar() {
    const r = await fetch(`/api/salas/${encodeURIComponent(salaId)}`).catch(() => null);
    if (!r || !r.ok) return mostrarEncerrada("essa sala não existe ou já foi encerrada");
    const sala = await r.json();
    $("#titulo").textContent = sala.titulo;
    document.title = `${sala.titulo} · SGStars Transmition`;
    $("#entrar-titulo").textContent = `Entrar em “${sala.titulo}”`;
    $("#nome").value = localStorage.getItem("nome") || "";
    $("#nome").focus();
    fetch("/api/ice").then((x) => x.json()).then((d) => (iceServers = d.iceServers)).catch(() => {});
  }

  $("#form-entrar").addEventListener("submit", (e) => {
    e.preventDefault();
    const nome = $("#nome").value.trim();
    if (!nome) return;
    localStorage.setItem("nome", nome);
    conectar(nome);
  });

  function conectar(nome) {
    socket = io({ transports: ["websocket", "polling"] });

    socket.on("connect", () => {
      socket.emit("entrar", { salaId, nome }, (resp) => {
        if (resp?.erro) return mostrarEncerrada(resp.erro.toLowerCase());
        eu = resp.voce;
        $("#entrar").hidden = true;
        const { sala } = resp;
        aplicarModo(sala.modo);
        desenharPessoas(sala.participantes, sala.transmissor);
        if (sala.yt.videoId) aplicarYtRemoto(sala.yt, true);
        if (sala.transmissor && sala.transmissor.id !== eu) {
          definirTransmissor(sala.transmissor.id, sala.transmissor.nome);
          socket.emit("tela:quero-ver");
        }
      });
    });

    socket.on("disconnect", () => {
      if (encerrada) return;
      if (streamLocal) {
        pararTransmissaoLocal(false);
        avisar("A conexão caiu e a transmissão parou. Reconectando…");
      }
      fecharTodas();
      definirTransmissor(null);
    });

    socket.on("presenca", ({ participantes, transmissor }) => desenharPessoas(participantes, transmissor));
    socket.on("modo", ({ modo, por }) => {
      if (modo !== modoAtual && por) avisar(`${por} trocou para ${modo === "tela" ? "Tela" : "YouTube junto"}.`, 2500);
      aplicarModo(modo);
    });
    socket.on("yt:estado", (estado) => aplicarYtRemoto(estado, false));
    socket.on("tela:comecou", ({ id, nome: quem }) => {
      definirTransmissor(id, quem);
      tentativas = 0;
      socket.emit("tela:quero-ver");
    });
    socket.on("tela:parou", () => {
      if (streamLocal) pararTransmissaoLocal(false);
      fecharTodas();
      definirTransmissor(null);
    });
    socket.on("tela:espectador", ({ id }) => ofertarPara(id));
    socket.on("tela:saiu", ({ id }) => fecharConexao(id));
    socket.on("sinal", aoSinal);
    socket.on("sala:encerrada", ({ motivo }) => mostrarEncerrada(motivo));
  }

  // ---------------- modos e pessoas ----------------
  function aplicarModo(modo) {
    modoAtual = modo;
    for (const aba of document.querySelectorAll(".aba")) aba.setAttribute("aria-selected", String(aba.dataset.modo === modo));
    $("#painel-youtube").hidden = modo !== "youtube";
    $("#painel-tela").hidden = modo !== "tela";
  }

  for (const aba of document.querySelectorAll(".aba")) {
    aba.addEventListener("click", () => {
      const modo = aba.dataset.modo;
      if (modo === modoAtual || !socket) return;
      if (modo === "youtube" && transmissorId && transmissorId !== eu && !confirm("Alguém está transmitindo a tela. Trocar para YouTube encerra a transmissão. Trocar mesmo assim?")) return;
      aplicarModo(modo);
      socket.emit("modo", modo);
    });
  }

  function desenharPessoas(participantes, transmissor) {
    const ul = $("#pessoas");
    ul.replaceChildren();
    $("#contagem").textContent = participantes.length;
    for (const p of participantes) {
      const li = document.createElement("li");
      const av = document.createElement("span");
      av.className = "avatar";
      av.style.background = corDe(p.nome);
      av.textContent = p.nome.slice(0, 1).toUpperCase();
      const nome = document.createElement("span");
      nome.textContent = p.id === eu ? `${p.nome} (você)` : p.nome;
      li.append(av, nome);
      if (transmissor?.id === p.id) {
        const tag = document.createElement("span");
        tag.className = "etiqueta";
        const ponto = document.createElement("span");
        ponto.className = "ponto-vivo";
        tag.append(ponto, "AO VIVO");
        li.append(tag);
      }
      ul.append(li);
    }
    if (transmissor && transmissor.id === transmissorId) nomeTransmissor = transmissor.nome;
    atualizarTela();
  }

  $("#copiar").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(location.href);
      avisar("Link copiado. Manda pra galera.", 2500);
    } catch {
      prompt("Copie o link:", location.href);
    }
  });

  // ---------------- YouTube sincronizado ----------------
  let player = null;
  let playerPronto = false;
  let apiYt = null;
  let ref = { videoId: null, tocando: false, pos: 0, em: performance.now() };
  let silencioAte = 0;
  let ultimaAmostra = null;

  const posEsperada = () => (ref.tocando ? ref.pos + (performance.now() - ref.em) / 1000 : ref.pos);
  const silenciar = (ms = 1500) => {
    silencioAte = performance.now() + ms;
    ultimaAmostra = null;
  };

  function carregarApiYt() {
    if (apiYt) return apiYt;
    apiYt = new Promise((resolver) => {
      window.onYouTubeIframeAPIReady = () => resolver();
      const s = document.createElement("script");
      s.src = "https://www.youtube.com/iframe_api";
      document.head.append(s);
    });
    return apiYt;
  }

  function extrairIdYoutube(texto) {
    const valido = (id) => (/^[\w-]{11}$/.test(id || "") ? id : null);
    texto = texto.trim();
    if (valido(texto)) return { id: texto, inicio: 0 };
    let url;
    try {
      url = new URL(texto.startsWith("http") ? texto : `https://${texto}`);
    } catch {
      return null;
    }
    const t = url.searchParams.get("t") || url.searchParams.get("start") || "";
    const m = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s?)?$/.exec(t);
    const inicio = m ? (Number(m[1] || 0) * 3600 + Number(m[2] || 0) * 60 + Number(m[3] || 0)) : 0;
    const host = url.hostname.replace(/^www\.|^m\./, "");
    let id = null;
    if (host === "youtu.be") id = valido(url.pathname.slice(1, 12));
    else if (host.endsWith("youtube.com") || host.endsWith("youtube-nocookie.com")) {
      id = valido(url.searchParams.get("v")) || valido((/\/(?:shorts|embed|live|v)\/([\w-]{11})/.exec(url.pathname) || [])[1]);
    }
    return id ? { id, inicio } : null;
  }

  async function garantirPlayer(videoId) {
    await carregarApiYt();
    $("#yt-vazio").hidden = true;
    if (!player) {
      await new Promise((resolver) => {
        player = new YT.Player("yt-player", {
          videoId,
          playerVars: { autoplay: 0, playsinline: 1, rel: 0 },
          events: {
            onReady: () => {
              playerPronto = true;
              resolver();
            },
            onStateChange: aoMudarEstadoYt,
            onError: aoErroYt,
          },
        });
      });
      return;
    }
    if (player.getVideoData?.().video_id !== videoId) {
      silenciar();
      player.cueVideoById(videoId);
    }
  }

  function sincronizarPlayer(forcar) {
    if (!playerPronto) return;
    silenciar();
    const alvo = posEsperada();
    if (forcar || Math.abs(player.getCurrentTime() - alvo) > 1) player.seekTo(alvo, true);
    if (ref.tocando) player.playVideo();
    else player.pauseVideo();
  }

  async function aplicarYtRemoto(estado, entrando) {
    if (!estado?.videoId) return;
    ref = { videoId: estado.videoId, tocando: estado.tocando, pos: estado.posicao, em: performance.now() };
    if (!entrando && estado.por) $("#yt-status").textContent = `${estado.por} ${estado.tocando ? "deu play" : "pausou"}.`;
    await garantirPlayer(estado.videoId);
    sincronizarPlayer(true);
  }

  function enviarYt(tocando, tempo, videoId = ref.videoId) {
    if (!socket || !videoId) return;
    ref = { videoId, tocando, pos: tempo, em: performance.now() };
    ultimaAmostra = null;
    socket.emit("yt:atualizar", { videoId, tocando, tempo });
    $("#yt-status").textContent = `Você ${tocando ? "deu play" : "pausou"}. Vale para todos.`;
  }

  function aoMudarEstadoYt(e) {
    if (performance.now() < silencioAte) return;
    const t = player.getCurrentTime();
    if (e.data === YT.PlayerState.PLAYING) {
      if (ref.tocando && Math.abs(t - posEsperada()) < 1) return;
      enviarYt(true, t);
    } else if (e.data === YT.PlayerState.PAUSED) {
      if (!ref.tocando && Math.abs(t - ref.pos) < 1) return;
      enviarYt(false, t);
    }
  }

  function aoErroYt(e) {
    if (e.data === 101 || e.data === 150) avisar("Esse vídeo não deixa tocar fora do YouTube. Usa a aba Tela para ele.", 7000);
    else if (e.data === 2) avisar("Link de vídeo inválido.");
    else avisar("O YouTube não conseguiu tocar esse vídeo.");
  }

  // A cada segundo: detecta pulo feito aqui e corrige atraso em relação à sala
  setInterval(() => {
    if (!playerPronto || !ref.videoId || performance.now() < silencioAte) return;
    const estado = player.getPlayerState();
    const tocando = estado === YT.PlayerState.PLAYING;
    if (!tocando && estado !== YT.PlayerState.PAUSED) {
      ultimaAmostra = null;
      return;
    }
    const t = player.getCurrentTime();
    const agora = performance.now();
    if (ultimaAmostra) {
      const previsto = ultimaAmostra.t + (ultimaAmostra.tocando ? (agora - ultimaAmostra.em) / 1000 : 0);
      if (Math.abs(t - previsto) > 1.5) {
        enviarYt(tocando, t);
        ultimaAmostra = { t, em: agora, tocando };
        return;
      }
    }
    ultimaAmostra = { t, em: agora, tocando };
    if (ref.tocando !== tocando) sincronizarPlayer(false);
    else if (tocando && Math.abs(t - posEsperada()) > 1.5) sincronizarPlayer(true);
  }, 1000);

  $("#form-yt").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!socket) return;
    const achado = extrairIdYoutube($("#link-yt").value);
    if (!achado) return avisar("Não reconheci esse link. Cola o link de um vídeo do YouTube.");
    $("#link-yt").value = "";
    enviarYt(true, achado.inicio, achado.id);
    await garantirPlayer(achado.id);
    sincronizarPlayer(true);
  });

  // ---------------- Transmissão de tela (WebRTC) ----------------
  const video = $("#video-tela");
  const conexoes = new Map(); // id -> RTCPeerConnection
  const pendentes = new Map(); // id -> candidatos que chegaram antes da descrição
  let streamLocal = null;
  let transmissorId = null;
  let nomeTransmissor = "";
  let tentativas = 0;

  function definirTransmissor(id, nome = "") {
    transmissorId = id;
    nomeTransmissor = nome;
    if (!id) {
      video.srcObject = null;
      $("#btn-som").hidden = true;
    }
    atualizarTela();
  }

  function atualizarTela() {
    const transmitindo = Boolean(streamLocal) && transmissorId === eu;
    const outroTransmitindo = Boolean(transmissorId) && transmissorId !== eu;
    $("#btn-transmitir").hidden = transmitindo;
    $("#btn-transmitir").disabled = outroTransmitindo;
    $("#btn-parar").hidden = !transmitindo;
    $("#qualidade").hidden = outroTransmitindo;
    $("#qualidade").disabled = transmitindo;
    $("#tela-vazio").hidden = Boolean(transmissorId);
    const status = $("#tela-status");
    status.replaceChildren();
    if (transmitindo || outroTransmitindo) {
      const ponto = document.createElement("span");
      ponto.className = "ponto-vivo";
      const assistindo = [...conexoes.values()].filter((pc) => pc.connectionState === "connected").length;
      status.append(
        ponto,
        transmitindo ? `Você está transmitindo · ${assistindo} assistindo` : `${nomeTransmissor || "Alguém"} está transmitindo`,
      );
    }
  }

  function fecharConexao(id) {
    const pc = conexoes.get(id);
    if (pc) {
      pc.onconnectionstatechange = null;
      pc.close();
      conexoes.delete(id);
    }
    atualizarTela();
  }

  function fecharTodas() {
    for (const id of [...conexoes.keys()]) fecharConexao(id);
    pendentes.clear();
  }

  function novaConexao(id) {
    const pc = new RTCPeerConnection({ iceServers });
    conexoes.set(id, pc);
    pc.onicecandidate = (e) => {
      if (e.candidate) socket.emit("sinal", { para: id, dados: { candidato: e.candidate } });
    };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === "connected" && id === transmissorId) tentativas = 0;
      if (pc.connectionState === "failed") {
        fecharConexao(id);
        if (id === transmissorId && tentativas < 3) {
          tentativas += 1;
          avisar("Não consegui conectar na transmissão. Tentando de novo…", 3000);
          setTimeout(() => transmissorId && socket.emit("tela:quero-ver"), 1500);
        } else if (id === transmissorId) {
          avisar("Não deu para conectar na transmissão. A rede de vocês pode estar bloqueando conexão direta (precisa de TURN).", 8000);
        }
      }
      atualizarTela();
    };
    pc.ontrack = (e) => {
      if (id !== transmissorId) return;
      video.srcObject = e.streams[0];
      video.muted = false;
      video.play().catch(() => {
        video.muted = true;
        video.play().catch(() => {});
        $("#btn-som").hidden = false;
      });
      atualizarTela();
    };
    return pc;
  }

  async function aplicarPendentes(id, pc) {
    for (const c of pendentes.get(id) || []) await pc.addIceCandidate(c).catch(() => {});
    pendentes.delete(id);
  }

  // ---- Qualidade ----
  // Perfis de envio. "detail" segura a resolução (fica nítido); "motion" segura os quadros por segundo.
  const PERFIS = {
    1080: { largura: 1920, altura: 1080, fps: 30, bitrate: 8_000_000, dica: "detail", degradacao: "maintain-resolution" },
    720: { largura: 1280, altura: 720, fps: 60, bitrate: 6_000_000, dica: "motion", degradacao: "maintain-framerate" },
    1440: { largura: 2560, altura: 1440, fps: 30, bitrate: 14_000_000, dica: "detail", degradacao: "maintain-resolution" },
  };
  const perfilAtual = () => PERFIS[$("#qualidade").value] || PERFIS[1080];

  // H.264 costuma ter codificação por hardware: gasta menos CPU, e CPU no limite é o que derruba a resolução
  function preferirCodecs(pc) {
    const caps = window.RTCRtpSender?.getCapabilities?.("video");
    if (!caps) return;
    const ordem = ["video/H264", "video/VP9", "video/VP8"];
    const nota = (c) => (ordem.includes(c.mimeType) ? ordem.indexOf(c.mimeType) : ordem.length);
    const codecs = [...caps.codecs].sort((a, b) => nota(a) - nota(b));
    for (const t of pc.getTransceivers()) {
      if (t.sender.track?.kind === "video" && t.setCodecPreferences) {
        try { t.setCodecPreferences(codecs); } catch (err) { console.warn("codecs", err); }
      }
    }
  }

  async function ajustarEnvio(pc) {
    const perfil = perfilAtual();
    for (const sender of pc.getSenders()) {
      if (!sender.track) continue;
      const p = sender.getParameters();
      if (!p.encodings?.length) p.encodings = [{}];
      if (sender.track.kind === "video") {
        p.encodings[0].maxBitrate = perfil.bitrate;
        p.encodings[0].maxFramerate = perfil.fps;
        p.encodings[0].scaleResolutionDownBy = 1;
        p.degradationPreference = perfil.degradacao;
      } else {
        p.encodings[0].maxBitrate = 160_000;
      }
      try {
        await sender.setParameters(p);
      } catch {
        delete p.degradationPreference;
        await sender.setParameters(p).catch((err) => console.warn("parâmetros", err));
      }
    }
  }

  // Começa a transmissão já com ~3 Mbps em vez dos ~0,3 Mbps padrão (senão fica borrado nos primeiros segundos)
  function comBitrateInicial(sdp) {
    let noVideo = false;
    return sdp
      .split("\r\n")
      .map((l) => {
        if (l.startsWith("m=")) noVideo = l.startsWith("m=video");
        if (noVideo && l.startsWith("a=fmtp:") && !l.includes("apt=") && !l.includes("x-google-start-bitrate")) {
          return `${l};x-google-start-bitrate=3000`;
        }
        return l;
      })
      .join("\r\n");
  }

  async function ofertarPara(id) {
    if (!streamLocal) return;
    try {
      fecharConexao(id);
      const pc = novaConexao(id);
      for (const trilha of streamLocal.getTracks()) pc.addTrack(trilha, streamLocal);
      preferirCodecs(pc);
      await pc.setLocalDescription(await pc.createOffer());
      socket.emit("sinal", { para: id, dados: { descricao: pc.localDescription } });
      await ajustarEnvio(pc);
    } catch (err) {
      console.warn("oferta", err);
    }
  }

  // ---- Estatísticas: o que está saindo e chegando de verdade ----
  const bytesAnteriores = new Map();
  const motivoLimite = { cpu: "limitado pela CPU de quem transmite", bandwidth: "limitado pela internet" };

  async function lerEstatisticas() {
    const el = $("#tela-stats");
    const transmitindo = Boolean(streamLocal) && transmissorId === eu;
    const pcs = transmitindo
      ? [...conexoes.entries()].filter(([, pc]) => pc.connectionState === "connected")
      : [[transmissorId, conexoes.get(transmissorId)]].filter(([, pc]) => pc?.connectionState === "connected");
    if (!pcs.length) {
      el.textContent = "";
      return;
    }
    const linhas = [];
    for (const [id, pc] of pcs) {
      const stats = await pc.getStats().catch(() => null);
      if (!stats) continue;
      for (const r of stats.values()) {
        const tipo = transmitindo ? "outbound-rtp" : "inbound-rtp";
        if (r.type !== tipo || r.kind !== "video") continue;
        const bytes = transmitindo ? r.bytesSent : r.bytesReceived;
        const ant = bytesAnteriores.get(id);
        const mbps = ant ? ((bytes - ant.bytes) * 8) / ((r.timestamp - ant.ts) * 1000) : 0;
        bytesAnteriores.set(id, { bytes, ts: r.timestamp });
        const res = r.frameWidth ? `${r.frameWidth}×${r.frameHeight}` : "…";
        const fps = r.framesPerSecond ? `${Math.round(r.framesPerSecond)} fps` : "";
        const limite = transmitindo && motivoLimite[r.qualityLimitationReason] ? ` · ${motivoLimite[r.qualityLimitationReason]}` : "";
        linhas.push(`${res} · ${fps} · ${mbps.toFixed(1).replace(".", ",")} Mbps${limite}`);
      }
    }
    el.textContent = linhas.length ? `${transmitindo ? "Enviando" : "Recebendo"}: ${linhas[0]}` : "";
  }
  setInterval(lerEstatisticas, 2000);

  async function aoSinal({ de, dados }) {
    try {
      if (dados?.descricao?.type === "offer") {
        if (de !== transmissorId) return;
        fecharConexao(de);
        const pc = novaConexao(de);
        await pc.setRemoteDescription(dados.descricao);
        await aplicarPendentes(de, pc);
        const resposta = await pc.createAnswer();
        try {
          await pc.setLocalDescription({ type: "answer", sdp: comBitrateInicial(resposta.sdp) });
        } catch {
          await pc.setLocalDescription(resposta);
        }
        socket.emit("sinal", { para: de, dados: { descricao: pc.localDescription } });
      } else if (dados?.descricao?.type === "answer") {
        const pc = conexoes.get(de);
        if (!pc) return;
        await pc.setRemoteDescription(dados.descricao);
        await aplicarPendentes(de, pc);
      } else if (dados?.candidato) {
        const pc = conexoes.get(de);
        if (pc?.remoteDescription) await pc.addIceCandidate(dados.candidato).catch(() => {});
        else {
          if (!pendentes.has(de)) pendentes.set(de, []);
          pendentes.get(de).push(dados.candidato);
        }
      }
    } catch (err) {
      console.warn("sinal", err);
    }
  }

  function encerrarStreamLocal() {
    for (const t of streamLocal?.getTracks() || []) t.stop();
    streamLocal = null;
  }

  function pararTransmissaoLocal(avisarServidor) {
    const eraEu = transmissorId === eu;
    if (avisarServidor && socket?.connected) socket.emit("tela:parar");
    encerrarStreamLocal();
    if (eraEu) {
      fecharTodas();
      definirTransmissor(null);
    }
    atualizarTela();
  }

  async function comecarTransmissao() {
    if (!navigator.mediaDevices?.getDisplayMedia) {
      return avisar("Esse navegador não transmite tela. Use o Chrome ou o Edge no computador.", 6000);
    }
    const perfil = perfilAtual();
    try {
      streamLocal = await navigator.mediaDevices.getDisplayMedia({
        video: {
          width: { ideal: perfil.largura },
          height: { ideal: perfil.altura },
          frameRate: { ideal: perfil.fps, max: perfil.fps },
        },
        // Sem os filtros de microfone: o som do vídeo vai limpo
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
        selfBrowserSurface: "exclude",
        surfaceSwitching: "include",
        systemAudio: "include",
      });
    } catch (err) {
      streamLocal = null;
      if (err?.name !== "NotAllowedError") avisar("Não deu para capturar a tela.");
      return;
    }
    const [trilhaVideo] = streamLocal.getVideoTracks();
    if (trilhaVideo) {
      trilhaVideo.contentHint = perfil.dica;
      trilhaVideo.addEventListener("ended", () => pararTransmissaoLocal(true));
    }
    socket.emit("tela:comecar", (resp) => {
      if (resp?.erro) {
        encerrarStreamLocal();
        avisar(resp.erro);
        return atualizarTela();
      }
      definirTransmissor(eu, "Você");
      video.srcObject = streamLocal;
      video.muted = true;
      if (!streamLocal.getAudioTracks().length) {
        avisar("Sem som: para mandar o áudio, escolha uma aba do Chrome e marque “Compartilhar áudio da aba”.", 8000);
      }
      atualizarTela();
    });
  }

  // ---- Tela cheia (YouTube e transmissão) ----
  function alternarTelaCheia(caixa) {
    const atual = document.fullscreenElement || document.webkitFullscreenElement;
    if (atual) return (document.exitFullscreen || document.webkitExitFullscreen).call(document);
    const pedir = caixa.requestFullscreen || caixa.webkitRequestFullscreen;
    if (pedir) return Promise.resolve(pedir.call(caixa)).catch(() => {});
    // iPhone: só o próprio <video> entra em tela cheia
    const v = caixa.querySelector("video");
    if (v?.webkitEnterFullscreen) v.webkitEnterFullscreen();
    else avisar("Esse navegador não deixa colocar em tela cheia.");
  }

  for (const btn of document.querySelectorAll(".btn-tela-cheia")) {
    btn.addEventListener("click", () => alternarTelaCheia(btn.closest(".tela-video")));
  }
  video.addEventListener("dblclick", () => alternarTelaCheia(video.closest(".tela-video")));
  for (const evento of ["fullscreenchange", "webkitfullscreenchange"]) {
    document.addEventListener(evento, () => {
      const cheia = Boolean(document.fullscreenElement || document.webkitFullscreenElement);
      for (const btn of document.querySelectorAll(".btn-tela-cheia")) {
        btn.title = cheia ? "Sair da tela cheia (Esc)" : "Tela cheia";
        btn.setAttribute("aria-label", btn.title);
      }
    });
  }

  $("#btn-transmitir").addEventListener("click", comecarTransmissao);
  $("#btn-parar").addEventListener("click", () => pararTransmissaoLocal(true));
  $("#btn-som").addEventListener("click", () => {
    video.muted = false;
    video.play().catch(() => {});
    $("#btn-som").hidden = true;
  });

  carregar();
})();
