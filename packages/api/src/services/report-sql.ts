// The only place SQL for a built report is made from pieces. A piece is written here in the code, as
// fixed`...`, and nothing can be put into one: the tag refuses a ${}. A value is a parameter, always, and
// the text knows only its place. So the text of a report depends on its shape and never on what somebody
// typed (packages/api/test/report-compiler.test.ts holds it, byte for byte).

const MADE_HERE = Symbol('made here');

/** A piece of SQL written by a builder. It can be made by fixed`...` alone. */
export class Fixed {
  readonly #text: string;
  constructor(key: typeof MADE_HERE, text: string) {
    if (key !== MADE_HERE) throw new Error('SQL is written as fixed`...`');
    this.#text = text;
  }
  static read(f: Fixed): string {
    return f.#text; // Throws for anything that only looks like one.
  }
}

/** SQL written in the code. Takes no ${}: a value goes through Sentence.value. */
export function fixed(strings: TemplateStringsArray, ...none: never[]): Fixed {
  if (none.length || !Array.isArray(strings) || !Object.isFrozen(strings) || strings.length !== 1 || !('raw' in strings)) throw new Error('fixed`...` takes no value');
  return new Fixed(MADE_HERE, strings[0]!);
}

/** One statement: fixed pieces in order, and the values that go beside them. */
export class Sentence {
  #text = '';
  readonly #values: unknown[] = [];
  add(...pieces: Fixed[]): this {
    for (const p of pieces) this.#text += Fixed.read(p);
    return this;
  }
  /** Fixed pieces with one between each. */
  list(pieces: readonly Fixed[], between: Fixed): this {
    pieces.forEach((p, i) => (i ? this.add(between, p) : this.add(p)));
    return this;
  }
  /** A parameter, read as the type named. The same value asked for twice is two parameters: the text never shows that they were equal. */
  value(v: string | number | readonly string[] | null, as: Fixed): this {
    this.#values.push(v);
    this.#text += `$${this.#values.length}`;
    return this.add(as);
  }
  get text(): string { return this.#text; }
  get values(): readonly unknown[] { return this.#values; }
}
