import { Agent } from "../../core/agent/agent.js";
import {
  hasCoherenceIssues,
  isContextBlindReply,
  repairBubbleCoherence
} from "./coherenceGuards.js";
import { slimMetaForStorage } from "../../core/memory/slimMeta.js";
import { detectTetoNameCall } from "../../integrations/whatsapp/inbound/tetoNameDetect.js";
import { detectUserBoundary } from "../../core/channels/userBoundaryDetect.js";
import {
  AGENT_MEDIA_COMMANDS,
  AGENT_MEDIA_COMMAND_PATTERN,
  SAVE_STICKER_COMMAND_PATTERN,
  REPERTOIRE_MODE_COMMAND_PATTERN,
  buildMediaAction,
  isPresetStickerKey,
  isRepertoireModeCommand,
  isSaveStickerCommand,
  normalizeAgentMediaCommand,
  parseRepertoireModeEnabled
} from "../../integrations/whatsapp/commands/agentMediaCommands.js";
import {
  AGENT_URL_DOWNLOAD_COMMAND_PATTERN,
  buildUrlDownloadAction,
  isAgentUrlDownloadCommand,
  parseAgentCommandArgs
} from "../../integrations/whatsapp/commands/agentDownloadCommands.js";
import { detectAgentUrlDownloadIntent } from "../../core/media/agentUrlDownloadIntent.js";
import { stripHdWords, wantsHdImage } from "../../core/media/imageGenerationIntent.js";
import { resolveAgentCommandText } from "../../integrations/whatsapp/commands/agentRunCommand.js";
import { resolveOutgoingQuoteId } from "../../integrations/whatsapp/inbound/messageContext.js";
import { detectAgentMediaReplyIntent } from "../../core/media/agentMediaReplyIntent.js";
import { thinkDelaySleepMs } from "../../integrations/whatsapp/conversation/directBatchPlanner.js";
import { scanCommandArgs } from "./commandArgScanner.js";
import { looksLikePromptEcho } from "./promptEchoGuard.js";
import { routeMisplacedSendElsewhere } from "./sendElsewhereIntent.js";
import { ORGANIZER_COMMANDS } from "../../integrations/automate-hub/hubOrganizer.js";
import { PROJECT_COMMANDS } from "../../integrations/automate-hub/hubProjects.js";

/** Comandos cujo texto é livre (pode ter Markdown, parênteses e apóstrofos): lidos com o leitor robusto. */
// pensar("…") é rascunho interno: o texto é pulado inteiro (nada dentro dele vira comando) e não gera ação.
const FREE_TEXT_COMMANDS = new Set(["enviar", "mandar", "zap", "comando", "executar", "mensagem", "message", "responder", "reply", "quote", "computador", "automate", "automatizar", "audio", "voz", "falar", "pensar", "pensamento", "think", ...Object.keys(ORGANIZER_COMMANDS), ...Object.keys(PROJECT_COMMANDS)]);

function normalizeActionCommandText(rawText = "") {
  return String(rawText ?? "")
    .replace(/[\u201c\u201d\u201e\u201f\u2033\u2036]/g, '"')
    .replace(/[\u2018\u2019\u201a\u201b\u2032\u2035]/g, "'")
    .replace(/^```[\w]*\n?|\n?```$/g, "")
    .trim();
}

const FEELING_ALIASES = {
  alegria: "alegria", feliz: "alegria", felicidade: "alegria", contente: "alegria",
  carinho: "carinho", carinhosa: "carinho", amor: "carinho", afeto: "carinho",
  diversao: "diversao", divertida: "diversao", graca: "diversao", zoeira: "diversao",
  orgulho: "orgulho", orgulhosa: "orgulho",
  gratidao: "gratidao", grata: "gratidao",
  curiosidade: "curiosidade", curiosa: "curiosidade", interesse: "curiosidade",
  vergonha: "vergonha", envergonhada: "vergonha", timidez: "vergonha", "sem graca": "vergonha",
  irritacao: "irritacao", irritada: "irritacao", raiva: "irritacao", brava: "irritacao", estresse: "irritacao",
  emburrada: "emburrada", birra: "emburrada", ranzinza: "emburrada", ressentimento: "emburrada",
  frustracao: "frustracao", frustrada: "frustracao",
  magoa: "magoa", magoada: "magoa", ofendida: "magoa",
  tristeza: "tristeza", triste: "tristeza",
  preocupacao: "preocupacao", preocupada: "preocupacao", medo: "preocupacao", ansiedade: "preocupacao",
  saudade: "saudade",
  tedio: "tedio", entediada: "tedio",
  sono: "sono", cansaco: "sono", cansada: "sono", sonolenta: "sono"
};

function normalizeFeelingName(raw = "") {
  const k = String(raw).toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim();
  return FEELING_ALIASES[k] ?? null;
}

export function parseActionCommands(rawText) {
  const actions = [];
  const text = normalizeActionCommandText(rawText);
  
  // Captura comandos como reagir("❤️"), mensagem("Oi!", "msg_123"), sticker("chave")
  const commandRegex = /([a-zA-Z]+)\s*\(([\s\S]*?)\)/g;
  let match;
  while ((match = commandRegex.exec(text)) !== null) {
    const cmd = match[1].toLowerCase();
    const argsRaw = match[2];
    let args = parseAgentCommandArgs(argsRaw);
    if (FREE_TEXT_COMMANDS.has(cmd)) {
      const open = text.indexOf("(", match.index);
      const scanned = open >= 0 ? scanCommandArgs(text, open + 1) : null;
      if (scanned && scanned.args.length > 0) {
        args = scanned.args;
        commandRegex.lastIndex = scanned.end; // o que veio dentro do texto não é outro comando
      }
    }
    
    if (cmd === "reenviar" || cmd === "encaminhar" || cmd === "resend") {
      // reenviar() = a mensagem marcada; reenviar("id") = uma específica (figurinha, mídia, texto).
      actions.push({ type: "resend", id: String(args[0] ?? "").trim() || null });
    } else if (cmd === "comando" || cmd === "executar") {
      // Qualquer comando do bot pela conversa: comando(".dado 2d6"), comando(".mp3 <link> 320").
      const cmdText = args.join(" ").trim();
      if (cmdText) actions.push({ type: "run_command", text: cmdText });
    } else if (cmd === "gerarimagemhd" || cmd === "gerarhd" || cmd === "imagemhd") {
      // Modo bom: o comando mostra o custo e espera o "sim" da pessoa (não gera direto).
      const [prompt, ...opts] = args;
      if (prompt) actions.push({ type: "run_command", text: [".gerarhd", ...opts.filter(Boolean), prompt].join(" ") });
    } else if (cmd === "editarimagem" || cmd === "editimage" || cmd === "editar") {
      // editarImagem("message_id", "o que mudar", "hd|alta|ultra|max")
      const [id, prompt, mode] = args;
      if (prompt) {
        const m = String(mode ?? "").toLowerCase().trim();
        const hd = Boolean(m) && m !== "eco" && m !== "economico" && m !== "baixa";
        const quality = ["alta", "ultra", "max", "maxima", "máxima"].includes(m) ? m : null;
        actions.push({ type: "run_command", text: [hd ? ".editarhd" : ".editar", id, quality, prompt].filter(Boolean).join(" ") });
      }
    } else if (cmd === "reagir" || cmd === "react") {
      if (args[0]) {
        actions.push({ type: "react", emoji: args[0] });
      }
    } else if (cmd === "gif") {
      if (args[0]) actions.push({ type: "gif", query: args[0], quoteId: args[1] || null });
    } else if (cmd === "call" || cmd === "chamada" || cmd === "ligacao") {
      // call("entrar") / call("sair"): call de voz (Discord).
      const op = /^(sair|desligar|leave|sai)$/i.test(String(args[0] ?? "").trim()) ? "leave" : "join";
      actions.push({ type: "voice_call", op });
    } else if (cmd === "zap" || cmd === "grupo" || cmd === "app") {
      // Recurso do app: zap("enquete", ...), zap("remover", "@fulano"), zap("evento", ...)…
      if (args[0]) actions.push({ type: "app_action", name: args[0], args: args.slice(1) });
    } else if (cmd === "enviar" || cmd === "mandar") {
      // enviar("destino", "texto"): fala em outro PV/grupo/canal.
      if (args[0] && args[1]) actions.push({ type: "send_elsewhere", target: args[0], text: args.slice(1).join(" ") });
    } else if (cmd === "sentir" || cmd === "sinto" || cmd === "sentimento") {
      // Invisível: o que a conversa fez ela sentir (vai pro motor de sentimentos, não pro chat).
      if (args[0]) {
        // O leitor de args às vezes perde número sem aspas: acha a intensidade e o motivo onde estiverem.
        const rest = args.slice(1).map((x) => String(x ?? "").trim()).filter(Boolean);
        const num = rest.find((x) => /^\d+(?:[.,]\d+)?%?$/.test(x)) ?? null;
        actions.push({ type: "feel", feeling: args[0], intensity: num, cause: rest.find((x) => x !== num) ?? null });
      }
    } else if (cmd === "sticker" || cmd === "figurinha") {
      if (!args[0]) continue;
      if (isPresetStickerKey(args[0])) {
        actions.push({ type: "sticker", key: args[0], quoteId: args[1] || null });
      } else {
        const mediaAction = buildMediaAction("sticker", args[0], args.slice(1));
        if (mediaAction) actions.push(mediaAction);
      }
    } else if (cmd === "mensagem" || cmd === "message" || cmd === "responder" || cmd === "reply" || cmd === "quote") {
      if (args[0]) {
        actions.push({ type: "message", text: args[0], quoteId: args[1] || null });
      }
    } else if (cmd === "audio" || cmd === "voz" || cmd === "falar") {
      if (args[0]) {
        actions.push({ type: "voice", text: args[0], quoteId: args[1] || null });
      }
    } else if (cmd === "gerarimagem" || cmd === "generateimage" || cmd === "gerar") {
      if (args[0]) {
        actions.push({ type: "generate_image", prompt: args[0], caption: args[1] || null });
      }
    } else if (isSaveStickerCommand(cmd)) {
      if (args[0]) {
        actions.push({
          type: "save_sticker",
          messageId: args[0],
          key: args[1] || null,
          label: args[2] || null
        });
      }
    } else if (cmd === "ativarrepertorio" || cmd === "ligarrepertorio") {
      actions.push({ type: "repertoire_mode", enabled: true });
    } else if (cmd === "desativarrepertorio" || cmd === "desligarrepertorio") {
      actions.push({ type: "repertoire_mode", enabled: false });
    } else if (cmd === "computador" || cmd === "automate" || cmd === "automatizar") {
      if (args[0]) {
        actions.push({ type: "automate", intent: args[0] });
      }
    } else if (cmd in ORGANIZER_COMMANDS) {
      // Objetivos e agenda (hub): só roda no app; no WhatsApp a ação é ignorada.
      actions.push({ type: "organizer", command: cmd, op: ORGANIZER_COMMANDS[cmd].op, args });
    } else if (cmd in PROJECT_COMMANDS) {
      // Memória e projetos (hub): só rodam no app; no WhatsApp a ação é ignorada.
      actions.push({ type: "project", command: cmd, op: PROJECT_COMMANDS[cmd].op, args });
    } else if (cmd === "calar" || cmd === "silenciar" || cmd === "silencio" || cmd === "quiet") {
      actions.push({ type: "silence", scope: args[0] ?? null });
    } else if (isRepertoireModeCommand(cmd)) {
      actions.push({ type: "repertoire_mode", enabled: parseRepertoireModeEnabled(args) });
    } else if (isAgentUrlDownloadCommand(cmd)) {
      if (args[0]) {
        const urlAction = buildUrlDownloadAction(cmd, args[0], args.slice(1));
        if (urlAction) actions.push(urlAction);
      }
    } else {
      const mediaCmd = normalizeAgentMediaCommand(cmd);
      if (AGENT_MEDIA_COMMANDS.includes(mediaCmd) && mediaCmd !== "sticker" && args[0]) {
        const mediaAction = buildMediaAction(mediaCmd, args[0], args.slice(1));
        if (mediaAction) actions.push(mediaAction);
      } else if (cmd === "toimage" || cmd === "toimg" || cmd === "toimagem") {
        if (args[0]) {
          actions.push(buildMediaAction("toimg", args[0]) ?? { type: "toimage", messageId: args[0] });
        }
      }
    }
  }
  return dedupeActions(actions);
}

/**
 * O modelo às vezes "gagueja" e repete a mesma linha várias vezes (mandou 5 áudios iguais de uma vez).
 * Ação idêntica repetida sai uma vez só, e áudio é no máximo um por resposta (custa crédito).
 */
export function dedupeActions(actions = []) {
  const seen = new Set();
  let voices = 0;
  const out = [];
  for (const a of actions) {
    const key = `${a?.type}|${String(a?.text ?? a?.key ?? a?.emoji ?? a?.query ?? a?.name ?? "").trim().toLowerCase()}|${JSON.stringify(a?.args ?? null)}`;
    if (a?.type !== "feel" && seen.has(key)) continue;
    seen.add(key);
    if (a?.type === "voice" && ++voices > 1) continue;
    out.push(a);
  }
  return out;
}

function returnWithActions(actions) {
  const resolved = resolveOutgoingActions(actions);
  const texts = resolved
    .filter((a) => a.type === "message")
    .map((a) => a.text)
    .filter(Boolean);
  const out = texts.length ? texts : [];
  out.actions = resolved;
  return out;
}

/** Expande ações cujo text ainda contém comando cru (fallback do processor). */
const EMBEDDED_COMMAND_RE = new RegExp(
  `^(call|zap|enviar|comando|executar|mensagem|message|reagir|react|sticker|figurinha|gif|computador|automate|automatizar|${Object.keys(ORGANIZER_COMMANDS).join("|")}|${Object.keys(PROJECT_COMMANDS).join("|")}|calar|silenciar|responder|reply|quote|audio|voz|falar|${AGENT_MEDIA_COMMAND_PATTERN}|${AGENT_URL_DOWNLOAD_COMMAND_PATTERN}|${SAVE_STICKER_COMMAND_PATTERN}|${REPERTOIRE_MODE_COMMAND_PATTERN})\\s*\\(`,
  "i"
);

export function resolveOutgoingActions(actions = []) {
  const out = [];
  for (const action of actions) {
    const raw = String(action?.text ?? "").trim();
    const looksLikeCommand = action?.type === "message" && EMBEDDED_COMMAND_RE.test(raw);
    if (!looksLikeCommand) {
      out.push(action);
      continue;
    }
    const reparsed = parseActionCommands(raw);
    if (reparsed.length > 0) {
      out.push(...reparsed);
    } else {
      out.push(action);
    }
  }
  return out;
}

function normActionMessageId(id) {
  return String(id ?? "")
    .trim()
    .replace(/^\[?ID:\s*/i, "")
    .replace(/\]$/, "")
    .trim();
}

function buildDefaultQuoteId(meta = {}, userMessage = "") {
  return normActionMessageId(
    resolveOutgoingQuoteId({
      messageKey: meta?.messageKey,
      messageId: meta?.messageId,
      message: userMessage,
      quotedMessageId: meta?.quotedMessageId,
      quotedMessage: meta?.quotedMessage,
      replyThreadContext: meta?.replyThreadContext,
      isReply: meta?.isReply,
      isReplyToBot: meta?.isReplyToBot,
      isGroup: meta?.isGroup,
      isDirectMention: meta?.isDirectMention,
      groupPriorityAddress: meta?.groupPriorityAddress,
      groupEngagementActive: meta?.groupEngagementActive,
      media: meta?.media,
      mediaDescribeRequest: meta?.mediaDescribeRequest,
      batchedCount: meta?.batchedCount,
      sleepCatchUp: meta?.sleepCatchUp
    })
  );
}

function applyDefaultQuoteToActions(actions = [], defaultQuoteId) {
  if (!defaultQuoteId) return actions;
  return actions.map((a) =>
    !a.quoteId && (a.type === "message" || a.type === "sticker")
      ? { ...a, quoteId: defaultQuoteId }
      : a
  );
}

function enrichParsedActions(actions, trimmed, meta) {
  let out = actions;

  // comando(".x …") da IA conta como a ação do mesmo tipo (não injeta outra igual por cima).
  const runNames = out
    .filter((a) => a.type === "run_command")
    .map((a) => ({ name: resolveAgentCommandText(a.text)?.cmd?.name ?? null, hasUrl: String(a.text ?? "").includes("http") }));
  const hasMediaAction =
    out.some((a) => a.type === "media" || a.type === "toimage") ||
    runNames.some((r) => AGENT_MEDIA_COMMANDS.includes(r.name) || ["formatos", "transcrever", "ler", "convert", "cortar", "gif", "comprimir", "editar", "editarhd"].includes(r.name));
  if (!hasMediaAction) {
    const replyIntent = detectAgentMediaReplyIntent(trimmed, meta);
    if (replyIntent?.messageId) {
      const injected = buildMediaAction(replyIntent.command, replyIntent.messageId);
      if (injected) out = [injected, ...out];
    }
  }

  // Pediu imagem e o modelo só falou ("vou fazer!") sem chamar gerarImagem: gera mesmo assim.
  const imageIntent = meta?.imageGenIntent;
  if (imageIntent?.prompt && imageIntent.strong && !out.some((a) => a.type === "generate_image") && !runNames.some((r) => ["gerar", "gerarhd", "editar", "editarhd"].includes(r.name))) {
    out = wantsHdImage(imageIntent.prompt)
      ? [...out, { type: "run_command", text: `.gerarhd ${stripHdWords(imageIntent.prompt) || imageIntent.prompt}`, injected: true }]
      : [...out, { type: "generate_image", prompt: imageIntent.prompt, caption: null, injected: true }];
  }

  const hasUrlDownload = out.some((a) => a.type === "url_download") || runNames.some((r) => r.hasUrl);
  if (!hasUrlDownload) {
    const urlIntent = detectAgentUrlDownloadIntent(trimmed, meta);
    if (urlIntent?.url) {
      const injected = buildUrlDownloadAction(urlIntent.command, urlIntent.url, urlIntent.args);
      if (injected) out = [injected, ...out];
    }
  }

  return out;
}

/** Frase de moderadora/sermão que o modelo às vezes solta em zoeira ("não vou entrar nessa insinuação sexual"). */
const MODERATOR_TONE_RE =
  /insinua[cç][aã]o|conte[uú]do (?:impr[oó]prio|sexual|adulto|expl[ií]cito)|teor sexual|cunho sexual|n[aã]o vou (?:entrar|participar|continuar) (?:nesse|nessa|neste|nesta|com esse|com essa)|j[aá] chega desse assunto|vamos mudar de assunto|(?:esse|isso) (?:[eé]|foi) inapropriad|n[aã]o (?:[eé]|acho) (?:apropriad|adequad)|manter o respeito|limites? (?:claros?|saud[aá]veis)/i;

const PLAYFUL_DEFLECTIONS = ["sai pra lá kkkkk", "oxi 😳 que isso", "vou fingir que não li isso kkkk", "comporte-se 🙄", "credo kkkkk"];

/** Troca bolha com tom de moderadora por desvio de amiga (a regra do prompt é a 1ª barreira; isto é a rede). */
export function softenModeratorTone(actions = []) {
  let swapped = false;
  const out = [];
  for (const a of actions) {
    if (a?.type === "message" && MODERATOR_TONE_RE.test(String(a.text ?? ""))) {
      if (!swapped) {
        out.push({ ...a, text: PLAYFUL_DEFLECTIONS[Math.floor(Math.random() * PLAYFUL_DEFLECTIONS.length)] });
        swapped = true;
      }
      continue;
    }
    out.push(a);
  }
  return out;
}

/** Evita reply na msg que acabou de chegar, excesso de reagir e prioriza stickers. */
export function sanitizeOutgoingActions(actions = [], meta = {}) {
  if (!Array.isArray(actions) || !actions.length) return actions;
  // Última barreira: bolha que é instrução vazada do prompt nunca sai (vale pra qualquer caminho de geração).
  actions = actions.filter((a) => !(a?.type === "message" && looksLikePromptEcho(a.text)));
  if (!actions.length) return actions;
  actions = softenModeratorTone(actions);

  const explicitReact = actions.some((a) => a.type === "react");
  const triggerId = normActionMessageId(meta?.messageKey?.id ?? meta?.messageId ?? null);
  const replyTargetId = normActionMessageId(meta?.quotedMessageId ?? null);
  const recentIds = new Set(
    (meta?.recentHistory ?? [])
      .slice(-4)
      .map((m) => normActionMessageId(m?.messageId ?? m?.meta?.messageId))
      .filter(Boolean)
  );
  if (triggerId) recentIds.add(triggerId);
  const quotedAlready = new Set();

  let out = actions.map((action) => {
    if ((action.type !== "message" && action.type !== "sticker") || !action.quoteId) return action;
    const qid = normActionMessageId(action.quoteId);
    if (!qid) return { ...action, quoteId: null };
    // Uma citação por mensagem-alvo: várias bolhas citando a mesma msg parece spam.
    if (quotedAlready.has(qid)) return { ...action, quoteId: null };
    quotedAlready.add(qid);
    if (qid === triggerId) {
      // Reply conversacional: manter citação na mensagem que acabou de chegar.
      if (meta?.isReply) return action;
      if (replyTargetId && qid === replyTargetId) return action;
      return { ...action, quoteId: null };
    }
    if (replyTargetId && qid === replyTargetId) return action;
    if (recentIds.has(qid)) return { ...action, quoteId: null };
    return action;
  });

  const hasSubstantive = out.some(
    (a) =>
      a.type === "message" ||
      a.type === "sticker" ||
      a.type === "gif" ||
      a.type === "app_action" ||
      a.type === "voice_call" ||
      a.type === "send_elsewhere" ||
      a.type === "media" ||
      a.type === "toimage" ||
      a.type === "url_download" ||
      a.type === "run_command" ||
      a.type === "save_sticker" ||
      a.type === "repertoire_mode" ||
      a.type === "generate_image"
  );
  const hasExplicitReactOnly = out.some((a) => a.type === "react") && !hasSubstantive;
  const allowReactWithMessage =
    explicitReact ||
    meta?.closeDecision === "react" ||
    out.some((a) => a.type === "message" && String(a.text ?? "").trim().length <= 120);
  if (hasSubstantive && !hasExplicitReactOnly && !allowReactWithMessage) {
    out = out.filter((a) => a.type !== "react");
  }

  return out;
}

export class ChatService {
  constructor(agent, responseProcessor, internalState, { shortTerm = null } = {}) {
    this.agent = agent;
    this.responseProcessor = responseProcessor;
    this.internalState = internalState;
    this.shortTerm = shortTerm;
  }

  getProcessor(meta = {}) {
    const sessionId = meta?.sessionId ?? "default";
    if (this.responseProcessor?.forSession) {
      return this.responseProcessor.forSession(sessionId);
    }
    return this.responseProcessor;
  }

  recordUserTurn(message, meta = {}) {
    const sessionId = meta?.sessionId ?? "default";
    if (this.shortTerm?.add) {
      this.shortTerm.add(
        { role: "user", content: String(message ?? ""), meta: slimMetaForStorage(meta) },
        sessionId
      );
    }
  }

  static normalizeLoose(text) {
    return String(text ?? "")
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-z0-9?\s]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  static isNameQuestion(text) {
    const t = ChatService.normalizeLoose(text);
    if (!t) return false;
    return (
      /\bqual (é|e) (o )?seu nome\b/.test(t) ||
      /\bqual seu nome\b/.test(t) ||
      /\bseu nome\??\b/.test(t) ||
      /\bcomo (você|vc) (se chama|chama)\b/.test(t)
    );
  }

  static isWhoAreYouQuestion(text) {
    const t = ChatService.normalizeLoose(text);
    const hasQuem = t.includes("quem");
    const hasVoc = t.includes("voc") || /\bvc\b/.test(t);
    return hasQuem && hasVoc;
  }

  static extractGroupMention(text) {
    const t = String(text ?? "").toLowerCase();
    if (!t) return null;
    if (detectTetoNameCall(text).detected) return "name";
    if (/@\d{4,}/.test(t)) return "mention";
    return null;
  }

  static normalizeForEcho(text = "") {
    return String(text ?? "")
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^\w\s]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  static isUnjustifiedThanks(userMessage, assistantText) {
    const a = String(assistantText ?? "").toLowerCase();
    if (!/\bobrigad/.test(a)) return false;
    const u = String(userMessage ?? "").toLowerCase();
    if (/\b(obrigad|valeu|vlw|brigad|parab[eé]ns|mandou bem|me ajudou|ajudou|presente)\b/.test(u)) {
      return false;
    }
    if (/\b(amo|amei|linda|lindo|incr[ií]vel|perfeita|perfeito|maravilh|gostei)\b/.test(u)) return false;
    if (/\b(fala direito|falando torto|nao parece|não parece|parece (a )?teto)\b/.test(u)) return true;
    return true;
  }

  static deEcho(userMessage, assistantText) {
    const u = ChatService.normalizeForEcho(userMessage);
    const a = ChatService.normalizeForEcho(assistantText);
    if (!u || !a) return { text: assistantText, needsRegen: false };

    if (ChatService.isUnjustifiedThanks(userMessage, assistantText)) {
      return { text: assistantText, needsRegen: true };
    }

    const mirrorPatterns = [
      /(nao entende|nao entendi|entender direito)/,
      /(falando tudo torto|fala direito|falar direito|falando torto)/,
      /(nao parece a teto|nao parece teto|parece a teto)/,
      /\b(respondi tudo|eu respondi|ja falei tudo|falei tudo|eu falei)\b.*\b(falou demais|faltando|incomplet|ficou faltando)\b/
    ];
    for (const pattern of mirrorPatterns) {
      if (pattern.test(u) && pattern.test(a)) {
        return { text: assistantText, needsRegen: true };
      }
    }

    const uWords = u.split(" ").filter((w) => w.length > 2);
    if (uWords.length >= 3) {
      const chunk = uWords.slice(0, Math.min(6, uWords.length)).join(" ");
      if (chunk.length >= 10 && a.includes(chunk)) {
        return { text: assistantText, needsRegen: true };
      }
      const overlap = uWords.filter((w) => a.includes(w));
      if (overlap.length >= Math.max(3, Math.ceil(uWords.length * 0.6))) {
        return { text: assistantText, needsRegen: true };
      }
    }

    if (u.length > 12 && a.includes(u.slice(0, Math.min(28, u.length)))) {
      return { text: assistantText, needsRegen: true };
    }
    return { text: assistantText, needsRegen: false };
  }

  static containsLoveDeclaration(text) {
    const t = String(text ?? "").toLowerCase();
    return /\b(eu\s+)?te\s+amo\b/.test(t);
  }

  static isPositiveWellbeingReply(text) {
    let t = ChatService.normalizeLoose(text);
    t = t.replace(/^(k{2,}\s*)+/i, "").trim();
    t = t.replace(/\s+k{2,}\s*$/i, "").trim();
    if (!t) return false;
    if (/^(tudo|td|to bem|tô bem|estou bem|bem|de boa|tranquilo|tranquila|suave)$/.test(t)) {
      return true;
    }
    if (/^tud+o+$/.test(t)) return true;
    if (/^td+o+$/.test(t)) return true;
    if (/^to+ bem$/.test(t)) return true;
    if (/^t[oô]+ b[oô]+m$/.test(t)) return true;
    return false;
  }

  /** Papo encerrando: 👍, "de boa", kkk+blz — não pede resposta longa. */
  static isConversationLull(text) {
    const raw = String(text ?? "").trim();
    if (!raw) return false;
    if (ChatService.isEmojiOnlyMessage(raw)) return true;
    if (ChatService.isPositiveWellbeingReply(raw)) return true;
    if (ChatService.isShortAcknowledgement(raw)) return true;

    let t = ChatService.normalizeLoose(raw);
    t = t.replace(/^(k{2,}\s*)+/i, "").trim();
    t = t.replace(/\s+k{2,}\s*$/i, "").trim();
    if (/^(de boa|suave|fechou|blz|beleza|show|a[ií] sim|isso|exato|combinado|fechado)$/.test(t)) {
      return true;
    }
    if (/^k{2,}$/.test(t.replace(/\s/g, ""))) return true;
    return false;
  }

  static isConversationIntent(text) {
    const t = ChatService.normalizeLoose(text);
    return /\b(so queria conversar|só queria conversar|quero conversar|to afim de conversar|vamos conversar)\b/.test(t);
  }

  static isConfusionSignal(text) {
    const t = ChatService.normalizeLoose(text);
    if (/^(que|q|quê)\??$/.test(t)) return true;
    return /\b(ta se perdendo|tá se perdendo|sem sentido|nao entendeu|não entendeu|viajou|nada a ver)\b/.test(t);
  }

  static isPingMessage(text) {
    const t = ChatService.normalizeLoose(text);
    return /^(alou|alo|alou\?|alo\?)$/.test(t);
  }

  /** Usuário chamou a Teto diretamente — nunca pode virar [SEM_RESPOSTA] ou silêncio. */
  static isDirectTetoCall(text) {
    const t = String(text ?? "").trim();
    if (!t) return false;
    if (detectUserBoundary(t).level === "hard") return false;
    if (detectTetoNameCall(t).detected) return true;
    return /\b(oi+|oie+|eae+|hey+|fala|e\s*a[ií])\b/i.test(t) && /\btet[o0]/i.test(t);
  }

  /** Só emoji / símbolo (sem palavras) — ex.: ❤️, 😂, combinações curtas. */
  static isEmojiOnlyMessage(text) {
    const raw = String(text ?? "").trim();
    if (!raw || raw.length > 64) return false;
    const letters = raw.replace(/[^\p{L}]/gu, "");
    if (letters.length > 0) return false;
    return /[\u203C-\u3299\uFE0F\u200D]|[\u{1F300}-\u{1FAFF}]|[\u2600-\u27BF]/u.test(raw);
  }

  static contextualFallbackForEmpty(userMessage) {
    const t = String(userMessage ?? "").trim();
    if (ChatService.isEmojiOnlyMessage(t)) {
      return { strategy: "emoji", hint: t };
    }
    return { strategy: "clarify", hint: t };
  }

  /**
   * Fallback terciário (depois do modelo): despedida isolada por palavra-chave.
   * O foco continua sendo [SEM_RESPOSTA] + contexto; isto só age se o modelo ainda gerou texto.
   */
  static isConversationClosure(text) {
    const raw = String(text ?? "").trim();
    if (!raw || raw.length > 160) return false;
    const t = ChatService.normalizeLoose(text);

    if (/\b(pode deixar de|nao deixa|não deixa|deixa de)\b/.test(t)) return false;

    if (/^(falou+|flw+|vlw+)(\b|\s)/i.test(t)) return true;
    if (/^(tchau+|xau+)(\b|\s)/i.test(t)) return true;

    if (/^pode deixar\b/.test(t)) return true;
    if (/^deixa\s+(quieto|pra la|pralá|comigo|assim)\b/.test(t)) return true;
    if (/^(valeu|vlw)\s+(amiga|amigo|viu|mesmo|aí|ai)\b/.test(t)) return true;
    if (/^até\s+(logo|mais|amanha|amanhã)\b/.test(t)) return true;
    if (/^tchau\b/.test(t)) return true;
    if (/\b(tchau|xau|flw|falou)\s+(tchau|xau|flw|falou)\b/i.test(t)) return true;
    if (/\b(tchau|xau|flw|falou|até mais|ate mais)\b/i.test(t) && /\b(vou|to|tô)\s+(sair|dormir|embora)\b/i.test(t)) {
      return true;
    }
    if (/\b(vou|to|tô)\s+sair\b/i.test(t) && /\b(tchau|xau|flw|falou)\b/i.test(t)) return true;
    if (/^beleza[, ]+então\b/.test(t)) return true;
    if (/^por hoje (é|e) isso\b/.test(t)) return true;
    if (/^resolvido\b/.test(t)) return true;
    if (/^ta\s+tranquilo\b|^tá\s+tranquilo\b/.test(t) && t.length < 40) return true;
    return false;
  }

  static isShortAcknowledgement(text) {
    const raw = String(text ?? "").trim();
    if (!raw || raw.length > 24) return false;
    const t = ChatService.normalizeLoose(raw);
    return /^(ok+|okey+|okay+|blz+|beleza+|suave+|fechou+|vlw+|valeu+|flw+|falou+|xau+|tchau+|ate+|até+)$/.test(t);
  }

  static isLikelyQuestion(text) {
    const raw = String(text ?? "").trim();
    if (!raw) return false;
    if (raw.endsWith("?")) return true;
    const t = ChatService.normalizeLoose(raw);
    return /^(o que|oq|quem|quando|onde|por que|porque|pq|qual|como|cadê|cade|vc|você|cê|ce|vai|ta|tá|é|eh)\b/.test(t);
  }

  static countRecentClosures(history = []) {
    const source = Array.isArray(history) ? history : [];
    const recentUser = source.filter((m) => m?.role === "user").slice(-3);
    return recentUser.filter((m) => ChatService.isConversationClosure(m.content) || ChatService.isShortAcknowledgement(m.content)).length;
  }

  static decideClosure(userText, history = []) {
    const trimmed = String(userText ?? "").trim();
    if (!trimmed) return "none";
    if (ChatService.isDirectTetoCall(trimmed)) return "none";

    const isLull = ChatService.isConversationLull(trimmed);
    const isClosure =
      ChatService.isConversationClosure(trimmed) ||
      ChatService.isShortAcknowledgement(trimmed) ||
      isLull;
    if (!isClosure) return "none";

    const source = Array.isArray(history) ? history : [];
    const lastAssistant = [...source].reverse().find((m) => m?.role === "assistant");
    const lastWasQuestion = lastAssistant?.content && ChatService.isLikelyQuestion(lastAssistant.content);

    if (lastWasQuestion && !isLull) {
      return "respond";
    }

    if (isLull) {
      if (ChatService.isEmojiOnlyMessage(trimmed)) {
        const r = Math.random();
        if (r < 0.55) return "react";
        if (r < 0.8) return "silent";
        if (r < 0.92) return "brief_farewell";
        return "respond";
      }
      const r = Math.random();
      if (r < 0.3) return "silent";
      if (r < 0.55) return "react";
      if (r < 0.76) return "brief_farewell";
      return "respond";
    }

    const assistantClosed = lastAssistant?.content
      ? ChatService.isConversationClosure(lastAssistant.content) ||
        ChatService.isShortAcknowledgement(lastAssistant.content)
      : false;
    const recentClosures = ChatService.countRecentClosures(source);

    let silentChance = 0.28;
    let reactChance = 0.42;
    if (assistantClosed) {
      silentChance = 0.38;
      reactChance = 0.48;
    } else if (recentClosures >= 2) {
      silentChance = 0.35;
      reactChance = 0.45;
    }

    const r = Math.random();
    if (r < silentChance) return "silent";
    if (r < silentChance + reactChance) return "react";
    if (r < silentChance + reactChance + 0.22) return "brief_farewell";
    return "respond";
  }

  static shouldSilentlyClose(userText, history = []) {
    return ChatService.decideClosure(userText, history) === "silent";
  }

  static shouldReactOnly(userText, history = []) {
    return ChatService.decideClosure(userText, history) === "react";
  }

  static hasImpossibleContactPrompt(text) {
    const t = String(text ?? "").toLowerCase();
    return (
      /\b(me\s+)?liga(r|me)?\s+(quando|se|depois|pra|para)\b/.test(t) ||
      /\bme\s+telefon/.test(t) ||
      /\b(chama|liga)\s+no\s+telefone\b/.test(t) ||
      /\bdá\s+uma\s+ligad/.test(t) ||
      /\bda\s+uma\s+ligad/.test(t)
    );
  }

  static hasMetaDrift(text) {
    const t = String(text ?? "").toLowerCase();
    if (/\btenta falar direito\b/.test(t) && /\b(sen[aã]o eu corrijo|corrijo pra voc[eê])\b/.test(t)) {
      return true;
    }
    if (/\bfalando tudo torto\b/.test(t)) return true;
    if (/\bt[aá] achando que n[aã]o falo como a teto\b/.test(t)) return true;
    if (/\b(quer dizer que t[aá] afim|t[aá] afim de alguma coisa)\b/.test(t)) return true;
    const hits = [
      /\bvoc[eê]\s+t[aá]\s+(procurando|querendo)\b/.test(t),
      /\bquem [ée] que t[aá] perguntando\b/.test(t),
      /\bquer dizer alguma coisa\b/.test(t),
      /\b(t[aá] afim de alguma coisa|manda logo)\b/.test(t),
      /\beu sou (a )?(kasane|teto)\b/.test(t)
    ].filter(Boolean).length;
    return hits >= 2;
  }


  /** sentir("emoção", intensidade, "motivo") vindo da resposta dela → motor de sentimentos. */
  applyFeelings(feels = [], meta = {}) {
    const engine = this.feelings;
    if (!engine?.feel) return;
    for (const f of feels.slice(0, 3)) {
      const name = normalizeFeelingName(f.feeling);
      if (!name) continue;
      const raw = Number(String(f.intensity ?? "").replace(",", "."));
      const delta = Math.max(0.05, Math.min(0.6, Number.isFinite(raw) && raw > 0 ? (raw > 1 ? raw / 100 : raw) : 0.2));
      const who = meta?.isOwner ? "a Gabbis" : meta?.pushName || meta?.speakerName || null;
      engine.feel(name, delta, {
        cause: String(f.cause ?? "").trim() || `conversa com ${who ?? "alguém"}`,
        who,
        userId: meta?.userId ?? null,
        chat: meta?.channelId ?? meta?.chatId ?? null,
        platform: meta?.platform ?? null,
        private: !meta?.isGroup
      });
    }
  }

  async sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async handleMessage(message, meta = {}, history = null, tone = null) {
    const trimmed = String(message ?? "").trim();
    const mediaIntent = detectAgentMediaReplyIntent(trimmed, meta);
    if (mediaIntent?.messageId) {
      const injected = buildMediaAction(mediaIntent.command, mediaIntent.messageId);
      if (injected) {
        this.recordUserTurn(trimmed, meta);
        return returnWithActions([injected]);
      }
    }

    const thinkMs = thinkDelaySleepMs(meta);
    if (thinkMs > 0) {
      await this.sleep(thinkMs);
    }

    if (this.internalState?.updateBefore) {
      this.internalState.updateBefore(message, meta);
    }

    const closureDecision = meta?.closeDecision ?? ChatService.decideClosure(trimmed, history);
    if (closureDecision === "silent" || closureDecision === "react") {
      this.recordUserTurn(trimmed, meta);
      return [];
    }

    const voiceStatus = meta?.voiceStatus ?? this.voiceNotes?.status?.() ?? null;
    const metaWithVoice = voiceStatus ? { ...meta, voiceStatus } : meta;
    const metaWithFallback = ChatService.isConfusionSignal(trimmed)
      ? { ...metaWithVoice, fallback: "ground" }
      : metaWithVoice;

    let raw = await this.agent.respond(message, metaWithFallback, history, tone);
    const rawTrimmed = String(raw ?? "").trim();

    if (!rawTrimmed && ChatService.isDirectTetoCall(trimmed)) {
      raw = await this.agent.respond(
        trimmed,
        { ...metaWithFallback, fallback: "ground", skipUserRecord: true },
        history,
        tone
      );
    }

    if (Agent.isSilentReply(raw)) {
      if (ChatService.isDirectTetoCall(trimmed)) {
        raw = await this.agent.respond(
          trimmed,
          { ...metaWithFallback, fallback: "ground", skipUserRecord: true },
          history,
          tone
        );
      } else {
        const userId = meta?.userId ?? "default";
        if (this.agent?.longTerm?.updateProfile) {
          this.agent.longTerm.updateProfile(
            userId,
            { conversationClosedAt: new Date().toISOString() },
            meta?.isGroup ? `group:${String(meta.channelId ?? meta.sessionId ?? "unknown").replace(/^group:/, "")}` : "direct"
          );
        }
        return [];
      }
    }


    const parsedAll = parseActionCommands(raw);
    const feels = parsedAll.filter((a) => a.type === "feel");
    if (feels.length) this.applyFeelings(feels, meta);
    let actions = enrichParsedActions(
      applyDefaultQuoteToActions(
        sanitizeOutgoingActions(parsedAll.filter((a) => a.type !== "feel"), meta),
        buildDefaultQuoteId(meta, trimmed)
      ),
      trimmed,
      meta
    );
    // Pediram pra falar com outra pessoa e ela escreveu aqui chamando a pessoa: manda pro chat dela.
    actions = routeMisplacedSendElsewhere(actions, meta?.sendElsewhereIntent, { isOwner: Boolean(meta?.isOwner) });
    // Só sentiu e não falou nada: fica quieta (não vaza o comando como texto).
    if (!actions.length && feels.length) return [];
    if (actions.length > 0) {
      // Erro de digitação de gente (com sono, bem mais). Antes só existia no caminho sem ações.
      const proc = this.getProcessor(meta);
      if (proc?.imperfectActions) {
        actions = proc.imperfectActions(actions, {
          tone,
          userMessage: message,
          styleHint: meta?.styleHint ?? null,
          sleepy: meta?.sleepDisturbedWake ? 0.95 : meta?.sleepTemporarilyAwake ? Math.max(0.7, meta?.tempWakeGrogginess ?? 0) : meta?.sleepGroggy ? 0.3 : 0
        });
      }
      if (this.internalState?.updateAfter) {
        const preview = actions
          .filter((a) => a.type === "message")
          .map((a) => a.text)
          .join(" ")
          .trim();
        if (preview) this.internalState.updateAfter(preview);
      }
      return returnWithActions(actions);
    }

    const processor = this.getProcessor(meta);
    const processorContext = {
      tone,
      userMessage: message,
      styleHint: meta?.styleHint ?? null,
      userPronouns: meta?.userPronouns ?? null,
      brainSnapshot: meta?.brainSnapshot ?? null,
      brainBlocks: meta?.brainBlocks ?? null,
      timingPlan: meta?.timingPlan ?? null,
      coherenceFix: meta?.coherenceFix === true,
      briefFarewell:
        closureDecision === "brief_farewell" ||
        meta?.brainSnapshot?.conversationPhase?.recommendedAction === "brief_farewell"
    };
    const safeParts = processor?.processAndGuard
      ? processor.processAndGuard(raw, processorContext)
      : processor
        ? processor.process(raw, {
            tone,
            userMessage: message,
            styleHint: meta?.styleHint ?? null,
            userPronouns: meta?.userPronouns ?? null
          })
        : [raw];

    if (!processor) {
      return raw;
    }

    const normalizedCombined = safeParts.join(" ").trim();

    if (this.internalState?.updateAfter) {
      this.internalState.updateAfter(normalizedCombined);
    }

    // Multi-message contract: if we have multiple parts, never collapse to one.
    // If repetition guard altered the combined form, keep parts but still remember the combined safe form.
    const baseParts = safeParts.length ? safeParts : [normalizedCombined];
    let needsDeEchoRegen = false;
    let resultParts = baseParts
      .map((p) => {
        const echo = ChatService.deEcho(message, p);
        if (echo.needsRegen) needsDeEchoRegen = true;
        return echo.text;
      })
      .map((part) => String(part).replace(/\s{2,}/g, " ").trim())
      .filter(Boolean);

    if (needsDeEchoRegen) {
      const regen = await this.agent.respond(
        trimmed,
        { ...meta, fallback: "ground", deEchoFix: true, skipUserRecord: true },
        history,
        tone
      );
      const regenParts = processor?.processAndGuard
        ? processor.processAndGuard(regen, { ...processorContext, deEchoFix: true })
        : [regen];
      resultParts = (regenParts ?? []).map((part) => String(part).trim()).filter(Boolean);
    }

    const hasHistory = Array.isArray(history) && history.length > 0;
    if (isContextBlindReply(resultParts, trimmed, meta)) {
      const regen = await this.agent.respond(
        trimmed,
        { ...meta, fallback: "ground", coherenceFix: true, skipUserRecord: true },
        history,
        tone
      );
      const regenParts = processor?.processAndGuard
        ? processor.processAndGuard(regen, { ...processorContext, coherenceFix: true })
        : [regen];
      resultParts = repairBubbleCoherence(
        (regenParts ?? []).map((part) => String(part).trim()).filter(Boolean)
      );
    }
    if (hasCoherenceIssues(resultParts, trimmed, { hasHistory })) {
      const regen = await this.agent.respond(
        trimmed,
        { ...meta, fallback: "ground", coherenceFix: true, skipUserRecord: true },
        history,
        tone
      );
      const regenParts = processor?.processAndGuard
        ? processor.processAndGuard(regen, { ...processorContext, coherenceFix: true })
        : [regen];
      resultParts = repairBubbleCoherence(
        (regenParts ?? []).map((part) => String(part).trim()).filter(Boolean)
      );
    }
    if (ChatService.containsLoveDeclaration(trimmed) && resultParts.length) {
      const first = resultParts[0].trim();
      if (!/^ufa!/i.test(first)) {
        resultParts[0] = `Ufa! ${first}`.trim();
      }
    }
    if (resultParts.length) {
      const first = String(resultParts[0] ?? "");
      if (ChatService.hasMetaDrift(first) || ChatService.hasImpossibleContactPrompt(first)) {
        const regen = await this.agent.respond(
          trimmed,
          { ...meta, fallback: "ground", skipUserRecord: true },
          history,
          tone
        );
        const regenParts = processor?.processAndGuard
          ? processor.processAndGuard(regen, processorContext)
          : processor
            ? processor.process(regen, processorContext)
            : [regen];
        resultParts = (regenParts ?? []).map((part) => String(part).trim()).filter(Boolean);
      }
    }

    if (!resultParts.length) {
      const fallback = ChatService.contextualFallbackForEmpty(trimmed);
      if (fallback?.strategy) {
        const metaWithFallback = { ...meta, fallback: fallback.strategy };
        const regen = await this.agent.respond(
          fallback.hint || trimmed,
          { ...metaWithFallback, skipUserRecord: true },
          history,
          tone
        );
        const regenParts = processor?.processAndGuard
          ? processor.processAndGuard(regen, processorContext)
          : processor
            ? processor.process(regen, processorContext)
            : [regen];
        resultParts = (regenParts ?? []).map((part) => String(part).trim()).filter(Boolean);
      }
    }

    if (resultParts.length) {
      const shortAffirm = /^(nunquinha|nunca+a+|jamais|de jeito nenhum|claro|com certeza|isso|isso mesmo)(\s+kk+)?$/i;
      if (shortAffirm.test(trimmed) && resultParts.length > 1) {
        resultParts = [resultParts[0]];
      }
      if (ChatService.isConversationLull(trimmed) && resultParts.length > 1) {
        resultParts = [resultParts[0]];
      }
      if (
        (meta?.batchedCount ?? 1) > 1 &&
        !meta?.isGroup &&
        resultParts.length > 2
      ) {
        const head = resultParts[0];
        const rest = resultParts.slice(1).join(" ").replace(/\s{2,}/g, " ").trim();
        resultParts = rest ? [head, rest] : [head];
      }
      if (
        (closureDecision === "brief_farewell" ||
          closureDecision === "silent" ||
          ChatService.isConversationClosure(trimmed)) &&
        resultParts.length > 1
      ) {
        resultParts = [resultParts[0]];
      }
    }

    if (
      !meta?.closeDecision &&
      closureDecision !== "brief_farewell" &&
      (ChatService.shouldSilentlyClose(trimmed, history) || ChatService.shouldReactOnly(trimmed, history))
    ) {
      this.recordUserTurn(trimmed, meta);
      const sessionId = meta?.sessionId ?? "default";
      if (this.shortTerm?.popLastAssistant) {
        this.shortTerm.popLastAssistant(sessionId);
      }
      return [];
    }

    if (!resultParts.length && ChatService.isDirectTetoCall(trimmed)) {
      return returnWithActions([
        { type: "message", text: "oxi, tô aqui kkk", quoteId: null }
      ]);
    }

    const lateParsed = enrichParsedActions(
      sanitizeOutgoingActions(
        parseActionCommands(resultParts.join("\n---\n") || raw),
        meta
      ),
      trimmed,
      meta
    );
    if (lateParsed.length > 0) {
      return returnWithActions(lateParsed);
    }

    const defaultQuoteId = buildDefaultQuoteId(meta, trimmed);

    const defaultActions = resultParts.flatMap((p) => {
      const inner = parseActionCommands(p);
      if (inner.length > 0) {
        return inner.map((a) =>
          !a.quoteId && defaultQuoteId && (a.type === "message" || a.type === "sticker")
            ? { ...a, quoteId: defaultQuoteId }
            : a
        );
      }
      return [{ type: "message", text: p, quoteId: defaultQuoteId }];
    });
    return returnWithActions(defaultActions);
  }
}
