import * as vscode from 'vscode';
import * as path from 'node:path';
import { DIAGRAM_EXTENSION, NEW_DIAGRAMS } from './diagram-types';
import { sourcePath } from './sql-source';
import { pickLanguages } from './class-languages';
import { readCodeFile } from './code-files';
import { readsMembers } from './source-config';
import { classFilesFor } from './class-paths';
import { withoutCaseFolders } from './case-folder';
import { readNode } from './project-nodes';

/** Diagramas cuyo código es SQL: en un proyecto, el .sql se crea en la carpeta real y el diagrama queda vinculado. */
export const SQL_TYPES = ['er-mysql', 'er-postgresql', 'er-sqlserver'];

/**
 * Proyecto diagrama: una carpeta `.tad` (como `.vscode`, pero de diagramas) marca dónde empieza. El
 * proyecto es la carpeta que la contiene, con todo lo que hay dentro; `.tad` es una copia de su
 * estructura solo para los diagramas y los nodos sueltos.
 *
 * ```
 * mi-app/
 *   src/modelo/Usuario.java
 *   .tad/
 *     mi-app.tad                       ← el proyecto: { "name": "mi-app", "version": 1 }
 *     src/modelo/clases.class.tad      ← un diagrama del proyecto (creado sobre src/modelo)
 *     src/modelo/Usuario.uml.tad       ← un nodo suelto UML, para arrastrarlo a los diagramas
 *     src/pagar/pagar.uml.tad          ← un caso de uso con diagramas: su carpeta (ver case-folder.ts)
 * ```
 *
 * Puede haber otro `.tad` dentro (p. ej. `mi-app/backend/.tad`): un diagrama del proyecto se crea en el
 * `.tad` más cercano hacia arriba. En "Proyectos" (TechArchitect) `.tad` no se ve: sus diagramas y nodos
 * aparecen sobre las carpetas reales.
 */
export const PROJECT_FOLDER = '.tad';
/** Nodo suelto: `<nombre>.uml.tad`, un diagrama de un solo elemento (su `"type"` dice cuál). */
export const NODE_SUFFIX = '.uml.tad';

export interface ProjectManifest {
      name: string;
      version: number;
}

/** Un proyecto diagrama: la carpeta del proyecto y su `.tad`. */
export interface TadProject {
      root: vscode.Uri;
      tad: vscode.Uri;
}

/** Si la ruta está dentro de una carpeta `.tad` (o es una). */
export function insideTad(uri: vscode.Uri): boolean {
      return uri.path.split('/').includes(PROJECT_FOLDER);
}

export function isNodeFile(uri: vscode.Uri): boolean {
      return uri.path.toLowerCase().endsWith(NODE_SUFFIX);
}

/** Lo que una ruta de `.tad` representa en el proyecto real: `p/.tad/src/x` → `p/src/x` (igual si no está en `.tad`). */
export function realOf(uri: vscode.Uri): vscode.Uri {
      const parts = uri.path.split('/');
      const index = parts.lastIndexOf(PROJECT_FOLDER);
      // Los diagramas de dentro de otro (`X.sequence.diagrams/…`) están sobre la misma carpeta real que él.
      // (Y la carpeta de un caso de uso no es una carpeta del proyecto: el caso y lo suyo están sobre la que la contiene.)
      return index < 0 ? uri : uri.with({ path: [...parts.slice(0, index), ...withoutCaseFolders(uri, index).filter(part => !CHILD_FOLDER.test(part))].join('/') || '/' });
}

/** Si es un diagrama del proyecto (en `.tad`, no un nodo suelto): puede tener diagramas dentro. */
export function isProjectDiagram(uri: vscode.Uri): boolean {
      return !uri.fragment && insideTad(uri) && /\.(tad|tadiagram)$/i.test(uri.path) && !isNodeFile(uri);
}

/** La carpeta de los diagramas de dentro de un diagrama del proyecto: `X.sequence.tad` → `X.sequence.diagrams`, a su lado. */
export function childDiagramsFolder(diagram: vscode.Uri): vscode.Uri {
      return diagram.with({ path: `${diagram.path.replace(/\.(tad|tadiagram)$/i, '')}${CHILD_SUFFIX}`, fragment: '' });
}

/** El diagrama dueño de una carpeta `X.sequence.diagrams` (si es de las suyas), de entre los nombres de su carpeta. */
export function childFolderOwner(folderName: string, siblings: readonly string[]): string | undefined {
      if (!CHILD_FOLDER.test(folderName)) return undefined;
      const base = folderName.slice(0, -CHILD_SUFFIX.length).toLowerCase();
      return siblings.find(name => name.toLowerCase() === `${base}.tad` || name.toLowerCase() === `${base}.tadiagram`);
}

const CHILD_SUFFIX = '.diagrams';
const CHILD_FOLDER = /.\.diagrams$/i;

/** El proyecto de una ruta: el `.tad` más cercano hacia arriba (sin salir del espacio de trabajo). */
export async function projectOf(target: vscode.Uri): Promise<TadProject | undefined> {
      const parts = target.path.split('/');
      const inside = parts.lastIndexOf(PROJECT_FOLDER);
      if (inside > 0) {
            const root = target.with({ path: parts.slice(0, inside).join('/'), fragment: '' });
            return { root, tad: vscode.Uri.joinPath(root, PROJECT_FOLDER) };
      }
      const top = vscode.workspace.getWorkspaceFolder(target)?.uri;
      for (let folder = target.with({ fragment: '' }); ;) {
            const tad = vscode.Uri.joinPath(folder, PROJECT_FOLDER);
            if (await isDirectory(tad)) return { root: folder, tad };
            const parent = vscode.Uri.joinPath(folder, '..');
            if (!top || samePath(folder, top) || parent.path === folder.path) return undefined;
            folder = parent;
      }
}

/** La carpeta de `.tad` que corresponde a una carpeta del proyecto (`src/modelo` → `.tad/src/modelo`). */
export function mirrorOf(project: TadProject, folder: vscode.Uri): vscode.Uri {
      if (insideTad(folder)) return folder;
      const relative = path.posix.relative(project.root.path, folder.path);
      return relative ? vscode.Uri.joinPath(project.tad, ...relative.split('/')) : project.tad;
}

export async function readManifest(tad: vscode.Uri): Promise<ProjectManifest> {
      const fallback = { name: path.posix.basename(path.posix.dirname(tad.path)), version: 1 };
      const entries = await vscode.workspace.fs.readDirectory(tad).then(value => value, () => [] as [string, vscode.FileType][]);
      for (const [name, type] of entries) {
            if (!(type & vscode.FileType.File) || !name.toLowerCase().endsWith(DIAGRAM_EXTENSION) || /\.[A-Za-z-]+\.tad$/i.test(name)) continue;
            try {
                  const value = JSON.parse(new TextDecoder().decode(await vscode.workspace.fs.readFile(vscode.Uri.joinPath(tad, name)))) as Partial<ProjectManifest>;
                  if (typeof value.name === 'string' && value.name.trim()) return { name: value.name.trim(), version: typeof value.version === 'number' ? value.version : 1 };
            } catch { /* no es el del proyecto */ }
      }
      return fallback;
}

/** "Proyecto diagrama → Nuevo proyecto": crea `.tad/<nombre>.tad` en la carpeta elegida. */
export async function createProject(folder: vscode.Uri): Promise<TadProject | undefined> {
      const tad = vscode.Uri.joinPath(folder, PROJECT_FOLDER);
      if (await isDirectory(tad)) { void vscode.window.showWarningMessage(`${vscode.workspace.asRelativePath(folder)} ya es un proyecto diagrama (tiene .tad).`); return undefined; }
      const name = await vscode.window.showInputBox({
            title: 'Nuevo proyecto diagrama',
            prompt: `Se creará ${PROJECT_FOLDER}/<nombre>${DIAGRAM_EXTENSION} en ${vscode.workspace.asRelativePath(folder)}: el proyecto es esa carpeta y todo lo que contiene`,
            value: path.posix.basename(folder.path),
            validateInput: value => {
                  const clean = value.trim();
                  if (!clean) return 'Escribe un nombre.';
                  return /[\\/:*?"<>|.]/.test(clean) ? 'El nombre no puede tener \\ / : * ? " < > | ni puntos.' : undefined;
            },
      });
      if (name === undefined) return undefined;
      await vscode.workspace.fs.createDirectory(tad);
      await writeText(vscode.Uri.joinPath(tad, `${name.trim()}${DIAGRAM_EXTENSION}`), `${JSON.stringify({ name: name.trim(), version: 1 } satisfies ProjectManifest, null, 2)}\n`);
      return { root: folder, tad };
}

/** El proyecto de la carpeta; si no tiene, se ofrece crearlo en ella. */
async function projectOrCreate(folder: vscode.Uri): Promise<TadProject | undefined> {
      const project = await projectOf(folder);
      if (project) return project;
      const create = 'Crear proyecto aquí';
      const answer = await vscode.window.showInformationMessage(`${vscode.workspace.asRelativePath(folder)} no está en un proyecto diagrama (no hay .tad en ella ni más arriba).`, create);
      return answer === create ? createProject(folder) : undefined;
}

/**
 * Un diagrama del proyecto: `<nombre>.<tipo>.tad` en la copia de la carpeta dentro de `.tad` (la carpeta se
 * crea si falta). El de carpetas empieza vacío: se le arrastra lo que se quiera o "Agregar todo". Uno SQL
 * (MySQL, PostgreSQL, SQL Server) crea `<nombre>.sql` en la carpeta real (o usa el que ya hay) y el diagrama
 * queda vinculado a él (`"source"`): muestra lo del .sql y los cambios del lienzo se aplican con "Aplicar cambios".
 */
/**
 * `parent`: un diagrama del proyecto; el nuevo va dentro de él (en su carpeta `X.<tipo>.diagrams`). `owner`: un caso de
 * uso o actor; `current` es la carpeta de sus diagramas (si ya tiene) y `enter` se la da cuando ya hay nombre.
 */
export async function createProjectDiagram(folder: vscode.Uri, type: string, parent?: vscode.Uri, owner?: { name: string; current?: vscode.Uri; enter: () => Promise<vscode.Uri | undefined> }): Promise<vscode.Uri | undefined> {
      const diagram = NEW_DIAGRAMS.find(item => item.type === type);
      const project = diagram && await projectOrCreate(folder);
      if (!diagram || !project) return undefined;
      let target = owner ? owner.current : parent ? childDiagramsFolder(parent) : mirrorOf(project, folder);
      const inCase = owner?.name;
      const where = inCase ? `"${inCase}"` : parent ? `el diagrama ${path.posix.basename(parent.path).replace(/\.(tad|tadiagram)$/i, '')}` : vscode.workspace.asRelativePath(realOf(target!));
      const suggested = inCase ?? diagram.fileName;
      const sql = SQL_TYPES.includes(type);
      const name = await vscode.window.showInputBox({
            title: `Nuevo diagrama del proyecto: ${diagram.title}`,
            prompt: sql ? `Se creará <nombre>.sql en ${where} y el diagrama, vinculado a él, dentro de ${PROJECT_FOLDER}` : `Se creará en ${where} (dentro de ${PROJECT_FOLDER})`,
            value: suggested,
            valueSelection: [0, suggested.length],
            validateInput: async value => {
                  const clean = value.trim();
                  if (!clean) return 'Escribe un nombre.';
                  if (/[\\/:*?"<>|.]/.test(clean)) return 'El nombre no puede tener \\ / : * ? " < > | ni puntos.';
                  return target && await exists(vscode.Uri.joinPath(target, `${clean}.${type}${DIAGRAM_EXTENSION}`)) ? `Ya existe ${clean}.` : undefined;
            },
      });
      if (name === undefined) return undefined;
      const languages = type === 'class' ? await pickLanguages(['java'], 'Lenguajes del diagrama de clases (para crear sus clases)') : undefined;
      if (type === 'class' && !languages) return undefined;
      target = owner ? await owner.enter() : target;
      if (!target) return undefined;
      const uri = vscode.Uri.joinPath(target, `${name.trim()}.${type}${DIAGRAM_EXTENSION}`);
      // Vacío: en un proyecto diagrama lo que se ve sale de lo que se agrega o sincroniza, no de un ejemplo.
      const file: Record<string, unknown> = { code: '' };
      if (languages) file['languages'] = languages;
      // SQL: el código vive en el .sql de la carpeta real (si ya existe, se vincula tal cual; si no, se crea vacío).
      if (sql) {
            const sqlFile = vscode.Uri.joinPath(realOf(target), `${name.trim()}.sql`);
            if (!await exists(sqlFile)) { await vscode.workspace.fs.createDirectory(realOf(target)); await writeText(sqlFile, '\n'); }
            delete file['code'];
            file['source'] = sourcePath(uri, sqlFile);
      }
      await vscode.workspace.fs.createDirectory(target);
      await writeText(uri, `${JSON.stringify(file, null, 2)}\n`);
      return uri;
}

/** Figuras de un nodo suelto UML: su palabra clave y el diagrama en el que se ve (y se edita) solo. */
export const NODE_KINDS: readonly { kind: string; label: string; type: string; code: (name: string) => string }[] = [
      { kind: 'class', label: 'Clase', type: 'class', code: name => `class ${name} {\n}\n` },
      { kind: 'abstract class', label: 'Clase abstracta', type: 'class', code: name => `abstract class ${name} {\n}\n` },
      { kind: 'interface', label: 'Interfaz', type: 'class', code: name => `interface ${name} {\n}\n` },
      { kind: 'enum', label: 'Enumeración', type: 'class', code: name => `enum ${name} {\n}\n` },
      { kind: 'component', label: 'Componente', type: 'component', code: name => `component ${lowerFirst(name)} as '${name}'\n` },
];

/** Casos de uso y actores (de negocio o no) como nodos: fuentes de verdad, con sus diagramas dentro. */
export interface CaseNodeKind { kind: string; label: string }

/**
 * "Proyecto diagrama → Nuevo nodo UML": `<Nombre>.uml.tad` en la copia de la carpeta dentro de `.tad`. Es un
 * diagrama de un solo elemento (se abre y edita como tal) y se arrastra desde Proyectos a los diagramas. Los casos de
 * uso y actores (`cases`) los crea `createCase` (ver use-case-source.ts), en la carpeta que se le da.
 */
export async function createUmlNode(folder: vscode.Uri, cases: readonly CaseNodeKind[], createCase: (kind: string, target: vscode.Uri) => Promise<vscode.Uri | undefined>): Promise<vscode.Uri | undefined> {
      const project = await projectOrCreate(folder);
      if (!project) return undefined;
      type Item = vscode.QuickPickItem & { item?: (typeof NODE_KINDS)[number]; useCase?: string };
      const items: Item[] = [
            { label: 'Casos de uso y actores', kind: vscode.QuickPickItemKind.Separator },
            ...cases.map(item => ({ label: item.label, description: `${item.kind} · fuente de verdad`, useCase: item.kind })),
            { label: 'Clases y componentes', kind: vscode.QuickPickItemKind.Separator },
            ...NODE_KINDS.map(item => ({ label: item.label, description: item.kind, item })),
      ];
      const picked = await vscode.window.showQuickPick(items, { title: 'Nuevo nodo UML', placeHolder: 'Figura del nodo' });
      if (!picked) return undefined;
      const target = mirrorOf(project, folder);
      if (picked.useCase) return createCase(picked.useCase, target);
      const node = picked.item;
      if (!node) return undefined;
      const name = await vscode.window.showInputBox({
            title: `Nuevo nodo UML: ${picked.label}`,
            prompt: `Se creará en ${vscode.workspace.asRelativePath(realOf(target))} (dentro de ${PROJECT_FOLDER}); arrástralo desde Proyectos a un diagrama`,
            placeHolder: 'Pedido',
            validateInput: async value => {
                  const clean = value.trim();
                  if (!clean) return 'Escribe un nombre.';
                  if (!/^[A-Za-z_]\w*$/.test(clean)) return 'Usa solo letras, números y _ (sin espacios), empezando por una letra.';
                  return await exists(vscode.Uri.joinPath(target, `${clean}${NODE_SUFFIX}`)) ? `Ya existe ${clean}.` : undefined;
            },
      });
      if (name === undefined) return undefined;
      await vscode.workspace.fs.createDirectory(target);
      const uri = vscode.Uri.joinPath(target, `${name.trim()}${NODE_SUFFIX}`);
      await writeText(uri, `${JSON.stringify({ type: node.type, code: node.code(name.trim()) }, null, 2)}\n`);
      return uri;
}

/**
 * "Convertir en nodo" (menú contextual de un archivo de código): un nodo `<Clase>.uml.tad` por cada tipo del archivo
 * (clase, abstracta, interfaz, enum o record), en la copia de su carpeta dentro de `.tad`. Queda vinculado a la clase
 * por su nombre (renombrar o borrar el archivo lo sigue, ver class-file-sync.ts); trae sus atributos y métodos si su
 * techarchitect.properties lo dice. Los que ya existen no se repiten. Devuelve los nodos creados y los que ya estaban.
 */
export async function createNodesFromCode(file: vscode.Uri): Promise<{ created: vscode.Uri[]; existing: vscode.Uri[] } | undefined> {
      const folder = vscode.Uri.joinPath(file, '..');
      const project = await projectOrCreate(folder);
      if (!project) return undefined;
      const types = await readCodeFile(file);
      if (!types.length) return { created: [], existing: [] };
      const members = await readsMembers(file);
      const target = mirrorOf(project, folder);
      await vscode.workspace.fs.createDirectory(target);
      const created: vscode.Uri[] = [];
      const existing: vscode.Uri[] = [];
      for (const type of types) {
            const uri = vscode.Uri.joinPath(target, `${type.name}${NODE_SUFFIX}`);
            if (await exists(uri)) { existing.push(uri); continue; }
            const keyword = type.kind === 'abstract' ? 'abstract class' : type.kind;
            const body = [
                  ...(type.stereotype ? [`  stereotype: '${type.stereotype}'`] : []),
                  ...(members ? type.members.map(member => `  ${member}`) : []),
            ];
            const code = `${keyword} ${type.name} {\n${body.map(line => `${line}\n`).join('')}}\n`;
            await writeText(uri, `${JSON.stringify({ type: 'class', classFiles: classFilesFor(uri, { [type.name]: file }), code }, null, 2)}\n`);
            created.push(uri);
      }
      return { created, existing };
}

/** Código de un diagrama o nodo `.tad` (su `"code"`); vacío si no se puede leer. */
export async function readCode(uri: vscode.Uri): Promise<{ type?: string; code: string }> {
      // Un nodo de "Nodos" no es un archivo: se arma en memoria.
      const node = await readNode(uri);
      if (node) return node;
      try {
            const value = JSON.parse(new TextDecoder().decode(await vscode.workspace.fs.readFile(uri))) as Record<string, unknown>;
            return { type: typeof value['type'] === 'string' ? value['type'] : undefined, code: typeof value['code'] === 'string' ? value['code'] : '' };
      } catch {
            return { code: '' };
      }
}

/** Un elemento declarado en el código de un diagrama, con sus partes (atributos, métodos, literales). */
export interface DiagramElement {
      keyword: string;
      id: string;
      label?: string;
      /** El tipo de un objeto (`object ana: Cliente` → Cliente): la clase del proyecto a la que pertenece. */
      type?: string;
      line: number;
      parts: { text: string; kind: 'attribute' | 'method' | 'literal'; line: number }[];
}

/**
 * Elementos del código de un diagrama: las declaraciones de primer nivel (`class Usuario {`,
 * `component api as 'API'`, `actor cliente`…) y, si tienen cuerpo, sus líneas. Las relaciones
 * (`A --> B`), las directivas (`@…`) y los comentarios no son elementos.
 */
export function diagramElements(code: string): DiagramElement[] {
      const lines = code.replace(/\r\n/g, '\n').split('\n');
      const elements: DiagramElement[] = [];
      let open: DiagramElement | undefined;
      let depth = 0;
      lines.forEach((raw, index) => {
            const line = raw.trim();
            if (!line || line.startsWith('//')) return;
            if (open && depth > 0) {
                  if (line.startsWith('}')) { depth--; if (!depth) open = undefined; return; }
                  if (line.endsWith('{')) depth++;
                  // `stereotype: 'struct'` no es un miembro.
                  if (depth === 1 && !/^stereotype\s*:/i.test(line)) {
                        const text = line.replace(/[;,]$/, '');
                        open.parts.push({ text, line: index, kind: text.includes('(') ? 'method' : /^[A-Z][A-Z0-9_]*$/.test(text) ? 'literal' : 'attribute' });
                  }
                  return;
            }
            // Fuera de un cuerpo, `#` y `'` también son comentarios (dentro, `#` es visibilidad protegida).
            if (line.startsWith('#') || line.startsWith("'")) return;
            if (line.startsWith('@') || /(?:--|->|\.\.|<-|==)/.test(line.split(/\s+as\s+/)[0])) return;
            const match = /^((?:abstract\s+)?[a-z][A-Za-z-]*)\s+([A-Za-z_$][\w$]*)\b(.*)$/.exec(line);
            if (!match) return;
            const label = /\bas\s+['"]([^'"]+)['"]/.exec(match[3])?.[1];
            const type = /^\s*:\s*([A-Za-z_$][\w$]*)/.exec(match[3])?.[1];
            const element: DiagramElement = { keyword: match[1].replace(/\s+/g, ' '), id: match[2], label, ...(type ? { type } : {}), line: index, parts: [] };
            elements.push(element);
            if (line.endsWith('{') && !line.endsWith('{}')) { open = element; depth = 1; }
      });
      return elements;
}

function lowerFirst(name: string): string {
      return name === name.toUpperCase() ? name.toLowerCase() : name.charAt(0).toLowerCase() + name.slice(1);
}

function samePath(a: vscode.Uri, b: vscode.Uri): boolean {
      return a.scheme === 'file' && b.scheme === 'file' ? a.fsPath.toLowerCase() === b.fsPath.toLowerCase() : a.toString() === b.toString();
}

async function isDirectory(uri: vscode.Uri): Promise<boolean> {
      return vscode.workspace.fs.stat(uri).then(stat => (stat.type & vscode.FileType.Directory) !== 0, () => false);
}

async function writeText(uri: vscode.Uri, text: string): Promise<void> {
      await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(text));
}

async function exists(uri: vscode.Uri): Promise<boolean> {
      return vscode.workspace.fs.stat(uri).then(() => true, () => false);
}
