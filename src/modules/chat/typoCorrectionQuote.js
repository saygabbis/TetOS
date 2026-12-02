/**
 * Bolha de autocorreção ("Dedicação*", "entendi*"): é sobre a mensagem DELA que tinha o erro,
 * então cita a bolha que ela acabou de mandar — nunca a mensagem da pessoa.
 */

/** "palavra*" ou "duas palavras*". Negrito do zap (*assim*) não conta. */
export function isTypoCorrectionBubble(text) {
  const t = String(text ?? "").trim();
  if (!t || t.length > 40 || !t.endsWith("*")) return false;
  const body = t.slice(0, -1).trim();
  if (!body || body.includes("*")) return false;
  return body.split(/\s+/).filter(Boolean).length <= 4;
}

/**
 * Qual mensagem a bolha cita.
 * - correção com a bolha anterior dela já enviada → cita essa bolha
 * - correção sem bolha anterior → não cita ninguém
 * - qualquer outra → `fallback` (a regra de sempre)
 * @returns {{ quoteId: string|null, ownBubble: boolean } | null} null = seguir a regra de sempre
 */
export function correctionQuoteFor(text, { lastOwnBubbleId = null } = {}) {
  if (!isTypoCorrectionBubble(text)) return null;
  return lastOwnBubbleId ? { quoteId: String(lastOwnBubbleId), ownBubble: true } : { quoteId: null, ownBubble: false };
}
