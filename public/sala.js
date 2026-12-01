(() => {
  "use strict";

  const $ = (s) => document.querySelector(s);
  const salaId = location.pathname.split("/").filter(Boolean)[1] || "";
  const CORES = ["#3cff8f", "#9dffc8", "#c6f36b", "#5fe3c0", "#f2e86d", "#7fd4ff", "#ffb86b", "#e0a8ff"];

  let socket = null;
  let eu = null;
  let iceServers = [{ urls: "stun:stun.l.google.com:19302" }];
  let modoAtual = "youtube";
  let encerrada = false;
  let loginAtivo = false;
  let buscaLigada = false;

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
    $("#entrar-titulo").textContent = sala.titulo;
    fetch("/api/ice").then((x) => x.json()).then((d) => (iceServers = d.iceServers)).catch(() => {});

    const [config, usuario] = await Promise.all([
      fetch("/api/config").then((x) => x.json()).catch(() => ({})),
      fetch("/api/eu").then((x) => (x.ok ? x.json() : null)).catch(() => null),
    ]);
    loginAtivo = Boolean(config.login);
    buscaLigada = Boolean(config.busca);
    const erroLogin = new URLSearchParams(location.search).get("login");
    if (erroLogin) history.replaceState(null, "", location.pathname);

    if (!loginAtivo) {
      $("#nome").value = localStorage.getItem("nome") || "";
      $("#nome").focus();
      return;
    }

    $("#entrar-nome").hidden = true;
    $("#nome").required = false;
    if (usuario) {
      // Já logado: entra direto, com o nome e o avatar do Discord
      mostrarEu(usuario);
      $("#entrar").hidden = true;
      if (!navigator.userActivation?.hasBeenActive) $("#som-travado").hidden = false;
      conectar(usuario.nome);
    } else {
      $("#entrar-discord").hidden = false;
      $("#entrar-texto").textContent = "Entre com a sua conta do Discord. A galera vai ver seu nome e seu avatar.";
      $("#btn-discord").href = `/auth/discord?volta=${encodeURIComponent(location.pathname)}`;
      if (erroLogin === "erro") avisar("Não deu para entrar com o Discord. Tente de novo.", 6000);
    }
  }

  function mostrarEu(usuario) {
    $("#eu").hidden = false;
    $("#eu-avatar").src = usuario.avatar;
    $("#eu-nome").textContent = usuario.nome;
    $("#eu-sair").href = `/auth/sair?volta=${encodeURIComponent(location.pathname)}`;
  }

  // O navegador só deixa tocar com som depois de um clique na página
  function liberarSom() {
    $("#som-travado").hidden = true;
    try {
      if (ref.tocando && playerPronto) sincronizarPlayer(false);
      if (video.srcObject && video.muted && !mudoPessoal && transmissorId && transmissorId !== eu) {
        video.muted = false;
        video.play().catch(() => {});
        $("#btn-som").hidden = true;
      }
    } catch {}
  }
  for (const evento of ["pointerdown", "keydown"]) document.addEventListener(evento, liberarSom, { once: true, capture: true });

  $("#form-entrar").addEventListener("submit", (e) => {
    e.preventDefault();
    const nome = $("#nome").value.trim();
    if (!nome) return;
    localStorage.setItem("nome", nome);
    conectar(nome);
  });

  let meuNome = "";

  function conectar(nome) {
    meuNome = nome;
    socket = io({ transports: ["websocket", "polling"] });

    socket.on("connect", () => {
      socket.emit("entrar", { salaId, nome }, (resp) => {
        if (resp?.erro === "login") {
          location.href = `/auth/discord?volta=${encodeURIComponent(location.pathname)}`;
          return;
        }
        if (resp?.erro) return mostrarEncerrada(resp.erro.toLowerCase());
        eu = resp.voce;
        $("#entrar").hidden = true;
        const { sala } = resp;
        aplicarModo(sala.modo);
        desenharPessoas(sala.participantes, sala.transmissor);
        desenharFila(sala.fila);
        if (resp.votacao) mostrarVotacao(resp.votacao);
        else fecharVotacao(null);
        if (sala.yt.videoId) aplicarYtRemoto(sala.yt, true);
        if (sala.transmissor && sala.transmissor.id !== eu) {
          definirTransmissor(sala.transmissor.id, sala.transmissor.nome);
          if (modoAtual === "tela") conectarTela();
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
    socket.on("yt:estado", (estado) => {
      aplicarYtRemoto(estado, false);
      desenharFila();
    });
    socket.on("fila", desenharFila);
    socket.on("votacao", mostrarVotacao);
    socket.on("votacao:fim", fecharVotacao);
    socket.on("reacao", mostrarReacao);
    socket.on("tela:comecou", ({ id, nome: quem }) => {
      definirTransmissor(id, quem);
      tentativas = 0;
      if (modoAtual === "tela") conectarTela();
      else avisar(`${quem} começou a transmitir a tela. Abra a aba Tela para assistir.`, 6000);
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
  // Cada pessoa escolhe a aba que quer ver. A outra continua tocando por trás
  function aplicarModo(modo) {
    modoAtual = modo;
    for (const aba of document.querySelectorAll(".aba")) aba.setAttribute("aria-selected", String(aba.dataset.modo === modo));
    for (const [painel, dele] of [["#painel-youtube", "youtube"], ["#painel-tela", "tela"]]) {
      $(painel).classList.toggle("painel-fora", modo !== dele);
      $(painel).setAttribute("aria-hidden", String(modo !== dele));
    }
    if (modo === "tela" && transmissorId && transmissorId !== eu && !querVerTela && !parouDeAssistir) conectarTela();
  }

  for (const aba of document.querySelectorAll(".aba")) {
    aba.addEventListener("click", () => {
      if (aba.dataset.modo !== modoAtual) aplicarModo(aba.dataset.modo);
    });
  }

  function desenharPessoas(participantes, transmissor) {
    const ul = $("#pessoas");
    ul.replaceChildren();
    $("#contagem").textContent = participantes.length;
    for (const p of participantes) {
      const li = document.createElement("li");
      const inicial = () => {
        const span = document.createElement("span");
        span.className = "avatar";
        span.style.background = corDe(p.nome);
        span.textContent = p.nome.slice(0, 1).toUpperCase();
        return span;
      };
      let av = inicial();
      if (p.avatar) {
        av = document.createElement("img");
        av.className = "avatar";
        av.alt = "";
        av.src = p.avatar;
        av.addEventListener("error", () => av.replaceWith(inicial()), { once: true });
      }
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
    atualizarBotaoPular();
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
  let tentativasDePlay = 0;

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

  // Entende links de vídeo, shorts, youtu.be e playlists. Devolve { id, lista, inicio }.
  function extrairLink(texto) {
    const valido = (id) => (/^[\w-]{11}$/.test(id || "") ? id : null);
    const listaValida = (l) => (/^[\w-]{10,64}$/.test(l || "") ? l : null);
    texto = texto.trim();
    if (valido(texto)) return { id: texto, lista: null, inicio: 0 };
    let url;
    try {
      url = new URL(texto.startsWith("http") ? texto : `https://${texto}`);
    } catch {
      return null;
    }
    const t = url.searchParams.get("t") || url.searchParams.get("start") || "";
    const m = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s?)?$/.exec(t);
    const inicio = m ? Number(m[1] || 0) * 3600 + Number(m[2] || 0) * 60 + Number(m[3] || 0) : 0;
    const host = url.hostname.replace(/^www\.|^m\.|^music\./, "");
    let id = null;
    let lista = null;
    if (host === "youtu.be") id = valido(url.pathname.slice(1, 12));
    else if (host.endsWith("youtube.com") || host.endsWith("youtube-nocookie.com")) {
      id = valido(url.searchParams.get("v")) || valido((/\/(?:shorts|embed|live|v)\/([\w-]{11})/.exec(url.pathname) || [])[1]);
    } else return null;
    lista = listaValida(url.searchParams.get("list"));
    return id || lista ? { id, lista, inicio } : null;
  }

  // Lê os vídeos de uma playlist com um player do YouTube escondido (não precisa de chave de API)
  async function videosDaPlaylist(lista) {
    await carregarApiYt();
    return new Promise((resolver, rejeitar) => {
      const caixa = document.createElement("div");
      caixa.style.cssText = "position:fixed;left:-9999px;top:0;width:200px;height:120px;";
      const alvo = document.createElement("div");
      caixa.append(alvo);
      document.body.append(caixa);
      let pronto = false;
      let aux = null;
      let intervalo = null;
      let limite = null;
      const terminar = (ids, erro) => {
        if (pronto) return;
        pronto = true;
        clearInterval(intervalo);
        clearTimeout(limite);
        try { aux?.destroy(); } catch {}
        caixa.remove();
        if (erro) rejeitar(erro);
        else resolver(ids);
      };
      const tentar = () => {
        const ids = aux?.getPlaylist?.();
        if (Array.isArray(ids) && ids.length) terminar(ids.filter((x) => /^[\w-]{11}$/.test(x)));
      };
      aux = new YT.Player(alvo, {
        width: 200,
        height: 120,
        playerVars: { listType: "playlist", list: lista, autoplay: 0, mute: 1 },
        events: { onReady: tentar, onStateChange: tentar, onError: () => terminar(null, new Error("playlist")) },
      });
      intervalo = setInterval(tentar, 400);
      limite = setTimeout(() => terminar(null, new Error("tempo")), 12_000);
    });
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
              aplicarVolumeYt();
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
      // Troca de vídeo: carrega já no ponto certo e, se a sala está tocando, já começa tocando
      silenciar(2500);
      const inicio = Math.max(0, posEsperada());
      if (ref.tocando) player.loadVideoById({ videoId, startSeconds: inicio });
      else player.cueVideoById({ videoId, startSeconds: inicio });
      return "trocou";
    }
    return "mesmo";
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
    const trocou = estado.itemId !== ref.itemId;
    ref = { videoId: estado.videoId, itemId: estado.itemId, tocando: estado.tocando, pos: estado.posicao, em: performance.now() };
    const status = $("#yt-status");
    if (estado.fimDaFila) status.textContent = "A fila acabou. Adicione mais vídeos para continuar.";
    else if (!entrando && trocou) status.textContent = estado.por ? `${estado.por} trocou o vídeo.` : "Próximo vídeo da fila.";
    else if (!entrando && estado.por) status.textContent = `${estado.por} ${estado.tocando ? "deu play" : "pausou"}.`;
    tentativasDePlay = 0;
    const resultado = await garantirPlayer(estado.videoId);
    if (resultado !== "trocou") sincronizarPlayer(true);
  }

  function enviarYt(tocando, tempo) {
    const { videoId } = ref;
    if (!socket || !videoId) return;
    ref = { ...ref, tocando, pos: tempo, em: performance.now() };
    ultimaAmostra = null;
    socket.emit("yt:atualizar", { videoId, tocando, tempo });
    $("#yt-status").textContent = `Você ${tocando ? "deu play" : "pausou"}. Vale para todos.`;
    desenharFila();
  }

  function aoMudarEstadoYt(e) {
    if (e.data === YT.PlayerState.ENDED) {
      if (ref.itemId && ref.tocando) socket?.emit("yt:terminou", { itemId: ref.itemId });
      return;
    }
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
    if (tocando) tentativasDePlay = 0;
    // Vídeo carregado mas parado (comum logo depois de pular): dá play de novo
    if (ref.tocando && (estado === YT.PlayerState.CUED || estado === -1)) {
      ultimaAmostra = null;
      tentativasDePlay += 1;
      player.seekTo(Math.max(0, posEsperada()), true);
      player.playVideo();
      if (tentativasDePlay === 4) avisar("O navegador bloqueou o play automático. Clique no vídeo uma vez para liberar.", 7000);
      return;
    }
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
    const agora = e.submitter?.dataset.acao !== "fila";
    const texto = $("#link-yt").value.trim();
    const link = extrairLink(texto);
    if (!link) {
      // Não é link: busca pelo nome
      if (texto.length >= 2) return buscar(texto);
      return avisar("Digite o nome de uma música ou cole um link do YouTube.");
    }

    let itens = link.id ? [{ videoId: link.id, inicio: link.inicio }] : [];
    if (link.lista) {
      const botoes = [...e.currentTarget.querySelectorAll("button")];
      botoes.forEach((b) => (b.disabled = true));
      avisar("Carregando a playlist…", 15_000);
      try {
        let ids = await videosDaPlaylist(link.lista);
        // Se o link aponta para um vídeo dentro da playlist, começa por ele
        const k = link.id ? ids.indexOf(link.id) : -1;
        if (k > 0) ids = ids.slice(k);
        itens = ids.map((videoId, i) => ({ videoId, inicio: i === 0 && videoId === link.id ? link.inicio : 0 }));
        avisar(`${itens.length} vídeos da playlist ${agora ? "na fila, começando agora" : "adicionados à fila"}.`, 3500);
      } catch {
        if (!itens.length) {
          botoes.forEach((b) => (b.disabled = false));
          return avisar("Não consegui abrir essa playlist. Ela pode ser privada.", 6000);
        }
        avisar("Não consegui abrir a playlist; vou usar só esse vídeo.", 5000);
      }
      botoes.forEach((b) => (b.disabled = false));
    } else if (!agora) {
      avisar("Adicionado à fila.", 2000);
    }
    $("#link-yt").value = "";
    socket.emit("fila:adicionar", { itens, agora });
  });

  // ---------------- Fila (capa, título e canal, como no YouTube) ----------------
  const capa = (videoId) => `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`;

  function botaoAcao(texto, titulo, classe, acao) {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = texto;
    b.title = titulo;
    b.setAttribute("aria-label", titulo);
    if (classe) b.className = classe;
    b.addEventListener("click", acao);
    return b;
  }

  function itemDaFila(item, { atual = false, numero = 0, ultimo = false, historico = false } = {}) {
    const li = document.createElement(atual ? "div" : "li");
    li.className = atual ? "fila-item atual" : "fila-item";

    const caixa = document.createElement("div");
    caixa.className = "capa-caixa";
    const img = document.createElement("img");
    img.src = capa(item.videoId);
    img.alt = "";
    img.loading = "lazy";
    caixa.append(img);
    const selo = document.createElement("span");
    selo.className = atual ? "tocando" : "numero";
    selo.textContent = atual ? (ref.tocando ? "Tocando" : "Pausado") : String(numero);
    if (!historico) caixa.append(selo);

    const info = document.createElement("div");
    info.className = "fila-info";
    const titulo = document.createElement("div");
    titulo.className = "fila-titulo";
    titulo.textContent = item.titulo || "Carregando título…";
    titulo.title = item.titulo || "";
    const canal = document.createElement("div");
    canal.className = "fila-canal";
    canal.textContent = item.canal || "";
    const por = document.createElement("div");
    por.className = "fila-por";
    if (item.porAvatar) {
      const mini = document.createElement("img");
      mini.className = "mini-avatar";
      mini.alt = "";
      mini.src = item.porAvatar;
      por.append(mini);
    }
    if (item.por) por.append(`Adicionado por ${item.por}`);
    info.append(titulo, canal, por);
    li.append(caixa, info);

    if (historico) {
      const acoes = document.createElement("div");
      acoes.className = "fila-acoes";
      acoes.append(botaoAcao("▶", "Tocar de novo", "", () => socket.emit("historico:tocar", { itemId: item.id })));
      li.append(acoes);
    } else if (!atual) {
      const acoes = document.createElement("div");
      acoes.className = "fila-acoes";
      acoes.append(botaoAcao("▶", "Tocar agora", "", () => socket.emit("fila:tocar", { itemId: item.id })));
      if (numero > 1) acoes.append(botaoAcao("↑", "Subir", "", () => socket.emit("fila:mover", { itemId: item.id, direcao: -1 })));
      if (!ultimo) acoes.append(botaoAcao("↓", "Descer", "", () => socket.emit("fila:mover", { itemId: item.id, direcao: 1 })));
      acoes.append(botaoAcao("✕", "Tirar da fila", "remover", () => socket.emit("fila:remover", { itemId: item.id })));
      li.append(acoes);
    }
    return li;
  }

  let ultimaFila = { atual: null, proximos: [], historico: [] };

  function desenharFila(fila) {
    if (fila) ultimaFila = fila;
    const { atual, proximos, historico = [] } = ultimaFila;
    $("#ambiente-yt").style.setProperty("--capa-atual", atual ? `url("https://i.ytimg.com/vi/${atual.videoId}/hqdefault.jpg")` : "");
    const caixaAtual = $("#fila-atual");
    caixaAtual.replaceChildren();
    if (atual) caixaAtual.append(itemDaFila(atual, { atual: true }));
    else {
      const p = document.createElement("p");
      p.className = "dica fila-nada";
      p.textContent = "Nada tocando ainda.";
      caixaAtual.append(p);
    }
    $("#btn-pular").disabled = !atual;

    const lista = $("#fila-lista");
    lista.replaceChildren(...proximos.map((item, i) => itemDaFila(item, { numero: i + 1, ultimo: i === proximos.length - 1 })));
    $("#fila-contagem").textContent = proximos.length;
    $("#fila-vazia").hidden = proximos.length > 0;
    $("#btn-limpar").hidden = proximos.length === 0;

    $("#btn-voltar").disabled = historico.length === 0;
    $("#historico").hidden = historico.length === 0;
    $("#historico-contagem").textContent = historico.length;
    $("#historico-lista").replaceChildren(...historico.map((item) => itemDaFila(item, { historico: true })));
    atualizarMixer();
    $("#cinema-atual").textContent = atual ? atual.titulo || "Carregando título…" : "Nada tocando ainda";
    $("#cinema-proximo").textContent = proximos[0] ? proximos[0].titulo || "Carregando título…" : "Fila vazia";
    atualizarBotaoPular();
  }

  function atualizarBotaoPular() {
    const acompanhado = Number($("#contagem").textContent) > 1;
    $("#btn-pular").textContent = votacaoAtual ? "Votar sim" : "Pular";
    $("#cinema-pular").textContent = $("#btn-pular").textContent;
    $("#cinema-pular").disabled = $("#btn-pular").disabled;
    $("#cinema-voltar").disabled = $("#btn-voltar").disabled;
    $("#btn-pular").title = acompanhado ? "Abre uma votação de 15 segundos para a sala" : "Pula para o próximo da fila";
  }

  $("#btn-voltar").addEventListener("click", () => socket?.emit("fila:voltar"));

  // ---------------- Busca de vídeos pelo nome ----------------
  let buscaAtual = 0;

  function mensagemResultados(texto, carregando = false) {
    const p = document.createElement("li");
    p.className = "resultados-msg";
    p.style.gridColumn = "1 / -1";
    if (carregando) {
      const roda = document.createElement("span");
      roda.className = "carregando";
      p.append(roda);
    }
    p.append(texto);
    $("#resultados-lista").replaceChildren(p);
  }

  function fecharResultados() {
    $("#resultados").hidden = true;
    buscaAtual += 1;
  }

  async function buscar(termo) {
    if (!buscaLigada) {
      return avisar("A busca pelo nome ainda não foi configurada. Por enquanto, cole o link do YouTube.", 6000);
    }
    const minha = ++buscaAtual;
    $("#resultados").hidden = false;
    $("#resultados-titulo").textContent = `Resultados para “${termo}”`;
    mensagemResultados("Buscando no YouTube…", true);
    let resp;
    let dados = {};
    try {
      resp = await fetch(`/api/busca?q=${encodeURIComponent(termo)}`);
      dados = await resp.json().catch(() => ({}));
    } catch {
      dados = { erro: "Sem conexão com o servidor. Tente de novo." };
    }
    if (minha !== buscaAtual) return; // chegou resposta de uma busca antiga
    if (!resp?.ok) return mensagemResultados(dados.erro || "Não deu para buscar agora.");
    if (!dados.resultados?.length) return mensagemResultados("Nada encontrado. Tente com outras palavras.");

    $("#resultados-lista").replaceChildren(
      ...dados.resultados.map((r) => {
        const li = document.createElement("li");
        li.className = "resultado";
        const caixa = document.createElement("div");
        caixa.className = "capa-caixa";
        const img = document.createElement("img");
        img.src = capa(r.videoId);
        img.alt = "";
        img.loading = "lazy";
        caixa.append(img);
        if (r.duracao) {
          const d = document.createElement("span");
          d.className = "duracao";
          d.textContent = r.duracao;
          caixa.append(d);
        }
        const titulo = document.createElement("div");
        titulo.className = "fila-titulo";
        titulo.textContent = r.titulo;
        titulo.title = r.titulo;
        const canal = document.createElement("div");
        canal.className = "fila-canal";
        canal.textContent = r.canal;
        const botoes = document.createElement("div");
        botoes.className = "resultado-botoes";
        const item = { videoId: r.videoId, titulo: r.titulo, canal: r.canal };
        const agora = document.createElement("button");
        agora.type = "button";
        agora.className = "botao primario";
        agora.textContent = "Tocar agora";
        agora.addEventListener("click", () => {
          socket?.emit("fila:adicionar", { itens: [item], agora: true });
          $("#link-yt").value = "";
          fecharResultados();
        });
        const fila = document.createElement("button");
        fila.type = "button";
        fila.className = "botao";
        fila.textContent = "+ Fila";
        fila.addEventListener("click", () => {
          socket?.emit("fila:adicionar", { itens: [item], agora: false });
          fila.textContent = "Na fila ✓";
          fila.classList.add("feito");
          fila.disabled = true;
        });
        botoes.append(agora, fila);
        li.append(caixa, titulo, canal, botoes);
        return li;
      }),
    );
  }

  $("#fechar-resultados").addEventListener("click", fecharResultados);

  // ---------------- Modo cinema ----------------
  function definirCinema(ligado) {
    document.querySelector(".sala").classList.toggle("cinema", ligado);
    $("#btn-cinema").setAttribute("aria-pressed", String(ligado));
    $("#btn-cinema").textContent = ligado ? "Sair do modo cinema" : "Modo cinema";
    try { localStorage.setItem("cinema", ligado ? "1" : "0"); } catch {}
  }
  $("#btn-cinema").addEventListener("click", () => definirCinema(!document.querySelector(".sala").classList.contains("cinema")));
  $("#cinema-voltar").addEventListener("click", () => $("#btn-voltar").click());
  $("#cinema-pular").addEventListener("click", () => $("#btn-pular").click());
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || document.fullscreenElement) return;
    if (!$("#resultados").hidden) return fecharResultados();
    if (document.querySelector(".sala").classList.contains("cinema")) definirCinema(false);
  });
  try { if (localStorage.getItem("cinema") === "1") definirCinema(true); } catch {}

  // ---------------- Votação para pular ----------------
  let votacaoAtual = null;
  let relogioVotacao = null;
  const tituloDaPagina = () => document.title.replace(/^🗳️ Votação · /, "");

  function apito() {
    // Um "plim" curto para avisar quem está na sala
    try {
      const ctx = (apito.ctx ||= new AudioContext());
      const osc = ctx.createOscillator();
      const vol = ctx.createGain();
      osc.frequency.setValueAtTime(880, ctx.currentTime);
      osc.frequency.exponentialRampToValueAtTime(1320, ctx.currentTime + 0.12);
      vol.gain.setValueAtTime(0.0001, ctx.currentTime);
      vol.gain.exponentialRampToValueAtTime(0.12, ctx.currentTime + 0.02);
      vol.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.35);
      osc.connect(vol).connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.4);
    } catch {}
  }

  function mostrarVotacao(v) {
    const nova = !votacaoAtual || votacaoAtual.id !== v.id;
    votacaoAtual = { ...v, recebidaEm: performance.now() };
    const minha = v.votos?.[eu];
    $("#votacao").hidden = false;
    $("#votacao-titulo").textContent = v.por === meuNome && minha === true ? "Você pediu para pular" : `${v.por} quer pular`;
    $("#votacao-video").textContent = v.titulo;
    $("#votacao-placar").textContent = `${v.sim} a favor e ${v.nao} contra, de ${v.total} na sala`;
    $("#votar-sim").setAttribute("aria-pressed", String(minha === true));
    $("#votar-nao").setAttribute("aria-pressed", String(minha === false));
    if (nova && minha === undefined) {
      apito();
      if (document.hidden) document.title = `🗳️ Votação · ${tituloDaPagina()}`;
    }
    clearInterval(relogioVotacao);
    const passo = () => {
      if (!votacaoAtual) return;
      const resta = Math.max(0, votacaoAtual.restante - (performance.now() - votacaoAtual.recebidaEm));
      $("#votacao-tempo").style.transform = `scaleX(${resta / votacaoAtual.duracao})`;
    };
    passo();
    relogioVotacao = setInterval(passo, 100);
    atualizarBotaoPular();
  }

  function fecharVotacao(r) {
    if (votacaoAtual && r?.id && r.id !== votacaoAtual.id) return;
    votacaoAtual = null;
    clearInterval(relogioVotacao);
    $("#votacao").hidden = true;
    document.title = tituloDaPagina();
    atualizarBotaoPular();
    if (!r || r.cancelada) return;
    const placar = `${r.sim} a ${r.nao}`;
    avisar(r.aprovado ? `Pulou: a sala votou ${placar}.` : `Ficou: a sala votou ${placar}.`, 3500);
  }

  function votar(sim) {
    if (votacaoAtual) socket?.emit("votar", { id: votacaoAtual.id, sim });
  }
  $("#votar-sim").addEventListener("click", () => votar(true));
  $("#votar-nao").addEventListener("click", () => votar(false));
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) document.title = tituloDaPagina();
  });

  // ---------------- Reações ----------------
  function mostrarReacao({ emoji, nome }) {
    const painel = modoAtual === "tela" ? "#painel-tela" : "#painel-youtube";
    const camada = $(`${painel} .reacoes`);
    if (!camada) return;
    if (camada.childElementCount > 40) camada.firstElementChild.remove();
    const el = document.createElement("div");
    el.className = "reacao";
    el.style.left = `${8 + Math.random() * 80}%`;
    el.style.setProperty("--deriva", `${Math.round(Math.random() * 70 - 35)}px`);
    const e = document.createElement("span");
    e.className = "emoji";
    e.textContent = emoji;
    const quem = document.createElement("span");
    quem.className = "quem";
    quem.textContent = nome === meuNome ? "você" : nome;
    el.append(e, quem);
    camada.append(el);
    el.addEventListener("animationend", () => el.remove(), { once: true });
  }

  for (const botao of document.querySelectorAll("#barra-reacoes button")) {
    botao.addEventListener("click", () => socket?.emit("reacao", botao.dataset.emoji));
  }

  $("#btn-pular").addEventListener("click", () => socket?.emit("fila:pular"));
  $("#btn-limpar").addEventListener("click", () => {
    if (confirm("Tirar todos os vídeos da fila?")) socket?.emit("fila:limpar");
  });

  // ---------------- Transmissão de tela (WebRTC) ----------------
  const video = $("#video-tela");
  const conexoes = new Map(); // id -> RTCPeerConnection
  const pendentes = new Map(); // id -> candidatos que chegaram antes da descrição
  let streamLocal = null;
  let transmissorId = null;
  let nomeTransmissor = "";
  let tentativas = 0;
  let querVerTela = false; // só recebe a transmissão quem abriu a aba Tela (poupa a internet de quem transmite)
  let parouDeAssistir = false;

  function definirTransmissor(id, nome = "") {
    transmissorId = id;
    nomeTransmissor = nome;
    if (!id) {
      video.srcObject = null;
      $("#btn-som").hidden = true;
      querVerTela = false;
      parouDeAssistir = false;
    }
    atualizarTela();
  }

  function conectarTela() {
    if (!socket || !transmissorId || transmissorId === eu) return;
    querVerTela = true;
    parouDeAssistir = false;
    tentativas = 0;
    socket.emit("tela:quero-ver");
    atualizarTela();
  }

  function sairDaTela() {
    querVerTela = false;
    parouDeAssistir = true;
    if (transmissorId) fecharConexao(transmissorId);
    video.srcObject = null;
    $("#btn-som").hidden = true;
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
    const recebendo = outroTransmitindo && querVerTela && Boolean(video.srcObject);
    $("#volume-tela").hidden = !(outroTransmitindo && querVerTela);
    $("#btn-sair-tela").hidden = !(outroTransmitindo && querVerTela);
    $("#tela-vazio").hidden = transmitindo || recebendo;
    $("#btn-assistir").hidden = !(outroTransmitindo && !querVerTela);
    if (outroTransmitindo && !querVerTela) {
      $("#tela-vazio-titulo").textContent = `${nomeTransmissor || "Alguém"} está transmitindo`;
      $("#tela-vazio-texto").textContent = "Dá para assistir e continuar ouvindo o YouTube junto.";
    } else if (outroTransmitindo) {
      $("#tela-vazio-titulo").textContent = "Conectando na transmissão…";
      $("#tela-vazio-texto").textContent = `Pegando a tela de ${nomeTransmissor || "quem está transmitindo"}.`;
    } else {
      $("#tela-vazio-titulo").textContent = "Ninguém transmitindo";
      $("#tela-vazio-texto").textContent = "Clique em “Transmitir minha tela” e escolha uma aba ou janela.";
    }
    $("#sinal-tela").hidden = !transmissorId;
    atualizarMixer();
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
          setTimeout(() => transmissorId && querVerTela && socket.emit("tela:quero-ver"), 1500);
        } else if (id === transmissorId) {
          avisar("Não deu para conectar na transmissão. A rede de vocês pode estar bloqueando conexão direta (precisa de TURN).", 8000);
        }
      }
      atualizarTela();
    };
    pc.ontrack = (e) => {
      if (id !== transmissorId) return;
      video.srcObject = e.streams[0];
      video.muted = mudoPessoal;
      aplicarVolume();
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
        if (de !== transmissorId || !querVerTela) return;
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

  // ---- Volume pessoal do YouTube ----
  let volumeYt = Number(localStorage.getItem("volumeYt") ?? 100);
  if (!Number.isFinite(volumeYt)) volumeYt = 100;
  let mudoYt = localStorage.getItem("mudoYt") === "1";
  $("#volume-yt").value = volumeYt;

  function aplicarVolumeYt() {
    $("#btn-mudo-yt").classList.toggle("mudo", mudoYt || volumeYt === 0);
    $("#btn-mudo-yt").title = mudoYt ? "Ativar o som do YouTube" : "Silenciar o YouTube";
    if (!playerPronto) return;
    try {
      player.setVolume(volumeYt);
      if (mudoYt) player.mute();
      else player.unMute();
    } catch {}
  }
  $("#volume-yt").addEventListener("input", () => {
    volumeYt = Number($("#volume-yt").value);
    mudoYt = false;
    localStorage.setItem("volumeYt", String(volumeYt));
    localStorage.setItem("mudoYt", "0");
    aplicarVolumeYt();
  });
  $("#btn-mudo-yt").addEventListener("click", () => {
    mudoYt = !mudoYt;
    localStorage.setItem("mudoYt", mudoYt ? "1" : "0");
    aplicarVolumeYt();
  });
  aplicarVolumeYt();

  function atualizarMixer() {
    $("#volume-yt-caixa").hidden = !ref.videoId;
    $("#sinal-yt").hidden = !(ref.videoId && ref.tocando);
    $("#mixer").hidden = $("#volume-yt-caixa").hidden && $("#volume-tela").hidden;
  }

  $("#btn-assistir").addEventListener("click", conectarTela);
  $("#btn-sair-tela").addEventListener("click", sairDaTela);

  // ---- Volume pessoal: cada um ajusta o som da transmissão só para si ----
  let mudoPessoal = localStorage.getItem("mudoTela") === "1";
  const volumeSalvo = Number(localStorage.getItem("volumeTela"));
  $("#volume").value = Number.isFinite(volumeSalvo) && localStorage.getItem("volumeTela") !== null ? volumeSalvo : 100;

  function aplicarVolume() {
    video.volume = Number($("#volume").value) / 100;
    $("#btn-mudo").classList.toggle("mudo", video.muted || video.volume === 0);
    $("#btn-mudo").title = video.muted ? "Ativar som" : "Silenciar";
  }

  $("#volume").addEventListener("input", () => {
    localStorage.setItem("volumeTela", $("#volume").value);
    if (transmissorId !== eu) {
      mudoPessoal = false;
      localStorage.setItem("mudoTela", "0");
      video.muted = false;
      $("#btn-som").hidden = true;
    }
    aplicarVolume();
  });
  $("#btn-mudo").addEventListener("click", () => {
    if (transmissorId === eu) return;
    mudoPessoal = !video.muted;
    localStorage.setItem("mudoTela", mudoPessoal ? "1" : "0");
    video.muted = mudoPessoal;
    if (!mudoPessoal) video.play().catch(() => {});
    aplicarVolume();
  });
  video.addEventListener("volumechange", aplicarVolume);
  aplicarVolume();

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
