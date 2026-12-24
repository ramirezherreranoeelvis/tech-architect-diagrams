import * as vscode from 'vscode';
import { log } from './diagram-editor';
import { diagramsDeleted } from './diagram-instances';
import { linkedDiagram, linksIn, ownedFolder, ownsLink, readContents } from './use-case-contents';
import { isGeneralUseCase, isSourceNode, isUseCasesFolder } from './use-cases';
import { useCaseFileDeleted, useCasesOf } from './use-case-links';
import { askRemoveFromDiagrams, classOfFile } from './class-file-sync';
import * as path from 'node:path';
import { selectedInProjects } from './projects-view';
import { resolveEntry, sourceEntries } from './sql-source';
import { PROJECT_FOLDER, childDiagramsFolder, insideTad, mirrorOf, projectOf, readCode } from './tad-project';

/**
 * "Eliminar" (o Supr) en Proyectos, todo a la papelera:
 * - Un diagrama (o nodo suelto): si está vinculado a un .sql, se pregunta si borrar también el SQL; por defecto (Enter) no.
 * - Carpetas y archivos del proyecto: se confirma una vez para todos. Los diagramas de una carpeta borrada (en `.tad`)
 *   se conservan salvo que se elija borrarlos también.
 * Las carpetas del espacio de trabajo y la propia `.tad` no se borran desde aquí.
 */
export const DELETE_DIAGRAM_COMMAND = 'techArchitect.projects.deleteDiagram';

export function registerDeleteDiagram(): vscode.Disposable {
      return vscode.commands.registerCommand(DELETE_DIAGRAM_COMMAND, async (uri?: vscode.Uri, uris?: vscode.Uri[]) => {
            const picked = uris?.length ? uris : uri ? [uri] : selectedInProjects();
            const usable = picked.filter(item => !item.fragment && !isProtected(item));
            if (!usable.length && picked.some(item => !item.fragment)) { void vscode.window.showInformationMessage('Las carpetas del espacio de trabajo y la carpeta .tad no se eliminan desde Proyectos.'); return; }
            const isDiagram = (item: vscode.Uri) => /\.(tad|tadiagram)$/i.test(item.path);
            const others = usable.filter(item => !isDiagram(item));
            if (others.length) await deleteEntries(others);
            for (const target of usable.filter(isDiagram)) await deleteDiagram(target);
      });
}

async function deleteDiagram(diagram: vscode.Uri): Promise<void> {
      const name = path.posix.basename(diagram.path);
      // Un caso de uso general o un diagrama de casos de uso: sus casos, para preguntar luego por los que los usan.
      const cases = isGeneralUseCase(diagram) || /\.use-case\.tad$/i.test(diagram.path) ? useCasesOf((await readCode(diagram)).code) : undefined;
      const sql = await linkedSql(diagram);
      if (sql) {
            // El primer botón es el de Enter: conservar el SQL. Cancelar (Esc) no borra nada.
            const keep = 'No, conservar el SQL';
            const remove = 'Sí, eliminar también el SQL';
            const answer = await vscode.window.showWarningMessage(`¿Eliminar también ${path.posix.basename(sql.path)}?`, {
                  modal: true,
                  detail: `El diagrama ${name} se moverá a la papelera. Está vinculado a ${vscode.workspace.asRelativePath(sql)}: por defecto ese archivo se conserva.`,
            }, keep, remove);
            if (answer === undefined) return;
            await trash(diagram);
            if (answer === remove) await trash(sql);
      } else {
            const source = await isSourceNode(diagram);
            const owned = isGeneralUseCase(diagram) || source ? ownedFolder(diagram) : undefined;
            const inside = owned ? await vscode.workspace.findFiles(new vscode.RelativePattern(owned, '**/*.{tad,tadiagram}')) : [];
            // Los suyos que están en otra carpeta (la de antes, o una oculta de "Nodos"): solo esos archivos.
            const apart: vscode.Uri[] = [];
            for (const link of source ? linksIn(await readContents(diagram)) : []) {
                  const file = await ownsLink(diagram, link) ? await linkedDiagram(diagram, link) : undefined;
                  if (file && !file.path.toLowerCase().startsWith(`${owned!.path.toLowerCase()}/`) && await vscode.workspace.fs.stat(file).then(() => true, () => false)) apart.push(file);
            }
            const ownedCount = inside.length + apart.length;
            const answer = await vscode.window.showWarningMessage(`¿Eliminar ${name}?`, { modal: true, detail: ownedCount ? `Se moverá a la papelera, con ${ownedCount === 1 ? 'el diagrama que vive' : `los ${ownedCount} diagramas que viven`} en este caso de uso.` : 'Se moverá a la papelera.' }, 'Eliminar');
            if (answer !== 'Eliminar') return;
            await trash(diagram);
            if (owned && await vscode.workspace.fs.stat(owned).then(() => true, () => false)) await trash(owned, true);
            for (const file of apart) await trashDiagram(file);
      }
      await pruneEmptyMirror(vscode.Uri.joinPath(diagram, '..'));
      if (cases) await useCaseFileDeleted(diagram, cases);
}

/** Los diagramas que un diagrama tiene dentro (en su carpeta `X.<tipo>.diagrams`). */
export async function diagramsInside(diagram: vscode.Uri): Promise<vscode.Uri[]> {
      return vscode.workspace.findFiles(new vscode.RelativePattern(childDiagramsFolder(diagram), '**/*.{tad,tadiagram}'));
}

/** Un diagrama a la papelera, con los que tiene dentro (quien llama ya preguntó). */
export async function trashDiagram(diagram: vscode.Uri): Promise<void> {
      await trash(diagram);
      const inside = childDiagramsFolder(diagram);
      if (await vscode.workspace.fs.stat(inside).then(() => true, () => false)) await trash(inside, true);
      await pruneEmptyMirror(vscode.Uri.joinPath(diagram, '..'));
}

/** Carpetas del espacio de trabajo y la carpeta `.tad` de un proyecto: no se borran desde Proyectos. */
function isProtected(uri: vscode.Uri): boolean {
      const same = (other: vscode.Uri) => other.toString().toLowerCase() === uri.toString().toLowerCase();
      return (vscode.workspace.workspaceFolders ?? []).some(folder => same(folder.uri)) || path.posix.basename(uri.path) === PROJECT_FOLDER || isUseCasesFolder(uri);
}

/** Carpetas y archivos (no diagramas): una confirmación para todos; con diagramas en `.tad`, se ofrece borrarlos también. */
async function deleteEntries(targets: vscode.Uri[]): Promise<void> {
      const items: { uri: vscode.Uri; folder: boolean; mirror?: vscode.Uri }[] = [];
      for (const uri of targets) {
            const stat = await vscode.workspace.fs.stat(uri).then(value => value, () => undefined);
            if (!stat) continue;
            const folder = (stat.type & vscode.FileType.Directory) !== 0;
            let mirror: vscode.Uri | undefined;
            if (folder && !insideTad(uri)) {
                  const project = await projectOf(uri);
                  const candidate = project ? mirrorOf(project, uri) : undefined;
                  const entries = candidate ? await vscode.workspace.fs.readDirectory(candidate).then(value => value, () => undefined) : undefined;
                  if (candidate && entries?.length) mirror = candidate;
            }
            items.push({ uri, folder, mirror });
      }
      if (!items.length) return;
      const names = items.map(item => `${path.posix.basename(item.uri.path)}${item.folder ? '/' : ''}`);
      const title = items.length === 1 ? `¿Eliminar ${names[0]}?` : `¿Eliminar ${items.length} elementos?`;
      const withFolders = items.some(item => item.folder);
      const mirrors = items.filter(item => item.mirror);
      const detail = [
            items.length > 1 ? names.join(', ') : '',
            `Se moverá${items.length > 1 ? 'n' : ''} a la papelera${withFolders ? ', con todo su contenido' : ''}.`,
            mirrors.length ? `Tiene${mirrors.length > 1 ? 'n' : ''} diagramas en ${PROJECT_FOLDER}: por defecto se conservan.` : '',
      ].filter(Boolean).join('\n\n');
      // Primer botón = Enter. Con diagramas, Enter borra la carpeta pero los conserva.
      const remove = 'Eliminar';
      const removeAll = 'Eliminar también sus diagramas';
      const answer = await vscode.window.showWarningMessage(title, { modal: true, detail }, ...(mirrors.length ? [remove, removeAll] : [remove]));
      if (answer === undefined) return;
      const classes: string[] = [];
      for (const item of items) {
            try { await trash(item.uri, item.folder); }
            catch (error) { void vscode.window.showErrorMessage(`No se pudo eliminar ${vscode.workspace.asRelativePath(item.uri)}: ${(error as Error).message}`); continue; }
            // Un diagrama con diagramas dentro: se van con él.
            if (!item.folder && /\.(tad|tadiagram)$/i.test(item.uri.path)) {
                  const inside = childDiagramsFolder(item.uri);
                  if (await vscode.workspace.fs.stat(inside).then(() => true, () => false)) await trash(inside, true).catch(() => undefined);
            }
            // Un archivo de clase: luego se pregunta si quitarla también de los diagramas que la usan.
            const name = item.folder ? undefined : classOfFile(item.uri);
            if (name) classes.push(name);
            if (answer === removeAll && item.mirror) {
                  await trash(item.mirror, true).catch(() => undefined);
                  await pruneEmptyMirror(vscode.Uri.joinPath(item.mirror, '..'));
            }
      }
      if (classes.length) await askRemoveFromDiagrams(classes, items[0].uri);
}

/** El .sql vinculado (`"source"` con un solo archivo que existe), si lo hay. */
async function linkedSql(diagram: vscode.Uri): Promise<vscode.Uri | undefined> {
      try {
            const json = JSON.parse(new TextDecoder().decode(await vscode.workspace.fs.readFile(diagram))) as Record<string, unknown>;
            const entries = sourceEntries(json);
            if (entries?.length !== 1 || /[*?]/.test(entries[0])) return undefined;
            const file = resolveEntry(diagram, entries[0]);
            if (!/\.sql$/i.test(file.path)) return undefined;
            return await vscode.workspace.fs.stat(file).then(() => file, () => undefined);
      } catch {
            return undefined;
      }
}

/** A la papelera, cerrando antes sus pestañas (las de todo lo que hay dentro, si es una carpeta). */
async function trash(uri: vscode.Uri, folder = false): Promise<void> {
      await moveToTrash(uri, folder);
      // Instancias: lo borrado sale del índice y una fuente de verdad borrada pasa a su primera instancia.
      await diagramsDeleted(uri).catch(error => log.warn(`Instancias: ${error}`));
}

async function moveToTrash(uri: vscode.Uri, folder = false): Promise<void> {
      const target = uri.toString();
      const tabs = vscode.window.tabGroups.all.flatMap(group => group.tabs).filter(tab => {
            const input = tab.input;
            if (!(input instanceof vscode.TabInputText || input instanceof vscode.TabInputCustom)) return false;
            const opened = input.uri.toString();
            return opened === target || folder && opened.startsWith(`${target}/`);
      });
      if (tabs.length) await vscode.window.tabGroups.close(tabs, true);
      await vscode.workspace.fs.delete(uri, { useTrash: true, recursive: folder });
}

/** Las carpetas de `.tad` que quedaron vacías se quitan (hasta el propio `.tad`, que se conserva). */
async function pruneEmptyMirror(folder: vscode.Uri): Promise<void> {
      for (let current = folder; insideTad(current) && path.posix.basename(current.path) !== PROJECT_FOLDER; current = vscode.Uri.joinPath(current, '..')) {
            const entries = await vscode.workspace.fs.readDirectory(current).then(value => value, () => undefined);
            if (!entries || entries.length) return;
            await vscode.workspace.fs.delete(current, { recursive: false, useTrash: false });
      }
}
