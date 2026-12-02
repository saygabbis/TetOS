/**
 * Quando a Teto entra numa mensagem de grupo que NÃO foi direto pra ela (sem @, reply ou nome).
 * Nada de regra fixa: pesa sinais como uma pessoa faria (já estou nesse papo? tem conteúdo? eu
 * falei demais agora há pouco? a conversa tá viva?) e sorteia — às vezes entra, às vezes não.
 *
 * - "window": ela já está conversando com essa pessoa; tende a seguir, mas cansa e pula "kkkk".
 * - "bystander": papo dos outros; entra raramente, só com a conversa rolando (contexto) e sabendo
 *   que não era com ela. Mensagem que marca/responde outra pessoa nunca puxa ela.
 */

import { HABITS, temperament } from "../mind/temperament.js";

const clamp = (n, min = 0, max = 1) => Math.max(min, Math.min(max, n));

/**
 * @returns {{ mode: "window" | "bystander" | null, chance: number }}
 */
export function groupJoinChance({
  inWindow = false,
  addressedToSomeoneElse = false,
  lowSignal = false,
  isQuestion = false,
  isOwner = false,
  recentBotTurns = 0,
  msSinceBotTurn = Infinity,
  liveMessages = 0,
  mood = null
} = {}) {
  // Marcou ou respondeu outra pessoa: o papo é com ela, não com a Teto. Antes ainda sorteava 10–28% e
  // ela respondia como se fosse com ela ("Já me deu permissão!?" pra Gabbis → "A Gabbis que tem que
  // autorizar, Kzer").
  if (addressedToSomeoneElse) return { mode: null, chance: 0 };
  const mode = inWindow ? "window" : "bystander";
  let chance;
  if (mode === "window") {
    // Antes 0.82: ela seguia quase tudo depois de falar com alguém e parecia que o grupo inteiro era com ela.
    chance = lowSignal ? 0.15 : 0.6;
  } else {
    // Sem conversa rolando ela não tem contexto pra se meter.
    if (liveMessages < 3) return { mode: null, chance: 0 };
    chance = lowSignal ? 0.01 : 0.06;
  }
  // Grupo pegando fogo (várias pessoas trocando mensagem rápido entre si): quanto mais rápido, menos ela
  // se mete. Antes era o contrário (mais mensagem = mais chance) e num papo de 3 pessoas ela entrava
  // dezenas de vezes por hora, quase sempre fora de contexto.
  if (liveMessages > 12) chance *= Math.max(mode === "window" ? 0.5 : 0.3, 12 / liveMessages);
  if (isQuestion) chance *= 1.3;
  if (isOwner) chance *= 1.25;
  // Cansaço: quanto mais ela falou no grupo nos últimos minutos, menos vontade de falar de novo.
  chance *= 0.62 ** recentBotTurns;
  if (msSinceBotTurn < 20_000) chance *= 0.45;
  // Vontade de papo do momento: tem hora que ela tá tagarela, tem hora que tá na dela.
  if (mood !== false) chance *= temperament.factor(mode === "window" ? "group_follow" : "group_join", HABITS.group_join);
  return { mode, chance: clamp(chance, 0, 0.95) };
}

export function rollGroupJoin(signals = {}, random = Math.random) {
  const { mode, chance } = groupJoinChance(signals);
  return { mode: mode && random() < chance ? mode : null, chance };
}
