import { readJavaMethods, type JavaMethodInfo, type JavaType } from './java-members';

/**
 * Lectura ligera de los tipos de un archivo de código, en cualquiera de los lenguajes de los diagramas de clases
 * (Java, Kotlin, C#, TypeScript, JavaScript, Python, PHP, Rust y Go), con la misma forma que java-members.ts:
 * cada clase, interfaz, enum o record con sus atributos y métodos en la sintaxis del diagrama (`+total(): number`),
 * su herencia, lo que guarda (asociaciones, con la multiplicidad que se deduce) y lo que solo usa (dependencias).
 *
 * Un archivo puede tener varios tipos (`modelo.ts` con Cliente, Pedido…): salen todos. No es un compilador: se quitan
 * comentarios y textos, y se recorren las declaraciones de primer nivel.
 *
 * JavaScript no tiene tipos: un atributo o parámetro sin tipo deja su nombre como pista (`this.cliente = cliente` →
 * `cliente`), y `linkTypes` la resuelve contra las clases del diagrama (Cliente). Lo seguro sí se lee: `new X()`,
 * `X.CONSTANTE`, `this.items.push(new X())`.
 */
export type CodeLanguage = 'java' | 'kotlin' | 'csharp' | 'typescript' | 'javascript' | 'python' | 'php' | 'rust' | 'go';

export interface CodeType extends JavaType {
      methods: JavaMethodInfo[];
      /** Sin tipo (JavaScript): nombres de atributos o parámetros cuya clase se deduce del nombre (ver linkTypes). */
      hints?: { fields: Record<string, string>; uses: string[] };
}

const EXTENSIONS: Record<string, CodeLanguage> = {
      java: 'java', kt: 'kotlin', kts: 'kotlin', cs: 'csharp', ts: 'typescript', tsx: 'typescript', mts: 'typescript', cts: 'typescript',
      js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript', py: 'python', php: 'php', rs: 'rust', go: 'go',
};

/** Extensiones que se leen, por lenguaje (todas, sin lenguajes). */
export function extensionsOf(languages?: readonly string[]): string[] {
      return Object.entries(EXTENSIONS).filter(([, language]) => !languages?.length || languages.includes(language)).map(([extension]) => extension);
}

/** El lenguaje de un archivo por su extensión (las declaraciones `.d.ts` no: solo describen tipos de otros). */
export function languageOfFile(file: string): CodeLanguage | undefined {
      if (/\.d\.[mc]?ts$/i.test(file)) return undefined;
      const extension = /\.([^./\\]+)$/.exec(file)?.[1].toLowerCase();
      return extension ? EXTENSIONS[extension] : undefined;
}

export function readCodeTypes(source: string, language: CodeLanguage): CodeType[] {
      try {
            switch (language) {
                  case 'java': { const read = readJavaMethods(source); return read ? [{ ...read.type, methods: read.methods }] : []; }
                  case 'csharp': return readCsharp(source);
                  case 'typescript': case 'javascript': return readScript(source, language);
                  case 'php': return readPhp(source);
                  case 'python': return readPython(source);
                  case 'kotlin': return readKotlin(source);
                  case 'rust': return readRust(source);
                  case 'go': return readGo(source);
            }
      } catch { return []; }
}

/**
 * Lo que se deduce entre las clases del diagrama: las pistas de JavaScript (`cliente` → Cliente; si no hay una igual,
 * la única que empieza así: `estrategia` → EstrategiaPago) y las bases que son interfaces (Python, Kotlin…: una clase
 * que "hereda" de un Protocol lo implementa).
 */
export function linkTypes<T extends CodeType>(types: readonly T[], declared: Iterable<string>): T[] {
      const names = [...new Set(declared)];
      const byName = new Map(types.map(type => [type.name, type]));
      const resolve = (hint: string) => {
            const lower = hint.toLowerCase();
            const exact = names.find(name => name.toLowerCase() === lower);
            if (exact || lower.length < 4) return exact;
            const starts = names.filter(name => name.toLowerCase().startsWith(lower));
            return starts.length === 1 ? starts[0] : undefined;
      };
      return types.map(type => {
            let next: T = type;
            if (type.hints) {
                  const fields = new Set(type.fields ?? []);
                  const multiplicity = { ...type.multiplicity ?? {} };
                  for (const [hint, value] of Object.entries(type.hints.fields)) {
                        const name = resolve(hint);
                        if (!name || name === type.name) continue;
                        fields.add(name);
                        if (multiplicity[name] !== '*') multiplicity[name] = value;
                  }
                  const uses = new Set(type.uses ?? []);
                  for (const hint of type.hints.uses) { const name = resolve(hint); if (name && name !== type.name) uses.add(name); }
                  for (const name of fields) uses.delete(name);
                  next = { ...next, ...(fields.size ? { fields: [...fields], multiplicity } : {}), ...(uses.size ? { uses: [...uses] } : {}) };
            }
            if (type.kind !== 'interface' && type.extends?.some(base => byName.get(base)?.kind === 'interface')) {
                  const contracts = type.extends.filter(base => byName.get(base)?.kind === 'interface');
                  const parents = type.extends.filter(base => !contracts.includes(base));
                  next = { ...next, extends: parents, implements: [...new Set([...type.implements ?? [], ...contracts])] };
                  if (!parents.length) delete next.extends;
            }
            return next;
      });
}

// ─── Comunes ─────────────────────────────────────────────────────────────────────────────────────────────────────────

interface Param { name: string; type?: string; optional?: boolean; promoted?: boolean; visibility?: string }

/** Nombres de tipo dentro de un tipo (`Map<String, List<Item>>` → Map, String, List, Item; `a.b.Cliente`, `\App\Cliente` → Cliente). */
function typeNames(type: string): string[] {
      return [...type.matchAll(/(?:[A-Za-z_$][\w$]*(?:\.|\\|::))*([A-Z][\w$]*)/g)].map(match => match[1]);
}

/** Identificadores con mayúscula inicial en un cuerpo (`EstadoPedido.PAGADO` → EstadoPedido, PAGADO): luego solo cuentan las clases del diagrama. */
function bodyNames(text: string): string[] {
      return [...text.matchAll(/(?<![\w$])[A-Z][\w$]*/g)].map(match => match[0]);
}

const MANY = new Set(['List', 'Set', 'Collection', 'Iterable', 'Queue', 'Deque', 'ArrayList', 'LinkedList', 'HashSet', 'LinkedHashSet', 'TreeSet', 'SortedSet',
      'Vector', 'Stack', 'ArrayDeque', 'PriorityQueue', 'Stream', 'Flux', 'Array', 'ReadonlyArray', 'ReadonlySet', 'list', 'set', 'frozenset', 'tuple', 'deque',
      'Sequence', 'MutableSequence', 'Tuple', 'Iterator', 'Vec', 'VecDeque', 'BTreeSet', 'BinaryHeap', 'IEnumerable', 'ICollection', 'IList', 'IReadOnlyList',
      'IReadOnlyCollection', 'ISet', 'MutableList', 'MutableSet', 'MutableCollection', 'Observable']);
const MAPS = new Set(['Map', 'HashMap', 'LinkedHashMap', 'TreeMap', 'SortedMap', 'ConcurrentHashMap', 'EnumMap', 'Record', 'ReadonlyMap', 'WeakMap', 'dict', 'Dict',
      'Mapping', 'MutableMapping', 'DefaultDict', 'defaultdict', 'OrderedDict', 'BTreeMap', 'Dictionary', 'IDictionary', 'IReadOnlyDictionary', 'MutableMap']);
const OPTIONAL = new Set(['Optional', 'Mono', 'Option']);
const WRAPPERS = new Set(['Box', 'Rc', 'Arc', 'RefCell', 'Cell', 'Mutex', 'RwLock', 'Readonly', 'Final', 'ClassVar', 'Annotated', 'Lazy']);

/**
 * Multiplicidad del extremo de destino según el tipo del atributo (las mismas reglas que en Java): colección, arreglo o
 * valor de un mapa → `*`; Optional, `X?`, `?X`, `X | null`, `X | None` → `0..1`; un tipo simple → `1` si siempre tiene
 * valor, `0..1` si no. Los tipos genéricos de Python (`list[X]`) se leen igual que `List<X>`.
 */
function multiplicityOf(type: string, assigned: boolean, multiplicity: Map<string, string>): void {
      const set = (name: string, value: string) => { if (multiplicity.get(name) !== '*') multiplicity.set(name, value); };
      let text = type.replace(/\s+/g, '').replace(/\[(?!\])/g, '<').replace(/(?<!\[)\]/g, '>');
      let nullable = false;
      if (text.startsWith('?')) { nullable = true; text = text.slice(1); }
      if (text.endsWith('?')) { nullable = true; text = text.slice(0, -1); }
      const union = splitTop(text, '|');
      if (union.length > 1) {
            const rest = union.filter(part => !/^(?:null|undefined|None|nil|void)$/.test(part));
            if (rest.length < union.length) nullable = true;
            if (rest.length !== 1) { rest.forEach(part => multiplicityOf(part, assigned && !nullable, multiplicity)); return; }
            text = rest[0];
      }
      if (text.endsWith('[]')) { typeNames(text).forEach(name => set(name, '*')); return; }
      const generic = /^(?:[A-Za-z_$][\w$]*(?:\.|\\|::))*([A-Za-z_$][\w$]*)<(.*)>$/.exec(text);
      if (!generic) { typeNames(text).forEach(name => set(name, nullable || !assigned ? '0..1' : '1')); return; }
      const [, outer, inner] = generic;
      const args = splitTop(inner, ',');
      if (MANY.has(outer)) for (const name of typeNames(args[0] ?? '')) set(name, '*');
      else if (MAPS.has(outer)) for (const name of typeNames(args[1] ?? '')) set(name, '*');
      else if (OPTIONAL.has(outer)) for (const name of typeNames(args[0] ?? '')) set(name, '0..1');
      else if (WRAPPERS.has(outer) && args[0]) multiplicityOf(args[0], assigned && !nullable, multiplicity);
}

/** Va armando un tipo: miembros en la sintaxis del diagrama y relaciones. */
class TypeBuilder {
      /** Literales, atributos y métodos (así se dibujan en la clase, en ese orden). */
      private readonly literals: string[] = [];
      private readonly attributeLines: string[] = [];
      private readonly methodLines: string[] = [];
      readonly methods: JavaMethodInfo[] = [];
      readonly parents: string[] = [];
      readonly contracts: string[] = [];
      private readonly attributes = new Set<string>();
      private readonly fields = new Set<string>();
      private readonly uses = new Set<string>();
      private readonly multiplicity = new Map<string, string>();
      private readonly hintFields = new Map<string, string>();
      private readonly hintUses = new Set<string>();
      /** El nombre propio del lenguaje, si UML no lo tiene (`struct`, `trait`, `type`…): ver JavaType.stereotype. */
      stereotype?: string;
      constructor(public kind: JavaType['kind'], readonly name: string, stereotype?: string) { this.stereotype = stereotype; }

      hasAttribute(name: string): boolean { return this.attributes.has(name); }
      /** `relation`: el tipo con que se deduce la relación, si no es el que se muestra (Go: `[]*Item` → `Item?[]`). */
      attribute(visibility: string, name: string, type: string | undefined, assigned: boolean, relation?: string, isStatic = false): void {
            if (this.attributes.has(name)) return;
            this.attributes.add(name);
            this.attributeLines.push(`${type ? `${visibility}${name}: ${type}` : `${visibility}${name}`}${isStatic ? ' {static}' : ''}`);
            if (type || relation) this.stores(relation ?? type!, assigned);
      }
      stores(type: string, assigned: boolean): void {
            typeNames(type).forEach(name => this.fields.add(name));
            multiplicityOf(type, assigned, this.multiplicity);
      }
      hintField(name: string, value: string): void { if (this.hintFields.get(name) !== '*') this.hintFields.set(name, value); }
      hintUse(name: string): void { this.hintUses.add(name); }
      use(text: string): void { bodyNames(text).forEach(name => this.uses.add(name)); }
      literal(name: string): void { this.literals.push(name); }
      hasLiterals(): boolean { return this.literals.length > 0; }
      method(visibility: string, name: string, params: readonly Param[], returns: string | undefined, flags: { isStatic?: boolean; isAbstract?: boolean }, body = ''): void {
            // UML: `{static}` se dibuja subrayado y `{abstract}` (sin cuerpo, también en una interfaz) en cursiva.
            const props = flags.isStatic ? ' {static}' : flags.isAbstract ? ' {abstract}' : '';
            const text = `${visibility}${name}(${params.map(param => param.type ? `${param.name}: ${param.type}` : param.name).join(', ')})${returns ? `: ${returns}` : ''}${props}`;
            this.methodLines.push(text);
            this.methods.push({ text, name, isStatic: !!flags.isStatic, isAbstract: !!flags.isAbstract });
            for (const type of [...params.map(param => param.type ?? ''), returns ?? '']) typeNames(type).forEach(found => this.uses.add(found));
            this.use(body);
      }
      /** Un constructor escrito: con el nombre del tipo y sin retorno, como en UML (`+Cliente(nombre: string)`). */
      construct(visibility: string, params: readonly Param[]): void {
            this.method(visibility, this.name, params, undefined, {});
            this.methods[this.methods.length - 1].isConstructor = true;
      }
      build(): CodeType {
            this.fields.delete(this.name);
            for (const type of [this.name, ...this.fields]) this.uses.delete(type);
            const parents = [...new Set(this.parents)].filter(name => name && name !== this.name);
            const contracts = [...new Set(this.contracts)].filter(name => name && name !== this.name);
            const hinted = this.hintFields.size || this.hintUses.size;
            return {
                  kind: this.kind, name: this.name, ...(this.stereotype ? { stereotype: this.stereotype } : {}), members: [...this.literals, ...this.attributeLines, ...this.methodLines], methods: this.methods,
                  ...(parents.length ? { extends: parents } : {}), ...(contracts.length ? { implements: contracts } : {}),
                  ...(this.fields.size ? { fields: [...this.fields], multiplicity: Object.fromEntries(this.multiplicity) } : {}),
                  ...(this.uses.size ? { uses: [...this.uses] } : {}),
                  ...(hinted ? { hints: { fields: Object.fromEntries(this.hintFields), uses: [...this.hintUses] } } : {}),
            };
      }
}

/** Sin comentarios y sin el contenido de los textos (sus llaves o `;` no cuentan); los saltos de línea se conservan. */
function strip(source: string, language: CodeLanguage): string {
      const python = language === 'python';
      const hash = python || language === 'php';
      let out = '';
      for (let i = 0; i < source.length;) {
            const char = source[i], next = source[i + 1];
            if (!python && char === '/' && next === '/') { while (i < source.length && source[i] !== '\n') i++; continue; }
            if (!python && char === '/' && next === '*') {
                  const end = source.indexOf('*/', i + 2);
                  const stop = end < 0 ? source.length : end + 2;
                  out += source.slice(i, stop).replace(/[^\n]/g, ' ');
                  i = stop;
                  continue;
            }
            if (language === 'php' && char === '#' && next === '[') { const end = matching(source, i + 1, '[', ']'); out += ' '; i = end + 1; continue; }
            if (hash && char === '#') { while (i < source.length && source[i] !== '\n') i++; continue; }
            if ((python || language === 'kotlin' || language === 'csharp' || language === 'java') && (source.startsWith('"""', i) || (python && source.startsWith("'''", i)))) {
                  const quote = source.slice(i, i + 3);
                  const end = source.indexOf(quote, i + 3);
                  const stop = end < 0 ? source.length : end + 3;
                  out += quote + source.slice(i + 3, Math.max(i + 3, stop - 3)).replace(/[^\n]/g, '') + quote;
                  i = stop;
                  continue;
            }
            const multiline = char === '`' && (language === 'javascript' || language === 'typescript' || language === 'go');
            const rustChar = language === 'rust' && char === "'" ? /^'(?:\\.|[^'\\\n])'/.exec(source.slice(i, i + 4)) : null;
            if (rustChar) { out += "''"; i += rustChar[0].length; continue; }
            if (char === '"' || multiline || (char === "'" && language !== 'rust')) {
                  let j = i + 1;
                  while (j < source.length && source[j] !== char && (multiline || source[j] !== '\n')) j += source[j] === '\\' && !(language === 'go' && char === '`') ? 2 : 1;
                  out += char + source.slice(i + 1, j).replace(/[^\n]/g, '') + char;
                  i = j + 1;
                  continue;
            }
            out += char;
            i++;
      }
      return out;
}

function matching(text: string, open: number, start: string, end: string): number {
      let depth = 0;
      for (let i = open; i < text.length; i++) {
            if (text[i] === start) depth++;
            else if (text[i] === end && --depth === 0) return i;
      }
      return text.length;
}

/** Parte por `separator` fuera de `<…>`, `(…)`, `[…]` y `{…}` (`=>` no cierra nada). */
function splitTop(text: string, separator: string): string[] {
      const parts: string[] = [];
      let depth = 0;
      let start = 0;
      for (let i = 0; i < text.length; i++) {
            const char = text[i];
            if ('<([{'.includes(char)) depth++;
            else if ('>)]}'.includes(char) && !(char === '>' && (text[i - 1] === '=' || text[i - 1] === '-'))) depth = Math.max(0, depth - 1);
            else if (char === separator && depth === 0) { parts.push(text.slice(start, i)); start = i + 1; }
      }
      parts.push(text.slice(start));
      return parts.map(part => part.trim()).filter(Boolean);
}

/** Posición de `char` fuera de paréntesis, corchetes, llaves y genéricos (`=` no cuenta si es `==`, `=>`, `<=`…). */
function topLevel(text: string, char: string): number {
      let depth = 0;
      for (let i = 0; i < text.length; i++) {
            const current = text[i];
            if (current === char && depth === 0) {
                  if (char === '=' && ('=!<>'.includes(text[i - 1] ?? '') || '=>'.includes(text[i + 1] ?? ''))) continue;
                  return i;
            }
            if ('([{<'.includes(current)) depth++;
            else if (')]}'.includes(current) || (current === '>' && text[i - 1] !== '=' && text[i - 1] !== '-')) depth = Math.max(0, depth - 1);
      }
      return -1;
}

/** Profundidad de llaves en cada posición. */
function depths(text: string): Uint16Array {
      const result = new Uint16Array(text.length + 1);
      let depth = 0;
      for (let i = 0; i < text.length; i++) {
            if (text[i] === '}') depth = Math.max(0, depth - 1);
            result[i] = depth;
            if (text[i] === '{') depth++;
      }
      return result;
}

function withoutGenerics(text: string): string {
      let out = '';
      for (let i = 0, depth = 0; i < text.length; i++) {
            if (text[i] === '<') depth++;
            else if (text[i] === '>' && text[i - 1] !== '=') depth = Math.max(0, depth - 1);
            else if (!depth) out += text[i];
      }
      return out;
}

/** Nombres tras una palabra de la cabecera (`extends A`, `implements B, C`), sin paquetes ni genéricos. */
function namesAfter(header: string, word: string, stops = 'extends|implements'): string[] {
      const match = new RegExp(`\\b${word}\\s+([\\s\\S]*?)(?=\\b(?:${stops})\\b|$)`).exec(withoutGenerics(header));
      return match ? match[1].split(',').map(part => part.replace(/\(.*$/s, '').trim().split(/\.|\\|::/).pop()!.trim()).filter(part => /^[A-Za-z_$][\w$]*$/.test(part)) : [];
}

/** Trozos de un cuerpo con `;` (C#, PHP, Rust): cada uno termina en `;` o en un bloque `{…}` (método, tipo anidado). */
function semicolonSegments(body: string): { text: string; block?: string }[] {
      const segments: { text: string; block?: string }[] = [];
      let start = 0;
      for (let i = 0; i < body.length; i++) {
            const char = body[i];
            if (char === '(') { i = matching(body, i, '(', ')'); continue; }
            if (char === ';') { segments.push({ text: body.slice(start, i) }); start = i + 1; continue; }
            if (char === '{') {
                  const end = matching(body, i, '{', '}');
                  const head = body.slice(start, i);
                  if (topLevel(head, '=') >= 0 || /=>\s*$/.test(head)) { i = end; continue; }
                  segments.push({ text: head, block: body.slice(i + 1, end) });
                  i = end;
                  start = end + 1;
            }
      }
      const tail = body.slice(start).trim();
      if (tail) segments.push({ text: tail });
      return segments.filter(segment => segment.text.trim() || segment.block !== undefined);
}

/**
 * Trozos de un cuerpo donde el `;` es opcional (TypeScript, JavaScript, Kotlin): terminan en `;`, en un salto de línea
 * que cierra la sentencia, o tras el bloque `{…}` de un método. Un `{` tras `=` (valor, lambda) sigue la sentencia.
 */
function statements(body: string): { text: string; block?: string }[] {
      const result: { text: string; block?: string }[] = [];
      let start = 0;
      const push = (end: number, block?: string) => { const text = body.slice(start, end); if (text.trim() || block !== undefined) result.push({ text, block }); };
      for (let i = 0; i < body.length; i++) {
            const char = body[i];
            if (char === '(') { i = matching(body, i, '(', ')'); continue; }
            if (char === '[') { i = matching(body, i, '[', ']'); continue; }
            if (char === ';') { push(i); start = i + 1; continue; }
            if (char === '{') {
                  const end = matching(body, i, '{', '}');
                  const head = body.slice(start, i).trim();
                  if (!head || topLevel(head, '=') >= 0 || /(?:=>|->|:|=)$/.test(head)) { i = end; continue; }
                  push(i, body.slice(i + 1, end));
                  i = end;
                  start = end + 1;
                  continue;
            }
            if (char === '\n') {
                  const head = body.slice(start, i).trim();
                  if (!head) { start = i + 1; continue; }
                  const following = body.slice(i + 1).trimStart();
                  if (/(?:[=,:|&(+\-*/.?<]|=>)$/.test(head) || /^[.=?:|&,)\]{]/.test(following) || following.startsWith('->')) continue;
                  push(i);
                  start = i + 1;
            }
      }
      push(body.length);
      return result;
}

/** Cuerpo `{…}` de un tipo, desde su cabecera. */
function bodyAfter(text: string, from: number): { open: number; close: number } | undefined {
      const open = text.indexOf('{', from);
      if (open < 0) return undefined;
      return { open, close: matching(text, open, '{', '}') };
}

/** Lo que se deduce del valor de un atributo: `new X()`, `X(…)`, `X.CONSTANTE`, `[]`, o un parámetro (con su tipo, o como pista). */
function inferValue(value: string | undefined, params: ReadonlyMap<string, string | undefined>): { type?: string; hint?: string; array?: boolean } {
      const text = (value ?? '').trim();
      if (!text) return {};
      let match = /^new\s+([A-Za-z_$][\w$.\\]*)/.exec(text);
      if (match) return { type: match[1].split(/\.|\\/).pop() };
      if (/^\[/.test(text) || /^(?:list|set|dict|Array|listOf|mutableListOf|arrayListOf|setOf|mutableSetOf|vec!)\s*[(<[]/.test(text)) return { array: true };
      match = /^([A-Z][\w$]*)(?:\.|::)[A-Za-z_$][\w$]*\s*$/.exec(text);
      if (match) return { type: match[1] };
      match = /^([A-Z][\w$]*)\s*\(/.exec(text);
      if (match) return { type: match[1] };
      match = /^\$?([A-Za-z_$][\w$]*)$/.exec(text);
      if (match) { const type = params.get(match[1]); return type ? { type } : { hint: match[1] }; }
      return {};
}

// ─── TypeScript y JavaScript ─────────────────────────────────────────────────────────────────────────────────────────

function readScript(source: string, language: 'typescript' | 'javascript'): CodeType[] {
      const text = withoutDecorators(strip(source, language));
      const level = depths(text);
      const types: CodeType[] = [];
      const declaration = /\b(?:export\s+)?(?:default\s+)?(?:declare\s+)?(abstract\s+)?(class|interface|enum)\s+([A-Za-z_$][\w$]*)/g;
      for (let match; (match = declaration.exec(text));) {
            if (level[match.index]) continue;
            const keyword = match[2];
            const builder = new TypeBuilder(keyword === 'interface' ? 'interface' : keyword === 'enum' ? 'enum' : match[1] ? 'abstract' : 'class', match[3]);
            const body = bodyAfter(text, match.index + match[0].length);
            if (!body) continue;
            const header = text.slice(match.index + match[0].length, body.open);
            if (keyword === 'enum') {
                  for (const item of splitTop(text.slice(body.open + 1, body.close), ',')) { const id = /^([A-Za-z_$][\w$]*)/.exec(item)?.[1]; if (id) builder.literal(id); }
            } else {
                  builder.parents.push(...namesAfter(header, 'extends'));
                  builder.contracts.push(...namesAfter(header, 'implements'));
                  scriptBody(text.slice(body.open + 1, body.close), builder, keyword === 'interface', language);
            }
            types.push(builder.build());
            declaration.lastIndex = body.close;
      }
      // TypeScript: `type Punto = { x: number }` (una clase «type» con sus miembros), `type Estado = 'nuevo' | 'pagado'`
      // (un enum «type» con sus valores) y cualquier otro alias (`type Id = string`: una clase «type» sin miembros).
      if (language === 'typescript') for (const match of text.matchAll(/\b(?:export\s+)?(?:declare\s+)?type\s+([A-Za-z_$][\w$]*)\s*(?:<[^=]*?>)?\s*=\s*/g)) {
            if (level[match.index]) continue;
            const at = match.index + match[0].length;
            const builder = new TypeBuilder('class', match[1], 'type');
            if (text[at] === '{') scriptBody(text.slice(at + 1, matching(text, at, '{', '}')), builder, true, language);
            else {
                  // Los textos están vacíos en `text`: los valores se leen del archivo original.
                  const union = new RegExp(`\\btype\\s+${match[1]}\\s*=\\s*((?:\\|?\\s*(['"\`])[^'"\`\\n]*\\2\\s*)+)(?:;|$)`, 'm').exec(source);
                  if (union) {
                        builder.kind = 'enum';
                        for (const value of union[1].matchAll(/(['"`])([^'"`\n]*)\1/g)) builder.literal(/^[A-Za-z_$][\w$]*$/.test(value[2]) ? value[2] : JSON.stringify(value[2]));
                  }
            }
            types.push(builder.build());
      }
      // JavaScript: `const Estado = Object.freeze({ NUEVO: 'nuevo', … })` es un enum.
      for (const match of text.matchAll(/\b(?:export\s+)?(?:const|let|var)\s+([A-Z][\w$]*)\s*=\s*Object\.freeze\(\s*\{/g)) {
            if (level[match.index]) continue;
            const open = match.index + match[0].length - 1;
            const builder = new TypeBuilder('enum', match[1]);
            for (const item of splitTop(text.slice(open + 1, matching(text, open, '{', '}')), ',')) { const id = /^([A-Za-z_$][\w$]*)/.exec(item)?.[1]; if (id) builder.literal(id); }
            types.push(builder.build());
      }
      return types;
}

/** `@Component({…})`, `@Input()`: fuera (no son parte de la declaración). */
function withoutDecorators(text: string): string {
      let out = '';
      for (let i = 0; i < text.length; i++) {
            const match = text[i] === '@' ? /^@[A-Za-z_$][\w$.]*/.exec(text.slice(i, i + 200)) : null;
            if (!match) { out += text[i]; continue; }
            let j = i + match[0].length;
            if (text[j] === '(') j = matching(text, j, '(', ')') + 1;
            out += ' ';
            i = j - 1;
      }
      return out;
}

function scriptParams(text: string): Param[] {
      return splitTop(text, ',').map(part => {
            let rest = part.trim();
            const modifiers: string[] = [];
            for (let match; (match = /^(public|private|protected|readonly|override)\s+/.exec(rest));) { modifiers.push(match[1]); rest = rest.slice(match[0].length); }
            rest = rest.replace(/^\.\.\./, '');
            const name = /^([A-Za-z_$][\w$]*)\s*(\?)?/.exec(rest);
            const colon = topLevel(rest, ':');
            const equals = topLevel(rest, '=');
            const type = colon >= 0 ? rest.slice(colon + 1, equals > colon ? equals : undefined).trim() : undefined;
            return {
                  name: name?.[1] ?? (rest.startsWith('{') ? 'options' : 'value'), type: type || undefined, optional: !!name?.[2] || equals >= 0,
                  promoted: modifiers.some(modifier => modifier !== 'override'), visibility: modifiers.includes('private') ? '-' : modifiers.includes('protected') ? '#' : '+',
            };
      });
}

function scriptBody(body: string, builder: TypeBuilder, isInterface: boolean, language: 'typescript' | 'javascript'): void {
      const bodies: { body: string; params: Param[]; constructor: boolean }[] = [];
      for (const statement of statements(body)) {
            let rest = statement.text.replace(/\s+/g, ' ').trim();
            if (!rest || rest === 'static') continue;
            const modifiers = new Set<string>();
            for (let match; (match = /^(public|private|protected|static|readonly|abstract|declare|override|async|accessor|export|default)\s+(?=[#A-Za-z_$*[])/.exec(rest));) { modifiers.add(match[1]); rest = rest.slice(match[0].length); }
            const accessor = /^(get|set)\s+(?=[#A-Za-z_$])/.exec(rest);
            if (accessor) rest = rest.slice(accessor[0].length);
            rest = rest.replace(/^\*\s*/, '');
            const named = /^(#?[A-Za-z_$][\w$]*)\s*([?!])?\s*/.exec(rest);
            if (!named) continue;
            const name = named[1].replace(/^#/, '');
            const visibility = named[1].startsWith('#') || modifiers.has('private') ? '-' : modifiers.has('protected') ? '#' : '+';
            let after = rest.slice(named[0].length);
            if (after.startsWith('<')) after = after.slice(matching(after, 0, '<', '>') + 1).trim();
            if (after.startsWith('(')) {
                  const close = matching(after, 0, '(', ')');
                  const params = scriptParams(after.slice(1, close));
                  const returns = language === 'typescript' ? /^\s*:\s*(.+)$/.exec(after.slice(close + 1))?.[1].trim() : undefined;
                  if (name === 'constructor') {
                        for (const param of params) if (param.promoted) builder.attribute(param.visibility!, param.name, param.type, !param.optional);
                        for (const param of params) if (param.type) builder.use(param.type);
                        if (statement.block !== undefined && !isInterface) builder.construct(visibility, params);
                        bodies.push({ body: statement.block ?? '', params, constructor: true });
                        continue;
                  }
                  builder.method(visibility, name, params, returns, { isStatic: modifiers.has('static'), isAbstract: modifiers.has('abstract') || isInterface || statement.block === undefined }, statement.block ?? '');
                  bodies.push({ body: statement.block ?? '', params, constructor: false });
                  continue;
            }
            let type: string | undefined, value: string | undefined;
            if (after.startsWith(':')) {
                  const equals = topLevel(after, '=');
                  type = (equals < 0 ? after.slice(1) : after.slice(1, equals)).trim();
                  value = equals < 0 ? undefined : after.slice(equals + 1).trim();
            } else if (after.startsWith('=')) value = after.slice(1).trim();
            // `manejar = (evento) => { … }`: un método escrito como atributo.
            const arrow = value && /^(?:async\s+)?(?:\(([^)]*)\)|([A-Za-z_$][\w$]*))\s*(?::\s*[^=]+)?=>/.exec(value);
            if (arrow) {
                  builder.method(visibility, name, scriptParams(arrow[1] ?? arrow[2] ?? ''), undefined, { isStatic: modifiers.has('static') }, `${value} ${statement.block ?? ''}`);
                  continue;
            }
            const inferred = type ? {} : inferValue(value, new Map());
            builder.attribute(visibility, name, type ?? inferred.type, named[2] !== '?' && (value !== undefined || modifiers.has('readonly')), undefined, modifiers.has('static'));
            if (value) builder.use(value);
      }
      // Lo que se asigna a `this` dentro de los métodos: atributos (JavaScript: los del constructor) y a quién guarda.
      if (language !== 'javascript') return;
      bodies.sort((a, b) => Number(b.constructor) - Number(a.constructor));
      for (const { body: code, params, constructor } of bodies) {
            const types = new Map(params.map(param => [param.name, param.type]));
            for (const param of params) builder.hintUse(param.name);
            for (const match of code.matchAll(/\bthis\.(#?[A-Za-z_$][\w$]*)\s*=(?![=>])\s*([^;\n]*)/g)) {
                  const field = match[1].replace(/^#/, '');
                  // Lo que el constructor ya dejó (con su multiplicidad) no lo cambia un setter.
                  if (!constructor && builder.hasAttribute(field)) continue;
                  const inferred = inferValue(match[2], types);
                  if (!builder.hasAttribute(field)) builder.attribute(match[1].startsWith('#') ? '-' : '+', field, inferred.type, constructor);
                  else if (inferred.type) builder.stores(inferred.type, constructor);
                  if (inferred.hint) builder.hintField(inferred.hint, constructor ? '1' : '0..1');
            }
            for (const match of code.matchAll(/\bthis\.(#?[A-Za-z_$][\w$]*)\.(?:push|unshift|add)\(\s*([^;\n]*)/g)) {
                  const inferred = inferValue(match[2].replace(/\)\s*$/, ''), types);
                  if (inferred.type) builder.stores(`${inferred.type}[]`, true);
                  else if (inferred.hint) builder.hintField(inferred.hint, '*');
            }
      }
}

// ─── PHP ─────────────────────────────────────────────────────────────────────────────────────────────────────────────

function readPhp(source: string): CodeType[] {
      // `/** @var Item[] */ public array $items`: el tipo del comentario dice qué guarda el arreglo.
      const typed = source.replace(/\/\*\*\s*@var\s+([^\s*]+)[^*]*(?:\*(?!\/)[^*]*)*\*\/(\s*(?:(?:public|private|protected|readonly|static|var)\s+)+)(?:\??[\w\\]+\s+)?(?=\$)/g, (_, doc: string, modifiers: string) => `${modifiers}${doc} `);
      const text = strip(typed, 'php');
      const types: CodeType[] = [];
      const declaration = /\b((?:(?:abstract|final|readonly)\s+)*)(class|interface|trait|enum)\s+([A-Za-z_]\w*)/g;
      for (let match; (match = declaration.exec(text));) {
            const keyword = match[2];
            // `trait`: una clase «trait» (se usa con `use` dentro de otra); `readonly class`: un record.
            const builder = new TypeBuilder(keyword === 'interface' ? 'interface' : keyword === 'enum' ? 'enum' : /abstract/.test(match[1]) ? 'abstract' : /readonly/.test(match[1]) ? 'record' : 'class', match[3], keyword === 'trait' ? 'trait' : undefined);
            const body = bodyAfter(text, match.index + match[0].length);
            if (!body) continue;
            const header = text.slice(match.index + match[0].length, body.open);
            builder.parents.push(...namesAfter(header, 'extends'));
            builder.contracts.push(...namesAfter(header, 'implements'));
            phpBody(text.slice(body.open + 1, body.close), builder, keyword === 'interface');
            types.push(builder.build());
            declaration.lastIndex = body.close;
      }
      return types;
}

const phpName = (type: string) => type.replace(/(?:\\?[A-Za-z_]\w*\\)+/g, '').trim();

function phpParams(text: string): Param[] {
      return splitTop(text, ',').map(part => {
            const match = /^((?:(?:public|private|protected|readonly)\s+)*)(?:([?\w\\|]+(?:\[\])?)\s+)?&?(?:\.\.\.)?\$(\w+)(\s*=.*)?$/s.exec(part.trim());
            if (!match) return undefined;
            return { name: match[3], type: match[2] ? phpName(match[2]) : undefined, optional: !!match[4] || !!match[2]?.startsWith('?'), promoted: /public|private|protected/.test(match[1]), visibility: /private/.test(match[1]) ? '-' : /protected/.test(match[1]) ? '#' : '+' };
      }).filter((param): param is NonNullable<typeof param> => !!param);
}

function phpBody(body: string, builder: TypeBuilder, isInterface: boolean): void {
      for (const segment of semicolonSegments(body)) {
            const text = segment.text.replace(/\s+/g, ' ').trim();
            if (!text || /^use\s/.test(text)) continue;
            const literal = /^case\s+([A-Za-z_]\w*)/.exec(text);
            if (literal) { builder.literal(literal[1]); continue; }
            const constant = /^(?:(?:public|private|protected|final)\s+)*const\s+(?:[\w\\]+\s+)?([A-Za-z_]\w*)/.exec(text);
            if (constant) { builder.attribute('+', constant[1], undefined, true, undefined, true); continue; }
            const fn = /^((?:(?:public|private|protected|static|abstract|final)\s+)*)function\s+&?\s*([A-Za-z_]\w*)\s*\(/.exec(text);
            if (fn) {
                  const open = fn[0].length - 1;
                  const close = matching(text, open, '(', ')');
                  const params = phpParams(text.slice(open + 1, close));
                  const returns = /^\s*:\s*([?\w\\|]+)/.exec(text.slice(close + 1))?.[1];
                  if (fn[2] === '__construct') {
                        for (const param of params) if (param.promoted) builder.attribute(param.visibility!, param.name, param.type, !param.optional);
                        builder.use(`${params.map(param => param.type ?? '').join(' ')} ${segment.block ?? ''}`);
                        if (segment.block !== undefined) builder.construct(/private/.test(fn[1]) ? '-' : /protected/.test(fn[1]) ? '#' : '+', params);
                        continue;
                  }
                  if (fn[2].startsWith('__')) continue;
                  const visibility = /private/.test(fn[1]) ? '-' : /protected/.test(fn[1]) ? '#' : '+';
                  builder.method(visibility, fn[2], params, returns && phpName(returns), { isStatic: /static/.test(fn[1]), isAbstract: /abstract/.test(fn[1]) || isInterface || segment.block === undefined }, segment.block ?? '');
                  continue;
            }
            const property = /^((?:(?:public|private|protected|static|readonly|var)\s+)+)([?\w\\|[\]<>]+\s+)?\$(\w+)(\s*=\s*(.*))?$/.exec(text);
            if (property) {
                  const visibility = /private/.test(property[1]) ? '-' : /protected/.test(property[1]) ? '#' : '+';
                  const type = property[2] ? phpName(property[2]) : undefined;
                  builder.attribute(visibility, property[3], type, !!property[4] || /readonly/.test(property[1]), type === 'array' ? '' : undefined, /\bstatic\b/.test(property[1]));
                  if (property[5]) builder.use(property[5]);
            }
      }
}

// ─── Python ──────────────────────────────────────────────────────────────────────────────────────────────────────────

const indentOf = (line: string) => /^[ \t]*/.exec(line)![0].replace(/\t/g, '    ').length;

/** Una línea lógica: sigue en las siguientes mientras haya paréntesis o corchetes abiertos. */
function logicalLine(lines: readonly string[], index: number): { text: string; next: number } {
      let text = lines[index];
      let next = index + 1;
      const open = (value: string) => (value.match(/[([{]/g) ?? []).length - (value.match(/[)\]}]/g) ?? []).length;
      while (open(text) > 0 && next < lines.length) text += ` ${lines[next++].trim()}`;
      return { text, next };
}

const pythonVisibility = (name: string) => /^__(?!.*__$)/.test(name) ? '-' : name.startsWith('_') ? '#' : '+';

function readPython(source: string): CodeType[] {
      const lines = strip(source, 'python').split('\n');
      const types: CodeType[] = [];
      let decorators: string[] = [];
      for (let i = 0; i < lines.length; i++) {
            if (!lines[i].trim() || indentOf(lines[i])) continue;
            const { text, next } = logicalLine(lines, i);
            const trimmed = text.trim();
            if (trimmed.startsWith('@')) { decorators.push(trimmed); continue; }
            const header = /^class\s+([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s*(?:\(([\s\S]*)\))?\s*:/.exec(trimmed);
            if (!header) { decorators = []; continue; }
            let end = next;
            while (end < lines.length && (!lines[end].trim() || indentOf(lines[end]) > 0)) end++;
            const bases = splitTop(header[2] ?? '', ',').filter(base => !/^\w+\s*=/.test(base));
            const names = bases.map(base => withoutGenerics(base.replace(/\[.*\]$/s, '')).split('.').pop()!.trim());
            const dataclass = decorators.find(decorator => /^@(?:dataclasses\.)?dataclass\b/.test(decorator));
            const kind: JavaType['kind'] = names.some(name => /^(?:Enum|IntEnum|StrEnum|Flag|IntFlag)$/.test(name)) ? 'enum'
                  : names.includes('Protocol') ? 'interface'
                  : dataclass && /frozen\s*=\s*True/.test(dataclass) ? 'record'
                  : names.some(name => /^(?:ABC|ABCMeta)$/.test(name)) ? 'abstract' : 'class';
            // Lo que Python tiene y UML no: `TypedDict` (clase «TypedDict»), `NamedTuple` (record «NamedTuple») y un
            // `@dataclass` que no es inmutable (clase «dataclass»).
            const special = names.includes('TypedDict') ? { kind: 'class' as const, stereotype: 'TypedDict' }
                  : names.includes('NamedTuple') ? { kind: 'record' as const, stereotype: 'NamedTuple' }
                  : kind === 'class' && dataclass ? { kind, stereotype: 'dataclass' } : { kind };
            const builder = new TypeBuilder(special.kind, header[1], special.stereotype);
            builder.parents.push(...names.filter(name => /^[A-Za-z_]\w*$/.test(name) && !/^(?:ABC|ABCMeta|Protocol|Generic|object|Enum|IntEnum|StrEnum|Flag|IntFlag|NamedTuple|TypedDict|str|int|float|bytes)$/.test(name)));
            pythonBody(lines.slice(next, end), builder, !!dataclass || !!special.stereotype);
            if (kind === 'class' && builder.methods.some(method => method.isAbstract)) builder.kind = 'abstract';
            types.push(builder.build());
            decorators = [];
            i = end - 1;
      }
      return types;
}

function pythonParams(text: string, dropFirst: boolean): Param[] {
      const params = splitTop(text, ',').filter(part => part !== '*' && part !== '/').map(part => {
            const match = /^\*{0,2}([A-Za-z_]\w*)\s*(?::\s*([^=]+?))?\s*(=.*)?$/s.exec(part.trim());
            return match ? { name: match[1], type: match[2]?.trim(), optional: !!match[3] } : undefined;
      }).filter((param): param is NonNullable<typeof param> => !!param);
      return dropFirst && params.length && /^(?:self|cls)$/.test(params[0].name) ? params.slice(1) : params;
}

function pythonBody(lines: readonly string[], builder: TypeBuilder, dataclass: boolean): void {
      const first = lines.find(line => line.trim());
      if (!first) return;
      const indent = indentOf(first);
      let decorators: string[] = [];
      const bodies: { body: string; params: Param[]; constructor: boolean }[] = [];
      for (let k = 0; k < lines.length; k++) {
            const line = lines[k];
            if (!line.trim() || indentOf(line) !== indent) continue;
            const { text, next } = logicalLine(lines, k);
            const trimmed = text.trim();
            if (trimmed.startsWith('@')) { decorators.push(trimmed); continue; }
            const def = /^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/.exec(trimmed);
            if (def) {
                  const open = def[0].length - 1;
                  const close = matching(trimmed, open, '(', ')');
                  const isStatic = decorators.some(decorator => /^@staticmethod\b/.test(decorator));
                  const params = pythonParams(trimmed.slice(open + 1, close), !isStatic);
                  const returns = /^\s*->\s*([^:]+):/.exec(trimmed.slice(close + 1))?.[1].trim();
                  let end = next;
                  while (end < lines.length && (!lines[end].trim() || indentOf(lines[end]) > indent)) end++;
                  const body = [trimmed.slice(close + 1).replace(/^[^:]*:/, ''), ...lines.slice(next, end)].join('\n');
                  const name = def[1];
                  bodies.push({ body, params, constructor: name === '__init__' });
                  if (!/^__\w+__$/.test(name)) {
                        builder.method(pythonVisibility(name), name, params, returns, {
                              isStatic: isStatic || decorators.some(decorator => /^@classmethod\b/.test(decorator)),
                              isAbstract: decorators.some(decorator => /abstractmethod/.test(decorator)) || builder.kind === 'interface',
                        }, body);
                  } else builder.use(`${params.map(param => param.type ?? '').join(' ')} ${body}`);
                  if (name === '__init__') builder.construct('+', params);
                  decorators = [];
                  k = end - 1;
                  continue;
            }
            decorators = [];
            if (builder.kind === 'enum') {
                  const literal = /^([A-Za-z_]\w*)\s*=/.exec(trimmed);
                  if (literal) { builder.literal(literal[1]); continue; }
            }
            const annotated = /^([A-Za-z_]\w*)\s*:\s*([^=]+?)\s*(?:=\s*(.*))?$/.exec(trimmed);
            if (annotated) {
                  // Un dataclass recibe sus atributos al crearse: siempre tienen valor (salvo Optional).
                  // `ClassVar[int]`: de la clase (estático), no de cada objeto.
                  const classVar = /^(?:typing\.)?ClassVar\s*\[(.*)\]$/.exec(annotated[2].trim());
                  builder.attribute(pythonVisibility(annotated[1]), annotated[1], classVar ? classVar[1].trim() : annotated[2], dataclass || annotated[3] !== undefined, undefined, !!classVar);
                  if (annotated[3]) builder.use(annotated[3]);
                  continue;
            }
            const assigned = /^([A-Za-z_]\w*)\s*=\s*(.*)$/.exec(trimmed);
            // Asignado en el cuerpo de la clase, sin tipo: un atributo de la clase (estático).
            if (assigned) builder.attribute(pythonVisibility(assigned[1]), assigned[1], inferValue(assigned[2], new Map()).type, true, undefined, true);
      }
      // `self.x = …` en los métodos: atributos (los del constructor primero) y a quién guarda.
      bodies.sort((a, b) => Number(b.constructor) - Number(a.constructor));
      for (const { body, params, constructor } of bodies) {
            const types = new Map(params.map(param => [param.name, param.type]));
            for (const match of body.matchAll(/\bself\.([A-Za-z_]\w*)\s*(?::\s*([^=\n]+?))?\s*=(?!=)\s*([^\n]*)/g)) {
                  const [, field, annotation, value] = match;
                  if (builder.hasAttribute(field) && !constructor) continue;
                  const type = annotation?.trim() ?? inferValue(value, types).type;
                  if (!builder.hasAttribute(field)) builder.attribute(pythonVisibility(field), field, type, constructor && value.trim() !== 'None');
                  else if (type) builder.stores(type, true);
            }
            for (const match of body.matchAll(/\bself\.([A-Za-z_]\w*)\.(?:append|add|insert)\(\s*([^\n]*)/g)) {
                  const inferred = inferValue(match[2].replace(/\)\s*$/, ''), types);
                  if (inferred.type) builder.stores(`${inferred.type}[]`, true);
            }
      }
}

// ─── Kotlin ──────────────────────────────────────────────────────────────────────────────────────────────────────────

function readKotlin(source: string): CodeType[] {
      const text = withoutDecorators(strip(source, 'kotlin'));
      const level = depths(text);
      const types: CodeType[] = [];
      const declaration = /\b((?:(?:public|private|protected|internal|abstract|open|final|sealed|data|enum|inner|value|annotation|expect|actual|fun)\s+)*)(class|interface|object)\s+([A-Za-z_]\w*)/g;
      for (let match; (match = declaration.exec(text));) {
            if (level[match.index]) continue;
            const modifiers = match[1];
            const kind: JavaType['kind'] = match[2] === 'interface' ? 'interface' : /\benum\b/.test(modifiers) ? 'enum' : /\bdata\b/.test(modifiers) ? 'record' : /\b(?:abstract|sealed)\b/.test(modifiers) ? 'abstract' : 'class';
            // Lo que Kotlin tiene y UML no: `object` (un único objeto), `sealed`, `annotation class`, `value class`.
            const stereotype = match[2] === 'object' ? 'object' : /\bsealed\b/.test(modifiers) ? 'sealed' : /\bannotation\b/.test(modifiers) ? 'annotation' : /\bvalue\b/.test(modifiers) ? 'value' : undefined;
            const builder = new TypeBuilder(kind, match[3], stereotype);
            let i = match.index + match[0].length;
            const skip = () => { while (i < text.length && /[ \t]/.test(text[i])) i++; };
            skip();
            if (text[i] === '<') { i = matching(text, i, '<', '>') + 1; skip(); }
            const constructorKeyword = /^(?:(?:private|protected|internal|public)\s+)?constructor\s*/.exec(text.slice(i));
            if (constructorKeyword) i += constructorKeyword[0].length;
            if (text[i] === '(') {
                  const close = matching(text, i, '(', ')');
                  const primary: Param[] = [];
                  for (const part of splitTop(text.slice(i + 1, close), ',')) {
                        const param = /^((?:(?:private|protected|internal|public|override|open)\s+)*)(val|var)?\s*([A-Za-z_]\w*)\s*:\s*([^=]+?)\s*(=.*)?$/s.exec(part);
                        if (param) primary.push({ name: param[3], type: param[4].trim() });
                        if (param?.[2]) builder.attribute(/private/.test(param[1]) ? '-' : /protected/.test(param[1]) ? '#' : /internal/.test(param[1]) ? '~' : '+', param[3], param[4].trim(), true);
                  }
                  // El de una `data class` son sus componentes: ya se ven como atributos.
                  if (primary.length && (kind === 'class' || kind === 'abstract')) builder.construct(/private/.test(constructorKeyword?.[0] ?? '') ? '-' : /protected/.test(constructorKeyword?.[0] ?? '') ? '#' : '+', primary);
                  i = close + 1;
            }
            // Supertipos: `: Base(args), Interfaz` (los que se construyen son clases; los demás, interfaces).
            const rest = /^\s*:\s*([^{\n]*)/.exec(text.slice(i));
            if (rest) {
                  for (const part of splitTop(rest[1].replace(/\bwhere\b.*$/s, ''), ',')) {
                        const name = withoutGenerics(part).replace(/\bby\b.*$/s, '').trim();
                        const simple = /^([\w.]+)/.exec(name)?.[1].split('.').pop();
                        if (!simple) continue;
                        if (kind === 'interface' || name.includes('(')) builder.parents.push(simple); else builder.contracts.push(simple);
                  }
                  i += rest[0].length;
            }
            while (i < text.length && /\s/.test(text[i]) && text[i] !== '\n') i++;
            if (text[i] === '{' || (text[i] === '\n' && /^\s*\{/.test(text.slice(i)))) {
                  i = text.indexOf('{', i);
                  const close = matching(text, i, '{', '}');
                  let body = text.slice(i + 1, close);
                  if (kind === 'enum') {
                        const end = topLevel(body, ';');
                        for (const entry of splitTop(end < 0 ? body : body.slice(0, end), ',')) { const id = /^([A-Za-z_]\w*)/.exec(entry)?.[1]; if (id) builder.literal(id); }
                        body = end < 0 ? '' : body.slice(end + 1);
                  }
                  kotlinBody(body, builder, kind === 'interface', false);
                  declaration.lastIndex = close;
            }
            types.push(builder.build());
      }
      return types;
}

function kotlinBody(body: string, builder: TypeBuilder, isInterface: boolean, isStatic: boolean): void {
      for (const statement of statements(body)) {
            let rest = statement.text.replace(/\s+/g, ' ').trim();
            if (/^companion\s+object\b/.test(rest) && statement.block !== undefined) { kotlinBody(statement.block, builder, false, true); continue; }
            if (!rest || /^(?:init|get|set)\b/.test(rest)) continue;
            const modifiers = new Set<string>();
            for (let match; (match = /^(public|private|protected|internal|override|open|abstract|final|lateinit|const|suspend|inline|operator|infix|tailrec|external)\s+/.exec(rest));) { modifiers.add(match[1]); rest = rest.slice(match[0].length); }
            const visibility = modifiers.has('private') ? '-' : modifiers.has('protected') ? '#' : modifiers.has('internal') ? '~' : '+';
            if (/^constructor\s*\(/.test(rest)) {
                  const open = rest.indexOf('(');
                  builder.construct(visibility, splitTop(rest.slice(open + 1, matching(rest, open, '(', ')')), ',').map(part => /^(?:vararg\s+)?([A-Za-z_]\w*)\s*:\s*([^=]+?)\s*(=.*)?$/s.exec(part)).filter(Boolean).map(match => ({ name: match![1], type: match![2].trim() })));
                  if (statement.block) builder.use(statement.block);
                  continue;
            }
            const fn = /^fun\s+(?:<[^>]*>\s*)?(?:[\w.]+\.)?([A-Za-z_]\w*)\s*\(/.exec(rest);
            if (fn) {
                  const open = fn[0].length - 1;
                  const close = matching(rest, open, '(', ')');
                  const params = splitTop(rest.slice(open + 1, close), ',').map(part => /^(?:vararg\s+)?([A-Za-z_]\w*)\s*:\s*([^=]+?)\s*(=.*)?$/s.exec(part)).filter(Boolean).map(match => ({ name: match![1], type: match![2].trim() }));
                  const tail = rest.slice(close + 1);
                  const returns = /^\s*:\s*([^={]+)/.exec(tail)?.[1].trim();
                  builder.method(visibility, fn[1], params, returns, { isStatic, isAbstract: modifiers.has('abstract') || (isInterface && statement.block === undefined && !tail.includes('=')) }, `${tail} ${statement.block ?? ''}`);
                  continue;
            }
            const property = /^(val|var)\s+([A-Za-z_]\w*)\s*(?::\s*([^=]+?))?\s*(?:(=|by)\s*(.*))?$/.exec(rest);
            if (property) {
                  const type = property[3]?.trim() ?? inferValue(property[5], new Map()).type;
                  builder.attribute(visibility, property[2], type, !!property[4] && !modifiers.has('lateinit'), undefined, isStatic || modifiers.has('const'));
                  if (property[5]) builder.use(property[5]);
            }
      }
}

// ─── C# ──────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** C# se lleva a la forma de Java (modificadores, propiedades, `: Base, IInterfaz`) y se lee con java-members.ts. */
function readCsharp(source: string): CodeType[] {
      let text = strip(source, 'csharp');
      text = text.replace(/(^|[\s(,])\[\s*[A-Z][\w.]*(?:\([^\]]*\))?(?:\s*,\s*[A-Z][\w.]*(?:\([^\]]*\))?)*\s*\]/g, '$1 ');
      text = text.replace(/\b(?:internal|sealed|partial|override|virtual|async|unsafe|extern|required|volatile)\b/g, ' ');
      text = text.replace(/\breadonly\b/g, 'final').replace(/\bconst\b/g, 'static final');
      // `struct` y `record struct`: su figura (clase o record) con «struct».
      const structs = new Set([...text.matchAll(/\bstruct\s+([A-Za-z_]\w*)/g)].map(match => match[1]));
      text = text.replace(/\brecord\s+(?:class|struct)\b/g, 'record').replace(/\bstruct\b/g, 'class');
      // Propiedades automáticas: `public Cliente Cliente { get; set; }` es un atributo.
      text = text.replace(/\{\s*(?:(?:public|private|protected|init|get|set)\s*;\s*)+\}(\s*=)?/g, (_, equals: string | undefined) => equals ? ' =' : ';');
      // Cabecera: `class Pedido : Entidad, IPagable` → `class Pedido extends Entidad implements IPagable`.
      text = text.replace(/\b(class|interface|record|enum)(\s+[A-Za-z_]\w*\s*(?:<[^>{]*>)?\s*(?:\([^)]*\))?)\s*:\s*([^{;]+?)(?=\s*(?:\bwhere\b|\{|;))/g, (_, keyword: string, head: string, bases: string) => {
            if (keyword === 'enum') return `${keyword}${head}`;
            const list = splitTop(bases, ',').map(base => base.replace(/\(.*$/s, '').trim());
            if (keyword === 'interface') return `${keyword}${head} extends ${list.join(', ')}`;
            const contracts = list.filter(base => /^I[A-Z]/.test(base.split('.').pop()!));
            const parent = list.find(base => !contracts.includes(base));
            return `${keyword}${head}${parent ? ` extends ${parent}` : ''}${contracts.length ? ` implements ${contracts.join(', ')}` : ''}`;
      });
      const types: CodeType[] = [];
      const declaration = /\b((?:(?:public|private|protected|static|abstract|final)\s+)*)(class|interface|enum|record)\s+([A-Za-z_]\w*)/g;
      for (let match; (match = declaration.exec(text));) {
            let end = match.index + match[0].length;
            while (end < text.length && text[end] !== '{' && text[end] !== ';') end = text[end] === '(' ? matching(text, end, '(', ')') + 1 : end + 1;
            if (text[end] === '{') end = matching(text, end, '{', '}');
            const read = readJavaMethods(text.slice(match.index, end + 1));
            if (read) types.push({ ...read.type, ...(structs.has(read.type.name) ? { stereotype: 'struct' } : {}), methods: read.methods });
            declaration.lastIndex = end;
      }
      return types;
}

// ─── Rust ────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** `&'a mut Vec<Item>` → `Vec<Item>`; `[Item; 3]` → `Item[]`. */
function rustType(type: string): string {
      return type.replace(/&\s*(?:'\w+\s+)?(?:mut\s+)?/g, '').replace(/\b(?:dyn|impl)\s+/g, '').replace(/\[\s*([^;\]]+?)\s*(?:;[^\]]*)?\]/g, '$1[]').trim();
}

function readRust(source: string): CodeType[] {
      const text = strip(source, 'rust').replace(/#!?\[[^\]]*\]/g, ' ');
      const level = depths(text);
      const builders = new Map<string, TypeBuilder>();
      const impls: { type: string; contract?: string; body: string }[] = [];
      const item = /\b(pub(?:\([^)]*\))?\s+)?(struct|enum|trait|impl)\b/g;
      for (let match; (match = item.exec(text));) {
            if (level[match.index]) continue;
            const after = match.index + match[0].length;
            if (match[2] === 'impl') {
                  const body = bodyAfter(text, after);
                  if (!body) continue;
                  let header = text.slice(after, body.open).trim();
                  if (header.startsWith('<')) header = header.slice(matching(header, 0, '<', '>') + 1).trim();
                  const parts = /^(?:([\w:]+)\s+for\s+)?&?([\w:]+)/.exec(withoutGenerics(header).replace(/\bwhere\b.*$/s, '').trim());
                  if (parts) impls.push({ type: parts[2].split('::').pop()!, contract: parts[1]?.split('::').pop(), body: text.slice(body.open + 1, body.close) });
                  item.lastIndex = body.close;
                  continue;
            }
            const named = /^\s*([A-Za-z_]\w*)/.exec(text.slice(after));
            if (!named) continue;
            const name = named[1];
            // `struct`: una clase «struct»; `trait`: una interfaz «trait».
            const builder = new TypeBuilder(match[2] === 'trait' ? 'interface' : match[2] === 'enum' ? 'enum' : 'class', name, match[2] === 'enum' ? undefined : match[2]);
            builders.set(name, builder);
            let i = after + named[0].length;
            while (/\s/.test(text[i] ?? '')) i++;
            if (text[i] === '<') { i = matching(text, i, '<', '>') + 1; while (/\s/.test(text[i] ?? '')) i++; }
            if (match[2] === 'struct' && text[i] === '(') {
                  const close = matching(text, i, '(', ')');
                  splitTop(text.slice(i + 1, close), ',').forEach((field, index) => {
                        const type = field.replace(/^pub(?:\([^)]*\))?\s+/, '');
                        builder.attribute(/^pub\b/.test(field) ? '+' : '-', String(index), type, true, rustType(type));
                  });
                  item.lastIndex = close;
                  continue;
            }
            if (match[2] === 'trait') {
                  const header = text.slice(i, text.indexOf('{', i));
                  const supers = /^\s*:\s*(.*)$/s.exec(header.replace(/\bwhere\b.*$/s, ''));
                  if (supers) builder.parents.push(...supers[1].split('+').map(part => withoutGenerics(part).trim().split('::').pop()!).filter(part => /^[A-Z]\w*$/.test(part) && part !== 'Sized'));
            }
            if (text[i] === ';') continue;
            const brace = text.indexOf('{', i);
            if (brace < 0) continue;
            const close = matching(text, brace, '{', '}');
            const body = text.slice(brace + 1, close);
            if (match[2] === 'struct') {
                  for (const field of splitTop(body, ',')) {
                        const parts = /^(pub(?:\([^)]*\))?\s+)?([A-Za-z_]\w*)\s*:\s*(.+)$/s.exec(field);
                        if (parts) builder.attribute(parts[1] ? '+' : '-', parts[2], parts[3].replace(/\s+/g, ' ').trim(), true, rustType(parts[3]));
                  }
            } else if (match[2] === 'enum') {
                  for (const variant of splitTop(body, ',')) { const id = /^([A-Za-z_]\w*)/.exec(variant)?.[1]; if (id) builder.literal(id); }
            } else rustFunctions(body, builder, true);
            item.lastIndex = close;
      }
      for (const impl of impls) {
            const builder = builders.get(impl.type);
            if (!builder) continue;
            if (impl.contract) builder.contracts.push(impl.contract);
            rustFunctions(impl.body, builder, false, !!impl.contract);
      }
      return [...builders.values()].map(builder => builder.build());
}

/** `public`: los de un `impl Trait for Tipo` (los del trait son públicos aunque no lleven `pub`). */
function rustFunctions(body: string, builder: TypeBuilder, isTrait: boolean, isPublic = false): void {
      for (const segment of semicolonSegments(body)) {
            const text = segment.text.replace(/\s+/g, ' ').trim();
            const fn = /^(pub(?:\([^)]*\))?\s+)?(?:(?:async|const|unsafe|extern\s*"[^"]*")\s+)*fn\s+([A-Za-z_]\w*)\s*(?:<[^(]*>)?\s*\(/.exec(text);
            if (!fn) continue;
            const open = fn[0].length - 1;
            const close = matching(text, open, '(', ')');
            const parts = splitTop(text.slice(open + 1, close), ',');
            const hasSelf = !!parts[0] && /^(?:&\s*(?:'\w+\s+)?)?(?:mut\s+)?self\b/.test(parts[0]);
            const params = parts.slice(hasSelf ? 1 : 0).map(part => /^(?:mut\s+)?([A-Za-z_]\w*)\s*:\s*(.+)$/s.exec(part)).filter(Boolean).map(match => ({ name: match![1], type: match![2].trim() }));
            const returns = /^\s*->\s*(.+?)(?:\s+where\b.*)?$/.exec(text.slice(close + 1))?.[1].trim();
            builder.method(fn[1] || isTrait || isPublic ? '+' : '-', fn[2], params, returns, { isStatic: !hasSelf, isAbstract: isTrait && segment.block === undefined }, segment.block ?? '');
      }
}

// ─── Go ──────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** `[]*Item` → `Item?[]`, `map[string]*Item` → `Map<string, Item?>`, `*Item` → `Item?` (un puntero puede ser nil). */
function goType(type: string): string {
      const text = type.trim();
      if (text.startsWith('*')) return `${goType(text.slice(1))}?`;
      const slice = /^\[[^\]]*\](.+)$/.exec(text);
      if (slice) return `${goType(slice[1])}[]`;
      const map = /^map\[([^\]]+)\](.+)$/.exec(text);
      if (map) return `Map<${goType(map[1])}, ${goType(map[2])}>`;
      return text;
}

/** `a, b int, c string`: los nombres sin tipo toman el del siguiente. */
function goParams(text: string): Param[] {
      const parts = splitTop(text, ',');
      const params: Param[] = [];
      let type: string | undefined;
      for (let i = parts.length - 1; i >= 0; i--) {
            const match = /^([A-Za-z_]\w*)\s+(.+)$/s.exec(parts[i]);
            if (match) { type = match[2].trim(); params.unshift({ name: match[1], type }); }
            else if (type && /^[A-Za-z_]\w*$/.test(parts[i])) params.unshift({ name: parts[i], type });
            else params.unshift({ name: `arg${i}`, type: parts[i] });
      }
      return params;
}

function readGo(source: string): CodeType[] {
      const text = strip(source, 'go').replace(/``/g, ' ');
      const level = depths(text);
      const builders = new Map<string, TypeBuilder>();
      for (const match of text.matchAll(/(?:\btype\s+|^[ \t]*)([A-Za-z_]\w*)(?:\[[^\]]*\])?\s+(struct|interface)\s*\{/gm)) {
            if (level[match.index]) continue;
            const open = match.index + match[0].length - 1;
            const body = text.slice(open + 1, matching(text, open, '{', '}'));
            // `struct`: una clase «struct».
            const builder = new TypeBuilder(match[2] === 'interface' ? 'interface' : 'class', match[1], match[2] === 'struct' ? 'struct' : undefined);
            builders.set(match[1], builder);
            for (const raw of body.split(/[\n;]/)) {
                  const line = raw.trim();
                  if (!line) continue;
                  const embedded = /^\*?([\w.]+)$/.exec(line);
                  if (embedded) { builder.parents.push(embedded[1].split('.').pop()!); continue; }
                  if (match[2] === 'interface') {
                        const method = /^([A-Za-z_]\w*)\s*\((.*?)\)\s*(.*)$/.exec(line);
                        if (method) builder.method(/^[A-Z]/.test(method[1]) ? '+' : '-', method[1], goParams(method[2]), method[3].replace(/^\((.*)\)$/, '$1').trim() || undefined, { isAbstract: true });
                        continue;
                  }
                  const field = /^([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*)\s+(.+)$/.exec(line);
                  if (field) for (const name of field[1].split(',').map(part => part.trim())) builder.attribute(/^[A-Z]/.test(name) ? '+' : '-', name, field[2].trim(), true, goType(field[2]));
            }
      }
      // Enums: `type Estado int` y un `const ( Nuevo Estado = iota … )`.
      for (const match of text.matchAll(/\btype\s+([A-Za-z_]\w*)\s+(?:u?int\d*|string|byte|rune)[ \t]*$/gm)) if (!level[match.index] && !builders.has(match[1])) builders.set(match[1], new TypeBuilder('enum', match[1]));
      for (const match of text.matchAll(/\bconst\s*\(([\s\S]*?)\)/g)) {
            let current: TypeBuilder | undefined;
            for (const raw of match[1].split('\n')) {
                  const line = raw.trim();
                  const typed = /^([A-Za-z_]\w*)\s+([A-Za-z_]\w*)\s*=/.exec(line);
                  if (typed) { current = builders.get(typed[2]); if (current?.kind === 'enum') current.literal(typed[1]); else current = undefined; continue; }
                  const bare = /^([A-Za-z_]\w*)$/.exec(line);
                  if (bare && current) current.literal(bare[1]);
                  else if (line) current = undefined;
            }
      }
      // Un tipo con nombre sin valores (`type Id string`) y los demás (`type Manejador func(…)`, `type Lista []Item`): una
      // clase «type».
      for (const builder of builders.values()) if (builder.kind === 'enum' && !builder.hasLiterals()) { builder.kind = 'class'; builder.stereotype = 'type'; }
      for (const match of text.matchAll(/\btype\s+([A-Za-z_]\w*)(?:\[[^\]]*\])?\s+(?!struct\b|interface\b|=)\S[^\n]*$/gm)) {
            if (!level[match.index] && !builders.has(match[1])) builders.set(match[1], new TypeBuilder('class', match[1], 'type'));
      }
      // Métodos: `func (p *Pedido) Total() float64 { … }`.
      for (const match of text.matchAll(/\bfunc\s*\(\s*(?:[A-Za-z_]\w*\s+)?\*?\s*([A-Za-z_]\w*)(?:\[[^\]]*\])?\s*\)\s*([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s*\(/g)) {
            const builder = builders.get(match[1]);
            if (!builder) continue;
            const open = match.index + match[0].length - 1;
            const close = matching(text, open, '(', ')');
            const brace = text.indexOf('{', close);
            const returns = text.slice(close + 1, brace < 0 ? undefined : brace).trim().replace(/^\((.*)\)$/s, '$1').trim();
            const body = brace < 0 ? '' : text.slice(brace + 1, matching(text, brace, '{', '}'));
            builder.method(/^[A-Z]/.test(match[2]) ? '+' : '-', match[2], goParams(text.slice(open + 1, close)), returns || undefined, {}, body);
      }
      return [...builders.values()].map(builder => builder.build());
}
