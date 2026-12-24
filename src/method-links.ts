import * as vscode from 'vscode';
import { readJavaMethods, type JavaMethodInfo } from './java-members';
import { log, parseObject, replaceDocument } from './diagram-editor';
import { classNames, findClassFile } from './member-sync';
import { diagramElements } from './tad-project';
import { codeScope } from './code-files';

/**
 * Mensajes vinculados a un método (`a -> b: total(x) @method`, en secuencia y comunicación): el origen es el código.
 * Las clases de todos los diagramas son la misma, la de su `.java`:
 * - al abrir un diagrama y al guardar el `.java`, los métodos vinculados de la clase toman la firma del archivo
 *   (parámetros, retorno, `{static}`, `{abstract}`); si a la clase del diagrama le falta uno, se le agrega;
 * - un método renombrado en el `.java` (comparando el archivo antes y después de guardarlo: se fue uno y llegó uno
 *   solo con los mismos tipos de parámetros y de retorno) cambia en la clase y en los mensajes que lo llaman.
 * Lo no vinculado no se toca.
 */

const PARTICIPANT = /^(\s*)(?:abstract\s+class|class|interface|enum|record|participant|object|entity|control|boundary|component|actor|database|collections|queue)\s+([A-Za-z_]\w*)(?:\s*:\s*[A-Za-z_][\w.]*)?(?:\s+as\s+(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'))?(?:\s+stereotype\s+(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'))?\s*(\{\s*\}|\{)?\s*$/i;
const MEMBER_METHOD = /^(\s*)([+\-#~]?)\s*([A-Za-z_$][\w$]*)\s*\(([^)]*)\)\s*(?::\s*([^{]*?))?\s*((?:\{[^}]*\}\s*)*)$/;

interface Method { name: string; types: string; returnType: string }

function methodOf(text: string): Method | undefined {
      const match = MEMBER_METHOD.exec(text.trim());
      if (!match) return undefined;
      const types = match[4].split(',').map(part => part.trim()).filter(Boolean)
            .map(part => (part.includes(':') ? part.slice(part.indexOf(':') + 1) : part.split(/\s+/).slice(0, -1).join(' ')).replace(/\s+/g, ''));
      return { name: match[3], types: types.join(','), returnType: (match[5] ?? '').replace(/\s+/g, '') };
}

/** El método del archivo como miembro del diagrama, con sus propiedades UML. */
function memberOf(method: JavaMethodInfo): string {
      // El texto ya trae `{static}` o `{abstract}` del lector: no se repiten.
      if (/\{[^}]*\}\s*$/.test(method.text)) return method.text;
      const props = [...(method.isStatic ? ['static'] : []), ...(method.isAbstract ? ['abstract'] : [])];
      return `${method.text}${props.length ? ` {${props.join(', ')}}` : ''}`;
}

/** Métodos renombrados entre dos versiones del archivo: se fue uno y llegó uno solo con los mismos tipos. */
export function renamedMethods(before: readonly JavaMethodInfo[], after: readonly JavaMethodInfo[]): Map<string, string> {
      const renames = new Map<string, string>();
      const oldNames = new Set(before.map(method => method.name)), newNames = new Set(after.map(method => method.name));
      const gone = before.filter(method => !newNames.has(method.name)), came = after.filter(method => !oldNames.has(method.name));
      for (const method of gone) {
            const old = methodOf(method.text);
            if (!old) continue;
            const candidates = came.filter(item => { const info = methodOf(item.text); return info && info.types === old.types && info.returnType === old.returnType && ![...renames.values()].includes(item.name); });
            if (candidates.length === 1) renames.set(method.name, candidates[0].name);
      }
      return renames;
}

/**
 * El código con los métodos vinculados de los participantes `ids` al día con los del archivo; `renames`, los métodos
 * renombrados en él. Igual si no hay nada que cambiar.
 */
export function syncLinkedMethods(code: string, ids: ReadonlySet<string>, methods: readonly JavaMethodInfo[], renames: ReadonlyMap<string, string> = new Map()): string {
      const eol = code.includes('\r\n') ? '\r\n' : '\n';
      let lines = code.replace(/\r\n/g, '\n').split('\n');
      const fileMethods = methods.map(method => ({ method, info: methodOf(method.text)! })).filter(item => item.info);
      for (const id of ids) {
            const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const call = new RegExp(`^(\\s*[A-Za-z_]\\w*\\s*-+>>?x?\\s*${escaped}\\s*:\\s*(?:\\d+(?:\\.\\d+)*\\s*:\\s*)?)([A-Za-z_$][\\w$]*)(\\s*\\([\\s\\S]*\\s@method\\b.*)$`);
            // 1. Los renombrados: en los mensajes que los llaman.
            lines = lines.map(line => { const match = call.exec(line); return match && renames.has(match[2]) ? `${match[1]}${renames.get(match[2])}${match[3]}` : line; });
            const linked = new Set(lines.map(line => call.exec(line)?.[2]).filter((name): name is string => !!name));
            if (!linked.size) continue;
            // 2. La clase en el diagrama: su línea y su cuerpo.
            const start = lines.findIndex(line => PARTICIPANT.exec(line)?.[2] === id);
            if (start < 0) continue;
            const header = PARTICIPANT.exec(lines[start])!;
            let end = start;
            if (header[3] === '{') {
                  let depth = 0;
                  for (let line = start; line < lines.length; line++) {
                        depth += (lines[line].match(/\{/g) ?? []).length - (lines[line].match(/\}/g) ?? []).length;
                        if (depth <= 0) { end = line; break; }
                  }
            }
            const indent = `${header[1]}  `;
            const body = new Map<string, number>();
            for (let line = start + 1; line < end; line++) {
                  const info = methodOf(lines[line]);
                  if (info) body.set(info.name, line);
            }
            const missing: string[] = [];
            for (const name of linked) {
                  const old = [...renames.entries()].find(([, now]) => now === name)?.[0];
                  const line = body.get(name) ?? (old !== undefined ? body.get(old) : undefined);
                  const file = fileMethods.find(item => item.info.name === name);
                  if (line !== undefined) {
                        if (file) lines[line] = /^(\s*)/.exec(lines[line])![1] + memberOf(file.method);
                        continue;
                  }
                  // 3. Le falta a la clase del diagrama: se le agrega (el origen es el archivo).
                  if (file) missing.push(indent + memberOf(file.method));
            }
            if (!missing.length) continue;
            if (header[3] === '{') lines.splice(end, 0, ...missing);
            else {
                  const plain = lines[start].replace(/\s*\{\s*\}\s*$/, '').replace(/\s+$/, '');
                  lines.splice(start, 1, `${plain} {`, ...missing, `${header[1]}}`);
            }
      }
      return lines.join(eol);
}

/** Los participantes de un diagrama que son la clase `typeName` (como los busca "Sincronización"). */
function participantsNamed(code: string, typeName: string): Set<string> {
      const wanted = typeName.toLowerCase();
      return new Set(diagramElements(code).filter(element => classNames(element).some(name => name.toLowerCase() === wanted)).map(element => element.id));
}

function isLinkDiagram(uri: vscode.Uri, json: Record<string, unknown>): boolean {
      const name = uri.path.toLowerCase();
      return /\.(?:sequence|communication)\.tad$/.test(name) || name.endsWith('.tadiagram') && ['sequence', 'communication'].includes(String(json['type']));
}

/** Al abrir un diagrama de secuencia o comunicación: sus métodos vinculados, al día con el código de cada clase. */
export async function syncDiagramWithCode(document: vscode.TextDocument): Promise<void> {
      const json = parseObject(document.getText());
      if (!json || typeof json['code'] !== 'string' || !isLinkDiagram(document.uri, json) || !/\s@method\b/.test(json['code'])) return;
      let code = json['code'];
      for (const element of diagramElements(code)) {
            const file = await findClassFile(classNames(element), document.uri, ['java'], true).catch(() => undefined);
            if (!file || file.language.id !== 'java') continue;
            const read = readJavaMethods((await vscode.workspace.openTextDocument(file.uri)).getText());
            if (read) code = syncLinkedMethods(code, new Set([element.id]), read.methods);
      }
      if (code === json['code']) return;
      await replaceDocument(document, { ...json, code }, () => undefined);
      log.info(`Métodos vinculados al día con el código en ${vscode.workspace.asRelativePath(document.uri)}`);
}

/** Al guardar un `.java`: sus métodos vinculados (y renombrados), al día en los diagramas de secuencia y comunicación. */
export function registerMethodLinkSync(): vscode.Disposable {
      // Los métodos de cada archivo antes de cambiarlo: para saber qué se renombró al guardarlo.
      const known = new Map<string, JavaMethodInfo[]>();
      const remember = (document: vscode.TextDocument) => {
            if (document.languageId !== 'java' || known.has(document.uri.toString())) return;
            const read = readJavaMethods(document.getText());
            if (read) known.set(document.uri.toString(), read.methods);
      };
      vscode.workspace.textDocuments.forEach(remember);
      // Un mensaje recién vinculado en el lienzo: su clase toma el método del código al momento.
      const linkedLines = new Map<string, string>();
      const timers = new Map<string, ReturnType<typeof setTimeout>>();
      const changed = vscode.workspace.onDidChangeTextDocument(event => {
            const document = event.document, key = document.uri.toString();
            if (!/\.(?:sequence|communication)\.tad$|\.tadiagram$/i.test(document.uri.path)) return;
            clearTimeout(timers.get(key));
            timers.set(key, setTimeout(() => {
                  timers.delete(key);
                  const code = parseObject(document.getText())?.['code'];
                  if (typeof code !== 'string') return;
                  const signature = code.split(/\r?\n/).filter(line => /\s@method\b/.test(line)).join('\n');
                  if (linkedLines.get(key) === signature) return;
                  linkedLines.set(key, signature);
                  // Si estaba guardado (lo cambió la extensión, no el usuario), se queda guardado: sin guardar, VS Code le abriría una pestaña.
                  const clean = !document.isDirty;
                  if (signature) void syncDiagramWithCode(document).then(() => clean && document.isDirty ? document.save() : undefined).catch(error => log.warn(`Métodos vinculados: ${error}`));
            }, 600));
      });
      return vscode.Disposable.from(changed, vscode.workspace.onDidOpenTextDocument(remember), vscode.workspace.onDidSaveTextDocument(async document => {
            if (document.languageId !== 'java' && !document.uri.path.endsWith('.java')) return;
            const read = readJavaMethods(document.getText());
            if (!read) return;
            const before = known.get(document.uri.toString());
            known.set(document.uri.toString(), read.methods);
            const renames = before ? renamedMethods(before, read.methods) : new Map<string, string>();
            if (renames.size) log.info(`${read.type.name}: renombrado ${[...renames].map(([from, to]) => `${from} → ${to}`).join(', ')}`);
            const folder = vscode.workspace.getWorkspaceFolder(document.uri);
            const pattern = folder ? new vscode.RelativePattern(folder, '**/*.{tad,tadiagram}') : '**/*.{tad,tadiagram}';
            // Solo los diagramas del proyecto del archivo (otro proyecto abierto puede tener una clase con el mismo nombre).
            const inScope = await codeScope(document.uri);
            const files = (await vscode.workspace.findFiles(pattern, '**/{node_modules,target,build,out,dist,.git}/**', 2000)).filter(inScope);
            for (const uri of files) {
                  const name = uri.path.toLowerCase();
                  if (!/\.(?:sequence|communication)\.tad$/.test(name) && !name.endsWith('.tadiagram')) continue;
                  const diagram = await vscode.workspace.openTextDocument(uri);
                  const json = parseObject(diagram.getText());
                  if (!json || typeof json['code'] !== 'string' || !isLinkDiagram(uri, json)) continue;
                  const ids = participantsNamed(json['code'], read.type.name);
                  if (!ids.size) continue;
                  const next = syncLinkedMethods(json['code'], ids, read.methods, renames);
                  if (next === json['code']) continue;
                  const wasDirty = diagram.isDirty;
                  await replaceDocument(diagram, { ...json, code: next }, () => undefined);
                  if (!wasDirty) await diagram.save();
                  log.info(`Métodos vinculados de ${read.type.name} al día en ${vscode.workspace.asRelativePath(uri)}`);
            }
      }));
}
