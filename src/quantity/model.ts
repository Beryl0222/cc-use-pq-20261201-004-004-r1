import { invalid } from "../errors.js";
import { fields, id, integer, list, string, unique, fingerprint } from "../input.js";
import { canonicalDecimal, parseNumericLiteral, requireDecimal } from "../language/numerals.js";
import { equivalentQuantity, sameDimension, toBaseUnit, unitSpec } from "../language/units.js";
import { canonicalRange, prepareText, type Range } from "../language/text.js";

export type QuantityRole = "measured" | "identifier" | "cited" | "unknown";
export type QuantityModifier = "exact" | "approximate" | "range" | "lower_bound" | "upper_bound";
export type RelationKind = "component_of" | "compared_with" | "converted_from";
export type DerivationOp = "sum" | "subtract" | "convert" | "ratio" | "compare";

export const quantityRoles: readonly QuantityRole[] = ["measured", "identifier", "cited", "unknown"];
export const quantityModifiers: readonly QuantityModifier[] = ["exact", "approximate", "range", "lower_bound", "upper_bound"];
export const relationKinds: readonly RelationKind[] = ["component_of", "compared_with", "converted_from"];
export const derivationOps: readonly DerivationOp[] = ["sum", "subtract", "convert", "ratio", "compare"];

export interface Referent {
  // 馆内稳定对象编号；未定对象时保留 null，不允许凭空命名。
  objectId: string | null;
  objectLabel: string | null;
  time: string | null;
  scope: string | null;
}

export interface Mention {
  mentionId: string;
  role: QuantityRole;
  modifier: QuantityModifier;
  span: Range;
  quote: string;
  // 实测值/引用值保留字面量与解析结果；编号与未知量没有可计算数值。
  literal: string | null;
  value: string | null;
  unitId: string | null;
  // 范围时保留两端字面量；其余修饰仅一端。
  lowerLiteral: string | null;
  upperLiteral: string | null;
  referent: Referent;
}

export interface Relation {
  relationId: string;
  kind: RelationKind;
  // component_of: 成员指向组合量；compared_with: 前者相对后者；converted_from: 改写指向原值。
  fromMentionId: string;
  toMentionId: string;
  basis: string | null;
}

export interface Derivation {
  derivationId: string;
  op: DerivationOp;
  // 参与推断的成员，按编号排序后入键；结论可以是某条提及或跨句未知量。
  inputMentionIds: string[];
  resultMentionId: string | null;
  resultLabel: string | null;
  basis: string | null;
}

export interface QuantityAnnotation {
  mentions: Mention[];
  relations: Relation[];
  derivations: Derivation[];
  note: string | null;
}

export interface QuantityDecision {
  annotation: QuantityAnnotation;
  method: "agreement" | "adjudication" | "carry";
  reviewers: string[];
  adjudicator: string | null;
  note: string | null;
  inheritedFrom: number | null;
}

export interface QuantityVote {
  actor: string;
  annotation: QuantityAnnotation;
}

const labelMax = 120;

function label(value: unknown, labelName: string): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  return string(value, labelName, labelMax).trim() || null;
}

function readRange(value: unknown, text: ReturnType<typeof prepareText>): Range {
  const data = fields(value, ["start", "end"]);
  const start = integer(data.start, "证据起点", 0, text.raw.length);
  const end = integer(data.end, "证据终点", 0, text.raw.length);
  return canonicalRange(text, { start, end });
}

function readReferent(value: unknown): Referent {
  const data = fields(value, ["objectId", "objectLabel", "time", "scope"]);
  return {
    objectId: data.objectId === null ? null : id(data.objectId, "对象编号"),
    objectLabel: label(data.objectLabel, "对象名称"),
    time: label(data.time, "时点"),
    scope: label(data.scope, "范围"),
  };
}

function readMention(input: unknown, text: ReturnType<typeof prepareText>): Mention {
  const data = fields(input, [
    "mentionId", "role", "modifier", "span", "literal", "unitId",
    "lowerLiteral", "upperLiteral", "referent",
  ], ["quote", "value"]);
  const mentionId = id(data.mentionId, "数量编号");
  const role = data.role as QuantityRole;
  if (!quantityRoles.includes(role)) {
    invalid("数量角色须为 measured、identifier、cited、unknown 之一");
  }
  const modifier = data.modifier as QuantityModifier;
  if (!quantityModifiers.includes(modifier)) {
    invalid("数量限定须为 exact、approximate、range、lower_bound、upper_bound 之一");
  }
  const span = readRange(data.span, text);
  const quote = text.raw.slice(span.start, span.end);
  const unitId = data.unitId === null || data.unitId === undefined
    ? null
    : id(data.unitId, "单位编号");
  if (unitId) {
    unitSpec(unitId);
  }
  const literal = data.literal === null || data.literal === undefined
    ? null
    : string(data.literal, "数值字面量", 40);
  const lowerLiteral = data.lowerLiteral === null || data.lowerLiteral === undefined
    ? null
    : string(data.lowerLiteral, "范围下端字面量", 40);
  const upperLiteral = data.upperLiteral === null || data.upperLiteral === undefined
    ? null
    : string(data.upperLiteral, "范围上端字面量", 40);

  if ((role === "identifier" || role === "unknown") && (literal !== null || lowerLiteral !== null || upperLiteral !== null)) {
    invalid("编号与未知量不记录可计算数值");
  }
  let canonical: string | null = null;
  if ((role === "measured" || role === "cited")) {
    if (modifier === "range") {
      if (!lowerLiteral || !upperLiteral) {
        invalid("范围数量须同时给出下端和上端字面量");
      }
    } else if (!literal) {
      invalid("实测值和引用值须给出数值字面量");
    }
    const sources = modifier === "range" ? [lowerLiteral!, upperLiteral!] : [literal!];
    for (const source of sources) {
      parseNumericLiteral(source);
    }
    canonical = modifier === "range"
      ? `${canonicalDecimal(requireDecimal(lowerLiteral!, "范围下端"))}..${canonicalDecimal(requireDecimal(upperLiteral!, "范围上端"))}`
      : canonicalDecimal(requireDecimal(literal!, "数值"));
  }
  if (modifier === "range" && lowerLiteral && upperLiteral
    && canonicalDecimal(requireDecimal(lowerLiteral, "范围下端")) > canonicalDecimal(requireDecimal(upperLiteral, "范围上端"))) {
    invalid("范围下端不能大于上端");
  }
  if (!unitId && role !== "identifier" && role !== "unknown") {
    invalid("缺单位的数量须改按未定处理：单位留空时角色只能是编号或未知量");
  }
  return {
    mentionId,
    role,
    modifier,
    span,
    quote,
    literal,
    value: canonical,
    unitId,
    lowerLiteral,
    upperLiteral,
    referent: readReferent(data.referent),
  };
}

function readRelation(value: unknown, mentions: ReadonlyMap<string, Mention>): Relation {
  const data = fields(value, ["relationId", "kind", "fromMentionId", "toMentionId", "basis"]);
  const kind = data.kind as RelationKind;
  if (!relationKinds.includes(kind)) {
    invalid("关联类型须为 component_of、compared_with、converted_from 之一");
  }
  const fromMentionId = id(data.fromMentionId, "关联起点数量");
  const toMentionId = id(data.toMentionId, "关联终点数量");
  if (fromMentionId === toMentionId) {
    invalid("关联的两端不能是同一数量");
  }
  for (const mentionId of [fromMentionId, toMentionId]) {
    if (!mentions.has(mentionId)) {
      invalid("关联指向的数量须来自本工作底稿", mentionId);
    }
  }
  if (kind === "component_of") {
    const member = mentions.get(fromMentionId)!;
    const whole = mentions.get(toMentionId)!;
    // 成员必须是已给数值；组合量可以是想问的未知量，但编号不能参与包含关系。
    if (member.role === "unknown" || member.role === "identifier" || whole.role === "identifier") {
      invalid("组合关联的成员须为有数值的数量，组合目标不能是编号");
    }
    if (member.unitId && whole.unitId && !sameDimension(member.unitId, whole.unitId)) {
      invalid("成员与组合量的量纲不同，不能支持包含关系");
    }
  }
  if (kind === "converted_from") {
    const rewritten = mentions.get(fromMentionId)!;
    const source = mentions.get(toMentionId)!;
    if (!rewritten.unitId || !source.unitId || !sameDimension(rewritten.unitId, source.unitId)) {
      invalid("换算关联的两端须有同一量纲的单位");
    }
    if (rewritten.value && source.value && rewritten.modifier === "exact" && source.modifier === "exact") {
      const equivalent = equivalentQuantity(
        parseNumericLiteral(rewritten.literal!), unitSpec(rewritten.unitId),
        parseNumericLiteral(source.literal!), unitSpec(source.unitId),
      );
      if (equivalent === false) {
        invalid("换算关联两端的数值不等值，不能作为单位换写依据");
      }
    }
  }
  return {
    relationId: id(data.relationId, "关联编号"),
    kind,
    fromMentionId,
    toMentionId,
    basis: label(data.basis, "关联依据"),
  };
}

function readDerivation(value: unknown, mentions: ReadonlyMap<string, Mention>, relations: readonly Relation[]): Derivation {
  const data = fields(value, ["derivationId", "op", "inputMentionIds", "resultMentionId", "resultLabel", "basis"]);
  const op = data.op as DerivationOp;
  if (!derivationOps.includes(op)) {
    invalid("推断方式须为 sum、subtract、convert、ratio、compare 之一");
  }
  const inputMentionIds = list(data.inputMentionIds, "推断成员", 1, 12).map((entry) => id(entry, "推断成员数量"));
  unique(inputMentionIds, "推断成员数量");
  for (const mentionId of inputMentionIds) {
    const mention = mentions.get(mentionId);
    if (!mention) {
      invalid("推断成员须来自本工作底稿", mentionId);
    }
    if (mention!.role === "identifier") {
      invalid("编号不能参与数量推断");
    }
  }
  const resultMentionId = data.resultMentionId === null ? null : id(data.resultMentionId, "结论数量");
  if (resultMentionId && !mentions.has(resultMentionId)) {
    invalid("推断结论数量须来自本工作底稿，跨句结论请改用 resultLabel");
  }
  if (resultMentionId && inputMentionIds.includes(resultMentionId)) {
    invalid("推断结论不能同时作为自己的成员，避免总量与组成值重复相加");
  }
  if (op === "sum" && inputMentionIds.length < 2) {
    invalid("加合推断至少需要两个成员");
  }
  if (op === "convert" && inputMentionIds.length !== 1) {
    invalid("单位换写推断只能有一个成员");
  }
  if (op === "subtract") {
    if (inputMentionIds.length !== 2) {
      invalid("扣减推断由一个总量和一个成员共两项组成");
    }
    // 总量扣减其中一项时，必须存在对应的组合关联作为依据，防止把总量再与组成值相加。
    const whole = inputMentionIds.find((mentionId) =>
      relations.some((relation) => relation.kind === "component_of" && relation.toMentionId === mentionId));
    if (!whole) {
      invalid("扣减推断需要一条组合关联指明总量与成员");
    }
  }
  return {
    derivationId: id(data.derivationId, "推断编号"),
    op,
    inputMentionIds: [...inputMentionIds].sort(),
    resultMentionId,
    resultLabel: label(data.resultLabel, "跨句结论说明"),
    basis: label(data.basis, "推断依据"),
  };
}

export function readQuantityAnnotation(value: unknown, raw: string): QuantityAnnotation {
  const data = fields(value, ["mentions", "relations", "derivations"], ["note"]);
  const text = prepareText(raw);
  const mentions = list(data.mentions, "数量", 1, 24).map((entry) => readMention(entry, text));
  unique(mentions.map((mention) => mention.mentionId), "数量编号");
  for (const [index, mention] of mentions.entries()) {
    if (index > 0 && mentions[index - 1]!.span.end > mention.span.start) {
      invalid("数量证据跨度不能重叠");
    }
    if (text.raw.slice(mention.span.start, mention.span.end) !== mention.quote) {
      invalid("数量引用与原文不一致", mention.mentionId);
    }
  }
  const mentionMap = new Map(mentions.map((mention) => [mention.mentionId, mention]));
  const relations = list(data.relations, "数量关联", 0, 24).map((entry) => readRelation(entry, mentionMap));
  unique(relations.map((relation) => relation.relationId), "关联编号");
  const relationPairs = new Set(relations.map((relation) => `${relation.kind}:${relation.fromMentionId}>${relation.toMentionId}`));
  if (relationPairs.size !== relations.length) {
    invalid("同一对数量之间的同类关联不能重复");
  }
  const derivations = list(data.derivations, "数量推断", 0, 24)
    .map((entry) => readDerivation(entry, mentionMap, relations));
  unique(derivations.map((derivation) => derivation.derivationId), "推断编号");
  return {
    mentions,
    relations,
    derivations,
    note: label(data.note, "数量审校说明"),
  };
}

// 基础事实键：对象、时点、范围、量纲与基准值一致即视为同一事实，单位换写不产生新事实。
export function factKey(mention: Mention): string | null {
  if (mention.role === "identifier" || mention.role === "unknown" || !mention.referent.objectId || !mention.unitId) {
    return null;
  }
  const spec = unitSpec(mention.unitId);
  const dimension = spec.dimension;
  // 把字面量归算到该量纲基准单位，毫克与等值克归一为同一标准值。
  let canonicalValue = mention.value ?? "";
  if (mention.literal && mention.modifier !== "range") {
    canonicalValue = canonicalDecimal(toBaseUnit(parseNumericLiteral(mention.literal), spec));
  }
  const { objectId, time, scope } = mention.referent;
  return fingerprint(["fact", objectId, time ?? "", scope ?? "", dimension, mention.modifier, canonicalValue]);
}

// 推断链键：同一推断换单位、换问法或反向提问都归一到同一条链。
export function chainKey(derivation: Derivation): string {
  return fingerprint([
    "chain",
    derivation.op,
    [...derivation.inputMentionIds].sort(),
    derivation.resultMentionId ?? derivation.resultLabel ?? "",
  ]);
}
