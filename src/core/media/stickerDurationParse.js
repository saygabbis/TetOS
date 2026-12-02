/** Duração máxima aceita nos comandos de figurinha (30s). */
export const STICKER_DURATION_MAX_MS = 30_000;

/** Erro de tempo que a pessoa entende ("o vídeo tem só 8s"): vai direto pro chat. */
export class StickerTimingError extends Error {
  constructor(message) {
    super(message);
    this.name = "StickerTimingError";
  }
}

/**
 * Converte arg opcional de duração em milissegundos.
 * Aceita: 5000, 5000ms, 5s, 5sec, 5.5s
 * @returns {number|null} ms ou null se vazio/inválido
 */
function parseStickerDurationMs(raw) {
  if (raw === undefined || raw === null) return null;
  const s = String(raw).trim().toLowerCase();
  if (!s) return null;

  let m = /^(\d+(?:\.\d+)?)\s*ms$/i.exec(s);
  if (m) {
    const ms = Math.round(Number(m[1]));
    return Number.isFinite(ms) && ms > 0 ? Math.min(ms, STICKER_DURATION_MAX_MS) : null;
  }

  m = /^(\d+(?:\.\d+)?)\s*s(?:ec(?:onds?)?)?$/i.exec(s);
  if (m) {
    const ms = Math.round(Number(m[1]) * 1000);
    return Number.isFinite(ms) && ms > 0 ? Math.min(ms, STICKER_DURATION_MAX_MS) : null;
  }

  m = /^(\d+(?:\.\d+)?)$/.exec(s);
  if (m) {
    const ms = Math.round(Number(m[1]));
    return Number.isFinite(ms) && ms > 0 ? Math.min(ms, STICKER_DURATION_MAX_MS) : null;
  }

  return null;
}

/**
 * Resolve o primeiro arg de duração dos comandos de sticker.
 * @returns {{ maxDurationMs?: number, error?: string }}
 */
export function resolveStickerDurationArg(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return {};
  }
  const parsed = parseStickerDurationMs(raw);
  if (parsed === null) {
    return {
      error: `Duracao invalida: "${raw}". Use 5000, 5000ms ou 5s (max ${STICKER_DURATION_MAX_MS / 1000}s).`
    };
  }
  return { maxDurationMs: parsed };
}

// "max" saiu daqui: agora é "a mídia inteira" (ver FULL_WORDS).
const COMPRESSION_ALIASES = {
  low: "low", baixa: "low", baixo: "low", leve: "low", pouca: "low", hq: "low",
  medium: "medium", media: "medium", "média": "medium", medio: "medium", "médio": "medium",
  high: "high", alta: "high", alto: "high", forte: "high", muita: "high"
};

/** "max": o vídeo/áudio inteiro (ou do tempo dado até o fim), até 30s. */
const FULL_WORDS = new Set(["max", "maximo", "inteiro", "inteira", "full", "tudo", "completo", "completa", "fim", "final"]);
/** Palavras soltas numa resposta em texto ("do 5s até o 12s", "de 5 a 12 segundos"). */
const TIMING_FILLER = new Set(["a", "e", "o", "de", "do", "da", "dos", "das", "ate", "ao", "pra", "para", "entre", "por", "favor", "pf", "pfv"]);
/** "min": figurinha parada (um frame só), como um PNG. */
const STILL_WORDS = new Set(["min", "minimo", "png", "estatica", "estatico", "parada", "parado", "foto"]);

function plainWord(raw) {
  return String(raw ?? "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").trim();
}

/**
 * Ponto no tempo (aceita 0): "12s", "1500ms", "1500" (número puro = ms), "1:05", "1m5s", "2m".
 * Com `bareUnit: "s"` o número puro vira segundos (resposta em texto: "16").
 * @returns {number|null} ms
 */
export function parseStickerTimePointMs(raw, { bareUnit = "ms" } = {}) {
  const s = String(raw ?? "").trim().toLowerCase().replace(",", ".");
  if (!s) return null;
  let m = /^(\d+(?:\.\d+)?)\s*(?:ms|milissegundos?|milisegundos?)$/.exec(s);
  if (m) return Math.round(Number(m[1]));
  m = /^(\d+(?:\.\d+)?)\s*(?:s|sec|secs|seconds?|seg|segs|segundos?)$/.exec(s);
  if (m) return Math.round(Number(m[1]) * 1000);
  m = /^(\d+):(\d{1,2}(?:\.\d+)?)$/.exec(s);
  if (m && Number(m[2]) < 60) return Math.round((Number(m[1]) * 60 + Number(m[2])) * 1000);
  m = /^(\d+)\s*(?:m|min)(?:\s*(\d+(?:\.\d+)?)\s*s?)?$/.exec(s);
  if (m && !(m[0].endsWith("min") && !m[2])) return Math.round((Number(m[1]) * 60 + Number(m[2] ?? 0)) * 1000);
  m = /^(\d+(?:\.\d+)?)$/.exec(s);
  if (m) return Math.round(Number(m[1]) * (bareUnit === "s" ? 1000 : 1));
  return null;
}

function fmtSec(ms) {
  const s = Math.round(ms / 100) / 10;
  if (s >= 60) {
    const min = Math.floor(s / 60);
    const rest = Math.round((s - min * 60) * 10) / 10;
    return `${min}:${String(rest).padStart(rest < 10 ? 2 : 1, "0")}`;
  }
  return `${s}s`;
}

/** Usou intervalo, "max" ou "min"? (opções que só fazem sentido em vídeo/gif/figurinha animada) */
export function hasStickerTimeOptions(r = {}) {
  return Boolean(r.still || r.full || r.startMs != null);
}

/** Texto curto do tempo escolhido: "16s", "de 5s a 12s", "inteiro", "parada no 18s"… */
export function describeStickerTiming(r = {}, { defaultMs = null } = {}) {
  if (r.still) return r.stillAtMs ? `parada no ${fmtSec(r.stillAtMs)}` : "parada (primeiro frame)";
  if (r.full) return r.startMs ? `do ${fmtSec(r.startMs)} até o fim (até 30s)` : "inteiro (até 30s)";
  if (r.startMs != null && r.maxDurationMs != null) return `de ${fmtSec(r.startMs)} a ${fmtSec(r.startMs + r.maxDurationMs)}${r.clamped ? " (cortei em 30s)" : ""}`;
  if (r.maxDurationMs != null) return fmtSec(r.maxDurationMs);
  return defaultMs ? fmtSec(defaultMs) : "";
}

/**
 * Junta os tempos e as palavras max/min no resultado. Regras:
 * - 1 tempo: duração desde o começo (como sempre foi); com "min" = frame nesse tempo; com
 *   "max" = desse tempo até o fim.
 * - 2 tempos: intervalo (menor → maior), até 30s.
 * - só "max": inteiro · só "min": primeiro frame.
 */
function applyTiming(out, times, { full, still }) {
  if (full && still) return { error: 'escolhe um: "min" (figurinha parada) ou "max" (o vídeo inteiro)' };
  if (times.length > 2) return { error: "no máximo 2 tempos: o começo e o fim do corte (ex.: 12s 18s)" };
  if (still) {
    out.still = true;
    out.stillAtMs = times.length ? Math.min(...times) : 0;
    return {};
  }
  if (times.length === 2) {
    const start = Math.min(...times);
    const end = Math.max(...times);
    if (end === start) return { error: `os dois tempos são iguais (${fmtSec(start)}). Pra um frame só, usa "${fmtSec(start)} min"` };
    out.startMs = start;
    out.maxDurationMs = Math.min(end - start, STICKER_DURATION_MAX_MS);
    if (end - start > STICKER_DURATION_MAX_MS) out.clamped = true;
    return {};
  }
  if (full) {
    out.full = true;
    out.startMs = times[0] ?? 0;
    return {};
  }
  if (times.length === 1) {
    if (!(times[0] > 0)) return { error: `Duracao invalida: "0". Use 5000, 5000ms ou 5s (max ${STICKER_DURATION_MAX_MS / 1000}s).` };
    out.maxDurationMs = Math.min(times[0], STICKER_DURATION_MAX_MS);
  }
  return {};
}

/**
 * Lê uma mensagem de texto que só fala de tempo (resposta ao "manda o áudio" do .stickerinserir):
 * "16s", "16", "16 segundos", "5s 12s", "max", "18s min". Devolve null se o texto não é isso.
 * @returns {null | ReturnType<typeof resolveStickerArgs>}
 */
export function parseStickerTimingText(text) {
  const t = String(text ?? "")
    .trim()
    .toLowerCase()
    .replace(/[.!?]+$/g, "")
    .replace(/(\d)\s+(ms|milissegundos?|milisegundos?|s|seg|segs|segundos?|sec|secs)(?=\s|$)/g, "$1$2")
    .replace(/[-–]+/g, " ")
    .trim();
  if (!t || t.length > 60) return null;
  const tokens = t.split(/\s+/).filter((tok) => tok && !TIMING_FILLER.has(plainWord(tok)));
  const times = [];
  let full = false;
  let still = false;
  for (const tok of tokens) {
    const w = plainWord(tok);
    if (FULL_WORDS.has(w)) { full = true; continue; }
    if (STILL_WORDS.has(w)) { still = true; continue; }
    const ms = parseStickerTimePointMs(tok, { bareUnit: "s" });
    if (ms === null) return null;
    times.push(ms);
  }
  if (!times.length && !full && !still) return null;
  const out = { rest: [] };
  const err = applyTiming(out, times, { full, still });
  return err.error ? { ...out, error: err.error } : out;
}

/** Compressão EXTRA pedida no comando: low = levinha (mais fps/visual), medium = mais forte, high = forte. Sem nível = normal. */
export function parseCompressionLevel(raw) {
  const k = String(raw ?? "").toLowerCase().replace(/^(comp|compressao|compressão|c)[:=]/, "").trim();
  return COMPRESSION_ALIASES[k] ?? null;
}

/**
 * Args de figurinha em qualquer ordem: cor da borda ("preto", "azul claro", "#ff00aa"), tempo e
 * compressão ("low|medium|high"). Tudo opcional. Cada arg pode vir com espaços ("12s 18s", como a
 * IA manda) — é quebrado em palavras.
 *
 * Tempo: "10s" = os 10 primeiros segundos · "12s 18s" = do 12 ao 18 (até 30s) · "max" = inteiro ·
 * "12s max" = do 12 até o fim · "min" = parada no primeiro frame · "18s min" = parada no 18s.
 * Número puro é ms (5000 = 5s).
 * @returns {{ maxDurationMs?: number, startMs?: number, full?: boolean, still?: boolean,
 *   stillAtMs?: number, clamped?: boolean, compression?: "low"|"medium"|"high", color?: string,
 *   error?: string, rest: string[] }}
 */
export function resolveStickerArgs(args = []) {
  const out = { rest: [] };
  const tokens = (args ?? []).flatMap((x) => String(x ?? "").trim().split(/\s+/)).filter(Boolean);
  const times = [];
  let full = false;
  let still = false;
  for (let i = 0; i < tokens.length; i += 1) {
    const a = tokens[i];
    const level = parseCompressionLevel(a);
    if (level && !out.compression) { out.compression = level; continue; }
    const w = plainWord(a);
    if (FULL_WORDS.has(w)) { full = true; continue; }
    if (STILL_WORDS.has(w)) { still = true; continue; }
    if (!out.color && i + 1 < tokens.length && STICKER_COLOR_NAMES[colorKey(a + tokens[i + 1])]) {
      // "azul claro", "rosa choque": cor de duas palavras.
      out.color = STICKER_COLOR_NAMES[colorKey(a + tokens[i + 1])];
      i += 1;
      continue;
    }
    const color = parseStickerColor(a);
    if (color && !out.color) { out.color = color; continue; }
    const ms = parseStickerTimePointMs(a);
    if (ms !== null) { times.push(ms); continue; }
    out.rest.push(a);
  }
  // Como antes: palavra que não é nada só dá erro quando não veio tempo nenhum.
  if (out.rest.length && !times.length && !full && !still) {
    const d = resolveStickerDurationArg(out.rest[0]);
    if (d.error) return { ...out, error: `${d.error} Compressão: low (mais qualidade), medium ou high (mais leve).` };
  }
  const err = applyTiming(out, times, { full, still });
  if (err.error) return { ...out, error: err.error };
  return out;
}

/** Cores por nome (pt/en) → hex sem "#". */
const STICKER_COLOR_NAMES = {
  preto: "000000", preta: "000000", black: "000000",
  branco: "ffffff", branca: "ffffff", white: "ffffff",
  vermelho: "e0201b", vermelha: "e0201b", red: "e0201b",
  azul: "1e5bd8", blue: "1e5bd8", azulclaro: "5ab4ff", celeste: "5ab4ff",
  azulescuro: "0d2a6b", marinho: "0d2a6b",
  verde: "1fa34a", green: "1fa34a", verdeclaro: "7ddc6f", limao: "a6e22e",
  amarelo: "ffd400", amarela: "ffd400", yellow: "ffd400",
  laranja: "ff7a00", orange: "ff7a00",
  rosa: "ff5fa2", pink: "ff5fa2", rosachoque: "ff1493", magenta: "ff00c8",
  roxo: "7b2fd0", roxa: "7b2fd0", purple: "7b2fd0", lilas: "b48cf0", violeta: "8a2be2",
  cinza: "808080", gray: "808080", grey: "808080", cinzaclaro: "c8c8c8", cinzaescuro: "3a3a3a",
  marrom: "6b3e1e", brown: "6b3e1e", bege: "e8d3b0",
  dourado: "d4af37", ouro: "d4af37", gold: "d4af37", prata: "c0c0c0", silver: "c0c0c0",
  ciano: "00c8d8", cyan: "00c8d8", turquesa: "30d5c8", vinho: "6d0f2a", bordo: "6d0f2a"
};

function colorKey(raw) {
  return String(raw ?? "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/^(cor|borda|color)[:=]/, "")
    .replace(/[\s_-]+/g, "")
    .trim();
}

/** "preto", "azul-claro", "#FF00AA", "ff00aa", "f0a" → "rrggbb" (ou null se não é cor). */
export function parseStickerColor(raw) {
  const t = colorKey(raw);
  if (!t) return null;
  if (STICKER_COLOR_NAMES[t]) return STICKER_COLOR_NAMES[t];
  const hex = t.replace(/^#/, "");
  // Hex só com "#" ou com 6 dígitos — "27s"/"500" não podem virar cor.
  if (/^[0-9a-f]{6}$/.test(hex) && (t.startsWith("#") || /[a-f]/.test(hex))) return hex;
  if (/^#[0-9a-f]{3}$/.test(t)) return hex.split("").map((c) => c + c).join("");
  return null;
}
