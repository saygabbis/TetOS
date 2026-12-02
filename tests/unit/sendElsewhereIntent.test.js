import { describe, expect, it } from "vitest";
import {
  detectSendElsewhereIntent,
  routeMisplacedSendElsewhere,
  sendElsewherePromptLines
} from "../../src/modules/chat/sendElsewhereIntent.js";

const names = ["Kzer0", "Kevin", "Kellye", "Gabbis", "Duda", "João"];

describe("pedido pra Teto falar com outra pessoa", () => {
  it("o caso do PV: 'manda mensagem pra ele' depois de falar do kzer0", () => {
    const intent = detectSendElsewhereIntent("É por mensagem teto é na brincadeira\nManda mensagem pra ele brigando com ele\nBate nele", {
      recentTexts: ["Teto vai bater no kzer0", "Ele ta fazendo mal pra mim", "😢"],
      knownNames: names,
      ignoreNames: ["teto", "gabbis"]
    });
    expect(intent).toMatchObject({ target: "Kzer0", said: "ele", viaPronoun: true });
  });

  it("acha o destino pelo nome", () => {
    expect(detectSendElsewhereIntent("avisa o João que a call é 20h", { knownNames: names })?.target).toBe("João");
    expect(detectSendElsewhereIntent("fala pra Duda que eu já vou", { knownNames: names })?.target).toBe("Duda");
    expect(detectSendElsewhereIntent("manda uma msg pro kevin", { knownNames: names })?.target).toBe("Kevin");
    expect(detectSendElsewhereIntent("vai no pv da Kellye e zoa ela", { knownNames: names })?.target).toBe("Kellye");
    expect(detectSendElsewhereIntent("xinga o Kzer0 no pv", { knownNames: names })?.target).toBe("Kzer0");
  });

  it("não é pedido de envio", () => {
    expect(detectSendElsewhereIntent("manda pra mim a figurinha")).toBeNull();
    expect(detectSendElsewhereIntent("manda aqui")).toBeNull();
    expect(detectSendElsewhereIntent("fala pra gente o que achou")).toBeNull();
    expect(detectSendElsewhereIntent("bom dia teto")).toBeNull();
    expect(detectSendElsewhereIntent("manda a figurinha da aura")).toBeNull();
  });

  it("'ele' sem ninguém citado: pergunta quem é", () => {
    const intent = detectSendElsewhereIntent("manda mensagem pra ele", { knownNames: names, ignoreNames: ["gabbis"] });
    expect(intent).toMatchObject({ target: null, said: "ele" });
    expect(sendElsewherePromptLines(intent, { isOwner: true }).join(" ")).toMatch(/Pergunte/);
  });

  it("o prompt manda usar enviar(...) e confirmar curtinho; outra pessoa pedindo não rola", () => {
    const lines = sendElsewherePromptLines({ target: "Kzer0" }, { isOwner: true }).join("\n");
    expect(lines).toMatch(/enviar\("Kzer0"/);
    expect(lines).toMatch(/NÃO aqui/);
    expect(sendElsewherePromptLines({ target: "Kzer0" }, { isOwner: false }).join("\n")).toMatch(/Só a Gabbis/);
  });

  it("rede de segurança: bolha chamando a pessoa vai pro chat dela", () => {
    const intent = { target: "Kzer0", aliases: ["Kzer0", "Kevin", "Kellye"] };
    const actions = [
      { type: "message", text: "Ei, kzer0, para de fazer mal pra minha Gabbis, ouviu? tô de olho em vc 😤", quoteId: null },
      { type: "message", text: "pronto, ele vai ver", quoteId: null }
    ];
    expect(routeMisplacedSendElsewhere(actions, intent, { isOwner: true })).toEqual([
      { type: "send_elsewhere", target: "Kzer0", text: "Ei, kzer0, para de fazer mal pra minha Gabbis, ouviu? tô de olho em vc 😤" },
      { type: "message", text: "pronto, ele vai ver", quoteId: null }
    ]);
    // só ela escreveu pra pessoa: ganha um "mandei" aqui
    const only = routeMisplacedSendElsewhere([{ type: "message", text: "Kevin, se comporta", quoteId: null }], intent, { isOwner: true });
    expect(only.map((a) => a.type)).toEqual(["send_elsewhere", "message"]);
    // já usou enviar, ou não é a dona: não mexe
    const withSend = [{ type: "send_elsewhere", target: "Kzer0", text: "oi" }, { type: "message", text: "Kzer0 é fogo kkk" }];
    expect(routeMisplacedSendElsewhere(withSend, intent, { isOwner: true })).toBe(withSend);
    expect(routeMisplacedSendElsewhere(actions, intent, { isOwner: false })).toBe(actions);
    // falar DO kzer0 pra Gabbis (sem chamar ele) fica aqui
    const about = [{ type: "message", text: "o Kzer0 vai ver só", quoteId: null }];
    expect(routeMisplacedSendElsewhere(about, intent, { isOwner: true })).toBe(about);
  });
});
