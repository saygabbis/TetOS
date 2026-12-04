import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, readFileSync } from "node:fs";
import { downloadContentFromMessage } from "baileys";
import { persistMedia } from "../media/mediaStore.js";
import { resolveCommandTarget } from "./commandTargetResolver.js";
import { findMediaOnDisk } from "./agentMediaResolver.js";
import { isAnimatedRemoveBgTarget } from "../../../core/media/mediaProcessor.js";
import {
  STICKER_DURATION_MAX_MS,
  describeStickerTiming,
  hasStickerTimeOptions,
  parseStickerTimingText,
  resolveStickerArgs
} from "../../../core/media/stickerDurationParse.js";
import { cancelChatJobs, currentGen, isJobCancelled, runCancellableJob } from "../../../core/media/jobCancel.js";
import {
  REMOVE_BG_MODEL_LABELS,
  resolveRemoveBgOptions
} from "../../../core/media/removeBgOptionsParse.js";
import { UrlDownloadService } from "../../../core/media/urlDownloadService.js";
import { convertMedia, normalizeConvertFormat } from "../../../core/media/mediaConverter.js";
import { editMediaTarget } from "../../../core/media/mediaEditCommands.js";
import { isImageCommand, pendingImageKey, runConfirmedImage, startImageCommand } from "../../../core/media/imageCommands.js";
import { isOwnerContact } from "../../../core/channels/userActivity.js";
import {
  describeDownloadDone,
  describeDownloadStart,
  describeLink,
  fmtSize,
  friendlyDownloadError,
  runLinkCommand
} from "../../../core/media/linkCommandRunner.js";
import { parseUrlDownloadArgs } from "./urlDownloadArgsParse.js";
import { isUrlMediaCommand, formatMissingMediaCommandHint, toUrlCommand } from "./mediaCommandParser.js";
import {
  applyQuotedContextToPayload,
  buildOutgoingQuoteKey
} from "../inbound/messageContext.js";
import {
  buildWaDocumentPayload,
  buildWaGifPlaybackPayload,
  buildWaMediaPayload
} from "../media/waMediaPayload.js";

/** .ssticker/.sfsticker/.scsticker → modo de recorte da figurinha com som. */
const SOUND_STICKER_MODES = Object.freeze({ ssticker: "stretch", sfsticker: "contain", scsticker: "crop", sbsticker: "border" });
/** .bsticker/.sbsticker: igual ao f (inteira), mas com borda colorida (padrão preta) em vez de transparente. */
const borderMode = (mode, color) => (mode === "border" ? `border-${color || "000000"}` : mode);
/** .stickerinserir: espera o áudio por 3 min. */
const STICKER_INSERT_TTL_MS = 3 * 60 * 1000;
const AUDIO_ID_ARG_RE = /^(?:som|audio|áudio|s):([0-9A-F]{12,40})$/i;

/** Opções de tempo lidas do comando → opções do MediaProcessor. */
function stickerTimingOpts(r = {}) {
  return {
    maxDurationMs: r.maxDurationMs,
    compression: r.compression ?? null,
    startMs: r.startMs ?? 0,
    full: Boolean(r.full),
    still: Boolean(r.still),
    stillAtMs: r.stillAtMs ?? 0
  };
}

/** Aviso quando pediram corte/max/min numa imagem parada. */
const TIMING_ON_IMAGE_NOTE = "obs: tempo, corte, max e min são pra vídeo, gif ou figurinha animada 😉 nessa imagem fiz a figurinha normal";

/** Tempo do .stickerinserir: sem nada dito, vai o áudio inteiro (até 30s). */
function insertTiming(r = {}) {
  const t = { ...stickerTimingOpts(r), clamped: Boolean(r.clamped) };
  if (!t.full && t.maxDurationMs == null) {
    t.full = true;
    t.startMs = 0;
  }
  return t;
}

/** "o áudio inteiro (até 30s)", "de 5s a 12s do áudio", "os 16s primeiros do áudio" + parada. */
function describeInsertTiming(t = {}) {
  const audio = t.full
    ? t.startMs
      ? `do ${describeStickerTiming({ maxDurationMs: t.startMs })} até o fim do áudio (até ${STICKER_DURATION_MAX_MS / 1000}s)`
      : `o áudio inteiro (até ${STICKER_DURATION_MAX_MS / 1000}s)`
    : t.startMs
      ? `${describeStickerTiming({ startMs: t.startMs, maxDurationMs: t.maxDurationMs, clamped: t.clamped })} do áudio`
      : `os ${describeStickerTiming({ maxDurationMs: t.maxDurationMs })} primeiros do áudio`;
  const visual = t.still ? ` · figurinha parada${t.stillAtMs ? ` no frame do ${describeStickerTiming({ maxDurationMs: t.stillAtMs })}` : ""}` : "";
  return `${audio}${visual}`;
}

/** Mensagem dela pro erro de tempo ("o vídeo tem só 8s"); null se o erro é outro. */
function timingErrorText(error) {
  return error?.name === "StickerTimingError" ? String(error.message) : null;
}

function isWaConnectionError(error) {
  const msg = String(error?.message ?? error ?? "");
  return (
    /connection closed/i.test(msg) ||
    error?.output?.statusCode === 428 ||
    error?.output?.payload?.statusCode === 428
  );
}

const MIME_BY_EXT = {
  mp3: "audio/mpeg", m4a: "audio/mp4", ogg: "audio/ogg", opus: "audio/ogg", wav: "audio/wav", flac: "audio/flac", aac: "audio/aac",
  mp4: "video/mp4", webm: "video/webm", mkv: "video/x-matroska", mov: "video/quicktime", avi: "video/x-msvideo",
  jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp", bmp: "image/bmp",
  avif: "image/avif", ico: "image/x-icon", svg: "image/svg+xml", pdf: "application/pdf", txt: "text/plain",
  srt: "application/x-subrip", vtt: "text/vtt", zip: "application/zip"
};
const KIND_BY_PREFIX = { audio: "audio", video: "video", image: "image" };

/** Saída de arquivo (Convenus) no formato que o envio espera. */
function fileOutput(path, fallbackName, extra = {}) {
  const ext = String(path ?? "").split(".").pop().toLowerCase();
  const mimetype = MIME_BY_EXT[ext] ?? "application/octet-stream";
  const kind = ext === "gif" || ext === "svg" ? "document" : KIND_BY_PREFIX[mimetype.split("/")[0]] ?? "document";
  const base = String(path ?? "").split(/[\\/]/).pop() || fallbackName;
  return { path, kind, mimetype, fileName: base, ...extra };
}

function mediaLabel(media = {}) {
  const map = { image: "imagem", video: "vídeo", gif: "gif", sticker: "figurinha", audio: "áudio", ptt: "áudio", voice: "áudio", document: "arquivo" };
  return map[media.type] ?? "arquivo";
}

export { describeDownloadStart, describeDownloadDone, friendlyDownloadError };

const PREVIEW_OUTPUT_COMMANDS = new Set([
  "youtube",
  "twitter",
  "instagram",
  "reddit",
  "tiktok",
  "facebook",
  "download",
  "thumbnail",
  "convert"
]);

export class MediaCommandService {
  constructor({
    runtime,
    socket,
    commandQueue,
    mediaHistoryStore,
    mediaProcessor,
    safeSendMessage,
    chatMessageIndex = null,
    /** Mensagens recebidas pelo id: a figurinha com som original, quando a citação vem sem áudio. */
    getWaMessageById = null,
    logPrefix = "[whatsapp]"
  } = {}) {
    this.runtime = runtime;
    this.socket = socket;
    this.commandQueue = commandQueue;
    this.mediaHistoryStore = mediaHistoryStore;
    this.mediaProcessor = mediaProcessor;
    this.getWaMessageById = typeof getWaMessageById === "function" ? getWaMessageById : null;
    // Job cancelado (".cancelar") não manda mais nada: nem o resultado, nem o "falhou".
    this._rawSend = (jid, payload) => (isJobCancelled() ? Promise.resolve(null) : safeSendMessage(jid, payload));
    this._activeLooseJobs = new Map();
    for (const name of ["handleUrlCommand", "handleGenerateImage", "runUrlDownloadCommand"]) {
      const orig = this[name]?.bind(this);
      if (!orig) continue;
      this[name] = (opts = {}) => {
        const jid = String(opts?.remoteJid ?? "unknown");
        this._activeLooseJobs.set(jid, (this._activeLooseJobs.get(jid) ?? 0) + 1);
        const done = () => {
          const n = (this._activeLooseJobs.get(jid) ?? 1) - 1;
          if (n > 0) this._activeLooseJobs.set(jid, n);
          else this._activeLooseJobs.delete(jid);
        };
        const p = runCancellableJob(jid, currentGen(jid), () => orig(opts));
        Promise.resolve(p).then(done, done);
        return p;
      };
    }
    /**
     * Contexto POR comando (qual mensagem responder). Antes era um campo único na instância, e dois
     * comandos rodando juntos trocavam o reply um do outro; agora cada um carrega o seu.
     */
    this._cmdCtx = new AsyncLocalStorage();
    this.safeSendMessage = (jid, payload) => this.sendWithActiveQuote(jid, payload);
    this.chatMessageIndex = chatMessageIndex;
    this.logPrefix = logPrefix;
    this.agentMediaInFlight = new Map();
    this.urlDownloader = new UrlDownloadService({
      outputDir: runtime?.defaults?.commandMediaDerivedPath ?? "./data/media/derived",
      ytDlpPath: runtime?.defaults?.ytDlpPath ?? null,
      ytDlpTimeoutMs: runtime?.defaults?.ytDlpTimeoutMs ?? 120000,
      convenus: runtime?.convenus ?? null
    });
  }

  appendCommandEvent(event) {
    this.runtime?.eventLedger?.append?.({
      eventType: "command.media",
      ...event
    });
  }

  audit(event) {
    if (!this.runtime?.defaults?.thinkingLogsEnabled) return;
    console.log(`[audit.command] ${JSON.stringify({ ts: new Date().toISOString(), ...event })}`);
  }

  async sendPresence(state, remoteJid) {
    try {
      await this.socket?.sendPresenceUpdate?.(state, remoteJid);
    } catch {
      /* optional */
    }
  }

  buildCommandQuoteKey(remoteJid, incoming) {
    const key = incoming?.key;
    if (!key?.id) return null;
    const participantJid = key.participant ?? incoming?.participant ?? null;
    return buildOutgoingQuoteKey(key, remoteJid, { participantJid });
  }

  async sendCommandReply(remoteJid, incoming, payload) {
    const quoteKey = this.buildCommandQuoteKey(remoteJid, incoming);
    if (!quoteKey) return this._rawSend(remoteJid, payload);
    const indexed = this.chatMessageIndex?.get?.(remoteJid, quoteKey.id) ?? null;
    const full = applyQuotedContextToPayload(payload, quoteKey, indexed);
    return this._rawSend(remoteJid, full);
  }

  /** Tem comando de mídia rodando ou na fila nesse chat? */
  hasActiveJobs(remoteJid) {
    const jid = String(remoteJid ?? "unknown");
    return (this.commandQueue?.pending?.(jid) ?? 0) > 0 || (this._activeLooseJobs?.get(jid) ?? 0) > 0;
  }

  /** ".cancelar": para o que está rodando e esvazia a fila do chat. */
  cancelJobs(remoteJid) {
    const had = this.hasActiveJobs(remoteJid);
    const killed = cancelChatJobs(remoteJid);
    return { had, killed };
  }

  async sendWithActiveQuote(remoteJid, payload) {
    const ctx = this._cmdCtx.getStore();
    if (ctx?.incoming && ctx.remoteJid === remoteJid) {
      return this.sendCommandReply(remoteJid, ctx.incoming, payload);
    }
    return this._rawSend(remoteJid, payload);
  }

  async handle({ incoming, parsedCommand, remoteJid, userId, media }) {
    if (parsedCommand?.command === "gerar" || parsedCommand?.command === "gerarhd") {
      return this.handleGenerateImage({ parsedCommand, remoteJid, userId, incoming });
    }

    if (isUrlMediaCommand(parsedCommand.command, parsedCommand.args)) {
      return this.handleUrlCommand({ parsedCommand: toUrlCommand(parsedCommand), remoteJid, userId, incoming });
    }

    return this.commandQueue.enqueue(remoteJid, () => this._cmdCtx.run({ remoteJid, incoming }, async () => {
      {
      const startedAt = Date.now();
      const resolved = await resolveCommandTarget({
        incoming,
        remoteJid,
        userId,
        media,
        historyStore: this.mediaHistoryStore,
        persistMedia,
        downloadContentFromMessage,
        getWaMessageById: this.getWaMessageById,
        basePath: this.runtime.defaults.whatsappMediaPath
      });

      if (!resolved?.media?.path) {
        const hint = formatMissingMediaCommandHint(
          parsedCommand.command,
          this.runtime.defaults.commandPrefix
        );
        await this.safeSendMessage(remoteJid, { text: hint });
        this.appendCommandEvent({
          commandName: parsedCommand.command,
          status: "error",
          reason: "target_not_found",
          remoteJid,
          actorId: userId
        });
        return true;
      }

      if (parsedCommand.command === "removebg") {
        const bgOptsEarly = resolveRemoveBgOptions(parsedCommand.args);
        if (!bgOptsEarly.error) {
          const potencyKey = bgOptsEarly.model ?? this.runtime.defaults.removeBgModel ?? "small";
          const potencyLabel = REMOVE_BG_MODEL_LABELS[potencyKey] ?? potencyKey;
          const animTarget = await isAnimatedRemoveBgTarget(resolved.media);
          const statusText = animTarget
            ? "Removendo fundo animado (modelo local - nao gasta creditos remove.bg)... pode demorar bastante."
            : `Removendo fundo (${potencyLabel})...`;
          await this.sendPresence("composing", remoteJid);
          await this.safeSendMessage(remoteJid, { text: statusText });
          await this.sendPresence("paused", remoteJid);
        }
      }

      try {
        const output = await this.processCommand(parsedCommand, resolved, remoteJid, { userId });
        if (output === true) return true;

        const skipToimgPlayback =
          parsedCommand.command === "toimg" &&
          output.kind === "video" &&
          output.toimgPlaybackSkipped === true;
        if (!output?.path && !skipToimgPlayback) throw new Error("processing failed");

        await this.sendOutput(parsedCommand, output, remoteJid);

        const elapsedMs = Date.now() - startedAt;
        const okEvent = {
          commandName: parsedCommand.command,
          status: "ok",
          targetSource: resolved.source,
          inputType: resolved.media.type,
          outputType: output.kind,
          remoteJid,
          actorId: userId,
          elapsedMs
        };
        this.audit(okEvent);
        this.appendCommandEvent(okEvent);
        return true;
      } catch (error) {
        if (isWaConnectionError(error)) {
          console.warn(
            `${this.logPrefix} comando ${parsedCommand.command} interrompido - conexao caiu (${remoteJid})`
          );
          return true;
        }
        const failText =
          parsedCommand.command === "removebg"
            ? resolved.media?.type === "sticker"
              ? "Nao consegui remover o fundo dessa figurinha. Estatica: reply + .removebg forte. Animada e instavel - tenta uma figurinha estatica."
              : "Nao consegui remover o fundo desta midia. Imagem/figurinha estatica: .removebg forte. GIF/video animado costuma falhar no modelo local."
            : `Falha ao processar ${parsedCommand.command}: ${error.message}`;
        await this.safeSendMessage(remoteJid, { text: failText });
        const errorEvent = {
          commandName: parsedCommand.command,
          status: "error",
          reason: error.message,
          targetSource: resolved.source,
          inputType: resolved.media?.type ?? null,
          remoteJid,
          actorId: userId
        };
        this.appendCommandEvent(errorEvent);
        this.audit(errorEvent);
        return true;
      }
      }
    }));
  }

  async handleUrlCommand({ parsedCommand, remoteJid, userId, incoming = null }) {
    return this.commandQueue.enqueue(remoteJid, () => this._cmdCtx.run(incoming ? { remoteJid, incoming } : null, async () => {
      {
      const startedAt = Date.now();
      const parsed = parseUrlDownloadArgs(parsedCommand.command, parsedCommand.args);
      if (parsed.error) {
        await this.safeSendMessage(remoteJid, { text: parsed.error });
        this.appendCommandEvent({
          commandName: parsedCommand.command,
          status: "error",
          reason: parsed.error,
          remoteJid,
          actorId: userId
        });
        return true;
      }

      try {
        await this.sendPresence("composing", remoteJid);
        const result = await runLinkCommand(parsed, {
          downloader: this.urlDownloader,
          convenus: this.runtime?.convenus ?? null,
          prefix: this.runtime?.defaults?.commandPrefix ?? ".",
          notify: (text) => this.safeSendMessage(remoteJid, { text })
        });
        await this.sendPresence("paused", remoteJid);
        if (result.text) {
          await this.safeSendMessage(remoteJid, { text: result.text });
        }
        const outputs = result.outputs ?? [];
        for (const [i, item] of outputs.entries()) {
          // Playlist: cada faixa com o nome dela; o resumo vai no fim.
          const caption = result.captionPerItem ? item.label ?? null : i === 0 ? result.caption : null;
          await this.sendDownloadOutput(item, remoteJid, caption);
        }
        if (result.captionPerItem && result.caption) await this.safeSendMessage(remoteJid, { text: result.caption });
        if (result.extraText) await this.safeSendMessage(remoteJid, { text: result.extraText });

        const okEvent = {
          commandName: parsedCommand.command,
          status: "ok",
          targetSource: "url",
          inputType: "url",
          outputType: outputs[0]?.kind ?? "text",
          remoteJid,
          actorId: userId,
          elapsedMs: Date.now() - startedAt
        };
        this.audit(okEvent);
        this.appendCommandEvent(okEvent);
        return true;
      } catch (error) {
        await this.sendPresence("paused", remoteJid);
        if (isWaConnectionError(error)) return true;
        const failText = `❌ não consegui baixar: ${friendlyDownloadError(error)}`;
        await this.safeSendMessage(remoteJid, { text: failText });
        this.appendCommandEvent({
          commandName: parsedCommand.command,
          status: "error",
          reason: error.message,
          targetSource: "url",
          remoteJid,
          actorId: userId
        });
        return true;
      }
      }
    }));
  }

  async runUrlDownloadCommand({
    command,
    url,
    args = [],
    remoteJid,
    userId = null
  } = {}) {
    const parsedCommand = {
      command: String(command ?? "").toLowerCase(),
      args: [url, ...(args ?? [])].filter(Boolean)
    };
    return this.handleUrlCommand({ parsedCommand, remoteJid, userId });
  }

  async processCommand(parsedCommand, resolved, remoteJid, ctx = {}) {
    if (isImageCommand(parsedCommand.command)) {
      await this.runImageCommand(parsedCommand, remoteJid, ctx.userId ?? null, [resolved.media]);
      return true;
    }
    const stickerCommands = ["sticker", "fsticker", "csticker", "bsticker"];
    if (stickerCommands.includes(parsedCommand.command)) {
      const durationResolved = resolveStickerArgs(parsedCommand.args ?? []);
      if (durationResolved.error) {
        await this.safeSendMessage(remoteJid, { text: durationResolved.error });
        return true;
      }
      await this.sendPresence("composing", remoteJid);
      const mode =
        parsedCommand.command === "bsticker"
          ? borderMode("border", durationResolved.color)
          : parsedCommand.command === "fsticker"
          ? "contain"
          : parsedCommand.command === "csticker"
            ? "crop"
            : "stretch";
      let output;
      try {
        output = await this.mediaProcessor.toSticker(resolved.media, mode, stickerTimingOpts(durationResolved));
      } catch (error) {
        const msg = timingErrorText(error);
        if (!msg) throw error;
        await this.sendPresence("paused", remoteJid);
        await this.safeSendMessage(remoteJid, { text: msg });
        return true;
      }
      await this.sendPresence("paused", remoteJid);
      // ".sticker 5s" numa foto continua quieto (como sempre); corte/max/min avisam.
      if (output?.timingIgnored && hasStickerTimeOptions(durationResolved)) return { ...output, note: TIMING_ON_IMAGE_NOTE };
      if (durationResolved.clamped) return { ...output, note: `passou de ${STICKER_DURATION_MAX_MS / 1000}s, então cortei: ${describeStickerTiming(durationResolved)}` };
      return output;
    }

    if (SOUND_STICKER_MODES[parsedCommand.command]) {
      return this.makeSoundSticker(parsedCommand, resolved, remoteJid);
    }

    if (parsedCommand.command === "stickerinserir") {
      return this.startStickerInsert(resolved, remoteJid, { ...ctx, args: parsedCommand.args });
    }

    if (parsedCommand.command === "optimize") {
      if (resolved.media.type !== "sticker") {
        await this.safeSendMessage(remoteJid, {
          text: "O .optimize so funciona com figurinhas. Marque uma figurinha (reply ou anexo) e tente de novo."
        });
        return true;
      }
      await this.sendPresence("composing", remoteJid);
      const output = await this.mediaProcessor.optimizeSticker(resolved.media);
      await this.sendPresence("paused", remoteJid);
      if (output.alreadyOptimized) {
        const kb = Math.round((output.sizeBytes ?? 0) / 1024);
        await this.safeSendMessage(remoteJid, {
          text: `Nao deu pra comprimir mais esta figurinha (${kb} KiB).`
        });
        return true;
      }
      return output;
    }

    if (parsedCommand.command === "removebg") {
      const bgOpts = resolveRemoveBgOptions(parsedCommand.args);
      if (bgOpts.error) {
        await this.safeSendMessage(remoteJid, { text: bgOpts.error });
        return true;
      }
      return this.mediaProcessor.removeBackground(resolved.media, {
        background: bgOpts.background,
        model: bgOpts.model
      });
    }

    if (parsedCommand.command === "toimg") {
      if (resolved.media.soundAudioPath) return this.mediaProcessor.toVideoFromSoundSticker(resolved.media);
      return this.mediaProcessor.toMediaFromSticker(resolved.media);
    }

    if (parsedCommand.command === "convert") {
      return this.convertTarget(parsedCommand, resolved, remoteJid);
    }

    if (parsedCommand.command === "formatos") {
      await this.safeSendMessage(remoteJid, { text: await this.describeFormats(resolved.media) });
      return true;
    }

    if (parsedCommand.command === "transcrever") {
      await this.safeSendMessage(remoteJid, { text: await this.transcribeTarget(resolved.media, remoteJid) });
      return true;
    }

    if (parsedCommand.command === "ler") {
      await this.safeSendMessage(remoteJid, { text: await this.readImageTarget(resolved.media, remoteJid) });
      return true;
    }

    if (["cortar", "gif", "comprimir"].includes(parsedCommand.command)) {
      const r = await editMediaTarget(parsedCommand.command, parsedCommand.args, resolved.media, {
        runtime: this.runtime,
        outputDir: this.runtime.defaults.commandMediaDerivedPath,
        prefix: this.runtime?.defaults?.commandPrefix ?? ".",
        notify: (text) => this.safeSendMessage(remoteJid, { text })
      });
      if (r.text) {
        await this.safeSendMessage(remoteJid, { text: r.text });
        return true;
      }
      return { ...r.output, editCaption: r.caption };
    }

    throw new Error(`unsupported media command: ${parsedCommand.command}`);
  }

  /**
   * Figurinha com som. Args: tempo ("8s", "4s 9s", "max", "6s min") e/ou som:<message id> com o
   * áudio de outra mensagem (aí o tempo vale pro áudio).
   */
  async makeSoundSticker(parsedCommand, resolved, remoteJid) {
    const args = (parsedCommand.args ?? []).flatMap((a) => String(a ?? "").trim().split(/\s+/)).filter(Boolean);
    let audioPath = null;
    const audioArg = args.map((a) => String(a).match(AUDIO_ID_ARG_RE)).find(Boolean);
    if (audioArg) {
      const found = findMediaOnDisk(this.runtime.defaults.whatsappMediaPath, audioArg[1]);
      audioPath = found?.soundAudioPath ?? found?.path ?? null;
      if (!audioPath) {
        await this.safeSendMessage(remoteJid, { text: "não achei o áudio dessa mensagem 😕 manda ele de novo?" });
        return true;
      }
    }
    const durationResolved = resolveStickerArgs(args.filter((a) => !AUDIO_ID_ARG_RE.test(String(a))));
    if (durationResolved.error) {
      await this.safeSendMessage(remoteJid, { text: durationResolved.error });
      return true;
    }
    if (!audioPath && ["image", "sticker", "document"].includes(resolved.media.type) && !resolved.media.soundAudioPath) {
      const p = this.runtime?.defaults?.commandPrefix ?? ".";
      await this.safeSendMessage(remoteJid, {
        text: `imagem não tem som né 😅 pra pôr um áudio: responde ela com ${p}stickerinserir que eu peço o áudio`
      });
      return true;
    }
    await this.sendPresence("composing", remoteJid);
    let output;
    try {
      output = await this.mediaProcessor.toSoundSticker(resolved.media, borderMode(SOUND_STICKER_MODES[parsedCommand.command], durationResolved.color), {
        ...stickerTimingOpts(durationResolved),
        audioPath
      });
    } catch (error) {
      const msg = timingErrorText(error);
      if (!msg) throw error;
      await this.sendPresence("paused", remoteJid);
      await this.safeSendMessage(remoteJid, { text: msg });
      return true;
    }
    await this.sendPresence("paused", remoteJid);
    if (output?.timingIgnored && durationResolved.still) return { ...output, note: TIMING_ON_IMAGE_NOTE };
    if (durationResolved.clamped) return { ...output, note: `passou de ${STICKER_DURATION_MAX_MS / 1000}s, então cortei: ${describeStickerTiming(durationResolved)}` };
    return output;
  }

  /** .stickerinserir: guarda a figurinha e pede o áudio (reply na mensagem dela). */
  async startStickerInsert(resolved, remoteJid, ctx = {}) {
    if (!["sticker", "image", "video", "gif"].includes(resolved.media.type)) {
      await this.safeSendMessage(remoteJid, { text: "responde uma figurinha com .stickerinserir 🙏" });
      return true;
    }
    const durationResolved = resolveStickerArgs(ctx.args ?? []);
    if (durationResolved.error) {
      await this.safeSendMessage(remoteJid, { text: durationResolved.error });
      return true;
    }
    const timing = insertTiming(durationResolved);
    const chosen = Boolean(durationResolved.maxDurationMs != null || durationResolved.full || durationResolved.still);
    const sent = await this.safeSendMessage(remoteJid, {
      text:
        `manda o áudio agora *respondendo essa mensagem* 🎤 serve áudio, vídeo ou arquivo de som.\n` +
        `tempo: ${describeInsertTiming(timing)}` +
        (chosen
          ? ""
          : `\nquer outro? me manda aqui: *16s* (os 16 primeiros), *5s 12s* (um trecho), *max* (inteiro) ou *min* (figurinha parada)`)
    });
    this.pendingStickerInserts ??= new Map();
    this.pendingStickerInserts.set(remoteJid, {
      media: resolved.media,
      userId: ctx.userId ?? null,
      promptIds: [sent?.key?.id].filter(Boolean),
      timing,
      expiresAt: Date.now() + STICKER_INSERT_TTL_MS
    });
    return true;
  }

  /** Resposta em texto com tempo ("16s", "5s 12s", "max") pro .stickerinserir: confirma e segue esperando o áudio. */
  async updateStickerInsertTiming({ pending, incoming, remoteJid, text, quotedId }) {
    const toPrompt = Boolean(quotedId && pending.promptIds.includes(quotedId));
    // Número solto sem marcar a mensagem dela pode ser papo ("16"): só vale com unidade ou palavra.
    if (!toPrompt && /^\s*\d+(?:[.,]\d+)?\s*$/.test(text)) return false;
    const parsed = parseStickerTimingText(text);
    if (!parsed) return false;
    if (parsed.error) {
      await this.sendCommandReply(remoteJid, incoming, { text: `${parsed.error}\nmanda outro tempo ou já manda o áudio 🎤` });
      pending.expiresAt = Date.now() + STICKER_INSERT_TTL_MS;
      return true;
    }
    // Tempo do áudio e "min" (visual parado) são coisas separadas: mudar um mantém o outro.
    const timing = parsed.still
      ? { ...pending.timing, still: true, stillAtMs: parsed.stillAtMs ?? 0 }
      : {
          ...insertTiming(parsed),
          compression: pending.timing?.compression ?? null,
          still: Boolean(pending.timing?.still),
          stillAtMs: pending.timing?.stillAtMs ?? 0
        };
    pending.timing = timing;
    pending.expiresAt = Date.now() + STICKER_INSERT_TTL_MS;
    const sent = await this.sendCommandReply(remoteJid, incoming, {
      text: `beleza: ${describeInsertTiming(timing)} ✅\nagora manda o áudio *respondendo essa mensagem* 🎤 (ou manda outro tempo)`
    });
    if (sent?.key?.id) pending.promptIds.push(sent.key.id);
    return true;
  }

  /**
   * Chamado pra toda mensagem que chega: se for o áudio pedido pelo .stickerinserir, faz a figurinha
   * com som e retorna true (a mensagem não segue pro papo).
   */
  async tryHandleStickerInsertReply({ incoming, remoteJid, userId }) {
    const pending = this.pendingStickerInserts?.get(remoteJid);
    if (!pending) return false;
    if (Date.now() > pending.expiresAt) {
      this.pendingStickerInserts.delete(remoteJid);
      return false;
    }
    if (pending.userId && userId && pending.userId !== userId) return false;
    const root = incoming?.message ?? {};
    const inner =
      root.ephemeralMessage?.message ?? root.viewOnceMessage?.message ?? root.viewOnceMessageV2?.message ?? root;
    const doc = inner.documentMessage;
    const hasSound = inner.audioMessage || inner.videoMessage || /^(audio|video)\//i.test(String(doc?.mimetype ?? ""));
    // Pendências antigas (antes de guardar vários ids) tinham um só.
    pending.promptIds ??= [pending.promptId].filter(Boolean);
    pending.timing ??= insertTiming({ maxDurationMs: pending.maxDurationMs, compression: pending.compression });
    if (!hasSound) {
      const text = String(inner.conversation ?? inner.extendedTextMessage?.text ?? "").trim();
      if (!text) return false;
      const quotedId = inner.extendedTextMessage?.contextInfo?.stanzaId ?? null;
      // Respondendo outra mensagem: é outro assunto.
      if (quotedId && !pending.promptIds.includes(quotedId)) return false;
      return this.updateStickerInsertTiming({ pending, incoming, remoteJid, text, quotedId });
    }
    const ctxInfo = inner.audioMessage?.contextInfo ?? inner.videoMessage?.contextInfo ?? doc?.contextInfo ?? null;
    // Pediu reply na mensagem dela; reply em outra coisa não conta.
    if (pending.promptIds.length && ctxInfo?.stanzaId && !pending.promptIds.includes(ctxInfo.stanzaId)) return false;
    this.pendingStickerInserts.delete(remoteJid);
    return this.commandQueue.enqueue(remoteJid, () => this._cmdCtx.run({ remoteJid, incoming }, async () => {
      try {
        // Só a mídia da própria mensagem (sem cair no reply, que é o texto dela).
        const id = incoming?.key?.id;
        const type = inner.audioMessage ? "audio" : inner.videoMessage ? "video" : "document";
        const content = inner.audioMessage ?? inner.videoMessage ?? doc;
        const audioPath = await persistMedia({
          downloadContentFromMessage,
          content,
          type,
          id: `${id}-insert-${type}`,
          basePath: this.runtime.defaults.whatsappMediaPath,
          preferredExt: null,
          decryptMediaAs: type
        });
        if (!audioPath) throw new Error("não consegui baixar o áudio");
        await this.sendPresence("composing", remoteJid);
        const t = pending.timing ?? {};
        const output = await this.mediaProcessor.toSoundSticker(pending.media, "stretch", {
          audioPath,
          maxDurationMs: t.maxDurationMs,
          compression: t.compression ?? null,
          startMs: t.startMs ?? 0,
          full: Boolean(t.full),
          still: Boolean(t.still),
          stillAtMs: t.stillAtMs ?? 0
        });
        await this.sendPresence("paused", remoteJid);
        if (output.noAudio) {
          await this.sendWithActiveQuote(remoteJid, { text: "esse áudio veio mudo 😕 tenta outro" });
          return true;
        }
        await this.sendWithActiveQuote(remoteJid, {
          soundSticker: { sticker: readFileSync(output.path), audio: readFileSync(output.audioPath), seconds: output.seconds }
        });
        if (output.timingIgnored && t.still) await this.sendWithActiveQuote(remoteJid, { text: TIMING_ON_IMAGE_NOTE });
        this.appendCommandEvent({ commandName: "stickerinserir", status: "ok", remoteJid, actorId: userId });
      } catch (error) {
        if (!isWaConnectionError(error)) {
          const msg = timingErrorText(error);
          if (msg) {
            // Tempo não coube nesse áudio: volta a esperar (outro áudio ou outro tempo).
            this.pendingStickerInserts.set(remoteJid, { ...pending, expiresAt: Date.now() + STICKER_INSERT_TTL_MS });
            await this.sendWithActiveQuote(remoteJid, { text: `${msg}\nmanda outro áudio ou outro tempo 🎤` });
          } else {
            await this.sendWithActiveQuote(remoteJid, { text: `não deu pra pôr o som: ${error.message}` });
          }
        }
      }
      return true;
    }));
  }

  /** .convert <formato>: pelo Convenus (aceita muito mais formato); ffmpeg local de reserva. */
  async convertTarget(parsedCommand, resolved, remoteJid) {
    const raw = String(parsedCommand.args?.[0] ?? "").toLowerCase().replace(/^\./, "");
    const p = this.runtime?.defaults?.commandPrefix ?? ".";
    if (!raw) {
      const options = await this.convertOptions(resolved.media).catch(() => null);
      await this.safeSendMessage(remoteJid, {
        text: options?.length
          ? `pra qual formato? dá pra: ${options.join(", ")}\nex.: ${p}convert ${options[0]}`
          : `fala o formato, ex.: ${p}convert mp3 · ${p}convert png · ${p}convert pdf`
      });
      return true;
    }
    const format = raw === "jpeg" ? "jpg" : raw;
    await this.sendPresence("composing", remoteJid);
    await this.safeSendMessage(remoteJid, { text: `🔄 convertendo ${mediaLabel(resolved.media)} → *${format.toUpperCase()}*…` });
    const convenus = this.runtime?.convenus;
    let output = null;
    if (convenus?.isConfigured?.()) {
      try {
        const out = await convenus.convertFile(resolved.media.path, format, { name: resolved.media.fileName ?? null });
        output = fileOutput(out.path, `convertido.${format}`, { from: out.from, to: format });
      } catch (error) {
        if (!error?.unreachable && error?.status === 400) {
          await this.sendPresence("paused", remoteJid);
          await this.safeSendMessage(remoteJid, { text: `❌ ${error.message}` });
          return true;
        }
        console.warn(`${this.logPrefix} convert via Convenus falhou (${error?.message ?? error}); usando ffmpeg local`);
      }
    }
    if (!output) {
      const localFormat = normalizeConvertFormat(format);
      if (!localFormat) {
        await this.sendPresence("paused", remoteJid);
        await this.safeSendMessage(remoteJid, { text: `❌ não sei converter pra ${format} agora. Tenta mp4, mp3, gif, png, jpg ou webp.` });
        return true;
      }
      output = await convertMedia(resolved.media.path, localFormat, this.runtime.defaults.commandMediaDerivedPath, {
        sourceMediaType: resolved.media.type
      });
    }
    await this.sendPresence("paused", remoteJid);
    return output;
  }

  /** Lista de formatos possíveis pro arquivo (via Convenus). */
  async convertOptions(media) {
    const up = await this.runtime?.convenus?.upload?.(media.path, { name: media.fileName ?? null });
    return (up?.targets ?? []).map((t) => t.to).filter((t) => t !== "unpack");
  }

  async describeFormats(media) {
    const convenus = this.runtime?.convenus;
    if (!convenus?.isConfigured?.()) return "conversor indisponível agora 😕";
    try {
      const up = await convenus.upload(media.path, { name: media.fileName ?? null });
      const groups = new Map();
      for (const t of up.targets ?? []) {
        if (!groups.has(t.group)) groups.set(t.group, []);
        groups.get(t.group).push(t.to);
      }
      const p = this.runtime?.defaults?.commandPrefix ?? ".";
      const lines = [`🔄 *${up.desc || "arquivo"}* pode virar:`];
      for (const [group, list] of groups) lines.push(`• ${group}: ${list.join(", ")}`);
      const first = up.targets?.[0]?.to;
      if (first) lines.push("", `responde ele com ${p}convert <formato> (ex.: ${p}convert ${first})`);
      return lines.join("\n");
    } catch (error) {
      return `não consegui ler esse arquivo: ${error?.message ?? error}`;
    }
  }

  async transcribeTarget(media, remoteJid) {
    const transcriber = this.runtime?.audioTranscriber;
    if (!transcriber?.transcribe) return "transcrição indisponível agora 😕";
    if (!["audio", "video", "ptt", "voice", "gif"].includes(media.type) && !/^(audio|video)\//.test(media.mimetype ?? "")) {
      return "isso não é áudio nem vídeo 🤔 responde um áudio/vídeo com .transcrever";
    }
    await this.sendPresence("composing", remoteJid);
    try {
      const result = await transcriber.transcribe({ filePath: media.path, mimetype: media.mimetype ?? "audio/ogg" });
      if (!result?.text) return "🔇 não ouvi fala nenhuma nesse áudio";
      return `📝 *transcrição:*\n${result.text}`;
    } catch (error) {
      return `não consegui transcrever: ${error?.message ?? error}`;
    } finally {
      await this.sendPresence("paused", remoteJid);
    }
  }

  async readImageTarget(media, remoteJid) {
    if (!["image", "sticker"].includes(media.type)) return "isso não é imagem 🤔 responde uma foto ou figurinha com .ler";
    const vision = this.runtime?.primaryVisionAnalyzer;
    await this.sendPresence("composing", remoteJid);
    try {
      const prompt =
        "Descreva esta imagem em português do Brasil para uma pessoa com baixa visão: o que aparece, onde, cores e clima, em até 5 frases curtas. " +
        "Depois, se houver texto escrito na imagem, transcreva TODO o texto exatamente como está, numa seção 'Texto na imagem:'. Se não houver texto, não crie essa seção.";
      let text = null;
      if (vision?.client?.chat) {
        // Figurinha animada / webp: um quadro só basta pra ler.
        text = await vision.client.chat([{ role: "user", content: prompt }], { imagePaths: [media.path], detail: "high", maxTokens: 900 });
      } else if (vision?.analyze) {
        text = await vision.analyze({ filePath: media.path, mediaType: "image" });
      }
      text = String(text ?? "").trim();
      return text ? `👁️ *descrição:*\n${text}` : "não consegui enxergar essa imagem 😕";
    } catch (error) {
      return `não consegui ler a imagem: ${error?.message ?? error}`;
    } finally {
      await this.sendPresence("paused", remoteJid);
    }
  }

  /** .linkinfo: o que tem no link, sem baixar. */
  async describeLink(url) {
    return describeLink(this.runtime?.convenus, url, { prefix: this.runtime?.defaults?.commandPrefix ?? "." });
  }

  /**
   * Envio de download: uma mensagem só (antes ia prévia + documento duplicado). Vídeo até 60 MB
   * vai como vídeo; maior, áudio e legenda vão como documento (com nome e legenda da mensagem).
   */
  async sendDownloadOutput(output, remoteJid, caption = null) {
    if (!output?.path || !existsSync(output.path)) return;
    const buffer = readFileSync(output.path);
    const size = buffer.length;
    const withCaption = (payload) => (caption ? { ...payload, caption } : payload);
    if (output.kind === "gif") {
      // O zap não mostra .gif: vira MP4 em loop (gifPlayback). Se não der, vai o .gif como arquivo.
      try {
        const mp4 = await convertMedia(output.path, "mp4", this.runtime?.defaults?.commandMediaDerivedPath ?? "./data/media/derived", { sourceMediaType: "gif" });
        await this.safeSendMessage(remoteJid, withCaption(buildWaGifPlaybackPayload(readFileSync(mp4.path), { mimetype: "video/mp4", seconds: mp4.seconds })));
        return;
      } catch (error) {
        console.warn(`${this.logPrefix} gif → mp4 falhou (${error?.message ?? error}); mandando o .gif`);
      }
      await this.safeSendMessage(remoteJid, withCaption(buildWaDocumentPayload(buffer, { mimetype: "image/gif", fileName: output.fileName ?? "teto.gif" })));
      return;
    }
    if (output.kind === "image") {
      await this.safeSendMessage(remoteJid, withCaption({ image: buffer, mimetype: output.mimetype }));
      return;
    }
    if (output.kind === "video" && size <= 60 * 1024 * 1024) {
      await this.safeSendMessage(remoteJid, withCaption({ video: buffer, mimetype: "video/mp4", fileName: output.fileName }));
      return;
    }
    await this.safeSendMessage(remoteJid, withCaption(buildWaDocumentPayload(buffer, output)));
  }

  async sendOutput(parsedCommand, output, remoteJid) {
    const outBuffer = output.path ? readFileSync(output.path) : null;

    if (parsedCommand.command === "removebg") {
      await this.safeSendMessage(
        remoteJid,
        buildWaDocumentPayload(outBuffer, {
          mimetype: output.mimetype ?? "image/png",
          fileName: output.fileName ?? "sem-fundo.png"
        })
      );
      return;
    }

    if (output.kind === "soundSticker") {
      await this.safeSendMessage(remoteJid, {
        soundSticker: { sticker: outBuffer, audio: readFileSync(output.audioPath), seconds: output.seconds }
      });
      if (output.note) await this.safeSendMessage(remoteJid, { text: output.note });
      return;
    }

    if (output.noAudio && SOUND_STICKER_MODES[parsedCommand.command]) {
      await this.safeSendMessage(remoteJid, { sticker: outBuffer });
      await this.safeSendMessage(remoteJid, { text: "esse aí não tem áudio 🤔 fiz sem som. pra pôr um som: .stickerinserir respondendo a figurinha" });
      return;
    }

    if (parsedCommand.command === "toimg" && (output.withSound || output.plainVideo)) {
      await this.safeSendMessage(remoteJid, { video: outBuffer, mimetype: "video/mp4" });
      return;
    }

    if (parsedCommand.command === "toimg") {
      await this.sendToImgOutput(output, outBuffer, remoteJid);
      return;
    }

    if (output.editCaption !== undefined) {
      await this.sendDownloadOutput(output, remoteJid, output.editCaption);
      return;
    }

    if (parsedCommand.command === "convert" && !output.gifPlayback) {
      const ext = (output.fileName ?? output.path ?? "").split(".").pop().toUpperCase();
      const size = output.path && existsSync(output.path) ? ` · ${fmtSize(readFileSync(output.path).length)}` : "";
      await this.sendDownloadOutput(output, remoteJid, `✅ convertido${output.from ? ` de ${output.from}` : ""} pra *${ext}*${size}`);
      return;
    }

    if (PREVIEW_OUTPUT_COMMANDS.has(parsedCommand.command)) {
      await this.sendMediaOutput(output, remoteJid);
      return;
    }

    await this.safeSendMessage(remoteJid, { sticker: outBuffer });
    if (output.note) await this.safeSendMessage(remoteJid, { text: output.note });

    if (
      parsedCommand.command === "optimize" &&
      output.previousSizeBytes &&
      output.sizeBytes &&
      output.sizeBytes < output.previousSizeBytes
    ) {
      const beforeKb = Math.round(output.previousSizeBytes / 1024);
      const afterKb = Math.round(output.sizeBytes / 1024);
      await this.safeSendMessage(remoteJid, {
        text: `Figurinha otimizada: ${beforeKb} KiB -> ${afterKb} KiB. Pode mandar .optimize de novo pra comprimir mais.`
      });
    }
  }

  async sendMediaOutput(output, remoteJid) {
    if (!output?.path || !existsSync(output.path)) return;
    const outBuffer = readFileSync(output.path);
    const payload = buildWaMediaPayload(outBuffer, output);
    await this.safeSendMessage(remoteJid, payload);
    await this.safeSendMessage(remoteJid, buildWaDocumentPayload(outBuffer, output));
  }

  async runAgentMediaCommand({
    command,
    messageId = null,
    args = [],
    media,
    remoteJid,
    userId = null,
    targetSource = "agent",
    onOutput = null
  } = {}) {
    const cmd = String(command ?? "").toLowerCase();
    const mid = String(messageId ?? "").trim();
    const dedupeKey = `${remoteJid}:${cmd}:${mid}`;
    if (mid && this.agentMediaInFlight.has(dedupeKey)) {
      return this.agentMediaInFlight.get(dedupeKey);
    }

    const run = this._runAgentMediaCommandOnce({
      command: cmd,
      messageId: mid,
      args,
      media,
      remoteJid,
      userId,
      targetSource,
      onOutput
    });
    if (mid) {
      this.agentMediaInFlight.set(dedupeKey, run);
      run.finally(() => this.agentMediaInFlight.delete(dedupeKey));
    }
    return run;
  }

  async _runAgentMediaCommandOnce({
    command: cmd,
    messageId = null,
    args = [],
    media,
    remoteJid,
    userId = null,
    targetSource = "agent",
    onOutput = null
  } = {}) {
    if (!media?.path) {
      await this.safeSendMessage(remoteJid, {
        text: "Nao achei midia com esse message id. Use o message id (hex 3EB...) da mensagem com imagem, video, GIF ou figurinha no historico."
      });
      return false;
    }
    if (cmd === "toimg" && media.type !== "sticker") {
      await this.safeSendMessage(remoteJid, {
        text: "toimage so funciona com figurinhas — passe o message id de uma sticker."
      });
      return false;
    }

    const parsedCommand = { command: cmd, args: args ?? [] };

    return this.commandQueue.enqueue(remoteJid, () => this._cmdCtx.run(null, async () => {
      const startedAt = Date.now();
      const resolved = { media, source: targetSource };
      try {
        if (cmd === "toimg") {
          await this.sendPresence("composing", remoteJid);
          await this.safeSendMessage(remoteJid, { text: "Convertendo figurinha..." });
        } else if (["sticker", "fsticker", "csticker", "bsticker"].includes(cmd)) {
          await this.sendPresence("composing", remoteJid);
          await this.safeSendMessage(remoteJid, {
            text: "Gerando figurinha... pode demorar um pouco em GIF/video."
          });
        } else if (cmd === "removebg") {
          const bgOptsEarly = resolveRemoveBgOptions(parsedCommand.args);
          if (!bgOptsEarly.error) {
            const potencyKey = bgOptsEarly.model ?? this.runtime.defaults.removeBgModel ?? "small";
            const potencyLabel = REMOVE_BG_MODEL_LABELS[potencyKey] ?? potencyKey;
            const animTarget = await isAnimatedRemoveBgTarget(resolved.media);
            const statusText = animTarget
              ? "Removendo fundo animado (modelo local - nao gasta creditos remove.bg)... pode demorar bastante."
              : `Removendo fundo (${potencyLabel})...`;
            await this.sendPresence("composing", remoteJid);
            await this.safeSendMessage(remoteJid, { text: statusText });
            await this.sendPresence("paused", remoteJid);
          }
        }
        // convert/formatos/transcrever/ler mandam a própria confirmação dentro de processCommand.

        const output = await this.processCommand(parsedCommand, resolved, remoteJid, { userId });
        if (output === true) return true;

        const skipToimgPlayback =
          cmd === "toimg" && output.kind === "video" && output.toimgPlaybackSkipped === true;
        if (!output?.path && !skipToimgPlayback) throw new Error("processing failed");

        await this.sendOutput(parsedCommand, output, remoteJid);
        try { onOutput?.(output); } catch { /* encadeamento é opcional */ }

        const okEvent = {
          commandName: cmd,
          status: "ok",
          targetSource,
          inputType: media.type,
          outputType: output.kind,
          remoteJid,
          actorId: userId,
          messageId,
          elapsedMs: Date.now() - startedAt
        };
        this.audit(okEvent);
        this.appendCommandEvent(okEvent);
        return true;
      } catch (error) {
        await this.sendPresence("paused", remoteJid);
        if (isWaConnectionError(error)) {
          console.warn(`${this.logPrefix} ${cmd} interrompido - conexao caiu (${remoteJid})`);
          return true;
        }
        const failText =
          cmd === "removebg"
            ? resolved.media?.type === "sticker"
              ? "Nao consegui remover o fundo dessa figurinha. Estatica: removebg forte. Animada e instavel - tenta uma figurinha estatica."
              : "Nao consegui remover o fundo desta midia. Imagem/figurinha estatica: removebg forte. GIF/video animado costuma falhar no modelo local."
            : error?.code === "ENOENT" || /ENOENT|no such file/i.test(String(error?.message ?? ""))
              ? "eita, o arquivo dessa mídia sumiu daqui no meio do caminho 😔 manda ela de novo que eu refaço?"
              : `não rolou o .${cmd} 😔 (${String(error?.message ?? "erro").slice(0, 120)})`;
        await this.safeSendMessage(remoteJid, { text: failText });
        this.appendCommandEvent({
          commandName: cmd,
          status: "error",
          reason: error.message,
          targetSource,
          inputType: media?.type ?? null,
          remoteJid,
          actorId: userId,
          messageId
        });
        return false;
      }
    }));
  }

  /** @deprecated use runAgentMediaCommand */
  async runToImageFromMedia(opts = {}) {
    return this.runAgentMediaCommand({ ...opts, command: "toimg" });
  }

  async sendToImgOutput(output, outBuffer, remoteJid) {
    if (output.kind === "video") {
      const gifPath = output.toimgGifPath;
      const gifBuffer = gifPath && existsSync(gifPath) ? readFileSync(gifPath) : null;
      const gifDocMeta = {
        mimetype: "image/gif",
        fileName: "sticker-convertido.gif"
      };

      if (outBuffer) {
        const playbackMime = output.toimgPlaybackMime ?? "video/mp4";
        await this.safeSendMessage(
          remoteJid,
          buildWaGifPlaybackPayload(outBuffer, {
            mimetype: playbackMime,
            seconds: output.toimgPlaybackSeconds
          })
        );
        if (gifBuffer) {
          await this.safeSendMessage(remoteJid, buildWaDocumentPayload(gifBuffer, gifDocMeta));
        }
        return;
      }

      if (gifBuffer) {
        await this.safeSendMessage(
          remoteJid,
          buildWaGifPlaybackPayload(gifBuffer, { mimetype: "image/gif" })
        );
        await this.safeSendMessage(remoteJid, buildWaDocumentPayload(gifBuffer, gifDocMeta));
      }
      return;
    }

    await this.safeSendMessage(remoteJid, { image: outBuffer });
    await this.safeSendMessage(
      remoteJid,
      buildWaDocumentPayload(outBuffer, {
        mimetype: "image/png",
        fileName: "sticker-convertido.png"
      })
    );
  }

  /** .gerar/.gerarhd/.editar/.editarhd: econômico roda na hora; modo bom manda a estimativa e espera o "sim". */
  async runImageCommand(parsedCommand, remoteJid, userId, images = []) {
    const service = this.runtime?.imageGenerationService;
    await this.sendPresence("composing", remoteJid);
    const r = await startImageCommand(parsedCommand.command, parsedCommand.args ?? [], {
      service,
      isOwner: isOwnerContact(this.runtime, remoteJid, userId),
      images,
      pendingKey: pendingImageKey({ platform: "whatsapp", chatId: remoteJid, userId }),
      userId,
      prefix: this.runtime?.defaults?.commandPrefix ?? ".",
      notify: (text) => this.safeSendMessage(remoteJid, { text })
    });
    await this.sendPresence("paused", remoteJid);
    await this.sendImageResult(remoteJid, r);
    this.appendCommandEvent({ commandName: parsedCommand.command, status: r.result ? "ok" : r.pending ? "pending" : "info", remoteJid, actorId: userId });
    return true;
  }

  /** Pedido do modo bom confirmado ("sim"). */
  async runConfirmedImagePlan(plan, remoteJid, userId) {
    await this.sendPresence("composing", remoteJid);
    const r = await runConfirmedImage(plan, {
      service: this.runtime?.imageGenerationService,
      userId,
      notify: (text) => this.safeSendMessage(remoteJid, { text })
    });
    await this.sendPresence("paused", remoteJid);
    await this.sendImageResult(remoteJid, r);
    this.appendCommandEvent({ commandName: plan.edit ? "editarhd" : "gerarhd", status: r.result ? "ok" : "error", remoteJid, actorId: userId, usd: r.result?.usd ?? null });
    return true;
  }

  async sendImageResult(remoteJid, r) {
    if (r?.result?.buffer) await this.safeSendMessage(remoteJid, { image: r.result.buffer, caption: r.caption ?? "✅ prontinho" });
    else if (r?.text) await this.safeSendMessage(remoteJid, { text: r.text });
  }

  async handleGenerateImage({ parsedCommand, remoteJid, userId, incoming = null }) {
    return this.runImageCommand(parsedCommand, remoteJid, userId, []);
  }
}
