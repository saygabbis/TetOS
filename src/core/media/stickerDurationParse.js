/** Duração máxima aceita nos comandos de figurinha (30s). */
export const STICKER_DURATION_MAX_MS = 30_000;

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

const COMPRESSION_ALIASES = {
  low: "low", baixa: "low", baixo: "low", leve: "low", pouca: "low", hq: "low",
  medium: "medium", media: "medium", "média": "medium", medio: "medium", "médio": "medium",
  high: "high", alta: "high", alto: "high", forte: "high", muita: "high", max: "high"
};

/** Compressão EXTRA pedida no comando: low = levinha (mais fps/visual), medium = mais forte, high = forte. Sem nível = normal. */
export function parseCompressionLevel(raw) {
  const k = String(raw ?? "").toLowerCase().replace(/^(comp|compressao|compressão|c)[:=]/, "").trim();
  return COMPRESSION_ALIASES[k] ?? null;
}

/**
 * Args de figurinha em qualquer ordem: cor da borda ("preto", "#ff00aa"), duração ("27s") e
 * compressão ("low|medium|high"). Tudo opcional.
 * @returns {{ maxDurationMs?: number, compression?: "low"|"medium"|"high", color?: string, error?: string, rest: string[] }}
 */
export function resolveStickerArgs(args = []) {
  const out = { rest: [] };
  for (const a of (args ?? []).map((x) => String(x ?? "").trim()).filter(Boolean)) {
    const level = parseCompressionLevel(a);
    if (level && !out.compression) { out.compression = level; continue; }
    const color = parseStickerColor(a);
    if (color && !out.color) { out.color = color; continue; }
    const ms = parseStickerDurationMs(a);
    if (out.maxDurationMs == null && ms !== null) { out.maxDurationMs = ms; continue; }
    out.rest.push(a);
  }
  if (out.rest.length && out.maxDurationMs == null) {
    const d = resolveStickerDurationArg(out.rest[0]);
    if (d.error) return { ...out, error: `${d.error} Compressão: low (mais qualidade), medium ou high (mais leve).` };
  }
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

/** "preto", "azul-claro", "#FF00AA", "ff00aa", "f0a" → "rrggbb" (ou null se não é cor). */
export function parseStickerColor(raw) {
  const t = String(raw ?? "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/^(cor|borda|color)[:=]/, "")
    .replace(/[\s_-]+/g, "")
    .trim();
  if (!t) return null;
  if (STICKER_COLOR_NAMES[t]) return STICKER_COLOR_NAMES[t];
  const hex = t.replace(/^#/, "");
  // Hex só com "#" ou com 6 dígitos — "27s"/"500" não podem virar cor.
  if (/^[0-9a-f]{6}$/.test(hex) && (t.startsWith("#") || /[a-f]/.test(hex))) return hex;
  if (/^#[0-9a-f]{3}$/.test(t)) return hex.split("").map((c) => c + c).join("");
  return null;
}
