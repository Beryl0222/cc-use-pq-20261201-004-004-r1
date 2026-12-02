import assert from "node:assert/strict";
import test from "node:test";
import { session, taxonomy, accounts, item, phrase } from "./support.js";
import type { Mention, QuantityAnnotation, Relation, Derivation } from "../src/quantity/model.js";
import type { QuantityLeakageReport } from "../src/quantity/leakage.js";

const measureTaxonomy = {
  ...taxonomy,
  id: "mass-science",
  intents: [
    { id: "measure", name: "展出量", description: "询问重量", required: ["requested"], permitted: ["subject", "requested", "qualifier"] },
    { id: "admission", name: "入馆方式", description: "询问预约", required: ["requested"], permitted: ["subject", "requested", "qualifier"] },
  ],
};

function spanOf(text: string, quote: string) {
  const start = text.indexOf(quote);
  assert.ok(start >= 0, quote);
  return { start, end: start + quote.length };
}

function measured(
  text: string,
  mentionId: string,
  quote: string,
  literal: string,
  unitId: string,
  objectId: string,
  extra: Partial<Mention> = {},
): Mention {
  const span = spanOf(text, quote);
  return {
    mentionId,
    role: "measured",
    modifier: "exact",
    span,
    quote,
    literal,
    value: literal,
    unitId,
    lowerLiteral: null,
    upperLiteral: null,
    referent: { objectId, objectLabel: objectId, time: null, scope: null },
    ...extra,
  };
}

function unknownMention(text: string, mentionId: string, quote: string, objectId: string | null): Mention {
  const span = spanOf(text, quote);
  return {
    mentionId,
    role: "unknown",
    modifier: "exact",
    span,
    quote,
    literal: null,
    value: null,
    unitId: null,
    lowerLiteral: null,
    upperLiteral: null,
    referent: { objectId, objectLabel: objectId, time: null, scope: null },
  };
}

function annotation(mentions: Mention[], relations: Relation[] = [], derivations: Derivation[] = [], note: string | null = null): QuantityAnnotation {
  return { mentions, relations, derivations, note };
}

async function agreeQuantity(
  client: Awaited<ReturnType<typeof session>>,
  itemId: string,
  version: number,
  revision: number,
  payload: QuantityAnnotation,
) {
  const body = { version, revision, annotation: payload };
  await client.post(`/v1/questions/${itemId}/quantity-votes`, body, "first");
  await client.post(`/v1/questions/${itemId}/quantity-votes`, { ...body }, "second");
}

// 只走意图盲审，不重复录入问句。数量投票已推进两次版本，意图票从版本 3 开始。
async function agreeIntent(
  client: Awaited<ReturnType<typeof session>>,
  itemId: string,
  intent: string,
  text: string,
  quote: string,
  kind: "requested" | "subject" = "requested",
) {
  const annotation = { outcome: "include" as const, intent, spans: [phrase(text, quote, kind)] };
  await client.post(`/v1/questions/${itemId}/votes`, { version: 4, revision: 1, annotation }, "first");
  await client.post(`/v1/questions/${itemId}/votes`, { version: 5, revision: 1, annotation }, "second");
}

test("数量工作底稿识别样品与批次两个重量，盲审一致后确认并可回原文定位", async (t) => {
  const client = await session();
  t.after(client.dispose);
  await client.post("/v1/taxonomies", measureTaxonomy);
  const text = "展出的八十五点五毫克和任务带回的一千九百三十五点三克，这两份合在一起大概多少？";
  await client.post("/v1/questions", item("mass-q", text, "mass-family", "mass-science"));

  const scan = await client.get<{ scan: { quote: string; role: string; unitId: string | null }[] }>(
    "/v1/questions/mass-q/quantity", "first");
  assert.deepEqual(scan.scan.map((entry) => [entry.quote, entry.role]), [
    ["八十五点五毫克", "measured"],
    ["一千九百三十五点三克", "measured"],
    ["多少", "unknown"],
  ]);

  const payload = annotation([
    measured(text, "m1", "八十五点五毫克", "85.5", "mg", "sample-1"),
    measured(text, "m2", "一千九百三十五点三克", "1935.3", "g", "batch-1", {
      referent: { objectId: "batch-1", objectLabel: "batch-1", time: null, scope: "一批样品" },
    }),
    unknownMention(text, "m3", "多少", null),
  ], [
    { relationId: "r1", kind: "component_of", fromMentionId: "m1", toMentionId: "m2", basis: "两件同批采集" },
  ], [
    { derivationId: "d1", op: "sum", inputMentionIds: ["m1", "m2"], resultMentionId: "m3", resultLabel: null, basis: "问句要求两份合计" },
  ]);
  await agreeQuantity(client, "mass-q", 1, 1, payload);
  const detail = await client.get<{ state: string; decision: { method: string; annotation: QuantityAnnotation } }>(
    "/v1/questions/mass-q/quantity", "first");
  assert.equal(detail.state, "decided");
  assert.equal(detail.decision.method, "agreement");
  const decided = detail.decision.annotation;
  assert.equal(decided.mentions[0]?.quote, "八十五点五毫克");
  assert.equal(text.slice(decided.mentions[0]!.span.start, decided.mentions[0]!.span.end), "八十五点五毫克");
  assert.equal(decided.relations[0]?.kind, "component_of");
});

test("总量已列再补报一份时拒绝把总量与组成值重复相加，量纲不同不支持推导", async (t) => {
  const client = await session();
  t.after(client.dispose);
  await client.post("/v1/taxonomies", measureTaxonomy);
  const text = "这批样品共重五百克，其中一件重一百克，剩下的有多重？";
  await client.post("/v1/questions", item("total-q", text, "total-family", "mass-science"));
  const whole = measured(text, "m1", "五百克", "500", "g", "batch-9");
  const part = measured(text, "m2", "一百克", "100", "g", "piece-9");
  const asked = unknownMention(text, "m3", "多重", null);
  const relations: Relation[] = [
    { relationId: "r1", kind: "component_of", fromMentionId: "m2", toMentionId: "m1", basis: "一件属于该批" },
  ];
  const valid: QuantityAnnotation = annotation([whole, part, asked], relations, [
    { derivationId: "d1", op: "subtract", inputMentionIds: ["m1", "m2"], resultMentionId: "m3", resultLabel: null, basis: "总量扣减已知一件" },
  ]);

  // 没有组合关联时，扣减推断不被接受，防止总量再与组成值相加。
  const noRelation = annotation([whole, part, asked], [], [
    { derivationId: "d1", op: "subtract", inputMentionIds: ["m1", "m2"], resultMentionId: "m3", resultLabel: null, basis: "想直接相减" },
  ]);
  await client.reject("/v1/questions/total-q/quantity-votes",
    { version: 1, revision: 1, annotation: noRelation }, 422, "invalid_input", "first");

  // 量纲不同的包含关系不支持推导。
  const lengthPart = measured(text, "m2", "一百克", "100", "m", "piece-9");
  const dimensionMismatch = annotation([whole, lengthPart, asked],
    [{ relationId: "r1", kind: "component_of", fromMentionId: "m2", toMentionId: "m1", basis: "错误归属" }], []);
  await client.reject("/v1/questions/total-q/quantity-votes",
    { version: 1, revision: 1, annotation: dimensionMismatch }, 422, "invalid_input", "second");

  // 校验失败不落票，两名审阅人仍可各自提交合法底稿。
  await agreeQuantity(client, "total-q", 1, 1, valid);
  const decided = await client.get<{ decision: { annotation: QuantityAnnotation } }>("/v1/questions/total-q/quantity", "first");
  assert.equal(decided.decision.annotation.derivations[0]?.op, "subtract");
});

test("归属更正后文字未动的数值继续核对，依赖旧归属的合计与比较悬置", async (t) => {
  const client = await session();
  t.after(client.dispose);
  await client.post("/v1/taxonomies", measureTaxonomy);
  const text = "A 展台展品重二百克，对照展品重一百克，两者相差多少？";
  await client.post("/v1/questions", item("attr-q", text, "attr-family", "mass-science"));
  const a = measured(text, "m1", "二百克", "200", "g", "object-a");
  const b = measured(text, "m2", "一百克", "100", "g", "object-b");
  const asked = unknownMention(text, "m3", "多少", null);
  const relations: Relation[] = [
    { relationId: "r1", kind: "compared_with", fromMentionId: "m1", toMentionId: "m2", basis: "同一展项对照" },
  ];
  const derivations: Derivation[] = [
    { derivationId: "d1", op: "compare", inputMentionIds: ["m1", "m2"], resultMentionId: "m3", resultLabel: null, basis: "求差值" },
  ];
  await agreeQuantity(client, "attr-q", 1, 1, annotation([a, b, asked], relations, derivations));
  const before = await client.get<{ version: number }>("/v1/questions/attr-q/quantity", "editor");

  // 修订仅做标点与空格的等价整理（归一化相同），随后声明 object-a 归属更正。
  const edited = text.replace("，", "， ").replace("？", "？ ");
  await client.post("/v1/questions/attr-q/revisions", {
    version: before.version, taxonomy: "mass-science", text: edited, note: "源说明更正展品归属，数值文字不变", policy: "fresh",
  });
  const carried = await client.post<{ kept: Mention[]; suspendedRelations: string[]; suspendedDerivations: string[] }>(
    "/v1/questions/attr-q/quantity-carry",
    { reattributedObjectIds: ["object-a"] }, "editor");
  assert.deepEqual(carried.kept.map((mention) => mention.mentionId), ["m2", "m3"]);
  assert.deepEqual(carried.suspendedRelations, ["r1"]);
  assert.deepEqual(carried.suspendedDerivations, ["d1"]);
  const detail = await client.get<{ decision: { method: string; inheritedFrom: number; annotation: QuantityAnnotation } }>(
    "/v1/questions/attr-q/quantity", "editor");
  assert.equal(detail.decision.method, "carry");
  assert.equal(detail.decision.inheritedFrom, 1);
  assert.match(detail.decision.annotation.relations[0]!.basis!, /已悬置/);
});

test("发行独立性分析区分复述、共用事实与碰巧同值，重复推断链不能进入留出", async (t) => {
  const client = await session();
  t.after(client.dispose);
  await client.post("/v1/taxonomies", measureTaxonomy);
  const policy = { taxonomy: "mass-science", holdoutPercent: 50, minPerIntent: 1, seed: "alpha" };

  // 题一：展品本身重量（基础事实 + 单位换写链）。
  const textOne = "这件陨石标了八十五点五毫克，合多少克？";
  await client.post("/v1/questions", item("q-one", textOne, "f-one", "mass-science"));
  const oneMg = measured(textOne, "m1", "八十五点五毫克", "85.5", "mg", "rock-x");
  const oneAsked = unknownMention(textOne, "m2", "多少克", "rock-x");
  const onePayload = annotation([oneMg, oneAsked],
    [],
    [{ derivationId: "d1", op: "convert", inputMentionIds: ["m1"], resultMentionId: "m2", resultLabel: null, basis: "毫克换克" }]);
  await agreeQuantity(client, "q-one", 1, 1, onePayload);
  await agreeIntent(client, "q-one", "measure", textOne, "多少克");

  // 题二：同一展品 rock-x 与另一块 rock-y 推算组合；共用 rock-x 事实，但组合量无法从题一确定。
  const textTwo = "这件陨石八十五点五毫克，那块也是八十五点五毫克，两件合计有多重？";
  await client.post("/v1/questions", item("q-two", textTwo, "f-two", "mass-science"));
  const twoMg = measured(textTwo, "m1", "八十五点五毫克", "85.5", "mg", "rock-x");
  // 第二处“八十五点五毫克”文字相同，需用第二次出现的位置。
  const firstAt = textTwo.indexOf("八十五点五毫克");
  const secondAt = textTwo.indexOf("八十五点五毫克", firstAt + 1);
  assert.ok(secondAt > firstAt);
  const twoOther: Mention = {
    mentionId: "m2",
    role: "measured",
    modifier: "exact",
    span: { start: secondAt, end: secondAt + "八十五点五毫克".length },
    quote: "八十五点五毫克",
    literal: "85.5",
    value: "85.5",
    unitId: "mg",
    lowerLiteral: null,
    upperLiteral: null,
    referent: { objectId: "rock-y", objectLabel: "rock-y", time: null, scope: null },
  };
  const twoAsked = unknownMention(textTwo, "m3", "多重", null);
  const twoPayload = annotation([twoMg, twoOther, twoAsked],
    [{ relationId: "r1", kind: "component_of", fromMentionId: "m1", toMentionId: "m3", basis: "两件合计" },
     { relationId: "r2", kind: "component_of", fromMentionId: "m2", toMentionId: "m3", basis: "两件合计" }],
    [{ derivationId: "d1", op: "sum", inputMentionIds: ["m1", "m2"], resultMentionId: "m3", resultLabel: null, basis: "组合量" }]);
  await agreeQuantity(client, "q-two", 1, 1, twoPayload);
  await agreeIntent(client, "q-two", "measure", textTwo, "多重");

  // 题三：只是碰巧数值相同、对象不同的独立问句。
  const textThree = "另一块矿石重八十五点五毫克吗？";
  await client.post("/v1/questions", item("q-three", textThree, "f-three", "mass-science"));
  const three = measured(textThree, "m1", "八十五点五毫克", "85.5", "mg", "rock-z");
  await agreeQuantity(client, "q-three", 1, 1, annotation([three]));
  await agreeIntent(client, "q-three", "measure", textThree, "重八十五点五毫克吗");

  // 题四：题一的单位换写复述（同一推断链），只能作训练侧重复知识。
  const textFour = "陨石的八十五点五毫克等于多少克？";
  await client.post("/v1/questions", item("q-four", textFour, "f-four", "mass-science"));
  const fourMg = measured(textFour, "m1", "八十五点五毫克", "85.5", "mg", "rock-x");
  const fourAsked = unknownMention(textFour, "m2", "多少克", "rock-x");
  await agreeQuantity(client, "q-four", 1, 1, annotation([fourMg, fourAsked], [],
    [{ derivationId: "d1", op: "convert", inputMentionIds: ["m1"], resultMentionId: "m2", resultLabel: null, basis: "同一换写" }]));
  await agreeIntent(client, "q-four", "measure", textFour, "多少克");

  // 补齐 admission 意图的两侧覆盖，避免意图覆盖不足拦截整次发行。
  const admissionOne = "上午参观需要提前预约吗？";
  const admissionTwo = "观众可以从后门进馆吗？";
  await client.post("/v1/questions", item("q-adm-one", admissionOne, "f-adm", "mass-science"));
  await client.post("/v1/questions", item("q-adm-two", admissionTwo, "f-adm2", "mass-science"));
  for (const [admId, admText, quote] of [
    ["q-adm-one", admissionOne, "提前预约"],
    ["q-adm-two", admissionTwo, "后门进馆"],
  ] as const) {
    const admAnnotation = { outcome: "include" as const, intent: "admission", spans: [phrase(admText, quote)] };
    await client.post(`/v1/questions/${admId}/votes`, { version: 1, revision: 1, annotation: admAnnotation }, "first");
    await client.post(`/v1/questions/${admId}/votes`, { version: 2, revision: 1, annotation: admAnnotation }, "second");
  }

  const preview = await client.post<{ ready: boolean; fingerprint: string; quantity: QuantityLeakageReport }>(
    "/v1/release-plans", policy, "publisher", 200);
  assert.equal(preview.ready, true);
  const byItem = new Map(preview.quantity.items.map((entry) => [entry.itemId, entry]));
  const qTwo = byItem.get("q-two")!;
  assert.equal(qTwo.partition, "holdout");
  // 共用 rock-x 事实不削弱 q-two 的独立资格：组合量所求无法从已领材料确定。
  assert.equal(qTwo.derivation.independent >= 1, true);
  assert.ok(qTwo.links.some((link) => link.kind === "shared_fact"));
  const qThree = byItem.get("q-three")!;
  // 碰巧同值的不同对象：无论哪个分区，其抽取都保持独立，不被 rock-x 事实覆盖。
  assert.equal(qThree.extraction.independent, 1);
  assert.equal(qThree.extraction.repeatKnowledge, 0);
  const qFour = byItem.get("q-four")!;
  assert.equal(qFour.partition, "holdout");
  // 复述题：同一单位换写推断链已在训练侧 q-one 出现，留出侧只能判重复知识。
  assert.equal(qFour.derivation.verdicts[0]?.status, "repeat_knowledge");
  assert.equal(qFour.derivation.verdicts[0]?.repeatedFrom?.itemId, "q-one");
  assert.ok(preview.quantity.blocked.some((entry) => entry.itemId === "q-four"));
  // 留出侧可确认的独立抽取与独立推导清单分别可见。
  assert.ok(preview.quantity.extractionHoldoutReady.includes("q-two"));
  assert.ok(preview.quantity.derivationHoldoutReady.includes("q-two"));

  // 正式发行后，数量记录随分区固化，旧领取方可按分区核对采用的精确证据。
  const edition = await client.post<{ id: string }>("/v1/releases",
    { id: "mass-edition", policy, fingerprint: preview.fingerprint }, "publisher");
  const holdoutRows = await client.get<{ release: string; partition: string; items: { itemId: string; decision: { annotation: QuantityAnnotation } }[] }>(
    `/v1/releases/${edition.id}/quantity-rows?partition=holdout`, "reader");
  assert.equal(holdoutRows.release, "mass-edition");
  assert.equal(holdoutRows.partition, "holdout");
  const heldIds = holdoutRows.items.map((row) => row.itemId).sort();
  assert.ok(heldIds.includes("q-two"));
  assert.ok(heldIds.includes("q-four"));
  for (const row of holdoutRows.items) {
    for (const mention of row.decision.annotation.mentions) {
      // 发行文件中的每条数量都能回到原句位置核对。
      assert.equal(textOf(row.itemId).slice(mention.span.start, mention.span.end), mention.quote);
    }
  }
  const lineage = await client.get<{ items: { release: string; partition: string; revision: number }[] }>(
    "/v1/questions/q-two/quantity-lineage", "publisher");
  assert.deepEqual(lineage.items.map((entry) => [entry.release, entry.partition, entry.revision]), [
    ["mass-edition", "holdout", 1],
  ]);
});

function textOf(itemId: string): string {
  const texts: Record<string, string> = {
    "q-two": "这件陨石八十五点五毫克，那块也是八十五点五毫克，两件合计有多重？",
    "q-four": "陨石的八十五点五毫克等于多少克？",
  };
  return texts[itemId]!;
}

test("数量审阅沿用盲审隔离与裁决，录入者无权审阅且历史判断标明修订", async (t) => {
  const client = await session();
  t.after(client.dispose);
  await client.post("/v1/taxonomies", measureTaxonomy);
  const text = "这块样品标了三百克吗？";
  await client.post("/v1/questions", item("judge-q", text, "j-family", "mass-science"));
  const payload = annotation([measured(text, "m1", "三百克", "300", "g", "obj-1")]);
  await client.reject("/v1/questions/judge-q/quantity-votes",
    { version: 1, revision: 1, annotation: payload }, 403, "forbidden", "editor");
  await client.post("/v1/questions/judge-q/quantity-votes", { version: 1, revision: 1, annotation: payload }, "first");
  const hidden = await client.get<{ votes: unknown[]; voteCount: number }>("/v1/questions/judge-q/quantity", "second");
  assert.deepEqual(hidden.votes, []);
  assert.equal(hidden.voteCount, 1);
  const altered: QuantityAnnotation = annotation([
    measured(text, "m1", "三百克", "300", "g", "obj-1", { modifier: "approximate" }),
  ]);
  await client.post("/v1/questions/judge-q/quantity-votes", { version: 1, revision: 1, annotation: altered }, "second");
  const queue = await client.get<{ items: { itemId: string }[] }>("/v1/quantity-queue", "judge");
  assert.equal(queue.items[0]?.itemId, "judge-q");
  await client.post("/v1/questions/judge-q/quantity-decision",
    { version: 2, revision: 1, annotation: payload, note: "取精确值标注" }, "judge");
  const decided = await client.get<{ state: string; decision: { method: string; adjudicator: string } }>(
    "/v1/questions/judge-q/quantity", "judge");
  assert.equal(decided.state, "decided");
  assert.equal(decided.decision.method, "adjudication");
  assert.equal(decided.decision.adjudicator, accounts.judge.id);
  const lineage = await client.get<{ items: unknown[] }>("/v1/questions/judge-q/quantity-lineage", "editor");
  assert.deepEqual(lineage.items, []);
});
