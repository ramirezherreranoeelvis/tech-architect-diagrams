import * as vscode from 'vscode';

/**
 * "Nodos" del proyecto: una vista que junta los casos de uso y actores (de negocio o no) que ya están en él, en sus
 * diagramas de casos de uso o como fuente de verdad en una carpeta. Es solo una ayuda visual: no guarda nada en el
 * disco, no se cambia nada desde ella y, si el usuario no la muestra (menú ⋯ de Proyectos), nadie la calcula.
 *
 * Se arma en memoria cuando alguien la pide (`nodesOf`). Al cambiar un archivo solo se apunta cuál (`nodesChanged`), y la
 * próxima vez que se pide se lee ese y ningún otro. En el árbol cada nodo es `.tad/.nodos/use-cases/<id>.uml.tad`, una ruta que no existe en el disco: quien lea un nodo lo
 * hace con `readCode` (tad-project.ts) o `useCasesOfItem` (use-cases.ts), que saben de dónde sale.
 */
export const NODES_GROUP = '.nodos';

export type GeneralKind = 'usecase' | 'usecaseBusiness' | 'actor' | 'actorBusiness';
export const GENERAL_KINDS: readonly { kind: GeneralKind; folder: string; title: string; one: string; icon: string }[] = [
      { kind: 'usecase', folder: 'use-cases', title: 'Casos de uso', one: 'caso de uso', icon: 'node-usecase' },
      { kind: 'usecaseBusiness', folder: 'business-use-cases', title: 'Casos de uso de negocio', one: 'caso de uso de negocio', icon: 'node-usecase-business' },
      { kind: 'actor', folder: 'actors', title: 'Actores', one: 'actor', icon: 'node-actor' },
      { kind: 'actorBusiness', folder: 'business-actors', title: 'Actores de negocio', one: 'actor de negocio', icon: 'node-actor-business' },
];

/** Las carpetas de antes de "Nodos" (`.tad/.use-cases/<id>.uml.tad`, un archivo por nodo): se quitan solas. */
export const LEGACY_FOLDERS: ReadonlyMap<string, GeneralKind> = new Map(GENERAL_KINDS.map(item => [`.${item.folder}`, item.kind]));

/** Si está en una de las carpetas de antes de "Nodos". */
export const inLegacyNodes = (uri: vscode.Uri): boolean => {
      const parts = uri.path.split('/');
      return parts.some((part, index) => index > 0 && LEGACY_FOLDERS.has(part) && parts[index - 1] === '.tad');
};

/** `kind` falta en los casos de uso (los de siempre). */
export interface UseCase { id: string; label: string; kind?: GeneralKind }

/** Un caso de uso o un actor de una línea (`usecase acceso as 'Gestionar acceso'`, `actorBusiness cliente`…), si lo es. */
export function useCaseOfLine(text: string): UseCase | undefined {
      const match = /^\s*(usecaseBusiness|usecase|use-case|caso|actorBusiness|actor)\s+([A-Za-z_$][\w$]*)(?:\s+as\s+(['"])(.*?)\3)?/i.exec(text);
      if (!match) return undefined;
      const word = match[1].toLowerCase();
      const kind: GeneralKind | undefined = word === 'usecasebusiness' ? 'usecaseBusiness' : word === 'actorbusiness' ? 'actorBusiness' : word === 'actor' ? 'actor' : undefined;
      return { id: match[2], label: match[4] || match[2], ...(kind ? { kind } : {}) };
}

/** Un nodo: su clase, su nombre, su fuente de verdad (si la tiene) y los diagramas de casos de uso donde está. */
export interface NodeEntry { kind: GeneralKind; label: string; source?: vscode.Uri; diagrams: vscode.Uri[] }

/** La ruta (en el árbol) de un nodo. */
export const nodeUri = (tad: vscode.Uri, kind: GeneralKind, id: string): vscode.Uri =>
      vscode.Uri.joinPath(tad, NODES_GROUP, GENERAL_KINDS.find(item => item.kind === kind)!.folder, `${id}.uml.tad`);

/** De qué nodo es una ruta del árbol, si es de "Nodos". */
export function nodeOfUri(uri: vscode.Uri): { tad: vscode.Uri; kind: GeneralKind; id: string } | undefined {
      const parts = uri.path.split('/');
      const kind = GENERAL_KINDS.find(item => item.folder === parts.at(-2))?.kind;
      if (!kind || parts.at(-3) !== NODES_GROUP || parts.at(-4) !== '.tad' || !/\.uml\.tad$/i.test(parts.at(-1)!)) return undefined;
      return { tad: uri.with({ path: parts.slice(0, -3).join('/'), fragment: '' }), kind, id: parts.at(-1)!.slice(0, -'.uml.tad'.length) };
}

/** Lo leído de un proyecto: los casos y actores de cada archivo suyo, y la vista que sale de juntarlos. */
interface ProjectNodes {
      files: Map<string, { uri: vscode.Uri; isNode: boolean; items: UseCase[] }>;
      /** Archivos y carpetas que cambiaron desde la última lectura (al empezar, el `.tad` entero). */
      changed: Map<string, vscode.Uri>;
      nodes: Map<string, NodeEntry>;
      /** Las lecturas van una detrás de otra. */
      reading: Promise<void>;
}

const known = new Map<string, ProjectNodes>();
const keyOf = (uri: vscode.Uri): string => uri.with({ fragment: '' }).toString();
const SOURCE_FILE = /\.(?:use-case|uml)\.tad$/i;
/** Más archivos de los que un proyecto puede tener de casos de uso y nodos. */
const MAX_FILES = 20000;

/** Olvida todo lo leído (el botón de actualizar, u ocultar "Nodos"). No lee nada. */
export const clearNodes = (): void => known.clear();

/** Un archivo o una carpeta cambió, se creó o ya no está: se volverá a leer solo eso, cuando alguien pida los nodos. */
export function nodesChanged(uri: vscode.Uri): void {
      if (!known.size || !SOURCE_FILE.test(uri.path) && /\.(?:tad|tadiagram|json)$/i.test(uri.path)) return;
      const key = keyOf(uri);
      for (const [tad, project] of known) {
            if (key.startsWith(`${tad}/`)) project.changed.set(key, uri);
            // El propio `.tad`, o una carpeta que lo contiene.
            else if (key === tad || tad.startsWith(`${key}/`)) known.delete(tad);
      }
}

/** Los casos de uso y actores de un proyecto, por su id: la primera vez se leen todos sus archivos; después, los que cambiaron. */
export async function nodesOf(tad: vscode.Uri): Promise<ReadonlyMap<string, NodeEntry>> {
      const key = keyOf(tad);
      let project = known.get(key);
      if (!project) known.set(key, project = { files: new Map(), changed: new Map([[key, tad]]), nodes: new Map(), reading: Promise.resolve() });
      const current = project;
      if (current.changed.size) current.reading = current.reading.catch(() => undefined).then(() => readChanged(current));
      await current.reading;
      return current.nodes;
}

async function readChanged(project: ProjectNodes): Promise<void> {
      const changed = [...project.changed];
      if (!changed.length) return;
      project.changed.clear();
      try {
            const files = new Map<string, vscode.Uri>();
            for (const [key, uri] of changed) {
                  if (SOURCE_FILE.test(uri.path)) { files.set(key, uri); continue; }
                  // Una carpeta: lo que tenía ya no vale; se busca lo que tiene ahora (nada, si se borró).
                  for (const file of project.files.keys()) if (file.startsWith(`${key}/`)) project.files.delete(file);
                  const isFolder = await vscode.workspace.fs.stat(uri).then(stat => (stat.type & vscode.FileType.Directory) !== 0, () => false);
                  if (isFolder) for (const file of await vscode.workspace.findFiles(new vscode.RelativePattern(uri, '**/*.{use-case,uml}.tad'), '**/{node_modules,.git}/**', MAX_FILES)) files.set(keyOf(file), file);
            }
            await Promise.all([...files].filter(([, uri]) => !inLegacyNodes(uri)).map(async ([key, uri]) => {
                  const text = await vscode.workspace.fs.readFile(uri).then(bytes => new TextDecoder().decode(bytes), () => undefined);
                  if (text === undefined) project.files.delete(key); else project.files.set(key, readItems(uri, text));
            }));
      } catch (error) {
            // Se vuelve a intentar la próxima vez.
            for (const [key, uri] of changed) if (!project.changed.has(key)) project.changed.set(key, uri);
            throw error;
      }
      project.nodes = join(project.files);
}

/** Los casos y actores de un archivo: de un nodo, solo su elemento (el de una clase no es un caso); de un diagrama, todos. */
function readItems(uri: vscode.Uri, text: string): { uri: vscode.Uri; isNode: boolean; items: UseCase[] } {
      const isNode = /\.uml\.tad$/i.test(uri.path);
      let code: unknown;
      try { code = (JSON.parse(text) as Record<string, unknown>)['code']; } catch { /* a medio escribir, o con un error */ }
      const lines = typeof code === 'string' ? code.split(/\r?\n/).filter(line => line.trim()) : [];
      return { uri, isNode, items: (isNode ? lines.slice(0, 1) : lines).map(useCaseOfLine).filter((item): item is UseCase => !!item) };
}

function join(files: ProjectNodes['files']): Map<string, NodeEntry> {
      const found = new Map<string, NodeEntry>();
      for (const { uri, isNode, items } of [...files.values()].sort((a, b) => a.uri.path < b.uri.path ? -1 : 1)) {
            for (const item of items) {
                  const kind = item.kind ?? 'usecase';
                  const entry: NodeEntry = found.get(item.id) ?? { kind, label: item.label, diagrams: [] };
                  // El nombre y la clase, los de su fuente de verdad.
                  if (isNode) { if (!entry.source) Object.assign(entry, { kind, label: item.label, source: uri }); }
                  else if (entry.diagrams.at(-1) !== uri) entry.diagrams.push(uri);
                  found.set(item.id, entry);
            }
      }
      return found;
}

/** El nodo como código (`usecase pagar as 'Pagar pedido'`), como si fuera un archivo. */
export async function readNode(uri: vscode.Uri): Promise<{ type: string; code: string } | undefined> {
      const node = nodeOfUri(uri);
      const entry = node && (await nodesOf(node.tad)).get(node.id);
      return entry && { type: 'use-case', code: nodeCode(entry.kind, node.id, entry.label) };
}

export const nodeCode = (kind: GeneralKind, id: string, label: string): string => `${kind} ${id} as '${label.replace(/'/g, "\\'")}'\n`;
