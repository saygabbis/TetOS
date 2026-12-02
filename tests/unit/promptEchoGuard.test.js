import { describe, expect, it } from "vitest";
import { looksLikePromptEcho, stripPromptEcho } from "../../src/modules/chat/promptEchoGuard.js";
import { sanitizeOutgoingActions } from "../../src/modules/chat/chatService.js";

describe("instrução vazada na resposta", () => {
  it("pega a frase que saiu no grupo e outras vozes de prompt", () => {
    expect(looksLikePromptEcho("Responda como se fosse uma mensagem que você enviaria no contexto, sem formalidade exagerada")).toBe(true);
    expect(looksLikePromptEcho("responda como se fosse uma mensagem que você enviaria no contexto, sem formalidade exagerada.")).toBe(true);
    expect(looksLikePromptEcho("[TOM DESTA RESPOSTA — CRISE: a pessoa falou em se machucar]")).toBe(true);
    expect(looksLikePromptEcho("[GRUPO — PAPO DOS OUTROS]")).toBe(true);
    expect(looksLikePromptEcho("Escreva uma resposta curta no tom da Teto")).toBe(true);
    expect(looksLikePromptEcho("O usuário perguntou sobre o jogo")).toBe(true);
  });

  it("não corta fala normal dela", () => {
    for (const fala of [
      "Kkkk alarme humano é bem mais eficiente, não tem botão de soneca",
      "responde a Gabbis aí, Kevin",
      "manda a mensagem pro Higor então",
      "Tô calma, só fiquei preocupada",
      "cria um usuário novo na VPS e pronto",
      "sem formalidade comigo, pode chamar de Teto",
      "Aí sim, quero ver quem vai ser a patrocinadora oficial da tropa",
      "70"
    ]) {
      expect(looksLikePromptEcho(fala), fala).toBe(false);
    }
  });

  it("tira só a linha vazada e vira silêncio quando não sobra fala", () => {
    expect(stripPromptEcho("Responda como se fosse uma mensagem que você enviaria no contexto, sem formalidade exagerada.")).toEqual({ text: "", removed: 1 });
    expect(stripPromptEcho("kkkk verdade\n---\n[GRUPO — PAPO DOS OUTROS]")).toEqual({ text: "kkkk verdade\n---", removed: 1 });
    expect(stripPromptEcho("oi gente")).toEqual({ text: "oi gente", removed: 0 });
  });

  it("a limpeza das ações não deixa a bolha vazada sair", () => {
    const out = sanitizeOutgoingActions([
      { type: "message", text: "Responda como se fosse uma mensagem que você enviaria no contexto, sem formalidade exagerada", quoteId: null },
      { type: "message", text: "kkkk real", quoteId: null }
    ]);
    expect(out.filter((a) => a.type === "message").map((a) => a.text)).toEqual(["kkkk real"]);
  });
});
