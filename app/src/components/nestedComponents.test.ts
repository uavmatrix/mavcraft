// Guard against components declared inside other components.
//
// A capitalised function created inside a component body is a brand-new
// component type on every render, so React unmounts and remounts its whole
// subtree each time. With telemetry re-rendering many times a second, a
// click whose press and release land on either side of a re-render hits a
// node that no longer exists and is silently dropped. That is how the vehicle
// menu's Mode row came to "need many clicks". Declare such components at
// module level, or call a lower-case helper as a plain function.
import ts from "typescript";
import { describe, expect, it } from "vitest";

const sources = import.meta.glob<string>("../**/*.tsx", { query: "?raw", import: "default", eager: true });

const isFn = (n: ts.Node) => ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) || ts.isMethodDeclaration(n);

/** Names of capitalised functions declared inside another function. */
export function nestedComponents(source: string, file = "x.tsx"): string[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found: string[] = [];
  const visit = (node: ts.Node, depth: number) => {
    let name: string | undefined;
    if (ts.isFunctionDeclaration(node) && node.name) name = node.name.text;
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && isFn(node.initializer)) name = node.name.text;
    if (name && depth > 0 && /^[A-Z]/.test(name)) {
      const { line } = sf.getLineAndCharacterOfPosition(node.getStart());
      found.push(`${name} (line ${line + 1})`);
    }
    ts.forEachChild(node, (c) => visit(c, depth + (isFn(node) ? 1 : 0)));
  };
  visit(sf, 0);
  return found;
}

describe("nested components", () => {
  it("detects a component declared inside another", () => {
    const src = `export function Menu() { const Item = () => <button />; function Row() { return null } return <Item /> }`;
    expect(nestedComponents(src)).toEqual(["Item (line 1)", "Row (line 1)"]);
    expect(nestedComponents(`function Item() { return <b /> } export function Menu() { const row = () => <Item />; return row() }`)).toEqual([]);
  });

  it("no component in src/ declares another inside its body", () => {
    expect(Object.keys(sources).length).toBeGreaterThan(50);
    const offenders = Object.entries(sources).flatMap(([f, src]) => nestedComponents(src, f).map((n) => `${f.replace("../", "")}: ${n}`));
    expect(offenders).toEqual([]);
  });
});
