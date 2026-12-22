/**
 * Flujo de llamadas de los métodos del código, para armar un diagrama de secuencia desde un método (ver
 * sequence-from-method.ts). Lenguajes con llaves: Java, Kotlin, C#, TypeScript, JavaScript, PHP, Rust y Go.
 *
 * No es un compilador. Se quitan comentarios y textos (manteniendo las posiciones), se leen los tipos con sus
 * atributos, métodos y padres, y el cuerpo de cada método se recorre sentencia por sentencia:
 * - una llamada `receptor.metodo(...)` cuenta si el tipo del receptor es una clase del proyecto; ese tipo sale de
 *   atributos, parámetros, variables locales, `new X()`, lo que devuelven otros métodos y llamadas estáticas `X.m()`;
 * - `if / else if / else`, `switch / when / match` y `try / catch` se vuelven `alt` (u `opt` si queda un camino);
 * - `for`, `foreach`, `while`, `do`, `loop` y `lista.forEach(x -> …)` se vuelven `loop`.
 * Lo que no se puede saber (un tipo de una biblioteca, una variable sin tipo) no se dibuja.
 */

export type FlowLanguage = 'java' | 'kotlin' | 'csharp' | 'typescript' | 'javascript' | 'php' | 'rust' | 'go';
export const FLOW_LANGUAGES: readonly FlowLanguage[] = ['java', 'kotlin', 'csharp', 'typescript', 'javascript', 'php', 'rust', 'go'];

export interface FlowSource {
      file: string;
      text: string;
      language: FlowLanguage;
      /** Templates en otros archivos: `templateUrl` tal como está escrito → su texto; `''`: el template del propio archivo (`.vue`). */
      markup?: Record<string, string>;
}
interface Source extends FlowSource { masked: string }
interface Range { start: number; end: number }

export interface FlowParam { name: string; type?: string }
export interface FlowMethod {
      name: string;
      owner: string;
      params: FlowParam[];
      /** Tipo de retorno tal como está escrito (sin `void`). */
      returns?: string;
      visibility: '+' | '-' | '#' | '~';
      isStatic: boolean;
      isConstructor: boolean;
      body?: Range;
      expression?: Range;
      /** Un atributo cuyo valor lleva funciones (`form = form(…, { action: () => … })`): su código se lee como el de un método, pero no es miembro. */
      field?: boolean;
      /** Go: el nombre del receptor (`func (s *Servicio) …` → s). */
      receiver?: string;
      source: Source;
      /** Posición de la declaración en el archivo. */
      at: number;
      /** El código suelto de un archivo (las sentencias fuera de clases y funciones: `main.js`, `index.php`). */
      script?: boolean;
}
export type FlowKind = 'class' | 'abstract' | 'interface' | 'enum' | 'record';
export interface FlowType {
      name: string;
      kind: FlowKind;
      supers: string[];
      fields: Map<string, string>;
      methods: FlowMethod[];
      source: Source;
      at: number;
      /** Funciones sueltas de un archivo (Kotlin, Go, Rust, TypeScript, JavaScript, PHP): el nombre del archivo. */
      module?: string;
      /** Los atributos en orden, con su tipo si se conoce (los de JavaScript sin tipo también: `fields` solo guarda los con tipo). */
      attributes?: { name: string; type?: string }[];
}

export type FlowStep =
      /** `waited`: quien llama espera el resultado (`await`, `firstValueFrom(…)`, `.block()`, `.join()`…): lo que el método dejó para "al emitir/resolver" ocurre antes de seguir. */
      | { kind: 'call'; target: string; method: string; args: string; argc: number; create?: boolean; result?: string; waited?: boolean }
      | { kind: 'block'; type: 'alt' | 'opt' | 'loop'; branches: { cond: string; steps: FlowStep[] }[] }
      /**
       * Lo que hay dentro de una función pasada como argumento (`tap(res => …)`, `then(…)`, `subscribe(…)`, `onClick`…):
       * no lo ejecuta el método que se lee, sino quien la recibe. `deferred`: se sabe que es más tarde (al emitir, al
       * resolver, en un evento…): sus llamadas son asíncronas (`->>`).
       */
      | { kind: 'block'; type: 'callback'; deferred: boolean; branches: { cond: string; steps: FlowStep[] }[]; /** La cadena que lo registra: `authApi.login().pipe`, `repo.cargar().then`, `setTimeout`. */ label?: string };

// ─── Texto ───────────────────────────────────────────────────────────────────────────────────────────────────────────

const isIdStart = (c: string | undefined) => !!c && /[A-Za-z_$]/.test(c);
const isId = (c: string | undefined) => !!c && /[\w$]/.test(c);
const OPEN: Record<string, string> = { '(': ')', '[': ']', '{': '}' };
const CLOSE: Record<string, string> = { ')': '(', ']': '[', '}': '{' };

/** El código con comentarios y el contenido de los textos en blanco, con el mismo largo (las posiciones valen). */
export function maskCode(src: string, language: FlowLanguage): string {
      const out = src.split('');
      const blank = (from: number, to: number) => { for (let k = from; k < to && k < out.length; k++) if (out[k] !== '\n' && out[k] !== '\r') out[k] = ' '; };
      const n = src.length;
      let i = 0;
      while (i < n) {
            const c = src[i], d = src[i + 1];
            if ((c === '/' && d === '/') || (c === '#' && language === 'php' && d !== '[')) {
                  let e = src.indexOf('\n', i); if (e < 0) e = n; blank(i, e); i = e; continue;
            }
            if (c === '/' && d === '*') { let e = src.indexOf('*/', i + 2); e = e < 0 ? n : e + 2; blank(i, e); i = e; continue; }
            if (src.startsWith('"""', i)) { let e = src.indexOf('"""', i + 3); if (e < 0) e = n; blank(i + 3, e); i = e + 3; continue; }
            if (c === '`') {
                  let j = i + 1;
                  while (j < n && src[j] !== '`') j += src[j] === '\\' && language !== 'go' ? 2 : 1;
                  blank(i + 1, j); i = j + 1; continue;
            }
            if (c === '"' && src[i - 1] === '@' && language === 'csharp') {
                  let j = i + 1;
                  while (j < n && !(src[j] === '"' && src[j + 1] !== '"')) j += src[j] === '"' ? 2 : 1;
                  blank(i + 1, j); i = j + 1; continue;
            }
            if (c === '"' || c === "'") {
                  // Rust: 'a es un tiempo de vida, no un texto. En los demás, 'x' es un carácter.
                  if (c === "'" && !['typescript', 'javascript', 'php'].includes(language) && !/^'(?:\\.[^']{0,8}|[^'\\])'/.test(src.slice(i, i + 12))) { i++; continue; }
                  let j = i + 1;
                  while (j < n && src[j] !== c && src[j] !== '\n') j += src[j] === '\\' ? 2 : 1;
                  blank(i + 1, j); i = j + 1; continue;
            }
            i++;
      }
      return out.join('');
}

/** El cierre de `(`, `[` o `{` en `open` (o el final). */
/** Las etiquetas de un template (HTML, Angular, Vue o JSX) con sus atributos (los valores `{…}` de JSX completos). */
function markupTags(text: string): { name: string; attrs: { name: string; value: string }[] }[] {
      const out: { name: string; attrs: { name: string; value: string }[] }[] = [];
      const tag = /<([A-Za-z][\w.:-]*)/g;
      for (let match = tag.exec(text); match; match = tag.exec(text)) {
            const attrs: { name: string; value: string }[] = [];
            let i = match.index + match[0].length;
            while (i < text.length) {
                  while (i < text.length && /\s/.test(text[i])) i++;
                  if (text[i] === '>' || text.startsWith('/>', i) || i >= text.length) break;
                  const start = i;
                  while (i < text.length && !/[\s=>]/.test(text[i]) && !text.startsWith('/>', i)) i++;
                  const name = text.slice(start, i);
                  if (!name) { i++; continue; }
                  let value = '';
                  while (i < text.length && /\s/.test(text[i])) i++;
                  if (text[i] === '=') {
                        i++;
                        while (i < text.length && /\s/.test(text[i])) i++;
                        const quote = text[i];
                        if (quote === '"' || quote === "'") { const end = text.indexOf(quote, i + 1); value = text.slice(i + 1, end < 0 ? text.length : end); i = end < 0 ? text.length : end + 1; }
                        else if (quote === '{') {
                              let depth = 0, j = i;
                              for (; j < text.length; j++) { if (text[j] === '{') depth++; else if (text[j] === '}' && --depth === 0) break; }
                              value = text.slice(i, j + 1); i = j + 1;
                        } else { const begin = i; while (i < text.length && !/[\s>]/.test(text[i])) i++; value = text.slice(begin, i); }
                  }
                  attrs.push({ name, value: value.trim() });
            }
            out.push({ name: match[1], attrs });
            tag.lastIndex = Math.max(tag.lastIndex, i);
      }
      return out;
}

/** El nombre de un enlace sin la sintaxis del framework: `(salida)`, `[x]`, `@x.prevent`, `v-on:x`, `:x`, `on:x`, `onX` → comparable. */
function bindingName(raw: string): string {
      const name = raw.replace(/^(?:v-on:|v-bind:|on:|bind:|[@:])/, '').replace(/^[[(]+|[\])]+$/g, '').split('.')[0];
      return /^[A-Za-z_$][\w$-]*$/.test(name) ? name.replace(/[-_]/g, '').toLowerCase() : '';
}

function matchClose(m: string, open: number, limit = m.length): number {
      const stack: string[] = [];
      for (let i = open; i < limit; i++) {
            const c = m[i];
            if (OPEN[c]) stack.push(OPEN[c]);
            else if (CLOSE[c]) { if (stack.pop() !== c) { /* desbalanceado: seguir */ } if (!stack.length) return i; }
      }
      return limit;
}

/** La apertura de `)`, `]` o `}` en `close`. */
function matchOpen(m: string, close: number): number {
      const stack: string[] = [];
      for (let i = close; i >= 0; i--) {
            const c = m[i];
            if (CLOSE[c]) stack.push(CLOSE[c]);
            else if (OPEN[c]) { stack.pop(); if (!stack.length) return i; }
      }
      return 0;
}

/** La profundidad de llaves antes de cada posición. */
function braceDepths(m: string): Int32Array {
      const depths = new Int32Array(m.length + 1);
      let depth = 0;
      for (let i = 0; i < m.length; i++) {
            depths[i] = depth;
            if (m[i] === '{') depth++;
            else if (m[i] === '}') depth = Math.max(0, depth - 1);
      }
      depths[m.length] = depth;
      return depths;
}

/** ¿Hay un `=` de asignación fuera de paréntesis? (`fun x() = when …`, `val a = …`, `h = () => {`). */
function assigns(text: string): boolean {
      let depth = 0;
      for (let i = 0; i < text.length; i++) {
            const c = text[i];
            if ('([<'.includes(c)) depth++;
            else if (')]>'.includes(c) && !(c === '>' && (text[i - 1] === '=' || text[i - 1] === '-'))) depth = Math.max(0, depth - 1);
            else if (c === '=' && depth === 0 && !'=!<>'.includes(text[i - 1] ?? '') && text[i + 1] !== '=') return true;
      }
      return false;
}

/** Partes de primer nivel separadas por `sep` (sin contar lo que está entre paréntesis, corchetes, llaves o <>). */
function splitTop(text: string, sep = ','): string[] {
      const parts: string[] = [];
      let depth = 0, start = 0;
      for (let i = 0; i < text.length; i++) {
            const c = text[i];
            if ('([{<'.includes(c)) depth++;
            else if (')]}>'.includes(c) && !(c === '>' && text[i - 1] === '-' || c === '>' && text[i - 1] === '=')) depth = Math.max(0, depth - 1);
            else if (c === sep && depth === 0) { parts.push(text.slice(start, i)); start = i + 1; }
      }
      parts.push(text.slice(start));
      return parts.map(part => part.trim()).filter(Boolean);
}

/** Los argumentos de tipo de `Lista<A, B>` → [A, B]. */
function genericArgs(type: string): string[] {
      const open = type.indexOf('<');
      if (open < 0) return [];
      let depth = 0;
      for (let i = open; i < type.length; i++) {
            if (type[i] === '<') depth++;
            else if (type[i] === '>' && type[i - 1] !== '-' && --depth === 0) return splitTop(type.slice(open + 1, i));
      }
      return splitTop(type.slice(open + 1));
}

/** Quita anotaciones y atributos del principio: `@Override`, `@GetMapping("/x")`, `[HttpGet]`, `#[derive(…)]`. */
function stripAttributes(m: string, start: number, end: number): number {
      let i = start;
      for (;;) {
            while (i < end && /\s/.test(m[i])) i++;
            if (m[i] === '@' && isIdStart(m[i + 1])) {
                  let j = i + 1; while (j < end && /[\w$.:]/.test(m[j])) j++;
                  let k = j; while (k < end && /[ \t]/.test(m[k])) k++;
                  if (m[k] === '(') j = matchClose(m, k, end) + 1;
                  i = j; continue;
            }
            if (m[i] === '#' && m[i + 1] === '[') { i = matchClose(m, i + 1, end) + 1; continue; }
            if (m[i] === '[' ) { const close = matchClose(m, i, end); if (/^\[\s*[A-Za-z_][\w.]*/.test(m.slice(i, close))) { i = close + 1; continue; } }
            return i;
      }
}

const WRAPPERS = new Set(['Optional', 'Mono', 'Promise', 'Task', 'ValueTask', 'Future', 'CompletableFuture', 'CompletionStage', 'Observable', 'Single', 'Maybe',
      'Box', 'Rc', 'Arc', 'RefCell', 'Cell', 'Mutex', 'RwLock', 'Option', 'Result', 'Lazy', 'Deferred', 'Readonly', 'Ref', 'Signal', 'WritableSignal', 'ResponseEntity',
      'Nullable', 'Provider', 'Supplier', 'IOptional', 'Either', 'Try']);
const MAPS = new Set(['Map', 'HashMap', 'LinkedHashMap', 'TreeMap', 'SortedMap', 'ConcurrentHashMap', 'Dictionary', 'IDictionary', 'ReadonlyMap', 'Record', 'MutableMap', 'BTreeMap', 'IReadOnlyDictionary']);
/** Métodos que sacan un elemento de una colección u opcional: su tipo es el del elemento. */
const ACCESS = new Set(['get', 'first', 'last', 'firstOrNull', 'lastOrNull', 'orElse', 'orElseThrow', 'orElseGet', 'unwrap', 'expect', 'unwrap_or', 'unwrap_or_default',
      'unwrap_or_else', 'single', 'singleOrNull', 'find', 'findFirst', 'findAny', 'elementAt', 'pop', 'peek', 'getValue', 'value', 'First', 'FirstOrDefault', 'Single',
      'SingleOrDefault', 'Last', 'LastOrDefault', 'ElementAt', 'at', 'shift', 'getOrNull', 'getOrThrow', 'block', 'join', 'Result', 'GetAwaiter', 'GetResult', 'await', 'Value']);
/** Métodos que recorren una colección con una función: lo que llama la función va en un `loop`. */
const ITERATE = new Set(['forEach', 'for_each', 'each', 'map', 'flatMap', 'flat_map', 'filter', 'ForEach', 'Select', 'SelectMany', 'Where', 'mapNotNull', 'forEachIndexed',
      'mapIndexed', 'onEach', 'filter_map', 'array_map', 'array_filter', 'array_walk', 'every', 'some', 'reduce', 'fold', 'any', 'all', 'flatten', 'parallelStream', 'peek']);
/** Métodos de la plataforma que todo objeto tiene: no son parte del flujo si la clase no los declara. */
const NOISE = new Set(['clone', 'to_string', 'toString', 'ToString', 'equals', 'Equals', 'hashCode', 'GetHashCode', 'hash', 'eq', 'ne', 'fmt', 'into', 'as_ref', 'as_mut',
      'borrow', 'borrow_mut', 'to_owned', 'copy', 'compareTo', 'CompareTo', 'getClass', 'GetType', 'component1', 'component2', 'valueOf', 'name', 'ordinal', 'values',
      'toJSON', 'then', 'catch', 'finally', 'subscribe', 'pipe', 'default', 'iter', 'iter_mut', 'len', 'is_empty', 'isEmpty', 'size', 'length', 'Count', 'stream']);
/**
 * Funciones y métodos que guardan la función que reciben y la ejecutan más tarde, y cuándo (para la condición del
 * marco). Lo que no está aquí y recibe una función se dibuja igual, como callback, sin saber cuándo se ejecuta.
 */
const DEFERRED: Record<string, string> = {
      // RxJS (Angular), Reactor (Java), Flow (Kotlin): al emitir.
      subscribe: 'al emitir', tap: 'al emitir', switchMap: 'al emitir', mergeMap: 'al emitir', concatMap: 'al emitir', exhaustMap: 'al emitir',
      flatMap: 'al emitir', doOnNext: 'al emitir', doOnSuccess: 'al emitir', collect: 'al emitir', onEach: 'al emitir', finalize: 'al terminar',
      catchError: 'si falla', doOnError: 'si falla', onErrorResume: 'si falla', retryWhen: 'si falla',
      // Promesas, futuros y tareas.
      then: 'al resolver', catch: 'si falla', finally: 'al terminar', thenApply: 'al resolver', thenAccept: 'al resolver', thenCompose: 'al resolver',
      thenRun: 'al resolver', whenComplete: 'al terminar', exceptionally: 'si falla', handle: 'al terminar', ContinueWith: 'al terminar',
      // Tiempo, eventos, hilos y corrutinas.
      setTimeout: 'tras el tiempo', setInterval: 'cada intervalo', requestAnimationFrame: 'en el siguiente cuadro', queueMicrotask: 'después',
      addEventListener: 'al ocurrir el evento', on: 'al ocurrir el evento', once: 'al ocurrir el evento',
      submit: 'en otro hilo', execute: 'en otro hilo', runAsync: 'en otro hilo', supplyAsync: 'en otro hilo', Run: 'en otro hilo', StartNew: 'en otro hilo',
      launch: 'en una corrutina', async: 'en una corrutina',
      // React y Angular: efectos.
      useEffect: 'tras renderizar', useLayoutEffect: 'tras renderizar', effect: 'al cambiar sus señales',
};
/** Tipos cuyos `map`, `filter`, `forEach`… se ejecutan más tarde (al emitir), no en un bucle ahora. */
const DEFERRED_TYPE = /^(?:Observable|Subject|BehaviorSubject|ReplaySubject|Promise|Future|CompletableFuture|CompletionStage|Mono|Flux|Flow|StateFlow|SharedFlow|Single|Maybe|Task|ValueTask|Deferred|EventEmitter)\b/;

const KEYWORDS = new Set(['if', 'else', 'for', 'foreach', 'while', 'do', 'switch', 'case', 'default', 'return', 'throw', 'throws', 'try', 'catch', 'finally', 'new', 'await',
      'yield', 'typeof', 'instanceof', 'is', 'as', 'in', 'of', 'not', 'and', 'or', 'async', 'fun', 'function', 'fn', 'func', 'move', 'ref', 'out', 'when', 'match', 'loop',
      'var', 'val', 'let', 'const', 'final', 'static', 'public', 'private', 'protected', 'internal', 'null', 'true', 'false', 'nil', 'None', 'Some', 'Ok', 'Err', 'go', 'defer',
      'select', 'range', 'using', 'lock', 'synchronized', 'sizeof', 'nameof', 'delete', 'void', 'unsafe', 'impl', 'dyn', 'mut', 'where', 'break', 'continue', 'goto',
      'super', 'this', 'self', 'Self', 'parent', 'echo', 'print', 'isset', 'empty', 'unset', 'list', 'array', 'require', 'include', 'object', 'class', 'struct', 'enum',
      'interface', 'record', 'trait', 'type', 'package', 'import', 'chan', 'map', 'make', 'len', 'cap', 'append', 'panic', 'println', 'printf', 'format', 'vec']);
const MODIFIERS = new Set(['public', 'private', 'protected', 'internal', 'static', 'final', 'abstract', 'synchronized', 'native', 'default', 'virtual', 'override', 'async',
      'sealed', 'readonly', 'extern', 'new', 'unsafe', 'partial', 'transient', 'volatile', 'strictfp', 'open', 'suspend', 'inline', 'operator', 'infix', 'tailrec', 'external',
      'lateinit', 'const', 'declare', 'export', 'get', 'set', 'pub', 'crate', 'required', 'non-sealed', 'data', 'value', 'inner', 'expect', 'actual']);

// ─── Sentencias ──────────────────────────────────────────────────────────────────────────────────────────────────────

type Stmt =
      | { kind: 'simple'; start: number; end: number; next: number }
      | { kind: 'decl'; start: number; head: Range; block: Range; next: number }
      | { kind: 'control'; kw: string; start: number; cond?: Range; block?: Range; inner?: Stmt; next: number };

const DECLARATION = /^(?:(?:public|private|protected|internal|static|final|abstract|async|export|default|inline|suspend|local|data|sealed|open|override|pub)\s+)*(?:class|interface|fun|function|func|fn|struct|enum|record|object|impl|trait)\b/;

function controlPattern(language: FlowLanguage): RegExp {
      const own: Record<FlowLanguage, string[]> = {
            java: ['synchronized'], kotlin: ['when'], csharp: ['foreach', 'using', 'lock'], typescript: [], javascript: [], php: ['foreach', 'match'],
            rust: ['match', 'loop', 'unsafe'], go: ['select'],
      };
      const blocks = ['else', 'try', 'finally', 'do', ...own[language].filter(word => ['loop', 'unsafe'].includes(word))];
      const conditions = ['if', 'for', 'while', 'switch', 'catch', ...own[language].filter(word => !['loop', 'unsafe'].includes(word))];
      return new RegExp(`^(?:(else\\s+if|elseif)|(${conditions.join('|')})|(${blocks.join('|')}))(?![\\w$])`);
}

class Reader {
      private readonly control: RegExp;
      constructor(private readonly m: string, private readonly language: FlowLanguage) { this.control = controlPattern(language); }

      statements(start: number, end: number, members = false): Stmt[] {
            const out: Stmt[] = [];
            let i = start;
            for (let guard = 0; guard < 100000; guard++) {
                  const statement = this.one(i, end, members);
                  if (!statement) break;
                  out.push(statement);
                  i = Math.max(statement.next, i + 1);
            }
            return out;
      }

      private ws(i: number, end: number): number { while (i < end && /\s/.test(this.m[i])) i++; return i; }

      /** ¿Empieza en `i` una estructura de control (`when (x) {`, `if (…)`, `match x {`)? */
      isControl(i: number): boolean { return this.control.test(this.m.slice(i, i + 14)); }

      one(start: number, end: number, members: boolean): Stmt | undefined {
            let i = start;
            while (i < end && /[\s;,]/.test(this.m[i])) i++;
            if (i >= end) return undefined;
            const control = members ? null : this.control.exec(this.m.slice(i, i + 14));
            return control ? this.controlAt(i, end, control) : this.generic(i, end, members);
      }

      private controlAt(i: number, end: number, match: RegExpExecArray): Stmt {
            const m = this.m;
            const kw = match[1] ? 'elseif' : (match[2] ?? match[3]);
            let j = this.ws(i + match[0].length, end);
            let cond: Range | undefined;
            const takesCondition = !!match[1] || !!match[2] || (kw === 'try' && m[j] === '(');
            const bare = this.language === 'go' || this.language === 'rust';
            if (takesCondition) {
                  if (m[j] === '(' && (!bare || kw === 'catch')) {
                        const close = matchClose(m, j, end);
                        cond = { start: j + 1, end: close };
                        j = this.ws(close + 1, end);
                  } else if (!(kw === 'catch' && m[j] === '{')) {
                        let k = j;
                        while (k < end && m[k] !== '{') k = '(['.includes(m[k]) ? matchClose(m, k, end) + 1 : k + 1;
                        cond = { start: j, end: k };
                        j = k;
                  }
            }
            let block: Range | undefined, inner: Stmt | undefined, next: number;
            if (m[j] === '{') { const close = matchClose(m, j, end); block = { start: j + 1, end: close }; next = close + 1; }
            else if (j < end) { inner = this.one(j, end, false); next = inner?.next ?? end; }
            else next = end;
            if (kw === 'do') {
                  let k = this.ws(next, end);
                  if (/^while(?![\w$])/.test(m.slice(k, k + 6))) {
                        k = this.ws(k + 5, end);
                        if (m[k] === '(') { const close = matchClose(m, k, end); cond = { start: k + 1, end: close }; next = close + 1; }
                  }
            }
            return { kind: 'control', kw, start: i, cond, block, inner, next };
      }

      private generic(i: number, end: number, members: boolean): Stmt {
            const m = this.m;
            let j = i;
            // `val r = if (a) x() else y()`: el `else` es del `if` de la misma sentencia, no la corta.
            let ifs = 0;
            while (j < end) {
                  const c = m[j];
                  if (c === '(' || c === '[') { j = matchClose(m, j, end) + 1; continue; }
                  if (!members && c === 'i' && j > i && !isId(m[j - 1]) && /^if(?![\w$])/.test(m.slice(j, j + 3))) { ifs++; j += 2; continue; }
                  if (!members && ifs && c === 'e' && !isId(m[j - 1]) && /^else(?![\w$])/.test(m.slice(j, j + 5))) { ifs--; j += 4; continue; }
                  if (c === '{') {
                        const close = matchClose(m, j, end);
                        const head = m.slice(i, j).trim();
                        const isBlock = members ? !/(=>|->|\breturn)\s*$/.test(head) && !assigns(head) : head === '' || DECLARATION.test(head);
                        if (isBlock) return { kind: 'decl', start: i, head: { start: i, end: j }, block: { start: j + 1, end: close }, next: close + 1 };
                        j = close + 1; continue;
                  }
                  if (c === ';') return { kind: 'simple', start: i, end: j, next: j + 1 };
                  if (c === '\n' && !this.continues(i, j)) return { kind: 'simple', start: i, end: j, next: j + 1 };
                  if (c === '}') return { kind: 'simple', start: i, end: j, next: j + 1 };
                  if (!members && c === 'e' && j > i && !isId(m[j - 1]) && /^else(?![\w$])/.test(m.slice(j, j + 5))) return { kind: 'simple', start: i, end: j, next: j };
                  j++;
            }
            return { kind: 'simple', start: i, end, next: end };
      }

      /** Un salto de línea sigue la sentencia si la línea termina en un operador o la siguiente empieza con uno. */
      private continues(start: number, newline: number): boolean {
            const m = this.m;
            let p = newline - 1;
            while (p >= start && /[ \t\r]/.test(m[p])) p--;
            if (p < start) return true;
            const prev = m[p];
            if ((prev === '+' || prev === '-') && m[p - 1] === prev) return false;
            if ('=+-*/%&|^<>,.?:(['.includes(prev)) return true;
            if (/\b(?:and|or|not|in|is|as|new|return|throw|await)$/.test(m.slice(Math.max(start, p - 6), p + 1)) && !/\breturn$/.test(m.slice(start, p + 1).trim())) return true;
            let q = newline + 1;
            while (q < m.length && /\s/.test(m[q])) q++;
            const next = m[q];
            if ('.?:&|+*/=<'.includes(next ?? '')) return !(next === '/' && (m[q + 1] === '/' || m[q + 1] === '*'));
            return /^(?:throws|extends|implements|where|as|is|instanceof|and|or)\b/.test(m.slice(q, q + 12));
      }
}

// ─── Tipos del código ────────────────────────────────────────────────────────────────────────────────────────────────

function visibilityOf(words: readonly string[], name: string): FlowMethod['visibility'] {
      if (words.includes('private') || name.startsWith('#')) return '-';
      if (words.includes('protected')) return '#';
      if (words.includes('internal')) return '~';
      return '+';
}

/** Un tipo escrito como el de un parámetro: sin espacios de más. */
function cleanTypeText(text: string | undefined): string | undefined {
      const clean = text?.replace(/\s+/g, ' ').replace(/^\s*:\s*/, '').trim();
      return clean && !/^(?:void|Void|Unit|unit|\(\)|None|never|undefined|Task|ValueTask|(?:Promise|Mono|CompletableFuture|Future|Observable)<\s*(?:void|Void|Unit)\s*>|Result<\s*\(\)\s*(?:,[^>]*)?>)$/.test(clean) ? clean : undefined;
}

class SourceParser {
      readonly types: FlowType[] = [];
      readonly functions = new Map<string, string>();
      private readonly reader: Reader;
      private readonly m: string;
      private readonly language: FlowLanguage;

      constructor(private readonly source: Source) {
            this.m = source.masked;
            this.language = source.language;
            this.reader = new Reader(this.m, this.language);
      }

      parse(): this {
            if (this.language === 'go') this.parseGo();
            else if (this.language === 'rust') this.parseRust();
            else this.parseClasses();
            this.parseFunctions();
            return this;
      }

      private moduleType?: FlowType;

      /** Las funciones sueltas del archivo se agrupan en un participante con el nombre del archivo. */
      private module(): FlowType {
            if (!this.moduleType) {
                  const file = decodeURIComponent(this.source.file.split(/[\\/]/).pop() ?? 'archivo');
                  const base = file.replace(/\.[^.]+$/, '').replace(/\W/g, '_').replace(/^(\d)/, '_$1') || 'archivo';
                  this.moduleType = { name: base, kind: 'class', supers: [], fields: new Map(), methods: [], source: this.source, at: 0, module: file };
                  this.types.push(this.moduleType);
            }
            return this.moduleType;
      }

      /** ¿Hay sentencias sueltas (fuera de clases y funciones) que llamen a algo? */
      private hasScript(): boolean {
            const skip = /^(?:<\?php|import|export\s+(?!default\s*\()|use|namespace|require|require_once|include|include_once|declare|type|interface|enum|abstract|final|class|function|async\s+function|const\s+\w+\s*=\s*(?:async\s*)?\(?[\w\s,]*\)?\s*=>)\b/;
            for (const statement of this.reader.statements(0, this.m.length)) {
                  if (statement.kind === 'decl') continue;
                  const end = statement.kind === 'simple' ? statement.end : statement.next;
                  const text = this.m.slice(statement.start, end).trim();
                  if (!skip.test(text) && /[\w$]\s*\(/.test(text)) return true;
            }
            return false;
      }

      /** Funciones de primer nivel: `fun main()`, `func main()`, `fn main()`, `function x()`, `const x = () => …`. */
      private parseFunctions(): void {
            const m = this.m;
            const depths = braceDepths(m);
            const patterns: Partial<Record<FlowLanguage, RegExp>> = {
                  kotlin: /(^|\n)[ \t]*(?:(?:private|internal|public|inline|suspend|tailrec|operator|infix|actual|expect)\s+)*fun\s+(?:<[^>]*>\s*)?[A-Za-z_]\w*\s*\(/g,
                  typescript: /(^|\n)[ \t]*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*[A-Za-z_$][\w$]*\s*[(<]/g,
                  javascript: /(^|\n)[ \t]*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*[A-Za-z_$][\w$]*\s*\(/g,
                  php: /(^|\n)[ \t]*function\s+[A-Za-z_]\w*\s*\(/g,
                  rust: /(^|\n)[ \t]*(?:pub(?:\([^)]*\))?\s+)?(?:(?:async|const|unsafe)\s+)*fn\s+[A-Za-z_]\w*/g,
                  go: /(^|\n)func\s+([A-Za-z_]\w*)\s*(?:\[[^\]]*\]\s*)?\(/g,
            };
            const pattern = patterns[this.language];
            if (pattern) for (let match = pattern.exec(m); match; match = pattern.exec(m)) {
                  const start = match.index + match[1].length;
                  if (depths[start] !== 0) continue;
                  if (this.language === 'go') {
                        const paren = match.index + match[0].length - 1;
                        const close = matchClose(m, paren);
                        let k = close + 1;
                        while (k < m.length && m[k] !== '{' && m[k] !== '\n') k = m[k] === '(' ? matchClose(m, k) + 1 : k + 1;
                        if (m[k] !== '{') continue;
                        const module = this.module();
                        module.methods.push({ name: match[2], owner: module.name, params: this.params(paren + 1, close), returns: cleanTypeText(m.slice(close + 1, k)),
                              visibility: /^[A-Z]/.test(match[2]) ? '+' : '-', isStatic: true, isConstructor: false, body: { start: k + 1, end: matchClose(m, k) }, source: this.source, at: start });
                        continue;
                  }
                  const statement = this.reader.one(start, m.length, true);
                  if (!statement) continue;
                  const range = { start, end: statement.next };
                  if (this.language === 'rust') this.rustMethods(this.module(), range);
                  else this.members(this.module(), range, true);
                  pattern.lastIndex = Math.max(pattern.lastIndex, statement.next);
            }
            if (['typescript', 'javascript', 'php'].includes(this.language) && this.hasScript()) {
                  const module = this.module();
                  module.methods.push({ name: 'script', owner: module.name, params: [], visibility: '+', isStatic: true, isConstructor: false, body: { start: 0, end: m.length }, source: this.source, at: 0, script: true });
            }
            if (this.language === 'typescript' || this.language === 'javascript') {
                  const arrow = /(^|\n)[ \t]*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=\n]+)?=\s*(?:async\s+)?(?:\(|[A-Za-z_$][\w$]*\s*=>)/g;
                  for (let match = arrow.exec(m); match; match = arrow.exec(m)) {
                        const start = match.index + match[1].length;
                        if (depths[start] !== 0) continue;
                        const open = match.index + match[0].length - 1;
                        let params: FlowParam[] = [];
                        let k: number;
                        if (m[open] === '(') { const close = matchClose(m, open); params = this.params(open + 1, close); k = close + 1; }
                        else { params = [{ name: /([A-Za-z_$][\w$]*)\s*=>$/.exec(match[0])![1] }]; k = open + 1; }
                        const rest = /^\s*(?::\s*[^=]+?)?\s*=>\s*/.exec(m.slice(k, k + 200));
                        if (!rest && m[open] === '(') continue;
                        k += rest ? rest[0].length : 0;
                        const module = this.module();
                        let body: Range | undefined, expression: Range | undefined;
                        if (m[k] === '{') body = { start: k + 1, end: matchClose(m, k) };
                        else { const statement = this.reader.one(k, m.length, false); expression = { start: k, end: statement?.kind === 'simple' ? statement.end : k }; }
                        module.methods.push({ name: match[2], owner: module.name, params, visibility: '+', isStatic: true, isConstructor: false, body, expression, source: this.source, at: start });
                  }
            }
      }

      private text(start: number, end: number): string { return this.m.slice(start, end); }

      // Java, Kotlin, C#, TypeScript, JavaScript, PHP.
      private parseClasses(): void {
            const m = this.m;
            const header = /(^|[^\w$.:])((?:(?:abstract|sealed|open|data|enum|annotation|inner|value|static|final|public|private|protected|internal|export|default|partial|readonly|companion|file)\s+)*)(class|interface|enum|record|object|struct|trait)\s+([A-Za-z_$][\w$]*)/g;
            for (let match = header.exec(m); match; match = header.exec(m)) {
                  const modifiers = match[2].split(/\s+/).filter(Boolean);
                  if (modifiers.includes('companion') || modifiers.includes('annotation')) continue;
                  const keyword = match[3], name = match[4];
                  if (['struct', 'object'].includes(keyword) && this.language !== 'csharp' && this.language !== 'kotlin') continue;
                  const after = match.index + match[0].length;
                  // La cabecera: hasta `{` (saltando los paréntesis del constructor primario o de un record).
                  let k = after, body: Range | undefined;
                  while (k < m.length) {
                        const c = m[k];
                        if (c === '(' || c === '[') { k = matchClose(m, k) + 1; continue; }
                        if (c === '<') { let depth = 0; for (; k < m.length; k++) { if (m[k] === '<') depth++; else if (m[k] === '>' && --depth === 0) break; } k++; continue; }
                        if (c === '{') { body = { start: k + 1, end: matchClose(m, k) }; break; }
                        if (c === ';' || c === '}' || (c === '\n' && this.language === 'kotlin' && !/[:,]\s*$/.test(m.slice(after, k)) && !/^\s*[:,]/.test(m.slice(k + 1, k + 40)))) break;
                        if (c === '=' && this.language === 'csharp') break;
                        k++;
                  }
                  const head = m.slice(after, body ? body.start - 1 : k);
                  const kind: FlowKind = keyword === 'interface' || keyword === 'trait' && this.language !== 'php' ? 'interface'
                        : keyword === 'enum' || modifiers.includes('enum') ? 'enum'
                        : keyword === 'record' ? 'record'
                        : modifiers.includes('abstract') || modifiers.includes('sealed') && this.language === 'kotlin' ? 'abstract' : 'class';
                  const type: FlowType = { name, kind, supers: this.supersOf(head), fields: new Map(), methods: [], source: this.source, at: match.index + match[1].length };
                  // Constructor primario (Kotlin `class A(private val b: B)`) y componentes de un record.
                  const primary = /^\s*(?:<[^>]*>)?\s*(?:(?:public|private|protected|internal)?\s*constructor\s*)?\(/.exec(head);
                  if (primary) {
                        const open = after + head.indexOf('(', primary.index);
                        const close = matchClose(m, open);
                        for (const param of this.params(open + 1, close)) {
                              const raw = this.text(open + 1, close);
                              if (param.type && (keyword === 'record' || this.language !== 'kotlin' || new RegExp(`\\b(?:val|var)\\s+${param.name}\\b`).test(raw))) type.fields.set(param.name, param.type);
                        }
                  }
                  if (body) this.members(type, body);
                  this.types.push(type);
            }
      }

      /** `extends A implements B, C` o `: A(), B` → [A, B, C]. */
      private supersOf(head: string): string[] {
            let text = head.replace(/^\s*<[^>]*>/, '');
            const supers: string[] = [];
            const names = (part: string) => splitTop(part).map(item => item.replace(/\(.*$/s, '').replace(/<.*$/s, '').replace(/\bby\b.*$/s, '').trim().split(/[.\\]/).pop()!.trim()).filter(name => /^[A-Za-z_$][\w$]*$/.test(name));
            const keyword = /\b(extends|implements)\b([\s\S]*?)(?=\b(?:extends|implements|where|permits)\b|$)/g;
            for (let match = keyword.exec(text); match; match = keyword.exec(text)) supers.push(...names(match[2]));
            if (!supers.length && (this.language === 'kotlin' || this.language === 'csharp')) {
                  text = text.replace(/^\s*(?:(?:public|private|protected|internal)?\s*constructor\s*)?\([\s\S]*?\)\s*/, (all) => {
                        // Saltar el constructor primario con paréntesis anidados.
                        return all;
                  });
                  const depthFree = this.afterParens(text);
                  const colon = depthFree.indexOf(':');
                  if (colon >= 0) supers.push(...names(depthFree.slice(colon + 1).replace(/\bwhere\b[\s\S]*$/, '')));
            }
            return supers;
      }

      /** El texto sin el primer grupo de paréntesis de primer nivel (el constructor primario). */
      private afterParens(text: string): string {
            const open = text.indexOf('(');
            const colon = text.indexOf(':');
            if (open < 0 || (colon >= 0 && colon < open)) return text;
            let depth = 0;
            for (let i = open; i < text.length; i++) {
                  if (text[i] === '(') depth++;
                  else if (text[i] === ')' && --depth === 0) return text.slice(i + 1);
            }
            return text;
      }

      private members(type: FlowType, body: Range, statics = false): void {
            const m = this.m;
            const constructors: FlowMethod[] = [];
            for (const statement of this.reader.statements(body.start, body.end, true)) {
                  const start = stripAttributes(m, statement.start, statement.kind === 'decl' ? statement.head.end : statement.kind === 'simple' ? statement.end : statement.next);
                  if (statement.kind === 'decl') {
                        const head = m.slice(start, statement.head.end).trim();
                        if (/^companion\s+object\b/.test(head)) { this.members(type, statement.block, true); continue; }
                        if (/(?:^|\s)(?:class|interface|enum|record|object|struct|trait)\s+[A-Za-z_$]/.test(head) || /^(?:init|static)?$/.test(head)) continue;
                        if (!head.includes('(')) { this.field(type, start, statement.head.end); continue; }
                        // TypeScript y JavaScript: `evtGuardar = async (x: X): Promise<void> => { … }` es un método.
                        const arrowMethod = this.arrowMethod(type, start, statement.head.end, statement.block, statics);
                        if (arrowMethod) { type.methods.push(arrowMethod); continue; }
                        const method = this.method(type, start, statement.head.end, statement.block, statics);
                        if (method) { type.methods.push(method); if (method.isConstructor) constructors.push(method); }
                        continue;
                  }
                  if (statement.kind !== 'simple') continue;
                  const end = statement.end;
                  const text = m.slice(start, end).trim();
                  if (!text || /^(?:use|import|case)\b/.test(text)) continue;
                  // `evtVolver = (): void => this.router.navigate(…)`: un método de una expresión (TypeScript y JavaScript).
                  const arrowExpression = this.arrowMethod(type, start, end, undefined, statics);
                  if (arrowExpression) { type.methods.push(arrowExpression); continue; }
                  // Un método sin cuerpo (interfaz, abstracto) o de una expresión (`=> x` en C#, `= x` en Kotlin).
                  const paren = this.topIndex(start, end, '(');
                  const assign = this.topIndex(start, end, '=');
                  if (paren >= 0 && (assign < 0 || paren < assign || /^\s*>/.test(m.slice(assign + 1, assign + 2)))) {
                        const method = this.method(type, start, end, undefined, statics);
                        if (method) { type.methods.push(method); continue; }
                  }
                  const initializer = this.initializer(type, start, end, statics);
                  if (initializer) type.methods.push(initializer);
                  this.field(type, start, end);
            }
            // Atributos asignados en el constructor: `this.repo = repo` (TypeScript, JavaScript, PHP).
            for (const constructor of constructors) {
                  if (!constructor.body) continue;
                  const text = m.slice(constructor.body.start, constructor.body.end);
                  const assign = /(?:\bthis\.|\$this->)([A-Za-z_]\w*)\s*=(?!=)\s*([^;\n]+)/g;
                  for (let match = assign.exec(text); match; match = assign.exec(text)) {
                        if (type.fields.get(match[1])) continue;
                        const value = match[2].trim();
                        const param = constructor.params.find(item => item.name === value.replace(/^\$/, ''));
                        const created = /^new\s+([A-Za-z_][\w.\\]*)/.exec(value)?.[1] ?? /^inject\s*\(\s*([A-Za-z_]\w*)/.exec(value)?.[1];
                        const type_ = param?.type ?? created ?? (param ? `?${param.name}` : `?${match[1]}`);
                        type.fields.set(match[1], type_);
                  }
            }
      }

      /** Un atributo con funciones en su valor (TypeScript, JavaScript): lo que llaman se lee como un método con su nombre. */
      private initializer(type: FlowType, start: number, end: number, statics: boolean): FlowMethod | undefined {
            if (this.language !== 'typescript' && this.language !== 'javascript') return undefined;
            const head = /^((?:(?:public|private|protected|readonly|static|override|accessor)\s+)*)(#?[A-Za-z_$][\w$]*)\s*[!?]?\s*(?::[^=]*?)?=(?![=>])/.exec(this.m.slice(start, end));
            if (!head || !/=>|\bfunction\b/.test(this.m.slice(start + head[0].length, end))) return undefined;
            const words = head[1].split(/\s+/).filter(Boolean);
            return {
                  name: head[2], owner: type.name, params: [], visibility: visibilityOf(words, head[2]), isStatic: statics || words.includes('static'),
                  isConstructor: false, expression: { start: start + head[0].length, end }, source: this.source, at: start, field: true,
            };
      }

      /**
       * Un atributo que es una función flecha (TypeScript, JavaScript): `[modificadores] nombre[: T] = [async] (params)[: R] =>`
       * seguido de un bloque (`block`) o de una expresión (hasta `end`). Si no lo es, `undefined`.
       */
      private arrowMethod(type: FlowType, start: number, end: number, block: Range | undefined, statics: boolean): FlowMethod | undefined {
            if (this.language !== 'typescript' && this.language !== 'javascript') return undefined;
            const m = this.m;
            const head = /^((?:(?:public|private|protected|readonly|static|override|declare|accessor)\s+)*)(#?[A-Za-z_$][\w$]*)\s*[!?]?\s*(?::[^=]*?)?=\s*(?:async\s+)?(?:<[^>]*>\s*)?\(/.exec(m.slice(start, end));
            if (!head) return undefined;
            const paren = start + head[0].length - 1;
            const close = matchClose(m, paren, end);
            if (close < 0 || close >= end) return undefined;
            const arrow = m.indexOf('=>', close + 1);
            if (arrow < 0 || arrow > end || !/^\s*(?::[\s\S]*)?$/.test(m.slice(close + 1, arrow))) return undefined;
            const returns = /^\s*:\s*([\s\S]+?)\s*$/.exec(m.slice(close + 1, arrow))?.[1];
            const words = head[1].split(/\s+/).filter(Boolean);
            const name = head[2];
            if (!block && !m.slice(arrow + 2, end).trim()) return undefined;
            // Leído como una sola sentencia (`= () => { … };`): su cuerpo es el bloque tras `=>`.
            const brace = block ? -1 : m.slice(arrow + 2, end).search(/\S/) + arrow + 2;
            if (!block && m[brace] === '{') block = { start: brace + 1, end: matchClose(m, brace, end) };
            const expression = block ? undefined : { start: arrow + 2, end };
            return {
                  name, owner: type.name, params: this.params(paren + 1, close), returns: cleanTypeText(returns),
                  visibility: visibilityOf(words, name), isStatic: statics || words.includes('static'), isConstructor: false,
                  body: block, expression, source: this.source, at: start,
            };
      }

      /** La posición del primer `c` de primer nivel entre start y end (o -1). */
      private topIndex(start: number, end: number, c: string): number {
            const m = this.m;
            for (let i = start; i < end; i++) {
                  if (m[i] === c) {
                        if (c === '=' && ('=!<>'.includes(m[i + 1]) || '=!<>'.includes(m[i - 1]))) { if (m[i + 1] === '>') return i; continue; }
                        return i;
                  }
                  if (m[i] === '(' || m[i] === '[' || m[i] === '{') i = matchClose(m, i, end);
            }
            return -1;
      }

      private field(type: FlowType, start: number, end: number): void {
            const m = this.m;
            let text = m.slice(start, end);
            const assign = this.topIndex(start, end, '=');
            const init = assign >= 0 ? m.slice(assign + 1, end).trim() : '';
            if (assign >= 0) text = m.slice(start, assign);
            text = text.replace(/\{[\s\S]*$/, '').trim();
            const words = text.split(/\s+/);
            let name: string | undefined, raw: string | undefined;
            switch (this.language) {
                  case 'kotlin': case 'typescript': case 'javascript': {
                        const match = /(?:^|\s)(?:val\s+|var\s+)?#?([A-Za-z_$][\w$]*)\s*[?!]?\s*(?::\s*([\s\S]+))?$/.exec(text.replace(/^(?:(?:[a-z]+)\s+)*?(?=(?:val|var)\b)/, ''));
                        if (!match) return;
                        name = match[1]; raw = match[2];
                        if (MODIFIERS.has(name) || ['val', 'var'].includes(name)) return;
                        break;
                  }
                  case 'php': {
                        const match = /(?:^|\s)(\??[A-Za-z_\\][\w\\|]*)?\s*\$([A-Za-z_]\w*)$/.exec(text);
                        if (!match) return;
                        name = match[2]; raw = match[1] && !MODIFIERS.has(match[1]) ? match[1] : undefined;
                        break;
                  }
                  default: {
                        const kept = words.filter(word => !MODIFIERS.has(word));
                        if (kept.length < 2) return;
                        name = kept.at(-1)!.replace(/[,;].*$/, '');
                        raw = kept.slice(0, -1).join(' ');
                        if (!/^[A-Za-z_$][\w$]*$/.test(name)) return;
                  }
            }
            if (!raw && init) raw = /^new\s+([A-Za-z_][\w.\\]*)/.exec(init)?.[1] ?? /^inject\s*\(\s*([A-Za-z_]\w*)/.exec(init)?.[1] ?? /^([A-Z]\w*)\s*\(/.exec(init)?.[1];
            if (!raw && this.language === 'javascript') raw = `?${name}`;
            if (name && raw) type.fields.set(name, raw.trim());
      }

      private method(type: FlowType, start: number, headEnd: number, block: Range | undefined, statics: boolean): FlowMethod | undefined {
            const m = this.m;
            const paren = this.topIndex(start, headEnd, '(');
            if (paren < 0) return undefined;
            const close = matchClose(m, paren, headEnd);
            let k = paren - 1;
            while (k > start && /\s/.test(m[k])) k--;
            if (m[k] === '>') { let depth = 0; for (; k > start; k--) { if (m[k] === '>') depth++; else if (m[k] === '<' && --depth === 0) break; } k--; while (k > start && /\s/.test(m[k])) k--; }
            let n = k;
            while (n >= start && isId(m[n])) n--;
            let name = m.slice(n + 1, k + 1);
            if (m[n] === '#') name = '#' + name;
            if (!name || KEYWORDS.has(name) && !['get', 'set'].includes(name)) return undefined;
            const prefix = m.slice(start, n + 1).trim();
            const words = prefix.replace(/<[^<>]*>/g, ' ').split(/\s+/).filter(Boolean);
            if (this.language === 'kotlin' && !words.includes('fun') && name !== 'constructor') return undefined;
            if (this.language === 'php' && !words.includes('function')) return undefined;
            let after = m.slice(close + 1, headEnd);
            let expression: Range | undefined;
            const arrow = this.language === 'csharp' || this.language === 'kotlin' || this.language === 'php' ? this.topIndex(close + 1, headEnd, '=') : -1;
            if (!block && arrow >= 0) {
                  expression = { start: arrow + (m[arrow + 1] === '>' ? 2 : 1), end: headEnd };
                  after = m.slice(close + 1, arrow);
            }
            let returns: string | undefined;
            const isConstructor = name === type.name || name === 'constructor' || name === '__construct';
            if (['kotlin', 'typescript', 'php'].includes(this.language)) {
                  returns = /^\s*:\s*([^{=]+?)\s*(?:where\b.*)?$/s.exec(after)?.[1];
            } else if (this.language === 'java' || this.language === 'csharp') {
                  // Lo que queda tras los modificadores y los parámetros de tipo (`<T>`) es el tipo de retorno.
                  let rest = prefix;
                  for (let guard = 0; guard < 20; guard++) {
                        const modifier = /^([a-z-]+)\s+/.exec(rest);
                        if (modifier && MODIFIERS.has(modifier[1])) { rest = rest.slice(modifier[0].length); continue; }
                        if (rest.startsWith('<')) { let depth = 0, i = 0; for (; i < rest.length; i++) { if (rest[i] === '<') depth++; else if (rest[i] === '>' && --depth === 0) break; } rest = rest.slice(i + 1).trimStart(); continue; }
                        break;
                  }
                  returns = rest.trim();
            }
            if (!block && !expression && type.kind !== 'interface' && !words.includes('abstract') && this.language !== 'php' && this.language !== 'kotlin' && this.language !== 'typescript') {
                  // Java o C#: una llamada en el cuerpo de la clase no es un método.
                  if (!returns) return undefined;
            }
            const params = this.params(paren + 1, close);
            // TypeScript y PHP: `constructor(private repo: Repo)` declara el atributo.
            if (isConstructor && (this.language === 'typescript' || this.language === 'php')) {
                  splitTop(m.slice(paren + 1, close)).forEach((item, index) => {
                        const param = params[index];
                        if (param?.type && /^(?:@[\w.]+(?:\([^)]*\))?\s*)*(?:public|private|protected|readonly)\b/.test(item)) type.fields.set(param.name, param.type);
                  });
            }
            return {
                  name, owner: type.name, params, returns: isConstructor ? undefined : cleanTypeText(returns),
                  visibility: visibilityOf(words, name), isStatic: statics || words.includes('static'), isConstructor,
                  body: block, expression, source: this.source, at: start,
            };
      }

      params(start: number, end: number): FlowParam[] {
            const text = this.m.slice(start, end);
            const items = splitTop(text);
            if (this.language === 'go') return this.goParams(items);
            return items.map((item): FlowParam => {
                  let part = item.replace(/@[\w.]+(?:\([^)]*\))?\s*/g, '').replace(/\[[^\]]*\]\s*/g, (all) => /^\[\s*[A-Z]/.test(all) ? '' : all).replace(/\s*=[\s\S]*$/, '').trim();
                  switch (this.language) {
                        case 'kotlin': case 'typescript': case 'javascript': case 'rust': {
                              part = part.replace(/^(?:(?:public|private|protected|readonly|override|vararg|val|var|mut|internal)\s+)+/, '');
                              const match = /^(&?\s*(?:mut\s+)?)?\.{0,3}([A-Za-z_$][\w$]*)\s*\??\s*(?::\s*([\s\S]+))?$/.exec(part);
                              if (!match) return { name: part };
                              if (match[2] === 'self') return { name: 'self', type: undefined };
                              return { name: match[2], type: match[3]?.trim() };
                        }
                        case 'php': {
                              const match = /^(?:(?:public|private|protected|readonly)\s+)*(\??[A-Za-z_\\][\w\\|]*)?\s*&?(?:\.\.\.)?\$([A-Za-z_]\w*)$/.exec(part);
                              return match ? { name: match[2], type: match[1] } : { name: part };
                        }
                        default: {
                              part = part.replace(/^(?:(?:final|this|ref|out|in|params|scoped|readonly)\s+)+/, '');
                              const match = /^([\s\S]+?)\s*(?:\.\.\.)?\s+([A-Za-z_$][\w$]*)$/.exec(part);
                              return match ? { name: match[2], type: match[1].trim() } : { name: part };
                        }
                  }
            });
      }

      private goParams(items: readonly string[]): FlowParam[] {
            const parsed = items.map(item => { const match = /^([A-Za-z_]\w*)\s+(.+)$/.exec(item); return match ? { name: match[1], type: match[2].replace(/^\.\.\./, '') } : { name: item, type: undefined as string | undefined }; });
            if (!parsed.some(item => item.type)) return parsed.map(item => ({ name: `_${item.name}`, type: item.name }));
            for (let i = parsed.length - 1, last: string | undefined; i >= 0; i--) { if (parsed[i].type) last = parsed[i].type; else parsed[i].type = last; }
            return parsed;
      }

      // Go: `type X struct {…}`, `type I interface {…}`, `func (r *X) M(…) T {…}`.
      private parseGo(): void {
            const m = this.m;
            const byName = new Map<string, FlowType>();
            const typeHeader = /\btype\s+([A-Za-z_]\w*)\s*(?:\[[^\]]*\]\s*)?(struct|interface)\s*\{/g;
            for (let match = typeHeader.exec(m); match; match = typeHeader.exec(m)) {
                  const open = match.index + match[0].length - 1;
                  const close = matchClose(m, open);
                  const type: FlowType = { name: match[1], kind: match[2] === 'interface' ? 'interface' : 'class', supers: [], fields: new Map(), methods: [], source: this.source, at: match.index };
                  for (const raw of m.slice(open + 1, close).split('\n')) {
                        const line = raw.replace(/`[^`]*`/g, '').trim();
                        if (!line) continue;
                        if (match[2] === 'interface') {
                              const method = /^([A-Za-z_]\w*)\s*\(/.exec(line);
                              if (method) {
                                    const lineStart = open + 1 + m.slice(open + 1, close).indexOf(raw);
                                    const paren = lineStart + raw.indexOf('(');
                                    const end = matchClose(m, paren);
                                    type.methods.push({ name: method[1], owner: type.name, params: this.params(paren + 1, end), returns: cleanTypeText(m.slice(end + 1, lineStart + raw.length)),
                                          visibility: /^[A-Z]/.test(method[1]) ? '+' : '~', isStatic: false, isConstructor: false, source: this.source, at: lineStart });
                              } else if (/^\*?[A-Za-z_][\w.]*$/.test(line)) type.supers.push(line.replace(/^\*/, '').split('.').pop()!);
                              continue;
                        }
                        const field = /^([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*)\s+(.+)$/.exec(line);
                        if (field) for (const name of field[1].split(',')) type.fields.set(name.trim(), field[2].trim());
                        else if (/^\*?[A-Za-z_][\w.]*$/.test(line)) { const embedded = line.replace(/^\*/, '').split('.').pop()!; type.fields.set(embedded, embedded); type.supers.push(embedded); }
                  }
                  byName.set(type.name, type);
                  this.types.push(type);
            }
            const func = /\bfunc\s*(?:\(\s*(?:([A-Za-z_]\w*)\s+)?\*?\s*([A-Za-z_]\w*)(?:\[[^\]]*\])?\s*\)\s*)?([A-Za-z_]\w*)\s*(?:\[[^\]]*\]\s*)?\(/g;
            for (let match = func.exec(m); match; match = func.exec(m)) {
                  const paren = match.index + match[0].length - 1;
                  const close = matchClose(m, paren);
                  let k = close + 1;
                  while (k < m.length && m[k] !== '{' && m[k] !== '\n') k = m[k] === '(' ? matchClose(m, k) + 1 : k + 1;
                  const results = cleanTypeText(m.slice(close + 1, k));
                  if (!match[2]) { if (results) this.functions.set(match[3], results); continue; }
                  if (m[k] !== '{') continue;
                  const body = { start: k + 1, end: matchClose(m, k) };
                  const method: FlowMethod = { name: match[3], owner: match[2], params: this.params(paren + 1, close), returns: results, visibility: /^[A-Z]/.test(match[3]) ? '+' : '-',
                        isStatic: false, isConstructor: false, body, receiver: match[1], source: this.source, at: match.index };
                  const owner = byName.get(match[2]);
                  if (owner) owner.methods.push(method);
                  else this.pending.push(method);
                  func.lastIndex = body.end;
            }
      }

      /** Go y Rust: métodos de un tipo declarado en otro archivo (se unen al armar el índice). */
      readonly pending: FlowMethod[] = [];
      readonly implementsOf: { type: string; trait: string }[] = [];

      // Rust: `struct X {…}`, `trait T {…}`, `impl X {…}`, `impl T for X {…}`.
      private parseRust(): void {
            const m = this.m;
            const byName = new Map<string, FlowType>();
            const declaration = /\b(struct|enum|trait)\s+([A-Za-z_]\w*)/g;
            for (let match = declaration.exec(m); match; match = declaration.exec(m)) {
                  if (/\bimpl\s*(?:<[^>]*>)?\s*$/.test(m.slice(Math.max(0, match.index - 30), match.index))) continue;
                  let k = match.index + match[0].length;
                  while (k < m.length && !'{;('.includes(m[k])) k++;
                  const type: FlowType = { name: match[2], kind: match[1] === 'trait' ? 'interface' : match[1] === 'enum' ? 'enum' : 'class', supers: [], fields: new Map(), methods: [], source: this.source, at: match.index };
                  if (m[k] === '{') {
                        const close = matchClose(m, k);
                        if (match[1] === 'struct') for (const item of splitTop(m.slice(k + 1, close))) { const field = /^(?:pub(?:\([^)]*\))?\s+)?([A-Za-z_]\w*)\s*:\s*([\s\S]+)$/.exec(item); if (field) type.fields.set(field[1], field[2].trim()); }
                        if (match[1] === 'trait') this.rustMethods(type, { start: k + 1, end: close });
                        declaration.lastIndex = close;
                  }
                  byName.set(type.name, type);
                  this.types.push(type);
            }
            const impl = /\bimpl\s*(?:<[^{]*?>)?\s*(?:([A-Za-z_][\w:]*)\s*(?:<[^{]*?>)?\s+for\s+)?&?([A-Za-z_]\w*)\s*(?:<[^{]*?>)?\s*(?:where\b[^{]*)?\{/g;
            for (let match = impl.exec(m); match; match = impl.exec(m)) {
                  const open = match.index + match[0].length - 1;
                  const close = matchClose(m, open);
                  const owner = byName.get(match[2]) ?? { name: match[2], kind: 'class', supers: [], fields: new Map(), methods: [], source: this.source, at: match.index } as FlowType;
                  if (!byName.has(match[2])) { byName.set(match[2], owner); this.types.push(owner); }
                  if (match[1]) { const trait = match[1].split('::').pop()!; if (!owner.supers.includes(trait)) owner.supers.push(trait); }
                  this.rustMethods(owner, { start: open + 1, end: close });
                  impl.lastIndex = close;
            }
      }

      private rustMethods(type: FlowType, body: Range): void {
            const m = this.m;
            for (const statement of this.reader.statements(body.start, body.end, true)) {
                  const start = stripAttributes(m, statement.start, statement.kind === 'decl' ? statement.head.end : statement.kind === 'simple' ? statement.end : statement.next);
                  const headEnd = statement.kind === 'decl' ? statement.head.end : statement.kind === 'simple' ? statement.end : statement.next;
                  const head = m.slice(start, headEnd);
                  const match = /^\s*((?:pub(?:\([^)]*\))?\s+)?(?:(?:async|const|unsafe|extern(?:\s+"[^"]*")?)\s+)*)fn\s+([A-Za-z_]\w*)\s*(?:<[^(]*>)?\s*\(/.exec(head);
                  if (!match) continue;
                  const paren = start + match[0].length - 1;
                  const close = matchClose(m, paren);
                  const returns = /^\s*->\s*([\s\S]+?)\s*(?:where\b[\s\S]*)?$/.exec(m.slice(close + 1, headEnd))?.[1];
                  const params = this.params(paren + 1, close);
                  type.methods.push({
                        name: match[2], owner: type.name, params: params.filter(param => param.name !== 'self'), returns: cleanTypeText(returns?.replace(/\bSelf\b/g, type.name)),
                        visibility: /\bpub\b/.test(match[1]) ? '+' : '-', isStatic: !params.some(param => param.name === 'self'), isConstructor: false,
                        body: statement.kind === 'decl' ? statement.block : undefined, source: this.source, at: start,
                  });
            }
      }
}

// ─── Índice del proyecto ─────────────────────────────────────────────────────────────────────────────────────────────

export class FlowIndex {
      readonly types = new Map<string, FlowType>();
      readonly functions = new Map<string, string>();
      /** Función suelta → los archivos (participantes) que la declaran. */
      private readonly functionOwners = new Map<string, string[]>();
      private readonly stepsCache = new Map<FlowMethod, FlowStep[]>();
      /** `componente#atributo` → los métodos que el template de otro componente le enlaza (`(salida)="m()"`, `@x="m"`, `onX={m}`). */
      private readonly bindings = new Map<string, { type: string; method: string }[]>();
      /** `Tipo.método` → los componentes que pueden llamarlo por un enlace de template. */
      private readonly boundFrom = new Map<string, Set<string>>();

      constructor(sources: readonly FlowSource[]) {
            const pending: FlowMethod[] = [];
            const read: Source[] = [];
            for (const raw of sources) {
                  const source: Source = { ...raw, masked: maskCode(raw.text, raw.language) };
                  read.push(source);
                  let parser: SourceParser;
                  try { parser = new SourceParser(source).parse(); } catch { continue; }
                  for (const type of parser.types) {
                        if (type.module) {
                              // Un archivo con el nombre de una clase (o de otro archivo): otro nombre para su participante.
                              let name = type.name;
                              for (let n = 2; this.types.has(name); n++) name = `${type.name}${n === 2 && type.source.language === 'kotlin' ? 'Kt' : `_${n}`}`;
                              if (name !== type.name) { type.name = name; type.methods.forEach(method => { method.owner = name; }); }
                              this.types.set(name, type);
                              continue;
                        }
                        const known = this.types.get(type.name);
                        if (!known) this.types.set(type.name, type);
                        else if (known.source === type.source || type.source.language === 'rust' || type.source.language === 'go') {
                              // Rust y Go reparten un tipo en varios bloques o archivos.
                              known.methods.push(...type.methods.map(method => ({ ...method, owner: known.name })));
                              for (const [name, value] of type.fields) if (!known.fields.has(name)) known.fields.set(name, value);
                              for (const name of type.supers) if (!known.supers.includes(name)) known.supers.push(name);
                        }
                  }
                  pending.push(...parser.pending);
                  for (const [name, value] of parser.functions) this.functions.set(name, value);
            }
            for (const method of pending) this.types.get(method.owner)?.methods.push(method);
            for (const type of this.types.values()) if (type.module) for (const method of type.methods) this.functionOwners.set(method.name, [...this.functionOwners.get(method.name) ?? [], type.name]);
            // Go: una estructura implementa una interfaz si tiene todos sus métodos.
            const goTypes = [...this.types.values()].filter(type => type.source.language === 'go');
            for (const contract of goTypes.filter(type => type.kind === 'interface' && type.methods.length)) {
                  for (const type of goTypes.filter(item => item.kind !== 'interface')) {
                        const names = new Set(type.methods.map(method => method.name));
                        if (contract.methods.every(method => names.has(method.name)) && !type.supers.includes(contract.name)) type.supers.push(contract.name);
                  }
            }
            for (const type of this.types.values()) if (!type.module) type.attributes = [...type.fields].map(([name, value]) => ({ name, type: value }));
            // Los "atributos" de JavaScript sin tipo (`?pedido`): el tipo con ese nombre.
            for (const type of this.types.values()) for (const [name, value] of type.fields) if (value.startsWith('?')) { const guess = this.guess(value.slice(1)); if (guess) type.fields.set(name, guess); else type.fields.delete(name); }
            for (const type of this.types.values()) type.attributes = (type.attributes ?? []).map(item => ({ name: item.name, type: type.fields.get(item.name) ?? (item.type?.startsWith('?') ? undefined : item.type) }));
            this.link(read);
      }

      /**
       * Los enlaces de los templates, sin conocer el framework: en un template (el de un `@Component`, el `<template>` de un
       * `.vue` o el JSX de un método), una etiqueta que es un componente del proyecto (por su `selector` o por el nombre
       * importado) con un atributo cuyo valor nombra un método del dueño del template: el hijo puede llamar a ese método
       * por ese atributo (`(salida)` y `salida.emit()`, `@x` y `emit('x')`, `onX={m}` y `props.onX()`).
       */
      private link(sources: readonly Source[]): void {
            const selectors = new Map<string, string>();
            const views: { owner: string; text: string }[] = [];
            for (const source of sources) {
                  const m = source.masked;
                  for (const match of m.matchAll(/@Component\s*\(\s*\{/g)) {
                        const open = match.index! + match[0].length - 1;
                        const close = matchClose(m, open);
                        const owner = /^[^{]*?\bclass\s+([A-Za-z_$][\w$]*)/.exec(m.slice(close + 1, close + 400))?.[1];
                        if (!owner || close < 0) continue;
                        const meta = source.text.slice(open, close);
                        for (const selector of (/\bselector\s*:\s*['"`]([^'"`]+)/.exec(meta)?.[1] ?? '').split(',')) if (/^[a-z][\w-]*$/i.test(selector.trim())) selectors.set(selector.trim().toLowerCase(), owner);
                        const inline = /\btemplate\s*:\s*`([\s\S]*?)`/.exec(meta)?.[1];
                        if (inline) views.push({ owner, text: inline });
                        const url = /\btemplateUrl\s*:\s*['"`]([^'"`]+)/.exec(meta)?.[1];
                        if (url && source.markup?.[url]) views.push({ owner, text: source.markup[url] });
                  }
                  const own = source.markup?.[''];
                  const module = [...this.types.values()].find(type => type.source === source && type.module);
                  if (own && module) views.push({ owner: module.name, text: own });
                  // JSX: el `return (<…/>)` de un método o componente función.
                  for (const type of this.types.values()) {
                        if (type.source !== source) continue;
                        for (const method of type.methods) {
                              const range = method.body ?? method.expression;
                              const text = range && source.text.slice(range.start, range.end);
                              if (text && /<[A-Z]/.test(text)) views.push({ owner: type.name, text });
                        }
                  }
            }
            const byFile = new Map([...this.types.values()].filter(type => type.module).map(type => [bindingName(type.name), type.name]));
            const component = (tag: string): string | undefined => {
                  const angular = selectors.get(tag.toLowerCase());
                  if (angular) return angular;
                  if (!/[A-Z-]/.test(tag)) return undefined;
                  const pascal = tag.split(/[-_.]/).map(part => part.charAt(0).toUpperCase() + part.slice(1)).join('');
                  // Un archivo `.vue` (o de un componente) con otro estilo de nombre: `login-form.vue` para `<LoginForm>`.
                  return [tag, pascal].find(name => this.types.has(name) || this.functionOwner(name)) ?? byFile.get(bindingName(tag));
            };
            for (const view of views) {
                  for (const tag of markupTags(view.text)) {
                        const child = component(tag.name);
                        if (!child || child === view.owner) continue;
                        for (const attr of tag.attrs) {
                              const name = bindingName(attr.name);
                              const value = attr.value.replace(/^\{|\}$/g, '');
                              const method = [...value.matchAll(/(?:this\.)?([A-Za-z_$][\w$]*)\s*(?=\(|$)/g)].map(item => this.method(view.owner, item[1])).find(Boolean);
                              if (!name || !method) continue;
                              const key = `${child}#${name}`;
                              const list = this.bindings.get(key) ?? [];
                              if (!list.some(item => item.type === view.owner && item.method === method.name)) list.push({ type: view.owner, method: method.name });
                              this.bindings.set(key, list);
                              const from = this.boundFrom.get(`${view.owner}.${method.name}`) ?? new Set<string>();
                              from.add(child);
                              this.boundFrom.set(`${view.owner}.${method.name}`, from);
                        }
                  }
            }
      }

      /** Los métodos que el componente `component` llama al invocar su atributo `attribute` (`salida.emit()`, `emit('x')`, `props.onX()`). */
      bound(component: string, attribute: string): readonly { type: string; method: string }[] {
            return this.bindings.get(`${component}#${bindingName(attribute)}`) ?? [];
      }

      /** El archivo que declara la función suelta `name`, si es uno solo. */
      functionOwner(name: string): string | undefined {
            const owners = this.functionOwners.get(name);
            return owners?.length === 1 ? owners[0] : undefined;
      }

      /** El tipo del proyecto de un nombre sin tipo (`pedidoService` → PedidoService, `repo` → si hay un solo Repo…). */
      guess(name: string): string | undefined {
            const clean = name.replace(/^[_$#]+/, '').toLowerCase();
            if (!clean) return undefined;
            const names = [...this.types.keys()];
            const exact = names.find(item => item.toLowerCase() === clean);
            if (exact || clean.length < 4) return exact;
            const starts = names.filter(item => item.toLowerCase().startsWith(clean));
            return starts.length === 1 ? starts[0] : undefined;
      }

      /** Los tipos de los que hereda o que implementa, de cerca a lejos. */
      ancestors(name: string): string[] {
            const out: string[] = [];
            const visit = (current: string) => {
                  for (const parent of this.types.get(current)?.supers ?? []) if (!out.includes(parent) && parent !== name) { out.push(parent); visit(parent); }
            };
            visit(name);
            return out;
      }

      /** Las clases del proyecto que heredan de `name` o lo implementan (concretas primero). */
      implementations(name: string): string[] {
            const out = [...this.types.values()].filter(type => type.name !== name && this.ancestors(type.name).includes(name));
            return out.sort((a, b) => Number(a.kind === 'interface' || a.kind === 'abstract') - Number(b.kind === 'interface' || b.kind === 'abstract')).map(type => type.name);
      }

      /** Un método del tipo o de sus padres (el de `argc` argumentos si hay varios con el nombre). */
      method(typeName: string, name: string, argc?: number): FlowMethod | undefined {
            for (const current of [typeName, ...this.ancestors(typeName)]) {
                  const candidates = this.types.get(current)?.methods.filter(method => method.name === name) ?? [];
                  if (!candidates.length) continue;
                  return (argc === undefined ? undefined : candidates.find(method => method.params.length === argc)) ?? candidates.find(method => method.body || method.expression) ?? candidates[0];
            }
            return undefined;
      }

      field(typeName: string, name: string): string | undefined {
            for (const current of [typeName, ...this.ancestors(typeName)]) {
                  const value = this.types.get(current)?.fields.get(name);
                  if (value) return value;
            }
            return undefined;
      }

      /** La clase del proyecto de un tipo escrito: `Optional<Pedido>` → Pedido, `*Pedido` → Pedido, `List<Pedido>` → nada. */
      resolve(raw: string | undefined): string | undefined {
            if (!raw) return undefined;
            let type = this.strip(raw);
            if (type.startsWith('(')) type = splitTop(type.slice(1, type.lastIndexOf(')') >= 0 ? type.lastIndexOf(')') : undefined))[0] ?? '';
            type = this.strip(type);
            if (/\[\]$/.test(type) || type.startsWith('[')) return undefined;
            const base = type.replace(/<[\s\S]*$/, '').split(/\.|::|\\/).pop()!.trim();
            if (WRAPPERS.has(base)) return this.resolve(genericArgs(type)[0]);
            return this.types.has(base) ? base : undefined;
      }

      /** El tipo de los elementos de una colección: `List<Pedido>` → Pedido, `[]*Pedido` → *Pedido, `Pedido[]` → Pedido. */
      element(raw: string | undefined): string | undefined {
            if (!raw) return undefined;
            const type = this.strip(raw);
            const slice = /^\[\](.+)$/.exec(type) ?? /^map\[[^\]]+\](.+)$/.exec(type);
            if (slice) return slice[1];
            const array = /^(.+?)\s*\[\]$/.exec(type);
            if (array) return array[1];
            const base = type.replace(/<[\s\S]*$/, '').split(/\.|::|\\/).pop()!.trim();
            const args = genericArgs(type);
            if (!args.length) return undefined;
            if (WRAPPERS.has(base)) return this.element(args[0]) ?? args[0];
            return MAPS.has(base) ? args.at(-1) : args[0];
      }

      private strip(raw: string): string {
            let type = raw.trim();
            for (let guard = 0; guard < 6; guard++) {
                  const next = type.replace(/^(?:readonly|const|final|mut|dyn|impl|ref|out|in|lateinit|var|val)\s+/, '').replace(/^[*&]+\s*/, '').replace(/^\?/, '').replace(/[?!]$/, '').trim();
                  if (next === type) break;
                  type = next;
            }
            const union = splitTop(type, '|').filter(part => !/^(?:null|undefined|nil|None|false)$/.test(part));
            return union[0] ?? type;
      }

      /** Las llamadas del cuerpo de un método, en orden, con sus bloques. */
      steps(method: FlowMethod): FlowStep[] {
            let steps = this.stepsCache.get(method);
            if (!steps) {
                  try { steps = new Walker(this, method).run(); } catch { steps = []; }
                  this.stepsCache.set(method, steps);
            }
            return steps;
      }

      /** Las llamadas de un método sin bloques, una vez cada una. */
      calls(method: FlowMethod): Extract<FlowStep, { kind: 'call' }>[] {
            const out: Extract<FlowStep, { kind: 'call' }>[] = [];
            const seen = new Set<string>();
            const visit = (steps: readonly FlowStep[]) => {
                  for (const step of steps) {
                        if (step.kind === 'block') { step.branches.forEach(branch => visit(branch.steps)); continue; }
                        const key = `${step.target}.${step.method}`;
                        if (!seen.has(key)) { seen.add(key); out.push(step); }
                  }
            };
            visit(this.steps(method));
            return out;
      }

      /** Los métodos del proyecto que llaman a `typeName.name` (directo, o por una interfaz o padre que lo declara). */
      callers(typeName: string, name: string): FlowMethod[] {
            const targets = new Set([typeName, ...this.ancestors(typeName).filter(parent => this.types.get(parent)?.methods.some(method => method.name === name))]);
            const mention = new RegExp(`(?:^|[^\\w$])${name.replace(/[$]/g, '\\$')}\\s*[({]`);
            const out: FlowMethod[] = [];
            const via = this.boundFrom.get(`${typeName}.${name}`);
            for (const type of this.types.values()) {
                  for (const method of type.methods) {
                        const range = method.body ?? method.expression;
                        const bound = via && (via.has(type.name) || via.has(method.name));
                        if (!range || (!bound && !mention.test(method.source.masked.slice(range.start, range.end)))) continue;
                        if (this.calls(method).some(call => call.method === name && targets.has(call.target))) out.push(method);
                  }
            }
            return out;
      }
}

// ─── Cuerpo de un método ─────────────────────────────────────────────────────────────────────────────────────────────

type Call = Extract<FlowStep, { kind: 'call' }>;

class Walker {
      private readonly locals = new Map<string, string>();
      private readonly m: string;
      private readonly text_: string;
      private readonly language: FlowLanguage;
      private readonly reader: Reader;
      private readonly owner: string;

      constructor(private readonly index: FlowIndex, private readonly method: FlowMethod) {
            this.m = method.source.masked;
            this.text_ = method.source.text;
            this.language = method.source.language;
            this.reader = new Reader(this.m, this.language);
            this.owner = method.owner;
            for (const param of method.params) {
                  const raw = param.type ?? (this.untyped() ? index.guess(param.name) : undefined);
                  if (raw) this.locals.set(param.name, raw.replace(/\bSelf\b/g, this.owner));
            }
            if (method.receiver) this.locals.set(method.receiver, this.owner);
      }

      private untyped(): boolean { return this.language === 'javascript' || this.language === 'php' || this.language === 'typescript'; }

      run(): FlowStep[] {
            if (this.method.body) return this.block(this.method.body.start, this.method.body.end);
            if (this.method.expression) return this.expr(this.method.expression.start, this.method.expression.end);
            return [];
      }

      /** El texto original (con sus textos), en una línea. */
      private text(range: Range | undefined): string {
            return range ? this.text_.slice(range.start, range.end).replace(/\s+/g, ' ').trim() : '';
      }

      private block(start: number, end: number): FlowStep[] { return this.statements(this.reader.statements(start, end)); }

      private body(statement: Extract<Stmt, { kind: 'control' }>): FlowStep[] {
            if (statement.block) return this.block(statement.block.start, statement.block.end);
            if (statement.inner) return this.statements([statement.inner]);
            return [];
      }

      private condition(range: Range | undefined): FlowStep[] { return range ? this.expr(range.start, range.end) : []; }

      private statements(list: readonly Stmt[]): FlowStep[] {
            const out: FlowStep[] = [];
            for (let k = 0; k < list.length; k++) {
                  const statement = list[k];
                  if (statement.kind === 'simple') { out.push(...this.simple(statement.start, statement.end)); continue; }
                  if (statement.kind === 'decl') {
                        if (!this.m.slice(statement.head.start, statement.head.end).trim()) out.push(...this.block(statement.block.start, statement.block.end));
                        continue;
                  }
                  const next = () => list[k + 1]?.kind === 'control' ? list[k + 1] as Extract<Stmt, { kind: 'control' }> : undefined;
                  switch (statement.kw) {
                        case 'if': {
                              out.push(...this.condition(statement.cond));
                              const branches = [{ cond: this.text(statement.cond), steps: this.body(statement) }];
                              for (let other = next(); other && (other.kw === 'elseif' || other.kw === 'else'); other = next()) {
                                    k++;
                                    if (other.kw === 'elseif') branches.push({ cond: this.text(other.cond), steps: [...this.condition(other.cond), ...this.body(other)] });
                                    else { branches.push({ cond: 'else', steps: this.body(other) }); break; }
                              }
                              out.push(...this.choice(branches));
                              break;
                        }
                        case 'for': case 'foreach': case 'while': case 'loop': case 'do': {
                              const header = this.loopHeader(statement);
                              out.push(...header.before);
                              const steps = [...header.each, ...this.body(statement)];
                              if (steps.length) out.push({ kind: 'block', type: 'loop', branches: [{ cond: header.label, steps }] });
                              break;
                        }
                        case 'switch': case 'when': case 'match': case 'select':
                              out.push(...this.condition(statement.cond), ...this.cases(statement));
                              break;
                        case 'try': {
                              out.push(...this.condition(statement.cond));
                              const body = this.body(statement);
                              const handlers: { cond: string; steps: FlowStep[] }[] = [];
                              let after: FlowStep[] = [];
                              for (let other = next(); other && (other.kw === 'catch' || other.kw === 'finally'); other = next()) {
                                    k++;
                                    if (other.kw === 'catch') handlers.push({ cond: `catch ${this.catchLabel(other.cond)}`.trim(), steps: this.body(other) });
                                    else after = this.body(other);
                              }
                              const handled = handlers.filter(handler => handler.steps.length);
                              if (handled.length && body.length) out.push({ kind: 'block', type: 'alt', branches: [{ cond: 'try', steps: body }, ...handled] });
                              else out.push(...body, ...handled.flatMap(handler => handler.steps));
                              out.push(...after);
                              break;
                        }
                        default:
                              out.push(...this.condition(statement.cond), ...this.body(statement));
                  }
            }
            return out;
      }

      private catchLabel(range: Range | undefined): string {
            const text = this.text(range);
            const type = /^([A-Za-z_][\w.|\s]*?)\s+\$?\w+$/.exec(text)?.[1] ?? /^\w+\s*:\s*(.+)$/.exec(text)?.[1] ?? text;
            return type.trim();
      }

      /** `if`/`else`: `alt` con los caminos que llaman algo (`opt` si queda uno). */
      private choice(branches: readonly { cond: string; steps: FlowStep[] }[]): FlowStep[] {
            const kept = branches.filter(branch => branch.steps.length);
            if (!kept.length) return [];
            if (kept.length === 1) {
                  const only = kept[0];
                  const cond = only.cond === 'else' ? (branches.length === 2 ? `no (${branches[0].cond})` : 'else') : only.cond;
                  return [{ kind: 'block', type: 'opt', branches: [{ cond, steps: only.steps }] }];
            }
            return [{ kind: 'block', type: 'alt', branches: kept.map(branch => ({ ...branch })) }];
      }

      private loopHeader(statement: Extract<Stmt, { kind: 'control' }>): { before: FlowStep[]; each: FlowStep[]; label: string } {
            const label = statement.kw === 'loop' ? 'loop' : statement.kw === 'do' ? `do while ${this.text(statement.cond)}` : this.text(statement.cond) || 'siempre';
            const range = statement.cond;
            if (!range) return { before: [], each: [], label };
            const text = this.m.slice(range.start, range.end);
            // Un recorrido de colección: el elemento toma el tipo de la colección.
            const patterns: Record<FlowLanguage, RegExp> = {
                  java: /^\s*(?:final\s+)?([\w.<>,\s\[\]?]+?)\s+(\w+)\s*:(?!:)\s*/,
                  csharp: /^\s*([\w.<>,\s\[\]?]+?)\s+(\w+)\s+in\s+/,
                  kotlin: /^\s*(?:val\s+)?\(?\s*(\w+)(?:\s*,\s*\w+)?\s*\)?\s*(?::\s*([\w.<>?]+)\s*)?\s+in\s+/,
                  typescript: /^\s*(?:const|let|var)\s+(\w+)\s+(?:of|in)\s+/,
                  javascript: /^\s*(?:const|let|var)\s+(\w+)\s+(?:of|in)\s+/,
                  php: /^\s*(.+?)\s+as\s+(?:\$\w+\s*=>\s*)?\$(\w+)\s*$/,
                  rust: /^\s*(?:\(\s*\w+\s*,\s*)?(?:mut\s+)?&?(\w+)\s*\)?\s+in\s+/,
                  go: /^\s*(?:\w+\s*,\s*)?(\w+)\s*:?=\s*range\s+/,
            };
            const match = patterns[this.language].exec(text);
            if (!match) return { before: [], each: this.condition(range), label };
            if (this.language === 'php') {
                  const iterable = { start: range.start + text.indexOf(match[1]), end: range.start + text.indexOf(match[1]) + match[1].length };
                  const element = this.index.element(this.typeOf(iterable.start, iterable.end));
                  if (element) this.locals.set(match[2], element);
                  return { before: this.condition(iterable), each: [], label };
            }
            const iterable = { start: range.start + match[0].length, end: range.end };
            const variable = ['java', 'csharp'].includes(this.language) ? match[2] : match[1];
            const declared = ['java', 'csharp'].includes(this.language) ? match[1].trim() : this.language === 'kotlin' ? match[2] : undefined;
            const element = declared && declared !== 'var' ? declared : this.index.element(this.typeOf(iterable.start, iterable.end)) ?? (this.untyped() ? this.index.guess(variable) : undefined);
            if (element) this.locals.set(variable, element);
            return { before: this.condition(iterable), each: [], label };
      }

      /** `switch`, `when`, `match`, `select`: cada caso es un camino. */
      private cases(statement: Extract<Stmt, { kind: 'control' }>): FlowStep[] {
            if (!statement.block) return [];
            const m = this.m;
            const { start, end } = statement.block;
            const branches: { cond: string; steps: FlowStep[] }[] = [];
            const arrows = statement.kw === 'when' || statement.kw === 'match';
            if (!arrows) {
                  // Etiquetas `case X:` / `default:` / `case X ->` de primer nivel.
                  const labels: { start: number; bodyStart: number; cond: string }[] = [];
                  for (let i = start; i < end; i++) {
                        const c = m[i];
                        if (c === '(' || c === '[' || c === '{') { i = matchClose(m, i, end); continue; }
                        const word = /^(case|default)(?![\w$])/.exec(m.slice(i, i + 8));
                        if (!word || isId(m[i - 1])) continue;
                        let j = i + word[0].length;
                        while (j < end) {
                              if (m[j] === '(' || m[j] === '[' || m[j] === '{') { j = matchClose(m, j, end) + 1; continue; }
                              if (m[j] === ':' && m[j + 1] !== ':' && m[j - 1] !== ':') break;
                              if (m[j] === '-' && m[j + 1] === '>') { j++; break; }
                              j++;
                        }
                        labels.push({ start: i, bodyStart: j + 1, cond: this.text({ start: i, end: m[j] === '>' ? j - 1 : j }).replace(/^case\s+/, '') });
                        i = j;
                  }
                  labels.forEach((label, index) => {
                        const bodyEnd = labels[index + 1]?.start ?? end;
                        branches.push({ cond: label.cond, steps: this.block(label.bodyStart, bodyEnd) });
                  });
            } else {
                  let i = start;
                  while (i < end) {
                        while (i < end && /[\s,;]/.test(m[i])) i++;
                        if (i >= end) break;
                        let j = i;
                        while (j < end && !(m[j] === '-' && m[j + 1] === '>') && !(m[j] === '=' && m[j + 1] === '>')) j = '([{'.includes(m[j]) ? matchClose(m, j, end) + 1 : j + 1;
                        if (j >= end) break;
                        const cond = { start: i, end: j };
                        let k = j + 2;
                        while (k < end && /[ \t]/.test(m[k])) k++;
                        let steps: FlowStep[], next: number;
                        if (m[k] === '{') { const close = matchClose(m, k, end); steps = this.block(k + 1, close); next = close + 1; }
                        else {
                              let e = k;
                              while (e < end && m[e] !== '\n' && !(m[e] === ',' && statement.kw === 'match')) e = '([{'.includes(m[e]) ? matchClose(m, e, end) + 1 : e + 1;
                              steps = this.expr(k, e); next = e + 1;
                        }
                        const label = this.text(cond);
                        branches.push({ cond: /^(?:else|_)$/.test(label) ? 'else' : label, steps: [...this.condition(cond), ...steps] });
                        i = next;
                  }
            }
            const kept = branches.filter(branch => branch.steps.length);
            if (!kept.length) return [];
            const subject = this.text(statement.cond);
            const named = kept.map(branch => ({ cond: branch.cond === 'default' || branch.cond === 'else' ? 'else' : subject ? `${subject} = ${branch.cond}` : branch.cond, steps: branch.steps }));
            if (named.length === 1) return [{ kind: 'block', type: 'opt', branches: named }];
            return [{ kind: 'block', type: 'alt', branches: named }];
      }

      /** Una sentencia: declaración de una variable (su tipo queda para lo que sigue) o una expresión. */
      private simple(start: number, end: number): FlowStep[] {
            const m = this.m;
            let a = start;
            while (a < end && /\s/.test(m[a])) a++;
            const text = m.slice(a, end);
            const declaration = this.declaration(text);
            if (declaration) {
                  const init = declaration.init >= 0 ? { start: a + declaration.init, end } : undefined;
                  const steps = init ? this.expr(init.start, init.end) : [];
                  const raw = declaration.type ?? (init ? this.typeOf(init.start, init.end) : undefined) ?? (this.untyped() ? this.index.guess(declaration.name) : undefined);
                  if (raw) this.locals.set(declaration.name, raw.replace(/\bSelf\b/g, this.owner));
                  const last = steps.at(-1);
                  if (last?.kind === 'call') last.result = declaration.name;
                  return steps;
            }
            return this.expr(a, end);
      }

      private declaration(text: string): { name: string; type?: string; init: number } | undefined {
            const at = (match: RegExpExecArray, name: string, type?: string) => {
                  const assign = match[0].endsWith('=') ? match[0].length : -1;
                  return { name, type: type?.trim() || undefined, init: assign };
            };
            let match: RegExpExecArray | null;
            switch (this.language) {
                  case 'kotlin': match = /^(?:val|var)\s+(\w+)(?:\s*:\s*([^=]+?))?\s*(?:=|$)/.exec(text); return match ? at(match, match[1], match[2]) : undefined;
                  case 'typescript': case 'javascript': match = /^(?:const|let|var)\s+(\w+)(?:\s*:\s*([^=]+?))?\s*(?:=|$)/.exec(text); return match ? at(match, match[1], match[2]) : undefined;
                  case 'php': match = /^\$(\w+)\s*=(?![=>])/.exec(text); return match ? at(match, match[1]) : undefined;
                  case 'rust': match = /^let\s+(?:mut\s+)?(\w+)(?:\s*:\s*([^=]+?))?\s*(?:=|$)/.exec(text); return match ? at(match, match[1], match[2]) : undefined;
                  case 'go':
                        match = /^(\w+)(?:\s*,\s*\w+)*\s*:=/.exec(text);
                        if (match) return { name: match[1], init: match[0].length };
                        match = /^var\s+(\w+)(?:\s+([^=]+?))?\s*(?:=|$)/.exec(text);
                        return match ? at(match, match[1], match[2]) : undefined;
                  default: {
                        match = /^(?:(?:final|const|readonly|static|using)\s+)*([A-Za-z_][\w.]*(?:\s*<[^=;()]*>)?(?:\s*\[\s*\])*\??)\s+([A-Za-z_]\w*)\s*(?:=|$)/.exec(text);
                        if (!match || KEYWORDS.has(match[1]) && match[1] !== 'var') return undefined;
                        return at(match, match[2], match[1] === 'var' ? undefined : match[1]);
                  }
            }
      }

      /** Las llamadas de una expresión, en el orden en que ocurren (los argumentos antes que la llamada). */
      private expr(a: number, b: number): FlowStep[] {
            const m = this.m;
            const out: FlowStep[] = [];
            let i = a;
            while (i < b) {
                  const c = m[i];
                  if (c === '{') { const close = Math.min(matchClose(m, i, b), b); out.push(...this.lambda(i + 1, close)); i = close + 1; continue; }
                  if (!isIdStart(c) || (i > a && isId(m[i - 1]))) { i++; continue; }
                  let w = i + 1;
                  while (w < b && isId(m[w])) w++;
                  const word = m.slice(i, w);
                  if (word === 'new' && this.language !== 'go' && this.language !== 'rust') { i = this.construct(w, b, out); continue; }
                  // `= when (x) { … }`, `return switch (x) { … }`, `let y = match x { … }`: la estructura, con sus caminos.
                  if (['when', 'match', 'switch', 'if'].includes(word) && this.reader.isControl(i)) { out.push(...this.statements(this.reader.statements(i, b))); i = b; continue; }
                  if (KEYWORDS.has(word) && !(word === 'map' && this.isMember(i))) { i = w; continue; }
                  let j = w;
                  while (j < b && /\s/.test(m[j])) j++;
                  if (m[j] === '<' && this.language !== 'go') {
                        // `metodo<T>(…)`: la llamada sigue después de los tipos.
                        let depth = 0, k = j;
                        for (; k < b; k++) { if (m[k] === '<') depth++; else if (m[k] === '>' && --depth === 0) break; else if (/[;{}=]/.test(m[k])) break; }
                        if (m[k] === '>' && m[k + 1] === '(') j = k + 1;
                  }
                  if (m[j] === '!' && m[j + 1] === '(' && this.language === 'rust') { i = j + 1; continue; }
                  if (m[j] === '(') {
                        const close = matchClose(m, j, b);
                        let lambda: Range | undefined;
                        let after = close + 1;
                        if (this.language === 'kotlin') { let t = after; while (t < b && /[ \t]/.test(m[t])) t++; if (m[t] === '{') { const end = matchClose(m, t, b); lambda = { start: t + 1, end }; after = end + 1; } }
                        this.call(i, word, { start: j + 1, end: close }, lambda, out);
                        i = after;
                        continue;
                  }
                  if (m[j] === '{' && this.language === 'kotlin') {
                        const close = matchClose(m, j, b);
                        this.call(i, word, { start: j, end: j }, { start: j + 1, end: close }, out);
                        i = close + 1;
                        continue;
                  }
                  if (m[j] === '{' && (this.language === 'go' || this.language === 'rust') && this.index.types.has(word) && !this.isMember(i)) {
                        const close = matchClose(m, j, b);
                        out.push(...this.expr(j + 1, close), { kind: 'call', target: word, method: 'new', args: '', argc: 0, create: true });
                        i = close + 1;
                        continue;
                  }
                  i = w;
            }
            return out;
      }

      /** ¿La palabra en `i` va después de `.`, `->` o `::`? */
      private isMember(i: number): boolean {
            let k = i - 1;
            while (k >= 0 && /\s/.test(this.m[k])) k--;
            return this.m[k] === '.' || (this.m[k] === '>' && this.m[k - 1] === '-') || (this.m[k] === ':' && this.m[k - 1] === ':');
      }

      /** `new Tipo(…)`: sus argumentos y, si es del proyecto, el mensaje de creación. */
      private construct(from: number, b: number, out: FlowStep[]): number {
            const m = this.m;
            let i = from;
            while (i < b && /\s/.test(m[i])) i++;
            let w = i;
            while (w < b && /[\w$.\\]/.test(m[w])) w++;
            const name = m.slice(i, w).split(/[.\\]/).pop() ?? '';
            let j = w;
            if (m[j] === '<') { let depth = 0; for (; j < b; j++) { if (m[j] === '<') depth++; else if (m[j] === '>' && --depth === 0) { j++; break; } } }
            while (j < b && /\s/.test(m[j])) j++;
            let end = j;
            let args: Range = { start: j, end: j };
            if (m[j] === '(') { const close = matchClose(m, j, b); args = { start: j + 1, end: close }; end = close + 1; }
            out.push(...this.expr(args.start, args.end));
            let k = end;
            while (k < b && /\s/.test(m[k])) k++;
            if (m[k] === '{') { const close = matchClose(m, k, b); out.push(...this.lambda(k + 1, close)); end = close + 1; }
            if (this.index.types.has(name)) out.push({ kind: 'call', target: name, method: 'new', args: this.text(args), argc: this.argc(args), create: true });
            return Math.max(end, from + 1);
      }

      /** Un bloque dentro de una expresión (lambda u objeto): sus sentencias. */
      private lambda(start: number, end: number): FlowStep[] {
            const head = this.m.slice(start, Math.min(end, start + 80));
            const param = /^\s*(?:\(\s*)?(\w+)\s*(?:,\s*\w+\s*)?\)?\s*->/.exec(head);
            if (param && this.language === 'kotlin' && !this.locals.has(param[1]) && this.pendingElement) this.locals.set(param[1], this.pendingElement);
            if (this.language === 'kotlin' && this.pendingElement && !param) this.locals.set('it', this.pendingElement);
            const body = param && this.language === 'kotlin' ? start + param[0].length : start;
            return this.block(body, end);
      }

      private pendingElement: string | undefined;

      private argc(range: Range): number { const text = this.m.slice(range.start, range.end).trim(); return text ? splitTop(text).length : 0; }

      private call(nameStart: number, name: string, args: Range, lambda: Range | undefined, out: FlowStep[]): void {
            const receiver = this.receiver(nameStart);
            const raw = receiver ? this.typeOf(receiver.start, receiver.end) : undefined;
            let target: string | undefined;
            let create = false;
            if (receiver) target = this.index.resolve(raw) ?? this.index.resolve(this.m.slice(receiver.start, receiver.end).trim());
            else if (this.index.method(this.owner, name)) target = this.owner;
            else if (this.index.functionOwner(name)) target = this.index.functionOwner(name);
            else if (this.index.types.has(name) && /^[A-Z]/.test(name) && this.language !== 'go') { target = name; create = true; }
            // Recorrido con una función: la variable de la función toma el tipo de los elementos.
            const iterates = ITERATE.has(name) && !(target && this.index.method(target, name));
            const previous = this.pendingElement;
            if (iterates) {
                  const element = this.index.element(raw);
                  this.pendingElement = element;
                  const head = this.m.slice(args.start, Math.min(args.end, args.start + 80));
                  const param = /^\s*(?:\(\s*)?(?:[\w<>]+\s+)?\$?(\w+)\s*(?::\s*[\w<>]+)?\s*\)?\s*(?:->|=>)/.exec(head) ?? /^\s*\|\s*&?(\w+)/.exec(head) ?? /^\s*(?:fn|function)\s*\(\s*(?:\w+\s+)?\$(\w+)/.exec(head);
                  const value = element ?? (param && this.untyped() ? this.index.guess(param[1].replace(/s$/, '')) : undefined);
                  if (param && value) this.locals.set(param[1], value);
            }
            // Los argumentos que son funciones (y la lambda final de Kotlin o Java): su código lo ejecuta quien la recibe.
            const plain: FlowStep[] = [], callback: FlowStep[] = [];
            const chain = this.chain(receiver, name);
            // La cadena que envuelve a esta llamada, si es un argumento directo suyo (`tap(…)` dentro de `….pipe(…)`).
            const outer = this.enclosing.at(-1);
            const wrapped = !receiver && outer && this.topArgs(outer.args).some(arg => !this.m.slice(arg.start, nameStart).trim());
            this.enclosing.push({ label: chain, args });
            try {
                  for (const arg of this.topArgs(args)) (this.isFunction(arg) ? callback : plain).push(...this.expr(arg.start, arg.end));
                  if (lambda) callback.push(...this.lambda(lambda.start, lambda.end));
            } finally { this.enclosing.pop(); }
            this.pendingElement = previous;
            // `map`, `forEach`… sobre una lista: un bucle, ahora. Sobre un Observable, una promesa…: más tarde (al emitir).
            const later = DEFERRED_TYPE.test((raw ?? '').replace(/^readonly\s+/, ''));
            if (iterates && !later && plain.length + callback.length) {
                  const subject = receiver ? this.text(receiver).replace(/^this\./, '') : '';
                  out.push({ kind: 'block', type: 'loop', branches: [{ cond: `${subject}${subject ? '.' : ''}${name}`, steps: [...plain, ...callback] }] });
                  return;
            }
            out.push(...plain);
            const via = target && this.index.method(target, name) ? [] : this.viaTemplate(name, receiver, args);
            if (via.length) { out.push(...via); return; }
            const skip = target && !create && NOISE.has(name) && !this.index.method(target, name);
            if (target && !skip) out.push({ kind: 'call', target, method: create ? 'new' : name, args: this.text(args), argc: this.argc(args), ...(create ? { create } : {}), ...(this.waited(receiver?.start ?? nameStart, args.end) ? { waited: true } : {}) });
            if (callback.length) {
                  // Un método del proyecto que recibe una función: se ve dentro de su cuerpo (se expande); aquí, sin marco.
                  const own = target && this.index.method(target, name);
                  if (own) { out.push(...callback); return; }
                  const when = DEFERRED[name] ?? (iterates ? 'al emitir' : undefined);
                  const deferred = !!when || later || /^on[A-Z]/.test(name);
                  out.push({ kind: 'block', type: 'callback', deferred, label: wrapped ? outer!.label : chain, branches: [{ cond: `${when ?? (/^on[A-Z]/.test(name) ? 'al ocurrir el evento' : 'callback')}: ${name}()`, steps: callback }] });
            }
      }

      /**
       * Invocar lo que el template de otro componente enlazó a este: `this.salida.emit(…)` (Angular), `emit('x', …)` o
       * `this.$emit('x', …)` (Vue), `props.onX(…)` o `onX(…)` con la prop desestructurada (React): llamadas al método enlazado.
       */
      private viaTemplate(name: string, receiver: Range | undefined, args: Range): Call[] {
            const subject = receiver ? this.text_.slice(receiver.start, receiver.end).trim() : '';
            let attribute: string | undefined, rest = args;
            if ((name === 'emit' || name === '$emit') && (!subject || /^(?:this|vm|ctx|context)$/.test(subject))) {
                  const literal = /^\s*(['"`])([^'"`]+)\1\s*,?/.exec(this.text_.slice(args.start, args.end));
                  if (literal) { attribute = literal[2]; rest = { start: args.start + literal[0].length, end: args.end }; }
            } else if (name === 'emit' && subject) attribute = subject.split(/[.?!]+/).filter(Boolean).pop();
            else if (!subject || /^(?:this\.)?props$/.test(subject)) attribute = name;
            if (!attribute) return [];
            const found = [...this.index.bound(this.owner, attribute), ...(this.method.name !== this.owner ? this.index.bound(this.method.name, attribute) : [])];
            return found.map(item => ({ kind: 'call' as const, target: item.type, method: item.method, args: this.text(rest), argc: this.argc(rest) }));
      }

      /** Las llamadas cuyos argumentos se están leyendo (la de más adentro al final). */
      private readonly enclosing: { label: string; args: Range }[] = [];

      /** La cadena de una llamada, corta: `this.authApi\n.login({ … })` + `pipe` → `authApi.login().pipe`. */
      private chain(receiver: Range | undefined, name: string): string {
            let subject = receiver ? this.m.slice(receiver.start, receiver.end) : '';
            for (let before = ''; before !== subject;) { before = subject; subject = subject.replace(/\([^()]*\)/g, '()').replace(/\{[^{}]*\}/g, '').replace(/<[^<>]*>/g, ''); }
            subject = subject.replace(/\s+/g, '').replace(/^(?:this\.|\$this->|self\.|\$)/, '').replace(/[[\]]/g, '');
            const text = `${subject}${subject ? '.' : ''}${name}`;
            return text.length > 40 ? `…${text.slice(-39)}` : text;
      }

      /** Si se espera el resultado de la llamada entre `from` y el `)` en `close`: `await x()`, `firstValueFrom(x())`, `x().block()`, `x().join()`, `x().await`… */
      private waited(from: number, close: number): boolean {
            const before = this.m.slice(Math.max(0, from - 40), from);
            const after = this.m.slice(close + 1, close + 40);
            return /\bawait\s*$|\b(?:firstValueFrom|lastValueFrom|runBlocking|block_on)\s*\(\s*$/.test(before)
                  || /^\s*[?!]*\.\s*(?:await|toPromise|block|blockFirst|blockLast|blockOptional|join|get|Wait|GetAwaiter|Result)\b/.test(after);
      }

      /** Los argumentos de primer nivel de una llamada (separados por comas fuera de paréntesis, corchetes y llaves). */
      private topArgs(args: Range): Range[] {
            const m = this.m;
            const out: Range[] = [];
            let start = args.start;
            for (let i = args.start; i < args.end; i++) {
                  const c = m[i];
                  if (c === '(' || c === '[' || c === '{') { i = matchClose(m, i, args.end); continue; }
                  if (c === ',') { out.push({ start, end: i }); start = i + 1; }
            }
            if (m.slice(start, args.end).trim()) out.push({ start, end: args.end });
            return out;
      }

      /** Si el argumento es una función: `(x) => …`, `x -> …`, `async () => …`, `function () {…}`, `fn($x) => …`, `delegate {…}`. */
      private isFunction(arg: Range): boolean {
            const text = this.m.slice(arg.start, Math.min(arg.end, arg.start + 200)).trim();
            if (/^(?:async\s+)?function\b|^(?:static\s+)?fn\s*\(|^delegate\b/.test(text)) return true;
            if (/^(?:async\s+)?[A-Za-z_$][\w$]*\s*(?:=>|->)/.test(text)) return true;
            if (!/^(?:async\s+)?\(/.test(text)) return false;
            const open = arg.start + this.m.slice(arg.start, arg.end).indexOf('(');
            const close = matchClose(this.m, open, arg.end);
            return close > 0 && /^\s*(?::\s*[^=]+?)?\s*(?:=>|->)/.test(this.m.slice(close + 1, Math.min(arg.end, close + 120)));
      }

      /** El receptor de la llamada en `nameStart` (`this.repo` en `this.repo.buscar(…)`), o nada si es una llamada suelta. */
      private receiver(nameStart: number): Range | undefined {
            const m = this.m;
            let k = nameStart - 1;
            while (k >= 0 && /\s/.test(m[k])) k--;
            const separator = (at: number): number => {
                  if (m[at] === '.') return m[at - 1] === '?' ? 2 : m[at - 1] === '!' && m[at - 2] === '!' ? 3 : 1;
                  if (m[at] === '>' && m[at - 1] === '-' && this.language === 'php') return 2;
                  if (m[at] === ':' && m[at - 1] === ':') return 2;
                  return 0;
            };
            const first = separator(k);
            if (!first) return undefined;
            const end = k - first + 1;
            let j = end - 1;
            for (let guard = 0; guard < 200; guard++) {
                  while (j >= 0 && /\s/.test(m[j])) j--;
                  while (j >= 0 && (m[j] === '?' || m[j] === '!')) j--;
                  let read = false;
                  while (j >= 0 && (m[j] === ')' || m[j] === ']')) { j = matchOpen(m, j) - 1; read = true; while (j >= 0 && /[ \t]/.test(m[j])) j--; }
                  if (isId(m[j])) { while (j >= 0 && isId(m[j])) j--; read = true; }
                  if (!read) break;
                  let p = j;
                  while (p >= 0 && /\s/.test(m[p])) p--;
                  const more = separator(p);
                  if (more) { j = p - more; continue; }
                  if (m.slice(Math.max(0, p - 2), p + 1) === 'new' && !isId(m[p - 3])) j = p - 3;
                  break;
            }
            let start = j + 1;
            while (start < end && /\s/.test(m[start])) start++;
            return start < end ? { start, end } : undefined;
      }

      /** El tipo (como está escrito) de una expresión: una variable, un atributo, una cadena de llamadas, `new X()`. */
      private typeOf(a: number, b: number): string | undefined {
            const m = this.m;
            let i = a;
            const skip = () => { while (i < b && /\s/.test(m[i])) i++; };
            skip();
            for (let guard = 0; guard < 5; guard++) {
                  const prefix = /^(?:await|try|yield|return|throw|\*|&|!(?!=)|mut\s)\s*/.exec(m.slice(i, i + 8));
                  if (!prefix || !prefix[0]) break;
                  i += prefix[0].length; skip();
            }
            let raw: string | undefined;
            if (/^new\s/.test(m.slice(i, i + 4))) {
                  i += 3; skip();
                  let w = i; while (w < b && /[\w$.\\]/.test(m[w])) w++;
                  raw = m.slice(i, w).split(/[.\\]/).pop();
                  i = w;
                  if (m[i] === '<') { let depth = 0; for (; i < b; i++) { if (m[i] === '<') depth++; else if (m[i] === '>' && --depth === 0) { i++; break; } } }
                  skip();
                  if (m[i] === '(' || m[i] === '{') i = matchClose(m, i, b) + 1;
            } else if (m[i] === '(') {
                  const close = matchClose(m, i, b);
                  raw = this.typeOf(i + 1, close);
                  i = close + 1;
            } else if (isIdStart(m[i])) {
                  let w = i; while (w < b && isId(m[w])) w++;
                  const word = m.slice(i, w);
                  i = w; skip();
                  if (m[i] === '(') {
                        const close = matchClose(m, i, b);
                        if (word === 'inject' || word === 'Inject') raw = /^\s*([A-Za-z_]\w*)/.exec(m.slice(i + 1, close))?.[1];
                        else {
                              const owner = this.index.functionOwner(word);
                              raw = this.index.method(this.owner, word)?.returns ?? (this.index.types.has(word) ? word : this.index.functions.get(word) ?? (owner ? this.index.method(owner, word)?.returns : undefined));
                        }
                        i = close + 1;
                  } else if (m[i] === '{' && this.index.types.has(word)) {
                        raw = word; i = matchClose(m, i, b) + 1;
                  } else if (['this', 'self', '$this', 'Self', 'static'].includes(word)) raw = this.owner;
                  else if (word === 'super' || word === 'parent' || word === 'base') raw = this.index.types.get(this.owner)?.supers[0];
                  else raw = this.locals.get(word) ?? (['java', 'csharp', 'kotlin'].includes(this.language) ? this.index.field(this.owner, word) : undefined) ?? (this.index.types.has(word) ? word : undefined);
                  if (word.startsWith('$') && !raw) raw = this.locals.get(word.slice(1));
            } else return undefined;
            // La cadena: `.atributo`, `.metodo(…)`, `[i]`, `?`, `!!`.
            for (let guard = 0; guard < 50 && i < b; guard++) {
                  skip();
                  if (m[i] === '?' && m[i + 1] !== '.') { i++; continue; }
                  if (m[i] === '!' && m[i + 1] === '!' && m[i + 2] !== '.') { i += 2; continue; }
                  if (m[i] === '[') { const close = matchClose(m, i, b); raw = this.index.element(raw); i = close + 1; continue; }
                  let sep = 0;
                  if (m[i] === '.') sep = 1;
                  else if (m[i] === '?' && m[i + 1] === '.') sep = 2;
                  else if (m[i] === '!' && m[i + 1] === '!' && m[i + 2] === '.') sep = 3;
                  else if (m[i] === '-' && m[i + 1] === '>' && this.language === 'php') sep = 2;
                  else if (m[i] === ':' && m[i + 1] === ':') sep = 2;
                  if (!sep) break;
                  i += sep; skip();
                  let w = i; while (w < b && isId(m[w])) w++;
                  const word = m.slice(i, w);
                  if (!word) break;
                  i = w;
                  let t = i; while (t < b && /\s/.test(m[t])) t++;
                  if (m[t] === '(' || (m[t] === '{' && this.language === 'kotlin')) {
                        const close = matchClose(m, t, b);
                        i = close + 1;
                        if (this.language === 'kotlin') { let u = i; while (u < b && /[ \t]/.test(m[u])) u++; if (m[u] === '{') i = matchClose(m, u, b) + 1; }
                        raw = this.returnOf(raw, word);
                  } else {
                        const owner = this.index.resolve(raw);
                        raw = owner ? this.index.field(owner, word) ?? (this.index.types.has(word) ? word : undefined) : undefined;
                  }
                  if (!raw) return undefined;
            }
            return raw?.replace(/\bSelf\b/g, this.owner);
      }

      private returnOf(raw: string | undefined, name: string): string | undefined {
            if (!raw) return undefined;
            const owner = this.index.resolve(raw);
            const declared = owner ? this.index.method(owner, name) : undefined;
            if (declared) return declared.returns?.replace(/\bSelf\b/g, owner!);
            if (ACCESS.has(name)) return this.index.element(raw) ?? owner;
            return undefined;
      }
}

// ─── Diagrama de secuencia ───────────────────────────────────────────────────────────────────────────────────────────

export interface SequenceOptions {
      /** ¿Se muestra lo que hace por dentro el método `Tipo.metodo`? */
      expand: (key: string) => boolean;
      /** La clase que atiende una llamada a una interfaz o clase abstracta (si hay que elegir). */
      implementation?: (type: string, method: string) => string | undefined;
      /** El actor que hace la primera llamada (vacío: ninguno). */
      actor?: string;
      /** Ocultar `getX()`, `setX()` e `isX()`. */
      hideAccessors?: boolean;
      maxDepth?: number;
}

export const methodKey = (type: string, method: string) => `${type}.${method}`;
const ACCESSOR = /^(?:get|set|is)[A-Z_]/;

/** `getTotal()`, `setEstado(e)`, `isActivo()` o el acceso a un componente de un record (`dto.items()`). */
function isAccessor(index: FlowIndex, call: Extract<FlowStep, { kind: 'call' }>): boolean {
      if (call.create) return false;
      if (ACCESSOR.test(call.method)) return true;
      return call.argc === 0 && !!index.types.get(call.target)?.fields.has(call.method) && !index.method(call.target, call.method);
}

/** El tipo de un parámetro o retorno como se escribe en el diagrama (sin punteros ni espacios de más). */
export function shortType(raw: string | undefined): string {
      return (raw ?? '').replace(/[{}]/g, '').replace(/^[*&]+\s*/, '').replace(/\s+/g, ' ').trim();
}

/**
 * Lo que devuelve un método, para la flecha de retorno: su tipo (`Pedido`) o, sin tipo escrito (JavaScript, o
 * TypeScript y PHP sin anotar), lo que pone tras `return`: un nombre o un valor corto tal cual (`pedido`, `true`), la
 * clase de un `new Pedido(…)` (la base común si crea varias: `cond ? new PagoTarjeta() : new PagoEfectivo()` →
 * `EstrategiaPago`), y si no, el nombre del método (`getTotal` → `total`). Sin `return` con valor, nada.
 */
export function returnLabel(method: FlowMethod, index?: FlowIndex): string | undefined {
      if (method.isConstructor || method.script || method.field) return undefined;
      const typed = shortType(method.returns);
      if (typed) return typed;
      if (!['javascript', 'typescript', 'php'].includes(method.source.language)) return undefined;
      const { text, masked } = method.source;
      let value: string | undefined;
      if (method.expression) value = text.slice(method.expression.start, method.expression.end);
      else if (method.body) {
            const found = /\breturn\b[ \t]*([^;\s}][^;\n}]*)/.exec(masked.slice(method.body.start, method.body.end));
            if (!found) return undefined;
            const at = method.body.start + found.index + found[0].length - found[1].length;
            value = text.slice(at, at + found[1].length);
      }
      value = value?.trim().replace(/;$/, '');
      if (!value) return undefined;
      const plain = /^(?:this\.|\$this->|\$)?([A-Za-z_$][\w$]*)$/.exec(value)?.[1];
      if (plain) return plain;
      if (/^(?:-?\d+(?:\.\d+)?|(['"`]).{0,24}\1)$/.test(value)) return value;
      const created = [...new Set([...value.matchAll(/\bnew\s+([A-Za-z_][\w.\\]*)/g)].map(match => match[1].split(/[.\\]/).pop()!))];
      if (created.length === 1 && /^new\b/.test(value)) return created[0];
      if (created.length > 1) {
            const supers = (name: string): string[] => { const type = index?.types.get(name); return type ? type.supers.flatMap(base => [base, ...supers(base)]) : []; };
            const common = supers(created[0]).find(base => created.every(name => supers(name).includes(base)));
            return common ?? (created.length === 2 ? created.join(' | ') : created[0]);
      }
      const name = method.name.replace(/^#/, '').replace(/^(?:get|is|has)(?=[A-Z])/, '');
      return name[0].toLowerCase() + name.slice(1);
}

/** El método como miembro del diagrama: `+crear(dto: PedidoDto): Pedido`. */
export function memberText(method: FlowMethod): string {
      const params = method.params.filter(param => param.name !== 'self').map(param => param.type ? `${param.name.replace(/^_/, '')}: ${shortType(param.type)}` : param.name).join(', ');
      const returns = shortType(method.returns);
      return `${method.visibility}${method.name.replace(/^#/, '')}(${params})${returns ? `: ${returns}` : ''}${method.isStatic ? ' {static}' : ''}`;
}

/** La clase que atiende una llamada: la elegida o, en una interfaz con una sola implementación, esa. */
export function handlerOf(index: FlowIndex, type: string, method: string, options: Pick<SequenceOptions, 'implementation'>): string {
      const chosen = options.implementation?.(type, method);
      if (chosen) return chosen;
      const declared = index.types.get(type);
      const found = index.method(type, method);
      if (declared && (declared.kind === 'interface' || declared.kind === 'abstract') && !(found?.body || found?.expression)) {
            const concrete = index.implementations(type).filter(name => { const item = index.method(name, method); return item && (item.body || item.expression); });
            if (concrete.length === 1) return concrete[0];
      }
      return type;
}

/** El código del diagrama de secuencia de `start` (Tipo.metodo). */
export function sequenceCode(index: FlowIndex, start: { type: string; method: string }, options: SequenceOptions): string {
      const maxDepth = options.maxDepth ?? 8;
      const participants = new Map<string, Set<string>>();
      const order: string[] = [];
      const touch = (type: string, method?: FlowMethod) => {
            if (!participants.has(type)) { participants.set(type, new Set()); order.push(type); }
            if (method && !method.isConstructor && !method.field && !index.types.get(type)?.module) participants.get(type)!.add(memberText(method));
      };
      const clean = (text: string, limit: number) => {
            const one = text.replace(/\s+/g, ' ').replace(/@/g, '').trim();
            return one.length > limit ? `${one.slice(0, limit - 1)}…` : one;
      };
      const lines: string[] = [];
      const root = index.method(start.type, start.method);
      if (!root) return '';
      const actor = options.actor?.trim();
      const actorId = actor ? (actor.normalize('NFD').replace(/[^\w]/g, '').replace(/^\d+/, '').toLowerCase() || 'actor') : '';
      touch(start.type, root);

      // `arrow`: `->>` para las llamadas de un callback que se ejecuta más tarde (asíncronas en UML).
      // `later`: los callbacks que se ejecutan más tarde van ahí, y se escriben tras el retorno del método que los registra.
      const emit = (steps: readonly FlowStep[], caller: string, stack: readonly string[], depth: number, indent: string, out: string[], arrow = '->', later: string[] = out) => {
            for (const step of steps) {
                  if (step.kind === 'block') {
                        const inside = step.type === 'callback' ? (step.deferred ? '->>' : '->') : arrow;
                        const regions = step.branches.map(branch => { const inner: string[] = []; emit(branch.steps, caller, stack, depth, `${indent}  `, inner, inside); return { cond: branch.cond, inner }; }).filter(region => region.inner.length);
                        if (!regions.length) continue;
                        const type = step.type === 'callback' ? 'opt' : step.type === 'alt' && regions.length === 1 ? 'opt' : step.type;
                        const target = step.type === 'callback' && step.deferred ? later : out;
                        regions.forEach((region, index_) => {
                              if (index_ === 0) target.push(`${indent}${type}${step.type === 'callback' && step.label ? ` ${step.label}` : ''} [${clean(region.cond, 70)}]`);
                              else target.push(region.cond === 'else' ? `${indent}else` : `${indent}else [${clean(region.cond, 70)}]`);
                              target.push(...region.inner);
                        });
                        target.push(`${indent}end`);
                        continue;
                  }
                  if (options.hideAccessors && isAccessor(index, step)) continue;
                  if (step.create) {
                        touch(step.target);
                        out.push(`${indent}${caller} -> ${step.target}: new ${step.target}(${clean(step.args, 40)})`);
                        // El constructor devuelve el objeto que crea: su variable, o su clase si no se guarda en una.
                        if (step.target !== caller) out.push(`${indent}${step.target} --> ${caller}: ${clean(step.result ?? step.target, 40)}`);
                        continue;
                  }
                  const handler = handlerOf(index, step.target, step.method, options);
                  const method = index.method(handler, step.method, step.argc) ?? index.method(step.target, step.method, step.argc);
                  // Un atributo con funciones (`loginForm = form(…)`) no se llama: leerlo no ejecuta su código.
                  if (method?.field) continue;
                  touch(handler, method);
                  out.push(`${indent}${caller} ${arrow} ${handler}: ${step.method}(${clean(step.args, 40)})${linkable(index, handler, method) ? ' @method' : ''}`);
                  const key = methodKey(handler, step.method);
                  const after: string[] = [];
                  if (method && (method.body || method.expression) && options.expand(key) && !stack.includes(key) && depth < maxDepth) {
                        emit(index.steps(method), handler, [...stack, key], depth + 1, indent, out, '->', after);
                  }
                  // Toda llamada vuelve (también las `void`, sin texto): así se ve dónde sigue la secuencia.
                  const back = method && returnLabel(method, index);
                  if (handler !== caller && arrow === '->') out.push(`${indent}${handler} --> ${caller}${back ? `: ${clean(step.result ?? back, 40)}` : ''}`);
                  // Lo que ese método dejó para más tarde (`tap`, `then`, `subscribe`…): ocurre después de que devuelve; si
                  // quien llama lo espera (`await`, `firstValueFrom`…), ahí mismo, antes de seguir.
                  (step.waited ? out : later).push(...after);
            }
      };

      const body: string[] = [];
      const rootKey = methodKey(start.type, start.method);
      if (actorId) body.push(`${actorId} -> ${start.type}: ${entry(index, start.type, root)}`);
      const rootLater: string[] = [];
      emit(index.steps(root), start.type, [rootKey], 1, '', body, '->', rootLater);
      const rootBack = returnLabel(root, index);
      if (actorId) body.push(`${start.type} --> ${actorId}${rootBack ? `: ${clean(rootBack, 40)}` : ''}`);
      body.push(...rootLater);

      if (actorId) lines.push(`actor ${actorId} as ${JSON.stringify(actor)}`);
      lines.push(...declarations(index, order, participants));
      return `${lines.join('\n')}\n\n${body.join('\n')}\n`;
}

/** Los participantes: cada clase con los métodos que se le llaman; un archivo de funciones sueltas, como objeto. */
function declarations(index: FlowIndex, order: readonly string[], participants: ReadonlyMap<string, ReadonlySet<string>>): string[] {
      const lines: string[] = [];
      for (const name of order) {
            const type = index.types.get(name);
            if (type?.module) { lines.push(`object ${name} as ${JSON.stringify(type.module)}`); continue; }
            const keyword = !type ? 'class' : type.kind === 'abstract' ? 'abstract class' : type.kind;
            // Sus atributos (todos) y los métodos que se le llaman: la figura (objeto o clase) la elige el diagrama.
            const fields = type?.kind === 'interface' ? [] : (type?.attributes ?? []).map(item => `-${item.name.replace(/^#/, '')}${item.type ? `: ${shortType(item.type)}` : ''}`);
            const members = [...fields, ...participants.get(name) ?? []];
            if (!members.length) lines.push(`${keyword} ${name} {}`);
            else lines.push(`${keyword} ${name} {`, ...members.map(member => `  ${member}`), '}');
      }
      return lines;
}

/** El mensaje con el que el actor empieza: `crear(dto) @method`, o `ejecutar main.js` para el código suelto de un archivo. */
function entry(index: FlowIndex, type: string, root: FlowMethod): string {
      if (root.script) return `ejecutar ${index.types.get(type)?.module ?? type}`;
      if (root.field) {
            const value = root.expression ? root.source.text.slice(root.expression.start, root.expression.end) : '';
            return `${/\b(?:form|useForm|FormGroup|group|createForm)\s*[(<]|\bsubmi(?:t|ssion)\b/i.test(value) ? 'enviar' : 'usar'} ${root.name}`;
      }
      return `${root.name}(${root.params.filter(param => param.name !== 'self').map(param => param.name.replace(/^_/, '')).join(', ')})${linkable(index, type, root) ? ' @method' : ''}`;
}

/** Cómo se lista un método: `+crear(tipo: TipoPago)`, o "(código del archivo)". */
export function methodLabel(method: FlowMethod): string {
      return method.script ? '(código del archivo)' : memberText(method);
}

/** ¿Se puede vincular el mensaje al método (`@method`)? Solo si es de una clase (no de un archivo). */
const linkable = (index: FlowIndex, type: string, method: FlowMethod | undefined) => !!method && !index.types.get(type)?.module;

/**
 * El código del diagrama de comunicación de `start`: los mismos mensajes que la secuencia, numerados (1, 1.1, 1.2…).
 * Comunicación no tiene fragmentos: una condición va como guarda (`1.2 [total > 1000]: avisar()`) y una repetición
 * como iteración (`1.3 *[item : items]: cobrar()`). Un retorno es un mensaje más, con el número que sigue a su
 * llamada (`1.1: autenticar()`, `1.2: resultado`), como en la sintaxis de comunicación.
 */
export function communicationCode(index: FlowIndex, start: { type: string; method: string }, options: SequenceOptions): string {
      const maxDepth = options.maxDepth ?? 8;
      const participants = new Map<string, Set<string>>();
      const order: string[] = [];
      const touch = (type: string, method?: FlowMethod) => {
            if (!participants.has(type)) { participants.set(type, new Set()); order.push(type); }
            if (method && !method.isConstructor && !method.field && !index.types.get(type)?.module) participants.get(type)!.add(memberText(method));
      };
      const clean = (text: string, limit: number) => { const one = text.replace(/\s+/g, ' ').replace(/@/g, '').trim(); return one.length > limit ? `${one.slice(0, limit - 1)}…` : one; };
      const root = index.method(start.type, start.method);
      if (!root) return '';
      touch(start.type, root);
      const body: string[] = [];
      const actor = options.actor?.trim();
      const actorId = actor ? (actor.normalize('NFD').replace(/[^\w]/g, '').replace(/^\d+/, '').toLowerCase() || 'actor') : '';
      const emit = (steps: readonly FlowStep[], caller: string, prefix: readonly number[], guards: readonly string[], stack: readonly string[], depth: number, counter: { n: number }) => {
            for (const step of steps) {
                  if (step.kind === 'block') {
                        for (const branch of step.branches) {
                              const guard = step.type === 'loop' ? `*[${clean(branch.cond, 50)}]` : `[${clean(branch.cond, 50)}]`;
                              emit(branch.steps, caller, prefix, [...guards, guard], stack, depth, counter);
                        }
                        continue;
                  }
                  if (options.hideAccessors && isAccessor(index, step)) continue;
                  const number = [...prefix, ++counter.n];
                  const label = `${number.join('.')}${guards.length ? ` ${guards.join(' ')}` : ''}`;
                  if (step.create) {
                        touch(step.target);
                        body.push(`${caller} -> ${step.target}: ${label}: new ${step.target}(${clean(step.args, 40)})`);
                        continue;
                  }
                  const handler = handlerOf(index, step.target, step.method, options);
                  const method = index.method(handler, step.method, step.argc) ?? index.method(step.target, step.method, step.argc);
                  touch(handler, method);
                  // Con guarda, el número ya no es solo un número: el mensaje queda como texto (sin vínculo al método).
                  body.push(`${caller} -> ${handler}: ${label}: ${step.method}(${clean(step.args, 40)})${!guards.length && linkable(index, handler, method) ? ' @method' : ''}`);
                  const key = methodKey(handler, step.method);
                  if (method && (method.body || method.expression) && options.expand(key) && !stack.includes(key) && depth < maxDepth) {
                        emit(index.steps(method), handler, number, [], [...stack, key], depth + 1, { n: 0 });
                  }
                  const value = method && returnLabel(method, index);
                  if (handler !== caller && value) {
                        const back = [...prefix, ++counter.n];
                        body.push(`${handler} --> ${caller}: ${back.join('.')}${guards.length ? ` ${guards.join(' ')}` : ''}: ${clean(step.result ?? value, 40)}`);
                  }
            }
      };
      const rootKey = methodKey(start.type, start.method);
      if (actorId) {
            body.push(`${actorId} -> ${start.type}: 1: ${entry(index, start.type, root)}`);
            emit(index.steps(root), start.type, [1], [], [rootKey], 1, { n: 0 });
            const rootBack = returnLabel(root, index);
            if (rootBack) body.push(`${start.type} --> ${actorId}: 2: ${clean(rootBack, 40)}`);
      } else emit(index.steps(root), start.type, [], [], [rootKey], 1, { n: 0 });
      const lines = actorId ? [`actor ${actorId} as ${JSON.stringify(actor)}`] : [];
      lines.push(...declarations(index, order, participants));
      return `${lines.join('\n')}\n\n${body.join('\n')}\n`;
}

/** Lo que dibuja la vista previa del panel (un diagrama pequeño, no el código). */
export type Preview =
      | { kind: 'sequence'; participants: string[]; rows: ({ t: 'msg'; from: number; to: number; text: string; ret: boolean } | { t: 'open'; frame: string; cond: string } | { t: 'else'; cond: string } | { t: 'end' })[] }
      | { kind: 'communication'; participants: string[]; kinds: string[]; links: { a: number; b: number; forward: { text: string; ret: boolean }[]; backward: { text: string; ret: boolean }[] }[] };

/** La vista previa a partir del código generado (participantes, mensajes y fragmentos). */
export function previewOf(code: string, kind: 'sequence' | 'communication'): Preview {
      const ids: string[] = [], names: string[] = [], kinds: string[] = [];
      const at = (id: string) => { let index = ids.indexOf(id); if (index < 0) { ids.push(id); names.push(id); kinds.push('class'); index = ids.length - 1; } return index; };
      const rows: Extract<Preview, { kind: 'sequence' }>['rows'] = [];
      const links = new Map<string, { a: number; b: number; forward: { text: string; ret: boolean }[]; backward: { text: string; ret: boolean }[] }>();
      for (const line of code.split('\n')) {
            const declared = /^(abstract\s+class|class|interface|enum|record|object|actor)\s+(\w+)(?:\s+as\s+"((?:\\.|[^"\\])*)")?/.exec(line);
            if (declared) { const index = at(declared[2]); names[index] = declared[3] ?? declared[2]; kinds[index] = declared[1] === 'actor' ? 'actor' : declared[1] === 'object' ? 'file' : 'class'; continue; }
            const message = /^\s*(\w+)\s*(-->|->>|->)\s*(\w+)\s*(?::\s*(.*))?$/.exec(line);
            if (message) {
                  const from = at(message[1]), to = at(message[3]);
                  const text = (message[4] ?? '').replace(/\s+@method\s*$/, '');
                  if (kind === 'sequence') rows.push({ t: 'msg', from, to, text, ret: message[2] === '-->' });
                  else {
                        const key = [Math.min(from, to), Math.max(from, to)].join('-');
                        const link = links.get(key) ?? { a: from, b: to, forward: [], backward: [] };
                        (link.a === from ? link.forward : link.backward).push({ text, ret: message[2] === '-->' });
                        links.set(key, link);
                  }
                  continue;
            }
            const frame = /^\s*(alt|opt|loop)\s*\[(.*)\]\s*$/.exec(line);
            if (frame) { rows.push({ t: 'open', frame: frame[1], cond: frame[2] }); continue; }
            const other = /^\s*else(?:\s*\[(.*)\])?\s*$/.exec(line);
            if (other) { rows.push({ t: 'else', cond: other[1] ?? 'else' }); continue; }
            if (/^\s*end\s*$/.test(line)) rows.push({ t: 'end' });
      }
      return kind === 'sequence' ? { kind, participants: names, rows: rows.slice(0, 400) } : { kind, participants: names, kinds, links: [...links.values()] };
}

/** Un nodo del árbol "a quién llama" del panel. */
export interface CallNode {
      key: string;
      type: string;
      method: string;
      /** El que lo atiende de verdad (la implementación elegida). */
      handler: string;
      label: string;
      create: boolean;
      /** Tiene cuerpo en el proyecto: se puede abrir. */
      expandable: boolean;
      expanded: boolean;
      /** Implementaciones posibles, si se llama a una interfaz o clase abstracta. */
      implementations: string[];
      recursive: boolean;
      children: CallNode[];
}

export function callTree(index: FlowIndex, start: { type: string; method: string }, options: SequenceOptions, maxNodes = 400): CallNode[] {
      const root = index.method(start.type, start.method);
      if (!root) return [];
      let count = 0;
      const build = (method: FlowMethod, stack: readonly string[]): CallNode[] => {
            const out: CallNode[] = [];
            for (const call of index.calls(method)) {
                  if (++count > maxNodes) break;
                  if (options.hideAccessors && isAccessor(index, call)) continue;
                  const handler = call.create ? call.target : handlerOf(index, call.target, call.method, options);
                  const found = call.create ? undefined : index.method(handler, call.method, call.argc) ?? index.method(call.target, call.method, call.argc);
                  const key = methodKey(handler, call.method);
                  const declared = index.types.get(call.target);
                  const implementations = !call.create && declared && (declared.kind === 'interface' || declared.kind === 'abstract') ? index.implementations(call.target) : [];
                  const expandable = !!found && !!(found.body || found.expression);
                  const recursive = stack.includes(key);
                  const expanded = expandable && !recursive && options.expand(key);
                  out.push({
                        key, type: call.target, method: call.method, handler, create: !!call.create,
                        label: call.create ? `new ${call.target}()` : `${handler}.${call.method}()`,
                        expandable, expanded, implementations, recursive,
                        children: expanded ? build(found!, [...stack, key]) : [],
                  });
            }
            return out;
      };
      return build(root, [methodKey(start.type, start.method)]);
}
