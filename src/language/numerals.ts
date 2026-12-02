import { invalid } from "../errors.js";

// 馆务场景内的十进制数值：value = coefficient * 10^exponent，全程整数系数避免浮点误差。
export interface Decimal {
  coefficient: bigint;
  exponent: number;
}

const digitMap = new Map([
  ["零", 0n], ["〇", 0n], ["一", 1n], ["二", 2n], ["两", 2n], ["三", 3n],
  ["四", 4n], ["五", 5n], ["六", 6n], ["七", 7n], ["八", 8n], ["九", 9n],
]);
const smallUnits = new Map([["十", 10n], ["百", 100n], ["千", 1000n]]);
const sectionUnits = new Map([["万", 10000n], ["亿", 100000000n]]);
const chineseDigits = new Set([...digitMap.keys()]);
const integerChars = new Set([...digitMap.keys(), ...smallUnits.keys(), ...sectionUnits.keys()]);

function parseSection(input: string): bigint {
  let total = 0n;
  let current = 0n;
  for (const char of input) {
    const digit = digitMap.get(char);
    if (digit !== undefined) {
      current = digit;
      continue;
    }
    const unit = smallUnits.get(char);
    if (unit !== undefined) {
      total += (current === 0n ? 1n : current) * unit;
      current = 0n;
      continue;
    }
    throw new Error(`小节内出现不支持的字 ${char}`);
  }
  return total + current;
}

export function parseChineseInteger(input: string): bigint {
  if (!input || ![...input].every((char) => integerChars.has(char))) {
    throw new Error(`不是完整的中文整数 ${input}`);
  }
  // 单位字相邻或重复、节级单位后直接跟小单位、以节级单位结尾均为非法写法。
  if (/(.)\1/.test(input) || /[十百千]{2}/.test(input) || /万[千百十]/.test(input)
    || /亿[万千百十]/.test(input) || /[万亿]$/.test(input) || /^[万亿]/.test(input)) {
    throw new Error(`中文整数写法不合规 ${input}`);
  }
  let total = 0n;
  let rest = input;
  const yi = rest.indexOf("亿");
  if (yi >= 0) {
    total += parseSection(rest.slice(0, yi)) * 100000000n;
    rest = rest.slice(yi + 1);
  }
  const wan = rest.indexOf("万");
  if (wan >= 0) {
    total += parseSection(rest.slice(0, wan)) * 10000n;
    rest = rest.slice(wan + 1);
  }
  return total + parseSection(rest);
}

export function parseChineseNumeral(input: string): string {
  const point = input.indexOf("点");
  if (point < 0) {
    return parseChineseInteger(input).toString();
  }
  const integerPart = input.slice(0, point);
  const fractionPart = input.slice(point + 1);
  if (!integerPart || !fractionPart || ![...fractionPart].every((char) => chineseDigits.has(char))) {
    throw new Error(`中文小数写法不完整 ${input}`);
  }
  const integer = parseChineseInteger(integerPart).toString();
  const fraction = [...fractionPart].map((char) => digitMap.get(char)!.toString()).join("");
  return `${integer}.${fraction}`;
}

export function parseDecimal(input: string): Decimal {
  if (!/^\d+(?:\.\d+)?$/.test(input)) {
    throw new Error(`需要阿拉伯或已转写的十进制数值 ${input}`);
  }
  const [integer, fraction] = input.split(".");
  const fractionDigits = fraction ?? "";
  const coefficient = BigInt(`${integer}${fractionDigits}` || "0");
  return { coefficient, exponent: -fractionDigits.length };
}

// 数值字面量：先按中文数字转写，再统一解析为十进制。
export function parseNumericLiteral(input: string): Decimal {
  const normalized = input.trim();
  if (/^[零〇一二两三四五六七八九十百千万亿点]+$/.test(normalized)) {
    return parseDecimal(parseChineseNumeral(normalized));
  }
  if (/^\d+(?:\.\d+)?$/.test(normalized)) {
    return parseDecimal(normalized);
  }
  throw new Error(`无法解析的数值字面量 ${input}`);
}

export function multiplyPow10(value: Decimal, power: number): Decimal {
  return { coefficient: value.coefficient, exponent: value.exponent + power };
}

// 去掉系数末尾的零，输出稳定的十进制字符串，用于等值比对和台账键。
export function canonicalDecimal(value: Decimal): string {
  let { coefficient, exponent } = value;
  if (coefficient === 0n) {
    return "0";
  }
  while (coefficient % 10n === 0n) {
    coefficient /= 10n;
    exponent += 1;
  }
  if (exponent >= 0) {
    return coefficient.toString() + "0".repeat(exponent);
  }
  const digits = coefficient.toString();
  const position = digits.length + exponent;
  if (position <= 0) {
    return "0." + "0".repeat(-position) + digits;
  }
  return digits.slice(0, position) + "." + digits.slice(position);
}

export function equalDecimal(left: Decimal, right: Decimal): boolean {
  return canonicalDecimal(left) === canonicalDecimal(right);
}

export function requireDecimal(value: unknown, label: string): Decimal {
  if (typeof value !== "string") {
    invalid(`${label}须为数值字面量字符串`);
  }
  try {
    return parseNumericLiteral(value);
  } catch {
    invalid(`${label}不是馆务范围内可解析的数值`);
  }
}
