/**
 * Cancelamento de verdade dos comandos de mídia por chat (".cancelar", "cancela", "para").
 *
 * Cada comando roda dentro de um contexto { chatId, gen }. Cancelar o chat sobe a geração:
 * - o que ainda estava na fila nem começa;
 * - os processos em andamento (ffmpeg, yt-dlp, removebg) levam SIGKILL;
 * - nada mais daquele comando é enviado (nem o "falhou").
 */
import { AsyncLocalStorage } from "node:async_hooks";

const store = new AsyncLocalStorage();
const genByChat = new Map();
const procsByChat = new Map();

function key(chatId) {
  return String(chatId ?? "unknown");
}

export function currentGen(chatId) {
  return genByChat.get(key(chatId)) ?? 0;
}

/** Roda `fn` como um job cancelável do chat. */
export function runCancellableJob(chatId, gen, fn) {
  return store.run({ chatId: key(chatId), gen }, fn);
}

export function currentJob() {
  return store.getStore() ?? null;
}

/** O job atual (ou o passado) foi cancelado? */
export function isJobCancelled(job = currentJob()) {
  if (!job) return false;
  return currentGen(job.chatId) !== job.gen;
}

/** Registra um processo filho do job atual pra poder matar no cancelamento. Retorna o "desregistrar". */
export function registerJobProcess(kill) {
  const job = currentJob();
  if (!job || typeof kill !== "function") return () => {};
  const k = job.chatId;
  const set = procsByChat.get(k) ?? new Set();
  set.add(kill);
  procsByChat.set(k, set);
  if (isJobCancelled(job)) {
    try { kill(); } catch { /* já morreu */ }
  }
  return () => set.delete(kill);
}

/** Cancela tudo do chat. Retorna quantos processos foram mortos. */
export function cancelChatJobs(chatId) {
  const k = key(chatId);
  genByChat.set(k, currentGen(k) + 1);
  const set = procsByChat.get(k);
  let killed = 0;
  for (const kill of set ?? []) {
    try {
      kill();
      killed += 1;
    } catch {
      /* já morreu */
    }
  }
  set?.clear();
  return killed;
}

/** "cancela", "para", ".cancelar", "esquece isso", "deixa pra lá"… (a mensagem inteira). */
export function looksLikeCancelRequest(text = "") {
  const t = String(text ?? "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[!.?,~]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!t || t.length > 40) return false;
  return /^(?:teto )?(?:cancela(?:r)?|cancele|para|pare|parar|stop|esquece|esqueca|deixa (?:pra|para) la|deixa quieto|aborta(?:r)?|nao faz(?:er)?|nao precisa(?: mais)?)(?: (?:isso|tudo|ai|a figurinha|o comando|essa|esse|por favor|pfv|pf|teto))*$/.test(
    t
  );
}
