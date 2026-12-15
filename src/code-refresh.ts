import type { JavaType } from './java-members';

/**
 * "Actualizar desde el código" (diagrama de clases): compara cada clase del diagrama con su archivo .java y propone
 * volver a dejarla como está en el código. Sirve para deshacer lo que se cambió a mano en el lienzo (miembros, tipo,
 * relaciones, multiplicidad) sin borrar el diagrama y volver a soltar las clases.
 *
 * - Una clase: sus atributos, métodos y literales pasan a ser los del archivo, en su orden; y su tipo (class, abstract
 *   class, interface, enum, record). Las líneas `@…` de su cuerpo (relaciones, figura) se conservan.
 * - Relaciones, con las mismas reglas que al soltar (ver addRelations en uml-drop.ts): las que faltan se agregan, las
 *   de otro tipo se cambian, la multiplicidad deducida se vuelve a poner, y las que el código ya no respalda (entre dos
 *   clases que tienen archivo) se quitan. Una composición o agregación se respeta si el código guarda el objeto: es una
 *   asociación más precisa que el usuario eligió. Un extremo con texto que no es multiplicidad (un rol) no se toca.
 *
 * Solo las relaciones escritas dentro del bloque de la clase (`@kind Destino` o `@kind alias = { to: … }`); las
 * sueltas con flechas (`A --> B`) cuentan como existentes y no se cambian.
 */
export interface RefreshChange {
      label: string;
      description?: string;
      detail?: string;
      apply(code: string): string;
}

type Family = 'extension' | 'implementation' | 'association' | 'dependency';
const ASSOCIATION_KINDS = ['association', 'directedAssociation', 'composition', 'aggregation'];
const KIND_ALIASES: Record<string, string> = { generalization: 'extension', realization: 'implementation' };
const MULTIPLICITY = /^\s*(?:\d+|\*|[nm]|\d+\s*\.\.\s*(?:\d+|\*|[nm]))\s*$/i;

function familyOf(kind: string): Family | undefined {
      const normal = KIND_ALIASES[kind] ?? kind;
      if (normal === 'extension' || normal === 'implementation' || normal === 'dependency') return normal;
      return ASSOCIATION_KINDS.includes(normal) ? 'association' : undefined;
}

interface Written {
      from: string;
      to: string;
      kind: string;
      alias?: string;
      textFrom?: string;
      textTo?: string;
      /** Escrita con flechas fuera de un bloque: cuenta como existente, pero no se cambia. */
      loose?: boolean;
}

interface Expected { from: string; to: string; kind: string; textFrom?: string; textTo?: string }

const DECLARATION = /^\s*(abstract\s+class|class|interface|enum|record)\s+([A-Za-z_$][\w$]*)\b/;

/** Línea de la declaración de una clase y la de su cierre (-1 si no tiene cuerpo). */
function blockOf(lines: string[], name: string): { at: number; close: number } | undefined {
      const at = lines.findIndex(line => DECLARATION.exec(line)?.[2] === name);
      if (at < 0) return undefined;
      const header = lines[at].trimEnd();
      if (!header.endsWith('{') || header.endsWith('{}')) return { at, close: -1 };
      for (let i = at + 1, depth = 1; i < lines.length; i++) {
            const text = lines[i].trim();
            if (text.startsWith('}')) { if (--depth === 0) return { at, close: i }; continue; }
            if (text.endsWith('{')) depth++;
      }
      return { at, close: lines.length };
}

/** Relaciones escritas en el diagrama: las del bloque de cada clase y las sueltas con flechas. */
function writtenRelations(code: string): Written[] {
      const lines = code.replace(/\r\n/g, '\n').split('\n');
      const result: Written[] = [];
      const declared = new Set(lines.map(line => DECLARATION.exec(line)?.[2]).filter((name): name is string => !!name));
      for (const name of declared) {
            const block = blockOf(lines, name);
            if (!block || block.close < 0) continue;
            for (let i = block.at + 1, depth = 1; i < block.close; i++) {
                  const text = lines[i].trim();
                  if (depth === 1) {
                        const single = /^@([A-Za-z]+)\s+([A-Za-z_$][\w$]*)\s*$/.exec(text);
                        if (single && familyOf(single[1])) result.push({ from: name, to: single[2], kind: KIND_ALIASES[single[1]] ?? single[1] });
                        const body = /^@([A-Za-z]+)\s+([A-Za-z_][\w-]*)\s*=\s*\{\s*$/.exec(text);
                        if (body && familyOf(body[1])) {
                              const entry: Written = { from: name, to: '', kind: KIND_ALIASES[body[1]] ?? body[1], alias: body[2] };
                              for (let j = i + 1; j < block.close && !lines[j].trim().startsWith('}'); j++) {
                                    const pair = /^(to|textFrom|textTo)\s*:\s*["']?(.*?)["']?\s*$/.exec(lines[j].trim());
                                    if (pair) entry[pair[1] as 'to' | 'textFrom' | 'textTo'] = pair[2];
                              }
                              if (entry.to) result.push(entry);
                        }
                  }
                  if (text.startsWith('}')) depth--;
                  else if (text.endsWith('{')) depth++;
            }
      }
      for (const line of lines) {
            const arrow = /^\s*([A-Za-z_$][\w$]*)\s+\S*(?:--|\.\.)\S*\s+([A-Za-z_$][\w$]*)\b/.exec(line);
            if (arrow && declared.has(arrow[1]) && declared.has(arrow[2])) result.push({ from: arrow[1], to: arrow[2], kind: 'association', loose: true });
      }
      return result;
}

/** Relaciones que el código respalda entre las clases del diagrama (las mismas reglas que al soltar). */
function expectedRelations(types: ReadonlyMap<string, JavaType>, declared: ReadonlySet<string>): Expected[] {
      const result: Expected[] = [];
      const pairs = new Set<string>();
      for (const [name, java] of types) {
            const inDiagram = (target: string) => target !== name && declared.has(target);
            for (const target of new Set(java.extends ?? [])) if (inDiagram(target)) result.push({ from: name, to: target, kind: 'extension' });
            for (const target of new Set(java.implements ?? [])) if (inDiagram(target)) result.push({ from: name, to: target, kind: 'implementation' });
            const stored = new Set((java.fields ?? []).filter(inDiagram));
            for (const target of stored) {
                  const other = types.get(target);
                  const both = !!other?.fields?.includes(name);
                  const key = [name, target].sort().join('|');
                  if (both && pairs.has(key)) continue;
                  pairs.add(key);
                  result.push({ from: name, to: target, kind: both ? 'association' : 'directedAssociation', textFrom: both ? other!.multiplicity?.[name] : undefined, textTo: java.multiplicity?.[target] });
            }
            const inherits = new Set([...java.extends ?? [], ...java.implements ?? []]);
            for (const target of new Set(java.uses ?? [])) if (inDiagram(target) && !stored.has(target) && !inherits.has(target)) result.push({ from: name, to: target, kind: 'dependency' });
      }
      return result;
}

function relationText(relation: Expected | Written, alias: () => string): string[] {
      if (!relation.textFrom && !relation.textTo) return [`@${relation.kind} ${relation.to}`];
      const id = 'alias' in relation && relation.alias ? relation.alias : alias();
      return [`@${relation.kind} ${id} = {`, `  to: ${JSON.stringify(relation.to)}`, ...(relation.textFrom ? [`  textFrom: ${JSON.stringify(relation.textFrom)}`] : []), ...(relation.textTo ? [`  textTo: ${JSON.stringify(relation.textTo)}`] : []), '}'];
}

function newAlias(code: string): () => string {
      const aliases = new Set([...code.matchAll(/\b(rel_\d+)\b/g)].map(match => match[1]));
      return () => { let n = aliases.size + 1; while (aliases.has(`rel_${String(n).padStart(2, '0')}`)) n++; const id = `rel_${String(n).padStart(2, '0')}`; aliases.add(id); return id; };
}

/** Líneas que ocupa una relación escrita en el bloque de `from` (la de una línea o el bloque con alias). */
function locate(lines: string[], relation: Written): { start: number; end: number } | undefined {
      const block = blockOf(lines, relation.from);
      if (!block || block.close < 0) return undefined;
      for (let i = block.at + 1; i < block.close; i++) {
            const text = lines[i].trim();
            const single = /^@([A-Za-z]+)\s+([A-Za-z_$][\w$]*)\s*$/.exec(text);
            if (!relation.alias && single && single[2] === relation.to && (KIND_ALIASES[single[1]] ?? single[1]) === relation.kind) return { start: i, end: i };
            const body = /^@([A-Za-z]+)\s+([A-Za-z_][\w-]*)\s*=\s*\{\s*$/.exec(text);
            if (relation.alias && body && body[2] === relation.alias) {
                  let end = i + 1;
                  while (end < block.close && !lines[end].trim().startsWith('}')) end++;
                  return { start: i, end };
            }
      }
      return undefined;
}

function split(code: string): { lines: string[]; join: (lines: string[]) => string } {
      const eol = code.includes('\r\n') ? '\r\n' : '\n';
      return { lines: code.replace(/\r\n/g, '\n').split('\n'), join: lines => lines.join(eol) };
}

function addRelation(code: string, relation: Expected): string {
      const { lines, join } = split(code);
      const block = blockOf(lines, relation.from);
      if (!block) return code;
      const indent = `${/^\s*/.exec(lines[block.at])![0]}  `;
      const text = relationText(relation, newAlias(code)).map(line => indent + line);
      if (block.close < 0) lines.splice(block.at, 1, `${lines[block.at].trimEnd().replace(/\s*\{\s*\}$/, '')} {`, ...text, `${indent.slice(2)}}`);
      else {
            // Después de las relaciones que ya tiene arriba (así quedan en el orden en que se agregan).
            let at = block.at + 1;
            for (let i = block.at + 1; i < block.close; i++) {
                  const line = lines[i].trim();
                  if (!line.startsWith('@')) break;
                  if (line.endsWith('{')) { while (i < block.close && !lines[i].trim().startsWith('}')) i++; }
                  at = i + 1;
            }
            lines.splice(at, 0, ...text);
      }
      return join(lines);
}

function removeRelation(code: string, relation: Written): string {
      const { lines, join } = split(code);
      const where = locate(lines, relation);
      if (!where) return code;
      lines.splice(where.start, where.end - where.start + 1);
      return join(lines);
}

/** Cambia el tipo o los extremos de una relación escrita, en su sitio (un bloque conserva su alias y sus otras claves). */
function replaceRelation(code: string, relation: Written, next: Expected): string {
      const { lines, join } = split(code);
      const where = locate(lines, relation);
      if (!where) return addRelation(removeRelation(code, relation), next);
      const indent = /^\s*/.exec(lines[where.start])![0];
      if (where.start !== where.end && next.from === relation.from) {
            const inner = `${indent}  `;
            const kept = lines.slice(where.start + 1, where.end).filter(line => !/^\s*(?:to|textFrom|textTo)\s*:/.test(line));
            const body = [`${indent}@${next.kind} ${relation.alias} = {`, `${inner}to: ${JSON.stringify(next.to)}`, ...(next.textFrom ? [`${inner}textFrom: ${JSON.stringify(next.textFrom)}`] : []), ...(next.textTo ? [`${inner}textTo: ${JSON.stringify(next.textTo)}`] : []), ...kept];
            lines.splice(where.start, where.end - where.start, ...body);
            return join(lines);
      }
      if (next.from !== relation.from) return addRelation(removeRelation(code, relation), next);
      lines.splice(where.start, where.end - where.start + 1, ...relationText(next, newAlias(code)).map(line => indent + line));
      return join(lines);
}

const KEYWORD: Record<JavaType['kind'], string> = { class: 'class', abstract: 'abstract class', interface: 'interface', enum: 'enum', record: 'record' };
const normal = (text: string) => text.replace(/\s+/g, '').replace(/[;,]$/, '');
const STEREOTYPE = /^\s*stereotype\s*:\s*(?:'([^']*)'|"([^"]*)"|(.*?))\s*,?\s*$/i;

/** El estereotipo escrito en el cuerpo de la clase (`stereotype: 'struct'`) y su línea. */
function stereotypeOf(lines: string[], block: { at: number; close: number }): { value: string; line: number } | undefined {
      for (let i = block.at + 1, depth = 1; i < block.close; i++) {
            const text = lines[i].trim();
            const match = depth === 1 ? STEREOTYPE.exec(text) : null;
            if (match) return { value: match[1] ?? match[2] ?? match[3] ?? '', line: i };
            if (text.startsWith('}')) depth--;
            else if (text.endsWith('{')) depth++;
      }
      return undefined;
}

/** Hay que poner el estereotipo del código: solo si el código tiene uno (uno puesto a mano, sin él en el código, se queda). */
function stereotypeChange(lines: string[], block: { at: number; close: number }, java: JavaType): boolean {
      return !!java.stereotype && stereotypeOf(lines, block)?.value !== java.stereotype;
}

/** Miembros escritos en el cuerpo de la clase (sin las líneas `@…`, comentarios ni bloques anidados). */
function membersOf(lines: string[], block: { at: number; close: number }): { text: string; line: number }[] {
      const members: { text: string; line: number }[] = [];
      if (block.close < 0) return members;
      for (let i = block.at + 1, depth = 1; i < block.close; i++) {
            const text = lines[i].trim();
            if (depth === 1 && text && !text.startsWith('@') && !text.startsWith('//') && !text.startsWith('}') && !STEREOTYPE.test(text)) members.push({ text: text.replace(/[;,]$/, ''), line: i });
            if (text.startsWith('}')) depth--;
            else if (text.endsWith('{')) depth++;
      }
      return members;
}

function rewriteClass(code: string, name: string, java: JavaType): string {
      const { lines, join } = split(code);
      const block = blockOf(lines, name);
      if (!block) return code;
      const header = lines[block.at].replace(DECLARATION, (whole, keyword: string) => whole.replace(keyword, KEYWORD[java.kind]));
      const base = /^\s*/.exec(header)![0];
      const current = membersOf(lines, block);
      const indent = current.length ? /^\s*/.exec(lines[current[0].line])![0] : `${base}  `;
      const written = block.close < 0 ? undefined : stereotypeOf(lines, block);
      const stereotype = java.stereotype ?? written?.value;
      if (written) { lines.splice(written.line, 1); block.close--; current.forEach(member => { if (member.line > written.line) member.line--; }); }
      const wanted = [...(stereotype ? [`${indent}stereotype: '${stereotype.replace(/'/g, "\\'")}'`] : []), ...java.members.map(member => indent + member)];
      if (block.close < 0) {
            lines.splice(block.at, 1, ...(wanted.length ? [`${header.trimEnd().replace(/\s*\{\s*\}$/, '')} {`, ...wanted, `${base}}`] : [header]));
            return join(lines);
      }
      // Los miembros nuevos van donde estaba el primero (o al final del cuerpo); las líneas `@…` quedan donde están.
      const at = current.length ? current[0].line : block.close;
      const removed = new Set(current.map(member => member.line));
      const next = lines.flatMap((line, index) => index === at ? [...wanted, ...(removed.has(index) ? [] : [line])] : removed.has(index) ? [] : [line]);
      next[block.at] = header;
      return join(next);
}

/**
 * Cambios para dejar el diagrama como el código. `types`: el .java leído de cada clase del diagrama que tiene archivo
 * (por el nombre con que está declarada). `scope`: solo esas clases (y sus relaciones); sin él, todas.
 */
export function planRefresh(code: string, types: ReadonlyMap<string, JavaType>, scope?: ReadonlySet<string>): RefreshChange[] {
      const { lines } = split(code);
      const declared = new Set(lines.map(line => DECLARATION.exec(line)?.[2]).filter((name): name is string => !!name));
      const inScope = (name: string) => !scope || scope.has(name);
      const changes: RefreshChange[] = [];

      for (const [name, java] of types) {
            if (!inScope(name)) continue;
            const block = blockOf(lines, name);
            if (!block) continue;
            const current = membersOf(lines, block).map(member => member.text);
            const have = new Map<string, number>();
            for (const text of current) have.set(normal(text), (have.get(normal(text)) ?? 0) + 1);
            const added = java.members.filter(member => { const key = normal(member); const count = have.get(key) ?? 0; if (count) { have.set(key, count - 1); return false; } return true; });
            const removed = current.filter(text => (have.get(normal(text)) ?? 0) > 0 && (have.set(normal(text), have.get(normal(text))! - 1), true));
            const keyword = DECLARATION.exec(lines[block.at])![1].replace(/\s+/g, ' ');
            const kindChanged = keyword !== KEYWORD[java.kind];
            const stereotypeChanged = stereotypeChange(lines, block, java);
            const reordered = !added.length && !removed.length && current.map(normal).join('|') !== java.members.map(normal).join('|');
            if (!added.length && !removed.length && !kindChanged && !stereotypeChanged && !reordered) continue;
            const parts = [
                  ...(kindChanged ? [`${keyword} → ${KEYWORD[java.kind]}`] : []),
                  ...(stereotypeChanged ? [`«${java.stereotype}»`] : []),
                  ...(added.length ? [`+${added.length}`] : []),
                  ...(removed.length ? [`−${removed.length}`] : []),
                  ...(reordered ? ['orden'] : []),
            ];
            changes.push({
                  label: `$(symbol-class) ${name}: como en el código`,
                  description: parts.join(' · '),
                  detail: [...added.map(text => `+ ${text}`), ...removed.map(text => `− ${text}`)].join('   ') || (kindChanged ? `Pasa a ${KEYWORD[java.kind]}.` : stereotypeChanged ? `Lleva «${java.stereotype}», como en su lenguaje.` : 'Mismo contenido, en el orden del archivo.'),
                  apply: next => rewriteClass(next, name, java),
            });
      }

      const written = writtenRelations(code);
      const used = new Set<Written>();
      const relevant = (relation: { from: string; to: string }) => inScope(relation.from) || inScope(relation.to);
      const show = (relation: { from: string; to: string; kind: string }) => `${relation.from} → ${relation.to} (${relation.kind})`;
      const ends = (relation: { textFrom?: string; textTo?: string }) => relation.textFrom || relation.textTo ? ` [${relation.textFrom ?? ''} … ${relation.textTo ?? ''}]` : '';
      const expected = expectedRelations(types, declared);
      const order: Record<string, number> = { extension: 0, implementation: 0, association: 1, directedAssociation: 1, dependency: 2 };
      expected.sort((a, b) => order[a.kind] - order[b.kind]);
      const pair = (a: { from: string; to: string }, b: { from: string; to: string }) => a.from === b.from && a.to === b.to || a.from === b.to && a.to === b.from;
      for (const relation of expected) {
            if (!relevant(relation)) continue;
            const family = familyOf(relation.kind)!;
            if (family === 'dependency') {
                  // Cualquier relación de `from` hacia `to` ya dice más que una dependencia.
                  const found = written.find(item => item.from === relation.from && item.to === relation.to);
                  if (found) { if (found.kind === 'dependency') used.add(found); continue; }
            }
            const same = written.find(item => !used.has(item) && familyOf(item.kind) === family && (family === 'association' ? pair(item, relation) : item.from === relation.from && item.to === relation.to));
            if (same) {
                  used.add(same);
                  if (same.loose || family !== 'association') continue;
                  // Composición o agregación: el usuario la precisó; se respeta. Si no, el sentido y el tipo, como el código.
                  const refined = same.kind === 'composition' || same.kind === 'aggregation';
                  const kind = refined ? same.kind : relation.kind;
                  const forward = refined || relation.kind === 'association' ? same.from === relation.from : true;
                  const from = forward ? relation.from : relation.to;
                  const to = forward ? relation.to : relation.from;
                  const [wantFrom, wantTo] = forward ? [relation.textFrom, relation.textTo] : [relation.textTo, relation.textFrom];
                  // Un extremo con un rol escrito por el usuario (no un número) se conserva.
                  // Lo que no se deduce (vacío en el código) conserva lo que el usuario escribió.
                  const end = (current: string | undefined, wanted: string | undefined) => current && !MULTIPLICITY.test(current) ? current : wanted ?? current;
                  const sameDirection = same.from === from;
                  const currentFrom = sameDirection ? same.textFrom : same.textTo;
                  const currentTo = sameDirection ? same.textTo : same.textFrom;
                  const next: Expected = { from, to, kind, textFrom: end(currentFrom, wantFrom), textTo: end(currentTo, wantTo) };
                  if (next.kind === same.kind && sameDirection && (next.textFrom ?? '') === (same.textFrom ?? '') && (next.textTo ?? '') === (same.textTo ?? '')) continue;
                  changes.push({
                        label: `$(arrow-swap) ${relation.from} — ${relation.to}: ${next.kind !== same.kind || !sameDirection ? 'tipo o sentido' : 'multiplicidad'} como en el código`,
                        description: `${show(same)}${ends(same)} → ${show(next)}${ends(next)}`,
                        apply: code => replaceRelation(code, same, next),
                  });
                  continue;
            }
            // Escrita con otro tipo entre las dos (p. ej. dependencia donde el código guarda el objeto): se cambia.
            const other = written.find(item => !used.has(item) && !item.loose && item.from === relation.from && item.to === relation.to && familyOf(item.kind) !== 'extension' && familyOf(item.kind) !== 'implementation' && family !== 'extension' && family !== 'implementation');
            if (other) {
                  used.add(other);
                  changes.push({ label: `$(arrow-swap) ${relation.from} → ${relation.to}: tipo como en el código`, description: `${show(other)} → ${show(relation)}${ends(relation)}`, apply: code => replaceRelation(code, other, relation) });
                  continue;
            }
            changes.push({ label: `$(add) Relación ${show(relation)}`, description: ends(relation).trim() || undefined, apply: code => addRelation(code, relation) });
      }
      // Las que el código ya no respalda: solo entre dos clases con archivo (las demás son de diseño).
      for (const item of written) {
            if (used.has(item) || item.loose || !relevant(item) || !types.has(item.from) || !types.has(item.to)) continue;
            changes.push({ label: `$(remove) Quitar relación ${show(item)}`, description: 'el código no la tiene', apply: code => removeRelation(code, item) });
      }
      return changes;
}
