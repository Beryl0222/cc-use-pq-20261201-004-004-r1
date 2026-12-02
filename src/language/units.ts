import { invalid } from "../errors.js";
import { equalDecimal, multiplyPow10, type Decimal } from "./numerals.js";

// 馆务受控词表：仅收录重量、长度、体积三个量纲下实用的中文公制单位。
export type Dimension = "mass" | "length" | "volume";

export interface UnitSpec {
  id: string;
  dimension: Dimension;
  // 相对基准单位的十进幂次，全部为 10 的整数幂，支持确定性的等值换写。
  power: number;
  names: string[];
}

export const unitRegistry: readonly UnitSpec[] = [
  { id: "mg", dimension: "mass", power: -3, names: ["毫克"] },
  { id: "g", dimension: "mass", power: 0, names: ["克"] },
  { id: "kg", dimension: "mass", power: 3, names: ["千克", "公斤"] },
  { id: "t", dimension: "mass", power: 6, names: ["吨"] },
  { id: "mm", dimension: "length", power: -3, names: ["毫米"] },
  { id: "cm", dimension: "length", power: -2, names: ["厘米", "公分"] },
  { id: "m", dimension: "length", power: 0, names: ["米"] },
  { id: "km", dimension: "length", power: 3, names: ["千米", "公里"] },
  { id: "ml", dimension: "volume", power: -3, names: ["毫升"] },
  { id: "l", dimension: "volume", power: 0, names: ["升"] },
];

const byName = new Map<string, UnitSpec>();
for (const spec of unitRegistry) {
  for (const name of spec.names) {
    byName.set(name, spec);
  }
}

export function unitOf(name: string): UnitSpec | undefined {
  return byName.get(name);
}

export function unitSpec(id: string): UnitSpec {
  const spec = unitRegistry.find((entry) => entry.id === id);
  if (!spec) {
    invalid(`单位 ${id} 不在馆务受控单位表内`);
  }
  return spec;
}

// 在原句中由长到短匹配，避免“千克”被误读为“克”。
const orderedNames = [...byName.keys()].sort((left, right) => right.length - left.length);

export function matchUnit(text: string, offset: number): { spec: UnitSpec; name: string } | undefined {
  for (const name of orderedNames) {
    if (text.startsWith(name, offset)) {
      return { spec: byName.get(name)!, name };
    }
  }
  return undefined;
}

export function toBaseUnit(value: Decimal, unit: UnitSpec): Decimal {
  return multiplyPow10(value, unit.power);
}

// 同一量纲的两个数量可换算时返回等值判断；量纲不同不予推导。
export function equivalentQuantity(
  left: Decimal,
  leftUnit: UnitSpec,
  right: Decimal,
  rightUnit: UnitSpec,
): boolean | undefined {
  if (leftUnit.dimension !== rightUnit.dimension) {
    return undefined;
  }
  return equalDecimal(toBaseUnit(left, leftUnit), toBaseUnit(right, rightUnit));
}

export function sameDimension(left: string, right: string): boolean {
  return unitSpec(left).dimension === unitSpec(right).dimension;
}
