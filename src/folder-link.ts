import * as vscode from 'vscode';
import { revealInProjects, techArchitectWasLast } from './projects-view';
import * as path from 'node:path';
import { resolveEntry } from './sql-source';

/**
 * Diagramas de carpetas (`*.folder.tad`) vinculados a la carpeta real del proyecto con `"root"`
 * (ruta relativa al .tad, como `"source"` en los diagramas SQL). Con clic de la rueda sobre una
 * carpeta o archivo del diagrama se abre la que coincide en disco.
 *
 * Coincidencia: la cadena de nombres del diagrama (de la carpeta exterior al nodo) se busca dentro
 * de la carpeta base, primero completa y luego quitando carpetas exteriores. Así funciona tanto si
 * la carpeta exterior del diagrama es la propia raíz vinculada (`backend { src { … } }` con
 * `"root": "../backend"`) como si es una carpeta hija.
 */
export function rootEntry(json: Record<string, unknown>): string | undefined {
      const root = json['root'];
      return typeof root === 'string' && root.trim() ? root.trim() : undefined;
}

export function resolveRoot(diagram: vscode.Uri, entry: string): vscode.Uri {
      return resolveEntry(diagram, entry);
}

/** Ruta guardada en `"root"`: relativa al diagrama si están en la misma unidad. */
export function rootPath(diagram: vscode.Uri, folder: vscode.Uri): string {
      if (diagram.scheme !== folder.scheme) return folder.toString();
      const relative = path.posix.relative(path.posix.dirname(diagram.path), folder.path);
      if (/^(\.\.\/)*\/?[A-Za-z]:/.test(relative)) return folder.fsPath;
      if (!relative) return '.';
      return relative.startsWith('.') ? relative : `./${relative}`;
}

export interface FoundPath { uri: vscode.Uri; directory: boolean }

/**
 * Busca en disco el nodo cuyos nombres son `names` (de la carpeta exterior al nodo). `linked`: la
 * base es la raíz vinculada, así que la carpeta exterior del diagrama puede ser ella misma.
 */
export async function findPath(bases: vscode.Uri[], names: string[], linked: boolean): Promise<FoundPath | undefined> {
      // Un nombre puede traer varias carpetas ("src/main/java").
      const chain = names.map(name => name.split(/[\\/]+/).map(part => part.trim()).filter(part => part && part !== '.')).filter(parts => parts.length);
      if (!chain.length) return undefined;
      for (const base of bases) {
            for (let skip = 0; skip <= chain.length; skip++) {
                  const parts = chain.slice(skip).flat();
                  if (!parts.length) {
                        // Solo la carpeta exterior del diagrama puede ser la base (la raíz vinculada, o una base con su
                        // nombre); un nodo interior que no existe no abre la raíz.
                        if (chain.length > 1) continue;
                        const sameName = path.posix.basename(base.path).toLowerCase() === chain[0].join('/').toLowerCase();
                        if (!linked && !sameName) continue;
                  }
                  if (parts.includes('..')) continue;
                  const uri = vscode.Uri.joinPath(base, ...parts);
                  const stat = await vscode.workspace.fs.stat(uri).then(value => value, () => undefined);
                  if (stat) return { uri, directory: (stat.type & vscode.FileType.Directory) !== 0 };
            }
      }
      return undefined;
}

/**
 * Ids de las entradas del diagrama que no existen en el disco. Cada cadena de nombres se recorre desde la carpeta
 * base; una carpeta que solo está en el diagrama no esconde lo real que tiene dentro (se sigue desde donde se estaba).
 * `linked`: la ruta real de una suelta vinculada.
 */
export async function missingEntries(bases: readonly vscode.Uri[], entries: readonly { id: string; names: readonly string[] }[], linked: (name: string, id: string) => vscode.Uri | undefined): Promise<string[]> {
      const stats = new Map<string, Promise<boolean>>();
      const exists = (uri: vscode.Uri) => {
            const key = uri.toString();
            if (!stats.has(key)) stats.set(key, Promise.resolve(vscode.workspace.fs.stat(uri)).then(() => true, () => false));
            return stats.get(key)!;
      };
      const found = async (base: vscode.Uri, names: readonly string[], id: string) => {
            let at = base, last = false;
            for (const [index, name] of names.entries()) {
                  const parts = name.split(/[\\/]+/).map(part => part.trim()).filter(part => part && part !== '.');
                  const link = index === 0 ? linked(name, id) : undefined;
                  const next = link ?? vscode.Uri.joinPath(at, ...parts);
                  last = parts.length > 0 && !parts.includes('..') && await exists(next);
                  if (last) at = next;
                  // La carpeta exterior del diagrama puede ser la propia base.
                  else if (index === 0 && parts.join('/').toLowerCase() === path.posix.basename(base.path).toLowerCase()) last = true;
            }
            return last;
      };
      const missing = await Promise.all(entries.map(async entry => {
            for (const base of bases) if (await found(base, entry.names, entry.id)) return undefined;
            return entry.id;
      }));
      return missing.filter((id): id is string => id !== undefined);
}

/**
 * Muestra lo encontrado en la barra lateral: en "Proyectos" de TechArchitect si es la vista abierta y lo
 * tiene; si no, en el explorador de VS Code. Un archivo pedido con el clic de la rueda (`reveal` falso)
 * se abre en el editor de al lado.
 */
export async function openFound(found: FoundPath, reveal = false): Promise<void> {
      if (!found.directory && !reveal) {
            // Clic de la rueda sobre un archivo: se señala dónde está (como con una carpeta) y se abre al lado.
            await revealLocation(found, false);
            await vscode.commands.executeCommand('vscode.open', found.uri, { viewColumn: vscode.ViewColumn.Beside, preview: true });
            return;
      }
      await revealLocation(found);
}

/**
 * Muestra la carpeta o el archivo en la barra lateral: en Proyectos si TechArchitect está abierto o, con la barra cerrada, si fue
 * el último panel abierto; si no, en el explorador (o en el del sistema).
 */
async function revealLocation(found: FoundPath, outside = true): Promise<void> {
      if (await techArchitectWasLast() && await revealInProjects(found.uri, { show: true })) return;
      if (vscode.workspace.getWorkspaceFolder(found.uri)) {
            await vscode.commands.executeCommand('revealInExplorer', found.uri);
            if (found.directory) await vscode.commands.executeCommand('list.expand');
      } else if (outside) {
            // Fuera del espacio de trabajo el explorador de VS Code no la tiene: se abre en el del sistema.
            await vscode.commands.executeCommand('revealFileInOS', found.uri);
      }
}
