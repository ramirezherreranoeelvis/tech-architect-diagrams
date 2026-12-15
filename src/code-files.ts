import * as vscode from 'vscode';
import { classFileIndex } from './member-sync';
import { languageOfFile, readCodeTypes, type CodeType } from './code-types';

/**
 * Los tipos del código del proyecto, en todos los lenguajes (ver code-types.ts). En Java cada clase tiene su archivo
 * (`Pedido.java`); en TypeScript, JavaScript, PHP o Python un archivo puede tener varias (`modelo.ts`), así que una clase
 * se busca primero por el nombre del archivo y, si no, dentro de los archivos del proyecto.
 */
export interface FoundType { type: CodeType; uri: vscode.Uri }

const read = new Map<string, { version: number; types: CodeType[] }>();

/** Los tipos de un archivo (vacío si no es de código o no se puede leer). Se recuerdan mientras el archivo no cambie. */
export async function readCodeFile(uri: vscode.Uri): Promise<CodeType[]> {
      const language = languageOfFile(uri.path);
      if (!language) return [];
      const stat = await vscode.workspace.fs.stat(uri).then(value => value, () => undefined);
      if (!stat) return [];
      const known = read.get(uri.toString());
      if (known && known.version === stat.mtime + stat.size) return known.types;
      const text = await vscode.workspace.fs.readFile(uri).then(bytes => new TextDecoder().decode(bytes), () => undefined);
      const types = text === undefined ? [] : readCodeTypes(text, language);
      read.set(uri.toString(), { version: stat.mtime + stat.size, types });
      return types;
}

const snake = (name: string) => name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();

/**
 * El tipo de cada nombre, en los lenguajes dados (todos, sin ellos): el del archivo con su nombre (`Pedido.java`,
 * `pedido.py`) o, si no hay, el primero que lo declare en los archivos del proyecto, los más cercanos a `near` primero.
 */
export async function findCodeTypes(names: readonly string[], near: vscode.Uri, languages?: readonly string[]): Promise<Map<string, FoundType>> {
      const found = new Map<string, FoundType>();
      const wanted = new Set(names.filter(name => /^[A-Za-z_$][\w$]*$/.test(name)));
      if (!wanted.size) return found;
      const index = await classFileIndex().catch(() => new Map<string, vscode.Uri[]>());
      const accepted = (uri: vscode.Uri) => { const language = languageOfFile(uri.path); return !!language && (!languages?.length || languages.includes(language)); };
      const closeness = (uri: vscode.Uri) => {
            const a = near.path.toLowerCase().split('/'), b = uri.path.toLowerCase().split('/');
            let same = 0;
            while (same < a.length && same < b.length && a[same] === b[same]) same++;
            return same;
      };
      const byCloseness = (uris: vscode.Uri[]) => [...uris].sort((x, y) => closeness(y) - closeness(x));
      const take = async (uris: readonly vscode.Uri[]) => {
            for (const uri of uris) {
                  if (![...wanted].some(name => !found.has(name))) return;
                  for (const type of await readCodeFile(uri)) if (wanted.has(type.name) && !found.has(type.name)) found.set(type.name, { type, uri });
            }
      };
      // 1. Por el nombre del archivo.
      const named = [...index.entries()].filter(([file]) => [...wanted].some(name => file.replace(/\.[^.]+$/, '') === name.toLowerCase() || file.replace(/\.[^.]+$/, '') === snake(name)));
      await take(byCloseness(named.flatMap(([, uris]) => uris).filter(accepted)));
      // 2. Dentro de los archivos del proyecto (varias clases por archivo): solo se leen los que mencionan el nombre.
      const missing = [...wanted].filter(name => !found.has(name));
      if (!missing.length) return found;
      const folder = vscode.workspace.getWorkspaceFolder(near)?.uri.path.toLowerCase();
      const candidates = byCloseness([...index.values()].flat().filter(uri => accepted(uri) && (!folder || uri.path.toLowerCase().startsWith(folder)))).slice(0, 3000);
      const declares = new RegExp(`\\b(?:class|interface|enum|record|struct|trait|object|type|const)\\s+(?:${missing.join('|')})\\b`);
      for (const uri of candidates) {
            if (!missing.some(name => !found.has(name))) break;
            const text = await vscode.workspace.fs.readFile(uri).then(bytes => new TextDecoder().decode(bytes), () => '');
            if (declares.test(text)) await take([uri]);
      }
      return found;
}

