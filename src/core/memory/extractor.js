// Nome/apelido pedido pela pessoa: no máximo 2 palavras. "me chama no pv" não é nome.
// Número no fim faz parte do nome ("Kzer0" não é "Kzer").
const NAME_PATTERNS = [
  /\bmeu nome (?:é|eh)\s+([\p{L}][\p{L}\p{N}'-]{1,24}(?:\s+[\p{L}][\p{L}\p{N}'-]{1,24})?)/iu,
  /\b(?:pode\s+)?me\s+cham(?:a|e|ar)\s+de\s+([\p{L}][\p{L}\p{N}'-]{1,24}(?:\s+[\p{L}][\p{L}\p{N}'-]{1,24})?)/iu
];

const LIKE_PATTERNS = [
  /\beu gosto de\s+([^.!?]{2,60})/iu,
  /\beu curto\s+([^.!?]{2,60})/iu
];

const I_AM_PATTERNS = [
  /\beu sou\s+([^.!?]{2,60})/iu,
  /\beu tô\s+([^.!?]{2,60})/iu
];

const PRONOUN_PATTERNS = [
  /\bmeus\s+pronomes\s+(?:s[aã]o|é)\s+([^.!?]{2,32})/iu,
  /\bmeus\s+pronomes\s*(?::|-)?\s*([^.!?]{2,32})/iu,
  /\bpronomes\s*(?::|-)?\s*([^.!?]{2,32})/iu,
  /\bme\s+chama\s+de\s+(ele|ela|elu|ielu|ile)/iu
];

function matchFirst(patterns, text) {
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match?.[1]) return match[1].trim();
  }
  return null;
}

export function extractFacts(message) {
  const facts = [];
  const name = matchFirst(NAME_PATTERNS, message);
  if (name) facts.push({ type: "user_name", value: name });

  const likes = matchFirst(LIKE_PATTERNS, message);
  if (likes) facts.push({ type: "user_like", value: likes });

  const identity = matchFirst(I_AM_PATTERNS, message);
  if (identity) facts.push({ type: "user_identity", value: identity });

  const pronouns = matchFirst(PRONOUN_PATTERNS, message);
  if (pronouns) facts.push({ type: "user_pronouns", value: pronouns });

  return facts;
}

/** Maior sequência de "k" na mensagem (útil onde \bk+\b não casa "kkksks"). */
export function maxConsecutiveKRun(message) {
  const runs = String(message ?? "").match(/k+/gi) ?? [];
  return runs.length ? Math.max(...runs.map((s) => s.length)) : 0;
}

/**
 * Risada de teclado sem palavras (kkksks, kkskdsks, kkkkh…).
 * Inclui letras “vizinhas” do k (d/f/m/n) e não depende só de \b kk+ \b.
 */
export function isMessyLaughterMessage(message) {
  const raw = String(message ?? "").trim();
  if (!raw) return false;
  const noSpace = raw.replace(/\s/g, "");
  if (noSpace.length < 3 || noSpace.length > 48) return false;
  // ksksks / ksksksk (alternância k/s sem kk no começo)
  if (/^[ks]{6,}$/i.test(noSpace) && /k/i.test(noSpace) && /s/i.test(noSpace)) return true;
  if (!/k{2,}/i.test(noSpace)) return false;
  // Só caracteres típicos de barulho de teclado / risada
  if (/^[khskjdfmnrgwl]+$/i.test(noSpace)) return true;
  const laughish = (noSpace.match(/[khskjd]/gi) ?? []).length;
  return noSpace.length <= 32 && laughish / noSpace.length >= 0.42;
}

export function extractStyle(message) {
  const text = message.toLowerCase();
  const style = {
    usesAbbrev: /\b(vc|pq|q\?|tb|msm|n)\b/.test(text),
    usesLaughter: /(kkk+|rs)/.test(text) || isMessyLaughterMessage(message),
    usesEmojis: /[\u{1F300}-\u{1FAFF}]/u.test(message),
    isShort: message.length < 25,
    isLong: message.length > 120
  };

  return style;
}

export function isMeaningful(message) {
  const trimmed = message.trim().toLowerCase();
  if (!trimmed) return false;
  if (/^(oi|oie|olá|ola|ok|okk|blz|kk+|rs|hm|hmm|u[eé]|tá|ta|ah)$/.test(trimmed)) {
    return false;
  }
  if (trimmed.length < 10) return false;
  return true;
}
