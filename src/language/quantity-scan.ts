import { prepareText, type Range } from "./text.js";
import { parseNumericLiteral } from "./numerals.js";
import { matchUnit, type UnitSpec } from "./units.js";

export type QuantityRole = "measured" | "identifier" | "cited" | "unknown";
export type QuantityModifier = "exact" | "approximate" | "range" | "lower_bound" | "upper_bound";

export interface ScannedMention {
  index: string;
  role: QuantityRole;
  modifier: QuantityModifier;
  span: Range;
  quote: string;
  literal: string | null;
  unitId: string | null;
  unitSpan: Range | null;
  cueSpans: Range[];
}

interface CharCell {
  char: string;
  start: number;
  end: number;
}

const numeralChar = /[0-9零〇一二两三四五六七八九十百千万亿点]/;
const arabicNumeral = /[0-9]/;
const approximateWords = ["大约", "大概", "约", "近", "上下", "左右"];
const boundWords = ["不少于", "不低于", "至少", "高于", "超过", "大于", "不多于", "不高于", "至多", "低于", "不足", "小于"];
const lowerCues = new Set(["不少于", "不低于", "至少", "高于", "超过", "大于"]);
const identifierCues = ["编号", "号码", "批号", "序号"];
const rangeConnectors = ["至", "到", "—", "~", "～", "-", "–"];
const unknownCues = ["多少", "几"];
const citedCues = ["引自", "资料记载", "记录为"];

function cellsOf(raw: string): CharCell[] {
  const text = prepareText(raw);
  return text.graphemes.map((grapheme) => ({ char: grapheme.normalized, start: grapheme.start, end: grapheme.end }));
}

function sliceRaw(raw: string, cells: CharCell[], start: number, endExclusive: number): string {
  return raw.slice(cells[start]!.start, cells[endExclusive - 1]!.end);
}

function toRange(cells: CharCell[], start: number, endExclusive: number): Range {
  return { start: cells[start]!.start, end: cells[endExclusive - 1]!.end };
}

function readNumeral(cells: CharCell[], start: number): { literal: string; end: number } | null {
  let end = start;
  while (end < cells.length && numeralChar.test(cells[end]!.char)) {
    // 千/百/米等字同时出现在单位词中（千克、千米、毫升），单位词前必须停止吞字。
    if (matchUnit(cells.slice(end).map((cell) => cell.char).join(""), 0)) {
      break;
    }
    end++;
  }
  if (end === start) {
    return null;
  }
  const literal = cells.slice(start, end).map((cell) => cell.char).join("");
  // 孤立单字中文数词常是量词用法（两份、一起）；“第三号”这类编号由编号线索另行识别。
  if (!arabicNumeral.test(literal) && literal.length === 1 && cells[start - 1]?.char !== "第") {
    return null;
  }
  try {
    parseNumericLiteral(literal);
  } catch {
    return null;
  }
  return { literal, end };
}

function wordAt(cells: CharCell[], index: number, word: string): boolean {
  if (index < 0 || index + word.length > cells.length) {
    return false;
  }
  return cells.slice(index, index + word.length).map((cell) => cell.char).join("") === word;
}

function findWord(cells: CharCell[], start: number, end: number, words: readonly string[]) {
  for (let index = start; index < end; index++) {
    for (const word of words) {
      if (wordAt(cells, index, word)) {
        return { word, at: index };
      }
    }
  }
  return null;
}

function unitAt(cells: CharCell[], index: number): { spec: UnitSpec; name: string; end: number } | null {
  const text = cells.slice(index).map((cell) => cell.char).join("");
  const matched = matchUnit(text, 0);
  return matched ? { spec: matched.spec, name: matched.name, end: index + matched.name.length } : null;
}

function surroundingCues(cells: CharCell[], start: number, end: number) {
  const windowStart = Math.max(0, start - 6);
  const windowEnd = Math.min(cells.length, end + 6);
  const cues: { word: string; at: number }[] = [];
  for (let index = windowStart; index < windowEnd; index++) {
    for (const word of [...approximateWords, ...boundWords]) {
      if (wordAt(cells, index, word)) {
        cues.push({ word, at: index });
      }
    }
  }
  const bound = cues.find(({ word }) => boundWords.includes(word));
  const approximate = cues.some(({ word }) => approximateWords.includes(word));
  return {
    cueSpans: cues.map(({ at, word }) => toRange(cells, at, at + word.length)),
    boundWord: bound?.word ?? null,
    approximate,
  };
}

function roleFor(cells: CharCell[], start: number, end: number, hasUnit: boolean): QuantityRole {
  if (findWord(cells, Math.max(0, start - 6), start, identifierCues)) {
    return "identifier";
  }
  if (!hasUnit && end < cells.length && wordAt(cells, end, "号")) {
    return "identifier";
  }
  // 未知量线索只采信紧邻数量前后的窄窗口，避免句末另一个问题把已给数值误判为未知量。
  if (findWord(cells, Math.max(0, start - 3), Math.min(cells.length, end + 3), unknownCues)) {
    return "unknown";
  }
  return "measured";
}

// 扫描问句中的候选数量表达。结果仅作复核候选，角色和限定线索均可由馆员在工作底稿中更正。
export function scanQuantities(raw: string): ScannedMention[] {
  const cells = cellsOf(raw);
  const mentions: ScannedMention[] = [];
  const occupied: Range[] = [];
  const overlaps = (range: Range) => occupied.some((part) => part.start < range.end && range.start < part.end);

  let cursor = 0;
  while (cursor < cells.length) {
    const first = readNumeral(cells, cursor);
    if (!first) {
      cursor++;
      continue;
    }
    let { literal, end } = first;
    let modifier: QuantityModifier = "exact";
    const firstUnit = unitAt(cells, end);
    let spanEnd = firstUnit ? firstUnit.end : end;
    const cueSpans: Range[] = [];

    const connector = rangeConnectors.find((word) => wordAt(cells, spanEnd, word));
    let rangeUnit = firstUnit;
    if (connector) {
      const secondStart = spanEnd + connector.length;
      const second = readNumeral(cells, secondStart);
      const secondUnit = second ? unitAt(cells, second.end) : null;
      const unit = firstUnit ?? secondUnit;
      // “八十至一百二十克”只在末端写单位；两端单位不同则不合并为一个范围。
      if (second && unit && (!firstUnit || !secondUnit || firstUnit.spec.id === secondUnit.spec.id)) {
        literal = `${literal}/${second.literal}`;
        spanEnd = secondUnit ? secondUnit!.end : second.end;
        rangeUnit = unit;
        modifier = "range";
      }
    }

    const context = surroundingCues(cells, cursor, spanEnd);
    cueSpans.push(...context.cueSpans);
    if (modifier === "exact") {
      if (context.boundWord) {
        modifier = lowerCues.has(context.boundWord) ? "lower_bound" : "upper_bound";
      } else if (context.approximate) {
        modifier = "approximate";
      }
    }

    const span = toRange(cells, cursor, spanEnd);
    if (!overlaps(span)) {
      const role = roleFor(cells, cursor, spanEnd, rangeUnit !== null);
      const cited = role === "measured"
        && findWord(cells, Math.max(0, cursor - 12), Math.min(cells.length, spanEnd + 8), citedCues);
      mentions.push({
        index: `m${mentions.length + 1}`,
        role: cited ? "cited" : role,
        modifier,
        span,
        quote: sliceRaw(raw, cells, cursor, spanEnd),
        literal: role === "identifier" ? null : literal,
        unitId: rangeUnit?.spec.id ?? null,
        unitSpan: firstUnit ? toRange(cells, end, firstUnit.end) : null,
        cueSpans,
      });
      occupied.push(span);
    }
    cursor = spanEnd;
  }

  // 没有阿拉伯或中文数值，但出现“多少/几+单位”的未知量。
  for (let index = 0; index < cells.length; index++) {
    const cue = findWord(cells, index, index + 1, unknownCues);
    if (!cue) {
      continue;
    }
    const after = cue.at + cue.word.length;
    const unitHere = unitAt(cells, after);
    const spanEnd = unitHere ? unitHere.end : after;
    const span = toRange(cells, cue.at, spanEnd);
    if (overlaps(span)) {
      continue;
    }
    mentions.push({
      index: `m${mentions.length + 1}`,
      role: "unknown",
      modifier: "exact",
      span,
      quote: sliceRaw(raw, cells, cue.at, spanEnd),
      literal: null,
      unitId: unitHere?.spec.id ?? null,
      unitSpan: unitHere ? toRange(cells, after, spanEnd) : null,
      cueSpans: [toRange(cells, cue.at, after)],
    });
    occupied.push(span);
  }

  return mentions;
}
