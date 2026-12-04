/**
 * Figurinhas com o MESMO vídeo e sons DIFERENTES: cada conversão tem que usar o áudio da figurinha
 * exata. Antes o som era achado pelo hash do arquivo da figurinha (igual nas duas) e a segunda saía
 * com o som da outra.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import ffmpegInstaller from "@ffmpeg-installer/ffmpeg";
import sharp from "sharp";
import { resolveCommandTarget } from "../../src/integrations/whatsapp/commands/commandTargetResolver.js";
import { resolveMediaByMessageId } from "../../src/integrations/whatsapp/commands/agentMediaResolver.js";
import { persistMedia } from "../../src/integrations/whatsapp/media/mediaStore.js";
import { resolveStickerSound, sendSoundSticker } from "../../src/integrations/whatsapp/media/soundSticker.js";
import { MediaProcessor } from "../../src/core/media/mediaProcessor.js";
import { extractStickerAudio, probeMedia } from "../../src/core/media/soundStickerMedia.js";

sharp.cache(false);

const JID = "5511900000001@s.whatsapp.net";
let dir;
let mediaDir;
let outDir;
/** O mesmo vídeo (figurinha animada) das duas figurinhas: bytes idênticos, mesmo fileSha256. */
let video;
let videoSha;
/** Som da figurinha 1: 440 Hz por 1,5s. Som da figurinha 2: 880 Hz por 3s. */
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

/** Frequência do som (Hz) contando as trocas de sinal: 440 e 880 se separam fácil. */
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

/** downloadContentFromMessage falso: a figurinha é sempre o MESMO vídeo; o áudio depende da mensagem. */
function fakeDownload(audioByUrl) {
  return async (content, type) => {
    const buf = type === "audio" ? audioByUrl[content?.url] : video;
    if (!buf) throw new Error(`sem mídia (${type} ${content?.url})`);
    return (async function* stream() {
      yield buf;
    })();
  };
}

/** Figurinha com som recebida: mesmo vídeo (mesmo hash) e o áudio dela no `soundAudio`. */
function stickerWithSound(audioUrl) {
  return {
    mimetype: "image/webp",
    isAnimated: true,
    url: "https://mmg.whatsapp.net/mesmo-video",
    fileSha256: videoSha,
    soundAudio: { url: audioUrl, mimetype: "audio/ogg; codecs=opus", seconds: 2 }
  };
}

/** ".toimg" respondendo a figurinha `quotedId`. */
function replyToimg(commandId, quotedId, quotedSticker) {
  return {
    key: { id: commandId, remoteJid: JID },
    message: {
      extendedTextMessage: {
        text: ".toimg",
        contextInfo: { stanzaId: quotedId, quotedMessage: { stickerMessage: quotedSticker } }
      }
    }
  };
}

function resolveReply(incoming, download, extra = {}) {
  return resolveCommandTarget({
    incoming,
    remoteJid: JID,
    media: null,
    historyStore: { latest: () => null },
    persistMedia,
    downloadContentFromMessage: download,
    basePath: mediaDir,
    ...extra
  });
}

/** Socket falso: "sobe" a mídia e guarda o que seria mandado. */
function fakeSocket() {
  return {
    user: { id: "5511900000099:1@s.whatsapp.net" },
    waUploadToServer: async () => ({ mediaUrl: "https://mmg.whatsapp.net/falso", directPath: "/v/t62/falso" }),
    relayMessage: async (_jid, _message, { messageId }) => messageId
  };
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "som-exato-"));
  mediaDir = join(dir, "media");
  outDir = join(dir, "derived");
  mkdirSync(mediaDir, { recursive: true });
  // Nunca toca o data/ de verdade.
  process.env.TETOS_SOUND_BY_MSG_DIR = join(dir, "sound-by-msg");
  const frames = await Promise.all(
    ["#ff0000", "#00ff00", "#0000ff"].map((c) => sharp({ create: { width: 128, height: 128, channels: 4, background: c } }).png().toBuffer())
  );
  video = await sharp(frames, { join: { animated: true } }).webp({ loop: 0, delay: [120, 120, 120] }).toBuffer();
  videoSha = createHash("sha256").update(video).digest();
  audio1 = opusTone(440, 1.5);
  audio2 = opusTone(880, 3);
}, 60_000);

afterAll(() => {
  delete process.env.TETOS_SOUND_BY_MSG_DIR;
  rmSync(dir, { recursive: true, force: true });
});

describe("figurinhas com o mesmo vídeo e sons diferentes", () => {
  it(".toimg em cada uma vira MP4 com o som dela (o áudio vem na figurinha citada)", async () => {
    const download = fakeDownload({ "https://audio/1": audio1, "https://audio/2": audio2 });
    const r1 = await resolveReply(replyToimg("CMDA1", "STKA1", stickerWithSound("https://audio/1")), download);
    const r2 = await resolveReply(replyToimg("CMDA2", "STKA2", stickerWithSound("https://audio/2")), download);

    // O vídeo das duas é o mesmo arquivo...
    expect(readFileSync(r1.media.path).equals(readFileSync(r2.media.path))).toBe(true);
    // ...mas cada uma fica com o seu som.
    expect(readFileSync(r1.media.soundAudioPath).equals(audio1)).toBe(true);
    expect(readFileSync(r2.media.soundAudioPath).equals(audio2)).toBe(true);

    const processor = new MediaProcessor({ outputDir: outDir });
    const v1 = await processor.toVideoFromSoundSticker(r1.media);
    const v2 = await processor.toVideoFromSoundSticker(r2.media);
    expect(v1.withSound && v2.withSound).toBe(true);
    const [p1, p2] = await Promise.all([probeMedia(v1.path), probeMedia(v2.path)]);
    expect(p1.hasAudio && p2.hasAudio).toBe(true);
    expect(p1.seconds).toBeGreaterThan(1.2);
    expect(p1.seconds).toBeLessThan(2);
    expect(p2.seconds).toBeGreaterThan(2.7);
    expect(Math.abs(toneHz(v1.path) - 440)).toBeLessThan(40);
    expect(Math.abs(toneHz(v2.path) - 880)).toBeLessThan(80);

    // Extrair o áudio (o que o .ssticker faz com uma figurinha com som) também pega o som certo.
    const e1 = await extractStickerAudio(r1.media.soundAudioPath, outDir);
    const e2 = await extractStickerAudio(r2.media.soundAudioPath, outDir);
    expect(Math.abs(toneHz(e1.path) - 440)).toBeLessThan(40);
    expect(Math.abs(toneHz(e2.path) - 880)).toBeLessThan(80);
    expect(e2.seconds).toBeGreaterThan(e1.seconds);
  }, 60_000);

  it("figurinhas que ela mandou (a citação vem sem áudio): cada uma pelo id da mensagem", async () => {
    const socket = fakeSocket();
    const sent1 = await sendSoundSticker(socket, JID, { soundSticker: { sticker: video, audio: audio1, seconds: 1.5 } });
    const sent2 = await sendSoundSticker(socket, JID, { soundSticker: { sticker: video, audio: audio2, seconds: 3 } });
    // Mesmo vídeo = mesmo hash no zap; só o id da mensagem separa as duas.
    expect(Buffer.from(sent1.message.stickerMessage.fileSha256).equals(Buffer.from(sent2.message.stickerMessage.fileSha256))).toBe(true);
    expect(sent1.key.id).not.toBe(sent2.key.id);

    // A citação de uma figurinha dela não traz o som (sem soundAudio).
    const quotedWithoutSound = { mimetype: "image/webp", isAnimated: true, url: "https://mmg/x", fileSha256: videoSha };
    const download = fakeDownload({});
    const r1 = await resolveReply(replyToimg("CMDB1", sent1.key.id, quotedWithoutSound), download);
    const r2 = await resolveReply(replyToimg("CMDB2", sent2.key.id, quotedWithoutSound), download);
    expect(readFileSync(r1.media.soundAudioPath).equals(audio1)).toBe(true);
    expect(readFileSync(r2.media.soundAudioPath).equals(audio2)).toBe(true);
  }, 60_000);

  it("citação sem áudio de figurinha de outra pessoa: usa o áudio da mensagem original (mesmo id)", async () => {
    const download = fakeDownload({ "https://audio/c1": audio1, "https://audio/c2": audio2 });
    const originals = new Map([
      ["STKC1", { key: { id: "STKC1" }, message: { stickerMessage: stickerWithSound("https://audio/c1") } }],
      ["STKC2", { key: { id: "STKC2" }, message: { stickerMessage: stickerWithSound("https://audio/c2") } }]
    ]);
    const getWaMessageById = (id) => originals.get(id) ?? null;
    const quotedWithoutSound = { mimetype: "image/webp", isAnimated: true, url: "https://mmg/x", fileSha256: videoSha };
    const r1 = await resolveReply(replyToimg("CMDC1", "STKC1", quotedWithoutSound), download, { getWaMessageById });
    const r2 = await resolveReply(replyToimg("CMDC2", "STKC2", quotedWithoutSound), download, { getWaMessageById });
    expect(readFileSync(r1.media.soundAudioPath).equals(audio1)).toBe(true);
    expect(readFileSync(r2.media.soundAudioPath).equals(audio2)).toBe(true);
  }, 60_000);

  it("a IA convertendo pelo id da mensagem também pega o som de cada uma", async () => {
    // Como o messageHandler salva: um arquivo por mensagem, com o MESMO conteúdo.
    writeFileSync(join(mediaDir, "AGTD1-sticker.webp"), video);
    writeFileSync(join(mediaDir, "AGTD2-sticker.webp"), video);
    const originals = new Map([
      ["AGTD1", { key: { id: "AGTD1" }, message: { stickerMessage: stickerWithSound("https://audio/d1") } }],
      ["AGTD2", { key: { id: "AGTD2" }, message: { stickerMessage: stickerWithSound("https://audio/d2") } }]
    ]);
    const deps = {
      chatId: JID,
      basePath: mediaDir,
      getWaMessageById: (id) => originals.get(id) ?? null,
      downloadContentFromMessage: fakeDownload({ "https://audio/d1": audio1, "https://audio/d2": audio2 })
    };
    const r1 = await resolveMediaByMessageId({ messageId: "AGTD1", ...deps });
    const r2 = await resolveMediaByMessageId({ messageId: "AGTD2", ...deps });
    expect(r1.media.type).toBe("sticker");
    expect(readFileSync(r1.media.soundAudioPath).equals(audio1)).toBe(true);
    expect(readFileSync(r2.media.soundAudioPath).equals(audio2)).toBe(true);
  }, 60_000);

  it("nunca reaproveita o som de outra figurinha só porque o vídeo é igual", async () => {
    // Ela mandou o vídeo com o som 1...
    const sent = await sendSoundSticker(fakeSocket(), JID, { soundSticker: { sticker: video, audio: audio1, seconds: 1.5 } });
    expect(sent.key.id).toBeTruthy();
    // ...e chega outra figurinha com o mesmo vídeo (mesmo hash) e sem som nenhum.
    const stickerPath = join(mediaDir, "OUTRA1-quoted-sticker.webp");
    writeFileSync(stickerPath, video);
    const sound = await resolveStickerSound({
      stickerPath,
      messageId: "OUTRA1",
      stickerMessage: { mimetype: "image/webp", isAnimated: true, fileSha256: videoSha },
      downloadContentFromMessage: fakeDownload({})
    });
    expect(sound).toBeNull();
    expect(existsSync(join(mediaDir, "OUTRA1-quoted-sticker-soundaudio.ogg"))).toBe(false);
  }, 60_000);
});
