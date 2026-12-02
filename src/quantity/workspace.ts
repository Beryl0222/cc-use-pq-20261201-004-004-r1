import { conflict, missing, Problem } from "../errors.js";
import { fields } from "../input.js";
import type { Corpus } from "../storage/corpus.js";
import type { Actor } from "../editing/workspace.js";
import type { Question, Revision } from "../editing/question.js";
import { scanQuantities } from "../language/quantity-scan.js";
import {
  adjudicateQuantity,
  carryQuantityDecision,
  quantityState,
  receiveQuantityVote,
} from "./review.js";
import type { QuantityDecision, QuantityVote } from "./model.js";
import { analyzeQuantityLeakage, type QuantityLeakageReport } from "./leakage.js";
import type { Partition } from "../publication/split.js";

interface Page {
  after: string;
  limit: number;
}

export class QuantityWorkspace {
  constructor(private readonly corpus: Corpus) {}

  private question(itemId: string): Question {
    return this.corpus.question(itemId) ?? missing("问句");
  }

  private revision(itemId: string, number?: number): Revision {
    const question = this.question(itemId);
    return this.corpus.revision(itemId, number ?? question.latest) ?? missing("该修订");
  }

  // 识别可供复核的数量表达及其在原句中的位置，馆员可在此基础上调整后提交底稿。
  scan(itemId: string, value: unknown) {
    const data = fields(value, [], ["revision"]);
    const revision = this.revision(itemId, data.revision === undefined ? undefined : Number(data.revision));
    return {
      itemId,
      revision: revision.number,
      text: revision.text,
      candidates: scanQuantities(revision.text),
    };
  }

  detail(itemId: string, revisionNumber: number | undefined, actor: Actor) {
    const question = this.question(itemId);
    const revision = this.revision(itemId, revisionNumber ?? question.latest);
    const decision = this.corpus.quantityDecision(itemId, revision.number);
    const votes = this.corpus.quantityVotes(itemId, revision.number);
    const carry = this.corpus.quantityCarry(itemId, revision.number);
    const visible = actor.role === "adjudicator" && votes.length === 2
      ? votes
      : votes.filter((vote) => vote.actor === actor.id);
    return {
      itemId,
      revision: revision.number,
      version: question.version,
      state: quantityState(votes, decision),
      voteCount: votes.length,
      votes: visible,
      decision: decision ?? null,
      carry: carry ?? null,
      scan: scanQuantities(revision.text),
    };
  }

  vote(itemId: string, value: unknown, actor: Actor) {
    const question = this.question(itemId);
    const revision = this.revision(itemId, question.latest);
    const votes = this.corpus.quantityVotes(itemId, revision.number);
    const decision = this.corpus.quantityDecision(itemId, revision.number);
    const { vote, agreement } = receiveQuantityVote(value, actor.id, question, revision, votes, decision);
    this.corpus.addQuantityVote(itemId, revision.number, votes.length + 1, vote);
    if (agreement) {
      this.corpus.addQuantityDecision(itemId, revision.number, agreement);
    }
    const next = this.corpus.quantityVotes(itemId, revision.number);
    return {
      version: question.version + 1,
      revision: revision.number,
      state: quantityState(next, agreement ?? decision),
    };
  }

  decide(itemId: string, value: unknown, actor: Actor) {
    const question = this.question(itemId);
    const revision = this.revision(itemId, question.latest);
    const votes = this.corpus.quantityVotes(itemId, revision.number);
    const decision = this.corpus.quantityDecision(itemId, revision.number);
    const adjudicated = adjudicateQuantity(value, actor.id, question, revision, votes, decision);
    this.corpus.addQuantityDecision(itemId, revision.number, adjudicated);
    return {
      version: question.version + 1,
      revision: revision.number,
      state: "decided" as const,
      decision: adjudicated,
    };
  }

  // 归属更正：提交被更正对象编号；文字未动的数值继续核对，依赖旧归属的关联与推断悬置。
  carry(itemId: string, value: unknown, actor: Actor) {
    const question = this.question(itemId);
    const latest = this.revision(itemId, question.latest);
    const parentNumber = latest.parent;
    if (parentNumber === null) {
      conflict("not_a_revision", "首版修订没有可承接的数量决定");
    }
    const parent = this.revision(itemId, parentNumber);
    const previous = this.corpus.quantityDecision(itemId, parent.number);
    const result = carryQuantityDecision(value, actor.id, parent, latest, previous);
    this.corpus.addQuantityDecision(itemId, latest.number, result.decision);
    this.corpus.addQuantityCarry(itemId, latest.number, parent.number, result);
    return {
      version: question.version + 1,
      revision: latest.number,
      state: "decided" as const,
      ...result,
    };
  }

  queue(options: Page & { taxonomy?: string }, actor: Actor) {
    if (actor.role !== "reviewer" && actor.role !== "adjudicator") {
      throw new Problem(403, "forbidden", "该角色没有数量审校队列");
    }
    const limit = options.limit + 1;
    const questions = this.corpus.taxonomyQuestions(options.taxonomy ?? "", options.after, limit);
    const entries = [];
    for (const question of questions) {
      const revision = this.revision(question.id, question.latest);
      if (question.withdrawn || this.corpus.quantityDecision(question.id, revision.number)) {
        continue;
      }
      const votes = this.corpus.quantityVotes(question.id, revision.number);
      if (votes.some((vote) => vote.actor === actor.id)) {
        continue;
      }
      if (actor.role === "reviewer" && votes.length >= 2) {
        continue;
      }
      if (actor.role === "adjudicator" && votes.length !== 2) {
        continue;
      }
      entries.push({
        itemId: question.id,
        revision: revision.number,
        version: question.version,
        taxonomy: revision.taxonomy,
        text: revision.text,
        voteCount: votes.length,
      });
    }
    const items = entries.slice(0, options.limit);
    return { items, next: entries.length > options.limit ? items.at(-1)!.itemId : null };
  }

  // 发行前的数量独立性分析：台账为历次训练侧发行加本次训练侧计划。
  leakage(taxonomyId: string, plan: { rows: { itemId: string; revision: number; partition: Partition }[] }): QuantityLeakageReport {
    const candidates = [];
    for (const row of plan.rows) {
      const decision = this.corpus.quantityDecision(row.itemId, row.revision);
      if (!decision) {
        continue;
      }
      candidates.push({ itemId: row.itemId, revision: row.revision, decision, partition: row.partition });
    }
    const ledger = this.corpus.trainingLedger(taxonomyId);
    return analyzeQuantityLeakage(ledger, candidates);
  }

  lineage(itemId: string, options: Page) {
    this.question(itemId);
    const rows = this.corpus.quantityIssuances(itemId, options.after, options.limit + 1);
    return {
      items: rows.slice(0, options.limit),
      next: rows.length > options.limit ? rows.at(-1)!.release : null,
    };
  }
}

export function quantityPage(query: Record<string, string>): Page {
  const limit = query.limit === undefined ? 25 : Number(query.limit);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new Problem(422, "invalid_input", "每页数量须为 1 至 100 的整数");
  }
  return { after: query.after ?? "", limit };
}

export type { QuantityDecision, QuantityVote };
