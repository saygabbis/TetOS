import { describe, expect, it } from "vitest";
import { DeferredInbox } from "../../src/integrations/whatsapp/conversation/deferredInbox.js";

describe("caixa de mensagens guardadas — quem falou", () => {
  it("leva com várias pessoas não vira fala da última (nem da dona)", () => {
    const inbox = new DeferredInbox(null);
    inbox.append("discord-ch:1", { userId: "discord:gabbis", speakerName: "Gabbrielly", message: "oi teto", isOwner: true });
    inbox.append("discord-ch:1", { userId: "discord:martin", speakerName: "Martin", message: "cala a boca bot" });
    const caught = inbox.flush("discord-ch:1");
    expect(caught.message).toContain("[Gabbrielly]: oi teto");
    expect(caught.message).toContain("[Martin]: cala a boca bot");
    expect(caught.message).not.toMatch(/discord:/);
    expect(caught.multiSpeaker).toBe(true);
    expect(caught.isOwner).toBe(false);
    expect(caught.segmentParts.map((p) => p.speakerName)).toEqual(["Gabbrielly", "Martin"]);
  });

  it("uma pessoa só continua igual", () => {
    const inbox = new DeferredInbox(null);
    inbox.append("wa", { userId: "u1", pushName: "Ana", message: "a", isOwner: true });
    inbox.append("wa", { userId: "u1", pushName: "Ana", message: "b", isOwner: true });
    const caught = inbox.flush("wa");
    expect(caught.message).toBe("a\nb");
    expect(caught.multiSpeaker).toBeUndefined();
    expect(caught.isOwner).toBe(true);
  });

  it("grupo: marca quando a leva é só papo dos outros (ninguém chamou ela)", () => {
    const inbox = new DeferredInbox(null);
    inbox.append("g:1", { userId: "u1", pushName: "Kzer0", message: "É eu te enforcando", isGroup: true, isDirectMention: false, groupAddressKind: "bystander" });
    inbox.append("g:1", { userId: "u1", pushName: "Kzer0", message: "Calma lá fufu", isGroup: true, isDirectMention: false, groupAddressKind: "window" });
    expect(inbox.flush("g:1").sideTalkOnly).toBe(true);

    inbox.append("g:2", { userId: "u1", pushName: "Kzer0", message: "Mas aí", isGroup: true, isDirectMention: false, groupAddressKind: "bystander" });
    inbox.append("g:2", { userId: "u1", pushName: "Kzer0", message: "@teto e aí?", isGroup: true, isDirectMention: true, groupAddressKind: "mention" });
    expect(inbox.flush("g:2").sideTalkOnly).toBe(false);

    inbox.append("pv", { userId: "u2", pushName: "Ana", message: "oi", isGroup: false });
    expect(inbox.flush("pv").sideTalkOnly).toBe(false);
  });
});
