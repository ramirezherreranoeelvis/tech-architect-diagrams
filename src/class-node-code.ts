import { classNames } from './member-sync';

/**
 * Elementos de un diagrama que pueden separarse como nodo del proyecto (ver class-nodes.ts), leídos y editados en su
 * código: clases y sus variantes, componentes, y los participantes de secuencia y comunicación.
 */
export type NodeFamily = 'class' | 'component' | 'actor';

export interface NodeElement {
      id: string;
      keyword: string;
      family: NodeFamily;
      /** Su clase (`object ana: Cliente` y `boundary cliente as "Cliente"` son Cliente). */
      name: string;
      label?: string;
      stereotype?: string;
      line: number;
      members: { text: string; line: number }[];
}

const CLASS_KINDS = ['class', 'abstract class', 'interface', 'enum', 'record'];
/** Tipos de participante que no son una clase sin más: el tipo es del proyecto (ver type-links.ts). */
const TYPED_KINDS = ['boundary', 'control', 'entity', 'entitybusiness', 'boundarybusiness', 'controlbusiness', 'workerbusiness'];
const KINDS: Record<string, readonly string[]> = {
      class: CLASS_KINDS,
      component: ['component'],
      object: ['object'],
      sequence: [...CLASS_KINDS, ...TYPED_KINDS, 'object', 'participant', 'classifier', 'component', 'actor', 'actorbusiness'],
};
KINDS['communication'] = KINDS['sequence'];
const GROUPS = new Set(['package', 'folder', 'namespace', 'node', 'frame', 'rectangle', 'cloud', 'system', 'component']);

/** Diagramas cuyos elementos pueden ser nodos del proyecto. */
export const hasNodeElements = (type: string | undefined): type is string => !!type && type in KINDS;
/** Secuencia y comunicación: su elemento tiene cosas propias (línea y barra de vida, figura) y puede ser fuente de verdad. */
export const isParticipantType = (type: string | undefined) => type === 'sequence' || type === 'communication';

/** Una línea del cuerpo que es un atributo, método o literal (no una propiedad, relación ni elemento de dentro). */
function memberText(line: string, type: string): string | undefined {
      const text = line.replace(/[;,]$/, '').trim();
      if (!text || /^(?:@|\/\/|\})/.test(text) || text.endsWith('{') || /^stereotype\s*:/i.test(text)) return undefined;
      if (type === 'class') return text;
      if (/^[A-Za-z_]\w*\s*(?:=|:\s*['"\d[])/.test(text)) return undefined;
      return /^[+\-#~]\s*\w/.test(text) || /^[A-Za-z_$][\w$]*\s*\(/.test(text) || /^(?!type\b|layout\b)[A-Za-z_$][\w$]*\s*:\s*[A-Za-z_$]/.test(text) ? text : undefined;
}

/** Los elementos del código que pueden ser nodos, también los de dentro de un paquete. */
export function nodeElements(code: string, type: string | undefined): NodeElement[] {
      if (!hasNodeElements(type)) return [];
      const kinds = KINDS[type];
      const result: NodeElement[] = [];
      const stack: { group: boolean; element?: NodeElement }[] = [];
      code.replace(/\r\n/g, '\n').split('\n').forEach((raw, line) => {
            const text = raw.trim();
            if (!text || text.startsWith('//')) return;
            const top = stack.at(-1);
            const opens = text.endsWith('{') && !text.endsWith('{}');
            if (text.startsWith('}')) { stack.pop(); if (opens) stack.push({ group: false }); return; }
            const declared = !top || top.group ? /^((?:abstract\s+)?[A-Za-z]+)\s+([A-Za-z_$][\w$]*)(?![\w$-])(.*)$/.exec(text) : null;
            const keyword = declared?.[1].replace(/\s+/g, ' ') ?? '';
            if (declared && kinds.includes(keyword.toLowerCase()) && !/^\s*(?:--|->|\.\.|<-|=)/.test(declared[3])) {
                  const label = /\bas\s+(?:"([^"]*)"|'([^']*)')/.exec(declared[3]);
                  const typed = /^\s*:\s*([A-Za-z_$][\w$]*)/.exec(declared[3])?.[1];
                  const shown = label?.[1] ?? label?.[2];
                  const lower = keyword.toLowerCase();
                  const element: NodeElement = {
                        id: declared[2], keyword, line, members: [], ...(shown ? { label: shown } : {}),
                        family: lower === 'component' ? 'component' : lower.startsWith('actor') ? 'actor' : 'class',
                        // En un diagrama de clases el id es la clase; en los demás es un alias.
                        name: type === 'class' ? declared[2] : classNames({ keyword, id: declared[2], label: shown, type: typed, line, parts: [] })[0],
                  };
                  result.push(element);
                  if (opens) stack.push({ group: lower === 'component', element });
                  return;
            }
            const stereotype = top?.element && /^stereotype\s*:\s*['"]?([^'"]+)['"]?/i.exec(text)?.[1];
            if (stereotype) { top!.element!.stereotype = stereotype.trim(); return; }
            const member = top?.element && memberText(text, type);
            if (member) top!.element!.members.push({ text: member, line });
            else if (opens) stack.push({ group: (!top || top.group) && GROUPS.has(/^[A-Za-z]+/.exec(text)?.[0].toLowerCase() ?? '') });
      });
      return result;
}

export const elementKey = (element: { family: NodeFamily; name: string }) => `${element.family}:${element.name.toLowerCase()}`;
export const memberTexts = (element: NodeElement) => element.members.map(member => member.text);

/** El código con los miembros de `element` cambiados por `texts` (relaciones, figura y propiedades no se tocan). */
export function replaceMembers(code: string, element: NodeElement, texts: readonly string[]): string {
      if (JSON.stringify(memberTexts(element)) === JSON.stringify(texts)) return code;
      const eol = code.includes('\r\n') ? '\r\n' : '\n';
      const lines = code.replace(/\r\n/g, '\n').split('\n');
      const head = lines[element.line].trimEnd();
      const base = /^\s*/.exec(head)![0];
      const first = element.members[0];
      const indent = first ? /^\s*/.exec(lines[first.line])![0] : `${base}  `;
      const written = texts.map(text => indent + text);
      if (!head.endsWith('{')) {
            lines.splice(element.line, 1, `${head.replace(/\s*\{\s*\}$/, '')} {`, ...written, `${base}}`);
            return lines.join(eol);
      }
      let at = first?.line;
      if (at === undefined) at = /^\s*stereotype\s*:/i.test(lines[element.line + 1] ?? '') ? element.line + 2 : element.line + 1;
      const old = new Set(element.members.map(member => member.line));
      const kept = (from: number, to: number) => lines.slice(from, to).filter((_, index) => !old.has(from + index));
      return [...kept(0, at), ...written, ...kept(at, lines.length)].join(eol);
}

/** El código con el tipo de `element` cambiado (`class` → `interface`). */
export function replaceKeyword(code: string, element: NodeElement, keyword: string): string {
      if (element.keyword === keyword) return code;
      const eol = code.includes('\r\n') ? '\r\n' : '\n';
      const lines = code.replace(/\r\n/g, '\n').split('\n');
      lines[element.line] = lines[element.line].replace(/^(\s*)(?:abstract\s+)?[A-Za-z]+/, `$1${keyword}`);
      return lines.join(eol);
}

/** Con qué se compara un miembro entre dos versiones: su nombre y si es método (`+total(): int` y `total(): long`). */
const memberKey = (text: string) => {
      const match = /^[+\-#~]?\s*(?:(?:static|abstract|final|\{\w+\}|<<\w+>>)\s+)*([\w$]+)\s*(?:<[^(]*>)?\s*(\()?/.exec(text);
      return match ? `${match[1]}${match[2] ?? ''}` : text;
};

/** `texts` con lo que cambió de `before` a `after`: lo editado y lo quitado, y con `add` también lo nuevo. */
export function applyMemberChanges(texts: readonly string[], before: readonly string[], after: readonly string[], add: boolean): string[] {
      const removed = before.filter(text => !after.includes(text));
      const added = after.filter(text => !before.includes(text));
      let next = [...texts];
      // Una entrada igual o, si no la hay, la única con su nombre (hay métodos sobrecargados).
      const find = (text: string) => {
            const same = next.indexOf(text);
            if (same >= 0) return same;
            const named = next.flatMap((item, index) => memberKey(item) === memberKey(text) ? [index] : []);
            return named.length === 1 ? named[0] : -1;
      };
      for (const text of removed) {
            const at = find(text);
            const edited = added.findIndex(item => memberKey(item) === memberKey(text));
            const replacement = edited >= 0 ? added.splice(edited, 1)[0] : undefined;
            if (at >= 0) next = replacement === undefined ? next.filter((_, index) => index !== at) : next.map((item, index) => index === at ? replacement : item);
      }
      if (add) for (const text of added) if (!next.includes(text)) next.push(text);
      return next;
}

/** Los miembros de los dos, sin repetir por nombre: los de `first` mandan. */
export function unionMembers(first: readonly string[], second: readonly string[]): string[] {
      const names = new Set(first.map(memberKey));
      return [...first, ...second.filter(text => !names.has(memberKey(text)))];
}

/** `texts` con la versión de `source` de los miembros que tienen en común; con `add`, también los que solo tiene `source`. */
export function overrideMembers(texts: readonly string[], source: readonly string[], add: boolean): string[] {
      const versions = new Map(source.map(text => [memberKey(text), text]));
      const next = texts.map(text => source.includes(text) ? text : versions.get(memberKey(text)) ?? text);
      return add ? unionMembers(next, source) : next;
}

/** El nodo suelto de un elemento: su diagrama (`type`) y su código, sin las relaciones, que son de cada diagrama. */
export function nodeFileOf(element: NodeElement, type: string): { type: string; code: string } {
      const quote = (text: string, mark: string) => `${mark}${text.replaceAll(mark, '’')}${mark}`;
      const alias = element.name === element.name.toUpperCase() ? element.name.toLowerCase() : element.name[0].toLowerCase() + element.name.slice(1);
      const label = element.label && !element.label.includes(':') ? element.label : element.name;
      if (element.family === 'actor') return { type: 'use-case', code: `${element.keyword} ${element.id} as ${quote(label, "'")}\n` };
      const body = [...(element.stereotype ? [`  stereotype: '${element.stereotype}'`] : []), ...memberTexts(element).map(text => `  ${text}`)];
      const block = (head: string, always: boolean) => body.length || always ? `${[`${head} {`, ...body, '}'].join('\n')}\n` : `${head}\n`;
      if (element.family === 'component') return { type: 'component', code: block(`component ${element.id} as ${quote(label, "'")}`, false) };
      const keyword = element.keyword.toLowerCase();
      if (TYPED_KINDS.includes(keyword)) return { type: 'communication', code: block(`${element.keyword} ${alias} as ${quote(label, '"')}`, false) };
      return { type: 'class', code: block(`${CLASS_KINDS.includes(keyword) ? keyword : 'class'} ${element.name}${type === 'class' && element.label ? ` as ${quote(element.label, "'")}` : ''}`, true) };
}
