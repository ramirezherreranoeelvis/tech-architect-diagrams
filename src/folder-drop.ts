import * as vscode from 'vscode';
import * as path from 'node:path';

/**
 * Carpetas y archivos arrastrados desde "Proyectos" a un diagrama de carpetas: se añaden a su código.
 *
 * - Una carpeta entra reducida (`type: list`): su contenido directo (subcarpetas y archivos) se ve como
 *   una lista dentro de ella.
 * - Un archivo entra como `file`.
 * - Cada uno va dentro de la carpeta del diagrama que corresponde a su ruta en el proyecto (p. ej. `dto`
 *   de `backend/application/dto` entra en `folder application` si el diagrama la tiene); si no hay
 *   ninguna, al final del diagrama.
 * - Una carpeta soltada junto con algo de dentro (`src` y `src/app`) entra solo con eso: sus otras subcarpetas no
 *   aparecen (`partial`). Las intermedias que no se eligieron se unen en una ruta (`main/java/org/app`).
 * - Cada carpeta del diagrama se reconoce por su ruta real (`stored`: sus `"folderLinks"`), no por su nombre: una
 *   hija puede llamarse como su padre (`ventas/ventas`) y no se confunden.
 */
export async function addToFolderCode(code: string, items: readonly vscode.Uri[], base: (item: vscode.Uri) => vscode.Uri | undefined, stored: Readonly<Record<string, unknown>> = {}): Promise<AddResult> {
      let next = code;
      const added: string[] = [];
      const skipped: string[] = [];
      const links: Record<string, string> = {};
      const partial: string[] = [];
      const chosen: vscode.Uri[] = [];
      for (const item of items) {
            const name = path.posix.basename(item.path);
            // Ni la carpeta .tad ni los diagramas (ni lo que está dentro de .tad) entran en el diagrama de carpetas.
            if (isDiagramEntry(name) || item.path.split('/').includes('.tad')) { skipped.push(name); continue; }
            if (name && await statOf(item) && !chosen.some(other => other.path === item.path)) chosen.push(item);
      }
      const inside = (item: vscode.Uri, folder: vscode.Uri) => item.path.startsWith(`${folder.path}/`);
      /** Los de una lista que no están dentro de otro de ella. */
      const outermost = (list: readonly vscode.Uri[]) => list.filter(item => !list.some(other => inside(item, other)));
      const add = async (item: vscode.Uri): Promise<void> => {
            const name = path.posix.basename(item.path);
            const inner = chosen.filter(other => inside(other, item));
            const root = base(item);
            const blocks = parseBlocks(next);
            // Solo dentro de la carpeta del diagrama que es su padre real; si no está, suelta en la raíz (y vinculada).
            const known = root ? folderLinksOf({ code: next, folderLinks: { ...stored, ...links } }, root) : undefined;
            const places = root ? await topPlaces(blocks.top, root, known) : new Map<string, vscode.Uri>();
            const target = blockAt(blocks.roots, places, vscode.Uri.joinPath(item, '..'))
                  ?? parentTarget({ roots: blocks.roots.filter(block => !places.has(block.id)) }, segmentsOf(item, root));
            // En la raíz del diagrama puede haber otra con el mismo nombre que es otra carpeta (la hija y su padre).
            const present = target ? target.entries.some(entry => sameName(entry, name))
                  : blocks.top.some(entry => { const place = places.get(entry.id); return place ? samePlace(place, item) : sameName(entry, name); });
            if (present) {
                  // Ya está: lo elegido de dentro entra en ella.
                  if (!inner.length) skipped.push(name);
                  for (const child of outermost(inner)) await add(child);
                  return;
            }
            const ids = usedIds(next);
            const stat = await statOf(item);
            const folder = !!stat && (stat.type & vscode.FileType.Directory) !== 0;
            const lines = inner.length ? await chosenLines(item, inner, ids, shown => { if (root) partial.push(relativeKey(root, shown)); })
                  : folder ? await folderLines(item, name, ids) : [`file ${uniqueId(name, ids)} as ${quote(name)}`];
            next = insert(next, target, lines);
            added.push(name);
            // Suelta en la raíz del diagrama sin estar en la raíz real (`clase` de `src/main/java/org/clase`): se ve
            // independiente, pero queda vinculada a su carpeta real (clic de la rueda, actualizar, sincronizar).
            const relative = root && relativeKey(root, item);
            const id = /^(?:folder|package|file)\s+([A-Za-z_]\w*)/.exec(lines[0] ?? '')?.[1];
            // También la propia carpeta base (`.`: dentro puede haber una con su nombre) y las de fuera de ella.
            if (!target && id && relative && (relative === '.' || relative.includes('/')) && !/(?:^|\/)[A-Za-z]:/.test(relative)) links[id] = relative;
      };
      for (const item of outermost(chosen)) await add(item);
      return { code: next, added, skipped, links, partial };
}

/** Una carpeta con solo lo elegido de dentro; `partial` recibe cada carpeta que no muestra todo su contenido. */
async function chosenLines(root: vscode.Uri, inner: readonly vscode.Uri[], ids: Set<string>, partial: (folder: vscode.Uri) => void): Promise<string[]> {
      interface Chosen { uri: vscode.Uri; selected: boolean; children: Map<string, Chosen> }
      const tree: Chosen = { uri: root, selected: true, children: new Map() };
      for (const item of inner) {
            let node = tree;
            for (const part of path.posix.relative(root.path, item.path).split('/')) {
                  const child: Chosen = node.children.get(part) ?? { uri: vscode.Uri.joinPath(node.uri, part), selected: false, children: new Map() };
                  node.children.set(part, child);
                  node = child;
            }
            node.selected = true;
      }
      const write = async (start: Chosen): Promise<string[]> => {
            let node = start;
            const parts = [path.posix.basename(node.uri.path)];
            while (!node.selected && node.children.size === 1) {
                  const [child] = node.children.values();
                  const stat = await statOf(child.uri);
                  if (!stat || !(stat.type & vscode.FileType.Directory)) break;
                  partial(node.uri);
                  node = child;
                  parts.push(path.posix.basename(node.uri.path));
            }
            const name = parts.join('/');
            if (!node.children.size) {
                  const stat = await statOf(node.uri);
                  return stat && stat.type & vscode.FileType.Directory ? folderLines(node.uri, name, ids) : [`file ${uniqueId(name, ids)} as ${quote(name)}`];
            }
            partial(node.uri);
            const lines = [`folder ${uniqueId(name, ids)} as ${quote(name)} {`];
            for (const child of node.children.values()) lines.push(...(await write(child)).map(line => `  ${line}`));
            return [...lines, '}'];
      };
      return write(tree);
}

export interface AddResult {
      code: string;
      added: string[];
      skipped: string[];
      /** Las sueltas en la raíz del diagrama que no están en la raíz real: id → ruta desde la carpeta base. */
      links: Record<string, string>;
      /** Carpetas reales (ruta desde la base) que entraron solo con lo elegido de dentro. */
      partial: string[];
}

/**
 * Carpetas y archivos sueltos en la raíz del diagrama vinculados a su ruta real (`"folderLinks"` del diagrama:
 * id → ruta desde la carpeta base).
 */
export interface FolderLinks {
      /** Por el nombre que se ve (o el id) de cada uno, en minúsculas, su Uri real. */
      names: ReadonlyMap<string, vscode.Uri>;
      /** Por su id, la Uri real de su primera carpeta: dos sueltas pueden llamarse igual (una carpeta y su hija). */
      ids: ReadonlyMap<string, vscode.Uri>;
      /** Los ids de todo lo suelto, vinculado o no. */
      tops: ReadonlySet<string>;
}

/** Id de la suelta de la raíz del diagrama en la que está un nodo (`ventas.ventas_2` → `ventas`). */
export function rootIdOf(nodeId: string): string {
      return nodeId.split('.')[0];
}

export function folderLinksOf(json: Record<string, unknown>, base: vscode.Uri): FolderLinks {
      const stored = json['folderLinks'];
      const links = new Map<string, vscode.Uri>(), ids = new Map<string, vscode.Uri>(), tops = new Set<string>();
      const found: FolderLinks = { names: links, ids, tops };
      if (!stored || typeof stored !== 'object' || typeof json['code'] !== 'string') return found;
      for (const line of plainFolderCode(json['code']).replace(/\r\n/g, '\n').split('\n')) {
            const top = /^(?:folder|package|file)\s+([A-Za-z_]\w*)(?:\s*:\s*[A-Za-z_][\w.]*)?(?:\s+as\s+(?:'([^']*)'|"([^"]*)"))?/.exec(line);
            if (top) tops.add(top[1]);
            const relative = top && (stored as Record<string, unknown>)[top[1]];
            if (!top || typeof relative !== 'string' || !relative.trim()) continue;
            const uri = vscode.Uri.joinPath(base, ...relative.split('/').filter(Boolean));
            ids.set(top[1], uri);
            // Compactada (`auth/sign-in`): el vínculo es el de su primera carpeta (`auth`).
            const label = (top[2] ?? top[3] ?? top[1]).split('/').map(part => part.trim()).filter(Boolean);
            links.set(label.join('/').toLowerCase(), vscode.Uri.joinPath(uri, ...label.slice(1)));
            if (label.length > 1 && !links.has(label[0].toLowerCase())) links.set(label[0].toLowerCase(), uri);
      }
      return found;
}

/**
 * La Uri real de una cadena de nombres del diagrama que empieza en una suelta vinculada; `undefined` si no empieza en una.
 * `root`: el id de esa suelta, si se sabe (sin él se busca por su nombre, que puede repetirse).
 */
export function linkedPath(links: FolderLinks | undefined, names: readonly string[], root?: string): vscode.Uri | undefined {
      if (!links?.ids.size) return undefined;
      const parts = names.flatMap(name => name.split('/')).filter(Boolean);
      if (root !== undefined && links.tops.has(root)) {
            const own = links.ids.get(root);
            return own && vscode.Uri.joinPath(own, ...parts.slice(1));
      }
      // La suelta puede ser una ruta (`auth/sign-in`): vale la coincidencia más larga.
      for (let length = parts.length; length > 0; length--) {
            const link = links.names.get(parts.slice(0, length).join('/').toLowerCase());
            if (link) return vscode.Uri.joinPath(link, ...parts.slice(length));
      }
      return undefined;
}

/**
 * Carpetas del diagrama que no muestran todo su contenido real (`"folderHidden"`): ruta desde la base → los nombres que se
 * quitaron, o `'*'` si solo está lo elegido (una carpeta padre que se agregó para dar contexto). La sincronización con
 * el disco no los vuelve a poner; "Agregar … faltantes" y "Actualizar", sí.
 */
export type FolderHidden = Record<string, string[] | '*'>;

export function folderHiddenOf(json: Record<string, unknown>): FolderHidden {
      const stored = json['folderHidden'];
      if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return {};
      return Object.fromEntries(Object.entries(stored).filter((entry): entry is [string, string[] | '*'] =>
            entry[1] === '*' || Array.isArray(entry[1]) && entry[1].every(name => typeof name === 'string')));
}

/** Clave de una carpeta real en `"folderHidden"`. */
export function relativeKey(base: vscode.Uri, folder: vscode.Uri): string {
      return path.posix.relative(base.path, folder.path) || '.';
}

/**
 * Lo oculto tras un cambio del código: lo que se quitó del diagrama y sigue en el disco queda oculto; lo que volvió
 * deja de estarlo. Al separar una ruta (`src/app`), `src` queda solo con `app`. `undefined` si no cambia.
 */
export async function trackHidden(before: string, after: string, hidden: FolderHidden, base: vscode.Uri, links?: FolderLinks): Promise<FolderHidden | undefined> {
      const twins = repeatedTops(before, after);
      const old = shownEntries(before, twins), now = shownEntries(after, twins);
      const next: FolderHidden = { ...hidden };
      for (const [key, block] of now.blocks) {
            const previous = old.blocks.get(key);
            const split = !previous && old.passed.has(key);
            const gone = previous ? [...previous.entries].filter(name => !block.entries.has(name)) : [];
            const back = previous ? [...block.entries].filter(name => !previous.entries.has(name)) : [];
            if (!split && !gone.length && !back.length) continue;
            const folder = await realFolder(base, block.names, links, block.root);
            if (!folder) continue;
            const disk = (await visibleChildren(folder)).map(item => item.child);
            const missing = disk.filter(name => !block.entries.has(name.toLowerCase()));
            const at = relativeKey(base, folder);
            const current = next[at];
            if (!missing.length) delete next[at];
            else if (split) next[at] ??= '*';
            else if (current !== '*') {
                  const names = missing.filter(name => current?.includes(name) || gone.includes(name.toLowerCase()));
                  if (names.length) next[at] = names; else delete next[at];
            }
      }
      // Lo de carpetas que ya no están en el diagrama se olvida: si vuelven, entran completas.
      if (Object.keys(next).length) {
            const own = path.posix.basename(base.path).toLowerCase();
            const present = new Set<string>();
            for (const { names, root } of now.names) {
                  const linked = linkedPath(links, names, root);
                  if (linked) { present.add(relativeKey(base, linked).toLowerCase()); continue; }
                  present.add(names.join('/').toLowerCase());
                  if (names[0]?.toLowerCase() === own) present.add(names.slice(1).join('/').toLowerCase() || '.');
            }
            for (const key of Object.keys(next)) if (!present.has(key.toLowerCase())) delete next[key];
      }
      return JSON.stringify(next) === JSON.stringify(hidden) ? undefined : next;
}

/** Lo que se ve en cada carpeta con bloque, por su ruta de nombres; y las carpetas de paso de las rutas compactadas. */
function shownEntries(code: string, twins: ReadonlySet<string>): { blocks: Map<string, { names: string[]; root: string; entries: Set<string> }>; passed: Set<string>; names: { names: string[]; root: string }[] } {
      const blocks = new Map<string, { names: string[]; root: string; entries: Set<string> }>();
      const passed = new Set<string>();
      const names: { names: string[]; root: string }[] = [];
      const stack: string[][] = [];
      let root = '';
      const split = (label: string) => label.split('/').map(part => part.trim()).filter(Boolean);
      // Dos sueltas con el mismo nombre se distinguen por su id.
      const keyOf = (parts: readonly string[]) => (twins.has(parts[0]?.toLowerCase() ?? '') ? `${root}#` : '') + parts.join('/').toLowerCase();
      for (const line of plainFolderCode(code).replace(/\r\n/g, '\n').split('\n')) {
            const declared = DECLARATION.exec(line);
            if (declared) {
                  if (!stack.length) root = declared[3];
                  const own = split(declared[4] ?? declared[5] ?? declared[3]);
                  const parent = stack.at(-1) ?? [];
                  if (stack.length && own[0]) blocks.get(keyOf(parent))?.entries.add(own[0].toLowerCase());
                  const full = [...parent, ...own];
                  if (declared[2].toLowerCase() !== 'file') {
                        for (let length = parent.length + 1; length < full.length; length++) { passed.add(keyOf(full.slice(0, length))); names.push({ names: full.slice(0, length), root }); }
                        names.push({ names: full, root });
                  }
                  if (declared[6]) {
                        if (!blocks.has(keyOf(full))) blocks.set(keyOf(full), { names: full, root, entries: new Set() });
                        stack.push(full);
                  }
                  continue;
            }
            if (/^\s*\}\s*$/.test(line)) stack.pop();
      }
      return { blocks, passed, names };
}

/** Nombres (el de su primera carpeta, en minúsculas) que llevan varias sueltas de la raíz del diagrama en alguno de los códigos. */
function repeatedTops(...codes: string[]): Set<string> {
      const repeated = new Set<string>();
      for (const code of codes) {
            const seen = new Set<string>();
            for (const line of plainFolderCode(code).replace(/\r\n/g, '\n').split('\n')) {
                  const top = /^\S/.test(line) ? DECLARATION.exec(line) : null;
                  const name = top && (top[4] ?? top[5] ?? top[3]).split('/')[0].trim().toLowerCase();
                  if (!name) continue;
                  if (seen.has(name)) repeated.add(name);
                  seen.add(name);
            }
      }
      return repeated;
}

/** Una carpeta o un archivo del código: sangría, palabra, id, nombre y si abre bloque. */
const DECLARATION = /^(\s*)(folder|package|file)\s+([A-Za-z_]\w*)(?:\s*:\s*[A-Za-z_][\w.]*)?(?:\s+as\s+(?:'([^']*)'|"([^"]*)"))?\s*(?:=\s*)?(\{)?\s*$/i;

/** Lo que se muestra de una carpeta del disco: sin carpetas de compilación ni ocultas; carpetas primero. */
async function visibleChildren(folder: vscode.Uri): Promise<{ child: string; isFolder: boolean }[]> {
      const entries = await vscode.workspace.fs.readDirectory(folder).then(value => value, () => [] as [string, vscode.FileType][]);
      return entries
            .filter(([child, type]) => !child.startsWith('.') && !isDiagramEntry(child) && !((type & vscode.FileType.Directory) && SKIPPED.has(child)))
            .map(([child, type]) => ({ child, isFolder: (type & vscode.FileType.Directory) !== 0 }))
            .sort((a, b) => Number(b.isFolder) - Number(a.isFolder) || a.child.localeCompare(b.child, undefined, { numeric: true, sensitivity: 'base' }));
}

/**
 * "Compactar hasta contenido": la carpeta del nodo y las que la siguen mientras cada una tenga dentro solo otra carpeta se
 * unen en una (`java/org/techarquitec/backend`). Manda lo que se ve en el diagrama: `src` con solo `app` se une en `src/app`
 * aunque en el disco tenga más. Donde el diagrama ya no tiene contenido escrito se sigue por el disco, y queda comprimida
 * con el contenido de la última. Conserva el id del nodo (y con él sus estilos). `undefined` si no hay nada que unir.
 */
export async function compactToContent(code: string, nodeId: string, names: string[], base: vscode.Uri, links?: FolderLinks, levels = 64): Promise<string | undefined> {
      code = plainFolderCode(code);
      const entry = locateFolder(code, nodeId);
      let folder = await realFolder(base, names.flatMap(name => name.split('/')), links, rootIdOf(nodeId));
      if (!entry) return undefined;
      const lines = code.replace(/\r\n/g, '\n').split('\n');
      const parts = [entry.label ?? entry.id];
      let current: { start: number; end: number; indent: string } = entry;
      let inside = directEntries(lines, current);
      while (parts.length <= levels && inside.length === 1 && inside[0].keyword !== 'file') {
            const only = inside[0];
            parts.push(only.label);
            folder = folder && await directoryAt(vscode.Uri.joinPath(folder, ...only.label.split('/').filter(Boolean)));
            current = only;
            inside = directEntries(lines, current);
      }
      // Sin contenido escrito: lo que siga en el disco.
      if (!inside.length && folder) while (parts.length <= levels) {
            const children: { child: string; isFolder: boolean }[] = await visibleChildren(folder);
            if (children.length !== 1 || !children[0].isFolder) break;
            folder = vscode.Uri.joinPath(folder, children[0].child);
            parts.push(children[0].child);
      }
      if (parts.length === 1) return undefined;
      const name = parts.join('/');
      const filled = inside.length
            // Con contenido en el diagrama: se queda como estaba, un nivel (o los unidos) más afuera.
            ? [`folder ${entry.id} as ${quote(name)} {`, ...lines.slice(current.start + 1, current.end).map(line => line.startsWith(current.indent) ? line.slice(current.indent.length) : line), '}']
            : folder ? await folderLines(folder, name, usedIds(code), entry.id) : [`folder ${entry.id} as ${quote(name)}`];
      lines.splice(entry.start, entry.end - entry.start + 1, ...filled.map((line, index) => entry.indent + (index === 0 && entry.keyword === 'package' ? line.replace(/^folder/, 'package') : line)));
      return lines.join(code.includes('\r\n') ? '\r\n' : '\n');
}

interface DirectEntry { keyword: string; id: string; label: string; indent: string; start: number; end: number }

/** Lo que hay directamente dentro de una carpeta del código: sus líneas sueltas y sus bloques (con su cierre). */
function directEntries(lines: readonly string[], block: { start: number; end: number }): DirectEntry[] {
      const entries: DirectEntry[] = [];
      let depth = 0;
      for (let index = block.start + 1; index < block.end; index++) {
            const declared = DECLARATION.exec(lines[index]);
            if (declared && depth === 0) entries.push({ keyword: declared[2].toLowerCase(), id: declared[3], label: declared[4] ?? declared[5] ?? declared[3], indent: declared[1], start: index, end: index });
            if (declared?.[6]) depth++;
            else if (depth > 0 && /^\s*\}\s*$/.test(lines[index]) && --depth === 0) entries.at(-1)!.end = index;
      }
      return entries;
}

async function directoryAt(uri: vscode.Uri): Promise<vscode.Uri | undefined> {
      const stat = await statOf(uri);
      return stat && stat.type & vscode.FileType.Directory ? uri : undefined;
}

/**
 * "Agregar carpeta padre" de una suelta en la raíz del diagrama: el nombre de la carpeta real que la contiene y su ruta
 * desde la base (`.` si es la propia base). `undefined` si no se encuentra o si ya es la base.
 */
export async function parentOf(names: readonly string[], base: vscode.Uri, links?: FolderLinks, root?: string): Promise<{ label: string; path: string } | undefined> {
      const parts = names.flatMap(name => name.split('/')).filter(Boolean);
      const entry = linkedPath(links, parts, root) ?? await realEntry(base, parts);
      if (!entry || !parts.length || !await statOf(entry)) return undefined;
      const parent = vscode.Uri.joinPath(entry, ...parts.map(() => '..'));
      if (parent.path !== base.path && !parent.path.startsWith(`${base.path.replace(/\/$/, '')}/`)) return undefined;
      const label = path.posix.basename(parent.path);
      return label ? { label, path: relativeKey(base, parent) } : undefined;
}

/**
 * "Agregar carpetas faltantes" / "Agregar elementos faltantes": lo que está en la carpeta real y no en el diagrama.
 * `rest`: lo que sigue sin mostrarse. `undefined` si no se encuentra la carpeta.
 */
export async function addMissing(code: string, nodeId: string, names: string[], onlyFolders: boolean, base: vscode.Uri, links?: FolderLinks): Promise<{ code: string; added: number; rest: string[]; key: string } | undefined> {
      const folder = await realFolder(base, names.flatMap(name => name.split('/')), links, rootIdOf(nodeId));
      const found = await refreshFolder(code, nodeId, names, base, links);
      if (!folder || !found) return undefined;
      const adding = found.added.filter(item => item.isFolder || !onlyFolders);
      const rest = found.added.filter(item => !adding.includes(item)).map(item => item.name);
      let next = found.apply({ added: adding.map(item => item.name), removed: [] });
      // Expandida, las carpetas nuevas se ven como las que se arrastran: comprimidas con su contenido.
      const entry = locateFolder(next, nodeId);
      const lines = next.replace(/\r\n/g, '\n').split('\n');
      if (entry && !lines.slice(entry.start + 1, entry.end).some((line, index) => /^\s*type\s*:\s*list\s*$/i.test(line) && !directEntries(lines, entry).some(item => item.start < entry.start + 1 + index && entry.start + 1 + index < item.end))) {
            const ids = usedIds(next);
            const fresh = directEntries(lines, entry).filter(item => item.keyword === 'folder' && item.start === item.end && adding.some(added => added.isFolder && added.name === item.label));
            for (const item of fresh.reverse()) lines.splice(item.start, 1, ...(await folderLines(vscode.Uri.joinPath(folder, item.label), item.label, ids, item.id)).map(line => item.indent + line));
            next = lines.join(next.includes('\r\n') ? '\r\n' : '\n');
      }
      return { code: next, added: adding.length, rest, key: relativeKey(base, folder) };
}

/** Cambio de estructura hecho en el lienzo, pendiente en las carpetas reales (ver src/vscode/host.ts). */
export interface FolderOp { kind: 'wrap' | 'unwrap'; names: string[]; folderId?: string }

/** Los cambios pendientes guardados en el diagrama ("pendingFolders"), descartando lo que no tenga forma de cambio. */
export function folderOpsOf(value: unknown): FolderOp[] {
      if (!Array.isArray(value)) return [];
      return value.filter((op): op is FolderOp => !!op && typeof op === 'object' && (op.kind === 'wrap' || op.kind === 'unwrap')
            && Array.isArray(op.names) && op.names.length > 0 && op.names.every((name: unknown) => typeof name === 'string')
            && (op.folderId === undefined || typeof op.folderId === 'string'));
}

/** Qué hará el cambio en el proyecto, para el aviso de confirmación. */
export function describeFolderOp(op: FolderOp, code: string): string {
      const where = op.names.join('/');
      if (op.kind === 'wrap') return `Crear la carpeta «${folderLabel(code, op.folderId) ?? '?'}» y mover ${where} dentro`;
      return `Quitar la carpeta ${where}: su contenido pasa a ${op.names.slice(0, -1).join('/') || 'la carpeta del diagrama'}`;
}

/**
 * Aplica en el disco los cambios de estructura del lienzo, en orden. Mover usa un WorkspaceEdit (como al renombrar
 * en el explorador de VS Code: las extensiones de cada lenguaje pueden actualizar los imports). No sobrescribe nada:
 * si algo ya existe en el destino, ese cambio no se hace y se cuenta en `failed`.
 */
export async function applyFolderOps(base: vscode.Uri, code: string, ops: readonly FolderOp[]): Promise<{ done: string[]; failed: string[]; remaining: FolderOp[] }> {
      const done: string[] = [], failed: string[] = [], remaining: FolderOp[] = [];
      for (const op of ops) {
            const where = op.names.join('/');
            const fail = (text: string) => { failed.push(text); remaining.push(op); };
            const entry = await realEntry(base, op.names);
            if (!entry) { fail(`${where}: no está en el proyecto`); continue; }
            const parent = vscode.Uri.joinPath(entry, '..');
            if (op.kind === 'wrap') {
                  const label = folderLabel(code, op.folderId);
                  if (!label) { fail(`${where}: la carpeta nueva ya no está en el diagrama`); continue; }
                  if (/[\\/:*?"<>|]/.test(label) || label.trim() !== label || label === '.' || label === '..') { fail(`«${label}»: no es un nombre de carpeta válido`); continue; }
                  const target = vscode.Uri.joinPath(parent, label);
                  const existing = await statOf(target);
                  if (existing && !(existing.type & vscode.FileType.Directory)) { fail(`«${label}»: ya existe un archivo con ese nombre`); continue; }
                  const moved = vscode.Uri.joinPath(target, path.posix.basename(entry.path));
                  if (await statOf(moved)) { fail(`${where}: ya existe en «${label}»`); continue; }
                  await vscode.workspace.fs.createDirectory(target);
                  const edit = new vscode.WorkspaceEdit();
                  edit.renameFile(entry, moved, { overwrite: false });
                  if (await vscode.workspace.applyEdit(edit)) done.push(`${where} → ${label}/`);
                  else fail(`${where}: VS Code no pudo moverlo`);
                  continue;
            }
            const stat = await statOf(entry);
            if (!stat || !(stat.type & vscode.FileType.Directory)) { fail(`${where}: no es una carpeta`); continue; }
            const children = await vscode.workspace.fs.readDirectory(entry);
            const taken: string[] = [];
            for (const [name] of children) if (await statOf(vscode.Uri.joinPath(parent, name))) taken.push(name);
            if (taken.length) { fail(`${where}: ya hay ${taken.join(', ')} en la carpeta de arriba`); continue; }
            const edit = new vscode.WorkspaceEdit();
            for (const [name] of children) edit.renameFile(vscode.Uri.joinPath(entry, name), vscode.Uri.joinPath(parent, name), { overwrite: false });
            if (children.length && !await vscode.workspace.applyEdit(edit)) { fail(`${where}: VS Code no pudo mover su contenido`); continue; }
            // Solo se borra si quedó vacía (a la papelera).
            if (!(await vscode.workspace.fs.readDirectory(entry)).length) await vscode.workspace.fs.delete(entry, { recursive: false, useTrash: true }).then(undefined, () => undefined);
            done.push(`${where} quitada`);
      }
      return { done, failed, remaining };
}

/** Nombre (`as '…'`) de la carpeta con ese id en el código; `undefined` si ya no está. */
function folderLabel(code: string, id: string | undefined): string | undefined {
      if (!id) return undefined;
      const entry = locateFolder(code, id);
      return entry ? entry.label ?? entry.id : undefined;
}

/** La carpeta o el archivo del disco con esos nombres: desde la base, o sin el primero si es la propia base. */
async function realEntry(base: vscode.Uri, names: string[]): Promise<vscode.Uri | undefined> {
      const candidates = [names];
      if (names[0]?.toLowerCase() === path.posix.basename(base.path).toLowerCase()) candidates.push(names.slice(1));
      for (const parts of candidates) {
            if (!parts.length) continue;
            const uri = vscode.Uri.joinPath(base, ...parts);
            if (await statOf(uri)) return uri;
      }
      return undefined;
}

function statOf(uri: vscode.Uri): Thenable<vscode.FileStat | undefined> {
      return vscode.workspace.fs.stat(uri).then(value => value, () => undefined);
}

/** Líneas de la carpeta del nodo en el código: su bloque (`{ … }`) o su línea suelta. */
function locateFolder(code: string, nodeId: string): { start: number; end: number; id: string; label?: string; indent: string; keyword: string } | undefined {
      type Found = { path: string; start: number; end: number; id: string; label?: string; indent: string; keyword: string };
      const found: Found[] = [];
      const stack: Found[] = [];
      code.replace(/\r\n/g, '\n').split('\n').forEach((line, index) => {
            const open = /^(\s*)(folder|package)\s+([A-Za-z_]\w*)(?:\s*:\s*[A-Za-z_][\w.]*)?(?:\s+as\s+(?:'([^']*)'|"([^"]*)"))?\s*(?:=\s*)?(\{)?\s*$/i.exec(line);
            const parent = stack.at(-1);
            if (open) {
                  const item: Found = { path: parent ? `${parent.path}.${open[3]}` : open[3], start: index, end: index, id: open[3], label: open[4] ?? open[5], indent: open[1], keyword: open[2].toLowerCase() };
                  if (open[6]) stack.push(item); else found.push(item);
                  return;
            }
            if (parent && /^\s*\}\s*$/.test(line)) { const block = stack.pop()!; block.end = index; found.push(block); }
      });
      const wanted = nodeId.toLowerCase();
      return found.find(item => item.path.toLowerCase() === wanted) ?? found.find(item => item.path.toLowerCase().endsWith(`.${wanted}`));
}

/** Lo que hay escrito dentro de una carpeta del diagrama, como código de otro diagrama. */
export function folderInnerCode(code: string, nodeId: string): string {
      const plain = plainFolderCode(code).replace(/\r\n/g, '\n');
      const at = locateFolder(plain, nodeId);
      if (!at || at.end <= at.start) return '';
      const lines = plain.split('\n').slice(at.start + 1, at.end).filter(line => line.trim());
      const indent = Math.min(...lines.map(line => line.length - line.trimStart().length));
      return lines.map(line => line.slice(indent)).filter(line => /^\s|^(?:folder|package|file)\b|^\}/i.test(line)).join('\n');
}

/** Carpeta reducida: su contenido directo como lista (sin carpetas de compilación ni ocultas). */
async function folderLines(folder: vscode.Uri, name: string, ids: Set<string>, ownId?: string): Promise<string[]> {
      const children = await visibleChildren(folder);
      // Al rellenar una carpeta que ya estaba en el diagrama se conserva su id (y con él sus estilos).
      const id = ownId ?? uniqueId(name, ids);
      if (!children.length) return [`folder ${id} as ${quote(name)}`];
      return [
            `folder ${id} as ${quote(name)} {`,
            '  type: list',
            ...children.slice(0, MAX_CHILDREN).map(({ child, isFolder }) => `  ${isFolder ? 'folder' : 'file'} ${uniqueId(child, ids)} as ${quote(child)}`),
            ...(children.length > MAX_CHILDREN ? [`  file ${uniqueId('more', ids)} as ${quote(`… ${children.length - MAX_CHILDREN} más`)}`] : []),
            '}',
      ];
}

/**
 * Al expandir una carpeta comprimida en el lienzo, sus subcarpetas (que en la lista eran solo un nombre) pasan a
 * ser carpetas comprimidas con su propio contenido, leído del disco: así se recorre el proyecto como un árbol.
 * `before` y `after`: el código antes y después del cambio del lienzo; `base`: la carpeta real del diagrama.
 */
export async function fillExpandedFolders(before: string, after: string, base: vscode.Uri, links?: FolderLinks): Promise<string> {
      before = plainFolderCode(before);
      after = plainFolderCode(after);
      const listedBefore = new Set(listBlocks(before).filter(block => block.listed).map(block => block.path));
      const blocks = listBlocks(after).filter(block => !block.listed && listedBefore.has(block.path));
      if (!blocks.length) return after;
      const eol = after.includes('\r\n') ? '\r\n' : '\n';
      const lines = after.replace(/\r\n/g, '\n').split('\n');
      const ids = usedIds(after);
      // De abajo arriba: reemplazar una línea no mueve las de arriba.
      const leaves = blocks.flatMap(block => block.leaves.map(leaf => ({ block, leaf }))).sort((a, b) => b.leaf.line - a.leaf.line);
      for (const { block, leaf } of leaves) {
            let folder = await realFolder(base, [...block.names, leaf.label ?? leaf.id], links, rootIdOf(block.path));
            if (!folder) continue;
            // Compactada hasta su contenido: mientras dentro haya solo otra carpeta, se unen (`application/service`).
            const parts = [leaf.label ?? leaf.id];
            for (let guard = 0; guard < 64; guard++) {
                  const children = await visibleChildren(folder);
                  if (children.length !== 1 || !children[0].isFolder) break;
                  folder = vscode.Uri.joinPath(folder, children[0].child);
                  parts.push(children[0].child);
            }
            const filled = await folderLines(folder, parts.join('/'), ids, leaf.id);
            // Vacía y sin nada que unir: se queda como estaba. Compactada (`test/java`, con `java` vacía) sí cambia su nombre.
            if (filled.length < 2 && parts.length === 1) continue;
            lines.splice(leaf.line, 1, ...filled.map(line => leaf.indent + line));
      }
      return lines.join(eol);
}

interface ListBlock {
      /** Ids desde la carpeta exterior (`main.java`). */
      path: string;
      /** Nombres (el de `as '…'` o el id) desde la carpeta exterior. */
      names: string[];
      listed: boolean;
      /** Subcarpetas sin contenido escrito (`folder java as 'java'`), directamente dentro. */
      leaves: { line: number; id: string; label?: string; indent: string }[];
}

function listBlocks(code: string): ListBlock[] {
      const blocks: ListBlock[] = [];
      const stack: ListBlock[] = [];
      code.replace(/\r\n/g, '\n').split('\n').forEach((line, index) => {
            const open = /^(\s*)(?:folder|package)\s+([A-Za-z_]\w*)(?:\s+as\s+'([^']*)')?\s*\{\s*$/.exec(line);
            const parent = stack.at(-1);
            if (open) {
                  const block: ListBlock = {
                        path: parent ? `${parent.path}.${open[2]}` : open[2],
                        names: [...(parent?.names ?? []), ...(open[3] ?? open[2]).split('/')],
                        listed: false,
                        leaves: [],
                  };
                  blocks.push(block);
                  stack.push(block);
                  return;
            }
            if (!parent) return;
            if (/^\s*\}\s*$/.test(line)) { stack.pop(); return; }
            if (/^\s*type\s*:\s*list\s*$/i.test(line)) { parent.listed = true; return; }
            const leaf = /^(\s*)(?:folder|package)\s+([A-Za-z_]\w*)(?:\s+as\s+'([^']*)')?\s*$/.exec(line);
            if (leaf && !leaf[3]?.startsWith('…')) parent.leaves.push({ line: index, id: leaf[2], label: leaf[3], indent: leaf[1] });
      });
      return blocks;
}

/** La carpeta del disco con esos nombres: desde la base, o sin el primero si es la propia base. */
export async function realFolder(base: vscode.Uri, names: string[], links?: FolderLinks, root?: string): Promise<vscode.Uri | undefined> {
      // Una suelta vinculada (y lo de dentro): su carpeta real, no la que le tocaría por su sitio en el diagrama.
      const linked = linkedPath(links, names, root);
      if (linked) {
            const stat = await vscode.workspace.fs.stat(linked).then(value => value, () => undefined);
            return stat && (stat.type & vscode.FileType.Directory) ? linked : undefined;
      }
      const candidates = [names];
      if (names[0]?.toLowerCase() === path.posix.basename(base.path).toLowerCase()) candidates.push(names.slice(1));
      for (const parts of candidates) {
            if (!parts.length) continue;
            const uri = vscode.Uri.joinPath(base, ...parts);
            const stat = await vscode.workspace.fs.stat(uri).then(value => value, () => undefined);
            if (stat && (stat.type & vscode.FileType.Directory)) return uri;
      }
      return undefined;
}

interface Block {
      id: string;
      label?: string;
      indent: string;
      /** Línea de la llave de cierre. */
      close: number;
      children: Block[];
      /** Carpetas y archivos dentro (bloques o sueltos). */
      entries: Entry[];
}

interface Entry { id: string; label?: string }

/** Bloques `folder|package id [as '…'] {` … `}` del código, anidados. */
function parseBlocks(code: string): { top: Entry[]; roots: Block[] } {
      const lines = code.split('\n');
      const roots: Block[] = [];
      const top: Entry[] = [];
      const stack: Block[] = [];
      lines.forEach((line, index) => {
            const open = /^(\s*)(?:folder|package)\s+([A-Za-z_]\w*)(?:\s+as\s+'([^']*)')?\s*\{\s*$/.exec(line);
            if (open) {
                  const block: Block = { id: open[2], label: open[3], indent: open[1], close: -1, children: [], entries: [] };
                  const parent = stack.at(-1);
                  (parent ? parent.entries : top).push({ id: block.id, label: block.label });
                  (parent ? parent.children : roots).push(block);
                  stack.push(block);
                  return;
            }
            const leaf = /^\s*(?:folder|package|file)\s+([A-Za-z_]\w*)(?:\s+as\s+'([^']*)')?\s*$/.exec(line);
            if (leaf) { (stack.at(-1)?.entries ?? top).push({ id: leaf[1], label: leaf[2] }); return; }
            if (/^\s*\}\s*$/.test(line) && stack.length) stack.pop()!.close = index;
      });
      return { top, roots: roots.filter(block => block.close >= 0) };
}

function samePlace(a: vscode.Uri, b: vscode.Uri): boolean {
      const plain = (uri: vscode.Uri) => uri.path.replace(/\/$/, '').toLowerCase();
      return plain(a) === plain(b);
}

/**
 * Dónde está en el disco cada suelta de la raíz del diagrama (por su id): la de su vínculo o, sin él, la de su nombre
 * desde la base. Las que no se encuentran (un diagrama escrito a mano) no salen: se reconocen por su nombre.
 */
export async function topPlaces(top: readonly { id: string; label?: string }[], base: vscode.Uri, links?: FolderLinks): Promise<Map<string, vscode.Uri>> {
      const places = new Map<string, vscode.Uri>();
      for (const entry of top) {
            const names = (entry.label ?? entry.id).split('/').map(part => part.trim()).filter(Boolean);
            const place = linkedPath(links, names, entry.id) ?? await realEntry(base, names)
                  ?? (names.length === 1 && names[0].toLowerCase() === path.posix.basename(base.path).toLowerCase() ? base : undefined);
            if (place) places.set(entry.id, place);
      }
      return places;
}

/** La primera carpeta real de cada suelta del diagrama (por su id), como ruta desde la base; las que no se encuentran no salen. */
export async function topFolders(json: Record<string, unknown>, base: vscode.Uri): Promise<Record<string, string[]>> {
      if (typeof json['code'] !== 'string') return {};
      const { top } = parseBlocks(plainFolderCode(json['code']).replace(/\r\n/g, '\n'));
      const places = await topPlaces(top.map(({ id, label }) => ({ id, label: (label ?? id).split('/')[0] })), base, folderLinksOf(json, base));
      return Object.fromEntries([...places].map(([id, place]) => [id, path.posix.relative(base.path, place.path).split('/').filter(Boolean)]));
}

/** El bloque del diagrama que es esa carpeta real, siguiendo desde dónde está cada suelta. */
function blockAt(roots: readonly Block[], places: ReadonlyMap<string, vscode.Uri>, folder: vscode.Uri): Block | undefined {
      const find = (block: Block, place: vscode.Uri): Block | undefined => {
            if (samePlace(place, folder)) return block;
            for (const child of block.children) {
                  const found = child.close >= 0 && find(child, vscode.Uri.joinPath(place, ...(child.label ?? child.id).split('/').filter(Boolean)));
                  if (found) return found;
            }
            return undefined;
      };
      for (const block of roots) {
            const place = places.get(block.id);
            const found = place && find(block, place);
            if (found) return found;
      }
      return undefined;
}

/**
 * La carpeta del diagrama que es la carpeta padre real del elemento: la ruta de bloques (con sus nombres compactados,
 * `java/org`) llega hasta el final de `segments`. Una antecesora más arriba no cuenta: el elemento queda suelto.
 */
function parentTarget(blocks: { roots: Block[] }, segments: string[]): Block | undefined {
      const partsOf = (block: Block) => (block.label ?? block.id).split('/').filter(Boolean).map(part => part.toLowerCase());
      const wanted = segments.map(segment => segment.toLowerCase());
      for (let start = 0; start < wanted.length; start++) {
            let level = blocks.roots, index = start;
            let found: Block | undefined;
            while (index < wanted.length) {
                  const match = level.find(block => block.close >= 0 && partsOf(block).every((part, offset) => wanted[index + offset] === part));
                  if (!match) break;
                  found = match;
                  index += partsOf(match).length;
                  level = match.children;
            }
            if (found && index === wanted.length) return found;
      }
      return undefined;
}

/** Ruta de la carpeta que contiene al elemento, desde la base (incluido el nombre de la base). */
function segmentsOf(item: vscode.Uri, base: vscode.Uri | undefined): string[] {
      const parent = path.posix.dirname(item.path);
      if (!base) return parent.split('/').filter(Boolean);
      const relative = path.posix.relative(base.path, parent);
      if (relative.startsWith('..')) return parent.split('/').filter(Boolean);
      return [path.posix.basename(base.path), ...relative.split('/').filter(Boolean)];
}

/** Por el nombre que se ve: el id de `file ventas as 'ventas.ts'` no es la carpeta `ventas`. */
function sameName(entry: Entry, name: string): boolean {
      return (entry.label ?? entry.id).toLowerCase() === name.toLowerCase();
}

function insert(code: string, target: Block | undefined, lines: string[]): string {
      const eol = code.includes('\r\n') ? '\r\n' : '\n';
      const all = code.replace(/\r\n/g, '\n').split('\n');
      if (!target) {
            while (all.length && !all.at(-1)!.trim()) all.pop();
            return [...all, '', ...lines, ''].join(eol);
      }
      const indent = `${target.indent}  `;
      all.splice(target.close, 0, ...lines.map(line => indent + line));
      return all.join(eol);
}

function usedIds(code: string): Set<string> {
      return new Set([...code.matchAll(/\b(?:folder|package|file)\s+([A-Za-z_]\w*)/g)].map(match => match[1]));
}

function uniqueId(name: string, ids: Set<string>): string {
      let base = name.replace(/\.[^.]+$/, '').replace(/\W+/g, '_').replace(/^_+|_+$/g, '') || 'item';
      if (/^\d/.test(base)) base = `n_${base}`;
      let id = base;
      for (let count = 2; ids.has(id); count++) id = `${base}_${count}`;
      ids.add(id);
      return id;
}

function quote(text: string): string {
      return `'${text.replace(/'/g, '’')}'`;
}

const MAX_CHILDREN = 60;
const SKIPPED = new Set(['node_modules', '.git', '.angular', '.gradle', '.idea', '.next', '.nuxt', '.venv', '__pycache__', 'dist', 'out', 'target', 'build', 'bin', 'obj', 'coverage']);

/**
 * El código de carpetas en su forma normal: `folder x = { __as: 'X'` (forma interna del lector, que el lienzo pudo
 * dejar escrita) vuelve a `folder x as 'X' {`; `folder x = { __as: 'X' }`, a `folder x as 'X'`; `folder x = x`, a `folder x`.
 */
export function plainFolderCode(code: string): string {
      const eol = code.includes('\r\n') ? '\r\n' : '\n';
      return code.replace(/\r\n/g, '\n').split('\n').map(line => {
            const named = /^(\s*)(folder|package|file)\s+([A-Za-z_]\w*)\s*=\s*\{\s*__as:\s*'((?:\\.|[^'\\])*)'\s*(\})?\s*$/i.exec(line);
            if (named) return `${named[1]}${named[2]} ${named[3]} as ${quote(named[4].replace(/\\(.)/g, '$1'))}${named[5] ? '' : ' {'}`;
            const bare = /^(\s*)(folder|package|file)\s+([A-Za-z_]\w*)\s*=\s*([A-Za-z_]\w*)\s*$/i.exec(line);
            return bare && bare[3] === bare[4] ? `${bare[1]}${bare[2]} ${bare[3]}` : line;
      }).join(eol);
}

/**
 * Lo creado o borrado en el disco, en las carpetas que ya están en el diagrama (las que tienen bloque `{ … }`): se
 * agrega o se quita solo. `undefined` si no hay nada que cambiar.
 */
export async function syncFoldersWithDisk(code: string, base: vscode.Uri, links?: FolderLinks, hidden: FolderHidden = {}): Promise<string | undefined> {
      let next = plainFolderCode(code);
      const blocks = listBlocks(next);
      for (const block of blocks) {
            const result = await refreshFolder(next, block.path, block.names, base, links);
            if (!result) continue;
            // Lo que se quitó del diagrama a propósito no vuelve solo.
            const added = result.added.filter(item => !isHidden(hidden, result.key, item.name));
            if (!added.length && !result.removed.length) continue;
            next = result.apply({ added: added.map(item => item.name), removed: result.removed.map(item => item.name) });
      }
      return next === code ? undefined : next;
}

/** Si esa carpeta real (su clave) no muestra ese nombre a propósito. */
export function isHidden(hidden: FolderHidden, key: string, name: string): boolean {
      const names = hidden[key];
      return names === '*' || !!names?.some(other => other.toLowerCase() === name.toLowerCase());
}

/** Archivos de diagrama (`*.tad`, `*.tadiagram`) y la carpeta del proyecto (`.tad`): no son parte del diagrama de carpetas. */
export function isDiagramEntry(name: string): boolean {
      return name === '.tad' || /\.(tad|tadiagram)$/i.test(name);
}

/** Lo que cambia "Actualizar": lo que hay en el disco y no en el diagrama, y lo del diagrama que ya no está en el disco. */
export interface FolderRefresh {
      /** La carpeta real, como en `"folderHidden"`. */
      key: string;
      added: { name: string; isFolder: boolean }[];
      removed: { name: string; start: number; end: number }[];
      apply: (picked: { added: readonly string[]; removed: readonly string[] }) => string;
}

/**
 * "Actualizar" una carpeta del diagrama con su carpeta real: su contenido directo (sin `.tad` ni diagramas). Una entrada
 * compactada (`java/org/app`) cuenta por su primera carpeta. `undefined` si no se encuentra la carpeta.
 */
export async function refreshFolder(code: string, nodeId: string, names: string[], base: vscode.Uri, links?: FolderLinks): Promise<FolderRefresh | undefined> {
      code = plainFolderCode(code);
      const entry = locateFolder(code, nodeId);
      const folder = await realFolder(base, names.flatMap(name => name.split('/')), links, rootIdOf(nodeId));
      if (!entry || !folder) return undefined;
      const eol = code.includes('\r\n') ? '\r\n' : '\n';
      const lines = code.replace(/\r\n/g, '\n').split('\n');
      // Hijos directos del bloque: líneas sueltas o bloques (con su cierre).
      const current: { name: string; start: number; end: number }[] = [];
      if (entry.end > entry.start) {
            let depth = 0;
            let open: { name: string; start: number } | undefined;
            for (let index = entry.start + 1; index < entry.end; index++) {
                  const line = lines[index];
                  const declared = /^\s*(?:folder|package|file)\s+([A-Za-z_]\w*)(?:\s*:\s*[A-Za-z_][\w.]*)?(?:\s+as\s+(?:'([^']*)'|"([^"]*)"))?\s*(?:=\s*)?(\{)?\s*$/.exec(line);
                  if (depth === 0 && declared) {
                        const name = (declared[2] ?? declared[3] ?? declared[1]).split('/')[0];
                        if (declared[4]) { open = { name, start: index }; depth = 1; }
                        else current.push({ name, start: index, end: index });
                        continue;
                  }
                  if (depth > 0) {
                        if (declared?.[4]) depth++;
                        else if (/^\s*\}\s*$/.test(line) && --depth === 0 && open) { current.push({ ...open, end: index }); open = undefined; }
                  }
            }
      }
      const disk = (await visibleChildren(folder)).filter(item => !isDiagramEntry(item.child));
      const has = (name: string) => current.some(item => item.name.toLowerCase() === name.toLowerCase());
      const added = disk.filter(item => !has(item.child)).map(item => ({ name: item.child, isFolder: item.isFolder }));
      const onDisk = new Set(disk.map(item => item.child.toLowerCase()));
      const removed = current.filter(item => !item.name.startsWith('…') && !onDisk.has(item.name.toLowerCase()));
      return {
            key: relativeKey(base, folder), added, removed,
            apply: picked => {
                  const next = [...lines];
                  const ids = usedIds(code);
                  const adding = added.filter(item => picked.added.includes(item.name));
                  // Sin bloque (carpeta vacía en el diagrama): se le abre uno, como lista.
                  if (entry.end === entry.start) {
                        if (!adding.length) return code;
                        const keyword = entry.keyword === 'package' ? 'package' : 'folder';
                        next.splice(entry.start, 1, `${entry.indent}${keyword} ${entry.id} as ${quote(entry.label ?? entry.id)} {`, `${entry.indent}  type: list`,
                              ...adding.map(item => `${entry.indent}  ${item.isFolder ? 'folder' : 'file'} ${uniqueId(item.name, ids)} as ${quote(item.name)}`), `${entry.indent}}`);
                        return next.join(eol);
                  }
                  const inner = `${entry.indent}  `;
                  next.splice(entry.end, 0, ...adding.map(item => `${inner}${item.isFolder ? 'folder' : 'file'} ${uniqueId(item.name, ids)} as ${quote(item.name)}`));
                  // De abajo arriba: quitar líneas no mueve las de arriba.
                  for (const item of removed.filter(entry => picked.removed.includes(entry.name)).sort((a, b) => b.start - a.start)) next.splice(item.start, item.end - item.start + 1);
                  return next.join(eol);
            },
      };
}
