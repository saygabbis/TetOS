import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import ffmpegInstaller from "@ffmpeg-installer/ffmpeg";
import sharp from "sharp";
sharp.cache(false);
import {
  describeStickerTiming,
  hasStickerTimeOptions,
  parseStickerTimePointMs,
  parseStickerTimingText,
  resolveStickerArgs
} from "../../src/core/media/stickerDurationParse.js";
import { MediaProcessor, pageAtMs, pageWindow, readAnimatedTimeline } from "../../src/core/media/mediaProcessor.js";
import { MediaCommandService } from "../../src/integrations/whatsapp/commands/mediaCommandService.js";

describe("tempo das figurinhas — leitura dos args", () => {
  it("um tempo continua sendo a duração desde o começo (número puro = ms)", () => {
    expect(resolveStickerArgs(["5s"])).toMatchObject({ maxDurationMs: 5000 });
    expect(resolveStickerArgs(["5000"])).toMatchObject({ maxDurationMs: 5000 });
    expect(resolveStickerArgs(["2500ms"])).toMatchObject({ maxDurationMs: 2500 });
    expect(resolveStickerArgs(["45s"])).toMatchObject({ maxDurationMs: 30_000 });
    expect(resolveStickerArgs(["5s"]).startMs).toBeUndefined();
  });

  it("dois tempos viram um trecho (menor → maior), até 30s", () => {
    expect(resolveStickerArgs(["12s", "18s"])).toMatchObject({ startMs: 12_000, maxDurationMs: 6000 });
    expect(resolveStickerArgs(["18s", "12s"])).toMatchObject({ startMs: 12_000, maxDurationMs: 6000 });
    expect(resolveStickerArgs(["500ms", "1500ms"])).toMatchObject({ startMs: 500, maxDurationMs: 1000 });
    expect(resolveStickerArgs(["1:30", "1:40"])).toMatchObject({ startMs: 90_000, maxDurationMs: 10_000 });
    expect(resolveStickerArgs(["10s", "50s"])).toMatchObject({ startMs: 10_000, maxDurationMs: 30_000, clamped: true });
    expect(resolveStickerArgs(["5s", "5s"]).error).toMatch(/iguais/);
    expect(resolveStickerArgs(["1s", "2s", "3s"]).error).toMatch(/no máximo 2/);
  });

  it("a IA manda tudo numa string só: quebra em palavras", () => {
    expect(resolveStickerArgs(["12s 18s"])).toMatchObject({ startMs: 12_000, maxDurationMs: 6000 });
    expect(resolveStickerArgs(["18s min"])).toMatchObject({ still: true, stillAtMs: 18_000 });
    expect(resolveStickerArgs(["azul claro 4s"])).toMatchObject({ color: "5ab4ff", maxDurationMs: 4000 });
  });

  it("max = inteiro (ou do tempo até o fim) e não é mais compressão", () => {
    expect(resolveStickerArgs(["max"])).toMatchObject({ full: true, startMs: 0 });
    expect(resolveStickerArgs(["max"]).compression).toBeUndefined();
    expect(resolveStickerArgs(["12s", "max"])).toMatchObject({ full: true, startMs: 12_000 });
    expect(resolveStickerArgs(["máximo", "high"])).toMatchObject({ full: true, compression: "high" });
    expect(resolveStickerArgs(["high"])).toMatchObject({ compression: "high" });
  });

  it("min = figurinha parada (1º frame ou o frame do tempo)", () => {
    expect(resolveStickerArgs(["min"])).toMatchObject({ still: true, stillAtMs: 0 });
    expect(resolveStickerArgs(["18s", "min"])).toMatchObject({ still: true, stillAtMs: 18_000 });
    expect(resolveStickerArgs(["min", "max"]).error).toMatch(/escolhe um/);
  });

  it("cor, compressão e o erro de palavra solta continuam como antes", () => {
    expect(resolveStickerArgs(["preto", "8s", "low"])).toMatchObject({ color: "000000", maxDurationMs: 8000, compression: "low" });
    expect(resolveStickerArgs(["banana"]).error).toMatch(/Duracao invalida/);
    expect(resolveStickerArgs(["5s", "banana"]).error).toBeUndefined();
    expect(resolveStickerArgs([])).toEqual({ rest: [] });
  });

  it("hasStickerTimeOptions só liga pra trecho/max/min", () => {
    expect(hasStickerTimeOptions(resolveStickerArgs(["5s"]))).toBe(false);
    expect(hasStickerTimeOptions(resolveStickerArgs(["5s", "8s"]))).toBe(true);
    expect(hasStickerTimeOptions(resolveStickerArgs(["max"]))).toBe(true);
    expect(hasStickerTimeOptions(resolveStickerArgs(["min"]))).toBe(true);
  });

  it("ponto no tempo aceita 0 e minutos", () => {
    expect(parseStickerTimePointMs("0s")).toBe(0);
    expect(parseStickerTimePointMs("1m5s")).toBe(65_000);
    expect(parseStickerTimePointMs("16", { bareUnit: "s" })).toBe(16_000);
    expect(parseStickerTimePointMs("2min")).toBeNull();
  });

  it("resposta em texto do .stickerinserir", () => {
    expect(parseStickerTimingText("16s")).toMatchObject({ maxDurationMs: 16_000 });
    expect(parseStickerTimingText("16 segundos")).toMatchObject({ maxDurationMs: 16_000 });
    expect(parseStickerTimingText("do 5s até o 12s")).toMatchObject({ startMs: 5000, maxDurationMs: 7000 });
    expect(parseStickerTimingText("de 5 a 12 segundos")).toMatchObject({ startMs: 5000, maxDurationMs: 7000 });
    expect(parseStickerTimingText("max")).toMatchObject({ full: true });
    expect(parseStickerTimingText("oi tudo bem")).toBeNull();
    expect(parseStickerTimingText("ok")).toBeNull();
    expect(describeStickerTiming(parseStickerTimingText("5s 12s"))).toBe("de 5s a 12s");
  });
});

describe("tempo das figurinhas — frames de animação", () => {
  it("acha o frame de um instante e a janela de um trecho", () => {
    const delays = [100, 100, 100, 100, 100];
    expect(pageAtMs(delays, 0)).toBe(0);
    expect(pageAtMs(delays, 250)).toBe(2);
    expect(pageAtMs(delays, 9999)).toBe(4);
    expect(pageWindow(delays, 100, 200)).toEqual({ page: 1, pages: 2 });
    expect(pageWindow(delays, 400, 1000)).toEqual({ page: 4, pages: 1 });
  });
});

const ff = (...a) => spawnSync(ffmpegInstaller.path, ["-y", "-hide_banner", "-loglevel", "error", ...a]);

describe("tempo das figurinhas — MediaProcessor", () => {
  let dir;
  let p;
  const media = {};
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "tetos-fig-tempo-"));
    media.video = { path: join(dir, "video.mp4"), type: "video" };
    media.gif = { path: join(dir, "anim.gif"), type: "gif" };
    media.webp = { path: join(dir, "anim.webp"), type: "sticker" };
    media.png = { path: join(dir, "foto.png"), type: "image" };
    media.audio = join(dir, "audio.ogg");
    ff("-f", "lavfi", "-i", "testsrc=size=160x120:rate=10:duration=8", "-f", "lavfi", "-i", "sine=f=440:d=8", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", media.video.path);
    ff("-f", "lavfi", "-i", "testsrc=size=96x72:rate=10:duration=4", media.gif.path);
    ff("-f", "lavfi", "-i", "testsrc=size=96x72:rate=10:duration=3", "-c:v", "libwebp", "-loop", "0", media.webp.path);
    ff("-f", "lavfi", "-i", "sine=f=330:d=12", "-c:a", "libopus", media.audio);
    await sharp({ create: { width: 64, height: 64, channels: 4, background: { r: 0, g: 120, b: 200, alpha: 1 } } }).png().toFile(media.png.path);
    p = new MediaProcessor({ outputDir: join(dir, "out") });
  }, 60_000);
  afterAll(() => {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* windows segura às vezes */ }
  });

  const lengthOf = async (path) => (await readAnimatedTimeline(path)).totalMs;

  it("vídeo: trecho, max e do tempo até o fim", async () => {
    const range = await p.toSticker(media.video, "stretch", { startMs: 2000, maxDurationMs: 3000 });
    expect(Math.abs((await lengthOf(range.path)) - 3000)).toBeLessThan(300);
    const full = await p.toSticker(media.video, "stretch", { full: true });
    expect(Math.abs((await lengthOf(full.path)) - 8000)).toBeLessThan(400);
    const tail = await p.toSticker(media.video, "crop", { full: true, startMs: 6000 });
    expect(Math.abs((await lengthOf(tail.path)) - 2000)).toBeLessThan(300);
  }, 120_000);

  it("vídeo: min faz figurinha parada; tempo depois do fim avisa", async () => {
    const still = await p.toSticker(media.video, "stretch", { still: true, stillAtMs: 4000 });
    const meta = await sharp(still.path, { animated: true }).metadata();
    expect(meta.pages ?? 1).toBe(1);
    expect(meta.width).toBe(512);
    await expect(p.toSticker(media.video, "stretch", { still: true, stillAtMs: 20_000 })).rejects.toMatchObject({ name: "StickerTimingError" });
    await expect(p.toSticker(media.video, "stretch", { startMs: 9000, maxDurationMs: 2000 })).rejects.toMatchObject({ name: "StickerTimingError" });
  }, 120_000);

  it("GIF e figurinha animada: trecho e frame parado", async () => {
    const gif = await p.toSticker(media.gif, "stretch", { startMs: 1000, maxDurationMs: 2000 });
    expect(Math.abs((await lengthOf(gif.path)) - 2000)).toBeLessThan(300);
    const webp = await p.toSticker(media.webp, "stretch", { startMs: 1000, maxDurationMs: 1000 });
    expect(Math.abs((await lengthOf(webp.path)) - 1000)).toBeLessThan(250);
    const still = await p.toSticker(media.webp, "contain", { still: true, stillAtMs: 2000 });
    expect((await sharp(still.path, { animated: true }).metadata()).pages ?? 1).toBe(1);
  }, 120_000);

  it("imagem parada ignora o tempo e avisa quem chamou", async () => {
    const out = await p.toSticker(media.png, "stretch", { startMs: 3000, maxDurationMs: 2000 });
    expect(out.timingIgnored).toBe(true);
    expect(out.path).toBeTruthy();
  }, 60_000);

  it("com som: trecho do vídeo e do áudio juntos; áudio de outra msg recebe o tempo", async () => {
    const ss = await p.toSoundSticker(media.video, "stretch", { startMs: 2000, maxDurationMs: 4000 });
    expect(ss.kind).toBe("soundSticker");
    expect(Math.abs(ss.seconds - 4)).toBeLessThan(0.3);
    const inserted = await p.toSoundSticker(media.webp, "stretch", { audioPath: media.audio, full: true });
    expect(Math.abs(inserted.seconds - 12)).toBeLessThan(0.3);
    const part = await p.toSoundSticker(media.webp, "stretch", { audioPath: media.audio, startMs: 3000, maxDurationMs: 5000 });
    expect(Math.abs(part.seconds - 5)).toBeLessThan(0.3);
    await expect(p.toSoundSticker(media.webp, "stretch", { audioPath: media.audio, startMs: 20_000, maxDurationMs: 2000 })).rejects.toMatchObject({ name: "StickerTimingError" });
  }, 120_000);
});

describe(".stickerinserir — tempo por mensagem", () => {
  function makeService() {
    const sent = [];
    let n = 0;
    const svc = new MediaCommandService({
      runtime: { defaults: { commandPrefix: ".", commandMediaDerivedPath: tmpdir(), whatsappMediaPath: tmpdir() } },
      socket: null,
      commandQueue: { enqueue: (_jid, fn) => fn(), pending: () => 0 },
      mediaHistoryStore: null,
      mediaProcessor: {},
      safeSendMessage: async (jid, payload) => {
        sent.push(payload);
        n += 1;
        return { key: { id: `BOT${n}` } };
      }
    });
    return { svc, sent };
  }
  const textMsg = (text, quotedId = null) => ({
    key: { id: `U${Math.random()}` },
    message: quotedId ? { extendedTextMessage: { text, contextInfo: { stanzaId: quotedId } } } : { conversation: text }
  });

  it("pede o áudio oferecendo o tempo e usa o áudio inteiro por padrão", async () => {
    const { svc, sent } = makeService();
    await svc.startStickerInsert({ media: { type: "sticker", path: "x.webp" } }, "chat@g.us", { userId: "u1", args: [] });
    expect(sent[0].text).toMatch(/respondendo essa mensagem/);
    expect(sent[0].text).toMatch(/áudio inteiro/);
    expect(sent[0].text).toMatch(/16s/);
    const pending = svc.pendingStickerInserts.get("chat@g.us");
    expect(pending.timing).toMatchObject({ full: true });
    expect(pending.promptIds).toEqual(["BOT1"]);
  });

  it("resposta '16s' confirma, guarda o tempo e aceita o novo pedido", async () => {
    const { svc, sent } = makeService();
    await svc.startStickerInsert({ media: { type: "sticker", path: "x.webp" } }, "chat@g.us", { userId: "u1", args: [] });
    const handled = await svc.tryHandleStickerInsertReply({ incoming: textMsg("16s", "BOT1"), remoteJid: "chat@g.us", userId: "u1" });
    expect(handled).toBe(true);
    expect(sent[1].text).toMatch(/beleza: os 16s primeiros do áudio/);
    const pending = svc.pendingStickerInserts.get("chat@g.us");
    expect(pending.timing).toMatchObject({ maxDurationMs: 16_000, full: false });
    expect(pending.promptIds).toEqual(["BOT1", "BOT2"]);
    await svc.tryHandleStickerInsertReply({ incoming: textMsg("5s 12s", "BOT2"), remoteJid: "chat@g.us", userId: "u1" });
    expect(svc.pendingStickerInserts.get("chat@g.us").timing).toMatchObject({ startMs: 5000, maxDurationMs: 7000 });
  });

  it("papo normal, número solto e resposta a outra mensagem não são tempo", async () => {
    const { svc } = makeService();
    await svc.startStickerInsert({ media: { type: "sticker", path: "x.webp" } }, "chat@g.us", { userId: "u1", args: ["8s"] });
    expect(await svc.tryHandleStickerInsertReply({ incoming: textMsg("kkkk que isso"), remoteJid: "chat@g.us", userId: "u1" })).toBe(false);
    expect(await svc.tryHandleStickerInsertReply({ incoming: textMsg("16"), remoteJid: "chat@g.us", userId: "u1" })).toBe(false);
    expect(await svc.tryHandleStickerInsertReply({ incoming: textMsg("16s", "OUTRA"), remoteJid: "chat@g.us", userId: "u1" })).toBe(false);
    expect(await svc.tryHandleStickerInsertReply({ incoming: textMsg("16s"), remoteJid: "chat@g.us", userId: "outra-pessoa" })).toBe(false);
    expect(svc.pendingStickerInserts.get("chat@g.us").timing).toMatchObject({ maxDurationMs: 8000 });
  });
});
