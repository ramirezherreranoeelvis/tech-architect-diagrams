import * as vscode from 'vscode';
import * as path from 'node:path';
import { NODE_SUFFIX, PROJECT_FOLDER, diagramElements, isNodeFile, projectOf, readCode, type TadProject } from './tad-project';

/**
 * Casos de uso generales del proyecto: los que se usan en más de un lugar dejan de ser de un diagrama y "suben" a
 * nodos sueltos `<id>.uml.tad` en `.tad/.use-cases/`. En Proyectos se ven en la carpeta "Casos de uso" del proyecto
 * (una abstracción: no se borra; sus casos sí). Un caso general se identifica por su id: es el mismo caso en todos los
 * diagramas de casos de uso que lo tienen, y en las secciones de Gantt vinculadas (`@usecase acceso`).
 */
export const USE_CASES_FOLDER = '.use-cases';

/**
 * Lo que sube a general, cada uno en su carpeta del proyecto: casos de uso, casos de uso de negocio
 * (`usecaseBusiness`), actores y actores de negocio (`actorBusiness`).
 */
export type GeneralKind = 'usecase' | 'usecaseBusiness' | 'actor' | 'actorBusiness';
export const GENERAL_KINDS: readonly { kind: GeneralKind; folder: string; title: string; one: string; icon: string }[] = [
      { kind: 'usecase', folder: USE_CASES_FOLDER, title: 'Casos de uso', one: 'caso de uso', icon: 'node-usecase' },
      { kind: 'usecaseBusiness', folder: '.business-use-cases', title: 'Casos de uso de negocio', one: 'caso de uso de negocio', icon: 'node-usecase-business' },
      { kind: 'actor', folder: '.actors', title: 'Actores', one: 'actor', icon: 'node-actor' },
      { kind: 'actorBusiness', folder: '.business-actors', title: 'Actores de negocio', one: 'actor de negocio', icon: 'node-actor-business' },
];
const GENERAL_FOLDERS = new Set(GENERAL_KINDS.map(item => item.folder));

/**
 * "Nodos" del proyecto: agrupa las cuatro carpetas de generales (casos de uso, de negocio, actores, de negocio). No se
 * ve por defecto: se muestra desde el menú ⋯ de Proyectos. Dentro, cada uno es solo un nodo (una instancia): no es
 * fuente de verdad ni tiene diagramas vinculados. No existe en el disco: es `.tad/.nodes`, solo para el árbol.
 */
export const NODES_GROUP = '.nodes';

/** El grupo "Nodos" de un proyecto (por su carpeta `.tad`). */
export const nodesGroup = (tad: vscode.Uri) => vscode.Uri.joinPath(tad, NODES_GROUP);

/** Si es el grupo "Nodos" de un proyecto. */
export function isNodesGroup(uri: vscode.Uri): boolean {
      const parts = uri.path.split('/');
      return !uri.fragment && parts.at(-1) === NODES_GROUP && parts.at(-2) === PROJECT_FOLDER;
}

/** Las clases de nodo que el usuario puede tener como fuente de verdad en sus carpetas (y vincularles diagramas). */
export const SOURCE_NODE_KEYWORDS: ReadonlySet<string> = new Set(GENERAL_KINDS.map(item => item.kind));

/**
 * Si es un caso de uso, de negocio, actor o actor de negocio que el usuario creó en una carpeta suya del proyecto: es la
 * fuente de verdad y se le vinculan diagramas. Los de "Nodos" (generales) no: son instancias.
 */
export async function isSourceNode(uri: vscode.Uri): Promise<boolean> {
      if (uri.fragment || !isNodeFile(uri) || isGeneralUseCase(uri) || !uri.path.includes(`/${PROJECT_FOLDER}/`)) return false;
      const code = await readCode(uri).then(read => read.code, () => '');
      return SOURCE_NODE_KEYWORDS.has(diagramElements(code)[0]?.keyword ?? '');
}

/** Un caso de uso o actor fuente de verdad del proyecto: su elemento y su nodo. */
export type SourceNode = UseCase & { uri: vscode.Uri };

/** Los casos de uso y actores fuente de verdad del proyecto de `near` (los de las carpetas del usuario, no los de "Nodos"). */
export async function sourceNodes(near: vscode.Uri): Promise<SourceNode[]> {
      const project = await projectOf(near);
      if (!project) return [];
      const files = await vscode.workspace.findFiles(new vscode.RelativePattern(project.tad, `**/*${NODE_SUFFIX}`), null, 5000);
      const found = await Promise.all(files.map(async uri => {
            if (isGeneralUseCase(uri)) return undefined;
            const useCase = (await readCode(uri)).code.split(/\r?\n/).filter(line => line.trim()).slice(0, 1).map(useCaseOfLine)[0];
            return useCase ? { ...useCase, uri } : undefined;
      }));
      return found.filter((item): item is SourceNode => !!item);
}

/** La fuente de verdad del caso de uso o actor `id` (el mismo id, y la misma clase si se da), si la tiene. */
export async function sourceNodeOf(useCase: Pick<UseCase, 'id' | 'kind'>, near: vscode.Uri): Promise<SourceNode | undefined> {
      const same = (kind?: GeneralKind) => (kind ?? 'usecase') === (useCase.kind ?? 'usecase');
      return (await sourceNodes(near)).find(item => item.id === useCase.id && same(item.kind));
}

/** `Pagar con tarjeta` → `pagarConTarjeta`: el id de un caso de uso o actor nuevo, por su nombre. */
export function useCaseIdFor(label: string): string {
      const words = label.normalize('NFD').replace(/[\u0300-\u036f]/g, '').split(/[^A-Za-z0-9]+/).filter(Boolean);
      const id = words.map((word, index) => index ? word.charAt(0).toUpperCase() + word.slice(1) : word === word.toUpperCase() ? word.toLowerCase() : word.charAt(0).toLowerCase() + word.slice(1)).join('');
      return /^[A-Za-z]/.test(id) ? id : `caso${id}`;
}

/** `kind` falta en los casos de uso (los de siempre). */
export interface UseCase { id: string; label: string; kind?: GeneralKind }

/** Si es un caso de uso (de negocio o no), no un actor. */
export const isUseCaseKind = (kind?: GeneralKind) => !kind || kind === 'usecase' || kind === 'usecaseBusiness';

/** La carpeta (de disco) de los generales de esa clase en un proyecto (por defecto, los casos de uso). */
export function useCasesFolder(project: TadProject, kind: GeneralKind = 'usecase'): vscode.Uri {
      return vscode.Uri.joinPath(project.tad, GENERAL_KINDS.find(item => item.kind === kind)!.folder);
}

/** Si es una carpeta de generales de un proyecto ("Casos de uso", "Actores"…). */
export function isUseCasesFolder(uri: vscode.Uri): boolean {
      const parts = uri.path.split('/');
      return GENERAL_FOLDERS.has(parts.at(-1) ?? '') && parts.at(-2) === PROJECT_FOLDER;
}

/** De qué clase son los generales de esa carpeta. */
export function generalFolderKind(uri: vscode.Uri): (typeof GENERAL_KINDS)[number] | undefined {
      return isUseCasesFolder(uri) ? GENERAL_KINDS.find(item => item.folder === uri.path.split('/').at(-1)) : undefined;
}

/** Si es un caso de uso general (`.tad/.use-cases/<id>.uml.tad`). */
export function isGeneralUseCase(uri: vscode.Uri): boolean {
      return isNodeFile(uri) && isUseCasesFolder(uri.with({ path: path.posix.dirname(uri.path) }));
}

/** El id de un caso general por su archivo (`acceso.uml.tad` → acceso). */
export function generalUseCaseId(uri: vscode.Uri): string | undefined {
      return isGeneralUseCase(uri) ? path.posix.basename(uri.path).slice(0, -NODE_SUFFIX.length) : undefined;
}

/** Un caso de uso o un actor de una línea (`usecase acceso as 'Gestionar acceso'`, `actorBusiness cliente`…), si lo es. */
export function useCaseOfLine(text: string): UseCase | undefined {
      const match = /^\s*(usecaseBusiness|usecase|use-case|caso|actorBusiness|actor)\s+([A-Za-z_$][\w$]*)(?:\s+as\s+(['"])(.*?)\3)?/i.exec(text);
      if (!match) return undefined;
      const word = match[1].toLowerCase();
      const kind: GeneralKind | undefined = word === 'usecasebusiness' ? 'usecaseBusiness' : word === 'actorbusiness' ? 'actorBusiness' : word === 'actor' ? 'actor' : undefined;
      return { id: match[2], label: match[4] || match[2], ...(kind ? { kind } : {}) };
}

/** El archivo del caso general `id` del proyecto de `near`, si existe. */
export async function generalUseCase(id: string, near: vscode.Uri): Promise<vscode.Uri | undefined> {
      const project = await projectOf(near);
      if (!project) return undefined;
      for (const { kind } of GENERAL_KINDS) {
            const uri = vscode.Uri.joinPath(useCasesFolder(project, kind), `${id}${NODE_SUFFIX}`);
            if (await vscode.workspace.fs.stat(uri).then(() => true, () => false)) return uri;
      }
      return undefined;
}

/** El código de un caso general. */
export function useCaseNodeText(useCase: UseCase): string {
      return `${JSON.stringify({ type: 'use-case', code: `${useCase.kind ?? 'usecase'} ${useCase.id} as '${useCase.label.replace(/'/g, "\\'")}'\n` }, null, 2)}\n`;
}

/** Sube un caso de uso a general (si no lo era): crea su nodo en el proyecto de `near`. */
export async function promoteUseCase(useCase: UseCase, near: vscode.Uri): Promise<vscode.Uri | undefined> {
      const project = await projectOf(near);
      if (!project) return undefined;
      const folder = useCasesFolder(project, useCase.kind ?? 'usecase');
      const uri = vscode.Uri.joinPath(folder, `${useCase.id}${NODE_SUFFIX}`);
      if (await vscode.workspace.fs.stat(uri).then(() => true, () => false)) return uri;
      await vscode.workspace.fs.createDirectory(folder);
      await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(useCaseNodeText(useCase)));
      return uri;
}

/** Los casos de uso de un elemento del árbol (`#element:i`, un caso suelto o un sistema con los suyos; `#part:i:j`). */
export function useCasesInElement(code: string, fragment: string): UseCase[] {
      const [kind, first, second] = fragment.split(':');
      const element = diagramElements(code)[Number(first)];
      if (!element) return [];
      const lines = code.replace(/\r\n/g, '\n').split('\n');
      const texts = kind === 'part' ? [element.parts[Number(second)]?.text ?? ''] : [lines[element.line] ?? '', ...element.parts.map(part => part.text)];
      return texts.map(useCaseOfLine).filter((item): item is UseCase => !!item);
}

/** Lo que traen un caso general (su nodo) o un elemento de un diagrama de casos de uso arrastrados desde Proyectos. */
export async function useCasesOfItem(uri: vscode.Uri): Promise<UseCase[]> {
      const file = uri.with({ fragment: '' });
      const isUseCaseDiagram = /\.use-case\.tad$/i.test(file.path);
      // Un nodo: uno general o una fuente de verdad (el caso o actor de una carpeta del usuario).
      const isNode = isGeneralUseCase(file) || await isSourceNode(file);
      if (!isNode && !(isUseCaseDiagram && uri.fragment)) return [];
      const open = vscode.workspace.textDocuments.find(document => document.uri.toString() === file.toString());
      const text = open?.getText() ?? new TextDecoder().decode(await vscode.workspace.fs.readFile(file));
      let code: unknown;
      try { code = (JSON.parse(text) as Record<string, unknown>)['code']; } catch { return []; }
      if (typeof code !== 'string') return [];
      if (isNode) return code.split(/\r?\n/).map(useCaseOfLine).filter((item): item is UseCase => !!item).slice(0, 1);
      return useCasesInElement(code, uri.fragment);
}

/** El código de un diagrama de casos de uso con el nombre del caso `id` cambiado (igual si no lo tiene). */
export function setUseCaseLabel(code: string, id: string, label: string): string {
      const escaped = id.replace(/[$]/g, '\\$&');
      return code.replace(new RegExp(`^(\\s*(?:usecaseBusiness|usecase|use-case|caso|actorBusiness|actor)\\s+${escaped})(?:\\s+as\\s+(['"]).*?\\2)?(?=\\s|$)`, 'gmi'), (_all, head: string) => `${head} as '${label.replace(/'/g, "\\'")}'`);
}

/** El código de un diagrama de casos de uso sin el caso `id`: su línea, sus asociaciones (`@association x.id`) y relaciones. */
export function removeUseCaseFromCode(code: string, id: string): string {
      const eol = code.includes('\r\n') ? '\r\n' : '\n';
      const escaped = id.replace(/[$]/g, '\\$&');
      const own = new RegExp(`^\\s*(?:usecaseBusiness|usecase|use-case|caso|actorBusiness|actor)\\s+${escaped}(?![\\w$])`, 'i');
      const reference = new RegExp(`^\\s*@[A-Za-z]+\\s+(?:\\S+\\.)?${escaped}(?![\\w$])`);
      const word = new RegExp(`(?<![\\w$.])${escaped}(?![\\w$])`);
      const lines = code.replace(/\r\n/g, '\n').split('\n');
      const kept: string[] = [];
      for (let index = 0; index < lines.length; index++) {
            const line = lines[index];
            if (own.test(line)) {
                  // Con cuerpo: hasta su llave de cierre.
                  let depth = (line.match(/\{/g) ?? []).length - (line.match(/\}/g) ?? []).length;
                  while (depth > 0 && index + 1 < lines.length) { index++; depth += (lines[index].match(/\{/g) ?? []).length - (lines[index].match(/\}/g) ?? []).length; }
                  continue;
            }
            if (reference.test(line)) continue;
            const head = line.split(':')[0];
            if (/(?:--|\.\.|->|<-)/.test(head) && word.test(head)) continue;
            kept.push(line);
      }
      return kept.join('\n').replace(/\n{3,}/g, '\n\n').split('\n').join(eol);
}

/** Los generales del proyecto de `near` (con `kind`, solo los de esa clase). */
export async function generalUseCases(near: vscode.Uri, kind?: GeneralKind): Promise<(UseCase & { uri: vscode.Uri })[]> {
      const project = await projectOf(near);
      if (!project) return [];
      const result: (UseCase & { uri: vscode.Uri })[] = [];
      for (const item of kind ? [kind] : GENERAL_KINDS.map(entry => entry.kind)) {
            const folder = useCasesFolder(project, item);
            const entries = await vscode.workspace.fs.readDirectory(folder).then(value => value, () => [] as [string, vscode.FileType][]);
            for (const [name] of entries) {
                  const uri = vscode.Uri.joinPath(folder, name);
                  if (!isNodeFile(uri)) continue;
                  const found = (await useCasesOfItem(uri).catch(() => []))[0];
                  if (found) result.push({ ...found, uri });
            }
      }
      return result;
}

/**
 * El código de un diagrama de casos de uso con el id `from` cambiado a `to` solo donde es un id (su declaración, sus
 * asociaciones `@association x.from` y las relaciones), nunca dentro de un texto.
 */
export function renameUseCaseId(code: string, from: string, to: string): string {
      const id = from.replace(/[$]/g, '\\$&');
      return code
            .replace(new RegExp(`^(\\s*(?:usecaseBusiness|usecase|use-case|caso|actorBusiness|actor)\\s+)${id}(?![\\w$])`, 'gmi'), `$1${to}`)
            .replace(new RegExp(`(@[A-Za-z]+\\s+(?:[^\\s.]+\\.)?)${id}(?![\\w$])`, 'g'), `$1${to}`)
            .split(/(\r?\n)/).map(line => {
                  const head = line.split(':')[0];
                  if (!/(?:--|\.\.|->|<-)/.test(head) || /['"]/.test(head)) return line;
                  return head.replace(new RegExp(`(?<![\\w$.])${id}(?![\\w$])`, 'g'), to) + line.slice(head.length);
            }).join('');
}

/** Una relación de un caso de uso en un diagrama: su tipo, el otro extremo (su nombre) y si sale del caso. */
export interface UseCaseRelation { kind: string; other: string; outgoing: boolean }

const RELATION_NAMES: Record<string, string> = {
      association: 'asociación', include: '«include»', extend: '«extend»', generalization: 'generalización',
      '-': 'asociación', '..include>': '«include»', '..extend>': '«extend»', '--|>': 'generalización',
};

/**
 * Las relaciones del caso `id` en el código de un diagrama de casos de uso: `@include pagar` dentro de un elemento
 * (o `a ..include> b`). Los extremos se comparan por su último tramo (`sistema.caso` → `caso`).
 */
export function useCaseRelations(code: string, id: string): UseCaseRelation[] {
      const last = (value: string) => value.split('.').pop() ?? value;
      const labels = new Map<string, string>();
      const found: { from: string; to: string; kind: string }[] = [];
      const stack: (string | undefined)[] = [];
      for (const line of code.replace(/\r\n/g, '\n').split('\n')) {
            const text = line.replace(/\/\/.*$/, '').trim();
            if (!text) continue;
            const relation = /^@(\w+)\s+([\w$.]+)/.exec(text);
            if (relation) {
                  const owner = [...stack].reverse().find(item => item);
                  if (owner) found.push({ from: owner, to: last(relation[2]), kind: relation[1] });
                  continue;
            }
            const arrow = /^([\w$.]+)\s*(\.\.include>|\.\.extend>|--\|>|-)\s*([\w$.]+)/.exec(text);
            if (arrow && !/^\w+\s+[\w$]+\s+as\b/.test(text)) { found.push({ from: last(arrow[1]), to: last(arrow[3]), kind: arrow[2] }); continue; }
            const declaration = /^([A-Za-z][\w-]*)\s+([A-Za-z_$][\w$]*)(?:\s+as\s+(['"])(.*?)\3)?/.exec(text);
            if (declaration) labels.set(declaration[2], declaration[4] || declaration[2]);
            if (text.endsWith('{')) stack.push(declaration?.[2]);
            if (text.startsWith('}')) stack.pop();
      }
      return found.filter(item => item.from === id || item.to === id).map(item => ({
            kind: RELATION_NAMES[item.kind] ?? item.kind,
            other: labels.get(item.from === id ? item.to : item.from) ?? (item.from === id ? item.to : item.from),
            outgoing: item.from === id,
      }));
}
