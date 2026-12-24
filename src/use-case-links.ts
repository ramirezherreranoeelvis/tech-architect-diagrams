import * as vscode from 'vscode';
import { caseFolderOf, clearCaseFolders } from './case-folder';
import { convertCases } from './use-case-contents';
import { GENERAL_KINDS, LEGACY_FOLDERS, NODES_GROUP, clearNodes, inLegacyNodes, nodesChanged, nodesOf } from './project-nodes';
import { editStyles, rewrite } from './class-file-sync';
import { log, parseObject } from './diagram-editor';
import { useCaseDiagramName } from './gantt-drop';
import { generalUseCase, generalUseCases, removeUseCaseFromCode, renameUseCaseId, setUseCaseLabel, sourceNodes, useCaseNodeText, useCaseOfLine } from './use-cases';
import { NODE_SUFFIX, PROJECT_FOLDER, insideTad, isNodeFile, readCode, realOf } from './tad-project';
import * as path from 'node:path';

/**
 * Las secciones de Gantt vinculadas a un caso de uso, y los diagramas de casos de uso, siguen al caso:
 * - caso general (`@usecase acceso`): cambiar su nombre en cualquier diagrama que lo tenga lo cambia en todos lados;
 *   borrarlo de un diagrama solo lo quita de ese diagrama; si era el último sitio donde estaba, se pregunta por sus
 *   secciones de Gantt;
 * - su fuente de verdad (el nodo de una carpeta del usuario): cambiar su nombre lo cambia en todos lados, y al revés;
 *   renombrar su archivo (`<id>.uml.tad`) cambia su id en todos lados;
 * - todo caso de uso o actor del proyecto (de un diagrama o fuente de verdad) es general (ver project-nodes.ts);
 * - caso de un diagrama (`@usecase casos-de-uso.acceso`): su nombre se sigue; si se borra, se pregunta por la sección.
 */

const SECTION = /^(\s*)(?:section|seccion|sección)\s+(.+?)\s*$/i;
const LINK = /\s+@usecase\s+(?:(\S+)\.)?([A-Za-z_$][\w$]*)\s*$/;
const EXCLUDE = '**/{node_modules,target,build,out,dist,.git}/**';

/** A qué casos apunta un vínculo: los generales (`diagram` sin dar) o los de un diagrama. */
export interface LinkTarget { diagram?: string }

/** Los casos de uso de un diagrama: id → nombre (`usecase acceso as 'Gestionar acceso'`, también dentro de un sistema). */
export function useCasesOf(code: string): Map<string, string> {
      const cases = new Map<string, string>();
      for (const line of code.replace(/\r\n/g, '\n').split('\n')) {
            const found = useCaseOfLine(line);
            if (found) cases.set(found.id, found.label);
      }
      return cases;
}

/** Las secciones vinculadas a casos de `target` (con `ids`, solo a esos). */
export function linkedSections(code: string, target: LinkTarget, ids?: ReadonlySet<string>): { line: number; label: string; id: string }[] {
      return code.replace(/\r\n/g, '\n').split('\n').flatMap((line, index) => {
            const section = SECTION.exec(line);
            const link = section ? LINK.exec(section[2]) : null;
            if (!section || !link || link[1] !== target.diagram || ids && !ids.has(link[2])) return [];
            return [{ line: index, label: section[2].slice(0, link.index).trim().replace(/^(['"])(.*)\1$/, '$2'), id: link[2] }];
      });
}

/** El código con las secciones vinculadas a `target` cambiadas: nombre (`labels`, id → nombre), id (`ids`) o diagrama. */
export function relinkSections(code: string, target: LinkTarget, change: { labels?: ReadonlyMap<string, string>; ids?: ReadonlyMap<string, string>; diagram?: string }): string {
      const eol = code.includes('\r\n') ? '\r\n' : '\n';
      return code.replace(/\r\n/g, '\n').split('\n').map(line => {
            const section = SECTION.exec(line);
            const link = section ? LINK.exec(section[2]) : null;
            if (!section || !link || link[1] !== target.diagram) return line;
            const label = change.labels?.get(link[2]);
            const head = label !== undefined ? `"${label.replace(/"/g, "'")}"` : section[2].slice(0, link.index).trim();
            const keyword = line.trim().split(/\s+/)[0];
            const diagram = change.diagram ?? target.diagram;
            return `${section[1]}${keyword} ${head} @usecase ${diagram ? `${diagram}.` : ''}${change.ids?.get(link[2]) ?? link[2]}`;
      }).join(eol);
}

/** El código sin las secciones vinculadas a `ids` de `target`; con `withTasks`, también sin sus tareas e hitos. */
export function removeLinkedSections(code: string, target: LinkTarget, ids: ReadonlySet<string>, withTasks: boolean): string {
      const eol = code.includes('\r\n') ? '\r\n' : '\n';
      const lines = code.replace(/\r\n/g, '\n').split('\n');
      const removed = new Set<number>();
      for (const section of linkedSections(code, target, ids)) {
            removed.add(section.line);
            if (!withTasks) continue;
            for (let index = section.line + 1; index < lines.length && !SECTION.test(lines[index]); index++) {
                  if (/^\s*(?:task|tarea|milestone|hito)\s/i.test(lines[index])) removed.add(index);
            }
      }
      // Las tareas que dependían de las quitadas (`after m`) dejan de depender de ellas.
      const gone = new Set([...removed].map(index => /^\s*(?:task|tarea|milestone|hito)\s+([A-Za-z_$][\w$]*)/i.exec(lines[index])?.[1]).filter((id): id is string => !!id));
      const kept = lines.filter((_, index) => !removed.has(index)).map(line => !gone.size ? line : line.replace(/\s+after\s+([A-Za-z_$][\w$]*(?:\s*,\s*[A-Za-z_$][\w$]*)*)/i, (_all, list: string) => {
            const rest = list.split(',').map(item => item.trim()).filter(item => !gone.has(item));
            return rest.length ? ` after ${rest.join(', ')}` : '';
      }));
      return kept.join('\n').replace(/\n{3,}/g, '\n\n').split('\n').join(eol);
}

/** Los diagramas (código) del espacio de trabajo de `near` que cumplen `wanted` (por su ruta y su texto). */
async function diagramsWhere(near: vscode.Uri, wanted: (uri: vscode.Uri, text: string) => boolean): Promise<{ uri: vscode.Uri; code: string }[]> {
      const folder = vscode.workspace.getWorkspaceFolder(near);
      const pattern = folder ? new vscode.RelativePattern(folder, '**/*.{tad,tadiagram}') : '**/*.{tad,tadiagram}';
      const found: { uri: vscode.Uri; code: string }[] = [];
      for (const uri of await vscode.workspace.findFiles(pattern, EXCLUDE, 5000)) {
            const open = vscode.workspace.textDocuments.find(document => document.uri.toString() === uri.toString());
            const text = open?.getText() ?? new TextDecoder().decode(await vscode.workspace.fs.readFile(uri).then(value => value, () => new Uint8Array()));
            if (!wanted(uri, text)) continue;
            const code = parseObject(text)?.['code'];
            if (typeof code === 'string') found.push({ uri, code });
      }
      return found;
}

const linkedGantts = async (target: LinkTarget, near: vscode.Uri) =>
      (await diagramsWhere(near, (_uri, text) => text.includes('@usecase '))).filter(item => linkedSections(item.code, target).length);

/** Diagramas de casos de uso (no los nodos generales) que tienen el caso `id`. */
/** Los ids de todos los casos que están en algún diagrama de casos de uso del proyecto de `near`. */
export const useCaseIdsInDiagrams = async (near: vscode.Uri) =>
      new Set((await diagramsWhere(near, uri => !!useCaseDiagramName(uri))).flatMap(item => [...useCasesOf(item.code).keys()]));

export const diagramsWith = async (id: string, near: vscode.Uri) =>
      (await diagramsWhere(near, uri => !!useCaseDiagramName(uri))).filter(item => useCasesOf(item.code).has(id));

async function editAll(items: readonly { uri: vscode.Uri }[], edit: (code: string) => string, except?: vscode.Uri): Promise<number> {
      let changed = 0;
      for (const { uri } of items) {
            if (except && uri.toString() === except.toString()) continue;
            const done = await rewrite(uri, json => {
                  const code = typeof json['code'] === 'string' ? json['code'] : '';
                  const next = edit(code);
                  return next === code ? undefined : { ...json, code: next };
            }).catch(error => { log.warn(`${uri.path}: ${error}`); return false; });
            if (done) { changed++; nodesChanged(uri); }
      }
      return changed;
}

/** El caso general `id` se llama `label`: su nodo, los diagramas que lo tienen y las secciones vinculadas. */
async function propagateLabel(id: string, label: string, near: vscode.Uri, except: vscode.Uri): Promise<void> {
      const nodes = (await sourceNodes(near)).filter(item => item.id === id);
      const count = await editAll(nodes, code => setUseCaseLabel(code, id, label), except)
            + await editAll(await diagramsWith(id, near), code => setUseCaseLabel(code, id, label), except)
            + await editAll(await linkedGantts({}, near), code => relinkSections(code, {}, { labels: new Map([[id, label]]) }), except);
      if (count) log.info(`Caso de uso ${id} → "${label}" en ${count} diagramas`);
}

/** Cambia el id de un caso de uso en un diagrama (o nodo): código y estilos (posición, tamaño). */
async function renameIdIn(uri: vscode.Uri, from: string, to: string, label?: string): Promise<boolean> {
      const done = await rewrite(uri, json => {
            const code = typeof json['code'] === 'string' ? json['code'] : '';
            let next = renameUseCaseId(code, from, to);
            if (label !== undefined) next = setUseCaseLabel(next, to, label);
            return next === code ? undefined : { ...json, code: next, ...(json['styles'] !== undefined ? { styles: editStyles(json['styles'], { from, to }) } : {}) };
      }).catch(error => { log.warn(`${uri.path}: ${error}`); return false; });
      if (done) nodesChanged(uri);
      return done;
}

/**
 * Vincula el caso `from` del diagrama `diagramUri` con el general `general` (que pasa a ser su fuente de verdad): en el
 * diagrama toma su id y su nombre, y las secciones de Gantt vinculadas a él en ese diagrama pasan al general.
 */
export async function linkToGeneral(diagramUri: vscode.Uri, from: string, general: { id: string; label: string }): Promise<void> {
      await renameIdIn(diagramUri, from, general.id, general.label);
      const diagram = useCaseDiagramName(diagramUri);
      if (!diagram) return;
      const link = new RegExp(`(\\s@usecase\\s+)${`${diagram}.${from}`.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\s*)$`, 'gm');
      await editAll(await linkedGantts({ diagram }, diagramUri), code => code.replace(link, `$1${general.id}$2`));
}

/** Pregunta si quitar los casos `ids` (de `target`) de los Gantt y, si son generales, de los diagramas de casos de uso. */
async function askRemove(target: LinkTarget, ids: ReadonlySet<string>, names: ReadonlyMap<string, string>, near: vscode.Uri): Promise<void> {
      const gantts = (await linkedGantts(target, near)).filter(item => linkedSections(item.code, target, ids).length);
      const diagrams = target.diagram ? [] : (await Promise.all([...ids].map(id => diagramsWith(id, near)))).flat()
            .filter((item, index, all) => all.findIndex(other => other.uri.toString() === item.uri.toString()) === index);
      if (!gantts.length && !diagrams.length) return;
      const sections = gantts.flatMap(item => linkedSections(item.code, target, ids));
      const label = [...ids].map(id => names.get(id) ?? sections.find(section => section.id === id)?.label ?? id).join(', ');
      // El primer botón es el de Enter: conservarlo.
      const keep = 'No, conservarlo';
      const remove = gantts.length ? 'Quitarlo (las tareas de su sección pasan a la de arriba)' : 'Quitarlo de los diagramas';
      const removeAll = 'Quitarlo con las tareas de su sección';
      const where = [...diagrams, ...gantts].map(item => vscode.workspace.asRelativePath(item.uri));
      const answer = await vscode.window.showWarningMessage(`Se eliminó el caso de uso ${label}. ¿Quitarlo también de ${where.length === 1 ? 'el diagrama' : `los ${where.length} diagramas`} que lo usan?`, {
            modal: true,
            detail: `${where.join('\n')}\n\nSe puede deshacer en cada diagrama (Ctrl+Z).`,
      }, ...(gantts.length ? [keep, remove, removeAll] : [keep, remove]));
      if (answer !== remove && answer !== removeAll) return;
      let count = await editAll(gantts, code => removeLinkedSections(code, target, ids, answer === removeAll));
      count += await editAll(diagrams, code => [...ids].reduce((next, id) => removeUseCaseFromCode(next, id), code));
      log.info(`Caso de uso ${label} quitado de ${count} diagramas`);
}

/**
 * Se borró un diagrama de casos de uso o una fuente de verdad (`cases`: los que tenía, id → nombre): se pregunta por las
 * secciones de Gantt de los que ya no están en ningún sitio. Proyectos borra a la papelera sin evento de VS Code: lo
 * llama él.
 */
export async function useCaseFileDeleted(uri: vscode.Uri, cases: ReadonlyMap<string, string>): Promise<void> {
      nodesChanged(uri);
      const gone = new Set<string>();
      for (const id of cases.keys()) if (!await generalUseCase(id, uri)) gone.add(id);
      if (gone.size) await askRemove({}, gone, cases, uri);
      const diagram = useCaseDiagramName(uri);
      if (!diagram) return;
      const ids = new Set((await linkedGantts({ diagram }, uri)).flatMap(item => linkedSections(item.code, { diagram }).map(section => section.id)));
      if (ids.size) await askRemove({ diagram }, ids, cases, uri);
}

/** La carpeta `.tad` de una ruta, si no está dentro de una carpeta oculta (copias de trabajo de otras herramientas). */
function tadOf(uri: vscode.Uri): vscode.Uri | undefined {
      const root = uri.path.slice(0, uri.path.lastIndexOf(`/${PROJECT_FOLDER}/`));
      const folder = vscode.workspace.getWorkspaceFolder(uri);
      const inside = folder && uri.path.startsWith(`${folder.uri.path}/`) ? root.slice(folder.uri.path.length) : root;
      return /(?:^|\/)\.[^./]/.test(inside) ? undefined : uri.with({ path: `${root}/${PROJECT_FOLDER}`, fragment: '' });
}

/** Dónde se guarda como fuente de verdad un caso o actor que solo estaba en "Nodos" de una versión anterior. */
const RESCUE_FOLDER = 'src';

/**
 * "Nodos" de versiones anteriores, que ya no usa archivos: uno por nodo (`.tad/.use-cases/`, `.actors/`…) o un índice
 * (`.tad/.nodos/use-cases.json`). Van a la papelera. Un nodo que solo estaba ahí (en ningún diagrama ni con fuente de
 * verdad) pasa antes a ser fuente de verdad en `src`, para no perderlo.
 */
async function convertNodes(tad: vscode.Uri): Promise<{ removed: number; rescued: string[] }> {
      let removed = 0;
      const rescued: string[] = [];
      const exists = (uri: vscode.Uri) => vscode.workspace.fs.stat(uri).then(() => true, () => false);
      const discard = (file: vscode.Uri) => vscode.workspace.fs.delete(file, { useTrash: true }).then(() => { removed++; }, error => log.warn(`Nodos: no se pudo quitar ${file.fsPath}: ${error}`));
      // Sin nada de una versión anterior, no se arma ni se mira nada.
      const top = await vscode.workspace.fs.readDirectory(tad).then(value => value.map(([name]) => name), () => [] as string[]);
      if (!top.some(name => name === NODES_GROUP || LEGACY_FOLDERS.has(name))) return { removed, rescued };
      const here = new Set((await nodesOf(tad)).keys());
      for (const name of LEGACY_FOLDERS.keys()) {
            const folder = vscode.Uri.joinPath(tad, name);
            const entries = await vscode.workspace.fs.readDirectory(folder).then(value => value, () => [] as [string, vscode.FileType][]);
            const files = entries.filter(([file, type]) => (type & vscode.FileType.File) !== 0 && isNodeFile(vscode.Uri.joinPath(folder, file))).map(([file]) => vscode.Uri.joinPath(folder, file));
            if (!files.length) continue;
            const sources = await sourceNodes(tad);
            for (const file of files) {
                  const text = await vscode.workspace.fs.readFile(file).then(bytes => new TextDecoder().decode(bytes), () => '');
                  const json = parseObject(text), useCase = typeof json?.['code'] === 'string' ? useCaseOfLine(json['code'].split(/\r?\n/).find(line => line.trim()) ?? '') : undefined;
                  // Uno que no se entiende se queda como está.
                  if (!json || !useCase) continue;
                  const contents = Array.isArray(json['contents']) && json['contents'].length > 0;
                  // Con diagramas y con otra fuente de verdad: no se decide aquí cuál vale.
                  if (contents && sources.some(item => item.id === useCase.id)) { log.warn(`Nodos: ${file.fsPath} tiene diagramas y su fuente de verdad es otra: se deja como está`); continue; }
                  if (!contents && here.has(useCase.id)) { await discard(file); continue; }
                  const to = vscode.Uri.joinPath(tad, ...(contents ? [] : [RESCUE_FOLDER]), path.posix.basename(file.path));
                  if (await exists(to)) { log.warn(`Nodos: ${file.fsPath} se deja como está: ya existe ${to.fsPath}`); continue; }
                  await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(to, '..'));
                  await vscode.workspace.fs.rename(file, to);
                  removed++;
                  here.add(useCase.id);
                  if (!contents) rescued.push(useCase.label);
            }
      }
      const group = vscode.Uri.joinPath(tad, NODES_GROUP);
      for (const { kind, folder } of GENERAL_KINDS) {
            const file = vscode.Uri.joinPath(group, `${folder}.json`);
            const text = await vscode.workspace.fs.readFile(file).then(bytes => new TextDecoder().decode(bytes), () => undefined);
            if (text === undefined) continue;
            const index = parseObject(text);
            if (!index) { log.warn(`Nodos: ${file.fsPath} no se entiende: se deja como está`); continue; }
            let kept = false;
            for (const [id, entry] of Object.entries(index)) {
                  if (here.has(id)) continue;
                  const to = vscode.Uri.joinPath(tad, RESCUE_FOLDER, `${id}${NODE_SUFFIX}`);
                  if (!/^[A-Za-z_$][\w$]*$/.test(id) || await exists(to)) { kept = true; log.warn(`Nodos: ${id} no se pudo guardar en ${to.fsPath}: su índice se deja como está`); continue; }
                  const label = String((entry as { label?: unknown } | null)?.label ?? id);
                  await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(to, '..'));
                  await vscode.workspace.fs.writeFile(to, new TextEncoder().encode(useCaseNodeText({ id, label, kind })));
                  here.add(id);
                  rescued.push(label);
            }
            if (!kept) await discard(file);
      }
      const left = await vscode.workspace.fs.readDirectory(group).then(value => value, () => undefined);
      if (left && !left.length) await vscode.workspace.fs.delete(group);
      if (removed || rescued.length) clearNodes();
      return { removed, rescued };
}

/** Las carpetas de antes de "Nodos" que quedaron vacías. */
async function pruneLegacy(tad: vscode.Uri): Promise<void> {
      const prune = async (folder: vscode.Uri): Promise<boolean> => {
            const entries = await vscode.workspace.fs.readDirectory(folder).then(value => value, () => undefined);
            if (!entries) return false;
            let empty = true;
            for (const [name, type] of entries) if (!(type & vscode.FileType.Directory) || !await prune(vscode.Uri.joinPath(folder, name))) empty = false;
            if (empty) await vscode.workspace.fs.delete(folder);
            return empty;
      };
      for (const name of LEGACY_FOLDERS.keys()) await prune(vscode.Uri.joinPath(tad, name));
}

/** Los proyectos que ya se convirtieron en esta sesión: solo se mira una vez. */
const converted = new Set<string>();

/** Pasa un proyecto de versiones anteriores a la estructura de ahora (lo que ya lo está no se toca). */
async function convertProject(tad: vscode.Uri): Promise<void> {
      if (converted.has(tad.path)) return;
      converted.add(tad.path);
      const { removed, rescued } = await convertNodes(tad);
      const cases = await convertCases((await sourceNodes(tad)).map(item => item.uri));
      await pruneLegacy(tad);
      if (!removed && !rescued.length && !cases) return;
      clearNodes();
      log.info(`Proyecto ${tad.fsPath}: ${removed} archivo(s) de "Nodos" quitados, ${rescued.length} caso(s) guardados en ${RESCUE_FOLDER} y ${cases} con su carpeta`);
      void vscode.window.showInformationMessage([
            `Se actualizó la estructura de ${PROJECT_FOLDER} en ${path.posix.basename(path.posix.dirname(tad.path))}.`,
            removed ? '"Nodos" ya no usa archivos (los de antes, en la papelera).' : '',
            rescued.length ? `Solo estaban en "Nodos" y ahora tienen su archivo en ${PROJECT_FOLDER}/${RESCUE_FOLDER}: ${rescued.join(', ')}.` : '',
            cases ? `${cases === 1 ? 'Un caso de uso tiene' : `${cases} casos de uso tienen`} ahora su propia carpeta, con sus diagramas dentro.` : '',
      ].filter(Boolean).join(' '));
      await vscode.commands.executeCommand('techArchitect.projects.refresh', true);
}

/** Lo que solo tienen los proyectos de versiones anteriores o los casos fuente de verdad: por ahí se encuentran. */
const OLD_PATTERNS = [`**/${PROJECT_FOLDER}/**/*${NODE_SUFFIX}`, `**/${PROJECT_FOLDER}/${NODES_GROUP}/*.json`];

/** Pasa a la estructura de ahora los proyectos que aún no se miraron en esta sesión. */
async function convertProjects(): Promise<void> {
      const tads = new Map<string, vscode.Uri>();
      // (Dos búsquedas: VS Code no entiende unas llaves dentro de otras y no encontraría nada.)
      for (const uri of (await Promise.all(OLD_PATTERNS.map(pattern => vscode.workspace.findFiles(pattern, EXCLUDE, 5000)))).flat()) {
            const tad = tadOf(uri);
            if (tad) tads.set(tad.path, tad);
      }
      for (const tad of tads.values()) await convertProject(tad).catch(error => log.warn(`No se pudo actualizar la estructura de ${tad.fsPath}: ${error}`));
}

/** Lo que pasa al renombrar el archivo de un caso (por su ruta nueva): dónde queda al final. */
const nodeRenames = new Map<string, Promise<vscode.Uri>>();
export const renamedNode = (uri: vscode.Uri): Promise<vscode.Uri> => nodeRenames.get(uri.toString()) ?? Promise.resolve(uri);

/** El archivo de un caso de uso o actor cambió de nombre: su carpeta se llama igual, y su id cambia en todos lados. */
async function followNodeName(oldUri: vscode.Uri, newUri: vscode.Uri): Promise<vscode.Uri> {
      const from = path.posix.basename(oldUri.path).slice(0, -NODE_SUFFIX.length), to = path.posix.basename(newUri.path).slice(0, -NODE_SUFFIX.length);
      const useCase = useCaseOfLine((await readCode(newUri)).code);
      if (!useCase) return newUri;
      let node = newUri;
      const folder = vscode.Uri.joinPath(newUri, '..');
      if (path.posix.basename(folder.path) === from && !caseFolderOf(newUri)) {
            const next = vscode.Uri.joinPath(folder, '..', to), moved = vscode.Uri.joinPath(next, path.posix.basename(newUri.path));
            // Era la carpeta del caso si con el nombre nuevo lo sigue siendo; si no (tiene otras cosas), vuelve a como estaba.
            const entries = await vscode.workspace.fs.readDirectory(folder).then(value => value.map(([name]) => name), () => [] as string[]);
            const own = entries.every(name => name === path.posix.basename(newUri.path) || name === 'diagrams' || !/\.(?:tad|tadiagram)$/i.test(name) && name.startsWith('.'));
            const has = (uri: vscode.Uri) => vscode.workspace.fs.stat(uri).then(() => true, () => false);
            if (own && (entries.length > 1 || !await has(realOf(folder))) && !await has(next)) {
                  const edit = new vscode.WorkspaceEdit();
                  edit.renameFile(folder, next);
                  if (await vscode.workspace.applyEdit(edit)) node = moved;
                  clearCaseFolders();
            }
      }
      // El id, si el archivo se llamaba como él, el nombre nuevo vale como id y no es de otro caso.
      if (useCase.id !== from || !/^[A-Za-z_$][\w$]*$/.test(to)) return node;
      nodesChanged(node);
      if (await generalUseCase(to, node)) {
            void vscode.window.showWarningMessage(`Ya hay un caso de uso o actor con el id ${to}: el archivo cambió de nombre, pero su id sigue siendo ${from}.`);
            return node;
      }
      await renameIdIn(node, from, to);
      for (const item of await diagramsWith(from, node)) await renameIdIn(item.uri, from, to);
      await editAll(await linkedGantts({}, node), code => relinkSections(code, {}, { ids: new Map([[from, to]]) }));
      log.info(`Caso de uso ${from} → ${to}`);
      return node;
}

export function registerUseCaseLinks(): vscode.Disposable {
      const known = new Map<string, Map<string, string>>();
      const timers = new Map<string, ReturnType<typeof setTimeout>>();
      // Un nodo suelto puede ser la fuente de verdad de un caso o actor (si no, no tiene casos).
      const isSource = (uri: vscode.Uri) => isNodeFile(uri) && insideTad(uri) && !inLegacyNodes(uri);
      const watched = (uri: vscode.Uri) => !!useCaseDiagramName(uri) || isSource(uri);
      let converting: ReturnType<typeof setTimeout> | undefined;
      let last: Promise<void> = Promise.resolve();
      const convertSoon = (delay = 1500) => { clearTimeout(converting); converting = setTimeout(() => { last = last.then(convertProjects).catch(error => log.warn(`Casos de uso: ${error}`)); }, delay); };
      // "Nodos" se arma cuando se pide: al cambiar algo solo se apunta qué archivo hay que volver a leer.
      const watcher = vscode.workspace.createFileSystemWatcher(`**/${PROJECT_FOLDER}/**/*.{use-case,uml}.tad`);
      // Un índice de una versión anterior que llega con el editor abierto (p. ej. de git).
      const oldIndex = vscode.workspace.createFileSystemWatcher(OLD_PATTERNS[1], false, true, true);
      convertSoon(3000);
      /** La clase (caso de uso, de negocio, actor…) de cada id del diagrama. */
      const kindsIn = (document: vscode.TextDocument) => {
            const code = parseObject(document.getText())?.['code'];
            return new Map(typeof code === 'string' ? code.split(/\r?\n/).map(useCaseOfLine).filter(item => !!item).map(item => [item!.id, item!.kind] as const) : []);
      };
      const casesIn = (document: vscode.TextDocument) => {
            const code = parseObject(document.getText())?.['code'];
            return typeof code === 'string' ? useCasesOf(code) : undefined;
      };
      /** Los casos de cada diagrama al abrirlo o guardarlo: los que aparecen al guardar son casos nuevos. */
      const saved = new Map<string, Map<string, string>>();
      const remember = (document: vscode.TextDocument) => {
            if (!watched(document.uri) || known.has(document.uri.toString())) return;
            const cases = casesIn(document);
            if (cases) { known.set(document.uri.toString(), cases); saved.set(document.uri.toString(), cases); }
      };
      // Al guardar un diagrama de casos de uso (no antes, para no preguntar por casos a medio escribir): un caso nuevo con
      // el nombre de otro del proyecto, se pregunta si es el mismo; uno que ya no está en ningún sitio, sus secciones de Gantt.
      const created = async (document: vscode.TextDocument) => {
            if (!watched(document.uri)) return;
            nodesChanged(document.uri);
            if (!useCaseDiagramName(document.uri)) return;
            const key = document.uri.toString();
            const before = saved.get(key) ?? new Map<string, string>(), after = casesIn(document);
            if (!after) return;
            saved.set(key, after);
            const added = [...after].filter(([id]) => !before.has(id)), left = [...before].filter(([id]) => !after.has(id));
            if (!added.length && !left.length) return;
            const nodes = await generalUseCases(document.uri);
            const renamed = new Map<string, string>(), gone = new Map<string, string>();
            for (const [id, label] of left) {
                  if (nodes.some(node => node.id === id)) continue;
                  // El id cambió en el código (mismo nombre): es ese caso, no uno nuevo.
                  const to = added.find(([, name]) => name === label);
                  if (to) renamed.set(id, to[0]); else gone.set(id, label);
            }
            if (renamed.size) await editAll(await linkedGantts({}, document.uri), code => relinkSections(code, {}, { ids: renamed }));
            if (gone.size) await askRemove({}, new Set(gone.keys()), gone, document.uri);
            const others = nodes.filter(node => node.source || node.diagrams.some(uri => uri.toString() !== key));
            for (const [id, label] of added) {
                  if (others.some(node => node.id === id) || left.some(([, name]) => name === label)) continue;
                  const kind = kindsIn(document).get(id);
                  const same = others.find(node => node.kind === kind && node.label.trim().toLowerCase() === label.trim().toLowerCase());
                  if (!same) continue;
                  const link = 'Vincular con el existente', create = 'Crear uno nuevo';
                  const answer = await vscode.window.showWarningMessage(`Ya hay un caso de uso general "${same.label}". ¿Vincular con ese?`, {
                        modal: true,
                        detail: `El caso ${id} que creaste en ${path.posix.basename(document.uri.path)} pasará a ser ese caso general (id ${same.id}). Con "Crear uno nuevo" quedan dos casos generales distintos.`,
                  }, link, create);
                  if (answer === link) await linkToGeneral(document.uri, id, same);
            }
      };
      vscode.workspace.textDocuments.forEach(remember);

      const changed = async (document: vscode.TextDocument) => {
            const key = document.uri.toString();
            const before = known.get(key), after = casesIn(document);
            if (!after) return;
            known.set(key, after);
            if (!before) return;
            // La fuente de verdad de un caso: su nombre, en todos lados.
            if (isSource(document.uri)) {
                  for (const [id, label] of after) if (before.has(id) && before.get(id) !== label) await propagateLabel(id, label, document.uri, document.uri);
                  return;
            }
            const diagram = useCaseDiagramName(document.uri);
            if (!diagram) return;
            const labels = new Map<string, string>(), ids = new Map<string, string>(), removed = new Set<string>();
            for (const [id, label] of before) {
                  if (after.has(id)) { if (after.get(id) !== label) labels.set(id, after.get(id)!); continue; }
                  // Mismo nombre con otro id (el id se editó en el código): el vínculo pasa al nuevo.
                  const renamed = [...after].find(([other, name]) => name === label && !before.has(other));
                  if (renamed) ids.set(id, renamed[0]); else removed.add(id);
            }
            if (labels.size || ids.size) await editAll(await linkedGantts({ diagram }, document.uri), code => relinkSections(code, { diagram }, { labels, ids }));
            for (const [id, label] of labels) if (await generalUseCase(id, document.uri)) await propagateLabel(id, label, document.uri, document.uri);
            // Borrado de un diagrama: si es general, sigue en el proyecto (solo sale de este diagrama).
            const local = new Set<string>();
            for (const id of removed) if (!await generalUseCase(id, document.uri)) local.add(id);
            if (local.size) await askRemove({ diagram }, local, before, document.uri);
      };

      return vscode.Disposable.from(
            watcher,
            // (Un proyecto que llega con el editor abierto también se convierte; los ya mirados, no.)
            watcher.onDidCreate(uri => { nodesChanged(uri); const tad = tadOf(uri); if (tad && !converted.has(tad.path)) convertSoon(); }),
            watcher.onDidChange(nodesChanged),
            watcher.onDidDelete(nodesChanged),
            oldIndex,
            oldIndex.onDidCreate(uri => { const tad = tadOf(uri); if (tad) { converted.delete(tad.path); convertSoon(); } }),
            { dispose: () => clearTimeout(converting) },
            vscode.workspace.onDidOpenTextDocument(remember),
            vscode.workspace.onDidSaveTextDocument(document => void created(document).catch(error => log.warn(`Casos de uso: ${error}`))),
            vscode.workspace.onDidChangeTextDocument(event => {
                  const document = event.document, key = document.uri.toString();
                  if (!watched(document.uri) || !event.contentChanges.length) return;
                  clearTimeout(timers.get(key));
                  timers.set(key, setTimeout(() => { timers.delete(key); void changed(document).catch(error => log.warn(`Casos de uso: ${error}`)); }, 800));
            }),
            vscode.workspace.onDidRenameFiles(async event => {
                  for (const { oldUri, newUri } of event.files) { nodesChanged(oldUri); nodesChanged(newUri); }
                  for (const { oldUri, newUri } of event.files) {
                        known.delete(oldUri.toString());
                        // Un diagrama de casos de uso: los vínculos `diagrama.caso` lo siguen.
                        const from = useCaseDiagramName(oldUri), to = useCaseDiagramName(newUri);
                        if (from && to && from !== to) await editAll(await linkedGantts({ diagram: from }, newUri), code => relinkSections(code, { diagram: from }, { diagram: to })).catch(() => 0);
                        // El archivo de un caso de uso o actor (sin moverlo de carpeta).
                        if (isNodeFile(oldUri) && isSource(newUri) && path.posix.dirname(oldUri.path) === path.posix.dirname(newUri.path) && oldUri.path !== newUri.path) {
                              const following = followNodeName(oldUri, newUri).catch(error => { log.warn(`Casos de uso: ${error}`); return newUri; });
                              nodeRenames.set(newUri.toString(), following);
                              void following.then(() => setTimeout(() => nodeRenames.delete(newUri.toString()), 5000));
                              await following;
                        }
                  }
            }),
            vscode.workspace.onDidDeleteFiles(async event => {
                  for (const uri of event.files) {
                        const cases = known.get(uri.toString()) ?? new Map<string, string>();
                        known.delete(uri.toString());
                        await useCaseFileDeleted(uri, cases);
                  }
            }),
      );
}
