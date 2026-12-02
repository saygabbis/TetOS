/**
 * A IA às vezes devolve um pedaço de instrução no lugar da fala da Teto. No grupo saiu, como mensagem
 * dela: "Responda como se fosse uma mensagem que você enviaria no contexto, sem formalidade exagerada".
 * Linha assim nunca vai pro chat (nem fica na memória dela como se ela tivesse dito).
 */

const fold = (s) =>
  String(s ?? "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "");

// Cabeçalhos de bloco do prompt ("[TOM DESTA RESPOSTA — …]", "[GRUPO — PAPO DOS OUTROS]", "[WEB SEARCH]"…).
const PROMPT_HEADER =
  /\[(?:tom desta resposta|grupo\s*[—–-]|subconsciente\s*[—–-]|sono\s*[—–-]|rajada\s*\/|respondendo na hora\]|viu uns minutos depois\]|voce so viu agora\]|web search\]|system\]|sistema\]|instrucoes?\])/;

// Frases que só aparecem em instrução pra IA, nunca na fala dela.
const STRONG = [
  /\bcomo se fosse (?:uma|a|sua) (?:mensagem|resposta)\b/,
  /\bsem formalidade (?:exagerada|excessiva)\b/,
  /\b(?:o|a) usuari[oa] (?:disse|pediu|perguntou|mandou|escreveu|falou)\b/,
  /\bresponda (?:ao|a|pro|pra) usuari[oa]\b/,
  /\b(?:system prompt|prompt do sistema|instrucoes? do sistema)\b/,
  /\bcomo (?:um|uma) (?:assistente virtual|modelo de linguagem)\b/
];

// Imperativo formal de redação no começo ("Responda…", "Escreva…") + palavra de bastidor = instrução.
// A Teto fala "responde", "manda"; o "responda/escreva/gere" formal é a voz do prompt.
const IMPERATIVE_START = /^\s*["'“]?(?:responda|escreva|gere|reescreva|elabore|redija)\b/;
const BACKSTAGE = /\b(?:mensagem|resposta|contexto|tom|formalidade|formal|bolhas?|persona|personagem|naturalidade|instruc\w*)\b/;

/** A linha parece instrução/prompt e não fala da Teto. */
export function looksLikePromptEcho(text = "") {
  const t = fold(text).trim();
  if (!t) return false;
  if (PROMPT_HEADER.test(t)) return true;
  if (STRONG.some((re) => re.test(t))) return true;
  return IMPERATIVE_START.test(t) && BACKSTAGE.test(t);
}

/**
 * Tira as linhas que são instrução vazada, mantendo o resto (separadores "---" incluídos).
 * @returns {{ text: string, removed: number }}
 */
export function stripPromptEcho(text = "") {
  const raw = String(text ?? "");
  if (!raw.trim()) return { text: raw, removed: 0 };
  let removed = 0;
  const kept = raw.split(/\r?\n/).filter((line) => {
    if (looksLikePromptEcho(line)) {
      removed += 1;
      return false;
    }
    return true;
  });
  if (!removed) return { text: raw, removed: 0 };
  // Sobrou só separador de bolha/linha vazia: não tem fala nenhuma.
  const joined = kept.join("\n");
  const hasSpeech = kept.some((l) => l.trim() && !/^\s*-{2,}\s*$/.test(l));
  return { text: hasSpeech ? joined.trim() : "", removed };
}
