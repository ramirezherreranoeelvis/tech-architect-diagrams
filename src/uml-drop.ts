import * as vscode from 'vscode';
import { projectTypeOf } from './type-links';
import * as path from 'node:path';
import { readJavaType } from './java-members';
import { readsMembers } from './source-config';
import { diagramElements, isNodeFile, readCode } from './tad-project';

/**
 * Archivos soltados (desde Proyectos o el explorador) sobre un diagrama UML: cada uno entra como un
 * elemento con el nombre del archivo sin extensión (`UsuarioService.java` → `UsuarioService`).
 *
 * - Clases: `class UsuarioService { }`. De un .java se leen el tipo (clase, abstracta, interfaz, enum o
 *   record), sus atributos y sus métodos (ver java-members.ts).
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
}

export async function addToUmlCode(code: string, type: UmlDropType, items: readonly vscode.Uri[], near?: vscode.Uri): Promise<UmlAddResult> {
      const eol = code.includes('\r\n') ? '\r\n' : '\n';
      let lines = code.replace(/\r\n/g, '\n').split('\n');
      const added: string[] = [];
      const skipped: string[] = [];
      const folders: string[] = [];
      const ignored: string[] = [];
      // Herencia leída del código (`extends` / `implements`): se agrega al final, cuando ya están todas las clases soltadas.
      const inherited: { name: string; extends: string[]; implements: string[] }[] = [];
      for (const item of items) {
            const file = path.posix.basename(item.path);
            const stat = await vscode.workspace.fs.stat(item).then(value => value, () => undefined);
            if (!stat || !file) continue;
            if (stat.type & vscode.FileType.Directory) { folders.push(file); continue; }
            const node = isNodeFile(item) ? await readCode(item) : undefined;
            const element = node && diagramElements(node.code)[0];
            if (node && element && node.type === type) {
                  const text = lines.join('\n');
                  if (exists(text, type, element.id, element.id, element.label ?? element.id)) { skipped.push(file); continue; }
                  lines = insert(lines, type, node.code.replace(/\r\n/g, '\n').replace(/\s+$/, '').split('\n'));
                  added.push(file);
                  continue;
            }
            // Casos de uso: nodos y archivos de código (una clase entra como objeto de esa clase); lo demás no entra.
            if (type === 'use-case' && !element && !CODE_FILE.test(file)) { ignored.push(file); continue; }
            const name = element ? element.label ?? element.id : file.replace(/\.[^.]+$/, '') || file;
            const text = lines.join('\n');
            const className = identifier(name, true);
            const id = identifier(name, false);
            if (exists(text, type, className, id, name)) { skipped.push(file); continue; }
            const ids = usedIds(text);
            const uniqueLower = unique(id, ids);
            // Se leen sus tipos y miembros si su techarchitect.properties lo dice (o no hay ninguno; ver source-config.ts).
            const java = type === 'class' && /\.java$/i.test(file) && await readsMembers(item) ? await readJava(item) : undefined;
            // Secuencia y comunicación: el tipo que la clase ya tiene en el proyecto (actor, boundary…), si se usó en otro diagrama.
            const known = (type === 'sequence' || type === 'communication') && near ? await projectTypeOf(name, near).catch(() => undefined) : undefined;
            const typed = known && known !== 'class' ? `${known} ${uniqueLower} as ${quote(name, '"')}` : undefined;
            if (java && java.name !== className && exists(text, type, java.name, id, java.name)) { skipped.push(file); continue; }
            const declaration = java ? [`${java.kind === 'abstract' ? 'abstract class' : java.kind} ${unique(java.name, ids)} {`, ...java.members.map(member => `  ${member}`), '}']
                  : type === 'class' ? [`class ${unique(className, ids)} {`, '}']
                  : type === 'component' ? [`component ${uniqueLower} as ${quote(name, "'")}`]
                  // Casos de uso: una clase entra como objeto suyo (no como actor: así no cambia su tipo en los demás diagramas).
                  : type === 'use-case' ? [`object ${uniqueLower}: ${className}`]
                  : type === 'object' ? [`object ${uniqueLower}: ${className}`]
                  : typed ? [typed]
                  // Secuencia: sigue siendo una clase, dibujada con la figura de objeto (se cambia en Figura, solo en este diagrama).
                  : type === 'sequence' ? [`class ${uniqueLower} as ${quote(name, '"')} {`, "  @shape = 'object'", '}']
                  : [`object ${uniqueLower} as ${quote(name, '"')}`];
            lines = insert(lines, type, declaration);
            if (java && (java.extends?.length || java.implements?.length)) inherited.push({ name: java.name, extends: java.extends ?? [], implements: java.implements ?? [] });
            added.push(file);
      }
      if (type === 'class' && added.length) {
            // Las clases que ya estaban en el diagrama también: su archivo .java dice de quién heredan (p. ej. de la que se acaba de soltar).
            const known = new Set(inherited.map(entry => entry.name));
            const names = [...lines.join('\n').matchAll(/^\s*(?:abstract\s+)?(?:class|interface|enum|record)\s+([A-Za-z_$][\w$]*)/gm)].map(match => match[1]).filter(name => !known.has(name)).slice(0, 200);
            const found = names.length ? await vscode.workspace.findFiles(`**/{${names.map(name => `${name}.java`).join(',')}}`, '**/{node_modules,target,build,out,dist,.git,.tad}/**', 500) : [];
            for (const uri of found) {
                  const java = await readJava(uri);
                  if (!java || known.has(java.name) || !names.includes(java.name) || !(java.extends?.length || java.implements?.length)) continue;
                  known.add(java.name);
                  inherited.push({ name: java.name, extends: java.extends ?? [], implements: java.implements ?? [] });
            }
            lines = addInheritance(lines, inherited);
      }
      return { code: lines.join(eol), added, skipped, folders, ignored };
}

async function readJava(item: vscode.Uri) {
      try { return readJavaType(new TextDecoder().decode(await vscode.workspace.fs.readFile(item))); }
      catch { return undefined; }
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

/**
 * `extends` / `implements` del código como relaciones del diagrama de clases (`@extension Base`, `@implementation
 * Pagable`), dentro del bloque de la clase. Solo hacia clases que están en el diagrama: un tipo de fuera (Serializable,
 * JpaRepository…) no se dibuja como una caja vacía. Las que ya están, no se repiten.
 */
export function addInheritance(lines: string[], inherited: readonly { name: string; extends: string[]; implements: string[] }[]): string[] {
      let next = [...lines];
      // Se busca en `next` (no en `lines`): cada relación agregada corre las líneas de las clases que vienen después.
      const declared = (name: string) => next.findIndex(line => new RegExp(`^\\s*(?:abstract\\s+)?(?:class|interface|enum|record)\\s+${name}\\b`).test(line));
      for (const item of inherited) {
            const at = declared(item.name);
            if (at < 0 || !next[at].trimEnd().endsWith('{')) continue;
            const indent = `${/^\s*/.exec(next[at])![0]}  `;
            const block: string[] = [];
            for (let i = at + 1, depth = 1; i < next.length && depth > 0; i++) {
                  const text = next[i].trim();
                  if (text.startsWith('}')) { depth--; continue; }
                  if (text.endsWith('{')) depth++;
                  block.push(text);
            }
            const relations = [...item.extends.map(target => ['extension', target]), ...item.implements.map(target => ['implementation', target])]
                  .filter(([kind, target]) => target !== item.name && declared(target) >= 0 && !block.some(text => new RegExp(`^@(?:${kind === 'extension' ? 'extension|generalization' : 'implementation|realization'})\\s+${target}\\b`).test(text)))
                  .map(([kind, target]) => `${indent}@${kind} ${target}`);
            if (relations.length) next = [...next.slice(0, at + 1), ...relations, ...next.slice(at + 1)];
      }
      return next;
}
