import * as vscode from 'vscode';
import * as path from 'node:path';

/**
 * Código del diagrama tomado de otros archivos (`"source"` del .tad), p. ej. el SQL de un diagrama ER:
 *
 * ```json
 * { "source": "../db/schema.sql" }
 * { "source": ["../db/01-tablas.sql", "../db/02-relaciones.sql"] }
 * { "source": "../db/migrations/*.sql" }
 * ```
 *
 * Las rutas son relativas a la carpeta del .tad (o absolutas). Un patrón admite `*` y `?` solo en el
 * nombre del archivo, no en las carpetas. Los archivos se unen en orden natural de nombre (V2 antes que V10).
 */
export interface LinkedSource {
      /** Código unido de todos los archivos, con saltos de línea `\n`. */
      code: string;
      files: vscode.Uri[];
      /** Carpetas y patrones a vigilar para enterarse de archivos nuevos o borrados. */
      patterns: vscode.RelativePattern[];
      /** Un solo archivo concreto: los cambios del lienzo se escriben en él. */
      editable: boolean;
      error?: string;
}

/** Lee `"source"` del JSON del diagrama; `undefined` si el diagrama no está vinculado. */
export function sourceEntries(json: Record<string, unknown>): string[] | undefined {
      const source = json['source'];
      if (typeof source === 'string' && source.trim()) return [source.trim()];
      if (Array.isArray(source)) {
            const entries = source.filter((entry): entry is string => typeof entry === 'string' && !!entry.trim()).map(entry => entry.trim());
            return entries.length ? entries : undefined;
      }
      return undefined;
}

export async function readLinkedSource(diagram: vscode.Uri, entries: string[]): Promise<LinkedSource> {
      const files: vscode.Uri[] = [];
      const patterns: vscode.RelativePattern[] = [];
      const missing: string[] = [];
      let wildcard = false;
      for (const entry of entries) {
            const uri = resolveEntry(diagram, entry);
            const name = path.posix.basename(uri.path);
            const folder = uri.with({ path: path.posix.dirname(uri.path) });
            patterns.push(new vscode.RelativePattern(folder, name));
            if (/[*?]/.test(name)) {
                  wildcard = true;
                  const matcher = wildcardRegExp(name);
                  let names: string[] = [];
                  try { names = (await vscode.workspace.fs.readDirectory(folder)).filter(([file, type]) => type & vscode.FileType.File && matcher.test(file)).map(([file]) => file); }
                  catch { /* carpeta inexistente: se informa abajo */ }
                  if (!names.length) missing.push(entry);
                  names.sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
                  files.push(...names.map(file => vscode.Uri.joinPath(folder, file)));
            } else if (await exists(uri)) {
                  files.push(uri);
            } else {
                  missing.push(entry);
            }
      }
      const texts = await Promise.all(files.map(readText));
      const code = texts.join('\n\n');
      const names = files.map(file => path.posix.basename(file.path)).join(', ');
      return {
            code, files, patterns,
            editable: files.length === 1 && entries.length === 1 && !wildcard,
            error: missing.length ? `No se encontró el SQL vinculado: ${missing.join(', ')} (rutas relativas a ${path.posix.basename(diagram.path)}).`
                  : files.length && !definesTables(code) ? `${names} no tiene ningún CREATE TABLE (p. ej. solo INSERT de datos): el diagrama no tiene tablas que dibujar. Vincula el archivo del esquema.`
                  : undefined,
      };
}

/** ¿El SQL define tablas? Un diagrama ER solo dibuja tablas (CREATE TABLE, o ALTER TABLE en migraciones). */
export function definesTables(sql: string): boolean {
      const withoutComments = sql.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, ' ');
      return /\b(CREATE|ALTER)\s+(OR\s+REPLACE\s+)?(GLOBAL\s+|LOCAL\s+)?(TEMP(ORARY)?\s+|UNLOGGED\s+)?TABLE\b/i.test(withoutComments);
}

/** Texto del archivo: el del editor abierto si lo hay (con cambios sin guardar), si no el del disco. */
export async function readText(uri: vscode.Uri): Promise<string> {
      const open = vscode.workspace.textDocuments.find(document => document.uri.toString() === uri.toString());
      const text = open ? open.getText() : Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8');
      return text.replace(/^﻿/, '').replace(/\r\n/g, '\n');
}

/** Escribe el código del lienzo en el archivo vinculado (queda modificado en VS Code, como cualquier edición). */
export async function writeLinkedFile(uri: vscode.Uri, code: string): Promise<void> {
      const document = await vscode.workspace.openTextDocument(uri);
      const eol = document.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n';
      const text = code.replace(/\r\n/g, '\n').replace(/\n/g, eol);
      if (text === document.getText()) return;
      const edit = new vscode.WorkspaceEdit();
      edit.replace(uri, new vscode.Range(0, 0, document.lineCount, 0), text);
      await vscode.workspace.applyEdit(edit);
}

/** Ruta que se guarda en `"source"`: relativa a la carpeta del diagrama (absoluta si está en otra unidad). */
export function sourcePath(diagram: vscode.Uri, file: vscode.Uri): string {
      if (diagram.scheme !== file.scheme) return file.toString();
      const relative = path.posix.relative(path.posix.dirname(diagram.path), file.path);
      if (/^(\.\.\/)*\/?[A-Za-z]:/.test(relative)) return file.fsPath;
      return relative.startsWith('.') ? relative : `./${relative}`;
}

export function resolveEntry(diagram: vscode.Uri, entry: string): vscode.Uri {
      if (/^[A-Za-z]:[\\/]/.test(entry) || entry.startsWith('\\\\')) return vscode.Uri.file(entry);
      if (/^[a-z][\w+.-]+:\/\//i.test(entry)) return vscode.Uri.parse(entry);
      const normalized = entry.replace(/\\/g, '/');
      if (normalized.startsWith('/')) return diagram.with({ path: normalized });
      return diagram.with({ path: path.posix.normalize(path.posix.join(path.posix.dirname(diagram.path), normalized)) });
}

function wildcardRegExp(pattern: string): RegExp {
      const source = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
      return new RegExp(`^${source}$`, 'i');
}

async function exists(uri: vscode.Uri): Promise<boolean> {
      try { return !!((await vscode.workspace.fs.stat(uri)).type & vscode.FileType.File); } catch { return false; }
}
