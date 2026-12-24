import * as vscode from 'vscode';
import * as path from 'node:path';
import { log, parseObject, replaceDocument } from './diagram-editor';
import { relinkedJson } from './link-follow';
import { childDiagramsFolder, insideTad, isProjectDiagram, mirrorOf, projectOf, realOf } from './tad-project';

/**
 * Instancias de un diagrama: Ctrl+C / Ctrl+V en Proyectos copia un diagrama como **instancia** de él, que queda
 * como **fuente de verdad**. Son un espejo exacto: código, estilos y todo lo demás se copian en ambos sentidos (sus rutas,
 * escritas para la carpeta de cada uno). Arrastrar un diagrama a un caso de uso también crea ahí una instancia.
 *
 * La instancia lleva `"instanceOf": "<ruta desde su carpeta del espacio de trabajo>"`; la fuente de verdad no lleva
 * nada (sus instancias se encuentran por esa clave). "Convertir en fuente de verdad" intercambia los papeles; al
 * borrar la fuente de verdad, su primera instancia pasa a serlo; al moverla, sus instancias la siguen.
 */
export const INSTANCE_KEY = 'instanceOf';

const EXCLUDE = '**/{node_modules,target,build,out,dist,.git}/**';
/** Instancia (su uri) → su fuente de verdad. */
const index = new Map<string, vscode.Uri>();
const changed = new vscode.EventEmitter<void>();
/** Lo que el espejo acaba de escribir en cada diagrama: su cambio no se vuelve a copiar (no es del usuario). */
const echoes = new Map<string, string>();
export const onDidChangeInstances = changed.event;

const key = (uri: vscode.Uri) => uri.with({ fragment: '' }).toString();
const isDiagramFile = (uri: vscode.Uri) => /\.(tad|tadiagram)$/i.test(uri.path);

/** El papel de un diagrama: fuente de verdad (tiene instancias), instancia o ninguno. */
export function diagramRole(uri: vscode.Uri): 'source' | 'instance' | undefined {
      if (index.has(key(uri))) return 'instance';
      const wanted = key(uri);
      for (const source of index.values()) if (key(source) === wanted) return 'source';
      return undefined;
}

/** La fuente de verdad de una instancia. */
export const sourceOf = (uri: vscode.Uri): vscode.Uri | undefined => index.get(key(uri));

/** Las instancias de una fuente de verdad. */
export function instancesOf(source: vscode.Uri): vscode.Uri[] {
      const wanted = key(source);
      return [...index.entries()].filter(([, value]) => key(value) === wanted).map(([instance]) => vscode.Uri.parse(instance));
}

/** Ruta guardada en `instanceOf`: desde la carpeta del espacio de trabajo de la instancia (sobrevive a moverla). */
function storedPath(instance: vscode.Uri, source: vscode.Uri): string {
      const root = vscode.workspace.getWorkspaceFolder(instance)?.uri;
      return root ? path.posix.relative(root.path, source.path) : source.path;
}

function resolve(instance: vscode.Uri, stored: string): vscode.Uri {
      const root = vscode.workspace.getWorkspaceFolder(instance)?.uri;
      return root && !stored.startsWith('/') ? vscode.Uri.joinPath(root, ...stored.split('/')) : instance.with({ path: stored, fragment: '' });
}

async function readText(uri: vscode.Uri): Promise<string | undefined> {
      const open = vscode.workspace.textDocuments.find(document => document.uri.toString() === uri.toString());
      if (open) return open.getText();
      return vscode.workspace.fs.readFile(uri).then(bytes => new TextDecoder().decode(bytes), () => undefined);
}

/** Lee un archivo y pone al día su entrada del índice. */
async function note(uri: vscode.Uri): Promise<void> {
      const text = await readText(uri);
      const stored = text?.includes(`"${INSTANCE_KEY}"`) ? parseObject(text)?.[INSTANCE_KEY] : undefined;
      const before = index.get(key(uri))?.toString();
      if (typeof stored === 'string') index.set(key(uri), resolve(uri, stored)); else index.delete(key(uri));
      if (index.get(key(uri))?.toString() !== before) changed.fire();
}

async function rebuild(): Promise<void> {
      // Se cambia de una vez al final: mientras se lee, el índice de antes sigue valiendo.
      const found = new Map<string, vscode.Uri>();
      for (const uri of await vscode.workspace.findFiles('**/*.{tad,tadiagram}', EXCLUDE, 10000)) {
            const text = await readText(uri);
            if (!text?.includes(`"${INSTANCE_KEY}"`)) continue;
            const stored = parseObject(text)?.[INSTANCE_KEY];
            if (typeof stored === 'string') found.set(key(uri), resolve(uri, stored));
      }
      index.clear();
      found.forEach((source, instance) => index.set(instance, source));
      changed.fire();
}

/** Escribe el JSON de un diagrama: en el editor si está abierto (deshacer, Ctrl+S), si no en el disco. */
async function writeJson(uri: vscode.Uri, value: Record<string, unknown>): Promise<void> {
      const open = vscode.workspace.textDocuments.find(document => document.uri.toString() === uri.toString());
      if (open) { await replaceDocument(open, value, () => undefined); return; }
      const before = await readText(uri);
      const eol = before?.includes('\r\n') ? '\r\n' : '\n';
      await vscode.workspace.fs.writeFile(uri, Buffer.from(`${JSON.stringify(value, null, 2)}\n`.replace(/\n/g, eol), 'utf8'));
}

const withoutKey = (value: Record<string, unknown>) => { const copy = { ...value }; delete copy[INSTANCE_KEY]; return copy; };

/** Lleva el contenido de `from` a toda su familia (su fuente de verdad y las instancias de esta). */
export async function mirror(from: vscode.Uri): Promise<void> {
      const text = await readText(from);
      const value = text === undefined ? undefined : parseObject(text);
      if (!value) return;
      const source = sourceOf(from) ?? from;
      const family = [source, ...instancesOf(source)].filter(uri => key(uri) !== key(from));
      if (!family.length) return;
      const content = withoutKey(value);
      for (const member of family) {
            const current = parseObject(await readText(member) ?? '');
            if (!current) continue;
            const own = relinkedJson(content, from, member);
            const wanted = JSON.stringify(own);
            if (JSON.stringify(withoutKey(current)) === wanted) continue;
            const next = typeof current[INSTANCE_KEY] === 'string' ? { ...own, [INSTANCE_KEY]: current[INSTANCE_KEY] } : own;
            log.info(`Instancias: ${vscode.workspace.asRelativePath(from)} → ${vscode.workspace.asRelativePath(member)}`);
            echoes.set(key(member), wanted);
            await writeJson(member, next);
      }
}

/** Nombre libre para la copia: `x.sequence.tad` → `x copia.sequence.tad`, `x copia 2.sequence.tad`… (con `keep`, el mismo si está libre). */
export async function freeName(folder: vscode.Uri, name: string, keep = false): Promise<vscode.Uri> {
      if (keep && !await vscode.workspace.fs.stat(vscode.Uri.joinPath(folder, name)).then(() => true, () => false)) return vscode.Uri.joinPath(folder, name);
      const match = /^(.*?)((?:\.[\w-]+)?\.(?:tad|tadiagram))$/i.exec(name);
      const [base, suffix] = match ? [match[1], match[2]] : [name, ''];
      for (let n = 1; ; n++) {
            const uri = vscode.Uri.joinPath(folder, `${base} copia${n > 1 ? ` ${n}` : ''}${suffix}`);
            if (!await vscode.workspace.fs.stat(uri).then(() => true, () => false)) return uri;
      }
}

/** La carpeta donde se pega: la del elemento elegido; un diagrama de proyecto va a la copia de `.tad` de esa carpeta. */
async function pasteFolder(target: vscode.Uri, copied: vscode.Uri): Promise<vscode.Uri> {
      const clean = target.with({ fragment: '' });
      // Sobre un diagrama del proyecto: dentro de él (su carpeta `X.<tipo>.diagrams`), venga de donde venga.
      if (isProjectDiagram(target)) return childDiagramsFolder(clean);
      const isFolder = await vscode.workspace.fs.stat(clean).then(stat => (stat.type & vscode.FileType.Directory) !== 0, () => false);
      const folder = isFolder ? clean : vscode.Uri.joinPath(clean, '..');
      if (!insideTad(copied)) return insideTad(folder) ? realOf(folder) : folder;
      if (insideTad(folder)) return folder;
      const project = await projectOf(folder);
      return project ? mirrorOf(project, folder) : folder;
}

/**
 * Pega los diagramas copiados como instancias (de su fuente de verdad, si ya eran instancias). Devuelve las nuevas. Con
 * `into`, en esa carpeta (la de un caso de uso) y con su mismo nombre si está libre.
 */
export async function pasteInstances(copied: readonly vscode.Uri[], target: vscode.Uri, into?: vscode.Uri): Promise<vscode.Uri[]> {
      const created: vscode.Uri[] = [];
      for (const item of copied) {
            const text = await readText(item);
            const value = text === undefined ? undefined : parseObject(text);
            if (!value) continue;
            const source = sourceOf(item) ?? item;
            const folder = into ?? await pasteFolder(target, item);
            await vscode.workspace.fs.createDirectory(folder);
            const uri = await freeName(folder, path.posix.basename(item.path), !!into);
            await writeJson(uri, { ...relinkedJson(withoutKey(value), item, uri), [INSTANCE_KEY]: storedPath(uri, source) });
            index.set(key(uri), source);
            created.push(uri);
            log.info(`Instancias: ${vscode.workspace.asRelativePath(uri)} es instancia de ${vscode.workspace.asRelativePath(source)}`);
      }
      if (created.length) changed.fire();
      return created;
}

/** Una instancia pasa a ser la fuente de verdad: la anterior y las demás instancias pasan a apuntar a ella. */
export async function makeSource(instance: vscode.Uri): Promise<void> {
      const old = sourceOf(instance);
      if (!old) return;
      const others = [old, ...instancesOf(old).filter(uri => key(uri) !== key(instance))];
      await setSourceOf(instance, undefined);
      for (const member of others) await setSourceOf(member, instance);
      changed.fire();
      void vscode.window.showInformationMessage(`${path.posix.basename(instance.path)} es ahora la fuente de verdad (${others.length} instancia${others.length === 1 ? '' : 's'}).`);
}

async function setSourceOf(uri: vscode.Uri, source: vscode.Uri | undefined): Promise<void> {
      const current = parseObject(await readText(uri) ?? '');
      if (!current) return;
      await writeJson(uri, source ? { ...withoutKey(current), [INSTANCE_KEY]: storedPath(uri, source) } : withoutKey(current));
      if (source) index.set(key(uri), source); else index.delete(key(uri));
}

/** Se borró una fuente de verdad: su primera instancia pasa a serlo (las demás la siguen). */
export async function sourceDeleted(uri: vscode.Uri): Promise<void> {
      index.delete(key(uri));
      const [heir, ...rest] = instancesOf(uri);
      if (!heir) { changed.fire(); return; }
      await setSourceOf(heir, undefined);
      for (const member of rest) await setSourceOf(member, heir);
      changed.fire();
      log.info(`Instancias: se borró ${vscode.workspace.asRelativePath(uri)}; ${vscode.workspace.asRelativePath(heir)} es ahora la fuente de verdad`);
}

const under = (uri: vscode.Uri, folder: vscode.Uri) => uri.path === folder.path || uri.path.startsWith(`${folder.path}/`);

/** Se borró un diagrama o una carpeta: sus instancias salen del índice y las fuentes de verdad borradas pasan a otra. */
export async function diagramsDeleted(uri: vscode.Uri): Promise<void> {
      for (const [instance] of [...index.entries()]) if (under(vscode.Uri.parse(instance), uri)) index.delete(instance);
      const sources = [...new Set([...index.values()].filter(source => under(source, uri)).map(key))];
      for (const source of sources) await sourceDeleted(vscode.Uri.parse(source));
      changed.fire();
}

export function registerDiagramInstances(): vscode.Disposable {
      void rebuild().catch(error => log.warn(`Instancias: ${error}`));
      let renames: Promise<unknown> = Promise.resolve();
      const timers = new Map<string, ReturnType<typeof setTimeout>>();
      const later = (uri: vscode.Uri) => {
            if (!isDiagramFile(uri)) return;
            clearTimeout(timers.get(key(uri)));
            timers.set(key(uri), setTimeout(() => {
                  timers.delete(key(uri));
                  void (async () => {
                        await note(uri);
                        if (!diagramRole(uri)) return;
                        const value = parseObject(await readText(uri) ?? '');
                        if (value && echoes.get(key(uri)) === JSON.stringify(withoutKey(value))) { echoes.delete(key(uri)); return; }
                        await mirror(uri);
                  })().catch(error => log.warn(`Instancias: ${error}`));
            }, 400));
      };
      const watcher = vscode.workspace.createFileSystemWatcher('**/*.{tad,tadiagram}');
      return vscode.Disposable.from(
            watcher,
            vscode.workspace.onDidChangeTextDocument(event => { if (event.contentChanges.length) later(event.document.uri); }),
            // Cambios hechos fuera del editor (otra herramienta, git): solo los de archivos que no están abiertos.
            watcher.onDidChange(uri => { if (!vscode.workspace.textDocuments.some(document => document.uri.toString() === uri.toString())) later(uri); }),
            watcher.onDidCreate(uri => void note(uri)),
            // Guardar uno guarda los demás de su familia que el espejo dejó sin guardar.
            vscode.workspace.onDidSaveTextDocument(document => {
                  if (!diagramRole(document.uri)) return;
                  const source = sourceOf(document.uri) ?? document.uri;
                  for (const member of [source, ...instancesOf(source)]) {
                        const open = vscode.workspace.textDocuments.find(item => item.uri.toString() === member.toString());
                        if (open?.isDirty && open !== document) void open.save();
                  }
            }),
            // Uno detrás de otro: mover un diagrama o un caso mueve también su carpeta, con su propio aviso.
            vscode.workspace.onDidRenameFiles(event => { renames = renames.then(async () => {
                  for (const { oldUri, newUri } of event.files) {
                        // Las instancias de lo movido apuntan a su nuevo lugar (también si se movió su carpeta).
                        for (const [instance, source] of [...index.entries()]) {
                              if (!under(source, oldUri)) continue;
                              const moved = source.with({ path: newUri.path + source.path.slice(oldUri.path.length) });
                              const instanceUri = vscode.Uri.parse(instance);
                              const now = under(instanceUri, oldUri) ? instanceUri.with({ path: newUri.path + instanceUri.path.slice(oldUri.path.length) }) : instanceUri;
                              await setSourceOf(now, moved).catch(error => log.warn(`Instancias: ${error}`));
                        }
                  }
                  await rebuild();
            }).catch(error => log.warn(`Instancias: ${error}`)); }),
            vscode.workspace.onDidDeleteFiles(async event => { for (const uri of event.files) await diagramsDeleted(uri); }),
      );
}
