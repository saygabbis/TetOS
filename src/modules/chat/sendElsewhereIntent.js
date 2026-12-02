/**
 * "Manda mensagem pra ele brigando com ele", "avisa o João que…", "vai no pv da Duda":
 * pedido pra Teto falar em OUTRO chat. Sem isso ela escrevia aqui mesmo, como se a pessoa
 * estivesse lendo (e o recado nunca chegava).
 */

const PRONOUNS = new Set(["ele", "ela", "elu", "dele", "dela", "delu"]);
const NOT_A_TARGET = new Set([
  "mim", "me", "eu", "voce", "vc", "ti", "tu", "nos", "gente", "geral", "todo", "todos", "todas",
  "aqui", "ca", "la", "ai", "isso", "isto", "aquilo", "teto", "tetos", "o", "a", "um", "uma", "que", "quem",
  "grupo", "galera", "turma", "pessoal", "povo", "chat", "canal"
]);

const fold = (s) =>
  String(s ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase();

const TARGET = "([\\p{L}][\\p{L}\\p{N}_-]{1,24})";
const PATTERNS = [
  // manda (uma) mensagem/msg/recado pra X · envia pro X · escreve pra X
  new RegExp(`\\b(?:manda|mande|mandar|envia|envie|enviar|escreve|escreva|escrever)\\s+(?:(?:a|as|uma?|umas)\\s+)?(?:(?:mensagem|mensagens|msg|msgs|recado|zap|textao)\\s+)?(?:pr[ao]s?|para(?:\\s+[oa])?|pro|pra)\\s+@?${TARGET}`, "u"),
  // fala/diz/avisa/conta pro X
  new RegExp(`\\b(?:fala|fale|falar|diz|diga|dizer|avisa|avise|avisar|conta|conte|contar|pergunta|pergunte)\\s+(?:pr[ao]s?|para(?:\\s+[oa])?|ao|a)\\s+@?${TARGET}`, "u"),
  // avisa o João que… · lembra a Duda de…
  new RegExp(`\\b(?:avisa|avise|avisar|lembra|lembre|lembrar|cobra|cobre)\\s+(?:(?:o|a)\\s+)?@?${TARGET}\\s+(?:que|de|do|da|pra|para)\\b`, "u"),
  // chama a X no pv · xinga ele no privado
  new RegExp(`\\b(?:avisa|avise|chama|chame|xinga|xingue|cobra|cobre|responde|responda|zoa|zoe)\\s+(?:o|a)?\\s*@?${TARGET}\\s+(?:no|pelo)\\s+(?:pv|privado|zap|whats)`, "u"),
  // vai no pv do X
  new RegExp(`\\b(?:vai|va|ir|entra|entre)\\s+no\\s+(?:pv|privado)\\s+d[oae]s?\\s+@?${TARGET}`, "u")
];

/** Nome conhecido mais recente citado nos textos (do mais novo pro mais velho). */
function lastMentionedName(texts = [], knownNames = []) {
  const names = [...new Set(knownNames.map((n) => String(n ?? "").trim()).filter((n) => n.length >= 3))];
  for (let i = texts.length - 1; i >= 0; i -= 1) {
    const t = fold(texts[i]);
    let best = null;
    for (const name of names) {
      const re = new RegExp(`(?<![\\p{L}\\p{N}])${fold(name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}])`, "gu");
      let m;
      while ((m = re.exec(t))) {
        if (!best || m.index > best.index) best = { index: m.index, name };
      }
    }
    if (best) return best.name;
  }
  return null;
}

/**
 * @param {string} text mensagem (ou leva de mensagens) de quem pediu
 * @param {{ recentTexts?: string[], knownNames?: string[], ignoreNames?: string[] }} opts
 * @returns {{ target: string|null, said: string, viaPronoun: boolean } | null}
 */
export function detectSendElsewhereIntent(text, { recentTexts = [], knownNames = [], ignoreNames = [] } = {}) {
  const lines = String(text ?? "").split(/\n+/).map((l) => l.trim()).filter(Boolean);
  const ignore = new Set(ignoreNames.map(fold));
  for (let li = lines.length - 1; li >= 0; li -= 1) {
    const t = fold(lines[li]);
    for (const re of PATTERNS) {
      const m = t.match(re);
      if (!m) continue;
      const said = m[1];
      if (NOT_A_TARGET.has(said)) continue;
      if (PRONOUNS.has(said)) {
        const pool = knownNames.filter((n) => !ignore.has(fold(n)));
        const target = lastMentionedName([...recentTexts, ...lines.slice(0, li + 1)], pool);
        return { target, said, viaPronoun: true };
      }
      const known = knownNames.find((n) => fold(n) === said);
      // fold() mantém o tamanho do texto (NFC): o nome original está na mesma posição.
      const start = m.index + m[0].length - said.length;
      const original = lines[li].normalize("NFC").slice(start, start + said.length);
      return { target: known ?? (fold(original) === said ? original : said), said, viaPronoun: false };
    }
  }
  return null;
}

/** Bloco do prompt pro turno em que pediram pra ela falar com outra pessoa. */
export function sendElsewherePromptLines(intent, { isOwner = false } = {}) {
  if (!intent) return [];
  if (!intent.target) {
    return [
      "[PEDIDO PRA FALAR COM OUTRA PESSOA]",
      `Pediram pra você mandar mensagem pra alguém ("${intent.said}"), mas não dá pra saber quem pelo papo. Pergunte curtinho quem é — não escreva aqui como se a pessoa fosse ler.`
    ];
  }
  if (!isOwner) {
    return [
      "[PEDIDO PRA FALAR COM OUTRA PESSOA]",
      `Pediram pra você mandar mensagem pra ${intent.target}. Só a Gabbis pode te mandar falar com outras pessoas: se quem pediu não é ela, diga que não rola (recado pra Gabbis você leva com enviar("Gabbis", "...")).`
    ];
  }
  return [
    "[PEDIDO PRA FALAR COM OUTRA PESSOA]",
    `A Gabbis pediu pra você mandar mensagem pra ${intent.target} — no chat de ${intent.target}, NÃO aqui.`,
    `Use enviar("${intent.target}", "o que falar"): escreva do seu jeito, como se tivesse chegado no PV (bronca de mentira, zoeira, ameaça de brincadeira — o que ela pediu).`,
    `Aqui, pra Gabbis, só confirme curtinho depois (tipo "mandei 😈"). Mensagem falando COM ${intent.target} aqui não chega nele(a).`
  ];
}

/**
 * Rede de segurança: se a IA ignorou o pedido e escreveu aqui chamando a pessoa pelo nome
 * ("ei, kzer0, para de…"), essa bolha vai pro chat da pessoa.
 * @param {Array} actions
 * @param {{ target?: string|null, aliases?: string[] } | null} intent
 */
export function routeMisplacedSendElsewhere(actions = [], intent, { isOwner = false } = {}) {
  if (!Array.isArray(actions) || !intent?.target || !isOwner) return actions;
  if (actions.some((a) => a?.type === "send_elsewhere")) return actions;
  const names = [...new Set([intent.target, ...(intent.aliases ?? [])].map(fold).filter((n) => n.length >= 3))];
  if (!names.length) return actions;
  const alt = names.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  // Chamando a pessoa: "Ei, kzer0, …", "Kevin, se comporta", "@Kzer0 para". "o Kzer0 vai ver" é falar DELE.
  const vocative = new RegExp(
    `^(?:(?:ei+|oi+|o|e ai|eai|ae|alo|psiu|hey|olha|escuta)[\\s,!.]+)?(?:@(?:${alt})(?![\\p{L}\\p{N}])|(?:${alt})\\s*(?:[,!?:…]|$))`,
    "u"
  );
  let moved = 0;
  const out = actions.map((a) => {
    if (a?.type !== "message" || !vocative.test(fold(a.text).trim())) return a;
    moved += 1;
    return { type: "send_elsewhere", target: intent.target, text: a.text };
  });
  if (!moved) return actions;
  if (!out.some((a) => a?.type === "message")) out.push({ type: "message", text: "mandei 😈", quoteId: null });
  return out;
}
