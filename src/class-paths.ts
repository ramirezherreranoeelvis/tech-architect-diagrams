import * as vscode from 'vscode';
import { resolveEntry, sourcePath } from './sql-source';

/**
 * Dónde está el código de cada clase de un diagrama o nodo: `"classFiles": { "AuthApi": "../../src/core/…/auth.ts" }`
 * en su JSON, con rutas relativas al .tad (como `"root"` y `"source"`). Se escribe al crear el diagrama o el nodo
 * desde el código (secuencia o comunicación desde un método, "Convertir en nodo", soltar archivos en un diagrama),
 * así abrir una clase con la rueda va directo a su archivo, sin buscarlo en el proyecto. Las rutas siguen al
 * diagrama y a los archivos cuando se mueven o renombran (ver link-follow.ts).
 */
export const CLASS_FILES_KEY = 'classFiles';

/** `"classFiles"` de un JSON de diagrama, como nombre → texto guardado. */
export function classFilesEntries(json: Record<string, unknown>): Record<string, string> {
      const value = json[CLASS_FILES_KEY];
      if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
      return Object.fromEntries(Object.entries(value as Record<string, unknown>).filter((entry): entry is [string, string] => typeof entry[1] === 'string' && !!entry[1].trim()));
}

/** Las rutas a guardar en `diagram` para cada clase (relativas a él). */
export function classFilesFor(diagram: vscode.Uri, files: ReadonlyMap<string, vscode.Uri> | Record<string, vscode.Uri>): Record<string, string> {
      const entries = files instanceof Map ? [...files.entries()] : Object.entries(files);
      return Object.fromEntries(entries.map(([name, uri]) => [name, sourcePath(diagram, uri)]));
}

/** Las de `json` (guardadas relativas a `from`) vueltas a escribir relativas a `to`. */
export function rebaseClassFiles(json: Record<string, unknown>, from: vscode.Uri, to: vscode.Uri): Record<string, string> {
      return Object.fromEntries(Object.entries(classFilesEntries(json)).map(([name, entry]) => [name, sourcePath(to, resolveEntry(from, entry))]));
}

/** El texto del diagrama: el del editor si está abierto (puede tener cambios sin guardar), si no el del disco. */
async function diagramJson(diagram: vscode.Uri): Promise<Record<string, unknown> | undefined> {
      const open = vscode.workspace.textDocuments.find(document => document.uri.toString() === diagram.toString());
      const text = open?.getText() ?? await vscode.workspace.fs.readFile(diagram).then(bytes => new TextDecoder().decode(bytes), () => undefined);
      if (!text) return undefined;
      try { const value = JSON.parse(text) as unknown; return value && typeof value === 'object' ? value as Record<string, unknown> : undefined; } catch { return undefined; }
}

/** Si una de esas clases se desvinculó a propósito de su archivo (`"Cliente": false`): no se busca por su nombre. */
export async function classFileUnlinked(diagram: vscode.Uri, names: readonly string[]): Promise<boolean> {
      if (!/\.(tad|tadiagram)$/i.test(diagram.path)) return false;
      const value = (await diagramJson(diagram))?.[CLASS_FILES_KEY] as Record<string, unknown> | undefined;
      return !!value && typeof value === 'object' && names.some(name => value[name] === false);
}

/** El archivo guardado en el diagrama para alguno de esos nombres, si existe en el disco. */
export async function storedClassFile(diagram: vscode.Uri, names: readonly string[]): Promise<vscode.Uri | undefined> {
      if (!/\.(tad|tadiagram)$/i.test(diagram.path)) return undefined;
      const json = await diagramJson(diagram);
      if (!json) return undefined;
      const entries = classFilesEntries(json);
      for (const name of names) {
            const entry = entries[name];
            if (!entry) continue;
            const uri = resolveEntry(diagram, entry);
            if (await vscode.workspace.fs.stat(uri).then(() => true, () => false)) return uri;
      }
      return undefined;
}
