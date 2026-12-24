import * as vscode from 'vscode';
import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * La carpeta de un caso de uso o actor (fuente de verdad). Un caso sin nada es solo su archivo; al tener diagramas pasa
 * a una carpeta con su nombre:
 *
 * ```
 * .tad/src/pagar.uml.tad              ← sin diagramas
 *
 * .tad/src/pagar/                     ← con diagramas
 *   pagar.uml.tad                       el caso
 *   diagrams/pagar.sequence.tad         los suyos (fuente de verdad)
 *   .vinculos.json                      los vinculados, que viven en otro sitio (solo si hay)
 * ```
 *
 * En Proyectos esa carpeta no se ve: es una sola fila, el caso, con sus diagramas dentro.
 */
export const CASE_DIAGRAMS = 'diagrams';
export const CASE_LINKS = '.vinculos.json';

const CASE_CODE = /^\s*(?:usecaseBusiness|usecase|use-case|caso|actorBusiness|actor)\s/i;
const KEEP = 1000;
/** Lo mirado hace un momento (el árbol pregunta por las mismas carpetas muchas veces). */
const recent = new Map<string, { node?: string; at: number }>();
/** Las que fueron carpeta de un caso y ya no están (se movieron): lo que venía de ellas se sigue entendiendo. */
const gone = new Map<string, string>();

/** Olvida lo mirado: algo se movió. */
export const clearCaseFolders = (): void => recent.clear();

function look(folder: vscode.Uri): string | undefined {
      const parts = folder.path.split('/');
      const tad = parts.lastIndexOf('.tad');
      const name = parts.at(-1)!;
      if (folder.scheme !== 'file' || tad < 0 || tad === parts.length - 1 || /\.(?:tad|tadiagram|diagrams)$/i.test(name)) return undefined;
      let entries: fs.Dirent[];
      try { entries = fs.readdirSync(folder.fsPath, { withFileTypes: true }); } catch { return gone.get(folder.path); }
      const node = entries.find(entry => entry.isFile() && entry.name.toLowerCase() === `${name}.uml.tad`.toLowerCase());
      if (!node) return undefined;
      // Con otros diagramas o carpetas es una carpeta normal del proyecto, que además tiene ese caso.
      const own = (entry: fs.Dirent) => entry === node || (entry.isDirectory() ? entry.name === CASE_DIAGRAMS : !/\.(?:tad|tadiagram)$/i.test(entry.name));
      if (!entries.every(own)) return undefined;
      const filled = entries.some(entry => entry.name === CASE_LINKS || entry.isDirectory());
      if (!filled && fs.existsSync(folder.with({ path: [...parts.slice(0, tad), ...parts.slice(tad + 1)].join('/') }).fsPath)) return undefined;
      const file = vscode.Uri.joinPath(folder, node.name);
      try {
            const code = (JSON.parse(fs.readFileSync(file.fsPath, 'utf8')) as Record<string, unknown>)['code'];
            if (typeof code !== 'string' || !CASE_CODE.test(code)) return undefined;
      } catch { return undefined; }
      gone.set(folder.path, file.path);
      return file.path;
}

/** El caso (su nodo) cuya carpeta es `folder`, si lo es. */
export function caseOfFolder(folder: vscode.Uri): vscode.Uri | undefined {
      const known = recent.get(folder.path);
      let node = known && Date.now() - known.at < KEEP ? known.node : undefined;
      if (!known || Date.now() - known.at >= KEEP) { node = look(folder); recent.set(folder.path, { node, at: Date.now() }); }
      return node === undefined ? undefined : folder.with({ path: node, fragment: '' });
}

/** La carpeta de un caso, si ya la tiene. */
export function caseFolderOf(node: vscode.Uri): vscode.Uri | undefined {
      if (!/\.uml\.tad$/i.test(node.path)) return undefined;
      const folder = node.with({ path: path.posix.dirname(node.path), fragment: '' });
      return caseOfFolder(folder)?.path.toLowerCase() === node.path.toLowerCase() ? folder : undefined;
}

/** Lo que se mueve o se borra al mover o borrar lo que se ve en el árbol: de un caso con carpeta, su carpeta entera. */
export const wholeOf = (uri: vscode.Uri): vscode.Uri => (!uri.fragment && caseFolderOf(uri)) || uri;

/** El caso de un diagrama que vive en él (en su carpeta `diagrams`). */
export function caseOfDiagram(diagram: vscode.Uri): vscode.Uri | undefined {
      const folder = path.posix.dirname(diagram.path);
      return path.posix.basename(folder) === CASE_DIAGRAMS ? caseOfFolder(diagram.with({ path: path.posix.dirname(folder), fragment: '' })) : undefined;
}

/** Las partes de una ruta de `.tad` (tras `.tad`) sin las carpetas de casos ni su `diagrams`: lo que hay de verdad en el proyecto. */
export function withoutCaseFolders(uri: vscode.Uri, tad: number): string[] {
      const parts = uri.path.split('/');
      const kept: string[] = [];
      let inCase = false;
      for (let index = tad + 1; index < parts.length; index++) {
            if (inCase && parts[index] === CASE_DIAGRAMS) { inCase = false; continue; }
            inCase = !!caseOfFolder(uri.with({ path: parts.slice(0, index + 1).join('/'), fragment: '' }));
            if (!inCase) kept.push(parts[index]);
      }
      return kept;
}

/** Va antes que los demás avisos de cambio de nombre: lo mirado antes de mover ya no vale. */
export function registerCaseFolders(): vscode.Disposable {
      void vscode.workspace.findFiles('**/.tad/**/*.uml.tad', '**/{node_modules,target,build,out,dist,.git}/**', 5000)
            .then(files => files.forEach(file => caseFolderOf(file)), () => undefined);
      return vscode.Disposable.from(
            vscode.workspace.onDidRenameFiles(clearCaseFolders),
            vscode.workspace.onDidDeleteFiles(clearCaseFolders),
      );
}
