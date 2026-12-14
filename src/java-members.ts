/**
 * Lectura ligera de un archivo .java para el diagrama de clases: el primer tipo de nivel superior
 * (clase, clase abstracta, interfaz, enum o record) con sus atributos y métodos, en la sintaxis del
 * diagrama (`+nombre: Tipo`, `-calcular(total: double): int`).
 *
 * No es un compilador: se quitan comentarios, textos y anotaciones, y se recorre el cuerpo del tipo
 * a profundidad 1. Los constructores, bloques de inicialización y tipos anidados no entran.
 */
export interface JavaType {
      kind: 'class' | 'abstract' | 'interface' | 'enum' | 'record';
      name: string;
      members: string[];
      /** `extends`: la clase padre (o las interfaces que extiende una interfaz), sin paquete ni genéricos. */
      extends?: string[];
      /** `implements`: las interfaces que implementa. */
      implements?: string[];
}

const MODIFIERS = new Set(['public', 'private', 'protected', 'static', 'final', 'abstract', 'synchronized', 'native', 'transient', 'volatile', 'default', 'strictfp', 'sealed', 'non-sealed']);

/** Un método leído, con lo que el selector de métodos de un mensaje filtra (estático, abstracto). */
export interface JavaMethodInfo { text: string; name: string; isStatic: boolean; isAbstract: boolean }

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
      let index = header.index + header[0].length;
      const members: string[] = [];

      // Record: sus componentes, entre paréntesis tras el nombre (y los genéricos), son atributos.
      if (keyword === 'record') {
            index = skipGenerics(text, index);
            const open = text.indexOf('(', index);
            const brace = text.indexOf('{', index);
            if (open >= 0 && (brace < 0 || open < brace)) {
                  const close = matching(text, open, '(', ')');
                  for (const param of params(text.slice(open + 1, close))) members.push(`+${param.name}: ${param.type}`);
                  index = close + 1;
            }
      }

      const open = text.indexOf('{', index);
      if (open < 0) return { kind, name, members };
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
            const member = memberLines(segment, name, keyword === 'interface', onMethod);
            if (member) members.push(...member);
      }
      return { kind, name, members, ...(parents.length ? { extends: parents } : {}), ...(contracts.length ? { implements: contracts } : {}) };
}

interface Segment { text: string; block: boolean }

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
                  segments.push({ text: head, block: true });
                  i = end;
                  start = end + 1;
            }
      }
      const tail = body.slice(start).trim();
      if (tail) segments.push({ text: tail, block: false });
      return segments;
}

function memberLines(segment: Segment, typeName: string, inInterface: boolean, onMethod?: (method: JavaMethodInfo) => void): string[] | undefined {
      const text = segment.text.replace(/\s+/g, ' ').trim();
      if (!text) return undefined;
      // Tipos anidados y bloques de inicialización (`static { … }`) no entran.
      if (/\b(?:class|interface|enum|record)\s+[A-Za-z_$]/.test(text) || /^(?:static)?$/.test(text)) return undefined;
      const paren = text.indexOf('(');
      const equals = text.indexOf('=');
      if (paren >= 0 && (equals < 0 || paren < equals)) {
            const { modifiers, rest } = takeModifiers(text.slice(0, paren));
            const parts = splitType(rest);
            // Sin tipo de retorno: constructor.
            if (!parts?.type || parts.name === typeName) return undefined;
            const close = matching(text, paren, '(', ')');
            const args = params(text.slice(paren + 1, close)).map(param => `${param.name}: ${param.type}`).join(', ');
            const line = `${visibility(modifiers, inInterface)}${parts.name}(${args}): ${parts.type}`;
            const isStatic = modifiers.includes('static');
            // Sin cuerpo: abstracto (en una interfaz, salvo `default` y `static`).
            onMethod?.({ text: line, name: parts.name, isStatic, isAbstract: modifiers.includes('abstract') || inInterface && !segment.block && !isStatic && !modifiers.includes('default') });
            return [line];
      }
      const { modifiers, rest } = takeModifiers(text);
      // `int a, b = 2, c;`: cada nombre es un atributo del mismo tipo.
      const declarators = splitTop(rest, ',').map(part => part.split('=')[0].trim());
      const first = splitType(declarators[0] ?? '');
      if (!first?.type) return undefined;
      const names = [first.name, ...declarators.slice(1).map(part => /^([A-Za-z_$][\w$]*)/.exec(part)?.[1]).filter((name): name is string => !!name)];
      return names.map(name => `${visibility(modifiers, inInterface)}${name}: ${first.type}`);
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
      if (modifiers.includes('public') || inInterface) return '+';
      if (modifiers.includes('private')) return '-';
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
