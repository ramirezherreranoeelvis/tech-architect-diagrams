/**
 * Lectura ligera de un archivo .java para el diagrama de clases: el primer tipo de nivel superior
 * (clase, clase abstracta, interfaz, enum o record) con sus atributos y métodos, en la sintaxis del
 * diagrama (`+nombre: Tipo`, `-calcular(total: double): int`).
 *
 * No es un compilador: se quitan comentarios, textos y anotaciones, y se recorre el cuerpo del tipo
 * a profundidad 1. Los constructores escritos entran con el nombre del tipo y sin retorno (`+Cliente(nombre: String)`);
 * el que Java pone por defecto no está en el archivo, así que no. Los bloques de inicialización y tipos anidados tampoco.
 */
export interface JavaType {
      kind: 'class' | 'abstract' | 'interface' | 'enum' | 'record';
      name: string;
      /**
       * Lo que el lenguaje llama de otra forma y UML no tiene: se dibuja con su figura más cercana y este estereotipo
       * (`struct`, `trait`, `type`, `object`, `annotation`…). Se escribe en la clase como `stereotype: 'struct'`.
       */
      stereotype?: string;
      members: string[];
      /** `extends`: la clase padre (o las interfaces que extiende una interfaz), sin paquete ni genéricos. */
      extends?: string[];
      /** `implements`: las interfaces que implementa. */
      implements?: string[];
      /** Tipos guardados en sus atributos (`Cliente cliente`, `List<Item> items` → Cliente, List, Item): asociaciones. */
      fields?: string[];
      /** Multiplicidad que se deduce del atributo hacia cada tipo guardado: `*` (lista, set, arreglo), `1` (final o con
       *  valor inicial) o `0..1` (Optional, o un atributo que puede quedar en null). Sin entrada si no se deduce. */
      multiplicity?: Record<string, string>;
      /** Tipos que solo usa dentro de métodos (parámetros, retorno, variables locales, `new`, llamadas estáticas): dependencias. */
      uses?: string[];
}

const MODIFIERS = new Set(['public', 'private', 'protected', 'static', 'final', 'abstract', 'synchronized', 'native', 'transient', 'volatile', 'default', 'strictfp', 'sealed', 'non-sealed']);

/** Un método leído, con lo que el selector de métodos de un mensaje filtra (estático, abstracto). */
export interface JavaMethodInfo { text: string; name: string; isStatic: boolean; isAbstract: boolean; isConstructor?: boolean }

/** Los métodos de un tipo Java con sus modificadores (para filtrar en el selector de método de un mensaje). */
export function readJavaMethods(source: string): { type: JavaType; methods: JavaMethodInfo[] } | undefined {
      const methods: JavaMethodInfo[] = [];
      const type = readJavaType(source, method => methods.push(method));
      return type && { type, methods };
}

export function readJavaType(source: string, onMethod?: (method: JavaMethodInfo) => void): JavaType | undefined {
      const text = stripAnnotations(stripCommentsAndStrings(source));
      const header = /\b((?:(?:public|protected|private|abstract|final|static|sealed|non-sealed|strictfp)\s+)*)(class|interface|enum|record)\s+([A-Za-z_$][\w$]*)/.exec(text);
      if (!header) return undefined;
      const modifiers = header[1].split(/\s+/).filter(Boolean);
      const keyword = header[2] as 'class' | 'interface' | 'enum' | 'record';
      const kind = keyword === 'class' && modifiers.includes('abstract') ? 'abstract' : keyword;
      const name = header[3];
      // `@interface Ruta`: una anotación (una interfaz con «annotation»).
      const keywordAt = header.index + header[0].lastIndexOf(keyword, header[0].length - name.length - 1);
      const stereotype = keyword === 'interface' && /@\s*$/.test(text.slice(Math.max(0, keywordAt - 4), keywordAt)) ? 'annotation' : undefined;
      let index = header.index + header[0].length;
      const members: string[] = [];
      const fields = new Set<string>();
      const uses = new Set<string>();
      const multiplicity = new Map<string, string>();

      // Record: sus componentes, entre paréntesis tras el nombre (y los genéricos), son atributos.
      if (keyword === 'record') {
            index = skipGenerics(text, index);
            const open = text.indexOf('(', index);
            const brace = text.indexOf('{', index);
            if (open >= 0 && (brace < 0 || open < brace)) {
                  const close = matching(text, open, '(', ')');
                  for (const param of params(text.slice(open + 1, close))) {
                        members.push(`+${param.name}: ${param.type}`);
                        typeNames(param.type).forEach(type => fields.add(type));
                        // Un componente de record siempre se asigna al crearlo: como un atributo final.
                        fieldMultiplicity(param.type, true, multiplicity);
                  }
                  index = close + 1;
            }
      }

      const open = text.indexOf('{', index);
      if (open < 0) return { kind, name, ...(stereotype ? { stereotype } : {}), members, ...(fields.size ? { fields: [...fields], multiplicity: Object.fromEntries(multiplicity) } : {}) };
      // Cabecera tras el nombre: `<T> extends Base<T> implements A, B` (sin genéricos ni paquetes).
      let tail = '';
      for (let i = index, depth = 0; i < open; i++) {
            if (text[i] === '<') depth++;
            else if (text[i] === '>') depth = Math.max(0, depth - 1);
            else if (!depth) tail += text[i];
      }
      const typesAfter = (keyword: string) => {
            const match = new RegExp(`\\b${keyword}\\s+([\\s\\S]*?)(?=\\b(?:extends|implements|permits)\\b|$)`).exec(tail);
            return match ? match[1].split(',').map(part => part.trim().split('.').pop()!.trim()).filter(part => /^[A-Za-z_$][\w$]*$/.test(part)) : [];
      };
      const parents = typesAfter('extends');
      const contracts = typesAfter('implements');
      const body = text.slice(open + 1, matching(text, open, '{', '}'));
      let segments = topLevelSegments(body);
      if (keyword === 'enum') {
            // Constantes: hasta el primer ';' (o todo el cuerpo si no hay más). `A { … }` es una constante con cuerpo.
            const end = body.indexOf(';') >= 0 ? constantsEnd(body) : body.length;
            for (const constant of splitTop(body.slice(0, end), ',')) {
                  const id = /^\s*([A-Za-z_$][\w$]*)/.exec(constant)?.[1];
                  if (id) members.push(id);
            }
            segments = topLevelSegments(body.slice(Math.min(body.length, end + 1)));
      }
      for (const segment of segments) {
            const member = memberLines(segment, name, keyword === 'interface', onMethod, keyword === 'enum');
            if (member) members.push(...member);
            references(segment, fields, uses, multiplicity);
      }
      for (const type of [name, ...fields]) uses.delete(type);
      fields.delete(name);
      return {
            kind, name, ...(stereotype ? { stereotype } : {}), members, ...(parents.length ? { extends: parents } : {}), ...(contracts.length ? { implements: contracts } : {}),
            ...(fields.size ? { fields: [...fields], multiplicity: Object.fromEntries(multiplicity) } : {}), ...(uses.size ? { uses: [...uses] } : {}),
      };
}

interface Segment { text: string; block: boolean; body?: string }

/** El ';' que cierra las constantes de un enum (fuera de paréntesis y llaves). */
function constantsEnd(body: string): number {
      for (let i = 0; i < body.length; i++) {
            if (body[i] === '(') i = matching(body, i, '(', ')');
            else if (body[i] === '{') i = matching(body, i, '{', '}');
            else if (body[i] === ';') return i;
      }
      return body.length;
}

/** Trozos del cuerpo a profundidad 1: cada uno termina en `;` o en un bloque `{…}` (método, tipo anidado). */
function topLevelSegments(body: string): Segment[] {
      const segments: Segment[] = [];
      let start = 0;
      for (let i = 0; i < body.length; i++) {
            const char = body[i];
            if (char === '(') { i = matching(body, i, '(', ')'); continue; }
            if (char === ';') { segments.push({ text: body.slice(start, i), block: false }); start = i + 1; continue; }
            if (char === '{') {
                  const end = matching(body, i, '{', '}');
                  const head = body.slice(start, i);
                  // `= {1, 2}` o `= () -> { … }`: es el valor de un atributo, que sigue hasta el ';'.
                  if (head.includes('=')) { i = end; continue; }
                  segments.push({ text: head, block: true, body: body.slice(i + 1, end) });
                  i = end;
                  start = end + 1;
            }
      }
      const tail = body.slice(start).trim();
      if (tail) segments.push({ text: tail, block: false });
      return segments;
}

/** Nombres de tipo dentro de un tipo (`Map<String, List<Item>>` → Map, String, List, Item; `a.b.Cliente` → Cliente). */
function typeNames(type: string): string[] {
      return [...type.matchAll(/(?:[A-Za-z_$][\w$]*\.)*([A-Z][\w$]*)/g)].map(match => match[1]);
}

/**
 * Qué tipos guarda (atributos: asociación) y cuáles solo usa (dentro de métodos: dependencia). Lo que usa se lee
 * por convención Java: identificadores con mayúscula inicial; luego solo cuentan las clases que están en el diagrama.
 */
function references(segment: Segment, fields: Set<string>, uses: Set<string>, multiplicity: Map<string, string>): void {
      const text = segment.text.replace(/\s+/g, ' ').trim();
      if (!text || /\b(?:class|interface|enum|record)\s+[A-Za-z_$]/.test(text)) return;
      const paren = text.indexOf('(');
      const equals = text.indexOf('=');
      const isMethod = segment.block || (paren >= 0 && (equals < 0 || paren < equals));
      if (isMethod) {
            for (const type of typeNames(`${text} ${segment.body ?? ''}`)) uses.add(type);
            return;
      }
      const { modifiers, rest } = takeModifiers(text);
      const declarators = splitTop(rest, ',');
      const type = splitType((declarators[0] ?? '').split('=')[0])?.type;
      if (!type) return;
      typeNames(type).forEach(name => fields.add(name));
      // `final` o con valor inicial (`= new Direccion()`): siempre tiene uno. Si no, puede quedar en null.
      fieldMultiplicity(type, modifiers.includes('final') || declarators.every(part => part.includes('=')), multiplicity);
      // Lo que va en el valor inicial (`= Fabrica.crear()`) se usa, no se guarda (salvo su propio tipo).
      for (const part of declarators) if (part.includes('=')) for (const name of typeNames(part.slice(part.indexOf('=') + 1))) uses.add(name);
}

/** Colecciones de Java: su elemento es "muchos" (`List<Item>` → Item: `*`). */
const COLLECTIONS = new Set(['List', 'Set', 'Collection', 'Iterable', 'Queue', 'Deque', 'ArrayList', 'LinkedList', 'HashSet', 'LinkedHashSet', 'TreeSet',
      'SortedSet', 'NavigableSet', 'Vector', 'Stack', 'ArrayDeque', 'PriorityQueue', 'CopyOnWriteArrayList', 'Stream', 'Flux']);
const MAPS = new Set(['Map', 'HashMap', 'LinkedHashMap', 'TreeMap', 'SortedMap', 'NavigableMap', 'ConcurrentHashMap', 'EnumMap']);

/**
 * Multiplicidad del extremo de destino según el tipo del atributo. Solo lo que el tipo dice con seguridad: el elemento
 * de una colección, arreglo o el valor de un Map es `*`; `Optional<X>` y `Mono<X>`, `0..1`; un tipo simple, `1` si siempre
 * tiene valor (`final`, valor inicial) o `0..1` si no. Los argumentos de otros genéricos (`Foo<Bar>`) no se deducen.
 * Si una clase se guarda en varios atributos, gana la colección.
 */
function fieldMultiplicity(type: string, assigned: boolean, multiplicity: Map<string, string>): void {
      const set = (name: string, value: string) => { if (multiplicity.get(name) !== '*') multiplicity.set(name, value); };
      const compact = type.replace(/\s+/g, '');
      if (compact.endsWith('[]')) { typeNames(compact).forEach(name => set(name, '*')); return; }
      const generic = /^(?:[A-Za-z_$][\w$]*\.)*([A-Za-z_$][\w$]*)<(.*)>$/.exec(compact);
      if (!generic) { typeNames(compact).forEach(name => set(name, assigned ? '1' : '0..1')); return; }
      const [, outer, inner] = generic;
      const args = splitTop(inner, ',');
      if (COLLECTIONS.has(outer)) for (const name of typeNames(args[0] ?? '')) set(name, '*');
      else if (MAPS.has(outer)) for (const name of typeNames(args[1] ?? '')) set(name, '*');
      else if (outer === 'Optional' || outer === 'Mono') for (const name of typeNames(args[0] ?? '')) set(name, '0..1');
}

function memberLines(segment: Segment, typeName: string, inInterface: boolean, onMethod?: (method: JavaMethodInfo) => void, inEnum = false): string[] | undefined {
      const text = segment.text.replace(/\s+/g, ' ').trim();
      if (!text) return undefined;
      // Tipos anidados y bloques de inicialización (`static { … }`) no entran.
      if (/\b(?:class|interface|enum|record)\s+[A-Za-z_$]/.test(text) || /^(?:static)?$/.test(text)) return undefined;
      const paren = text.indexOf('(');
      const equals = text.indexOf('=');
      if (paren >= 0 && (equals < 0 || paren < equals)) {
            const { modifiers, rest } = takeModifiers(text.slice(0, paren));
            const parts = splitType(rest);
            const close = matching(text, paren, '(', ')');
            const args = params(text.slice(paren + 1, close)).map(param => `${param.name}: ${param.type}`).join(', ');
            // Sin tipo de retorno y con el nombre del tipo: constructor (el de un enum es siempre privado).
            if (parts && !parts.type && parts.name === typeName && segment.block && !modifiers.includes('static')) {
                  const line = `${inEnum ? '-' : visibility(modifiers, inInterface)}${typeName}(${args})`;
                  onMethod?.({ text: line, name: typeName, isStatic: false, isAbstract: false, isConstructor: true });
                  return [line];
            }
            if (!parts?.type || parts.name === typeName) return undefined;
            const isStatic = modifiers.includes('static');
            // Sin cuerpo: abstracto (en una interfaz, salvo `default`, `static` y `private`, que tienen cuerpo).
            const isAbstract = modifiers.includes('abstract') || inInterface && !segment.block && !isStatic && !modifiers.includes('default');
            // UML: `{static}` se dibuja subrayado y `{abstract}` en cursiva.
            const line = `${visibility(modifiers, inInterface)}${parts.name}(${args}): ${parts.type}${isStatic ? ' {static}' : isAbstract ? ' {abstract}' : ''}`;
            onMethod?.({ text: line, name: parts.name, isStatic, isAbstract });
            return [line];
      }
      const { modifiers, rest } = takeModifiers(text);
      // `int a, b = 2, c;`: cada nombre es un atributo del mismo tipo.
      const declarators = splitTop(rest, ',').map(part => part.split('=')[0].trim());
      const first = splitType(declarators[0] ?? '');
      if (!first?.type) return undefined;
      const names = [first.name, ...declarators.slice(1).map(part => /^([A-Za-z_$][\w$]*)/.exec(part)?.[1]).filter((name): name is string => !!name)];
      // Las constantes de una interfaz son de la interfaz (estáticas) aunque no lo digan.
      const isStatic = modifiers.includes('static') || inInterface;
      return names.map(name => `${visibility(modifiers, inInterface)}${name}: ${first.type}${isStatic ? ' {static}' : ''}`);
}

function takeModifiers(text: string): { modifiers: string[]; rest: string } {
      const words = text.trim().split(/\s+/);
      const modifiers: string[] = [];
      while (words.length && MODIFIERS.has(words[0])) modifiers.push(words.shift()!);
      // Genéricos de un método: `public <T> List<T> listar()`.
      let rest = words.join(' ');
      if (rest.startsWith('<')) rest = rest.slice(skipGenerics(rest, 0)).trim();
      return { modifiers, rest };
}

/** `Map<String, List<Integer>> datos` → tipo y nombre (el tipo puede llevar espacios dentro de `<…>`). */
function splitType(text: string): { type: string; name: string } | undefined {
      const match = /^(.*?)\s*([A-Za-z_$][\w$]*)\s*((?:\[\s*\])*)\s*$/.exec(text.trim());
      if (!match) return undefined;
      const type = (match[1].replace(/\s*([<>,[\]])\s*/g, '$1').replace(/,/g, ', ').replace(/\s+/g, ' ') + match[3].replace(/\s+/g, '')).trim();
      return { type, name: match[2] };
}

function params(text: string): { type: string; name: string }[] {
      return splitTop(text, ',').map(param => splitType(param.replace(/\bfinal\s+/g, '').replace(/\s*\.\.\.\s*/, '[] ').trim()))
            .filter((param): param is { type: string; name: string } => !!param && !!param.type);
}

function visibility(modifiers: string[], inInterface: boolean): string {
      // En una interfaz todo es público, salvo los métodos `private` (Java 9+).
      if (modifiers.includes('private')) return '-';
      if (modifiers.includes('public') || inInterface) return '+';
      if (modifiers.includes('protected')) return '#';
      return '~';
}

/** Parte por `separator` fuera de `<…>`, `(…)`, `[…]` y `{…}`. */
function splitTop(text: string, separator: string): string[] {
      const parts: string[] = [];
      let depth = 0;
      let start = 0;
      for (let i = 0; i < text.length; i++) {
            const char = text[i];
            if ('<([{'.includes(char)) depth++;
            else if ('>)]}'.includes(char)) depth = Math.max(0, depth - 1);
            else if (char === separator && depth === 0) { parts.push(text.slice(start, i)); start = i + 1; }
      }
      parts.push(text.slice(start));
      return parts.map(part => part.trim()).filter(Boolean);
}

function skipGenerics(text: string, index: number): number {
      let i = index;
      while (i < text.length && /\s/.test(text[i])) i++;
      if (text[i] !== '<') return index;
      let depth = 0;
      for (; i < text.length; i++) {
            if (text[i] === '<') depth++;
            else if (text[i] === '>' && --depth === 0) return i + 1;
      }
      return text.length;
}

function matching(text: string, open: number, start: string, end: string): number {
      let depth = 0;
      for (let i = open; i < text.length; i++) {
            if (text[i] === start) depth++;
            else if (text[i] === end && --depth === 0) return i;
      }
      return text.length;
}

/** Sin comentarios, y sin el contenido de textos y caracteres (sus llaves o `;` no cuentan). */
function stripCommentsAndStrings(source: string): string {
      return source
            .replace(/"""[\s\S]*?"""/g, '""')
            .replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g, match => match.startsWith('/') ? ' ' : match[0] + match[0]);
}

/** `@Anotacion`, `@a.b.C(valor = {…})`: fuera (no son parte de la declaración). `@interface` se queda. */
function stripAnnotations(text: string): string {
      let out = '';
      for (let i = 0; i < text.length; i++) {
            const match = text[i] === '@' && !/^@\s*interface\b/.test(text.slice(i, i + 12)) ? /^@\s*[A-Za-z_$][\w$.]*/.exec(text.slice(i)) : null;
            if (!match) { out += text[i]; continue; }
            let j = i + match[0].length;
            let k = j;
            while (k < text.length && /\s/.test(text[k])) k++;
            if (text[k] === '(') j = matching(text, k, '(', ')') + 1;
            out += ' ';
            i = j - 1;
      }
      return out;
}
