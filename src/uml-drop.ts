import * as vscode from 'vscode';
import { projectTypeOf } from './type-links';
import * as path from 'node:path';
import { languageOfFile, linkTypes, type CodeType } from './code-types';
import { findCodeTypes, readCodeFile } from './code-files';
import { readsMembers } from './source-config';
import { diagramElements, isNodeFile, readCode } from './tad-project';
import { isGeneralUseCase } from './use-cases';
import { classFilesEntries } from './class-paths';
import { resolveEntry } from './sql-source';

/**
 * Archivos soltados (desde Proyectos o el explorador) sobre un diagrama UML: cada uno entra como un
 * elemento con el nombre del archivo sin extensión (`UsuarioService.java` → `UsuarioService`).
 *
 * - Clases: `class UsuarioService { }`. De un archivo de código (Java, Kotlin, C#, TypeScript, JavaScript, Python,
 *   PHP, Rust o Go) se leen sus tipos (clase, abstracta, interfaz, enum o record), sus atributos y sus métodos (ver
 *   code-types.ts). Un archivo con varias clases (`modelo.ts`) entra como varias clases, en todos los diagramas.
 * - Componentes: `component usuarioService as 'UsuarioService'`.
 * - Secuencia y comunicación: un participante `object usuarioService as "UsuarioService"`, junto a los demás.
 * - Objetos: `object usuarioService: UsuarioService`.
 *
 * Un nodo suelto del proyecto (`<Nombre>.uml.tad`, ver tad-project.ts) entra con su código tal cual si es del
 * mismo diagrama (una clase con sus atributos y métodos en un diagrama de clases, un actor en uno de casos de
 * uso); si no, por su nombre, como un archivo. En casos de uso entran nodos y archivos de código; una clase entra
 * como objeto suyo (`object pedido: Pedido`), nunca como actor.
 *
 * Las carpetas no entran (solo en los diagramas de carpetas); lo que ya está no se repite.
 */
/** Archivos de código que entran en un diagrama de casos de uso (como objeto de su clase). */
const CODE_FILE = /\.(java|kt|cs|ts|js|py|php|rs|go)$/i;

export const UML_DROP_TYPES = ['class', 'component', 'sequence', 'communication', 'object', 'use-case'] as const;
export type UmlDropType = typeof UML_DROP_TYPES[number];

export function isUmlDropType(type: string): type is UmlDropType {
      return (UML_DROP_TYPES as readonly string[]).includes(type);
}

export interface UmlAddResult {
      code: string;
      added: string[];
      skipped: string[];
      folders: string[];
      /** Archivos que no entran en este diagrama (en casos de uso, lo que no es un nodo). */
      ignored: string[];
      /** El archivo de cada clase que entró (para guardarlo en el diagrama, ver class-paths.ts). */
      files: Map<string, vscode.Uri>;
}

/** `languages`: en qué lenguajes se buscan las clases que ya estaban en el diagrama (todos, sin ellos). */
export async function addToUmlCode(code: string, type: UmlDropType, items: readonly vscode.Uri[], near?: vscode.Uri, languages?: readonly string[]): Promise<UmlAddResult> {
      const eol = code.includes('\r\n') ? '\r\n' : '\n';
      let lines = code.replace(/\r\n/g, '\n').split('\n');
      const added: string[] = [];
      const skipped: string[] = [];
      const folders: string[] = [];
      const ignored: string[] = [];
      const files = new Map<string, vscode.Uri>();
      // Relaciones leídas del código (herencia, atributos, usos): se agregan al final, cuando ya están todas las clases soltadas.
      const inherited: CodeType[] = [];
      for (const item of items) {
            const file = path.posix.basename(item.path);
            // (Un nodo de "Nodos" no es un archivo.)
            const stat = isGeneralUseCase(item) ? { type: vscode.FileType.File } : await vscode.workspace.fs.stat(item).then(value => value, () => undefined);
            if (!stat || !file) continue;
            if (stat.type & vscode.FileType.Directory) { folders.push(file); continue; }
            const node = isNodeFile(item) ? await readCode(item) : undefined;
            const element = node && diagramElements(node.code)[0];
            if (node && element && node.type === type) {
                  const text = lines.join('\n');
                  if (exists(text, type, element.id, element.id, element.label ?? element.id)) { skipped.push(file); continue; }
                  lines = insert(lines, type, node.code.replace(/\r\n/g, '\n').replace(/\s+$/, '').split('\n'));
                  // Un nodo trae el archivo de su clase: pasa al diagrama.
                  const nodeJson = await vscode.workspace.fs.readFile(item).then(bytes => JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>, () => ({}));
                  for (const [name, entry] of Object.entries(classFilesEntries(nodeJson))) files.set(name, resolveEntry(item, entry));
                  added.push(file);
                  continue;
            }
            // Casos de uso: nodos y archivos de código (una clase entra como objeto de esa clase); lo demás no entra.
            if (type === 'use-case' && !element && !CODE_FILE.test(file)) { ignored.push(file); continue; }
            // Un archivo de código: sus tipos (varios, si el archivo tiene varias clases); si no tiene, entra por su nombre.
            const types = !element && languageOfFile(item.path) ? await readCodeFile(item) : [];
            // Atributos y métodos, si su techarchitect.properties lo dice (o no hay ninguno; ver source-config.ts).
            const reads = type === 'class' && types.length > 0 && await readsMembers(item);
            const entries: { name: string; code?: CodeType }[] = types.length ? types.map(found => ({ name: found.name, code: found }))
                  : [{ name: element ? element.label ?? element.id : file.replace(/\.[^.]+$/, '') || file }];
            let entered = false;
            for (const entry of entries) {
                  const name = entry.name;
                  const text = lines.join('\n');
                  const className = identifier(name, true);
                  const id = identifier(name, false);
                  if (exists(text, type, className, id, name)) continue;
                  const ids = usedIds(text);
                  const uniqueLower = unique(id, ids);
                  const java = reads ? entry.code : undefined;
                  // Secuencia y comunicación: el tipo que la clase ya tiene en el proyecto (actor, boundary…), si se usó en otro diagrama.
                  // (el de un nodo suelto `boundary`, `control`… es el suyo).
                  const own = element && node?.type !== 'class' && /^(?:boundary|control|entity|actor)/i.test(element.keyword) ? element.keyword : undefined;
                  const known = type === 'sequence' || type === 'communication' ? own ?? (near ? await projectTypeOf(name, near).catch(() => undefined) : undefined) : undefined;
                  const typed = known && known !== 'class' ? `${known} ${uniqueLower} as ${quote(name, '"')}` : undefined;
                  // Lo que el lenguaje llama de otra forma (`struct`, `trait`, `type`…): su figura con ese estereotipo.
                  const stereotype = type === 'class' && entry.code?.stereotype ? [`  stereotype: '${entry.code.stereotype}'`] : [];
                  const declaration = java ? [`${java.kind === 'abstract' ? 'abstract class' : java.kind} ${unique(java.name, ids)} {`, ...stereotype, ...java.members.map(member => `  ${member}`), '}']
                        : type === 'class' ? [`${entry.code ? entry.code.kind === 'abstract' ? 'abstract class' : entry.code.kind : 'class'} ${unique(className, ids)} {`, ...stereotype, '}']
                        : type === 'component' ? [`component ${uniqueLower} as ${quote(name, "'")}`]
                        // Casos de uso: una clase entra como objeto suyo (no como actor: así no cambia su tipo en los demás diagramas).
                        : type === 'use-case' ? [`object ${uniqueLower}: ${className}`]
                        : type === 'object' ? [`object ${uniqueLower}: ${className}`]
                        : typed ? [typed]
                        // Secuencia: sigue siendo una clase, dibujada con la figura de objeto (se cambia en Figura, solo en este diagrama).
                        : type === 'sequence' ? [`class ${uniqueLower} as ${quote(name, '"')} {`, "  @shape = 'object'", '}']
                        : [`object ${uniqueLower} as ${quote(name, '"')}`];
                  lines = insert(lines, type, declaration);
                  if (entry.code) files.set(entry.code.name, item);
                  if (java) inherited.push(java);
                  entered = true;
            }
            (entered ? added : skipped).push(file);
      }
      if (type === 'class' && added.length) {
            // Las clases que ya estaban en el diagrama también: su código dice de quién heredan o a quién guardan o usan
            // (en cualquiera de sus lenguajes: un archivo puede tener varias clases).
            const known = new Set(inherited.map(entry => entry.name));
            const declared = [...lines.join('\n').matchAll(/^\s*(?:abstract\s+)?(?:class|interface|enum|record)\s+([A-Za-z_$][\w$]*)/gm)].map(match => match[1]);
            const names = declared.filter(name => !known.has(name)).slice(0, 200);
            const found = names.length ? await findCodeTypes(names, near ?? items[0], languages) : new Map<string, { type: CodeType }>();
            for (const { type: java } of found.values()) if (!known.has(java.name)) { known.add(java.name); inherited.push(java); }
            // Las pistas de JavaScript (`cliente` → Cliente) y las bases que son interfaces se resuelven con todas las clases.
            lines = addRelations(lines, linkTypes(inherited, declared).filter(hasRelations).map(relationsOf));
      }
      return { code: lines.join(eol), added, skipped, folders, ignored, files };
}

/** Ya hay un elemento con ese nombre (como alias, etiqueta o clase). */
function exists(code: string, type: UmlDropType, className: string, id: string, name: string): boolean {
      const label = name.toLowerCase();
      const escapedLabel = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const keyword = type === 'class' ? '(?:abstract\\s+)?(?:class|interface|enum|record)' : type === 'component' ? 'component' : type === 'use-case' ? '(?:actor|usecase|object)'
            : '(?:actor|object|participant|boundary|control|entity|database|class|classifier|component|actorBusiness|entityBusiness|boundaryBusiness|controlBusiness|workerBusiness)';
      const byId = new RegExp(`^\\s*${keyword}\\s+(?:${className}|${id})\\b`, 'im');
      const byLabel = new RegExp(`^\\s*${keyword}\\s+\\w+(?:\\s*:\\s*\\w+)?\\s+as\\s+['"]${escapedLabel}['"]`, 'im');
      return byId.test(code) || byLabel.test(code);
}

/**
 * Secuencia y comunicación: después del último participante declarado (antes de los mensajes); si no
 * hay ninguno, al principio. Los demás, al final.
 */
function insert(lines: string[], type: UmlDropType, declaration: string[]): string[] {
      const next = [...lines];
      if (type === 'sequence' || type === 'communication') {
            let last = -1;
            // Un participante es una línea o un bloque { … }: se inserta después de su cierre.
            let depth = 0;
            next.forEach((line, index) => {
                  if (depth === 0 && /^(?:actor|object|participant|boundary|control|entity|database|collections|queue|component|class|abstract\s+class|interface|enum|record)\b/i.test(line)) last = index;
                  depth += (line.match(/\{/g) ?? []).length - (line.match(/\}/g) ?? []).length;
                  if (depth === 0 && last >= 0 && index > last && /^\s*\}/.test(line)) last = index;
            });
            next.splice(last + 1, 0, ...declaration);
            return next;
      }
      while (next.length && !next.at(-1)!.trim()) next.pop();
      return [...next, ...(next.length ? [''] : []), ...declaration, ''];
}

/** Identificador válido: `UsuarioService` (clases) o `usuarioService` (alias). */
function identifier(name: string, upper: boolean): string {
      const words = name.replace(/[^\p{L}\p{N}]+/gu, ' ').trim().split(/\s+/).filter(Boolean);
      // Alias en minúscula inicial; una sigla entera también (`API` → `api`, no `aPI`).
      const lower = (word: string) => word === word.toUpperCase() ? word.toLowerCase() : word.charAt(0).toLowerCase() + word.slice(1);
      let id = words.map((word, index) => index === 0 && !upper ? lower(word) : word.charAt(0).toUpperCase() + word.slice(1)).join('');
      id = id.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\W/g, '') || 'Elemento';
      return /^\d/.test(id) ? `${upper ? 'C' : 'n'}${id}` : id;
}

function usedIds(code: string): Set<string> {
      return new Set([...code.matchAll(/^\s*(?:abstract\s+)?(?:class|interface|enum|record|component|actor|object|participant|boundary|control|entity|database)\s+(\w+)/gim)].map(match => match[1]));
}

function unique(id: string, ids: Set<string>): string {
      let next = id;
      for (let count = 2; ids.has(next); count++) next = `${id}${count}`;
      ids.add(next);
      return next;
}

function quote(text: string, mark: "'" | '"'): string {
      return `${mark}${text.replace(new RegExp(mark, 'g'), '’')}${mark}`;
}

interface CodeRelations { name: string; extends: string[]; implements: string[]; fields: string[]; uses: string[]; multiplicity: Record<string, string> }

function hasRelations(java: { extends?: string[]; implements?: string[]; fields?: string[]; uses?: string[] }): boolean {
      return !!(java.extends?.length || java.implements?.length || java.fields?.length || java.uses?.length);
}

function relationsOf(java: { name: string; extends?: string[]; implements?: string[]; fields?: string[]; uses?: string[]; multiplicity?: Record<string, string> }): CodeRelations {
      return { name: java.name, extends: java.extends ?? [], implements: java.implements ?? [], fields: java.fields ?? [], uses: java.uses ?? [], multiplicity: java.multiplicity ?? {} };
}

const ASSOCIATION_KINDS = 'association|directedAssociation|composition|aggregation';
const ANY_KIND = `extension|generalization|implementation|realization|${ASSOCIATION_KINDS}|dependency`;

/**
 * Relaciones del código como relaciones del diagrama de clases, dentro del bloque de la clase. Solo hacia clases
 * que están en el diagrama: un tipo de fuera (String, Serializable, JpaRepository…) no se dibuja como una caja vacía.
 *
 * - `extends` → `@extension Base`; `implements` → `@implementation Pagable`.
 * - Un atributo de otra clase → `@directedAssociation Cliente`; si las dos se guardan, una sola `@association`.
 * - Una clase que solo usa dentro de sus métodos (parámetro, retorno, variable local, `new`, llamada estática) → `@dependency`.
 * - Multiplicidad en los extremos de una asociación, solo la que se deduce: la de destino, del tipo del atributo
 *   (`List<Item>` → `*`, `final Cliente` → `1`, `Cliente` → `0..1`); la de origen, solo si la otra clase también la guarda
 *   (si no, queda vacía). Va en `textFrom` / `textTo` (`@directedAssociation rel_01 = { to: "Item" textTo: "*" }`);
 *   se ve con "Ver multiplicidad". Una dependencia no lleva multiplicidad.
 *
 * La composición y la agregación no se deducen (el código no dice quién es dueño de la vida del objeto): el usuario
 * cambia la asociación después. Lo que ya está, no se repite (tampoco si el usuario ya la cambió a otro tipo).
 */
export function addRelations(lines: string[], items: readonly CodeRelations[]): string[] {
      let next = [...lines];
      // Se busca en `next` (no en `lines`): cada relación agregada corre las líneas de las clases que vienen después.
      const declared = (name: string) => next.findIndex(line => new RegExp(`^\\s*(?:abstract\\s+)?(?:class|interface|enum|record)\\s+${name}\\b`).test(line));
      const blockOf = (at: number): string[] => {
            const block: string[] = [];
            for (let i = at + 1, depth = 1; i < next.length && depth > 0; i++) {
                  const text = next[i].trim();
                  if (text.startsWith('}')) { depth--; continue; }
                  if (text.endsWith('{')) depth++;
                  block.push(text);
            }
            return block;
      };
      // Relación ya escrita de `from` a `to`, de alguno de los tipos dados: en una línea (`@extension Base`) o como
      // bloque con alias (`@directedAssociation rel_01 = {` … `to: "Item"` … `}`).
      const has = (from: string, to: string, kinds: string) => {
            const at = declared(from);
            if (at < 0) return false;
            const block = blockOf(at);
            return block.some((text, index) => {
                  if (new RegExp(`^@(?:${kinds})\\s+${to}\\b(?!\\s*=)`, 'i').test(text)) return true;
                  if (!new RegExp(`^@(?:${kinds})\\s+[A-Za-z_][\\w-]*\\s*=\\s*\\{`, 'i').test(text)) return false;
                  const target = block.slice(index + 1, index + 8).map(line => /^to\s*:\s*["']?([A-Za-z_$][\w$.]*)["']?/.exec(line)?.[1]).find(Boolean);
                  return target === to;
            });
      };
      // Alias nuevo para una relación con extremos (`rel_07`), sin repetir los del diagrama.
      const aliases = new Set([...next.join('\n').matchAll(/\b(rel_\d+)\b/g)].map(match => match[1]));
      const alias = () => { let n = aliases.size + 1; while (aliases.has(`rel_${String(n).padStart(2, '0')}`)) n++; const id = `rel_${String(n).padStart(2, '0')}`; aliases.add(id); return id; };
      const association = (kind: string, target: string, from: string | undefined, to: string | undefined): string[] => {
            if (!from && !to) return [`@${kind} ${target}`];
            return [`@${kind} ${alias()} = {`, `  to: ${JSON.stringify(target)}`, ...(from ? [`  textFrom: ${JSON.stringify(from)}`] : []), ...(to ? [`  textTo: ${JSON.stringify(to)}`] : []), '}'];
      };
      const byName = new Map(items.map(item => [item.name, item]));
      for (const item of items) {
            const at = declared(item.name);
            if (at < 0 || !next[at].trimEnd().endsWith('{')) continue;
            const indent = `${/^\s*/.exec(next[at])![0]}  `;
            const inDiagram = (target: string) => target !== item.name && declared(target) >= 0;
            const relations: string[] = [];
            for (const target of new Set(item.extends)) if (inDiagram(target) && !has(item.name, target, 'extension|generalization')) relations.push(`@extension ${target}`);
            for (const target of new Set(item.implements)) if (inDiagram(target) && !has(item.name, target, 'implementation|realization')) relations.push(`@implementation ${target}`);
            const stored = new Set(item.fields.filter(inDiagram));
            for (const target of stored) {
                  // Ya hay una asociación entre las dos (en cualquier sentido, o el usuario la cambió a composición…).
                  if (has(item.name, target, ASSOCIATION_KINDS) || has(target, item.name, ASSOCIATION_KINDS)) continue;
                  // Las dos se guardan: una sola asociación sin flecha (la escribe la primera que llega aquí).
                  const other = byName.get(target);
                  const both = other?.fields.includes(item.name);
                  // Extremo de origen (cuántas de esta por cada `target`): solo se sabe si `target` también la guarda.
                  relations.push(...association(both ? 'association' : 'directedAssociation', target, both ? other!.multiplicity[item.name] : undefined, item.multiplicity[target]));
            }
            const inherits = new Set([...item.extends, ...item.implements]);
            for (const target of new Set(item.uses)) {
                  if (!inDiagram(target) || stored.has(target) || inherits.has(target)) continue;
                  // La asociación es más fuerte: si ya hay cualquier relación hacia ella, no se agrega la dependencia.
                  if (has(item.name, target, ANY_KIND)) continue;
                  relations.push(`@dependency ${target}`);
            }
            if (relations.length) next = [...next.slice(0, at + 1), ...relations.map(text => `${indent}${text}`), ...next.slice(at + 1)];
      }
      return next;
}
