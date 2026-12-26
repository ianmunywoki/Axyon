import ts from 'typescript';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path';

/**
 * Every value that goes into the text of an SQL statement and is not fixed in the code: `file: expression`.
 * A helper's own parameter is followed to every place the helper is called, so a new caller is read too.
 */
export function openPlaces(src: string): Map<string, number[]> {
  const files = new Map<string, ts.SourceFile>();
  const names = readdirSync(src, { recursive: true }).map(String).filter((f) => f.endsWith('.ts') && !f.startsWith('sample'));
  for (const f of names) files.set(f, ts.createSourceFile(f, readFileSync(join(src, f), 'utf8'), ts.ScriptTarget.Latest, true));
  const found = new Map<string, number[]>();

  /** What a name stands for where it is used: its declaration, looking outwards from there, or the export it was brought in from. */
  const declared = (id: ts.Identifier): ts.Node | null => {
    for (let at: ts.Node | undefined = id.parent; at; at = at.parent) {
      if (ts.isFunctionLike(at)) for (const p of at.parameters) if (named(p.name, id.text)) return p;
      if (ts.isCatchClause(at) && at.variableDeclaration && named(at.variableDeclaration.name, id.text)) return at.variableDeclaration;
      if ((ts.isForOfStatement(at) || ts.isForInStatement(at) || ts.isForStatement(at)) && at.initializer && ts.isVariableDeclarationList(at.initializer)) for (const d of at.initializer.declarations) if (named(d.name, id.text)) return d;
      if (ts.isBlock(at) || ts.isSourceFile(at) || ts.isCaseClause(at)) {
        for (const st of at.statements) {
          if (ts.isVariableStatement(st)) for (const d of st.declarationList.declarations) if (named(d.name, id.text)) return d;
          if (ts.isFunctionDeclaration(st) && st.name?.text === id.text) return st;
          if (ts.isImportDeclaration(st) && st.importClause?.namedBindings && ts.isNamedImports(st.importClause.namedBindings)) {
            for (const e of st.importClause.namedBindings.elements) {
              if (e.name.text !== id.text) continue;
              const from = (st.moduleSpecifier as ts.StringLiteral).text;
              const sf = from.startsWith('.') ? files.get(normalize(join(dirname(id.getSourceFile().fileName), from)).replace(/\.js$/, '.ts')) : undefined;
              for (const x of sf?.statements ?? []) if (ts.isVariableStatement(x)) for (const d of x.declarationList.declarations) if (named(d.name, (e.propertyName ?? e.name).text)) return d;
              return e;
            }
          }
        }
      }
    }
    return null;
  };
  const named = (n: ts.BindingName, text: string): boolean => (ts.isIdentifier(n) ? n.text === text : n.elements.some((e) => ts.isBindingElement(e) && named(e.name, text)));

  /** A function's name, from its declaration or the constant that holds it. */
  const nameOf = (fn: ts.Node): string | null => (ts.isFunctionDeclaration(fn) ? fn.name?.text ?? null : ts.isVariableDeclaration(fn.parent) && ts.isIdentifier(fn.parent.name) ? fn.parent.name.text : null);
  /** The function a called name stands for, brought in from another file or not. */
  const called = (n: ts.CallExpression): ts.SignatureDeclaration | null => {
    if (!ts.isIdentifier(n.expression)) return null;
    let d = declared(n.expression);
    if (d && ts.isImportSpecifier(d)) {
      const from = (d.parent.parent.parent.moduleSpecifier as ts.StringLiteral).text;
      const name = (d.propertyName ?? d.name).text;
      const sf = files.get(normalize(join(dirname(d.getSourceFile().fileName), from)).replace(/\.js$/, '.ts'));
      d = sf?.statements.find((x) => ts.isFunctionDeclaration(x) && x.name?.text === name) ?? null;
    }
    if (d && ts.isVariableDeclaration(d)) d = d.initializer ?? null;
    return d && ts.isFunctionLike(d) ? d : null;
  };
  /** What every caller gives for a parameter; null when the callers can't all be known. */
  const given = (p: ts.ParameterDeclaration): ts.Node[] | null => {
    const fn = p.parent;
    const name = nameOf(fn);
    if (!name || !ts.isIdentifier(p.name) || p.dotDotDotToken) return null;
    const at = fn.parameters.indexOf(p);
    const out: ts.Node[] = p.initializer ? [p.initializer] : [];
    let calls = 0;
    let astray = false;
    for (const sf of files.values()) {
      if (!sf.text.includes(name)) continue;
      const visit = (n: ts.Node): void => {
        if (ts.isCallExpression(n) && called(n) === fn) {
          calls++;
          if (n.arguments.some((a) => ts.isSpreadElement(a))) astray = true;
          else if (n.arguments[at]) out.push(n.arguments[at]);
        } else if (ts.isIdentifier(n) && n.text === name && !ts.isImportSpecifier(n.parent) && !(ts.isCallExpression(n.parent) && n.parent.expression === n) && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n)
          && !ts.isTypeQueryNode(n.parent) && !ts.isPropertyAssignment(n.parent) && n.parent !== fn && n.parent !== fn.parent && declared(n) === (ts.isFunctionDeclaration(fn) ? fn : fn.parent)) astray = true; // handed on as a value: who calls it is not known
        ts.forEachChild(n, visit);
      };
      visit(sf);
    }
    return calls === 0 || astray ? null : out;
  };
  const isPattern = (e: ts.Node): boolean => {
    if (ts.isRegularExpressionLiteral(e)) return true;
    if (ts.isNewExpression(e)) return e.expression.getText() === 'RegExp';
    const d = ts.isIdentifier(e) ? declared(e) : null;
    return !!d && ts.isVariableDeclaration(d) && !!d.initializer && isPattern(d.initializer);
  };

  /** The parts of an expression that aren't fixed in the code. */
  const open = (e: ts.Node, seen = new Set<ts.Node>()): ts.Node[] => {
    if (seen.has(e)) return [];
    seen.add(e);
    if (ts.isStringLiteralLike(e) || ts.isNumericLiteral(e) || ts.isRegularExpressionLiteral(e) || [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(e.kind)) return [];
    if (ts.isTemplateExpression(e)) return e.templateSpans.flatMap((s) => open(s.expression, seen));
    if (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isNonNullExpression(e) || ts.isSatisfiesExpression(e)) return open(e.expression, seen);
    if (ts.isConditionalExpression(e)) return [...open(e.whenTrue, seen), ...open(e.whenFalse, seen)];
    if (ts.isBinaryExpression(e) && [ts.SyntaxKind.PlusToken, ts.SyntaxKind.MinusToken, ts.SyntaxKind.AsteriskToken, ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(e.operatorToken.kind)) return [...open(e.left, seen), ...open(e.right, seen)];
    if (ts.isArrayLiteralExpression(e)) return e.elements.flatMap((x) => open(x, seen));
    if (ts.isObjectLiteralExpression(e)) return e.properties.flatMap((p) => (ts.isPropertyAssignment(p) ? open(p.initializer, seen) : [p]));
    // One of a closed list: whichever is picked, it is written in the code.
    if (ts.isElementAccessExpression(e) || ts.isPropertyAccessExpression(e)) return open(e.expression, seen).length ? [e] : [];
    if (ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression) && ['join', 'trim'].includes(e.expression.name.text)) return open(e.expression.expression, seen).length ? [e.expression.expression] : [];
    if (ts.isCallExpression(e)) {
      const fn = called(e);
      if (fn && ts.isArrowFunction(fn) && !ts.isBlock(fn.body)) return open(fn.body, seen);
    }
    if (ts.isIdentifier(e)) {
      const d = declared(e);
      if (d && ts.isParameter(d)) {
        const all = given(d);
        return all ? all.flatMap((x) => open(x, seen)) : [e];
      }
      // `const { table, prefix } = LIST[which]`: as good as the list.
      if (d && ts.isVariableDeclaration(d) && d.initializer && ts.isObjectBindingPattern(d.name) && (d.parent.flags & ts.NodeFlags.Const)) return open(d.initializer, seen).length ? [e] : [];
      if (d && ts.isVariableDeclaration(d) && d.initializer && ts.isIdentifier(d.name) && (d.parent.flags & ts.NodeFlags.Const)) {
        const inside = open(d.initializer, seen);
        // A list that is added to later is not what it began as.
        const grows = new RegExp(`\\b${e.text}\\.(push|unshift|splice)\\(`).test(d.getSourceFile().text);
        return inside.length || grows ? (inside.length && !grows && ts.isSourceFile(d.parent.parent.parent) ? inside : [e]) : [];
      }
      return [e];
    }
    return [e];
  };

  for (const [f, sf] of files) {
    const visit = (n: ts.Node): void => {
      if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && ['query', 'exec'].includes(n.expression.name.text) && n.arguments[0]
        && !(n.expression.name.text === 'exec' && isPattern(n.expression.expression))) {
        for (const o of open(n.arguments[0])) {
          const key = `${o.getSourceFile().fileName}: ${o.getText().replace(/\s+/g, ' ')}`;
          found.set(key, [...(found.get(key) ?? []), sf.getLineAndCharacterOfPosition(n.getStart()).line + 1]);
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
    void f;
  }
  return found;
}
