import { describe, expect, it } from "vitest";
import { correctionQuoteFor, isTypoCorrectionBubble } from "../../src/modules/chat/typoCorrectionQuote.js";

describe("autocorreção com * cita a própria bolha", () => {
  it("reconhece a bolha de correção", () => {
    expect(isTypoCorrectionBubble("Dedicação*")).toBe(true);
    expect(isTypoCorrectionBubble("entendi*")).toBe(true);
    expect(isTypoCorrectionBubble("dedicação profissional*")).toBe(true);
    // negrito do zap e frase comum não são correção
    expect(isTypoCorrectionBubble("isso é *demais*")).toBe(false);
    expect(isTypoCorrectionBubble("*oi*")).toBe(false);
    expect(isTypoCorrectionBubble("vc viu o que eu falei sobre aquilo ontem de noite*")).toBe(false);
    expect(isTypoCorrectionBubble("bom dia")).toBe(false);
  });

  it("cita a bolha dela que tinha o erro, nunca a mensagem da pessoa", () => {
    // Do grupo: "…dedicaçoã profissional" e "Dedicação*" citavam a mensagem de outra pessoa.
    expect(correctionQuoteFor("Dedicação*", { lastOwnBubbleId: "3EB0TETO1" })).toEqual({ quoteId: "3EB0TETO1", ownBubble: true });
    expect(correctionQuoteFor("Dedicação*", { lastOwnBubbleId: null })).toEqual({ quoteId: null, ownBubble: false });
    expect(correctionQuoteFor("bom dia", { lastOwnBubbleId: "3EB0TETO1" })).toBeNull();
  });
});
