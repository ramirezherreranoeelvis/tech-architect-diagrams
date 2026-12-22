import * as vscode from 'vscode';
import * as path from 'node:path';
import { CLASS_LANGUAGES } from './class-languages';
import { rewrite } from './class-file-sync';
import { applyMemberChanges, elementKey, hasNodeElements, isParticipantType, memberTexts, nodeElements, nodeFileOf, overrideMembers, replaceKeyword, replaceMembers, unionMembers, type NodeElement } from './class-node-code';
import { CLASS_FILES_KEY, classFilesFor, storedClassFile } from './class-paths';
import { languageOfFile } from './code-types';
import { readCodeFile } from './code-files';
import { log, parseObject } from './diagram-editor';
import { typeFromFileName } from './diagram-types';
import { classFileIndex, classNames, findClassFile } from './member-sync';
import { NODE_SUFFIX, insideTad, isNodeFile, mirrorOf, projectOf, type TadProject } from './tad-project';
import { isGeneralUseCase } from './use-cases';

/**
 * Nodos del proyecto que salen de un diagrama: una clase (y sus variantes), un componente o un participante de secuencia o
 * comunicación se separa en un nodo suelto `<Nombre>.uml.tad` al mismo nivel que su diagrama, del que no se quita. El nodo
 * es la **fuente de verdad** y los elementos de los diagramas, **instancias** suyas: sus atributos, métodos y tipo se copian
 * entre ellos; las relaciones, la figura y lo propio de cada diagrama (línea y barra de vida…), no.
 *
 * - Se separa arrastrándolo fuera de su diagrama en Proyectos, con su menú, o solo, cuando otro diagrama usa la misma clase.
 * - En secuencia y comunicación el elemento puede ser la fuente de verdad en lugar del nodo (se intercambian).
 * - El archivo de la clase (`.java`…) sigue siendo la fuente de verdad mayor ("Actualizar desde el código").
 *
 * Cada diagrama guarda sus vínculos en `"nodeFiles": { "Cliente": "src/modelo/Cliente.uml.tad" }` (ruta desde el `.tad` del
 * proyecto); `{ "node": …, "source": true }` si la fuente de verdad es el elemento, y `false` si se desvinculó a propósito.
 */
export const NODE_FILES_KEY = 'nodeFiles';

interface NodeLink { node: vscode.Uri; source: boolean }
interface Known { type: string; elements: Map<string, NodeElement>; links: Map<string, NodeLink>; free: Set<string> }
export interface NodeUse extends NodeLink { diagram: vscode.Uri; element: NodeElement; type: string }

const EXCLUDE = '**/{node_modules,target,build,out,dist,.git}/**';
/** Diagramas y nodos leídos, por uri: sus elementos y a qué nodo está vinculado cada uno. */
const index = new Map<string, Known>();
const changed = new vscode.EventEmitter<void>();
export const onDidChangeNodes = changed.event;

const key = (uri: vscode.Uri) => uri.with({ fragment: '' }).toString();
const isDiagramFile = (uri: vscode.Uri) => /\.(tad|tadiagram)$/i.test(uri.path);
const isNode = (uri: vscode.Uri) => isNodeFile(uri) && !isGeneralUseCase(uri);
const exists = (uri: vscode.Uri) => vscode.workspace.fs.stat(uri).then(() => true, () => false);
const nameOf = (uri: vscode.Uri) => path.posix.basename(uri.path).replace(/\.[\w-]+\.tad$|\.tadiagram$/i, '');
const LANGUAGES = CLASS_LANGUAGES.map(language => language.id);

// ─── Lectura ─────────────────────────────────────────────────────────────────────────────────────────────────────────

async function readJson(uri: vscode.Uri): Promise<Record<string, unknown> | undefined> {
      const open = vscode.workspace.textDocuments.find(document => document.uri.toString() === uri.toString());
      const text = open?.getText() ?? await vscode.workspace.fs.readFile(uri).then(bytes => new TextDecoder().decode(bytes), () => undefined);
      return text === undefined ? undefined : parseObject(text);
}

const typeOf = (uri: vscode.Uri, json: Record<string, unknown>) => (isNodeFile(uri) ? undefined : typeFromFileName(uri)) ?? String(json['type'] ?? '');
const codeOf = (json: Record<string, unknown>) => typeof json['code'] === 'string' ? json['code'] : '';
const elementsOf = (uri: vscode.Uri, json: Record<string, unknown>) => nodeElements(codeOf(json), typeOf(uri, json));

/** `nodeFiles` tal como está escrito (con los `false` de lo desvinculado). */
function rawLinks(json: Record<string, unknown>): Record<string, unknown> {
      const value = json[NODE_FILES_KEY];
      return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

const storedPath = (project: TadProject, node: vscode.Uri) => path.posix.relative(project.tad.path, node.path);

async function parse(uri: vscode.Uri, json: Record<string, unknown>): Promise<Known> {
      const known: Known = { type: typeOf(uri, json), elements: new Map(elementsOf(uri, json).map(element => [element.id, element])), links: new Map(), free: new Set() };
      const entries = Object.entries(rawLinks(json));
      const project = entries.length ? await projectOf(uri) : undefined;
      for (const [id, entry] of entries) {
            if (entry === false) { known.free.add(id); continue; }
            const stored = typeof entry === 'string' ? entry : (entry as { node?: unknown } | null)?.node;
            if (!project || typeof stored !== 'string') continue;
            known.links.set(id, { node: vscode.Uri.joinPath(project.tad, ...stored.split('/')), source: typeof entry === 'object' && (entry as { source?: unknown }).source === true });
      }
      return known;
}

const signature = (known?: Known) => known && JSON.stringify([[...known.elements.keys()], [...known.links].map(([id, link]) => [id, key(link.node), link.source]), [...known.free]]);

async function note(uri: vscode.Uri): Promise<void> {
      const before = signature(index.get(key(uri)));
      const json = await readJson(uri);
      if (!json || isGeneralUseCase(uri)) index.delete(key(uri)); else index.set(key(uri), await parse(uri, json));
      if (signature(index.get(key(uri))) !== before) changed.fire();
}

async function rebuild(): Promise<void> {
      index.clear();
      const files = (await vscode.workspace.findFiles('**/*.{tad,tadiagram}', EXCLUDE, 10000)).filter(uri => isNode(uri) || hasNodeElements(typeFromFileName(uri)) || /\.tadiagram$/i.test(uri.path));
      await Promise.all(files.map(async uri => { const json = await readJson(uri); if (json && !isGeneralUseCase(uri)) index.set(key(uri), await parse(uri, json)); }));
      changed.fire();
}

/** El nodo al que está vinculado un elemento de un diagrama (si su nodo sigue ahí). */
export function linkOf(diagram: vscode.Uri, id: string): NodeLink | undefined {
      const link = index.get(key(diagram))?.links.get(id);
      return link && index.has(key(link.node)) ? link : undefined;
}

/** Los elementos de diagramas que son instancias de un nodo. */
export function usesOf(node: vscode.Uri): NodeUse[] {
      const wanted = key(node);
      return [...index].flatMap(([diagram, known]) => [...known.links].flatMap(([id, link]) => {
            const element = known.elements.get(id);
            return element && key(link.node) === wanted ? [{ ...link, diagram: vscode.Uri.parse(diagram), element, type: known.type }] : [];
      }));
}

/** El papel de un nodo: fuente de verdad, instancia (lo es un elemento de secuencia o comunicación) o sin usar. */
export function nodeRole(node: vscode.Uri): 'source' | 'instance' | undefined {
      const uses = usesOf(node);
      return !uses.length ? undefined : uses.some(use => use.source) ? 'instance' : 'source';
}

/** El elemento `id` de un diagrama, si puede ser un nodo del proyecto. */
export function nodeElementOf(diagram: vscode.Uri, id: string): (NodeElement & { type: string }) | undefined {
      const known = index.get(key(diagram));
      const element = known?.elements.get(id);
      return element && { ...element, type: known!.type };
}

// ─── Archivo de la clase ─────────────────────────────────────────────────────────────────────────────────────────────

/** Los nombres de los archivos de código del espacio de trabajo. */
let codeNames: ReadonlySet<string> = new Set();
/** Si hay un archivo con el nombre de la clase (para el menú: rápido, sin leer el disco). */
export function mayHaveClassFile(name: string): boolean {
      return CLASS_LANGUAGES.some(language => codeNames.has(language.file(name).toLowerCase()));
}

/** Si un nodo guarda el archivo de su clase (`classFiles`). */
export async function hasStoredClassFile(node: vscode.Uri): Promise<boolean> {
      const element = index.get(key(node))?.elements.values().next().value;
      return !!element && !!await storedClassFile(node, [element.name, ...classNames({ keyword: element.keyword, id: element.id, label: element.label, line: 0, parts: [] })]);
}

const classFileOf = async (uri: vscode.Uri, element: NodeElement, silent = true) => element.family !== 'class' ? undefined
      : (await findClassFile([...new Set([element.name, ...classNames({ keyword: element.keyword, id: element.id, label: element.label, line: 0, parts: [] })])], uri, LANGUAGES, silent).catch(() => undefined))?.uri;

/** Dos clases con el mismo nombre y archivos distintos guardados no son la misma. */
async function sameClass(a: vscode.Uri, b: vscode.Uri, name: string): Promise<boolean> {
      const [first, second] = await Promise.all([storedClassFile(a, [name]), storedClassFile(b, [name])]);
      return !first || !second || first.path.toLowerCase() === second.path.toLowerCase();
}

// ─── Separar y vincular ──────────────────────────────────────────────────────────────────────────────────────────────

/** Los nodos (o los diagramas) del proyecto que tienen el elemento. */
async function sameElement(project: TadProject, element: { family: NodeElement['family']; name: string }, near: vscode.Uri, nodes: boolean): Promise<{ uri: vscode.Uri; element: NodeElement; type: string }[]> {
      const root = `${project.root.path.toLowerCase()}/`;
      const found: { uri: vscode.Uri; element: NodeElement; type: string }[] = [];
      for (const [stored, known] of index) {
            const uri = vscode.Uri.parse(stored);
            if (isNodeFile(uri) !== nodes || key(uri) === key(near) || !uri.path.toLowerCase().startsWith(root)) continue;
            const match = [...known.elements.values()].find(item => elementKey(item) === elementKey(element) && !known.free.has(item.id));
            if (!match || (await projectOf(uri))?.tad.path !== project.tad.path || !await sameClass(uri, near, element.name)) continue;
            found.push({ uri, element: match, type: known.type });
      }
      return found;
}

/** Escribe el vínculo de un elemento (`undefined` lo quita) y, con `edit`, cambia su código a la vez. */
async function writeLink(diagram: vscode.Uri, id: string, entry: string | false | { node: string; source: true } | undefined, edit?: (code: string, type: string) => string): Promise<void> {
      await rewrite(diagram, json => {
            const links = { ...rawLinks(json) };
            if (entry === undefined) delete links[id]; else links[id] = entry;
            const next = { ...json, [NODE_FILES_KEY]: Object.keys(links).length ? links : undefined, ...(edit ? { code: edit(codeOf(json), typeOf(diagram, json)) } : {}) };
            return JSON.stringify(next) === JSON.stringify(json) ? undefined : next;
      });
      await note(diagram);
}

const editElement = (code: string, type: string, id: string, edit: (code: string, element: NodeElement) => string) => {
      const element = nodeElements(code, type).find(item => item.id === id);
      return element ? edit(code, element) : code;
};

/** Cambia el elemento de un nodo. */
async function editNode(node: vscode.Uri, edit: (code: string, element: NodeElement) => string): Promise<boolean> {
      const done = await rewrite(node, json => {
            const code = codeOf(json), element = elementsOf(node, json)[0];
            const next = element ? edit(code, element) : code;
            return next === code ? undefined : { ...json, code: next };
      });
      if (done) await note(node);
      return done;
}

/** Diagramas donde el elemento muestra la clase entera (en los demás, solo lo que cada uno quiera mostrar). */
const isFull = (type: string) => type === 'class' || type === 'component';
/** El tipo se comparte entre diagramas con los mismos tipos: clases, o secuencia y comunicación. */
const sameNotation = (a: string, b: string) => a === b || isParticipantType(a) && isParticipantType(b);

/** Lleva el elemento de un nodo a sus instancias; `before`: sus miembros antes del cambio. */
async function pushToUses(node: vscode.Uri, before: readonly string[], except?: vscode.Uri): Promise<void> {
      const known = index.get(key(node)), source = known?.elements.values().next().value;
      if (!known || !source) return;
      for (const use of usesOf(node)) {
            if (use.type === 'object' || except && key(use.diagram) === key(except)) continue;
            const done = await rewrite(use.diagram, json => {
                  const code = codeOf(json);
                  let next = editElement(code, use.type, use.element.id, (text, element) => replaceMembers(text, element,
                        isFull(use.type) ? memberTexts(source) : applyMemberChanges(memberTexts(element), before, memberTexts(source), false)));
                  if (sameNotation(known.type, use.type)) next = editElement(next, use.type, use.element.id, (text, element) => replaceKeyword(text, element, source.keyword));
                  return next === code ? undefined : { ...json, code: next };
            }).catch(error => { log.warn(`Nodo ${nameOf(node)} en ${use.diagram.path}: ${error}`); return false; });
            if (done) { await note(use.diagram); log.info(`Nodo ${nameOf(node)} → ${vscode.workspace.asRelativePath(use.diagram)}`); }
      }
}

/** Vincula un elemento con un nodo. El nodo suma los miembros que solo tenía el elemento: al vincular no se pierde nada. */
async function connect(diagram: vscode.Uri, id: string, node: vscode.Uri): Promise<void> {
      const project = await projectOf(diagram);
      const element = nodeElementOf(diagram, id);
      if (!project || !element) return;
      const before = index.get(key(node))?.elements.values().next().value;
      if (!before) return;
      const updated = element.type !== 'object' && await editNode(node, (code, item) => replaceMembers(code, item, unionMembers(memberTexts(item), memberTexts(element))));
      const members = memberTexts(index.get(key(node))!.elements.values().next().value!);
      await writeLink(diagram, id, storedPath(project, node), isFull(element.type) ? (code, type) => editElement(code, type, id, (text, item) => replaceMembers(text, item, members)) : undefined);
      if (updated) await pushToUses(node, memberTexts(before), diagram);
      log.info(`Nodos: ${element.name} de ${vscode.workspace.asRelativePath(diagram)} es instancia de ${vscode.workspace.asRelativePath(node)}`);
}

export interface Separated { node: vscode.Uri; created: boolean }

/**
 * Separa un elemento de su diagrama: crea su nodo en `folder` (por defecto, al mismo nivel que el diagrama) y lo deja como
 * instancia. Si el proyecto ya tiene ese nodo, se vincula con él. El elemento sigue en el diagrama.
 */
async function separate(diagram: vscode.Uri, id: string, folder?: vscode.Uri): Promise<Separated | undefined> {
      await note(diagram);
      const element = nodeElementOf(diagram, id);
      const project = await projectOf(diagram);
      if (!element || !project) return undefined;
      const linked = linkOf(diagram, id);
      if (linked) return { node: linked.node, created: false };
      const [same] = await sameElement(project, element, diagram, true);
      if (same) { await connect(diagram, id, same.uri); return { node: same.uri, created: false }; }
      const own = vscode.Uri.joinPath(diagram, '..');
      const inProject = folder && (await projectOf(folder))?.tad.path === project.tad.path;
      const target = mirrorOf(project, inProject ? folder : own);
      let node = vscode.Uri.joinPath(target, `${element.name}${NODE_SUFFIX}`);
      for (let count = 2; await exists(node); count++) node = vscode.Uri.joinPath(target, `${element.name}${count}${NODE_SUFFIX}`);
      const file = await classFileOf(diagram, element);
      const content = nodeFileOf(element, element.type);
      await vscode.workspace.fs.createDirectory(target);
      await vscode.workspace.fs.writeFile(node, new TextEncoder().encode(`${JSON.stringify({ type: content.type, ...(file ? { [CLASS_FILES_KEY]: classFilesFor(node, { [element.name]: file }) } : {}), code: content.code }, null, 2)}\n`));
      await note(node);
      // Un actor es un nodo de los de casos de uso (fuente de verdad en una carpeta del usuario): no lleva vínculo.
      if (element.family !== 'actor') await connect(diagram, id, node);
      return { node, created: true };
}

/** Las operaciones van de una en una: varias a la vez sobre el mismo diagrama se pisarían. */
let queue: Promise<unknown> = Promise.resolve();
function run<T>(task: () => Promise<T>): Promise<T> {
      const next = queue.then(task, task);
      queue = next.catch(() => undefined);
      return next;
}

export const separateElement = (diagram: vscode.Uri, id: string, folder?: vscode.Uri) => run(() => separate(diagram, id, folder));

/** El nodo de la clase `element` que ya usa el proyecto: el que hay o, si está en otro diagrama, el que sale de él (se separa). */
async function sharedNode(project: TadProject, element: { family: NodeElement['family']; name: string }, near: vscode.Uri): Promise<vscode.Uri | undefined> {
      const [node] = await sameElement(project, element, near, true);
      if (node) return node.uri;
      const others = await sameElement(project, element, near, false);
      if (!others.length) return undefined;
      // El original: un diagrama de clases antes que otro (tiene la clase entera) y, entre ellos, el más antiguo.
      const dated = await Promise.all(others.map(async other => ({ ...other, time: await vscode.workspace.fs.stat(other.uri).then(stat => stat.ctime, () => Infinity) })));
      dated.sort((a, b) => Number(isFull(b.type)) - Number(isFull(a.type)) || a.time - b.time);
      const result = await separate(dated[0].uri, dated[0].element.id);
      if (!result) return undefined;
      for (const other of dated.slice(1)) if (!linkOf(other.uri, other.element.id)) await connect(other.uri, other.element.id, result.node);
      return result.node;
}

/** Vincula los elementos `ids` recién llegados a un diagrama con el nodo de su clase, si el proyecto ya la usa en otro lugar. */
export const connectShared = (diagram: vscode.Uri, ids: readonly string[]) => run(async () => {
      await note(diagram);
      const project = await projectOf(diagram), known = index.get(key(diagram));
      if (!project || !known || isNodeFile(diagram)) return;
      const names: string[] = [];
      for (const id of ids) {
            const element = known.elements.get(id);
            if (!element || element.family === 'actor' || known.free.has(id) || linkOf(diagram, id)) continue;
            const node = await sharedNode(project, element, diagram);
            if (!node) continue;
            await connect(diagram, id, node);
            names.push(element.name);
      }
      if (names.length) vscode.window.setStatusBarMessage(`$(references) ${names.join(', ')}: vinculad${names.length === 1 ? 'a' : 'as'} con su nodo del proyecto`, 6000);
});

/** Los ids de los elementos de un diagrama (para saber cuáles son nuevos después). */
export async function elementIds(diagram: vscode.Uri): Promise<Set<string>> {
      const json = await readJson(diagram);
      return new Set(json ? elementsOf(diagram, json).map(element => element.id) : []);
}

/**
 * Lo soltado en un diagrama UML: un elemento de otro diagrama entra como su nodo (se separa), y un archivo de código cuyas
 * clases ya usa el proyecto, en un diagrama de clases, como los nodos de esas clases (así todos muestran lo mismo).
 */
export const nodesForDrop = (items: readonly vscode.Uri[], diagram: vscode.Uri, type: string) => run(async () => {
      const result: vscode.Uri[] = [];
      const project = await projectOf(diagram);
      for (const item of items) {
            if (item.fragment.startsWith('element:')) {
                  const id = resolveTreeElement(item);
                  const separated = id && key(item) !== key(diagram) ? await separate(item.with({ fragment: '' }), id) : undefined;
                  if (separated) result.push(separated.node);
                  continue;
            }
            const types = project && type === 'class' && languageOfFile(item.path) ? await readCodeFile(item) : [];
            const nodes: vscode.Uri[] = [];
            for (const found of types) { const node = await sharedNode(project!, { family: 'class', name: found.name }, diagram); if (node) nodes.push(node); }
            result.push(...nodes, ...(types.length && nodes.length === types.length ? [] : [item]));
      }
      return result;
});

/** El id del elemento `#element:n` del árbol (n: su posición entre las declaraciones de primer nivel). */
let resolveTreeElement: (uri: vscode.Uri) => string | undefined = () => undefined;
export const setTreeElements = (resolve: typeof resolveTreeElement) => { resolveTreeElement = resolve; };

// ─── Menú contextual ─────────────────────────────────────────────────────────────────────────────────────────────────

/** Vincula con un nodo que se elige de los del proyecto. */
async function pickNode(diagram: vscode.Uri, id: string): Promise<void> {
      const element = nodeElementOf(diagram, id), project = await projectOf(diagram);
      if (!element || !project) return;
      const nodes = [...index].map(([uri, known]) => ({ uri: vscode.Uri.parse(uri), element: known.elements.values().next().value }))
            .filter(item => isNode(item.uri) && item.element?.family === element.family && item.uri.path.toLowerCase().startsWith(`${project.tad.path.toLowerCase()}/`));
      if (!nodes.length) { void vscode.window.showInformationMessage(`El proyecto no tiene nodos con los que vincular ${element.name}. Con "Separar del diagrama" se crea el suyo.`); return; }
      nodes.sort((a, b) => Number(b.element!.name === element.name) - Number(a.element!.name === element.name) || a.element!.name.localeCompare(b.element!.name));
      const picked = await vscode.window.showQuickPick(nodes.map(item => ({ label: nameOf(item.uri), description: item.element!.keyword, detail: vscode.workspace.asRelativePath(item.uri), uri: item.uri })),
            { title: `Vincular ${element.name} con un nodo`, placeHolder: 'El nodo será su fuente de verdad' });
      if (picked) await run(() => connect(diagram, id, picked.uri));
}

/** Intercambia la fuente de verdad entre el nodo y un elemento de secuencia o comunicación; manda lo del que pasa a serlo. */
async function swapSource(diagram: vscode.Uri, id: string): Promise<void> {
      const link = linkOf(diagram, id), element = nodeElementOf(diagram, id), project = await projectOf(diagram);
      const current = link && index.get(key(link.node))?.elements.values().next().value;
      if (!link || !element || !project || !current || !isParticipantType(element.type)) return;
      const stored = storedPath(project, link.node);
      if (link.source) {
            const texts = memberTexts(current);
            await writeLink(diagram, id, stored, (code, type) => editElement(code, type, id, (text, item) => replaceMembers(text, item, overrideMembers(memberTexts(item), texts, false))));
      } else {
            // Solo hay una fuente de verdad: si lo era otro elemento, deja de serlo.
            for (const use of usesOf(link.node)) if (use.source) await writeLink(use.diagram, use.element.id, stored);
            await writeLink(diagram, id, { node: stored, source: true });
            const texts = memberTexts(element);
            const done = await editNode(link.node, (code, item) => {
                  const next = replaceMembers(code, item, overrideMembers(memberTexts(item), texts, true));
                  return sameNotation(index.get(key(link.node))!.type, element.type) ? editElement(next, index.get(key(link.node))!.type, item.id, (text, node) => replaceKeyword(text, node, element.keyword)) : next;
            });
            if (done) await pushToUses(link.node, memberTexts(current), diagram);
      }
      void vscode.window.showInformationMessage(link.source ? `El nodo ${nameOf(link.node)} vuelve a ser la fuente de verdad.` : `${element.name} de ${nameOf(diagram)} es ahora la fuente de verdad; el nodo ${nameOf(link.node)} lo sigue.`);
}

export interface NodeCommandHost {
      /** Lo elegido en Proyectos cuando el comando no recibe elemento. */
      selected(): readonly vscode.Uri[];
      open(uri: vscode.Uri, id?: string): Promise<void>;
      reveal(uri: vscode.Uri): Promise<unknown>;
}

function registerNodeCommands(host: NodeCommandHost): vscode.Disposable[] {
      const targets = (uri?: vscode.Uri, uris?: vscode.Uri[]) => uris?.length ? uris : uri ? [uri] : host.selected();
      const elements = async (uri?: vscode.Uri, uris?: vscode.Uri[]) => {
            const found: { diagram: vscode.Uri; id: string }[] = [];
            for (const item of targets(uri, uris)) { const id = item.fragment ? resolveTreeElement(item) : undefined; if (id) found.push({ diagram: item.with({ fragment: '' }), id }); }
            return found;
      };
      const command = (id: string, action: (uri?: vscode.Uri, uris?: vscode.Uri[]) => Promise<unknown>) => vscode.commands.registerCommand(id, (uri?: vscode.Uri, uris?: vscode.Uri[]) =>
            action(uri, uris).catch(error => { log.warn(`${id}: ${error}`); void vscode.window.showErrorMessage(`No se pudo completar: ${(error as Error).message ?? error}`); }));
      const openFile = (uri: vscode.Uri) => vscode.commands.executeCommand('vscode.open', uri, { preview: true });
      return [
            command('techArchitect.projects.open', async uri => {
                  const target = targets(uri)[0];
                  if (!target) return;
                  if (target.fragment) { await host.open(target.with({ fragment: '' }), resolveTreeElement(target)); return; }
                  if (isDiagramFile(target)) await host.open(target); else await openFile(target);
            }),
            command('techArchitect.node.separate', async (uri, uris) => { await separateElements(await elements(uri, uris), host); }),
            command('techArchitect.node.link', async uri => { const [item] = await elements(uri); if (item) await pickNode(item.diagram, item.id); }),
            command('techArchitect.node.unlink', async (uri, uris) => {
                  const picked = await elements(uri, uris);
                  await run(async () => { for (const { diagram, id } of picked) await writeLink(diagram, id, false); });
            }),
            command('techArchitect.node.openNode', async uri => {
                  const [item] = await elements(uri);
                  const link = item && linkOf(item.diagram, item.id);
                  if (link) { await host.open(link.node); await host.reveal(link.node); }
            }),
            command('techArchitect.node.swapSource', async uri => { const [item] = await elements(uri); if (item) await run(() => swapSource(item.diagram, item.id)); }),
            // El archivo de la clase, de un elemento o de un nodo.
            command('techArchitect.node.openClass', async uri => {
                  const target = targets(uri)[0];
                  const id = target?.fragment ? resolveTreeElement(target) : undefined;
                  const known = target && index.get(key(target));
                  const element = id ? known?.elements.get(id) : known?.elements.values().next().value;
                  if (!target || !element) return;
                  const file = await classFileOf(target.with({ fragment: '' }), element, false);
                  if (file) await openFile(file); else void vscode.window.showInformationMessage(`No se encontró el archivo de ${element.name}.`);
            }),
            command('techArchitect.node.linkClass', async uri => {
                  const target = targets(uri)[0], element = target && index.get(key(target))?.elements.values().next().value;
                  const project = target && await projectOf(target);
                  if (!target || !element || !project) return;
                  const files = [...(await classFileIndex()).values()].flat().filter(file => file.path.startsWith(`${project.root.path}/`));
                  const wanted = new Set(CLASS_LANGUAGES.map(language => language.file(element.name)));
                  const items = files.map(file => ({ label: path.posix.basename(file.path), description: vscode.workspace.asRelativePath(path.posix.dirname(file.path)), file }))
                        .sort((a, b) => Number(wanted.has(b.label)) - Number(wanted.has(a.label)) || a.label.localeCompare(b.label));
                  const picked = await vscode.window.showQuickPick(items, { title: `Vincular ${element.name} con su archivo de clase`, placeHolder: 'El archivo es la fuente de verdad mayor de la clase', matchOnDescription: true });
                  if (!picked) return;
                  await setClassFile(target, element.name, classFilesFor(target, { [element.name]: picked.file })[element.name]);
            }),
            command('techArchitect.node.unlinkClass', async uri => {
                  const target = targets(uri)[0], element = target && index.get(key(target))?.elements.values().next().value;
                  if (target && element) await setClassFile(target, element.name, false);
            }),
            command('techArchitect.node.showDiagrams', async uri => {
                  const target = targets(uri)[0];
                  const uses = target ? usesOf(target) : [];
                  if (!target) return;
                  if (!uses.length) { void vscode.window.showInformationMessage(`${nameOf(target)} no está en ningún diagrama. Arrástralo a uno desde Proyectos.`); return; }
                  const picked = uses.length === 1 ? { use: uses[0] } : await vscode.window.showQuickPick(uses.map(use => ({ label: nameOf(use.diagram), description: use.source ? 'fuente de verdad' : 'instancia', detail: vscode.workspace.asRelativePath(use.diagram), use })), { title: `Diagramas con ${nameOf(target)}` });
                  if (picked) await host.open(picked.use.diagram, picked.use.element.id);
            }),
      ];
}

async function setClassFile(node: vscode.Uri, name: string, entry: string | false): Promise<void> {
      await run(async () => {
            await rewrite(node, json => ({ ...json, [CLASS_FILES_KEY]: { ...(json[CLASS_FILES_KEY] as object | undefined), [name]: entry } }));
            await note(node);
            changed.fire();
      });
}

/** Separa varios elementos (arrastrados o del menú) y dice qué pasó. */
export async function separateElements(items: readonly { diagram: vscode.Uri; id: string }[], host: Pick<NodeCommandHost, 'reveal'>, folder?: vscode.Uri): Promise<void> {
      const created: string[] = [], linked: string[] = [], outside: string[] = [];
      let last: vscode.Uri | undefined;
      for (const { diagram, id } of items) {
            const already = linkOf(diagram, id);
            const result = await separateElement(diagram, id, folder);
            if (!result) { outside.push(id); continue; }
            last = result.node;
            (result.created ? created : linked).push(already ? `${nameOf(result.node)} (ya lo estaba)` : nameOf(result.node));
      }
      if (last) await host.reveal(last);
      const text = [created.length ? `${created.join(', ')}: ahora es un nodo del proyecto; sigue en su diagrama.` : '', linked.length ? `Vinculado con el nodo que ya había: ${linked.join(', ')}.` : '',
            outside.length ? `No se pudo separar ${outside.join(', ')}: solo clases, componentes y participantes de un proyecto diagrama (.tad).` : ''].filter(Boolean).join(' ');
      if (text) void vscode.window.showInformationMessage(text);
}

// ─── Sincronización ──────────────────────────────────────────────────────────────────────────────────────────────────

/** Lo que cambió en un diagrama o nodo abierto pasa a su nodo y a las demás instancias. */
async function documentChanged(uri: vscode.Uri): Promise<void> {
      const before = index.get(key(uri));
      await note(uri);
      const after = index.get(key(uri));
      if (!before || !after) return;
      if (isNodeFile(uri)) {
            const old = before.elements.values().next().value, now = after.elements.values().next().value;
            if (old && now && (JSON.stringify(memberTexts(old)) !== JSON.stringify(memberTexts(now)) || old.keyword !== now.keyword)) await pushToUses(uri, memberTexts(old));
            return;
      }
      for (const [id, link] of [...before.links]) {
            const old = before.elements.get(id);
            if (!old || !index.has(key(link.node))) continue;
            let now = after.elements.get(id);
            if (!now) {
                  // Cambió de nombre (sin otro cambio): el vínculo pasa al nuevo. Si se borró, el nodo sigue en el proyecto.
                  const renamed = [...after.elements.values()].filter(item => !before.elements.has(item.id) && JSON.stringify(memberTexts(item)) === JSON.stringify(memberTexts(old)));
                  if (renamed.length !== 1) continue;
                  now = renamed[0];
                  const project = await projectOf(uri);
                  if (!project) continue;
                  await writeLink(uri, id, undefined);
                  await writeLink(uri, now.id, link.source ? { node: storedPath(project, link.node), source: true } : storedPath(project, link.node));
            }
            if (after.type === 'object') continue;
            const oldTexts = memberTexts(old), texts = memberTexts(now);
            const keyword = old.keyword !== now.keyword ? now.keyword : undefined;
            if (JSON.stringify(oldTexts) === JSON.stringify(texts) && !keyword) continue;
            const node = index.get(key(link.node))!;
            const nodeBefore = memberTexts(node.elements.values().next().value ?? now);
            const done = await editNode(link.node, (code, element) => {
                  const next = replaceMembers(code, element, isFull(after.type) ? texts : applyMemberChanges(memberTexts(element), oldTexts, texts, true));
                  return keyword && sameNotation(after.type, node.type) ? editElement(next, node.type, element.id, (text, item) => replaceKeyword(text, item, keyword)) : next;
            });
            if (done) await pushToUses(link.node, nodeBefore, uri);
      }
}

/** La clase `from` pasó a llamarse `to` (se renombró su archivo): sus nodos también. Lo llama class-file-sync.ts tras cambiarla en el código. */
export async function renameClassNodes(from: string, to: string, near: vscode.Uri): Promise<void> {
      const project = await projectOf(near);
      if (!project) return;
      const edit = new vscode.WorkspaceEdit();
      for (const uri of await vscode.workspace.findFiles(new vscode.RelativePattern(project.tad, `**/${from}${NODE_SUFFIX}`))) {
            const next = vscode.Uri.joinPath(uri, '..', `${to}${NODE_SUFFIX}`);
            if (isNode(uri) && !await exists(next)) edit.renameFile(uri, next);
      }
      if (edit.size) await vscode.workspace.applyEdit(edit);
}

export function registerClassNodes(host: NodeCommandHost): vscode.Disposable {
      void run(rebuild).catch(error => log.warn(`Nodos: ${error}`));
      const readNames = () => void classFileIndex().then(files => { codeNames = new Set(files.keys()); changed.fire(); }, () => undefined);
      readNames();
      const timers = new Map<string, ReturnType<typeof setTimeout>>();
      const relevant = (uri: vscode.Uri) => isDiagramFile(uri) && !isGeneralUseCase(uri) && (isNodeFile(uri) || hasNodeElements(typeFromFileName(uri)) || /\.tadiagram$/i.test(uri.path));
      const later = (uri: vscode.Uri) => {
            if (!relevant(uri)) return;
            clearTimeout(timers.get(key(uri)));
            timers.set(key(uri), setTimeout(() => { timers.delete(key(uri)); void run(() => documentChanged(uri)).catch(error => log.warn(`Nodos: ${error}`)); }, 700));
      };
      /** Los elementos de cada diagrama al abrirlo o guardarlo: los que aparecen al guardar empiezan a usarse ahí. */
      const saved = new Map<string, Set<string>>();
      const remember = async (document: vscode.TextDocument) => { if (relevant(document.uri) && !isNodeFile(document.uri) && !saved.has(key(document.uri))) saved.set(key(document.uri), await elementIds(document.uri)); };
      vscode.workspace.textDocuments.forEach(document => void remember(document));
      const watcher = vscode.workspace.createFileSystemWatcher('**/*.{tad,tadiagram}');
      const code = vscode.workspace.createFileSystemWatcher(`**/*.{${[...new Set(CLASS_LANGUAGES.map(language => path.posix.extname(language.file('X')).slice(1)))].join(',')}}`, false, true, false);
      let namesTimer: ReturnType<typeof setTimeout> | undefined;
      const namesLater = () => { clearTimeout(namesTimer); namesTimer = setTimeout(readNames, 1500); };
      return vscode.Disposable.from(
            ...registerNodeCommands(host), watcher, code, code.onDidCreate(namesLater), code.onDidDelete(namesLater),
            vscode.workspace.onDidOpenTextDocument(document => void remember(document)),
            vscode.workspace.onDidChangeTextDocument(event => { if (event.contentChanges.length) later(event.document.uri); }),
            watcher.onDidCreate(uri => { if (relevant(uri)) void run(() => note(uri)); }),
            // Cambios hechos fuera del editor: solo se leen (no se copian a otros).
            watcher.onDidChange(uri => { if (relevant(uri) && !vscode.workspace.textDocuments.some(document => document.uri.toString() === uri.toString())) void run(() => note(uri)); }),
            watcher.onDidDelete(uri => { if (index.delete(key(uri))) changed.fire(); }),
            vscode.workspace.onDidSaveTextDocument(async document => {
                  if (!relevant(document.uri) || isNodeFile(document.uri)) return;
                  const before = saved.get(key(document.uri)), now = await elementIds(document.uri);
                  saved.set(key(document.uri), now);
                  const added = before ? [...now].filter(id => !before.has(id)) : [];
                  if (added.length) await connectShared(document.uri, added).catch(error => log.warn(`Nodos: ${error}`));
            }),
            vscode.workspace.onDidRenameFiles(event => void run(async () => {
                  const files = event.files.map(({ oldUri, newUri }) => ({ oldUri, newUri }));
                  const moved = (uri: vscode.Uri) => {
                        const hit = files.find(({ oldUri }) => uri.path === oldUri.path || uri.path.startsWith(`${oldUri.path}/`));
                        return hit && uri.with({ path: hit.newUri.path + uri.path.slice(hit.oldUri.path.length) });
                  };
                  // Un nodo movido o renombrado: los diagramas que lo usan guardan su nueva ruta.
                  // (por ruta y no por id: la clase puede haber cambiado de nombre a la vez).
                  const affected = new Map([...index].flatMap(([diagram, known]) => {
                        const nodes = [...known.links.values()].flatMap(link => { const to = moved(link.node); return to ? [{ from: link.node, to }] : []; });
                        const from = vscode.Uri.parse(diagram);
                        return nodes.length ? [[key(moved(from) ?? from), nodes] as const] : [];
                  }));
                  for (const [diagram, nodes] of affected) {
                        const uri = vscode.Uri.parse(diagram), project = await projectOf(uri);
                        if (!project) continue;
                        const paths = new Map(nodes.filter(({ to }) => insideTad(to) && to.path.startsWith(`${project.tad.path}/`)).map(({ from, to }) => [storedPath(project, from), storedPath(project, to)]));
                        const next = (entry: unknown) => typeof entry === 'string' ? paths.get(entry) ?? entry
                              : entry && typeof entry === 'object' ? { ...entry, node: paths.get(String((entry as { node?: unknown }).node)) ?? (entry as { node?: unknown }).node } : entry;
                        await rewrite(uri, json => paths.size ? { ...json, [NODE_FILES_KEY]: Object.fromEntries(Object.entries(rawLinks(json)).map(([id, entry]) => [id, next(entry)])) } : undefined)
                              .catch(error => log.warn(`Nodos: ${error}`));
                  }
                  await rebuild();
            }).catch(error => log.warn(`Nodos: ${error}`))),
      );
}
