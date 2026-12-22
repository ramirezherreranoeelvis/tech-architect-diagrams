import * as vscode from 'vscode';
import * as path from 'node:path';
import { CLASS_LANGUAGES } from './class-languages';
import { log, parseObject, replaceDocument } from './diagram-editor';
import { renameClassNodes } from './class-nodes';
import { classNames } from './member-sync';
import { diagramElements } from './tad-project';

/**
 * El archivo de la clase es la fuente de verdad de los diagramas:
 * - renombrarlo (en el explorador, con F2 o con una refactorización) renombra la clase en todos los diagramas del
 *   proyecto, sin preguntar;
 * - borrarlo pregunta si quitarla también de los diagramas que la usan (por defecto se conservan).
 */

const CLASS_EXTENSIONS = new Set(CLASS_LANGUAGES.map(language => path.posix.extname(language.file('X')).slice(1).toLowerCase()));
const EXCLUDE = '**/{node_modules,target,build,out,dist,.git}/**';
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** El nombre de la clase de un archivo (`Pedido.java` → Pedido, `pedido_item.py` → PedidoItem), si es de una clase. */
export function classOfFile(uri: vscode.Uri): string | undefined {
      const file = path.posix.basename(uri.path);
      const extension = path.posix.extname(file).slice(1).toLowerCase();
      if (!CLASS_EXTENSIONS.has(extension)) return undefined;
      const base = file.slice(0, -(extension.length + 1));
      if (!base) return undefined;
      return /[_-]/.test(base) || base === base.toLowerCase() ? base.split(/[_-]/).filter(Boolean).map(part => part[0].toUpperCase() + part.slice(1)).join('') : base;
}

/** Sentencias de nivel superior (un bloque `{ … }` es una sola). */
function statements(lines: readonly string[]): { start: number; end: number }[] {
      const result: { start: number; end: number }[] = [];
      for (let index = 0; index < lines.length; index++) {
            if (!lines[index].trim()) continue;
            const start = index;
            let depth = (lines[index].match(/\{/g) ?? []).length - (lines[index].match(/\}/g) ?? []).length;
            while (depth > 0 && index + 1 < lines.length) { index++; depth += (lines[index].match(/\{/g) ?? []).length - (lines[index].match(/\}/g) ?? []).length; }
            result.push({ start, end: index });
      }
      return result;
}

/** Los elementos del diagrama que son la clase `name` (por su nombre, su etiqueta o su tipo `x: Name`). */
function elementsOf(code: string, name: string): { id: string; line: number }[] {
      const lines = code.replace(/\r\n/g, '\n').split('\n');
      const wanted = name.toLowerCase();
      const typed = new RegExp(`:\\s*${escape(name)}\\b`);
      return diagramElements(code)
            .filter(element => element.keyword !== 'lane' && (classNames(element)[0]?.toLowerCase() === wanted || element.id === name || element.keyword === 'object' && typed.test(lines[element.line].split(/\s+as\s+/)[0])))
            .map(element => ({ id: element.id, line: element.line }));
}

/** El diagrama usa la clase `name`: la declara, o (actividades) tiene un carril o una actividad vinculados a ella. */
export function usesClass(code: string, name: string): boolean {
      return elementsOf(code, name).length > 0 || new RegExp(`@(?:class\\s+${escape(name)}\\b|method\\s+${escape(name)}\\.)`).test(code);
}

/** El código sin la clase `name`: su declaración, las relaciones y mensajes que la tocan y, en actividades, sus carriles y actividades vinculados. */
export function removeClassFromCode(code: string, name: string): { code: string; ids: string[] } {
      const eol = code.includes('\r\n') ? '\r\n' : '\n';
      const lines = code.replace(/\r\n/g, '\n').split('\n');
      const ids = new Set(elementsOf(code, name).map(element => element.id));
      const blocks = statements(lines);
      const removed = new Set<number>();
      const linked = new RegExp(`\\s@(?:class\\s+${escape(name)}\\b|method\\s+${escape(name)}\\.)`);
      for (const block of blocks) {
            const first = lines[block.start];
            const declared = /^\s*(?:abstract\s+)?[A-Za-z][\w-]*\s+([A-Za-z_$][\w$]*)\b/.exec(first)?.[1];
            if (declared && ids.has(declared) && elementsOf(lines.slice(block.start, block.end + 1).join('\n'), name).length) { for (let line = block.start; line <= block.end; line++) removed.add(line); continue; }
            // Actividades: el carril (`@class Name`) y las actividades (`@method Name.x`) vinculados.
            if (linked.test(first.split('{')[0])) {
                  if (!/^\s*lane\s/i.test(first) && declared) ids.add(declared);
                  for (let line = block.start; line <= block.end; line++) removed.add(line);
            }
      }
      // Relaciones, mensajes y transiciones que la tocan (lo de antes de `:`, que es su texto).
      const arrow = /(?:<?-{1,2}[>|*ox]|<?\.{2}[>|]|--|\.\.)/;
      for (const block of blocks) {
            if (removed.has(block.start) || block.start !== block.end) continue;
            const head = lines[block.start].split(':')[0];
            if (!arrow.test(head)) continue;
            const tokens = head.match(/[A-Za-z_$][\w$]*/g) ?? [];
            if (tokens.some(token => ids.has(token))) removed.add(block.start);
      }
      let next = lines.filter((_, index) => !removed.has(index));
      // Carriles: sin sus actividades en `elements: [...]`.
      next = next.map(line => line.replace(/(elements\s*:\s*\[)([^\]]*)(\])/, (_all, open, items: string, close) => `${open}${items.split(',').map(item => item.trim()).filter(item => item && !ids.has(item)).join(', ')}${close}`));
      return { code: next.join('\n').replace(/\n{3,}/g, '\n\n').split('\n').join(eol), ids: [...ids] };
}

/** El código con la clase `from` renombrada a `to` (declaración, etiquetas, tipos, relaciones y vínculos `@class` / `@method`). */
export function renameClassInCode(code: string, from: string, to: string): string {
      return code.replace(new RegExp(`(?<![\\w$])${escape(from)}(?![\\w$])`, 'g'), to);
}

/** Estilos con los elementos `ids` quitados, o con `from` renombrado a `to` en las claves. */
export function editStyles(styles: unknown, edit: { remove?: readonly string[]; from?: string; to?: string }): unknown {
      if (!styles || typeof styles !== 'object') return styles;
      const root = { ...(styles as Record<string, unknown>) };
      for (const section of ['nodes', 'edges']) {
            const entries = root[section];
            if (!entries || typeof entries !== 'object') continue;
            const next: Record<string, unknown> = {};
            for (const [key, value] of Object.entries(entries as Record<string, unknown>)) {
                  const parts = key.split(/[:#]/);
                  if (edit.remove?.some(id => parts.includes(id))) continue;
                  next[edit.from && edit.to ? renameClassInCode(key, edit.from, edit.to) : key] = value;
            }
            root[section] = next;
      }
      return root;
}

/** Los diagramas del espacio de trabajo de `near` que usan la clase `name`. */
export async function diagramsUsing(name: string, near: vscode.Uri): Promise<vscode.Uri[]> {
      const folder = vscode.workspace.getWorkspaceFolder(near);
      const pattern = folder ? new vscode.RelativePattern(folder, '**/*.{tad,tadiagram}') : '**/*.{tad,tadiagram}';
      const found: vscode.Uri[] = [];
      for (const uri of await vscode.workspace.findFiles(pattern, EXCLUDE, 5000)) {
            const open = vscode.workspace.textDocuments.find(document => document.uri.toString() === uri.toString());
            const text = open?.getText() ?? new TextDecoder().decode(await vscode.workspace.fs.readFile(uri).then(value => value, () => new Uint8Array()));
            const code = parseObject(text)?.['code'];
            if (typeof code === 'string' && usesClass(code, name)) found.push(uri);
      }
      return found;
}

export async function rewrite(uri: vscode.Uri, change: (json: Record<string, unknown>) => Record<string, unknown> | undefined): Promise<boolean> {
      const document = await vscode.workspace.openTextDocument(uri);
      const json = parseObject(document.getText());
      if (!json) return false;
      const next = change(json);
      if (!next) return false;
      const wasDirty = document.isDirty;
      await replaceDocument(document, next, () => undefined);
      if (!wasDirty) await document.save();
      return true;
}

/** Quita las clases `names` de los diagramas que las usan, tras preguntar (por defecto se conservan). */
export async function askRemoveFromDiagrams(names: readonly string[], near: vscode.Uri): Promise<void> {
      const uses = new Map<string, vscode.Uri[]>();
      for (const name of names) {
            const diagrams = await diagramsUsing(name, near);
            if (diagrams.length) uses.set(name, diagrams);
      }
      if (!uses.size) return;
      const all = [...new Map([...uses.values()].flat().map(uri => [uri.toString(), uri])).values()];
      const label = [...uses.keys()].join(', ');
      // El primer botón es el de Enter: conservarla en los diagramas.
      const keep = 'No, conservarla en los diagramas';
      const remove = 'Sí, quitarla de los diagramas';
      const answer = await vscode.window.showWarningMessage(`¿Quitar ${label} también de ${all.length === 1 ? 'el diagrama' : `los ${all.length} diagramas`} que ${uses.size === 1 ? 'la usan' : 'las usan'}?`, {
            modal: true,
            detail: `${all.map(uri => vscode.workspace.asRelativePath(uri)).join('\n')}\n\nSe quita su elemento, sus relaciones y mensajes y, en actividades, sus carriles y actividades vinculados. Se puede deshacer en cada diagrama (Ctrl+Z).`,
      }, keep, remove);
      if (answer !== remove) return;
      let changed = 0;
      for (const uri of all) {
            const done = await rewrite(uri, json => {
                  let code = typeof json['code'] === 'string' ? json['code'] : '';
                  const ids: string[] = [];
                  for (const name of uses.keys()) { const result = removeClassFromCode(code, name); code = result.code; ids.push(...result.ids); }
                  return code === json['code'] ? undefined : { ...json, code, ...(json['styles'] !== undefined ? { styles: editStyles(json['styles'], { remove: ids }) } : {}) };
            }).catch(error => { log.warn(`Quitar ${label} de ${uri.path}: ${error}`); return false; });
            if (done) changed++;
      }
      log.info(`${label} quitada de ${changed} diagramas`);
      void vscode.window.showInformationMessage(`${label}: quitada de ${changed} ${changed === 1 ? 'diagrama' : 'diagramas'}.`);
}

/** Los vínculos de la clase (su archivo y su nodo) con su nuevo nombre. */
function renamedKeys(json: Record<string, unknown>, from: string, to: string): Record<string, unknown> {
      return Object.fromEntries(['classFiles', 'nodeFiles'].flatMap(section => {
            const value = json[section];
            return value && typeof value === 'object' && from in value ? [[section, Object.fromEntries(Object.entries(value).map(([name, entry]) => [name === from ? to : name, entry]))]] : [];
      }));
}

/** Renombra la clase `from` a `to` en todos los diagramas que la usan (sin preguntar: el archivo manda). */
export async function renameInDiagrams(from: string, to: string, near: vscode.Uri): Promise<number> {
      let changed = 0;
      for (const uri of await diagramsUsing(from, near)) {
            const done = await rewrite(uri, json => {
                  const code = typeof json['code'] === 'string' ? json['code'] : '';
                  const next = renameClassInCode(code, from, to);
                  return next === code ? undefined : { ...json, code: next, ...renamedKeys(json, from, to), ...(json['styles'] !== undefined ? { styles: editStyles(json['styles'], { from, to }) } : {}) };
            }).catch(error => { log.warn(`Renombrar ${from} en ${uri.path}: ${error}`); return false; });
            if (done) changed++;
      }
      return changed;
}

/** Renombrar o borrar archivos de clase fuera de Proyectos (explorador, F2, refactorizaciones): los diagramas siguen al archivo. */
export function registerClassFileSync(): vscode.Disposable {
      return vscode.Disposable.from(
            vscode.workspace.onDidRenameFiles(async event => {
                  for (const { oldUri, newUri } of event.files) {
                        const from = classOfFile(oldUri), to = classOfFile(newUri);
                        if (!from || !to || from === to) continue;
                        const changed = await renameInDiagrams(from, to, newUri).catch(() => 0);
                        await renameClassNodes(from, to, newUri).catch(error => log.warn(`Renombrar el nodo ${from}: ${error}`));
                        if (changed) {
                              log.info(`Clase ${from} → ${to} en ${changed} diagramas`);
                              void vscode.window.showInformationMessage(`${from} → ${to}: actualizada en ${changed} ${changed === 1 ? 'diagrama' : 'diagramas'}.`);
                        }
                  }
            }),
            vscode.workspace.onDidDeleteFiles(async event => {
                  const names = event.files.map(classOfFile).filter((name): name is string => !!name);
                  if (names.length) await askRemoveFromDiagrams(names, event.files[0]);
            }),
      );
}
