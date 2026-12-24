import * as vscode from 'vscode';
import * as path from 'node:path';
import { CASE_DIAGRAMS, CASE_LINKS, caseFolderOf, caseOfDiagram, clearCaseFolders } from './case-folder';
import { rewrite } from './class-file-sync';
import { log, parseObject } from './diagram-editor';
import { LEGACY_FOLDERS } from './project-nodes';
import { isSourceNode, sourceNodes } from './use-cases';
import { PROJECT_FOLDER, childDiagramsFolder, projectOf, realOf } from './tad-project';

/**
 * Lo que tiene cada caso de uso o actor fuente de verdad en Proyectos: diagramas y carpetas ficticias para ordenarlos.
 * - los **suyos** (creados ahí, o cortados y pegados) son la fuente de verdad y viven en su carpeta, en `diagrams/`;
 * - los **vinculados** (arrastrados o copiados) siguen viviendo en su sitio: el caso solo guarda dónde están.
 *
 * Los vínculos y las carpetas ficticias están en `.vinculos.json`, junto al caso (ver case-folder.ts). Un diagrama suyo
 * solo aparece ahí si está en una de esas carpetas; los demás se ven por estar en `diagrams/`. La ruta de un vinculado
 * es relativa a la carpeta del proyecto; la de uno suyo empieza por `./` y es relativa al caso:
 *
 * ```json
 * { "contents": [
 *   { "folder": "Escenarios", "items": [ { "diagram": "./diagrams/pagar.sequence.tad" } ] },
 *   { "diagram": ".tad/src/login.sequence.tad" }
 * ] }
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

const exists = (uri: vscode.Uri) => vscode.workspace.fs.stat(uri).then(() => true, () => false);
const isDiagramName = (name: string) => /\.(tad|tadiagram)$/i.test(name);

async function readJson(file: vscode.Uri): Promise<Record<string, unknown> | undefined> {
      const open = vscode.workspace.textDocuments.find(document => document.uri.toString() === file.toString());
      const text = open?.getText() ?? await vscode.workspace.fs.readFile(file).then(bytes => new TextDecoder().decode(bytes), () => undefined);
      return text === undefined ? undefined : parseObject(text);
}

const contentsOf = (json: Record<string, unknown> | undefined): ContentItem[] => Array.isArray(json?.['contents']) ? clone(json['contents'] as ContentItem[]) : [];

/** Con cada diagrama cambiado por `change` (undefined lo quita). */
function mapLinks(items: readonly ContentItem[], change: (diagram: string) => string | undefined): ContentItem[] {
      return items.flatMap((item): ContentItem[] => {
            if (isFolderItem(item)) return [{ ...item, items: mapLinks(item.items ?? [], change) }];
            const diagram = change(item.diagram);
            return diagram === undefined ? [] : [{ diagram }];
      });
}

/** El contenido de un caso: sus carpetas, sus diagramas (los de `diagrams/`) y los vinculados. Rutas desde la carpeta del proyecto. */
export async function readContents(node: vscode.Uri, keepMissing = false): Promise<ContentItem[]> {
      const folder = caseFolderOf(node);
      // Sin carpeta: no tiene nada (o es de una versión anterior y aún no se ha convertido).
      if (!folder) return contentsOf(await readJson(node));
      const own = await linkPath(node, folder);
      const place = vscode.Uri.joinPath(folder, CASE_DIAGRAMS);
      const entries = await vscode.workspace.fs.readDirectory(place).then(value => value, () => [] as [string, vscode.FileType][]);
      const files = new Set(entries.filter(([name, type]) => (type & vscode.FileType.File) !== 0 && isDiagramName(name)).map(([name]) => `${own}/${CASE_DIAGRAMS}/${name}`));
      const contents = mapLinks(contentsOf(await readJson(vscode.Uri.joinPath(folder, CASE_LINKS))), diagram => {
            const full = diagram.startsWith('./') ? `${own}/${diagram.slice(2)}` : diagram;
            // Uno suyo que ya no está en el disco no es un vínculo roto: simplemente se borró.
            return !keepMissing && full.startsWith(`${own}/${CASE_DIAGRAMS}/`) && !files.has(full) ? undefined : full;
      });
      const listed = new Set(linksIn(contents));
      return sorted([...contents, ...[...files].filter(file => !listed.has(file)).map(diagram => ({ diagram }))]);
}

/** Guarda el contenido de un caso que ya tiene carpeta: solo lo que no se sabe por el disco. Sin nada que guardar, sin archivo. */
async function writeContents(node: vscode.Uri, folder: vscode.Uri, contents: readonly ContentItem[]): Promise<void> {
      const own = `${await linkPath(node, folder)}/`;
      const stored = mapLinks(contents.filter(item => isFolderItem(item) || !item.diagram.startsWith(`${own}${CASE_DIAGRAMS}/`)), diagram => diagram.startsWith(own) ? `./${diagram.slice(own.length)}` : diagram);
      const file = vscode.Uri.joinPath(folder, CASE_LINKS);
      if (stored.length) await vscode.workspace.fs.writeFile(file, new TextEncoder().encode(`${JSON.stringify({ contents: stored }, null, 2)}\n`));
      else if (await exists(file)) await vscode.workspace.fs.delete(file);
      clearCaseFolders();
}

/** Los cambios de contenido van uno detrás de otro: mover un diagrama cambia varios casos, y los avisos llegan a la vez. */
let queue: Promise<unknown> = Promise.resolve();
function inOrder<T>(work: () => Promise<T>): Promise<T> {
      const run = queue.then(work);
      queue = run.catch(() => undefined);
      return run;
}

/** Cambia el contenido de un caso (si hace falta, le da su carpeta). Devuelve si cambió algo. */
export async function editContents(node: vscode.Uri, change: (contents: ContentItem[]) => ContentItem[]): Promise<boolean> {
      return inOrder(async () => {
            const same = (a: ContentItem[], b: ContentItem[]) => JSON.stringify(a) === JSON.stringify(b);
            let before = await readContents(node);
            if (same(change(clone(before)), before)) return false;
            const at = (await giveFolders([node])).get(node.toString()) ?? node;
            const folder = caseFolderOf(at);
            if (!folder) return false;
            before = await readContents(at);
            const after = change(clone(before));
            if (same(after, before)) return false;
            await writeContents(at, folder, after);
            return true;
      });
}

/** Los vínculos de un caso siguen a lo que se movió de `from` a `to`. */
async function relinkCase(node: vscode.Uri, from: string, to: string): Promise<boolean> {
      return inOrder(async () => {
            const folder = caseFolderOf(node);
            // (Uno suyo recién renombrado ya no está con su nombre de antes: se lee también lo que falta, para no perder su carpeta.)
            const before = folder ? await readContents(node, true) : [];
            const after = relinked(before, from, to);
            if (!folder || JSON.stringify(after) === JSON.stringify(before)) return false;
            const seen = new Set<string>();
            await writeContents(node, folder, mapLinks(after, link => seen.has(link) ? undefined : (seen.add(link), link)));
            return true;
      });
}

/** El caso con su carpeta: si no la tenía, su archivo pasa a `<caso>/<caso>.uml.tad`. Devuelve dónde quedó. */
export async function enterCaseFolder(node: vscode.Uri): Promise<vscode.Uri> {
      return (await inOrder(() => giveFolders([node]))).get(node.toString()) ?? node;
}

/**
 * Los casos de versiones anteriores (sus diagramas en `<id>.uml.diagrams/` y la lista en `"contents"` de su archivo)
 * pasan a su carpeta, todos a la vez. Devuelve cuántos.
 */
export async function convertCases(nodes: readonly vscode.Uri[]): Promise<number> {
      return inOrder(async () => {
            const old: vscode.Uri[] = [];
            for (const node of nodes) if (contentsOf(await readJson(node)).length || !caseFolderOf(node) && await exists(childDiagramsFolder(node))) old.push(node);
            return old.length ? (await giveFolders(old)).size : 0;
      });
}

/** Lo que hay que hacer para que un caso tenga su carpeta. */
interface FolderPlan { node: vscode.Uri; to: vscode.Uri; folder: vscode.Uri; moves: [vscode.Uri, vscode.Uri][]; contents: ContentItem[]; listed: boolean }

async function planFolder(node: vscode.Uri, taken: Set<string>): Promise<FolderPlan | undefined> {
      const project = await projectOf(node);
      const old = contentsOf(await readJson(node));
      const current = caseFolderOf(node);
      if (!project || current && !old.length) return undefined;
      const parent = vscode.Uri.joinPath(node, '..');
      const base = path.posix.basename(node.path).replace(/\.uml\.tad$/i, '');
      const inside = childDiagramsFolder(node), plain = vscode.Uri.joinPath(parent, base);
      const insideLink = await linkPath(node, inside), plainLink = await linkPath(node, plain);
      // Los suyos que no están en `<id>.uml.diagrams/`: en `<id>/` o en las carpetas de antes de "Nodos" (versiones más viejas).
      const apart: vscode.Uri[] = [];
      for (const link of linksIn(old)) {
            const hidden = [...LEGACY_FOLDERS.keys()].some(folder => `/${link}`.includes(`/${PROJECT_FOLDER}/${folder}/`));
            const file = vscode.Uri.joinPath(project.root, ...link.split('/'));
            if ((hidden || !current && link.startsWith(`${plainLink}/`) && !link.slice(plainLink!.length + 1).includes('/')) && await exists(file)) apart.push(file);
      }
      // Su carpeta: `<id>/` si está libre (o solo tiene los suyos); si no, `<id>2/`…, y el archivo del caso se llama igual.
      let folder = current ?? plain;
      for (let count = 2; !current; count++) {
            const entries = await vscode.workspace.fs.readDirectory(folder).then(value => value.map(([name]) => name), () => [] as string[]);
            const leaving = new Set(apart.map(file => file.path));
            // (Tampoco si en el proyecto hay una carpeta de verdad con ese nombre: esa es de otra cosa.)
            if (!taken.has(folder.path.toLowerCase()) && !await exists(realOf(folder)) && entries.every(name => leaving.has(vscode.Uri.joinPath(folder, name).path))
                  && (count === 2 || !await exists(vscode.Uri.joinPath(parent, `${path.posix.basename(folder.path)}.uml.tad`)))) break;
            folder = vscode.Uri.joinPath(parent, `${base}${count}`);
      }
      taken.add(folder.path.toLowerCase());
      const place = vscode.Uri.joinPath(folder, CASE_DIAGRAMS);
      const placeLink = (await linkPath(node, place))!;
      const moves: [vscode.Uri, vscode.Uri][] = [];
      const used = new Set((await vscode.workspace.fs.readDirectory(place).then(value => value, () => [] as [string, vscode.FileType][])).map(([name]) => name.toLowerCase()));
      const renamed = new Map<string, string>();
      if (!current && await exists(inside)) {
            moves.push([inside, place]);
            for (const [name] of await vscode.workspace.fs.readDirectory(inside)) used.add(name.toLowerCase());
      }
      for (const file of apart) {
            const name = path.posix.basename(file.path), dot = name.indexOf('.', 1);
            let free = name;
            for (let count = 2; used.has(free.toLowerCase()); count++) free = `${name.slice(0, dot)}${count}${name.slice(dot)}`;
            used.add(free.toLowerCase());
            moves.push([file, vscode.Uri.joinPath(place, free)]);
            renamed.set((await linkPath(node, file))!, `${placeLink}/${free}`);
      }
      const to = current ? node : vscode.Uri.joinPath(folder, `${path.posix.basename(folder.path)}.uml.tad`);
      if (!current) moves.push([node, to]);
      return { node, to, folder, moves, listed: old.length > 0, contents: mapLinks(old, link => renamed.get(link) ?? (link.startsWith(`${insideLink}/`) ? placeLink + link.slice(insideLink!.length) : link)) };
}

/** Da su carpeta a los casos que no la tienen, en un solo cambio. Devuelve dónde quedó cada uno (los que cambiaron). */
async function giveFolders(nodes: readonly vscode.Uri[]): Promise<Map<string, vscode.Uri>> {
      const taken = new Set<string>(), plans: FolderPlan[] = [], done = new Map<string, vscode.Uri>();
      clearCaseFolders();
      for (const node of nodes) { const plan = await exists(node) ? await planFolder(node, taken) : undefined; if (plan) plans.push(plan); }
      if (!plans.length) return done;
      const edit = new vscode.WorkspaceEdit();
      for (const plan of plans) {
            await vscode.workspace.fs.createDirectory(plan.folder);
            for (const [from, to] of plan.moves) edit.renameFile(from, to);
      }
      const moved = !plans.some(plan => plan.moves.length) || await vscode.workspace.applyEdit(edit);
      clearCaseFolders();
      for (const plan of plans) {
            // Lo que cuenta es lo que hay en el disco: si no se pudo mover, el caso sigue como estaba, con su lista.
            if (!await exists(plan.to)) {
                  log.warn(`Casos de uso: no se pudo dar carpeta a ${plan.node.fsPath}${moved ? '' : ' (VS Code no aplicó el cambio)'}`);
                  const left = await vscode.workspace.fs.readDirectory(plan.folder).then(value => value.length, () => 1);
                  if (!left) await vscode.workspace.fs.delete(plan.folder);
                  continue;
            }
            // Primero la lista nueva y después se quita la de antes: nunca se queda sin ninguna de las dos.
            if (plan.listed) {
                  await writeContents(plan.to, plan.folder, sorted(plan.contents));
                  await rewrite(plan.to, json => { const { contents: _old, ...rest } = json; return rest; });
            }
            done.set(plan.node.toString(), plan.to);
      }
      clearCaseFolders();
      log.info(`Casos de uso: con carpeta propia: ${[...done.values()].map(uri => vscode.workspace.asRelativePath(uri)).join(', ')}`);
      return done;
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
                        if (from && to && await relinkCase(source.uri, from, to).catch(() => false)) changed = true;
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
      if (!uri.fragment || /^uc[dr]:/.test(uri.fragment)) return { node, folders: [] };
      const entry = entryOf(uri);
      return entry && { node, folders: entry.folders };
}

/** La carpeta (de disco) de los diagramas de un caso: `diagrams`, en la suya. Sin carpeta, la de versiones anteriores. */
export function ownedFolder(node: vscode.Uri): vscode.Uri {
      const folder = caseFolderOf(node);
      return folder ? vscode.Uri.joinPath(folder, CASE_DIAGRAMS) : childDiagramsFolder(node);
}

/** Si el diagrama es del caso (vive en su carpeta) y no uno vinculado. */
export async function ownsLink(node: vscode.Uri, diagram: string): Promise<boolean> {
      const own = await linkPath(node, ownedFolder(node));
      return !!own && diagram.startsWith(`${own}/`);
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
      const node = caseOfDiagram(diagram);
      const link = node && await linkPath(node, diagram);
      const folders = link && foldersOf(await readContents(node), link);
      return node && link && folders ? entryUri({ node, folders, diagram: link }) : undefined;
}

/** Los casos de uso y actores que tienen vinculado un diagrama que vive en otro sitio. */
export async function casesLinking(diagram: vscode.Uri): Promise<string[]> {
      const found: string[] = [];
      for (const node of await sourceNodes(diagram)) {
            const link = await linkPath(node.uri, diagram);
            if (link && !await ownsLink(node.uri, link) && linksIn(await readContents(node.uri)).includes(link)) found.push(node.label);
      }
      return found;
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
