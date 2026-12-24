import * as vscode from 'vscode';
import * as path from 'node:path';
import { rewrite } from './class-file-sync';
import { parseObject } from './diagram-editor';
import { GENERAL_KINDS, isGeneralUseCase, isSourceNode, sourceNodes } from './use-cases';
import { PROJECT_FOLDER, childDiagramsFolder, projectOf } from './tad-project';

/**
 * Lo que tiene cada caso de uso o actor fuente de verdad en Proyectos (el caso, como carpeta): carpetas ficticias y
 * diagramas, ordenados como quiera el usuario. El orden vive en el nodo del caso (`"contents"`), con las rutas de los
 * diagramas relativas a la carpeta del proyecto. Un diagrama creado ahí es del caso (fuente de verdad); uno arrastrado
 * o pegado es una instancia del suyo (ver diagram-instances.ts). Los dos viven en su carpeta `<id>.uml.diagrams`.
 *
 * ```json
 * "contents": [
 *   { "folder": "Inicio de sesión", "items": [ { "diagram": ".tad/src/login.sequence.tad" } ] },
 *   { "diagram": ".tad/flujo.flow.tad" }
 * ]
 * ```
 */
export type ContentItem = { folder: string; items: ContentItem[] } | { diagram: string };

/** Una entrada del árbol dentro de un caso: carpeta (`ucf:` + ruta de carpetas) o vínculo (`ucl:` + ruta + `|` + diagrama). */
export interface ContentEntry { node: vscode.Uri; folders: string[]; diagram?: string }

const encode = (folders: readonly string[]) => folders.map(encodeURIComponent).join('/');
const decode = (text: string) => text ? text.split('/').map(decodeURIComponent) : [];

export function entryUri(entry: ContentEntry): vscode.Uri {
      return entry.node.with({ fragment: entry.diagram !== undefined ? `ucl:${encode(entry.folders)}|${entry.diagram}` : `ucf:${encode(entry.folders)}` });
}

export function entryOf(uri: vscode.Uri): ContentEntry | undefined {
      const match = /^uc([fl]):(.*)$/s.exec(uri.fragment);
      if (!match) return undefined;
      const node = uri.with({ fragment: '' });
      if (match[1] === 'f') return { node, folders: decode(match[2]) };
      const bar = match[2].indexOf('|');
      return { node, folders: decode(match[2].slice(0, bar)), diagram: match[2].slice(bar + 1) };
}

export const isFolderItem = (item: ContentItem): item is { folder: string; items: ContentItem[] } => 'folder' in item;

/** Las entradas de la carpeta `folders` (vacía: la raíz del caso), o undefined si no existe. */
export function itemsAt(contents: ContentItem[], folders: readonly string[]): ContentItem[] | undefined {
      let items = contents;
      for (const name of folders) {
            const next = items.find(item => isFolderItem(item) && item.folder === name);
            if (!next || !isFolderItem(next)) return undefined;
            items = next.items;
      }
      return items;
}

const clone = (contents: readonly ContentItem[]): ContentItem[] => JSON.parse(JSON.stringify(contents)) as ContentItem[];

/** Carpetas primero, luego diagramas; cada grupo por nombre. */
function sorted(items: ContentItem[]): ContentItem[] {
      const name = (item: ContentItem) => isFolderItem(item) ? item.folder : path.posix.basename(item.diagram);
      return items.sort((a, b) => Number(isFolderItem(b)) - Number(isFolderItem(a)) || name(a).localeCompare(name(b), undefined, { numeric: true, sensitivity: 'base' }));
}

/** Con el diagrama vinculado en `folders` (si no estaba ya ahí). */
export function withLink(contents: readonly ContentItem[], folders: readonly string[], diagram: string): ContentItem[] {
      const next = clone(contents);
      const items = itemsAt(next, folders);
      if (!items || items.some(item => !isFolderItem(item) && item.diagram === diagram)) return next;
      items.push({ diagram });
      sorted(items);
      return next;
}

/** Con una carpeta nueva `name` en `folders` (si no hay otra igual). */
export function withFolder(contents: readonly ContentItem[], folders: readonly string[], name: string): ContentItem[] {
      const next = clone(contents);
      const items = itemsAt(next, folders);
      if (!items || items.some(item => isFolderItem(item) && item.folder === name)) return next;
      items.push({ folder: name, items: [] });
      sorted(items);
      return next;
}

/** Sin la entrada (carpeta con todo lo suyo, o vínculo). */
export function without(contents: readonly ContentItem[], entry: Omit<ContentEntry, 'node'>): ContentItem[] {
      const next = clone(contents);
      const folders = entry.diagram !== undefined ? entry.folders : entry.folders.slice(0, -1);
      const items = itemsAt(next, folders);
      if (!items) return next;
      const index = items.findIndex(item => entry.diagram !== undefined ? !isFolderItem(item) && item.diagram === entry.diagram : isFolderItem(item) && item.folder === entry.folders.at(-1));
      if (index >= 0) items.splice(index, 1);
      return next;
}

/** La entrada (carpeta o vínculo) en otra carpeta `to`; una carpeta no entra en sí misma. */
export function moved(contents: readonly ContentItem[], entry: Omit<ContentEntry, 'node'>, to: readonly string[]): ContentItem[] {
      if (entry.diagram === undefined && to.length >= entry.folders.length && entry.folders.every((name, index) => to[index] === name)) return clone(contents);
      const from = entry.diagram !== undefined ? entry.folders : entry.folders.slice(0, -1);
      const source = itemsAt(clone(contents), from);
      const item = source?.find(candidate => entry.diagram !== undefined ? !isFolderItem(candidate) && candidate.diagram === entry.diagram : isFolderItem(candidate) && candidate.folder === entry.folders.at(-1));
      if (!item) return clone(contents);
      const next = without(contents, entry);
      const target = itemsAt(next, to);
      if (!target || target.some(other => isFolderItem(item) ? isFolderItem(other) && other.folder === item.folder : !isFolderItem(other) && other.diagram === item.diagram)) return clone(contents);
      target.push(item);
      sorted(target);
      return next;
}

/** Con la carpeta `entry` renombrada a `name`. */
export function renamedFolder(contents: readonly ContentItem[], entry: Omit<ContentEntry, 'node'>, name: string): ContentItem[] {
      const next = clone(contents);
      const items = itemsAt(next, entry.folders.slice(0, -1));
      const folder = items?.find(item => isFolderItem(item) && item.folder === entry.folders.at(-1));
      if (!items || !folder || !isFolderItem(folder) || items.some(item => isFolderItem(item) && item.folder === name)) return next;
      folder.folder = name;
      sorted(items);
      return next;
}

/** Con los vínculos a diagramas renombrados (o movidos) de `from` a `to` (también dentro de una carpeta movida). */
export function relinked(contents: readonly ContentItem[], from: string, to: string): ContentItem[] {
      const walk = (items: ContentItem[]): ContentItem[] => items.map(item => isFolderItem(item) ? { ...item, items: walk(item.items) }
            : item.diagram === from ? { diagram: to } : item.diagram.startsWith(`${from}/`) ? { diagram: to + item.diagram.slice(from.length) } : item);
      return walk(clone(contents));
}

/** El contenido de un caso general (de su archivo, o del documento abierto). */
export async function readContents(node: vscode.Uri): Promise<ContentItem[]> {
      const open = vscode.workspace.textDocuments.find(document => document.uri.toString() === node.toString());
      const text = open?.getText() ?? new TextDecoder().decode(await vscode.workspace.fs.readFile(node).then(value => value, () => new Uint8Array()));
      const contents = parseObject(text)?.['contents'];
      return Array.isArray(contents) ? contents as ContentItem[] : [];
}

/** Cambia el contenido de un caso general (con deshacer si está abierto). */
export async function editContents(node: vscode.Uri, change: (contents: ContentItem[]) => ContentItem[]): Promise<boolean> {
      return rewrite(node, json => {
            const before = Array.isArray(json['contents']) ? json['contents'] as ContentItem[] : [];
            const after = change(before);
            if (JSON.stringify(after) === JSON.stringify(before)) return undefined;
            const { contents: _old, ...rest } = json;
            return after.length ? { ...rest, contents: after } : rest;
      });
}

/** La ruta de un diagrama como se guarda en el vínculo (relativa a la carpeta del proyecto del caso). */
export async function linkPath(node: vscode.Uri, diagram: vscode.Uri): Promise<string | undefined> {
      const project = await projectOf(node);
      if (!project) return undefined;
      // En Windows la letra de la unidad puede venir en mayúscula o minúscula (`/D:/` y `/d:/`).
      const drive = (value: string) => value.replace(/^\/([A-Za-z]):/, (_all, letter: string) => `/${letter.toLowerCase()}:`);
      const relative = path.posix.relative(drive(project.root.path), drive(diagram.path));
      return relative && !relative.startsWith('..') ? relative : undefined;
}

/** El diagrama de un vínculo. */
export async function linkedDiagram(node: vscode.Uri, diagram: string): Promise<vscode.Uri | undefined> {
      const project = await projectOf(node);
      return project ? vscode.Uri.joinPath(project.root, ...diagram.split('/')) : undefined;
}

/** Renombrar o mover un diagrama (o una carpeta con diagramas) en el explorador: los vínculos de los casos lo siguen. */
export function registerUseCaseContents(refresh: () => void): vscode.Disposable {
      return vscode.workspace.onDidRenameFiles(async event => {
            let changed = false;
            for (const { oldUri, newUri } of event.files) {
                  for (const source of await sourceNodes(newUri)) {
                        const from = await linkPath(source.uri, oldUri), to = await linkPath(source.uri, newUri);
                        if (from && to && await editContents(source.uri, contents => relinked(contents, from, to)).catch(() => false)) changed = true;
                  }
            }
            if (changed) refresh();
      });
}

/**
 * El caso (su nodo) y la carpeta de una entrada del árbol: el caso, su contenido, una carpeta o un vínculo. Solo los
 * casos de uso y actores que el usuario tiene en sus carpetas (fuentes de verdad); los de "Nodos" no tienen contenido.
 */
export async function useCaseHostOf(uri: vscode.Uri): Promise<{ node: vscode.Uri; folders: string[] } | undefined> {
      const node = uri.with({ fragment: '' });
      if (!await isSourceNode(node)) return undefined;
      if (!uri.fragment || /^uc[nd]:/.test(uri.fragment)) return { node, folders: [] };
      const entry = entryOf(uri);
      return entry && { node, folders: entry.folders };
}

/** La carpeta de antes (`<id>/`, junto al nodo); los generales siguen usándola. Lo que ya hay ahí sigue siendo del caso. */
export const plainFolder = (node: vscode.Uri): vscode.Uri => vscode.Uri.joinPath(node, '..', path.posix.basename(node.path).replace(/\.uml\.tad$/i, ''));

/**
 * La carpeta (de disco) donde viven los diagramas de un caso: `<id>.uml.diagrams`, junto a su nodo, como los diagramas de
 * dentro de otro diagrama (no se ve en Proyectos y sigue al nodo al moverlo o renombrarlo).
 */
export function ownedFolder(node: vscode.Uri): vscode.Uri {
      return isGeneralUseCase(node) ? plainFolder(node) : childDiagramsFolder(node);
}

/** Si el diagrama vive en el caso: en su carpeta (o en la de antes), o en las carpetas ocultas de "Nodos", que solo se ven desde él. */
export async function ownsLink(node: vscode.Uri, diagram: string): Promise<boolean> {
      if (GENERAL_KINDS.some(kind => `/${diagram}`.includes(`/${PROJECT_FOLDER}/${kind.folder}/`))) return true;
      for (const folder of [ownedFolder(node), plainFolder(node)]) {
            const own = await linkPath(node, folder);
            if (own && diagram.startsWith(`${own}/`)) return true;
      }
      return false;
}

/** Los diagramas de un caso (sus rutas), estén en la carpeta que estén. */
export function linksIn(contents: readonly ContentItem[]): string[] {
      return contents.flatMap(item => isFolderItem(item) ? linksIn(item.items) : [item.diagram]);
}

/** La carpeta (ficticia) del caso donde está el diagrama `link`, o undefined si no lo tiene. */
function foldersOf(contents: readonly ContentItem[], link: string, at: string[] = []): string[] | undefined {
      if (contents.some(item => !isFolderItem(item) && item.diagram === link)) return at;
      for (const item of contents) {
            const found = isFolderItem(item) ? foldersOf(item.items, link, [...at, item.folder]) : undefined;
            if (found) return found;
      }
      return undefined;
}

/** El lugar en Proyectos de un diagrama que vive en un caso de uso o actor (dentro de él), si es de alguno. */
export async function placeInCase(diagram: vscode.Uri): Promise<vscode.Uri | undefined> {
      const folder = path.posix.dirname(diagram.path);
      const hidden = GENERAL_KINDS.some(kind => folder.includes(`/${PROJECT_FOLDER}/${kind.folder}/`));
      const nodes = hidden ? (await sourceNodes(diagram)).map(item => item.uri)
            : [diagram.with({ path: `${folder.replace(/\.uml\.diagrams$/i, '')}.uml.tad`, fragment: '' })];
      for (const node of nodes) {
            if (!await isSourceNode(node)) continue;
            const link = await linkPath(node, diagram);
            const folders = link && foldersOf(await readContents(node), link);
            if (link && folders) return entryUri({ node, folders, diagram: link });
      }
      return undefined;
}

/** Los diagramas de una entrada (un vínculo, o todos los de una carpeta) que viven en el caso. */
export async function ownedIn(node: vscode.Uri, contents: readonly ContentItem[], entry: Omit<ContentEntry, 'node'>): Promise<string[]> {
      const links: string[] = [];
      const walk = (items: readonly ContentItem[]) => items.forEach(item => isFolderItem(item) ? walk(item.items) : links.push(item.diagram));
      if (entry.diagram !== undefined) links.push(entry.diagram);
      else walk(itemsAt([...contents], entry.folders) ?? []);
      const owned: string[] = [];
      for (const link of links) if (await ownsLink(node, link)) owned.push(link);
      return owned;
}
