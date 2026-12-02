import { describe, expect, it } from "vitest";
import { extractFacts } from "../../src/core/memory/extractor.js";
import { fixTruncatedDigitNames, fixTruncatedDigitNamesInReplies } from "../../src/core/channels/profileFacts.js";
import { buildIdentityIndex, isTruncatedDigitName } from "../../src/core/channels/waIdentity.js";

describe("nome com número no fim (Kzer0 nunca é Kzer)", () => {
  it("o extrator guarda o nome inteiro", () => {
    expect(extractFacts("me chama de Kzer0").find((f) => f.type === "user_name")?.value).toBe("Kzer0");
    expect(extractFacts("meu nome é Kzer0").find((f) => f.type === "user_name")?.value).toBe("Kzer0");
    expect(extractFacts("me chama de Kevin").find((f) => f.type === "user_name")?.value).toBe("Kevin");
  });

  it("a resposta volta o número que a IA cortou", () => {
    const names = ["Kzer0", "Kevin", "Gabbis"];
    expect(fixTruncatedDigitNames("Tmj, Kzer!", names)).toBe("Tmj, Kzer0!");
    expect(fixTruncatedDigitNames("eita, vai com calma, Kzer… eu ainda tenho mangá", names)).toBe("eita, vai com calma, Kzer0… eu ainda tenho mangá");
    expect(fixTruncatedDigitNames("@Kzer olha", names)).toBe("@Kzer0 olha");
    // já certo, ou palavra maior: não mexe
    expect(fixTruncatedDigitNames("oi Kzer0", names)).toBe("oi Kzer0");
    expect(fixTruncatedDigitNames("Kzerzinho", names)).toBe("Kzerzinho");
    expect(fixTruncatedDigitNames("oi Kevin", names)).toBe("oi Kevin");
    // se alguém se chama exatamente "Kzer", não troca
    expect(fixTruncatedDigitNames("oi Kzer", ["Kzer0", "Kzer"])).toBe("oi Kzer");
  });

  it("corrige texto e ações sem perder o resto da resposta", () => {
    const replies = ["Tmj, Kzer!"];
    replies.actions = [{ type: "message", text: "A Gabbis que tem que autorizar, Kzer kkkk", quoteId: "x" }, { type: "react", emoji: "😂" }];
    replies.mode = "agent";
    const out = fixTruncatedDigitNamesInReplies(replies, ["Kzer0"]);
    expect([...out]).toEqual(["Tmj, Kzer0!"]);
    expect(out.actions[0]).toEqual({ type: "message", text: "A Gabbis que tem que autorizar, Kzer0 kkkk", quoteId: "x" });
    expect(out.actions[1]).toEqual({ type: "react", emoji: "😂" });
    expect(out.mode).toBe("agent");
    // sem nome com número: devolve igual
    expect(fixTruncatedDigitNamesInReplies(replies, ["Ana"])).toBe(replies);
  });

  it("no índice de nomes, o nome cortado não ganha do inteiro por ser menor", () => {
    expect(isTruncatedDigitName("Kzer", "Kzer0")).toBe(true);
    expect(isTruncatedDigitName("Ana", "Anabela")).toBe(false);
    const runtime = {
      defaults: {},
      longTerm: {
        data: {
          profiles: {
            "190546341540031": { facts: { displayName: "Kzer0", pronouns: "Kevin (ele/dele) ou Kellye (ela/dela)" } },
            "dm-190546341540031": { facts: { displayName: "Kzer" } }
          }
        }
      }
    };
    const entry = buildIdentityIndex(runtime).get("190546341540031");
    expect(entry.displayName).toBe("Kzer0");
    expect(entry.pronouns).toMatch(/Kellye/);
  });
});
