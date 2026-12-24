import * as vscode from 'vscode';
import { rootPath } from './folder-link';
import { childDiagramsFolder, insideTad, realOf } from './tad-project';
import { typeFromFileName } from './diagram-types';
import { resolveEntry, sourcePath } from './sql-source';
import { CLASS_FILES_KEY, classFilesEntries } from './class-paths';
import { LINKED_DIAGRAMS_KEY, linkedDiagramsOf } from './linked-diagrams';
import { replaceDocument } from './diagram-editor';

/**
 * Mover o renombrar no rompe los vínculos de los diagramas. `"root"` (diagramas de carpetas), `"source"` (diagramas
 * SQL) y `"classFiles"` (el archivo de cada clase, ver class-paths.ts) son rutas relativas al .tad:
 * `"linkedDiagrams"` (el diagrama de cada carpeta, ver linked-diagrams.ts), también.
 * - si se mueve el diagrama (o la carpeta que lo tiene), se reescriben para que sigan apuntando a lo mismo;
 * - si se mueve lo vinculado (una carpeta o un archivo de código), apuntan a su nueva ruta.
 */
type Move = { from: vscode.Uri; to: vscode.Uri };
const DIAGRAM = /\.(tad|tadiagram)$/i;
const EXCLUDE = '**/{node_modules,target,build,out,dist,bin,.git,.gradle,.idea}/**';

export function registerLinkFollow(): vscode.Disposable {
      // Uno detrás de otro: mover un diagrama mueve también su carpeta, y los dos avisos tocan los mismos archivos.
      let last: Promise<unknown> = Promise.resolve();
      return vscode.workspace.onDidRenameFiles(event => { last = last.then(() => followRenames(event)).catch(() => undefined); });
}

async function followRenames(event: vscode.FileRenameEvent): Promise<void> {
      const moves: Move[] = event.files.map(({ oldUri, newUri }) => ({ from: oldUri, to: newUri }));
      // Los diagramas de dentro de un diagrama movido o renombrado van con él (su carpeta `X.<tipo>.diagrams`).
      const carry = new vscode.WorkspaceEdit();
      const carried: Move[] = [];
      for (const { from, to } of moves) {
            if (!DIAGRAM.test(from.path) || !DIAGRAM.test(to.path)) continue;
            const old = childDiagramsFolder(from), next = childDiagramsFolder(to);
            const exists = (uri: vscode.Uri) => vscode.workspace.fs.stat(uri).then(() => true, () => false);
            if (old.toString() !== next.toString() && await exists(old) && !await exists(next)) { carry.renameFile(old, next); carried.push({ from: old, to: next }); }
      }
      if (carried.length && await vscode.workspace.applyEdit(carry)) moves.push(...carried);
      // (Los de la carpeta que va con él tienen su propio aviso, el de ese cambio: aquí no se tocan.)
      const inCarried = (uri: vscode.Uri) => carried.some(({ to }) => uri.path.startsWith(`${to.path}/`));
      // Los diagramas movidos (sueltos, o dentro de una carpeta movida): de dónde vienen.
      const movedDiagrams = new Map<string, vscode.Uri>();
      for (const { from, to } of moves.filter(move => !carried.includes(move))) {
            if (DIAGRAM.test(to.path)) { movedDiagrams.set(to.toString(), from); continue; }
            const inside = await vscode.workspace.findFiles(new vscode.RelativePattern(to, '**/*.{tad,tadiagram}'), undefined, 2000).then(found => found, () => [] as vscode.Uri[]);
            for (const uri of inside) movedDiagrams.set(uri.toString(), from.with({ path: from.path + uri.path.slice(to.path.length) }));
      }
      for (const [diagram, from] of movedDiagrams) await follow(from, vscode.Uri.parse(diagram), moves).catch(() => undefined);
      // Lo vinculado se movió (código, carpetas u otros diagramas): los diagramas que lo nombran.
      const all = await vscode.workspace.findFiles('**/*.{tad,tadiagram}', EXCLUDE, 20000).then(found => found, () => [] as vscode.Uri[]);
      for (const diagram of all) {
            if (movedDiagrams.has(diagram.toString()) || inCarried(diagram)) continue;
            await follow(diagram, diagram, moves).catch(() => undefined);
      }
}

/** Dónde quedó `uri` tras los movimientos (ella misma o una carpeta que la contiene). */
function moved(uri: vscode.Uri, moves: readonly Move[]): vscode.Uri {
      const key = uri.path.toLowerCase();
      for (const { from, to } of moves) {
            const old = from.path.toLowerCase();
            if (key === old || key.startsWith(`${old}/`)) return to.with({ path: to.path + uri.path.slice(from.path.length) });
      }
      return uri;
}

const absolute = (entry: string) => /^[A-Za-z]:[\\/]|^\\\\|^[a-z][\w+.-]+:\/\//i.test(entry);

async function follow(oldDiagram: vscode.Uri, diagram: vscode.Uri, moves: readonly Move[]): Promise<void> {
      const raw = vscode.workspace.textDocuments.find(document => document.uri.toString() === diagram.toString())?.getText()
            ?? await vscode.workspace.fs.readFile(diagram).then(bytes => new TextDecoder().decode(bytes), () => '');
      const folderDiagram = /\.folder\.tad$/i.test(diagram.path) || /"type"\s*:\s*"folder"/.test(raw);
      // Sin vínculos que seguir: ni se abre (cuando se mueve código se revisan muchos diagramas).
      if (!/"(?:root|source|classFiles|linkedDiagrams)"/.test(raw) && !folderDiagram) return;
      let json: Record<string, unknown>;
      try { json = JSON.parse(raw) as Record<string, unknown>; } catch { return; }
      if (!json || typeof json !== 'object') return;
      const next = relinkedJson(json, oldDiagram, diagram, moves);
      if (JSON.stringify(next) === JSON.stringify(json)) return;
      const document = await vscode.workspace.openTextDocument(diagram);
      // Recién movido, VS Code puede darlo por modificado con lo mismo que hay en el disco: eso no son cambios sin guardar.
      const dirty = document.isDirty && document.getText() !== await vscode.workspace.fs.readFile(diagram).then(bytes => new TextDecoder().decode(bytes), () => undefined);
      await replaceDocument(document, next, () => undefined);
      if (!dirty) await document.save();
}

/**
 * El JSON de un diagrama que estaba en `oldDiagram` escrito para `diagram`: sus rutas (`root`, `source`, `classFiles`,
 * `linkedDiagrams`) siguen apuntando a lo mismo, o a donde quedó tras `moves`. Sin movimientos sirve para copiar un
 * diagrama a otra carpeta (ver diagram-instances.ts).
 */
export function relinkedJson(json: Record<string, unknown>, oldDiagram: vscode.Uri, diagram: vscode.Uri, moves: readonly Move[] = []): Record<string, unknown> {
      const relink = (entry: string, write: (diagram: vscode.Uri, target: vscode.Uri) => string) => absolute(entry) ? entry : write(diagram, moved(resolveEntry(oldDiagram, entry), moves));
      const next: Record<string, unknown> = { ...json };
      if (typeof json['root'] === 'string' && json['root'].trim()) next['root'] = relink(json['root'].trim(), rootPath);
      if (typeof json['source'] === 'string' && json['source'].trim()) next['source'] = relink(json['source'].trim(), sourcePath);
      else if (Array.isArray(json['source'])) next['source'] = json['source'].map(entry => typeof entry === 'string' && entry.trim() ? relink(entry.trim(), sourcePath) : entry);
      const classFiles = classFilesEntries(json);
      if (Object.keys(classFiles).length) next[CLASS_FILES_KEY] = { ...(json[CLASS_FILES_KEY] as object), ...Object.fromEntries(Object.entries(classFiles).map(([name, entry]) => [name, relink(entry, sourcePath)])) };
      const linkedDiagrams = linkedDiagramsOf(json);
      if (Object.keys(linkedDiagrams).length) next[LINKED_DIAGRAMS_KEY] = Object.fromEntries(Object.entries(linkedDiagrams).map(([id, entry]) => [id, relink(entry, rootPath)]));
      // Un diagrama de carpetas del proyecto sin `"root"` está vinculado a su carpeta por dónde está (`.tad/src` → `src`):
      // si ahora está en otro sitio, esa carpeta pasa a guardarse en `"root"`, para que siga vinculado a ella.
      const typed = (typeFromFileName(diagram) ?? json['type']) === 'folder';
      if (typed && !(typeof json['root'] === 'string' && json['root'].trim()) && insideTad(oldDiagram) && oldDiagram.toString() !== diagram.toString()) {
            const linked = moved(realOf(vscode.Uri.joinPath(oldDiagram, '..')), moves);
            const implicit = insideTad(diagram) ? realOf(vscode.Uri.joinPath(diagram, '..')) : undefined;
            if (!implicit || implicit.path.toLowerCase() !== linked.path.toLowerCase()) next['root'] = rootPath(diagram, linked);
      }
      return next;
}
