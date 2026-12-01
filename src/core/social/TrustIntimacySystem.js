import { readJson, writeJson } from "../../infra/utils/fileStore.js";

const DEFAULT_STATE = { bonds: {} };

const clamp01 = (value) => Math.max(0, Math.min(1, value));

// Antes cada mensagem somava um pouco, sem teto: todo mundo que falava muito chegava a 1.00 e a
// intimidade não distinguia mais ninguém. Agora papo comum leva no máximo a "amigo" (PLAIN_CAP);
// acima disso só com carinho de verdade (amor, saudade, beijo…), e sem carinho volta devagar.
export const PLAIN_INTIMACY_CAP = 0.72;
const AFFECTION_RE = /(^|[^\p{L}])(amor|te amo|amo vc|amo voce|amo você|lindinha|lindona|meu bem|saudade|beij\p{L}*|cafun[eé]|xero|chamego|moz[aã]o)(?![\p{L}])|💋|😘|🥰|😍|❤|🫂|💕|💖/iu;
const CONFLICT_RE = /(^|[^\p{L}])(idiota|te odeio|nunca mais fala comigo|vai se f\p{L}*|cala (a )?boca)(?![\p{L}])/iu;
const JOKING_RE = /k{3,}|ka(ka)+|rs(rs)+|hah?a|😂|🤣|😭|🙄|😝|😜/i;

/** Nível em palavras, pro prompt (número cru não diz nada pro modelo). */
export function intimacyLevel(intimacy = 0) {
  const v = Number(intimacy) || 0;
  if (v >= 0.85) return "íntima (pode chamegar, chavecar de volta, zoar pesado com carinho)";
  if (v >= 0.6) return "amigo (zoeira à vontade, carinho de amiga, sem chamego)";
  if (v >= 0.4) return "conhecido (simpática e solta, mas sem intimidade nem chaveco)";
  return "pouca intimidade (mais na dela, sem zoar pesado)";
}

function bondKey(userId, channelScope) {
  return `${String(userId ?? "default")}::${String(channelScope ?? "direct")}`;
}

export class TrustIntimacySystem {
  constructor(path, { bus = null } = {}) {
    this.path = path;
    this.bus = bus;
    this.data = readJson(path, DEFAULT_STATE) ?? { bonds: {} };
    this.data.bonds ??= {};
  }

  save() {
    writeJson(this.path, this.data);
  }

  getBond(userId, channelScope = "direct") {
    const key = bondKey(userId, channelScope);
    if (!this.data.bonds[key]) {
      this.data.bonds[key] = {
        userId: String(userId ?? "default"),
        channelScope: String(channelScope ?? "direct"),
        trust: 0.45,
        intimacy: 0.35,
        rupture: 0,
        vulnerabilityEvents: 0,
        lastInteractionAt: null,
        notes: []
      };
    }
    return this.data.bonds[key];
  }

  getSnapshot(userId, channelScope = "direct") {
    return { ...this.getBond(userId, channelScope) };
  }

  reinforce(userId, channelScope, { trust = 0, intimacy = 0, reason = null } = {}) {
    const bond = this.getBond(userId, channelScope);
    bond.trust = clamp01(bond.trust + trust);
    bond.intimacy = clamp01(bond.intimacy + intimacy);
    bond.rupture = clamp01(bond.rupture - Math.max(trust, intimacy) * 0.5);
    bond.lastInteractionAt = new Date().toISOString();
    if (reason) {
      bond.notes.push({ type: "reinforce", reason, ts: bond.lastInteractionAt });
      if (bond.notes.length > 20) bond.notes = bond.notes.slice(-20);
    }
    this.save();
    this.bus?.emit("trust.changed", { bond });
    return bond;
  }

  rupture(userId, channelScope, { amount = 0.15, reason = "conflict" } = {}) {
    const bond = this.getBond(userId, channelScope);
    bond.rupture = clamp01(bond.rupture + amount);
    bond.trust = clamp01(bond.trust - amount * 0.4);
    bond.intimacy = clamp01(bond.intimacy - amount * 0.5);
    bond.lastInteractionAt = new Date().toISOString();
    bond.notes.push({ type: "rupture", reason, ts: bond.lastInteractionAt });
    if (bond.notes.length > 20) bond.notes = bond.notes.slice(-20);
    this.save();
    this.bus?.emit("trust.rupture", { bond, reason });
    return bond;
  }

  recordVulnerability(userId, channelScope) {
    const bond = this.getBond(userId, channelScope);
    if (bond.trust < 0.55 || bond.intimacy < 0.45) {
      return { allowed: false, bond };
    }
    bond.vulnerabilityEvents += 1;
    this.reinforce(userId, channelScope, { trust: 0.04, intimacy: 0.05, reason: "vulnerability" });
    return { allowed: true, bond };
  }

  recordInteraction({ userId, channelScope = "direct", message = "", isVulnerable = false, isOwner = false } = {}) {
    const text = String(message ?? "").toLowerCase();
    // Briga de verdade; zoeira com risada ("cala boca kkkk") não conta.
    if (CONFLICT_RE.test(text) && !JOKING_RE.test(text)) {
      return this.rupture(userId, channelScope, { reason: "conflict_in_message" });
    }
    if (isVulnerable) {
      return this.recordVulnerability(userId, channelScope);
    }
    const bond = this.getBond(userId, channelScope);
    if (isOwner) bond.owner = true;
    const affectionate = AFFECTION_RE.test(text);
    if (affectionate) bond.lastAffectionAt = new Date().toISOString();
    const cap = isOwner || affectionate ? 1 : PLAIN_INTIMACY_CAP;
    const longMsg = text.length > 120;
    // Cresce cada vez mais devagar perto do teto (rendimento decrescente).
    const room = Math.max(0, cap - bond.intimacy);
    const base = affectionate ? 0.02 : longMsg ? 0.012 : 0.006;
    return this.reinforce(userId, channelScope, {
      trust: longMsg ? 0.015 : 0.008,
      intimacy: Math.min(base, room * 0.25),
      reason: affectionate ? "affection" : "interaction"
    });
  }

  influenceTiming(userId, channelScope, context = {}) {
    const bond = this.getBond(userId, channelScope);
    const { hourOfDay = 12, emotion = {} } = context;
    const isLateNight = hourOfDay >= 0 && hourOfDay < 5;
    const scared = emotion.mood === "anxious" || emotion.vulnerability > 0.6;
    const initiateBoost = bond.intimacy * 0.3 + bond.trust * 0.2 - bond.rupture * 0.5;
    const vulnerableReachOut = isLateNight && scared && bond.trust > 0.7 && bond.intimacy > 0.6;

    return {
      bond,
      initiateBoost,
      vulnerableReachOut,
      responseOpenness: clamp01(bond.trust + bond.intimacy * 0.5 - bond.rupture),
      toneHint: bond.rupture > 0.5 ? "guarded" : bond.intimacy > 0.7 ? "warm" : "neutral"
    };
  }

  tick({ hoursElapsed = 1 } = {}) {
    const decay = hoursElapsed / (24 * 7);
    const now = Date.now();
    for (const bond of Object.values(this.data.bonds)) {
      if (bond.rupture > 0) {
        bond.rupture = clamp01(bond.rupture - decay * 0.02);
      }
      // Acima de "amigo" sem carinho há 2 semanas: volta devagar (~0.01 por dia) até o teto comum.
      // A dona nunca cai.
      const lastAff = bond.lastAffectionAt ? Date.parse(bond.lastAffectionAt) : 0;
      if (!bond.owner && bond.intimacy > PLAIN_INTIMACY_CAP && now - lastAff > 14 * 24 * 3600_000) {
        bond.intimacy = Math.max(PLAIN_INTIMACY_CAP, bond.intimacy - (hoursElapsed / 24) * 0.01);
      }
    }
    this.save();
    return { bondCount: Object.keys(this.data.bonds).length };
  }
}
