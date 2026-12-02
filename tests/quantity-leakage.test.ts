import assert from "node:assert/strict";
import test from "node:test";
import { analyzeQuantityLeakage } from "../src/quantity/leakage.js";
import type { QuantityDecision, QuantityAnnotation, Mention } from "../src/quantity/model.js";

function mention(id: string, objectId: string, value: string, unitId: string): Mention {
  return {
    mentionId: id,
    role: "measured",
    modifier: "exact",
    span: { start: 0, end: 1 },
    quote: "x",
    literal: value,
    value,
    unitId,
    lowerLiteral: null,
    upperLiteral: null,
    referent: { objectId, objectLabel: objectId, time: null, scope: null },
  };
}

function decision(itemId: string, annotation: QuantityAnnotation, release: string) {
  const doc: QuantityDecision = {
    annotation,
    method: "agreement",
    reviewers: ["a", "b"],
    adjudicator: null,
    note: null,
    inheritedFrom: null,
  };
  return { itemId, revision: 1, decision: doc, release, issuedAt: "2026-01-01" };
}

test("累积台账识别跨发行的重复事实与推断，单位换写不产生新事实", () => {
  // 第一次发行：rock-x 的毫克事实与换算链进入训练侧。
  const firstLedger = [
    decision("train-1", {
      mentions: [mention("m1", "rock-x", "85.5", "mg")],
      relations: [],
      derivations: [
        { derivationId: "d1", op: "convert", inputMentionIds: ["m1"], resultMentionId: null, resultLabel: "克值", basis: "换写" },
      ],
      note: null,
    }, "rel-1"),
  ];

  // 第二次发行计划：留出题用克复述同一事实、同一条换算链。
  const holdoutAnnotation: QuantityAnnotation = {
    mentions: [{ ...mention("m1", "rock-x", "0.0855", "g") }],
    relations: [],
    derivations: [
      { derivationId: "d1", op: "convert", inputMentionIds: ["m1"], resultMentionId: null, resultLabel: "克值", basis: "反向换写" },
    ],
    note: null,
  };

  const report = analyzeQuantityLeakage(firstLedger, [
    { itemId: "hold-1", revision: 1, decision: {
      annotation: holdoutAnnotation, method: "adjudication", reviewers: [], adjudicator: "j", note: null, inheritedFrom: null,
    }, partition: "holdout" },
  ]);

  const item = report.items[0]!;
  // 同一对象、同一量纲、等值换写：事实被台账覆盖。
  assert.equal(item.extraction.verdicts[0]?.status, "repeat_knowledge");
  assert.equal(item.extraction.verdicts[0]?.coveredBy?.itemId, "train-1");
  // 同一条换算链（成员、操作、结论标签一致）判重复，换单位不构成新证据。
  assert.equal(item.derivation.verdicts[0]?.status, "repeat_knowledge");
});

test("共享基础事实但所求量无法确定时保留独立资格，数值巧合不算共用素材", () => {
  const ledger = [
    decision("train-1", {
      mentions: [mention("m1", "rock-x", "85.5", "mg")],
      relations: [],
      derivations: [],
      note: null,
    }, "rel-1"),
  ];

  // 留出题：rock-x 与新对象 rock-y 求合计，组合量在训练材料中无法确定。
  const annotation: QuantityAnnotation = {
    mentions: [
      mention("m1", "rock-x", "85.5", "mg"),
      mention("m2", "rock-y", "85.5", "mg"),
    ],
    relations: [
      { relationId: "r1", kind: "component_of", fromMentionId: "m1", toMentionId: "m3", basis: "合计" },
      { relationId: "r2", kind: "component_of", fromMentionId: "m2", toMentionId: "m3", basis: "合计" },
    ],
    derivations: [
      { derivationId: "d1", op: "sum", inputMentionIds: ["m1", "m2"], resultMentionId: "m3", resultLabel: null, basis: "组合" },
    ],
    note: null,
  };

  const report = analyzeQuantityLeakage(ledger, [
    { itemId: "hold-2", revision: 1, decision: {
      annotation, method: "agreement", reviewers: [], adjudicator: null, note: null, inheritedFrom: null,
    }, partition: "holdout" },
  ]);
  const item = report.items[0]!;
  // rock-x 事实重复，但 rock-y 是新事实，组合推断独立。
  assert.equal(item.extraction.repeatKnowledge, 1);
  assert.equal(item.extraction.independent, 1);
  assert.equal(item.derivation.verdicts[0]?.status, "independent");
  assert.deepEqual(item.derivation.verdicts[0]?.missingInputs, ["m2"]);
  assert.ok(report.derivationHoldoutReady.includes("hold-2"));
});
