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
 * Args de figurinha em qualquer ordem: duração ("27s") e compressão ("low|medium|high").
 * @returns {{ maxDurationMs?: number, compression?: "low"|"medium"|"high", error?: string, rest: string[] }}
 */
export function resolveStickerArgs(args = []) {
  const out = { rest: [] };
  for (const a of (args ?? []).map((x) => String(x ?? "").trim()).filter(Boolean)) {
    const level = parseCompressionLevel(a);
    if (level && !out.compression) { out.compression = level; continue; }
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
