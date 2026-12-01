import {
  Client,
  GatewayIntentBits,
  SlashCommandBuilder,
  InteractionContextType,
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  PermissionFlagsBits,
  ChannelType,
} from "discord.js";
import { criarSala, encerrarSala, listarSalas, eventosSalas } from "./salas.js";
// listarSalas também é usado na faxina dos cards antigos

// O bot não transmite nada no Discord: ele só abre a sala no site,
// manda o link no canal e fecha a sala quando a live acaba.

const NOME_DO_MODO = { youtube: "YouTube junto", tela: "Transmissão de tela" };
const AUTOR_CARD = "● AO VIVO";
const AUTOR_ENCERRADO = "Live encerrada";
const VALIDADE_RESPOSTA_MS = 14 * 60_000; // o Discord deixa mexer na resposta do comando por 15 min

const comando = new SlashCommandBuilder()
  .setName("live")
  .setDescription("SGStars Transmition: YouTube junto ou transmissão de tela, fora do Discord")
  .setContexts(InteractionContextType.Guild)
  .addSubcommand((s) =>
    s
      .setName("abrir")
      .setDescription("Abre uma sala e manda o link aqui no canal")
      .addStringOption((o) => o.setName("titulo").setDescription("Nome da live").setMaxLength(80))
      .addStringOption((o) =>
        o
          .setName("modo")
          .setDescription("Começar em qual modo (dá pra trocar dentro da sala)")
          .addChoices({ name: "YouTube junto", value: "youtube" }, { name: "Transmitir tela", value: "tela" }),
      ),
  )
  .addSubcommand((s) => s.setName("parar").setDescription("Encerra a sua sala"))
  .addSubcommand((s) => s.setName("lista").setDescription("Mostra as salas abertas neste servidor"))
  .addSubcommand((s) => s.setName("link").setDescription("Manda o link da sala aberta só pra você"));

function duracao(ms) {
  const min = Math.max(1, Math.round(ms / 60_000));
  const h = Math.floor(min / 60);
  return h ? `${h} h ${min % 60} min` : `${min} min`;
}

export async function iniciarBot({ linkDaSala }) {
  const { DISCORD_TOKEN, GUILD_ID, LIVE_ROLE_ID } = process.env;
  if (!DISCORD_TOKEN) {
    console.log("ℹ️  DISCORD_TOKEN não definido: rodando só o site, sem o bot.");
    return null;
  }

  const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates] }) // voz: para saber o canal de quem abre;

  const salasComInteracao = new Map(); // salaId -> interação do /live abrir
  const salasDoServidor = (guildId) => listarSalas().filter((s) => s.discord?.guildId === guildId);
  const efemera = (content) => ({ content, flags: MessageFlags.Ephemeral });

  function cardAberto(sala) {
    const embed = new EmbedBuilder()
      .setColor(0x22e36b)
      .setAuthor({ name: AUTOR_CARD })
      .setTitle(sala.titulo)
      .setDescription(
        `${NOME_DO_MODO[sala.modo]} com <@${sala.discord.anfitriaoId}>.\n` +
          "Clica em **Assistir** e deixa a voz aqui na call. Usa fone pra não dar eco.",
      )
      .setFooter({ text: "Sala privada: só quem tem o link entra" })
      .setTimestamp(sala.criadaEm);
    const botoes = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel("Assistir").setURL(linkDaSala(sala.id)),
    );
    return { embeds: [embed], components: [botoes] };
  }

  function cardEncerrado(sala, motivo) {
    const embed = new EmbedBuilder()
      .setColor(0x2b3a30)
      .setAuthor({ name: AUTOR_ENCERRADO })
      .setTitle(sala.titulo)
      .setDescription(`Durou ${duracao(sala.encerradaEm - sala.criadaEm)}. Motivo: ${motivo}.`)
      .setTimestamp(sala.encerradaEm);
    return { content: "", embeds: [embed], components: [] };
  }

  async function abrir(i) {
    const minha = salasDoServidor(i.guildId).find((s) => s.discord.anfitriaoId === i.user.id);
    if (minha) return i.reply(efemera(`Você já tem uma sala aberta: ${linkDaSala(minha.id)}`));

    const nome = i.member?.displayName ?? i.user.globalName ?? i.user.username;
    const canalVozId = i.guild?.voiceStates.cache.get(i.user.id)?.channelId ?? null;
    const sala = criarSala({
      titulo: i.options.getString("titulo") || `Live de ${nome}`,
      modo: i.options.getString("modo") || "youtube",
      anfitriao: nome,
      discord: { guildId: i.guildId, canalId: i.channelId, anfitriaoId: i.user.id, canalVozId, mensagemId: null },
    });

    const resposta = await i.reply({
      content: LIVE_ROLE_ID ? `<@&${LIVE_ROLE_ID}>` : undefined,
      allowedMentions: { roles: LIVE_ROLE_ID ? [LIVE_ROLE_ID] : [] },
      ...cardAberto(sala),
      withResponse: true,
    });
    sala.discord.mensagemId = resposta.resource?.message?.id ?? null;
    salasComInteracao.set(sala.id, i); // para apagar a resposta mesmo sem acesso ao canal
  }

  async function parar(i) {
    const salas = salasDoServidor(i.guildId);
    const alvo = salas.find((s) => s.discord.anfitriaoId === i.user.id) ?? (salas.length === 1 ? salas[0] : null);
    if (!salas.length) return i.reply(efemera("Não tem nenhuma sala aberta agora."));
    if (!alvo) return i.reply(efemera("Tem mais de uma sala aberta. Só quem abriu cada uma pode encerrar."));
    const nome = i.member?.displayName ?? i.user.username;
    encerrarSala(alvo.id, `encerrada por ${nome}`);
    return i.reply(efemera(`Sala **${alvo.titulo}** encerrada.`));
  }

  async function lista(i) {
    const salas = salasDoServidor(i.guildId);
    if (!salas.length) return i.reply(efemera("Nenhuma sala aberta. Abre uma com `/live abrir`."));
    const linhas = salas.map(
      (s) => `• **${s.titulo}** (${NOME_DO_MODO[s.modo]}), ${s.participantes.size} na sala: ${linkDaSala(s.id)}`,
    );
    return i.reply(efemera(linhas.join("\n")));
  }

  async function link(i) {
    const salas = salasDoServidor(i.guildId);
    const alvo = salas.find((s) => s.discord.anfitriaoId === i.user.id) ?? salas[0];
    if (!alvo) return i.reply(efemera("Nenhuma sala aberta. Abre uma com `/live abrir`."));
    return i.reply(efemera(`**${alvo.titulo}**: ${linkDaSala(alvo.id)}`));
  }

  const subcomandos = { abrir, parar, lista, link };

  client.on("interactionCreate", async (i) => {
    if (!i.isChatInputCommand() || i.commandName !== "live") return;
    try {
      await subcomandos[i.options.getSubcommand()]?.(i);
    } catch (err) {
      console.error("[/live]", err);
      const msg = efemera("Deu ruim aqui. Tenta de novo em alguns segundos.");
      if (i.replied || i.deferred) await i.followUp(msg).catch(() => {});
      else await i.reply(msg).catch(() => {});
    }
  });

  // Live acabou: apaga o card. Primeiro pela própria resposta do comando (não precisa
  // de acesso ao canal, vale por 15 min); depois pelo canal; se nada der, marca como encerrada.
  eventosSalas.on("encerrada", async (sala, motivo) => {
    const interacao = salasComInteracao.get(sala.id);
    salasComInteracao.delete(sala.id);
    if (!sala.discord?.mensagemId) return;
    const recente = interacao && Date.now() - sala.criadaEm < VALIDADE_RESPOSTA_MS;

    if (recente) {
      try {
        await interacao.deleteReply();
        return console.log(`🧹 Card da live "${sala.titulo}" apagado (${motivo})`);
      } catch (err) {
        console.warn("⚠️  Não apaguei pela resposta do comando:", err?.message ?? err);
      }
    }
    let canal = null;
    try {
      canal = await client.channels.fetch(sala.discord.canalId);
      if (canal?.isTextBased()) {
        await canal.messages.delete(sala.discord.mensagemId);
        return console.log(`🧹 Card da live "${sala.titulo}" apagado pelo canal (${motivo})`);
      }
    } catch (err) {
      console.warn(`⚠️  Não consegui apagar o card no canal ${sala.discord.canalId}:`, err?.message ?? err,
        "→ dê ao bot as permissões Ver canal e Ler histórico de mensagens nesse canal.");
    }
    try {
      if (recente) await interacao.editReply(cardEncerrado(sala, motivo));
      else if (canal?.isTextBased()) await canal.messages.edit(sala.discord.mensagemId, cardEncerrado(sala, motivo));
    } catch {}
  });

  // Ao ligar: apaga cards de lives que já acabaram (as salas não sobrevivem a um reinício)
  async function limparCardsAntigos(guild) {
    const eu = guild.members.me ?? (await guild.members.fetchMe().catch(() => null));
    if (!eu) return;
    const abertos = new Set(listarSalas().map((s) => s.discord?.mensagemId).filter(Boolean));
    let apagados = 0;
    const semAcesso = [];
    const canais = guild.channels.cache.filter(
      (c) => (c.type === ChannelType.GuildText || c.type === ChannelType.GuildAnnouncement || c.type === ChannelType.GuildVoice) && c.isTextBased(),
    );
    for (const canal of canais.values()) {
      const perms = canal.permissionsFor(eu);
      if (!perms?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory])) {
        semAcesso.push(canal.name);
        continue;
      }
      try {
        const msgs = await canal.messages.fetch({ limit: 50 });
        for (const m of msgs.values()) {
          const autor = m.embeds[0]?.author?.name;
          if (m.author.id !== client.user.id || abertos.has(m.id)) continue;
          if (autor === AUTOR_CARD || autor === AUTOR_ENCERRADO) {
            await m.delete().then(() => apagados++).catch(() => {});
          }
        }
      } catch {
        semAcesso.push(canal.name);
      }
    }
    console.log(`🧹 Faxina em ${guild.name}: ${apagados} card(s) antigo(s) apagado(s).` +
      (semAcesso.length ? ` Sem acesso a ${semAcesso.length} canal(is): ${semAcesso.slice(0, 15).join(", ")}` : ""));
  }

  // Se o bot for adicionado ao servidor depois de ligar, registra o /live na hora
  client.on("guildCreate", async (guild) => {
    const alvos = (GUILD_ID || "").split(",").map((g) => g.trim());
    if (!alvos.includes(guild.id)) return;
    try {
      await guild.commands.set([comando.toJSON()]);
      console.log(`🤖 /live registrado no servidor ${guild.name}`);
    } catch (err) {
      console.error("❌ Não consegui registrar o /live:", err?.message ?? err);
    }
  });

  client.once("clientReady", async () => {
    const dados = [comando.toJSON()];
    try {
      if (GUILD_ID) {
        for (const id of GUILD_ID.split(",").map((g) => g.trim()).filter(Boolean)) {
          const guild = await client.guilds.fetch(id);
          await guild.commands.set(dados);
        }
        console.log(`🤖 Bot ${client.user.tag} pronto (comandos no servidor ${GUILD_ID})`);
        for (const id of GUILD_ID.split(",").map((g) => g.trim()).filter(Boolean)) {
          const guild = await client.guilds.fetch(id).catch(() => null);
          if (guild) await limparCardsAntigos(guild).catch((err) => console.warn("⚠️  Faxina falhou:", err?.message ?? err));
        }
      } else {
        await client.application.commands.set(dados);
        console.log(`🤖 Bot ${client.user.tag} pronto (comandos globais, podem levar até 1 h para aparecer)`);
      }
    } catch (err) {
      console.error("❌ Não consegui registrar o /live:", err?.message ?? err);
    }
  });

  await client.login(DISCORD_TOKEN);
  return client;
}
