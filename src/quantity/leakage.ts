import { compare } from "../input.js";
import type { Mention, QuantityAnnotation, QuantityDecision } from "./model.js";
import { chainKey, factKey } from "./model.js";
import type { Partition } from "../publication/split.js";

export type ExtractionStatus = "independent" | "repeat_knowledge";
export type DerivationStatus = "independent" | "repeat_knowledge" | "needs_relation" | "insufficient_evidence";
export type LinkKind = "shared_fact" | "restatement" | "coincidental_value";

interface LedgerEntry {
  itemId: string;
  revision: number;
  decision: QuantityDecision;
  release: string;
  issuedAt: string;
}

interface CandidateEntry {
  itemId: string;
  revision: number;
  decision: QuantityDecision;
  partition: Partition;
}

export interface MentionVerdict {
  itemId: string;
  mentionId: string;
  role: Mention["role"];
  status: ExtractionStatus;
  coveredBy: { itemId: string; release: string } | null;
  sharedFactItems: string[];
}

export interface DerivationVerdict {
  itemId: string;
  derivationId: string;
  op: string;
  status: DerivationStatus;
  // 已在训练侧出现过的同一推断链。
  repeatedFrom: { itemId: string; release: string } | null;
  // 已能在训练侧找到的成员事实。
  availableInputs: string[];
  // 还缺关联或证据的成员事实。
  missingInputs: string[];
}

export interface QuantityLink {
  left: string;
  right: string;
  kind: LinkKind;
  sharedFactKeys: string[];
}

export interface ItemQuantityReport {
  itemId: string;
  revision: number;
  partition: Partition;
  extraction: { independent: number; repeatKnowledge: number; verdicts: MentionVerdict[] };
  derivation: { independent: number; blocked: number; verdicts: DerivationVerdict[] };
  links: QuantityLink[];
}

export interface QuantityLeakageReport {
  rules: string;
  trainItems: number;
  holdoutItems: number;
  extractionHoldoutReady: string[];
  derivationHoldoutReady: string[];
  blocked: { itemId: string; reasons: DerivationStatus[] }[];
  items: ItemQuantityReport[];
}

export const QUANTITY_SPLIT_RULES = "quantity-evidence-v1";

function factsOf(annotation: QuantityAnnotation): Map<string, Mention> {
  const facts = new Map<string, Mention>();
  for (const mention of annotation.mentions) {
    const key = factKey(mention);
    if (key) {
      facts.set(key, mention);
    }
  }
  return facts;
}

function chainsOf(annotation: QuantityAnnotation): Map<string, string> {
  const chains = new Map<string, string>();
  for (const derivation of annotation.derivations) {
    chains.set(chainKey(derivation), derivation.derivationId);
  }
  return chains;
}

// 数值相同但对象/时点/范围不同：只是碰巧同值，不构成共用推断素材。
function coincidental(left: Mention, right: Mention): boolean {
  if (left.value !== right.value || left.unitId !== right.unitId) {
    return false;
  }
  const a = left.referent;
  const b = right.referent;
  return a.objectId !== b.objectId || a.time !== b.time || a.scope !== b.scope;
}

export function analyzeQuantityLeakage(
  ledger: readonly LedgerEntry[],
  candidates: readonly CandidateEntry[],
): QuantityLeakageReport {
  // 同一次发行内部，训练侧材料也互相构成已见知识，按事实/链登记出处题目。
  const trainInPlan = candidates.filter((entry) => entry.partition === "train");
  const planFactSources = new Map<string, string>();
  const planChainSources = new Map<string, string>();
  for (const entry of trainInPlan) {
    for (const mention of entry.decision.annotation.mentions) {
      const key = factKey(mention);
      if (key && !planFactSources.has(key)) {
        planFactSources.set(key, entry.itemId);
      }
    }
    for (const derivation of entry.decision.annotation.derivations) {
      const key = chainKey(derivation);
      if (!planChainSources.has(key)) {
        planChainSources.set(key, entry.itemId);
      }
    }
  }

  // 判定某题的已见知识时排除它自身：同一题目不能把自己的事实或推断链算作重复来源。
  const factSourceFor = (itemId: string, key: string) => {
    const ledgerSource = ledger.find((entry) =>
      entry.itemId !== itemId && entry.decision.annotation.mentions.some((mention) => factKey(mention) === key));
    if (ledgerSource) {
      return { itemId: ledgerSource.itemId, release: ledgerSource.release };
    }
    const planSource = planFactSources.get(key);
    if (planSource && planSource !== itemId) {
      return { itemId: planSource, release: "(本次训练侧)" };
    }
    return null;
  };
  const chainSourceFor = (itemId: string, key: string) => {
    const ledgerSource = ledger.find((entry) =>
      entry.itemId !== itemId && entry.decision.annotation.derivations.some((derivation) => chainKey(derivation) === key));
    if (ledgerSource) {
      return { itemId: ledgerSource.itemId, release: ledgerSource.release };
    }
    const planSource = planChainSources.get(key);
    if (planSource && planSource !== itemId) {
      return { itemId: planSource, release: "(本次训练侧)" };
    }
    return null;
  };

  const items: ItemQuantityReport[] = [];
  const blocked: QuantityLeakageReport["blocked"] = [];
  const extractionHoldoutReady: string[] = [];
  const derivationHoldoutReady: string[] = [];

  for (const candidate of candidates) {
    const annotation = candidate.decision.annotation;
    const mentionById = new Map(annotation.mentions.map((mention) => [mention.mentionId, mention]));
    const verdicts: MentionVerdict[] = [];
    let repeatKnowledge = 0;

    for (const mention of annotation.mentions) {
      const key = factKey(mention);
      const covered = key ? factSourceFor(candidate.itemId, key) : null;
      const sharedFactItems: string[] = [];
      if (candidate.partition === "holdout" && key) {
        for (const other of candidates) {
          if (other.itemId === candidate.itemId) {
            continue;
          }
          const otherFacts = factsOf(other.decision.annotation);
          if (otherFacts.has(key)) {
            sharedFactItems.push(other.itemId);
          }
        }
      }
      const status: ExtractionStatus = covered ? "repeat_knowledge" : "independent";
      if (status === "repeat_knowledge") {
        repeatKnowledge++;
      }
      verdicts.push({
        itemId: candidate.itemId,
        mentionId: mention.mentionId,
        role: mention.role,
        status,
        coveredBy: covered,
        sharedFactItems: [...new Set(sharedFactItems)].sort(compare),
      });
    }

    const derivationVerdicts: DerivationVerdict[] = [];
    let blockedCount = 0;
    for (const derivation of annotation.derivations) {
      const chain = chainKey(derivation);
      const repeated = chainSourceFor(candidate.itemId, chain);
      const availableInputs: string[] = [];
      const missingInputs: string[] = [];
      for (const mentionId of derivation.inputMentionIds) {
        const mention = mentionById.get(mentionId)!;
        const key = factKey(mention);
        if (key && factSourceFor(candidate.itemId, key)) {
          availableInputs.push(mentionId);
        } else {
          missingInputs.push(mentionId);
        }
      }
      let status: DerivationStatus;
      if (repeated) {
        // 同一条完整推断链已发放：换一条证据链或换单位都不能算新的独立证据。
        status = "repeat_knowledge";
      } else if (missingInputs.length === 0) {
        // 成员事实都已在训练侧，但推断所需的关联尚未发放：只差关联，保留登记但不能出结果。
        status = "needs_relation";
      } else if (!derivation.basis) {
        // 单位、量纲或包含关系不足以支持推导：保留有依据的单个数量，推断标记证据不足。
        status = "insufficient_evidence";
      } else {
        // 已领材料无法确定该题所求的量；共享部分事实不削弱其独立资格。
        status = "independent";
      }
      if (status !== "independent") {
        blockedCount++;
      }
      derivationVerdicts.push({
        itemId: candidate.itemId,
        derivationId: derivation.derivationId,
        op: derivation.op,
        status,
        repeatedFrom: repeated,
        availableInputs: [...availableInputs].sort(),
        missingInputs: [...missingInputs].sort(),
      });
    }

    // 跨题链接：共用事实、源问法复述、碰巧同值。
    const links: QuantityLink[] = [];
    if (candidate.partition === "holdout") {
      for (const other of candidates) {
        if (other.itemId >= candidate.itemId) {
          continue;
        }
        const shared: string[] = [];
        const ownFacts = factsOf(annotation);
        const otherFacts = factsOf(other.decision.annotation);
        for (const key of ownFacts.keys()) {
          if (otherFacts.has(key)) {
            shared.push(key);
          }
        }
        let kind: LinkKind | null = null;
        if (shared.length > 0) {
          kind = "shared_fact";
        } else {
          for (const left of annotation.mentions) {
            for (const right of other.decision.annotation.mentions) {
              if (coincidental(left, right)) {
                kind = "coincidental_value";
              }
            }
          }
        }
        if (kind) {
          links.push({ left: other.itemId, right: candidate.itemId, kind, sharedFactKeys: shared.sort() });
        }
      }
      // 同一问法家族的复述（相同规整问句由发行分组的 canonical 关系另行表达，这里只标记源问法复述线索）。
      const ownChains = chainsOf(annotation);
      for (const other of candidates) {
        if (other.itemId >= candidate.itemId) {
          continue;
        }
        for (const [key] of ownChains) {
          if (chainsOf(other.decision.annotation).has(key)) {
            if (!links.some((link) => link.left === other.itemId && link.right === candidate.itemId)) {
              links.push({ left: other.itemId, right: candidate.itemId, kind: "restatement", sharedFactKeys: [] });
            }
          }
        }
      }
    }

    const independentExtractions = verdicts.filter((verdict) => verdict.status === "independent").length;
    const independentDerivations = derivationVerdicts.filter((verdict) => verdict.status === "independent").length;
    if (candidate.partition === "holdout") {
      if (independentExtractions > 0) {
        extractionHoldoutReady.push(candidate.itemId);
      }
      if (independentDerivations > 0) {
        derivationHoldoutReady.push(candidate.itemId);
      }
      const reasons = [...new Set(derivationVerdicts.map((verdict) => verdict.status).filter((status) => status !== "independent"))];
      if (reasons.length > 0) {
        blocked.push({ itemId: candidate.itemId, reasons });
      }
    }

    items.push({
      itemId: candidate.itemId,
      revision: candidate.revision,
      partition: candidate.partition,
      extraction: {
        independent: independentExtractions,
        repeatKnowledge,
        verdicts,
      },
      derivation: {
        independent: independentDerivations,
        blocked: blockedCount,
        verdicts: derivationVerdicts,
      },
      links: links.sort((left, right) => compare(left.left + left.right, right.left + right.right)),
    });
  }

  return {
    rules: QUANTITY_SPLIT_RULES,
    trainItems: trainInPlan.length,
    holdoutItems: candidates.length - trainInPlan.length,
    extractionHoldoutReady: extractionHoldoutReady.sort(compare),
    derivationHoldoutReady: derivationHoldoutReady.sort(compare),
    blocked: blocked.sort((left, right) => compare(left.itemId, right.itemId)),
    items: items.sort((left, right) => compare(left.itemId, right.itemId)),
  };
}
