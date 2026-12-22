import * as vscode from 'vscode';
import * as path from 'node:path';
import { CLASS_LANGUAGES } from './class-languages';
import { languageOfFile, readCodeTypes } from './code-types';
import { diagramElements, isNodeFile } from './tad-project';

/**
 * Soltar una clase (o un control, actor, componente… que por detrás son clases) en un diagrama de actividades:
 * se elige si entra como carril (`lane hijo as 'Hijo' @class Hijo`), como actividad de uno de sus métodos
 * (`activity metodos = metodos() @method Hijo.metodos`) o como las dos cosas. El vínculo solo sirve para abrir el
 * código con el clic de la rueda: la actividad sigue siendo abstracta, vive solo en el diagrama.
 */

export interface ActivityDropChoice { className: string; lane: boolean; method?: string }

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_-]*$/;

function lowerCamel(name: string): string {
      const clean = name.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^A-Za-z0-9_]+/g, '_').replace(/^_+|_+$/g, '') || 'elemento';
      const id = clean[0].toLowerCase() + clean.slice(1);
      return /^[A-Za-z_]/.test(id) ? id : `_${id}`;
}

function usedIds(code: string): Set<string> {
      return new Set([...code.matchAll(/^\s*(?:lane|initial|final|decision|merge|fork|join|actor|activity|action|object)\s+([A-Za-z_][A-Za-z0-9_-]*)/gim)].map(match => match[1]));
}

function unique(id: string, used: Set<string>): string {
      let next = id, count = 2;
      while (used.has(next)) next = `${id}${count++}`;
      used.add(next);
      return next;
}

/** Las líneas de cada sentencia de nivel superior (un bloque `{ … }` es una sola). */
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

/** El código con el carril de la clase o el de uno de sus métodos (`Clase.metodo`); igual si ya estaba. */
export function addToActivityCode(code: string, choice: ActivityDropChoice): { code: string; added: string[] } {
      const eol = code.includes('\r\n') ? '\r\n' : '\n';
      const lines = code.replace(/\r\n/g, '\n').split('\n');
      const escaped = choice.className.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const link = choice.method ? `@method ${choice.className}.${choice.method}` : `@class ${choice.className}`;
      const linkPattern = choice.method ? `@method\\s+${escaped}\\.${choice.method}\\b` : `@class\\s+${escaped}\\b`;
      if (lines.some(line => new RegExp(`^\\s*lane\\s+[A-Za-z_][A-Za-z0-9_-]*\\b.*\\s${linkPattern}`).test(line))) return { code, added: [] };
      const name = choice.method ? `${choice.className}.${choice.method}` : choice.className;
      const id = unique(lowerCamel(choice.method ? `${choice.className}${choice.method[0].toUpperCase()}${choice.method.slice(1)}` : choice.className), usedIds(lines.join('\n')));
      const header = `lane ${id} as '${name.replace(/'/g, "\\'")}' ${link}`;
      const blocks = statements(lines);
      const lastLane = [...blocks].reverse().find(block => /^\s*lane\s/i.test(lines[block.start]));
      const orientation = blocks.find(block => /^\s*lanes\s+(?:vertical|horizontal)\s*$/i.test(lines[block.start]));
      if (!orientation) lines.unshift('lanes vertical');
      const at = lastLane ? lastLane.end + (orientation ? 1 : 2) : (orientation ? orientation.end + 1 : 1);
      lines.splice(at, 0, header);
      return { code: lines.join(eol), added: [`carril ${name}`] };
}

/** El nombre de la clase de un archivo soltado y sus métodos (de su `.java`, o del cuerpo de un elemento `.tad`). */
export async function droppedClass(uri: vscode.Uri): Promise<{ name: string; methods: string[] } | undefined> {
      const file = path.posix.basename(uri.path);
      const text = new TextDecoder().decode(await vscode.workspace.fs.readFile(uri).then(value => value, () => new Uint8Array()));
      if (isNodeFile(uri)) {
            let code = '';
            try { code = String(JSON.parse(text)?.code ?? ''); } catch { return undefined; }
            const element = diagramElements(code)[0];
            if (!element) return undefined;
            const name = element.label && IDENTIFIER.test(element.label.replace(/\s+/g, '')) ? element.label.replace(/\s+/g, '') : element.id;
            return { name, methods: element.parts.filter(part => part.kind === 'method').map(part => part.text) };
      }
      const extension = path.posix.extname(file).slice(1).toLowerCase();
      if (!CLASS_LANGUAGES.some(language => path.posix.extname(language.file('X')).slice(1) === extension)) return undefined;
      const base = file.replace(/\.[^.]+$/, '');
      const pascal = base.split(/[_-]/).map(part => part ? part[0].toUpperCase() + part.slice(1) : '').join('');
      // En cualquier lenguaje; un archivo con varias clases (`modelo.ts`): la de su nombre o, si no, se elige.
      const language = languageOfFile(file);
      const types = language ? readCodeTypes(text, language) : [];
      let type = types.find(candidate => candidate.name.toLowerCase() === pascal.toLowerCase()) ?? (types.length === 1 ? types[0] : undefined);
      if (!type && types.length > 1) {
            const picked = await vscode.window.showQuickPick(types.map(candidate => ({ label: candidate.name, description: candidate.kind, candidate })), { title: `${file} tiene varias clases`, placeHolder: '¿Cuál entra al diagrama de actividades?' });
            if (!picked) return undefined;
            type = picked.candidate;
      }
      return { name: type?.name ?? pascal, methods: type?.methods.filter(method => !method.isConstructor).map(method => method.text) ?? [] };
}

/** Pregunta cómo entra la clase soltada: su carril, o el carril de uno de sus métodos (`Clase.metodo`). */
export async function askActivityDrop(name: string, methods: readonly string[]): Promise<ActivityDropChoice | undefined> {
      const options: (vscode.QuickPickItem & { method: boolean })[] = [
            { label: '$(layout-panel-justify) Carril de la clase', description: `Un carril (lane) de ${name}`, method: false },
            ...(methods.length ? [{ label: '$(symbol-method) Carril de un método', description: `Un carril ${name}.método, vinculado a ese método`, method: true }] : []),
      ];
      const picked = await vscode.window.showQuickPick(options, { title: `Añadir ${name} al diagrama de actividades`, placeHolder: '¿Cómo entra?' });
      if (!picked) return undefined;
      if (!picked.method) return { className: name, lane: true };
      const method = await vscode.window.showQuickPick(methods.map(text => ({ label: text, name: /^[+\-#~]?\s*([A-Za-z_$][\w$]*)/.exec(text)?.[1] ?? text })),
            { title: `Método de ${name}`, placeHolder: `El carril se llamará ${name}.método (clic con la rueda: abre el código en él)` });
      return method ? { className: name, lane: true, method: method.name } : undefined;
}
