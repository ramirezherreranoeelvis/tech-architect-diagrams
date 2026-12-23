import { maskCode } from './call-flow';
import type { CodeLanguage } from './code-types';

/**
 * Dónde está escrito en el código un miembro de una clase del diagrama (`-nombre: String`, `+total(iva: double): double`,
 * `+Cliente(nombre: String)`): para abrirlo con el clic de la rueda. Entre métodos con el mismo nombre, el de los mismos
 * parámetros. `undefined`: no está escrito (el constructor por defecto, un miembro que solo tiene el diagrama).
 */
export function memberOffset(source: string, language: CodeLanguage, names: readonly string[], text: string): { start: number; length: number } | undefined {
      const member = parseMember(text);
      if (!member) return undefined;
      if (language === 'python') return pythonMember(source, names, member);
      const masked = maskCode(source, language);
      const type = typeScope(masked, language, names);
      const constructed = member.params && names.includes(member.name);
      if (constructed) return best(constructors(masked, language, type), member);
      const called = best(methods(masked, language, type, member.name), member);
      // Una función flecha es un atributo; un getter (`get total()`) o un literal con argumentos (`A(1)`), como un método.
      return (member.params ? called : undefined) ?? attribute(masked, language, type, member.name) ?? called;
}

interface Member { name: string; /** Solo los métodos. */ params?: { name: string; type: string }[] }
interface Found { start: number; length: number; params: string }
interface Scope { name: string; /** Lo que va entre los paréntesis de la cabecera (record, Kotlin). */ header?: { from: number; to: number; at: number }; /** Los cuerpos (en Rust, también los `impl`). */ bodies: { from: number; to: number }[] }

function parseMember(text: string): Member | undefined {
      const clean = text.replace(/\{[^}]*\}\s*$/, '').replace(/^\s*[+\-#~]\s*/, '').trim();
      const method = /^(?:[\w$<>[\],.? ]+\s)?([A-Za-z_$][\w$]*)\s*\(/.exec(clean);
      if (method) {
            const open = method[0].length - 1;
            return { name: method[1], params: split(clean.slice(open + 1, closing(clean, open))).map(part => { const [name, type = ''] = part.split(':'); return { name: name.trim(), type: type.trim() }; }) };
      }
      const left = clean.split(/[:=]/)[0].trim();
      const name = /([A-Za-z_$][\w$]*)\??$/.exec(left)?.[1];
      return name ? { name } : undefined;
}

const PAIRS: Record<string, string> = { '(': ')', '[': ']', '{': '}', '<': '>' };

function closing(text: string, open: number): number {
      const close = PAIRS[text[open]];
      let depth = 0;
      for (let i = open; i < text.length; i++) {
            if (text[i] === text[open]) depth++;
            else if (text[i] === close && !(close === '>' && /[=-]/.test(text[i - 1] ?? '')) && --depth === 0) return i;
      }
      return text.length;
}

function split(text: string): string[] {
      const parts: string[] = [];
      let depth = 0, start = 0;
      for (let i = 0; i <= text.length; i++) {
            const char = text[i];
            if (i === text.length || char === ',' && depth === 0) { parts.push(text.slice(start, i).trim()); start = i + 1; }
            else if ('(<[{'.includes(char)) depth++;
            else if (')>]}'.includes(char) && !(char === '>' && /[=-]/.test(text[i - 1] ?? ''))) depth--;
      }
      return parts.filter(Boolean);
}

/** La clase en el archivo: la que se llama así; si no, la primera; si no hay ninguna, todo el archivo. */
function typeScope(masked: string, language: CodeLanguage, names: readonly string[]): Scope {
      const declared = [...masked.matchAll(/(?<![\w$.@])(?:class|interface|enum|record|struct|trait|object|type)\s+(?:class\s+|struct\s+)?([A-Za-z_$][\w$]*)/g)];
      const found = names.map(name => declared.find(match => match[1] === name)).find(Boolean) ?? declared[0];
      if (!found) return { name: names[0] ?? '', bodies: [{ from: 0, to: masked.length }] };
      const scope: Scope = { name: found[1], bodies: [] };
      let i = found.index! + found[0].length;
      const space = () => { while (/\s/.test(masked[i] ?? '')) i++; };
      space();
      if (masked[i] === '<') { i = closing(masked, i) + 1; space(); }
      const modifiers = /^(?:(?:private|protected|internal|public)\s+)?constructor\s*/.exec(masked.slice(i, i + 60));
      if (modifiers) i += modifiers[0].length;
      if (masked[i] === '(') { const close = closing(masked, i); scope.header = { from: i + 1, to: close, at: found.index! + found[0].length - found[1].length }; i = close + 1; }
      // Los argumentos de la base (`: Base(n)`) y las bases, hasta la `{`; sin cuerpo, nada.
      const rest = /^[^{;]*?\{/.exec(masked.slice(i));
      const bodyless = language === 'kotlin' && rest && /\n\s*(?:[a-z]+\s+)*(?:class|interface|object|fun|val|var)\b/.test(rest[0]);
      if (rest && !bodyless) { const open = i + rest[0].length - 1; scope.bodies.push({ from: open + 1, to: closing(masked, open) }); }
      if (language === 'rust') for (const match of masked.matchAll(/(?<![\w$])impl\b([^{;]*)\{/g)) {
            const target = match[1].replace(/\bwhere\b[\s\S]*$/, '').split(/\bfor\b/).pop()!;
            if (!new RegExp(`(?<![\\w<])${scope.name}\\b`).test(target)) continue;
            const open = match.index! + match[0].length - 1;
            scope.bodies.push({ from: open + 1, to: closing(masked, open) });
      }
      return scope;
}

/** Cada nombre escrito directamente en el cuerpo (no dentro de un método): con lo que tiene delante en su declaración. */
function* identifiers(masked: string, language: CodeLanguage, body: { from: number; to: number }): Generator<{ word: string; start: number; end: number; before: string }> {
      // Sin `;` al final, cada línea es una declaración.
      const byLine = ['typescript', 'javascript', 'kotlin', 'go', 'rust'].includes(language);
      let depth = 0, statement = body.from;
      for (let i = body.from; i < body.to; i++) {
            const char = masked[i];
            if ('({['.includes(char)) { depth++; continue; }
            if (')}]'.includes(char)) { depth--; if (char === '}' && depth === 0) statement = i + 1; continue; }
            if (depth) continue;
            if (char === ';' || char === '\n' && byLine) { statement = i + 1; continue; }
            if (!/[A-Za-z_$]/.test(char) || /[\w$]/.test(masked[i - 1] ?? '')) continue;
            const word = /^[\w$]+/.exec(masked.slice(i, i + 200))![0];
            yield { word, start: i, end: i + word.length, before: withoutAnnotations(masked.slice(statement, i)) };
            i += word.length - 1;
      }
}

/** `@Column(name = "x") private String` → `private String` (también `[JsonProperty(…)]` de C#). */
function withoutAnnotations(text: string): string {
      return text.replace(/@[\w$.]+(?:\s*\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\))?/g, ' ').replace(/\[[^\]]*\]/g, ' ');
}

/** Tal cual; si no hay ninguno, sin mirar mayúsculas ni guiones bajos (`nombre` → `Nombre` en C#, `_nombre`, `por_mes`). */
function matches(word: string, name: string, loose: boolean): boolean {
      const plain = (value: string) => value.replace(/^\$/, '');
      return loose ? plain(word).replace(/_/g, '').toLowerCase() === plain(name).replace(/_/g, '').toLowerCase() : plain(word) === plain(name);
}

function methods(masked: string, language: CodeLanguage, scope: Scope, name: string): Found[] {
      for (const loose of [false, true]) {
            const found: Found[] = [];
            for (const body of scope.bodies) for (const item of identifiers(masked, language, body)) {
                  if (!matches(item.word, name, loose) || /[.@]\s*$/.test(masked.slice(Math.max(0, item.start - 3), item.start))) continue;
                  if (/=|\bnew\s+$/.test(item.before)) continue;
                  let i = item.end;
                  while (/\s/.test(masked[i] ?? '')) i++;
                  if (masked[i] === '?') i++;
                  if (masked[i] === '<') { i = closing(masked, i) + 1; while (/\s/.test(masked[i] ?? '')) i++; }
                  if (masked[i] === '(') found.push({ start: item.start, length: item.word.length, params: masked.slice(i + 1, closing(masked, i)) });
            }
            // Go: `func (p *Pedido) Total(…)`, fuera del `struct`.
            if (language === 'go') for (const match of masked.matchAll(/\bfunc\s*\(([^)]*)\)\s*([A-Za-z_]\w*)\s*\(/g)) {
                  if (!new RegExp(`\\b${scope.name}\\b`).test(match[1]) || !matches(match[2], name, loose)) continue;
                  const open = match.index! + match[0].length - 1;
                  found.push({ start: masked.lastIndexOf(match[2], open), length: match[2].length, params: masked.slice(open + 1, closing(masked, open)) });
            }
            if (found.length) return found;
      }
      return [];
}

function constructors(masked: string, language: CodeLanguage, scope: Scope): Found[] {
      if (language === 'go') {
            const match = new RegExp(`\\bfunc\\s+(New${scope.name})\\s*\\(`, 'i').exec(masked);
            if (!match) return [];
            const open = match.index + match[0].length - 1;
            return [{ start: masked.indexOf(match[1], match.index), length: match[1].length, params: masked.slice(open + 1, closing(masked, open)) }];
      }
      const name = language === 'typescript' || language === 'javascript' || language === 'kotlin' ? 'constructor' : language === 'php' ? '__construct' : language === 'rust' ? 'new' : scope.name;
      const found = methods(masked, language, scope, name).filter(item => masked.slice(item.start, item.start + item.length) === name);
      if (scope.header) found.unshift({ start: scope.header.at, length: scope.name.length, params: masked.slice(scope.header.from, scope.header.to) });
      return found;
}

/** El de los mismos parámetros (cuántos, sus nombres y sus tipos); a igualdad, el primero. */
function best(found: readonly Found[], member: Member): { start: number; length: number } | undefined {
      const score = (item: Found) => {
            const params = split(item.params).filter(param => !/^(?:&\s*(?:'\w+\s+)?)?(?:mut\s+)?self\b/.test(param));
            const words = new Set(item.params.match(/[A-Za-z_][\w]*/g) ?? []);
            const wanted = member.params ?? [];
            return (params.length === wanted.length ? 100 : 0) + wanted.reduce((sum, param) => sum + (words.has(param.name) ? 2 : 0) + (param.type.match(/[A-Za-z_]\w*/g) ?? []).filter(word => words.has(word)).length, 0);
      };
      let chosen: Found | undefined, top = -1;
      for (const item of found) { const value = score(item); if (value > top) { chosen = item; top = value; } }
      return chosen && { start: chosen.start, length: chosen.length };
}

function attribute(masked: string, language: CodeLanguage, scope: Scope, name: string): { start: number; length: number } | undefined {
      const typed = language === 'typescript' || language === 'kotlin' || language === 'rust';
      for (const loose of [false, true]) {
            for (const body of scope.bodies) for (const item of identifiers(masked, language, body)) {
                  if (!matches(item.word, name, loose) || /[.@]\s*$/.test(masked.slice(Math.max(0, item.start - 3), item.start)) || /=/.test(item.before)) continue;
                  if (typed && /:/.test(item.before)) continue;
                  if (language === 'kotlin' && !/\b(?:val|var)\s+$/.test(item.before) && !/^\s*(?:\w+\s*,\s*)*$/.test(item.before)) continue;
                  if ((item.before.match(/</g)?.length ?? 0) > (item.before.match(/>/g)?.length ?? 0)) continue;
                  const after = /^[ \t]*(.|\r?\n|$)/.exec(masked.slice(item.end, item.end + 80))?.[1] ?? '';
                  const declares = language === 'go' ? /^\s*(?:\w+\s*,\s*)*$/.test(item.before) && !/[(.]/.test(after) : after === '' || /[=;,{:!?}\r\n]/.test(after);
                  if (declares) return { start: item.start, length: item.word.length };
            }
            // En la cabecera (record, `class Cliente(val nombre: String)`) o en el constructor (`constructor(private repo: Repo)`).
            const lists = [...(scope.header ? [{ ...scope.header, promoted: false }] : []),
                  ...(['typescript', 'php'].includes(language) ? constructors(masked, language, { ...scope, header: undefined }).map(item => { const from = masked.indexOf('(', item.start) + 1; return { from, to: from + item.params.length, promoted: true }; }) : [])];
            for (const list of lists) {
                  let from = list.from;
                  for (const raw of masked.slice(list.from, list.to).split(',')) {
                        const word = (language === 'typescript' || language === 'kotlin' ? /([A-Za-z_$][\w$]*)\s*\??\s*(?=:|=|$)/ : /([A-Za-z_$][\w$]*)\s*(?=$|=)/).exec(raw);
                        if (word && matches(word[1], name, loose) && (!list.promoted || /\b(?:private|protected|public|readonly)\b/.test(raw))) return { start: from + word.index, length: word[1].length };
                        from += raw.length + 1;
                  }
            }
            // Sin declarar: donde el constructor lo asigna (`this.nombre = nombre`).
            for (const body of scope.bodies) for (const match of masked.slice(body.from, body.to).matchAll(/\bthis\s*(?:\.|->)\s*(#?[\w$]+)\s*=(?!=)/g)) {
                  if (matches(match[1].replace(/^#/, ''), name, loose)) return { start: body.from + match.index! + match[0].indexOf(match[1]), length: match[1].length };
            }
      }
      return undefined;
}

function pythonMember(source: string, names: readonly string[], member: Member): { start: number; length: number } | undefined {
      const masked = source.replace(/("""|''')[\s\S]*?(?:\1|$)|#[^\n]*|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g, text => text.replace(/[^\n\r]/g, ' '));
      const declared = [...masked.matchAll(/^([ \t]*)class\s+([A-Za-z_]\w*)/gm)];
      const found = names.map(name => declared.find(match => match[2] === name)).find(Boolean) ?? declared[0];
      let from = 0, to = masked.length;
      if (found) {
            from = found.index! + found[0].length;
            const end = new RegExp(`\\n[ \\t]{0,${found[1].length}}[^\\s)\\]}]`).exec(masked.slice(from));
            if (end) to = from + end.index;
      }
      const body = masked.slice(from, to);
      const wanted = member.params && found && names.includes(member.name) ? '__init__' : member.name;
      for (const loose of [false, true]) {
            const defs = [...body.matchAll(/^([ \t]*(?:async\s+)?def\s+)([A-Za-z_]\w*)\s*\(/gm)].filter(match => matches(match[2], wanted, loose)).map(match => {
                  const open = match.index! + match[0].length - 1;
                  return { start: from + match.index! + match[1].length, length: match[2].length, params: split(body.slice(open + 1, closing(body, open))).filter(param => !/^(?:self|cls)$/.test(param)).join(',') };
            });
            if (member.params) { const def = best(defs, member); if (def) return def; continue; }
            const field = [...body.matchAll(/^([ \t]+)([A-Za-z_]\w*)\s*(?::(?!=)|=(?!=))/gm)].find(match => matches(match[2], wanted, loose))
                  ?? [...body.matchAll(/(\bself\.)([A-Za-z_]\w*)\s*(?::(?!=)|=(?!=))/g)].find(match => matches(match[2], wanted, loose));
            if (field) return { start: from + field.index! + field[1].length, length: field[2].length };
            if (defs.length) return { start: defs[0].start, length: defs[0].length };
      }
      return undefined;
}
