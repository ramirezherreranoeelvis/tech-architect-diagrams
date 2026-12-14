import * as vscode from 'vscode';
import { log, parseObject, replaceDocument } from './diagram-editor';
import { classNames } from './member-sync';
import { diagramElements } from './tad-project';

/**
 * El tipo de un elemento (`class`, `boundary`, `control`, `entity`, `actor`, `object`…) es del proyecto: por detrás
 * todos son la misma clase. Cambiarlo en un diagrama de secuencia o comunicación lo cambia en los demás (el último
 * cambio manda). La figura (`@shape`) es de cada diagrama: un diagrama que dibuja el elemento con otra figura la
 * conserva.
 */

const KINDS = ['abstract class', 'class', 'classifier', 'object', 'participant', 'actor', 'boundary', 'control', 'entity', 'component',
      'actorBusiness', 'entityBusiness', 'boundaryBusiness', 'controlBusiness', 'workerBusiness'];
// Una declaración (`boundary hijo as "Hijo" {`), no un mensaje (`class -> hijo: …`).
const DECLARATION = new RegExp(`^(\\s*)(${KINDS.map(kind => kind.replace(' ', '\\s+')).join('|')})(\\s+)([A-Za-z_]\\w*)\\b(?!\\s*-)`, 'i');

/** El tipo, igual en todos los diagramas: `participant` es `object`, `classifier` es `class`. */
function canonical(keyword: string): string {
      const kind = keyword.replace(/\s+/g, ' ').toLowerCase();
      return kind === 'participant' ? 'object' : kind === 'classifier' ? 'class' : KINDS.find(item => item.toLowerCase() === kind) ?? kind;
}

interface Declaration { line: number; keyword: string; id: string; name: string }

/** Las declaraciones del nivel superior de un diagrama, con el nombre de su clase. */
function declarations(code: string): Declaration[] {
      const names = new Map(diagramElements(code).map(element => [element.id, classNames(element)[0]?.toLowerCase() ?? element.id.toLowerCase()]));
      const result: Declaration[] = [];
      let depth = 0;
      code.split(/\r?\n/).forEach((text, line) => {
            const match = depth === 0 ? DECLARATION.exec(text) : null;
            if (match) result.push({ line, keyword: canonical(match[2]), id: match[4], name: names.get(match[4]) ?? match[4].toLowerCase() });
            depth = Math.max(0, depth + (text.match(/\{/g) ?? []).length - (text.match(/\}/g) ?? []).length);
      });
      return result;
}

function isTypedDiagram(uri: vscode.Uri, json?: Record<string, unknown>): boolean {
      const name = uri.path.toLowerCase();
      return /\.(?:sequence|communication)\.tad$/.test(name) || name.endsWith('.tadiagram') && ['sequence', 'communication'].includes(String(json?.['type']));
}

/** El código con el tipo de las clases `types` (nombre → tipo) en sus declaraciones; su `@shape` no se toca. */
export function applyTypes(code: string, types: ReadonlyMap<string, string>): string {
      const lines = code.split(/\r?\n/);
      let changed = false;
      for (const item of declarations(code)) {
            const kind = types.get(item.name);
            if (!kind || kind === item.keyword) continue;
            lines[item.line] = lines[item.line].replace(DECLARATION, (_all, indent, _keyword, space, id) => `${indent}${kind}${space}${id}`);
            changed = true;
      }
      return changed ? lines.join(code.includes('\r\n') ? '\r\n' : '\n') : code;
}

/** Los tipos de un diagrama (nombre de clase → tipo), para comparar antes y después de un cambio. */
export function typesOf(code: string): Map<string, string> {
      return new Map(declarations(code).map(item => [item.name, item.keyword]));
}

export function registerTypeSync(): vscode.Disposable {
      const known = new Map<string, Map<string, string>>();
      const timers = new Map<string, ReturnType<typeof setTimeout>>();
      const candidate = (uri: vscode.Uri) => /\.(?:sequence|communication)\.tad$|\.tadiagram$/i.test(uri.path);
      const remember = (document: vscode.TextDocument) => {
            if (!candidate(document.uri) || known.has(document.uri.toString())) return;
            const code = parseObject(document.getText())?.['code'];
            if (typeof code === 'string') known.set(document.uri.toString(), typesOf(code));
      };
      vscode.workspace.textDocuments.forEach(remember);

      const propagate = async (document: vscode.TextDocument) => {
            const json = parseObject(document.getText());
            const code = json?.['code'];
            if (!json || typeof code !== 'string' || !isTypedDiagram(document.uri, json)) return;
            const key = document.uri.toString();
            const before = known.get(key);
            const now = typesOf(code);
            known.set(key, now);
            if (!before) return;
            // Solo lo que cambió de tipo aquí (no lo que se agrega o se quita).
            const changed = new Map([...now].filter(([name, kind]) => before.has(name) && before.get(name) !== kind));
            if (!changed.size) return;
            const folder = vscode.workspace.getWorkspaceFolder(document.uri);
            const pattern = folder ? new vscode.RelativePattern(folder, '**/*.{tad,tadiagram}') : '**/*.{tad,tadiagram}';
            for (const uri of await vscode.workspace.findFiles(pattern, '**/{node_modules,target,build,out,dist,.git}/**', 2000)) {
                  if (uri.toString() === key || !candidate(uri)) continue;
                  const other = await vscode.workspace.openTextDocument(uri);
                  const otherJson = parseObject(other.getText());
                  const otherCode = otherJson?.['code'];
                  if (!otherJson || typeof otherCode !== 'string' || !isTypedDiagram(uri, otherJson)) continue;
                  const next = applyTypes(otherCode, changed);
                  if (next === otherCode) continue;
                  known.set(uri.toString(), typesOf(next));
                  const wasDirty = other.isDirty;
                  await replaceDocument(other, { ...otherJson, code: next }, () => undefined);
                  if (!wasDirty) await other.save();
                  log.info(`Tipo de ${[...changed].map(([name, kind]) => `${name} → ${kind}`).join(', ')} al día en ${vscode.workspace.asRelativePath(uri)}`);
            }
      };

      return vscode.Disposable.from(vscode.workspace.onDidOpenTextDocument(remember), vscode.workspace.onDidChangeTextDocument(event => {
            const document = event.document, key = document.uri.toString();
            if (!candidate(document.uri)) return;
            clearTimeout(timers.get(key));
            timers.set(key, setTimeout(() => { timers.delete(key); void propagate(document).catch(error => log.warn(`Tipo entre diagramas: ${error}`)); }, 600));
      }));
}

/**
 * El tipo que ya tiene la clase `name` en el proyecto: el de su declaración en los diagramas de secuencia y
 * comunicación del espacio de trabajo de `near`, del modificado más recientemente (el último cambio manda).
 */
export async function projectTypeOf(name: string, near: vscode.Uri): Promise<string | undefined> {
      const folder = vscode.workspace.getWorkspaceFolder(near);
      const pattern = folder ? new vscode.RelativePattern(folder, '**/*.{tad,tadiagram}') : '**/*.{tad,tadiagram}';
      const wanted = name.toLowerCase();
      let best: { kind: string; time: number } | undefined;
      for (const uri of await vscode.workspace.findFiles(pattern, '**/{node_modules,target,build,out,dist,.git}/**', 2000)) {
            if (uri.toString() === near.toString() || !/\.(?:sequence|communication)\.tad$|\.tadiagram$/i.test(uri.path)) continue;
            const open = vscode.workspace.textDocuments.find(document => document.uri.toString() === uri.toString());
            const text = open?.getText() ?? new TextDecoder().decode(await vscode.workspace.fs.readFile(uri).then(value => value, () => new Uint8Array()));
            const json = parseObject(text);
            const code = json?.['code'];
            if (!json || typeof code !== 'string' || !isTypedDiagram(uri, json)) continue;
            const kind = typesOf(code).get(wanted);
            if (!kind) continue;
            const time = open?.isDirty ? Date.now() : (await vscode.workspace.fs.stat(uri).then(stat => stat.mtime, () => 0));
            if (!best || time > best.time) best = { kind, time };
      }
      return best?.kind;
}
