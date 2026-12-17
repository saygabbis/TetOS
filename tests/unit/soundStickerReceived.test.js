/**
 * .toimg respondendo uma figurinha com som que OUTRA pessoa mandou: o vídeo tem que sair com o som.
 *
 * Antes o som de figurinha recebida não era guardado. A citação de quem responde não traz o áudio, e
 * a mensagem original só ia pro cache em memória depois da visão (uns 8 s). Quem respondia logo
 * (ou num grupo sem mencionar a Teto, ou depois de reiniciar) recebia o vídeo mudo (17/12/2026).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import ffmpegInstaller from "@ffmpeg-installer/ffmpeg";
import sharp from "sharp";

// O download do zap é falso: a figurinha é sempre o mesmo vídeo e o áudio depende da mensagem.
let currentDownload = null;
vi.mock("baileys", async (importOriginal) => {
  const real = await importOriginal();
  return { ...real, downloadContentFromMessage: (...args) => currentDownload(...args) };
});

const { registerMessageHandler } = await import("../../src/integrations/whatsapp/inbound/messageHandler.js");
const { resolveStickerSound, saveReceivedStickerSound, soundPathForMessageId } = await import(
  "../../src/integrations/whatsapp/media/soundSticker.js"
);
const { probeMedia } = await import("../../src/core/media/soundStickerMedia.js");

sharp.cache(false);

const GROUP = "120363000000000001@g.us";
const DM = "5511922222222@s.whatsapp.net";
let dir;
let mediaDir;
let outDir;
let video;
let audio1;
let audio2;

function ffmpeg(args) {
  return spawnSync(ffmpegInstaller.path, ["-y", "-hide_banner", "-loglevel", "error", ...args], { maxBuffer: 64 * 1024 * 1024 });
}

function opusTone(hz, seconds) {
  const out = join(dir, `tom-${hz}.ogg`);
  const r = ffmpeg(["-f", "lavfi", "-i", `sine=f=${hz}:d=${seconds}`, "-ac", "1", "-ar", "48000", "-c:a", "libopus", "-b:a", "32k", "-f", "ogg", out]);
  if (r.status !== 0) throw new Error(`ffmpeg falhou: ${r.stderr}`);
  return readFileSync(out);
}

function toneHz(path) {
  const r = spawnSync(ffmpegInstaller.path, ["-v", "error", "-i", path, "-map", "0:a:0", "-ac", "1", "-ar", "16000", "-f", "s16le", "-"], {
    maxBuffer: 64 * 1024 * 1024
  });
  const pcm = r.stdout;
  const n = Math.floor(pcm.length / 2);
  let sign = 0;
  let flips = 0;
  let first = -1;
  let last = -1;
  for (let i = 0; i < n; i += 1) {
    const s = pcm.readInt16LE(i * 2);
    const now = s > 500 ? 1 : s < -500 ? -1 : 0;
    if (!now || now === sign) continue;
    if (sign) {
      flips += 1;
      last = i;
    } else {
      first = i;
    }
    sign = now;
  }
  return last > first ? flips / 2 / ((last - first) / 16000) : 0;
}

/** Download falso; `audioDelayMs` deixa o áudio lento (a corrida do .toimg logo depois). */
function fakeDownload(audioByUrl, { audioDelayMs = 0 } = {}) {
  return async (content, type) => {
    if (type === "audio" && audioDelayMs) await new Promise((r) => setTimeout(r, audioDelayMs));
    const buf = type === "audio" ? audioByUrl[content?.url] : video;
    if (!buf) throw new Error(`sem mídia (${type} ${content?.url})`);
    return (async function* stream() {
      yield buf;
    })();
  };
}

function stickerWithSound(audioUrl) {
  return {
    mimetype: "image/webp",
    isAnimated: true,
    url: "https://mmg.whatsapp.net/mesmo-video",
    soundAudio: { url: audioUrl, mimetype: "audio/ogg; codecs=opus", seconds: 2 }
  };
}

/** Como a citação chega: a figurinha, SEM o áudio. */
const QUOTED_WITHOUT_SOUND = { mimetype: "image/webp", isAnimated: true, url: "https://mmg.whatsapp.net/mesmo-video" };

function fakeSocket() {
  const sent = [];
  const socket = {
    user: { id: "5511900000099:1@s.whatsapp.net" },
    ev: new EventEmitter(),
    sent,
    sendMessage: async (jid, payload) => {
      sent.push({ jid, payload });
      return { key: { id: `OUT${sent.length}`, remoteJid: jid, fromMe: true } };
    },
    presenceSubscribe: async () => {},
    sendPresenceUpdate: async () => {},
    readMessages: async () => {}
  };
  return socket;
}

function fakeRuntime() {
  return {
    defaults: {
      commandPrefix: ".",
      whatsappMode: "single",
      whatsappMediaPath: mediaDir,
      commandMediaDerivedPath: outDir,
      commandMediaHistoryLimit: 20,
      tetosStickerMaxBytes: 1_000_000,
      stickersPath: join(dir, "stickers"),
      replyEnabled: false
    }
  };
}

async function waitFor(check, ms = 30_000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const v = check();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
  return null;
}

/** Figurinha chega no grupo (sem mencionar a Teto) e, logo depois, alguém responde .toimg nela. */
async function stickerThenToimg({ socket, stickerId, commandId, audioUrl, jid = GROUP }) {
  const isGroup = jid.endsWith("@g.us");
  socket.ev.emit("messages.upsert", {
    type: "notify",
    messages: [
      {
        key: { id: stickerId, remoteJid: jid, fromMe: false, ...(isGroup ? { participant: "5511911111111@s.whatsapp.net" } : {}) },
        message: { stickerMessage: stickerWithSound(audioUrl) },
        messageTimestamp: Math.floor(Date.now() / 1000)
      }
    ]
  });
  socket.ev.emit("messages.upsert", {
    type: "notify",
    messages: [
      {
        key: { id: commandId, remoteJid: jid, fromMe: false, ...(isGroup ? { participant: "5511933333333@s.whatsapp.net" } : {}) },
        message: {
          extendedTextMessage: {
            text: ".toimg",
            contextInfo: { stanzaId: stickerId, participant: "5511911111111@s.whatsapp.net", quotedMessage: { stickerMessage: QUOTED_WITHOUT_SOUND } }
          }
        },
        messageTimestamp: Math.floor(Date.now() / 1000)
      }
    ]
  });
  const out = await waitFor(() => socket.sent.find((s) => s.jid === jid && s.payload?.video));
  expect(out, "o .toimg não mandou vídeo").toBeTruthy();
  const path = join(dir, `${commandId}.mp4`);
  writeFileSync(path, out.payload.video);
  return path;
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "som-recebido-"));
  mediaDir = join(dir, "media");
  outDir = join(dir, "derived");
  mkdirSync(mediaDir, { recursive: true });
  mkdirSync(outDir, { recursive: true });
  // Nunca toca o data/ de verdade.
  process.env.TETOS_SOUND_BY_MSG_DIR = join(dir, "sound-by-msg");
  const frames = await Promise.all(
    ["#ff0000", "#00ff00", "#0000ff"].map((c) => sharp({ create: { width: 128, height: 128, channels: 4, background: c } }).png().toBuffer())
  );
  video = await sharp(frames, { join: { animated: true } }).webp({ loop: 0, delay: [120, 120, 120] }).toBuffer();
  audio1 = opusTone(440, 1.5);
  audio2 = opusTone(880, 3);
}, 60_000);

afterAll(() => {
  delete process.env.TETOS_SOUND_BY_MSG_DIR;
  rmSync(dir, { recursive: true, force: true });
});

describe("som de figurinha recebida", () => {
  it("é guardado pelo id na chegada e o .toimg por reply acha (sem cache, citação sem áudio)", async () => {
    const saved = await saveReceivedStickerSound({
      messageId: "RECV1",
      stickerMessage: stickerWithSound("https://audio/r1"),
      downloadContentFromMessage: fakeDownload({ "https://audio/r1": audio1 })
    });
    expect(saved).toBe(soundPathForMessageId("RECV1"));
    expect(readFileSync(saved).equals(audio1)).toBe(true);

    // A cópia da figurinha que o .toimg baixa da citação tem outro nome e vem sem áudio.
    const quotedPath = join(mediaDir, "CMDR1-quoted-sticker.webp");
    writeFileSync(quotedPath, video);
    const sound = await resolveStickerSound({ stickerPath: quotedPath, messageId: "RECV1", stickerMessage: QUOTED_WITHOUT_SOUND });
    expect(sound).toBe(saved);
  });

  it(".toimg chegando enquanto o som ainda baixa espera o download", async () => {
    void saveReceivedStickerSound({
      messageId: "RECV2",
      stickerMessage: stickerWithSound("https://audio/r2"),
      downloadContentFromMessage: fakeDownload({ "https://audio/r2": audio2 }, { audioDelayMs: 400 })
    });
    const quotedPath = join(mediaDir, "CMDR2-quoted-sticker.webp");
    writeFileSync(quotedPath, video);
    const sound = await resolveStickerSound({ stickerPath: quotedPath, messageId: "RECV2", stickerMessage: QUOTED_WITHOUT_SOUND });
    expect(sound).toBeTruthy();
    expect(readFileSync(sound).equals(audio2)).toBe(true);
  });

  it("figurinha sem som ou download que falha: nada guardado e nunca lança", async () => {
    const semSom = await saveReceivedStickerSound({
      messageId: "RECV3",
      stickerMessage: QUOTED_WITHOUT_SOUND,
      downloadContentFromMessage: fakeDownload({})
    });
    expect(semSom).toBeNull();
    const falhou = await saveReceivedStickerSound({
      messageId: "RECV4",
      stickerMessage: stickerWithSound("https://audio/nao-existe"),
      downloadContentFromMessage: fakeDownload({})
    });
    expect(falhou).toBeNull();
    expect(existsSync(soundPathForMessageId("RECV3"))).toBe(false);
    expect(existsSync(soundPathForMessageId("RECV4"))).toBe(false);
  });
});

describe(".toimg pelo messageHandler de verdade", () => {
  it("no grupo, sem mencionar a Teto, com o áudio lento: o vídeo sai com o som da figurinha", async () => {
    currentDownload = fakeDownload({ "https://audio/g1": audio1 }, { audioDelayMs: 300 });
    const socket = fakeSocket();
    registerMessageHandler({ socket, runtime: fakeRuntime(), role: "media" });
    const mp4 = await stickerThenToimg({ socket, stickerId: "STKG1", commandId: "CMDG1", audioUrl: "https://audio/g1" });
    const probe = await probeMedia(mp4);
    expect(probe.hasAudio).toBe(true);
    expect(Math.abs(toneHz(mp4) - 440)).toBeLessThan(40);
  }, 60_000);

  it("no privado, respondendo na hora: o vídeo sai com o som certo", async () => {
    currentDownload = fakeDownload({ "https://audio/d1": audio2 }, { audioDelayMs: 150 });
    const socket = fakeSocket();
    registerMessageHandler({ socket, runtime: fakeRuntime(), role: "media" });
    const mp4 = await stickerThenToimg({ socket, stickerId: "STKD1", commandId: "CMDD1", audioUrl: "https://audio/d1", jid: DM });
    const probe = await probeMedia(mp4);
    expect(probe.hasAudio).toBe(true);
    expect(Math.abs(toneHz(mp4) - 880)).toBeLessThan(80);
  }, 60_000);
});
