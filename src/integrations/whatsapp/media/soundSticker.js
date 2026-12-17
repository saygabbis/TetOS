/**
 * Figurinha com som (WhatsApp, nov/2026).
 *
 * O WhatsApp manda a figurinha animada (WebP) com um áudio Ogg/Opus anexado num campo que o
 * Baileys ainda não conhece:
 *   Message.audioStickerMessage (134, FutureProofMessage) → .message (1, Message)
 *     → .stickerMessage (26) → StickerMessage.audioMessage (26, AudioMessage)
 *
 * Envio: a mensagem normal leva a figurinha (quem não tem o recurso vê ela sem som) e, na hora de
 * codificar, a gente acrescenta os bytes do campo 134. Recebimento: ao decodificar, se vier o
 * campo 134, a figurinha vira `stickerMessage` e o áudio fica em `stickerMessage.soundAudio`.
 * Formato descoberto por engenharia reversa (bots da comunidade): pode quebrar se o zap mudar.
 *
 * O som é sempre o da MENSAGEM, nunca o do vídeo: várias figurinhas usam a mesma animação (mesmo
 * arquivo, mesmo hash) com sons diferentes. Ver `resolveStickerSound`.
 */
import { createCipheriv, createHmac } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  generateWAMessageFromContent,
  getMediaKeys,
  normalizeMessageContent,
  prepareWAMessageMedia,
  proto
} from "baileys";

const SOUND_BYTES = Symbol.for("tetos.soundStickerBytes");
const FIELD_AUDIO_STICKER = 134;
const FIELD_STICKER = 26;
const FIELD_STICKER_AUDIO = 26;

// ---------- protobuf cru ----------

function encodeVarint(n) {
  const out = [];
  let v = n >>> 0;
  while (v > 127) {
    out.push((v & 127) | 128);
    v >>>= 7;
  }
  out.push(v);
  return Buffer.from(out);
}

function lengthField(field, bytes) {
  const b = Buffer.from(bytes);
  return Buffer.concat([encodeVarint((field << 3) | 2), encodeVarint(b.length), b]);
}

function readVarint(buf, pos) {
  let result = 0;
  let shift = 0;
  let b;
  do {
    if (pos >= buf.length) throw new Error("varint truncado");
    b = buf[pos++];
    if (shift < 28) result |= (b & 127) << shift;
    else result += (b & 127) * 2 ** shift;
    shift += 7;
  } while (b & 128);
  return { value: result, pos };
}

/** Bytes do primeiro campo `field` (tipo length-delimited) num buffer protobuf, ou null. */
export function findLengthField(buf, field) {
  let pos = 0;
  try {
    while (pos < buf.length) {
      const tag = readVarint(buf, pos);
      pos = tag.pos;
      const f = Math.floor(tag.value / 8);
      const wt = tag.value & 7;
      if (wt === 0) pos = readVarint(buf, pos).pos;
      else if (wt === 1) pos += 8;
      else if (wt === 5) pos += 4;
      else if (wt === 2) {
        const len = readVarint(buf, pos);
        const start = len.pos;
        const end = start + len.value;
        if (end > buf.length) return null;
        if (f === field) return buf.subarray(start, end);
        pos = end;
      } else return null;
    }
  } catch {
    return null;
  }
  return null;
}

// ---------- codificar / decodificar ----------

let installed = false;

/** Ensina o proto do Baileys a mandar e entender figurinha com som. Idempotente. */
export function installSoundStickerProto(P = proto) {
  if (installed || !P?.Message) return;
  installed = true;
  const Message = P.Message;
  const origEncode = Message.encode;
  const origDecode = Message.decode;

  Message.encode = function encodeWithSound(message, writer) {
    const w = origEncode.call(this, message, writer);
    const extra = message?.[SOUND_BYTES];
    if (extra) w.uint32(((FIELD_AUDIO_STICKER << 3) | 2) >>> 0).bytes(extra);
    return w;
  };

  Message.decode = function decodeWithSound(reader, length) {
    let slice = null;
    try {
      if (reader instanceof Uint8Array) slice = reader;
      else if (reader?.buf && typeof reader.pos === "number") {
        const end = length === undefined ? reader.len : reader.pos + length;
        slice = reader.buf.subarray(reader.pos, end);
      }
    } catch {
      slice = null;
    }
    const decoded = origDecode.call(this, reader, length);
    if (slice) {
      try {
        attachSoundSticker(decoded, slice, P, origDecode);
      } catch {
        /* figurinha com som é bônus: nunca quebra a leitura */
      }
    }
    return decoded;
  };
}

function attachSoundSticker(decoded, raw, P, origDecode) {
  const future = findLengthField(raw, FIELD_AUDIO_STICKER);
  if (!future) return;
  const innerMsg = findLengthField(future, 1);
  if (!innerMsg) return;
  const stickerBytes = findLengthField(innerMsg, FIELD_STICKER);
  if (!stickerBytes) return;
  const sticker = P.Message.StickerMessage.decode(stickerBytes);
  const audioBytes = findLengthField(stickerBytes, FIELD_STICKER_AUDIO);
  const audio = audioBytes ? P.Message.AudioMessage.decode(audioBytes) : null;
  if (!decoded.stickerMessage) decoded.stickerMessage = sticker;
  if (audio) decoded.stickerMessage.soundAudio = audio;
  // Diagnóstico: até 12/2026 nenhum som de figurinha recebida tinha sido salvo. Isso mostra se o
  // campo chega e se o áudio vem dentro dele.
  console.log(`[figurinha-som] recebida com campo 134 — áudio ${audio ? "encontrado" : "NÃO encontrado"}`);
}

/** AudioMessage do som de uma figurinha (null se ela não tem som). */
export function soundAudioOf(stickerMessage) {
  return stickerMessage?.soundAudio ?? null;
}

/** Onde fica o som de uma figurinha salva: `<arquivo-da-figurinha>-soundaudio.ogg`. */
export function soundPathForSticker(stickerPath) {
  return stickerPath ? `${String(stickerPath).replace(/\.[a-z0-9]+$/i, "")}-soundaudio.ogg` : null;
}

// Som das figurinhas pelo id da mensagem: as que ELA mandou e as que ela RECEBEU (de qualquer
// pessoa, em qualquer chat). Quando alguém responde .toimg numa figurinha com som, a citação não
// traz o áudio: acha por aqui. Antes era pelo hash do arquivo da figurinha, e duas figurinhas com o
// mesmo vídeo e sons diferentes davam o mesmo som. (A pasta antiga, data/media/sound-by-sha, não é
// mais lida.) A pasta fica dentro de data/media, então a limpeza da mídia também cuida dela.
function soundByMessageDir() {
  return process.env.TETOS_SOUND_BY_MSG_DIR ?? "./data/media/sound-by-msg";
}

/** Id de mensagem do zap seguro pra virar nome de arquivo (3EB0…, AC…), ou null. */
function fileSafeMessageId(messageId) {
  const id = String(messageId ?? "").trim();
  return /^[A-Za-z0-9_-]{4,128}$/.test(id) ? id : null;
}

export function soundPathForMessageId(messageId) {
  const id = fileSafeMessageId(messageId);
  return id ? join(soundByMessageDir(), `${id}.ogg`) : null;
}

/** Guarda o som de uma figurinha que ela mandou, pelo id da mensagem. Nunca lança. */
export function rememberSoundForMessage(messageId, audio) {
  try {
    const path = soundPathForMessageId(messageId);
    if (!path || !Buffer.isBuffer(audio) || !audio.length) return null;
    mkdirSync(soundByMessageDir(), { recursive: true });
    writeFileSync(path, audio);
    return path;
  } catch {
    return null; // bônus: nunca quebra o envio
  }
}

/** Som da figurinha dessa mensagem (pelo id), ou null. */
export function soundForMessageId(messageId) {
  const path = soundPathForMessageId(messageId);
  return path && existsSync(path) ? path : null;
}

// Downloads em andamento (caminho → promessa): quem responde .toimg logo depois que a figurinha
// chega não pode perder a corrida pro download do som.
const pendingSoundDownloads = new Map();
const PENDING_SOUND_WAIT_MS = 20_000;

/**
 * Guarda o som de uma figurinha RECEBIDA, pelo id da mensagem, assim que ela chega. Tem que ser na
 * chegada: a citação de quem responde não traz o áudio, e a mensagem original só ia pro cache em
 * memória depois da visão (segundos depois), sumia ao reiniciar e, no grupo sem menção, nem ia.
 * Retorna o caminho do .ogg ou null (sem som / falhou). Nunca lança.
 */
export function saveReceivedStickerSound({ messageId, stickerMessage, downloadContentFromMessage } = {}) {
  const audio = soundAudioOf(stickerMessage);
  const path = soundPathForMessageId(messageId);
  if (!audio || !path || typeof downloadContentFromMessage !== "function") return Promise.resolve(null);
  if (existsSync(path)) return Promise.resolve(path);
  const running = pendingSoundDownloads.get(path);
  if (running) return running;
  const job = (async () => {
    const stream = await downloadContentFromMessage(audio, "audio");
    const chunks = [];
    for await (const c of stream) chunks.push(c);
    return rememberSoundForMessage(messageId, Buffer.concat(chunks));
  })()
    .catch(() => null)
    .finally(() => pendingSoundDownloads.delete(path));
  pendingSoundDownloads.set(path, job);
  return job;
}

/** Espera o som dessa mensagem se ele ainda está baixando (figurinha acabou de chegar), ou null. */
async function waitPendingSound(messageId) {
  const path = soundPathForMessageId(messageId);
  const running = path ? pendingSoundDownloads.get(path) : null;
  if (!running) return null;
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), PENDING_SOUND_WAIT_MS);
  });
  try {
    return await Promise.race([running, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Som já baixado dessa figurinha (ou null). */
export function existingStickerSound(stickerPath) {
  const p = soundPathForSticker(stickerPath);
  return p && existsSync(p) ? p : null;
}

/** `stickerMessage` de uma mensagem do zap (tira ephemeral/viewOnce…), ou null. */
export function stickerMessageOf(message) {
  if (!message) return null;
  try {
    return normalizeMessageContent(message)?.stickerMessage ?? message.stickerMessage ?? null;
  } catch {
    return message.stickerMessage ?? null;
  }
}

/**
 * Baixa o som de uma figurinha recebida pra junto do arquivo dela (reaproveita se já existe).
 * Retorna o caminho ou null (figurinha sem som).
 */
export async function persistStickerSound({ stickerMessage, stickerPath, downloadContentFromMessage }) {
  const audio = soundAudioOf(stickerMessage);
  if (!audio || !stickerPath || typeof downloadContentFromMessage !== "function") return null;
  const path = soundPathForSticker(stickerPath);
  if (existsSync(path)) return path;
  const stream = await downloadContentFromMessage(audio, "audio");
  const chunks = [];
  for await (const c of stream) chunks.push(c);
  const buf = Buffer.concat(chunks);
  if (!buf.length) return null;
  writeFileSync(path, buf);
  return path;
}

/**
 * Som de UMA figurinha: sempre o da própria mensagem, nunca o de outra só porque o vídeo é igual
 * (mesma animação com sons diferentes tem o mesmo arquivo e o mesmo hash). Ordem:
 *   1. o som já salvo ao lado desse arquivo (cada mensagem guarda a figurinha num arquivo próprio);
 *   2. o som guardado com o id dessa mensagem: o que ela mandou ou o que chegou com a figurinha
 *      (`saveReceivedStickerSound`; se ainda está baixando, espera). A citação não traz o áudio;
 *   3. o áudio que veio junto da figurinha: o da citação ou, se ela veio sem, o da mensagem
 *      original (`storedMessage`, do cache do zap). Baixa e guarda ao lado do arquivo.
 * Retorna o caminho do .ogg ou null (sem som). Nunca lança.
 */
export async function resolveStickerSound({
  stickerPath,
  messageId = null,
  stickerMessage = null,
  storedMessage = null,
  downloadContentFromMessage = null
} = {}) {
  if (!stickerPath) return null;
  const own = existingStickerSound(stickerPath) ?? soundForMessageId(messageId) ?? (await waitPendingSound(messageId));
  if (own) return own;
  const withAudio = [stickerMessage, stickerMessageOf(storedMessage)].find((m) => soundAudioOf(m));
  if (!withAudio) return null;
  return persistStickerSound({ stickerMessage: withAudio, stickerPath, downloadContentFromMessage }).catch(() => null);
}

// ---------- envio ----------

/** Sidecar de streaming do áudio (HMAC de 10 bytes por bloco de 64 KiB do arquivo cifrado). */
async function buildStreamingSidecar(plain, mediaKey) {
  const { iv, cipherKey, macKey } = await getMediaKeys(mediaKey, "audio");
  const aes = createCipheriv("aes-256-cbc", cipherKey, iv);
  const cipher = Buffer.concat([aes.update(plain), aes.final()]);
  const mac = createHmac("sha256", macKey).update(iv).update(cipher).digest().subarray(0, 10);
  const enc = Buffer.concat([cipher, mac]);
  const CHUNK = 65536;
  const parts = [];
  for (let i = 0; i < enc.length; i += CHUNK) {
    const prev = i === 0 ? iv : enc.subarray(i - 16, i);
    const block = enc.subarray(i, i + CHUNK + 16);
    parts.push(createHmac("sha256", macKey).update(prev).update(block).digest().subarray(0, 10));
  }
  return Buffer.concat(parts);
}

/**
 * Manda figurinha com som. `payload` = { soundSticker: { sticker: Buffer, audio: Buffer, seconds },
 * contextInfo?, quoted? }. Se o zap recusar o áudio, cai pra figurinha normal.
 */
export async function sendSoundSticker(socket, jid, payload, { onSent } = {}) {
  installSoundStickerProto();
  const { sticker, audio, seconds } = payload.soundSticker ?? {};
  if (!Buffer.isBuffer(sticker) || !Buffer.isBuffer(audio)) throw new Error("soundSticker sem sticker/audio");
  const opts = { upload: socket.waUploadToServer, mediaUploadTimeoutMs: 60_000 };

  const visual = await prepareWAMessageMedia({ sticker, isAnimated: true }, opts);
  const audioMedia = await prepareWAMessageMedia(
    { audio, mimetype: "audio/ogg; codecs=opus", seconds: Math.max(1, Math.ceil(Number(seconds) || 1)) },
    opts
  );
  const stickerMsg = visual.stickerMessage;
  stickerMsg.isAnimated = true;
  stickerMsg.width = 512;
  stickerMsg.height = 512;
  if (payload.contextInfo) stickerMsg.contextInfo = payload.contextInfo;
  const audioMsg = audioMedia.audioMessage;
  try {
    audioMsg.streamingSidecar = await buildStreamingSidecar(audio, audioMsg.mediaKey);
  } catch {
    /* sem sidecar ainda toca */
  }

  const userJid = socket.user?.id;
  const full = generateWAMessageFromContent(jid, { stickerMessage: stickerMsg }, { userJid, quoted: payload.quoted });
  const stickerBytes = Buffer.concat([
    proto.Message.StickerMessage.encode(full.message.stickerMessage).finish(),
    lengthField(FIELD_STICKER_AUDIO, proto.Message.AudioMessage.encode(audioMsg).finish())
  ]);
  full.message[SOUND_BYTES] = lengthField(1, lengthField(FIELD_STICKER, stickerBytes));

  await socket.relayMessage(jid, full.message, { messageId: full.key.id });
  rememberSoundForMessage(full.key.id, audio);
  if (typeof onSent === "function") onSent(full);
  return full;
}

/** Envolve socket.sendMessage pra aceitar `{ soundSticker }` em qualquer lugar do código. */
export function wrapSocketForSoundStickers(socket, { onSent } = {}) {
  installSoundStickerProto();
  const orig = socket.sendMessage.bind(socket);
  socket.sendMessage = async (jid, content, options = {}) => {
    if (content?.soundSticker) {
      try {
        return await sendSoundSticker(socket, jid, { ...content, quoted: options?.quoted ?? content.quoted }, { onSent });
      } catch (error) {
        console.warn(`[wa] figurinha com som falhou (${error.message}); mandando sem som`);
        const { soundSticker, quoted: _q, ...rest } = content;
        return orig(jid, { ...rest, sticker: soundSticker.sticker }, options);
      }
    }
    return orig(jid, content, options);
  };
  return socket;
}
