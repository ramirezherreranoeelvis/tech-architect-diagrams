import * as vscode from 'vscode';
import { editContents, linkPath, ownedFolder, relinked } from './use-case-contents';
import { editStyles, rewrite } from './class-file-sync';
import { log, parseObject } from './diagram-editor';
import { useCaseDiagramName } from './gantt-drop';
import { GENERAL_KINDS, generalUseCase, generalUseCaseId, generalUseCases, promoteUseCase, removeUseCaseFromCode, renameUseCaseId, setUseCaseLabel, sourceNodes, useCaseOfLine, type UseCase } from './use-cases';
import { PROJECT_FOLDER, insideTad, isNodeFile, readCode } from './tad-project';
import * as path from 'node:path';

/**
 * Las secciones de Gantt vinculadas a un caso de uso, y los diagramas de casos de uso, siguen al caso:
 * - caso general (`.tad/.use-cases/<id>.uml.tad`, `@usecase acceso`): cambiar su nombre (en su nodo o en cualquier
 *   diagrama que lo tenga) lo cambia en todos lados; borrarlo de un diagrama solo lo quita de ese diagrama; borrar su
 *   nodo pregunta si quitarlo también de los diagramas y Gantt; renombrar el nodo cambia su id en todos lados;
 * - su fuente de verdad (el nodo de una carpeta del usuario): cambiar su nombre lo cambia en todos lados, y al revés;
 * - todo caso de uso o actor del proyecto (de un diagrama o fuente de verdad) tiene solo su instancia en "Nodos";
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
            if (done) changed++;
      }
      return changed;
}

/** El caso general `id` se llama `label`: su nodo, los diagramas que lo tienen y las secciones vinculadas. */
async function propagateLabel(id: string, label: string, near: vscode.Uri, except: vscode.Uri): Promise<void> {
      const node = await generalUseCase(id, near);
      const nodes = [...(node ? [{ uri: node }] : []), ...(await sourceNodes(near)).filter(item => item.id === id)];
      const count = await editAll(nodes, code => setUseCaseLabel(code, id, label), except)
            + await editAll(await diagramsWith(id, near), code => setUseCaseLabel(code, id, label), except)
            + await editAll(await linkedGantts({}, near), code => relinkSections(code, {}, { labels: new Map([[id, label]]) }), except);
      if (count) log.info(`Caso de uso ${id} → "${label}" en ${count} diagramas`);
}

/** Cambia el id de un caso de uso en un diagrama (o nodo): código y estilos (posición, tamaño). */
async function renameIdIn(uri: vscode.Uri, from: string, to: string, label?: string): Promise<boolean> {
      return rewrite(uri, json => {
            const code = typeof json['code'] === 'string' ? json['code'] : '';
            let next = renameUseCaseId(code, from, to);
            if (label !== undefined) next = setUseCaseLabel(next, to, label);
            return next === code ? undefined : { ...json, code: next, ...(json['styles'] !== undefined ? { styles: editStyles(json['styles'], { from, to }) } : {}) };
      }).catch(error => { log.warn(`${uri.path}: ${error}`); return false; });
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
 * Se borró un caso general (su nodo) o un diagrama de casos de uso (`cases`: los que tenía, id → nombre): se pregunta
 * si quitarlo de los diagramas y Gantt que lo usan. Proyectos borra a la papelera sin evento de VS Code: lo llama él.
 */
export async function useCaseFileDeleted(uri: vscode.Uri, cases: ReadonlyMap<string, string>): Promise<void> {
      const general = generalUseCaseId(uri);
      // Su nodo se borró a propósito: que guardar un diagrama no lo vuelva a crear (en esta sesión).
      if (general) declined.add(general);
      if (general) { await askRemove({}, new Set([general]), cases, uri); return; }
      const diagram = useCaseDiagramName(uri);
      if (!diagram) return;
      const ids = new Set((await linkedGantts({ diagram }, uri)).flatMap(item => linkedSections(item.code, { diagram }).map(section => section.id)));
      if (ids.size) await askRemove({ diagram }, ids, cases, uri);
}

/** Ids que no se suben a general al guardar: su nodo se borró, o se cerró la pregunta de vincular. */
const declined = new Set<string>();

/**
 * Todo caso de uso y actor de los proyectos (de sus diagramas de casos de uso y de los nodos fuente de verdad) tiene su
 * instancia en "Nodos": se crean las que falten, también las de archivos creados fuera del editor. Uno con el mismo
 * nombre que otro general no se crea aquí: al guardar su diagrama se pregunta si es el mismo.
 */
async function syncNodes(): Promise<void> {
      const files = await vscode.workspace.findFiles(`**/${PROJECT_FOLDER}/**/*.{use-case,uml}.tad`, EXCLUDE, 5000);
      // Por proyecto (la carpeta de su `.tad`); no los de carpetas ocultas (copias de trabajo de otras herramientas).
      const projects = new Map<string, vscode.Uri[]>();
      for (const uri of files) {
            const root = uri.path.slice(0, uri.path.lastIndexOf(`/${PROJECT_FOLDER}/`));
            const inside = vscode.workspace.asRelativePath(uri.with({ path: root }), false);
            if (generalUseCaseId(uri) || /(?:^|\/)\.[^./]/.test(inside)) continue;
            projects.set(root, [...projects.get(root) ?? [], uri]);
      }
      let added = 0;
      for (const uris of projects.values()) {
            const found = new Map<string, UseCase>();
            for (const uri of uris) {
                  const lines = (await readCode(uri)).code.split(/\r?\n/).filter(line => line.trim());
                  // De un nodo, solo su elemento (el de una clase no es un caso); de un diagrama, todos.
                  for (const line of isNodeFile(uri) ? lines.slice(0, 1) : lines) {
                        const useCase = useCaseOfLine(line);
                        if (useCase && !found.has(useCase.id)) found.set(useCase.id, useCase);
                  }
            }
            if (!found.size) continue;
            const generals = await generalUseCases(uris[0]);
            const same = (a: UseCase, b: UseCase) => (a.kind ?? 'usecase') === (b.kind ?? 'usecase') && a.label.trim().toLowerCase() === b.label.trim().toLowerCase();
            for (const useCase of found.values()) {
                  if (declined.has(useCase.id) || generals.some(general => general.id === useCase.id || same(general, useCase))) continue;
                  if (!await promoteUseCase(useCase, uris[0])) continue;
                  generals.push({ ...useCase, uri: uris[0] });
                  added++;
            }
      }
      if (added) log.info(`Casos de uso: ${added} instancia(s) nuevas en "Nodos"`);
}

export function registerUseCaseLinks(): vscode.Disposable {
      const known = new Map<string, Map<string, string>>();
      const timers = new Map<string, ReturnType<typeof setTimeout>>();
      // Un nodo suelto que no es general puede ser la fuente de verdad de un caso o actor (si no, no tiene casos).
      const isSource = (uri: vscode.Uri) => isNodeFile(uri) && insideTad(uri) && !generalUseCaseId(uri);
      const watched = (uri: vscode.Uri) => !!useCaseDiagramName(uri) || !!generalUseCaseId(uri) || isSource(uri);
      let syncing: ReturnType<typeof setTimeout> | undefined;
      const syncSoon = (delay = 1500) => { clearTimeout(syncing); syncing = setTimeout(() => void syncNodes().catch(error => log.warn(`Casos de uso: ${error}`)), delay); };
      const watcher = vscode.workspace.createFileSystemWatcher(`**/${PROJECT_FOLDER}/**/*.{use-case,uml}.tad`, false, false, true);
      syncSoon(3000);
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
      // Un caso creado en un diagrama de casos de uso pasa solo a "Casos de uso" (su caso general, nada más). Al
      // guardar, para no crear casos a medio escribir. Si ya hay uno general con el mismo nombre, se pregunta.
      const created = async (document: vscode.TextDocument) => {
            if (!useCaseDiagramName(document.uri)) return;
            const key = document.uri.toString();
            const before = saved.get(key), after = casesIn(document);
            if (!after) return;
            saved.set(key, after);
            // Todos los que aún no tienen nodo general, no solo los nuevos: un caso que ya estaba en el diagrama
            // (p. ej. de una versión que no conocía su tipo) también pasa a su carpeta.
            for (const [id, label] of after) {
                  if (declined.has(id) || await generalUseCase(id, document.uri)) continue;
                  // El id de un caso general cambió en el código (mismo nombre): es ese caso, no uno nuevo.
                  const renamedFrom = before ? [...before].find(([other, name]) => name === label && !after.has(other)) : undefined;
                  if (renamedFrom && await generalUseCase(renamedFrom[0], document.uri)) continue;
                  const kind = kindsIn(document).get(id) ?? 'usecase';
                  const generals = await generalUseCases(document.uri, kind);
                  const same = generals.find(general => general.label.trim().toLowerCase() === label.trim().toLowerCase());
                  if (same) {
                        const link = 'Vincular con el existente', create = 'Crear uno nuevo';
                        const answer = await vscode.window.showWarningMessage(`Ya hay un caso de uso general "${same.label}". ¿Vincular con ese?`, {
                              modal: true,
                              detail: `El caso ${id} que creaste en ${path.posix.basename(document.uri.path)} pasará a ser ese caso general (id ${same.id}). Con "Crear uno nuevo" quedan dos casos generales distintos.`,
                        }, link, create);
                        if (answer === undefined) { declined.add(id); continue; }
                        if (answer === link) { await linkToGeneral(document.uri, id, same); continue; }
                  }
                  const node = await promoteUseCase({ id, label, kind }, document.uri);
                  if (node) log.info(`Casos de uso: ${label} (${id}) pasa a "${GENERAL_KINDS.find(item => item.kind === kind)?.title}" del proyecto`);
            }
      };
      vscode.workspace.textDocuments.forEach(remember);

      const changed = async (document: vscode.TextDocument) => {
            const key = document.uri.toString();
            const before = known.get(key), after = casesIn(document);
            if (!after) return;
            known.set(key, after);
            if (!before) return;
            // Un caso general editado en su nodo: su nombre, en todos lados.
            const general = generalUseCaseId(document.uri);
            if (general) {
                  const label = after.get(general);
                  if (label !== undefined && label !== before.get(general)) await propagateLabel(general, label, document.uri, document.uri);
                  return;
            }
            // Su fuente de verdad: lo mismo.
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
            watcher.onDidCreate(() => syncSoon()),
            watcher.onDidChange(() => syncSoon()),
            { dispose: () => clearTimeout(syncing) },
            vscode.workspace.onDidOpenTextDocument(remember),
            vscode.workspace.onDidSaveTextDocument(document => void created(document).catch(error => log.warn(`Casos de uso: ${error}`))),
            vscode.workspace.onDidChangeTextDocument(event => {
                  const document = event.document, key = document.uri.toString();
                  if (!watched(document.uri) || !event.contentChanges.length) return;
                  clearTimeout(timers.get(key));
                  timers.set(key, setTimeout(() => { timers.delete(key); void changed(document).catch(error => log.warn(`Casos de uso: ${error}`)); }, 800));
            }),
            vscode.workspace.onDidRenameFiles(async event => {
                  for (const { oldUri, newUri } of event.files) {
                        known.delete(oldUri.toString());
                        // Un diagrama de casos de uso: los vínculos `diagrama.caso` lo siguen.
                        const from = useCaseDiagramName(oldUri), to = useCaseDiagramName(newUri);
                        if (from && to && from !== to) await editAll(await linkedGantts({ diagram: from }, newUri), code => relinkSections(code, { diagram: from }, { diagram: to })).catch(() => 0);
                        // Un caso general: su id es el nombre del archivo; cambia en su nodo, los diagramas y los Gantt.
                        const oldId = generalUseCaseId(oldUri), newId = generalUseCaseId(newUri);
                        if (!oldId || !newId || oldId === newId) continue;
                        await renameIdIn(newUri, oldId, newId);
                        for (const item of [...await diagramsWith(oldId, newUri), ...(await sourceNodes(newUri)).filter(source => source.id === oldId)]) await renameIdIn(item.uri, oldId, newId);
                        await editAll(await linkedGantts({}, newUri), code => relinkSections(code, {}, { ids: new Map([[oldId, newId]]) }));
                        // Los diagramas que viven en el caso: su carpeta pasa al nuevo id, y sus vínculos con ella.
                        const fromFolder = ownedFolder(oldUri), toFolder = ownedFolder(newUri);
                        if (await vscode.workspace.fs.stat(fromFolder).then(() => true, () => false)) {
                              const oldLink = await linkPath(newUri, fromFolder), newLink = await linkPath(newUri, toFolder);
                              await vscode.workspace.fs.rename(fromFolder, toFolder).then(undefined, error => log.warn(`Carpeta del caso ${oldId}: ${error}`));
                              if (oldLink && newLink) await editContents(newUri, contents => relinked(contents, oldLink, newLink));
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
