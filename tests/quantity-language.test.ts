import assert from "node:assert/strict";
import test from "node:test";
import { Problem } from "../src/errors.js";
import {
  canonicalDecimal,
  equalDecimal,
  parseChineseInteger,
  parseChineseNumeral,
  parseNumericLiteral,
  requireDecimal,
} from "../src/language/numerals.js";
import { equivalentQuantity, matchUnit, unitSpec } from "../src/language/units.js";
import { scanQuantities } from "../src/language/quantity-scan.js";

function code(value: string) {
  return (error: unknown) => error instanceof Problem && error.code === value;
}

test("中文整数与小数按馆务范围转写，八十五点五与一千九百三十五点三可解析", () => {
  assert.equal(parseChineseInteger("八十五").toString(), "85");
  assert.equal(parseChineseInteger("一千九百三十五").toString(), "1935");
  assert.equal(parseChineseNumeral("八十五点五"), "85.5");
  assert.equal(parseChineseNumeral("一千九百三十五点三"), "1935.3");
  assert.equal(parseChineseNumeral("两千零一"), "2001");
  assert.equal(parseChineseNumeral("一万零三百点零五"), "10300.05");
  assert.equal(canonicalDecimal(parseNumericLiteral("0085.50")), "85.5");
  assert.equal(canonicalDecimal(parseNumericLiteral("100.00")), "100");
  assert.throws(() => requireDecimal("百百", "数值"), code("invalid_input"));
  assert.throws(() => requireDecimal("abc", "数值"), code("invalid_input"));
});

test("单位仅在同一量纲内等值换写，毫克与克可换算，克与米不可推导", () => {
  const mg = unitSpec("mg");
  const g = unitSpec("g");
  const m = unitSpec("m");
  assert.equal(
    equivalentQuantity(parseNumericLiteral("85.5"), mg, parseNumericLiteral("0.0855"), g),
    true,
  );
  assert.equal(
    equivalentQuantity(parseNumericLiteral("1935.3"), g, parseNumericLiteral("1.9353"), unitSpec("kg")),
    true,
  );
  assert.equal(equivalentQuantity(parseNumericLiteral("1"), g, parseNumericLiteral("1"), m), undefined);
  assert.equal(
    equivalentQuantity(parseNumericLiteral("85.5"), mg, parseNumericLiteral("0.1"), g),
    false,
  );
  assert.equal(matchUnit("千克样品", 0)?.spec.id, "kg");
  assert.equal(matchUnit("克样品", 0)?.spec.id, "g");
  assert.equal(equalDecimal(parseNumericLiteral("1.0"), parseNumericLiteral("1")), true);
});

test("扫描器区分样品与批次、范围约数不等方向，并保留原文位置", () => {
  const raw = "展出的八十五点五毫克和任务带回的一千九百三十五点三克，这两份合在一起大概多少？";
  const scanned = scanQuantities(raw);
  assert.equal(scanned.length, 3);
  const [sample, batch, unknown] = scanned;
  assert.equal(sample!.quote, "八十五点五毫克");
  assert.equal(raw.slice(sample!.span.start, sample!.span.end), "八十五点五毫克");
  assert.equal(sample!.unitId, "mg");
  assert.equal(sample!.role, "measured");
  assert.equal(batch!.quote, "一千九百三十五点三克");
  assert.equal(batch!.unitId, "g");
  assert.equal(unknown!.role, "unknown");
  assert.equal(unknown!.unitId, null);

  const ranged = scanQuantities("样品重量在八十至一百二十克之间的有几件");
  assert.equal(ranged[0]?.modifier, "range");
  assert.equal(ranged[0]?.literal, "八十/一百二十");
  assert.equal(ranged[0]?.unitId, "g");
  const approximate = scanQuantities("这块矿石大约重三百克");
  assert.equal(approximate[0]?.modifier, "approximate");
  const lower = scanQuantities("展区陨石不少于五百千克");
  assert.equal(lower[0]?.modifier, "lower_bound");
  const upper = scanQuantities("残片重量不足五十克");
  assert.equal(upper[0]?.modifier, "upper_bound");
});

test("扫描器识别编号、引用值和缺单位的未知量，不把编号当成可计算数值", () => {
  const identifier = scanQuantities("编号第三号展柜的样品有多重");
  assert.equal(identifier[0]?.role, "identifier");
  assert.equal(identifier[0]?.literal, null);
  const cited = scanQuantities("资料记载这块陨石重一千二百克");
  assert.equal(cited[0]?.role, "cited");
  const unknownUnit = scanQuantities("这批任务带回的样品有多少克");
  assert.equal(unknownUnit[0]?.role, "unknown");
  assert.equal(unknownUnit[0]?.unitId, "g");
});
