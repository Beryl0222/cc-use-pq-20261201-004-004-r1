import { conflict, invalid, Problem } from "../errors.js";
import { fields, fingerprint, labelText } from "../input.js";
import { prepareText } from "../language/text.js";
import type { Question, Revision } from "../editing/question.js";
import {
  readQuantityAnnotation,
  type Mention,
  type QuantityAnnotation,
  type QuantityDecision,
  type QuantityVote,
} from "./model.js";

export type QuantityState = "awaiting_review" | "awaiting_second" | "disputed" | "decided";

export function quantityState(votes: readonly QuantityVote[], decision?: QuantityDecision): QuantityState {
  if (decision) {
    return "decided";
  }
  switch (votes.length) {
    case 0: return "awaiting_review";
    case 1: return "awaiting_second";
    default: return "disputed";
  }
}

function checkQuantityTarget(
  data: { version?: unknown; revision?: unknown },
  question: Question,
  revision: Revision,
  actor: string,
): void {
  // 投票本身会推进版本，因此只核对修订号，版本号由客户端用于检测修订外的并发改动。
  if (typeof data.version !== "number" || !Number.isSafeInteger(data.version) || data.version < 1) {
    invalid("version 须为正整数");
  }
  if (data.revision !== revision.number) {
    conflict("stale_revision", "仅可办理最新修订的数量工作底稿");
  }
  if (question.withdrawn) {
    conflict("withdrawn", "已撤回的问句不接受数量审校");
  }
  if (actor === question.author || actor === revision.actor) {
    throw new Problem(403, "reviewer_conflict", "录入者与当前修订者不能审校该数量底稿");
  }
}

export function receiveQuantityVote(
  value: unknown,
  actor: string,
  question: Question,
  revision: Revision,
  votes: readonly QuantityVote[],
  decision?: QuantityDecision,
): { vote: QuantityVote; agreement?: QuantityDecision } {
  const data = fields(value, ["version", "revision", "annotation"]);
  checkQuantityTarget(data, question, revision, actor);
  if (decision || votes.length >= 2) {
    conflict("voting_closed", "数量盲审已结束");
  }
  if (votes.some((vote) => vote.actor === actor)) {
    conflict("already_reviewed", "每人仅可提交一次数量审阅");
  }
  const annotation = readQuantityAnnotation(data.annotation, revision.text);
  const vote: QuantityVote = { actor, annotation };
  const previous = votes[0];
  if (previous && fingerprint(previous.annotation) === fingerprint(annotation)) {
    const agreement: QuantityDecision = {
      annotation,
      method: "agreement",
      reviewers: [previous.actor, actor],
      adjudicator: null,
      note: null,
      inheritedFrom: null,
    };
    return { vote, agreement };
  }
  return { vote };
}

export function adjudicateQuantity(
  value: unknown,
  actor: string,
  question: Question,
  revision: Revision,
  votes: readonly QuantityVote[],
  decision?: QuantityDecision,
): QuantityDecision {
  const data = fields(value, ["version", "revision", "annotation", "note"]);
  checkQuantityTarget(data, question, revision, actor);
  if (quantityState(votes, decision) !== "disputed") {
    conflict("no_dispute", "仅双人数量审阅不一致时可裁决");
  }
  if (votes.some((vote) => vote.actor === actor)) {
    throw new Problem(403, "adjudicator_conflict", "裁决人须独立于两名数量审阅人");
  }
  return {
    annotation: readQuantityAnnotation(data.annotation, revision.text),
    method: "adjudication",
    reviewers: votes.map((vote) => vote.actor),
    adjudicator: actor,
    note: labelText(data.note, "数量裁决理由", 500),
    inheritedFrom: null,
  };
}

export interface CarryResult {
  decision: QuantityDecision;
  // 文字未动、数值可继续核对的数量。
  kept: Mention[];
  // 依赖旧归属、需要重新获得依据的关联与推断。
  suspendedRelations: string[];
  suspendedDerivations: string[];
}

// 归属更正：数值文字未动的提及继续核对；引用被更正对象的关联与推断悬置，保留记录但不再作为依据。
export function carryQuantityDecision(
  value: unknown,
  actor: string,
  from: Revision,
  to: Revision,
  decision: QuantityDecision | undefined,
): CarryResult {
  if (!decision) {
    conflict("no_decision", "尚无可承接的数量审校决定");
  }
  if (decision.reviewers.includes(actor) || actor === decision.adjudicator) {
    conflict("carry_conflict", "原审阅人或裁决人修改稿件后需重新审阅数量底稿");
  }
  const data = fields(value, ["reattributedObjectIds"]);
  if (!Array.isArray(data.reattributedObjectIds) || data.reattributedObjectIds.length === 0) {
    invalid("归属更正须指明至少一个被更正的对象编号");
  }
  const reattributed = new Set(data.reattributedObjectIds.map((entry) => String(entry)));
  if (prepareText(from.text).tokens.join("") !== prepareText(to.text).tokens.join("")) {
    conflict("text_changed", "仅原文归一化结果相同的修订可承接数量决定；文字改动请重新审阅");
  }
  const annotation = readQuantityAnnotation(decision.annotation, to.text);
  const affected = new Set(
    annotation.mentions
      .filter((mention) => mention.referent.objectId !== null && reattributed.has(mention.referent.objectId))
      .map((mention) => mention.mentionId),
  );
  const kept = annotation.mentions.filter((mention) => !affected.has(mention.mentionId));
  const suspendedRelations = annotation.relations
    .filter((relation) => affected.has(relation.fromMentionId) || affected.has(relation.toMentionId))
    .map((relation) => relation.relationId);
  const suspendedRelationSet = new Set(suspendedRelations);
  const suspendedDerivations = annotation.derivations
    .filter((derivation) =>
      derivation.inputMentionIds.some((mentionId) => affected.has(mentionId))
      || (derivation.resultMentionId !== null && affected.has(derivation.resultMentionId)))
    .map((derivation) => derivation.derivationId);
  const next: QuantityAnnotation = {
    mentions: annotation.mentions,
    relations: annotation.relations.map((relation) =>
      suspendedRelationSet.has(relation.relationId) ? { ...relation, basis: appendSuspension(relation.basis) } : relation),
    derivations: annotation.derivations.map((derivation) =>
      suspendedDerivations.includes(derivation.derivationId)
        ? { ...derivation, basis: appendSuspension(derivation.basis) }
        : derivation),
    note: annotation.note,
  };
  return {
    decision: {
      ...decision,
      annotation: next,
      method: "carry",
      inheritedFrom: from.number,
    },
    kept,
    suspendedRelations,
    suspendedDerivations,
  };
}

function appendSuspension(basis: string | null): string {
  const marker = "【已悬置：归属更正后需重新取得依据】";
  return basis ? `${basis} ${marker}` : marker;
}
