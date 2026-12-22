import * as vscode from 'vscode';
import * as path from 'node:path';
import { CLASS_LANGUAGES, javaLike, member, typeIn, type ClassLanguage, type Member } from './class-languages';
import type { DiagramElement } from './tad-project';
import { readJavaType } from './java-members';
import { codeScope, findCodeTypes } from './code-files';
import { languageOfFile } from './code-types';
import { classFileUnlinked, storedClassFile } from './class-paths';

/**
 * "Sincronización" del menú de un elemento UML con atributos y métodos (clase, interfaz, boundary, control,
 * entity…): lleva al archivo de código lo que el diagrama tiene y quita, con cuidado, lo que el diagrama ya no tiene.
 *
 * - Crear métodos / atributos faltantes: los del elemento que no están en el archivo (por nombre). Los métodos se
 *   crean vacíos ("Por implementar").
 * - Eliminar métodos sobrantes: solo los vacíos (sin cuerpo, `{}`, un `throw new UnsupportedOperationException(…)` o
 *   un `return` de un valor vacío) que nadie llama, ni en el archivo ni en otro, y sin anotaciones (@Override, @Bean…).
 *   Los que tienen lógica no se tocan nunca, y nada se renombra.
 * - Eliminar atributos sobrantes: solo los que no se usan en el archivo ni fuera (ni sus get/set), sin anotaciones,
 *   y si la clase no genera código con ellos (Lombok, @Entity…).
 *
 * Por ahora se leen y escriben archivos Java (como al arrastrarlos al diagrama, ver java-members.ts).
 */
export type SyncAction = 'createMethods' | 'createAttributes' | 'deleteMethods' | 'deleteAttributes';

export const SYNC_ACTIONS: Record<SyncAction, string> = {
      createMethods: 'Crear métodos faltantes',
      createAttributes: 'Crear atributos faltantes',
      deleteMethods: 'Eliminar métodos sobrantes',
      deleteAttributes: 'Eliminar atributos sobrantes',
};

const EXCLUDE = '**/{node_modules,target,build,out,dist,bin,.git,.gradle,.idea,.tad}/**';
/** Anotaciones de clase que generan código con los atributos: con ellas no se borra ningún atributo. */
const GENERATING = /@(?:Data|Getter|Setter|Value|Builder|SuperBuilder|AllArgsConstructor|RequiredArgsConstructor|NoArgsConstructor|ToString|EqualsAndHashCode|Entity|Table|Document|Embeddable|MappedSuperclass|Configuration|ConfigurationProperties|Component|Service|Repository|Controller|RestController)\b/;

/** Extensiones de los archivos de clase de todos los lenguajes (`.java`, `.kt`, `.py`…). */
const CLASS_EXTENSIONS = [...new Set(CLASS_LANGUAGES.map(language => path.posix.extname(language.file('Name')).slice(1)))];
const CLASS_GLOB = `**/*.{${CLASS_EXTENSIONS.join(',')}}`;
const IGNORED = /\/(?:node_modules|target|build|out|dist|bin|\.git|\.gradle|\.idea|\.tad)\//;
let classIndex: Promise<Map<string, vscode.Uri[]>> | undefined;

/** Los archivos de código del espacio de trabajo por nombre (en minúsculas): se arma una vez y se mantiene al día. */
export function classFileIndex(): Promise<Map<string, vscode.Uri[]>> {
      classIndex ??= Promise.resolve(vscode.workspace.findFiles(CLASS_GLOB, EXCLUDE, 200000)).then(uris => {
            const index = new Map<string, vscode.Uri[]>();
            for (const uri of uris) indexFile(index, uri, true);
            return index;
      }, error => { classIndex = undefined; throw error; });
      return classIndex!;
}

function indexFile(index: Map<string, vscode.Uri[]>, uri: vscode.Uri, add: boolean): void {
      if (IGNORED.test(uri.path)) return;
      const key = path.posix.basename(uri.path).toLowerCase();
      const others = (index.get(key) ?? []).filter(item => item.toString() !== uri.toString());
      const next = add ? [...others, uri] : others;
      if (next.length) index.set(key, next); else index.delete(key);
}

/** El índice de archivos de clase: se arma al activar y sigue lo que se crea, borra o renombra. */
export function registerClassFileIndex(): vscode.Disposable {
      void classFileIndex().catch(() => undefined);
      const watcher = vscode.workspace.createFileSystemWatcher(CLASS_GLOB, false, true, false);
      const update = (uri: vscode.Uri, add: boolean) => { if (classIndex) void classIndex.then(index => indexFile(index, uri, add), () => undefined); };
      return vscode.Disposable.from(watcher, watcher.onDidCreate(uri => update(uri, true)), watcher.onDidDelete(uri => update(uri, false)),
            vscode.workspace.onDidChangeWorkspaceFolders(() => { classIndex = undefined; void classFileIndex().catch(() => undefined); }));
}

/** Nombres de clase posibles de un elemento: el tipo tras ':' (`resultado: RespuestaPedido`), su nombre o su alias. */
/**
 * Un objeto (`object ana: Cliente { nombre = 'Ana' }`) tiene valores, no atributos: para su clase, cada `nombre = valor`
 * es un atributo con el tipo deducido del valor (texto → String, true/false → boolean, entero → int, decimal → double).
 */
export function slotsAsAttributes(element: DiagramElement): DiagramElement {
      if (element.keyword !== 'object') return element;
      const typeOf = (value: string) => /^['"]/.test(value) ? 'String' : /^(?:true|false)$/.test(value) ? 'boolean' : /^-?\d+$/.test(value) ? 'int' : /^-?\d*\.\d+$/.test(value) ? 'double' : 'Object';
      return { ...element, parts: element.parts.map(part => {
            const slot = /^([A-Za-z_$][\w$]*)\s*=\s*(.+)$/.exec(part.text);
            return slot ? { ...part, kind: 'attribute' as const, text: `-${slot[1]}: ${typeOf(slot[2].trim())}` } : part;
      }) };
}

export function classNames(element: DiagramElement): string[] {
      // Un objeto (`object ana: Cliente`) es de su clase: esa va primero.
      const names: string[] = element.type ? [element.type] : [];
      const label = element.label?.trim() ?? '';
      const typed = /:\s*([A-Za-z_$][\w$]*)\s*$/.exec(label)?.[1];
      if (typed) names.push(typed);
      if (/^[A-Za-z_$][\w$]*$/.test(label)) names.push(label);
      if (label && !typed) {
            const pascal = label.normalize('NFD').replace(/[̀-ͯ]/g, '').split(/[^A-Za-z0-9]+/).filter(Boolean).map(word => word[0].toUpperCase() + word.slice(1)).join('');
            if (/^[A-Za-z_$][\w$]*$/.test(pascal)) names.push(pascal);
      }
      names.push(element.id, element.id[0].toUpperCase() + element.id.slice(1));
      return [...new Set(names)];
}

/**
 * El archivo de la clase en cualquiera de los lenguajes del diagrama (`Pedido.java`, `Pedido.kt`, `pedido.py`…). Si hay
 * varios (otro lenguaje, u otra carpeta con el mismo nombre) se elige en una lista, el más cercano al diagrama primero;
 * con `silent`, el más cercano.
 */
export async function findClassFile(names: string[], near: vscode.Uri, languages: readonly string[], silent = false): Promise<{ uri: vscode.Uri; language: ClassLanguage } | undefined> {
      const accepted = CLASS_LANGUAGES.filter(language => languages.includes(language.id));
      // Guardada en el diagrama al crearlo (ver class-paths.ts): directo, sin buscar.
      const stored = await storedClassFile(near, names).catch(() => undefined);
      const storedLanguage = stored && CLASS_LANGUAGES.find(language => language.id === languageOfFile(stored.path));
      if (stored && storedLanguage) return { uri: stored, language: storedLanguage };
      if (await classFileUnlinked(near, names).catch(() => false)) return undefined;
      const files = [...new Set(accepted.flatMap(language => names.map(name => language.file(name))))];
      if (!files.length) return undefined;
      // Del índice de archivos de código (por nombre de archivo): al instante, sin recorrer el proyecto cada vez.
      const index = await classFileIndex();
      // Solo los del proyecto del diagrama (ver codeScope).
      const inScope = await codeScope(near);
      const found = files.flatMap(file => (index.get(file.toLowerCase()) ?? []).filter(uri => path.posix.basename(uri.path) === file && inScope(uri)))
            .map(uri => ({ uri, language: accepted.find(language => names.some(name => language.file(name) === path.posix.basename(uri.path))) }))
            .filter((item): item is { uri: vscode.Uri; language: ClassLanguage } => !!item.language);
      if (!found.length) {
            // Sin archivo con su nombre: un archivo con varias clases que la declara (`Cliente` en `modelo.ts`).
            const typed = await findCodeTypes(names, near, languages).catch(() => undefined);
            const hit = names.map(name => typed?.get(name)).find(Boolean);
            const language = hit && accepted.find(item => item.id === languageOfFile(hit.uri.path));
            return hit && language ? { uri: hit.uri, language } : undefined;
      }
      if (found.length <= 1) return found[0];
      const score = (item: { uri: vscode.Uri; language: ClassLanguage }) => {
            const a = near.path.split('/'), b = item.uri.path.split('/');
            let same = 0;
            while (same < a.length && same < b.length && a[same].toLowerCase() === b[same].toLowerCase()) same++;
            return same * 100 - accepted.indexOf(item.language);
      };
      const sorted = [...found].sort((x, y) => score(y) - score(x));
      if (silent) return sorted[0];
      const picked = await vscode.window.showQuickPick(sorted.map(item => ({ label: path.posix.basename(item.uri.path), description: `${item.language.label} · ${vscode.workspace.asRelativePath(item.uri)}`, item })),
            { title: 'Hay varios archivos para esta clase', placeHolder: '¿Cuál quieres usar?' });
      return picked?.item;
}

interface JavaMember {
      name: string;
      method: boolean;
      /** Inicio (sus anotaciones incluidas) y fin (`;` o `}`) en el texto. */
      start: number;
      end: number;
      empty: boolean;
      annotated: boolean;
      /** `int a, b;`: varios atributos en una declaración (no se borran). */
      shared: boolean;
}

interface JavaFile {
      name: string;
      keyword: 'class' | 'interface' | 'enum' | 'record';
      /** Si escribe algún constructor. */
      constructed: boolean;
      /** Posiciones de la `{` y la `}` del cuerpo del tipo. */
      open: number;
      close: number;
      members: JavaMember[];
      masked: string;
      /** Lo que va antes de la declaración del tipo (sus anotaciones). */
      header: string;
}

/** Lo que se hará en el archivo: cada cambio (para elegir cuáles), lo que se conserva y por qué, o una nota. */
export interface SyncPlan {
      items: { label: string; detail: string; apply: (edit: vscode.WorkspaceEdit, document: vscode.TextDocument, imported: Set<string>) => void }[];
      kept: string[];
      /** Lo que no se puede eliminar, con el motivo (para "Restaurar en el diagrama"). */
      keptNames?: { name: string; reason: string }[];
      note?: string;
}

/** `undefined` si el archivo no se puede leer como un tipo Java. */
export async function planSync(action: SyncAction, element: DiagramElement, file: vscode.Uri): Promise<SyncPlan | undefined> {
      const document = await vscode.workspace.openTextDocument(file);
      const source = document.getText();
      const java = readJava(source);
      if (!java) return undefined;
      const kind = element.keyword;
      const parts = element.parts.map(part => member(part.text, kind)).filter((item): item is Member => !!item && !item.literal);
      const wantedMethods = new Map(parts.filter(item => item.method).map(item => [item.name, item]));
      const wantedFields = new Map(parts.filter(item => !item.method).map(item => [item.name, item]));
      const methods = java.members.filter(item => item.method);
      const fields = java.members.filter(item => !item.method);
      const indent = memberIndent(source, java);
      const eol = source.includes('\r\n') ? '\r\n' : '\n';

      if (action === 'createMethods' || action === 'createAttributes') {
            const creating = action === 'createMethods';
            if (!creating && java.keyword === 'interface') return { items: [], kept: [], note: `${java.name} es una interfaz: no tiene atributos.` };
            if (!creating && java.keyword === 'record') return { items: [], kept: [], note: `${java.name} es un record: sus atributos van en su cabecera.` };
            const existing = new Set((creating ? methods : fields).map(item => item.name));
            const missing = [...(creating ? wantedMethods : wantedFields).values()].filter(item => !existing.has(item.name) && !(item.name === java.name && (java.constructed || java.keyword === 'interface' || java.keyword === 'record')));
            const lastField = fields.at(-1);
            const items: SyncPlan['items'] = missing.map(item => {
                  const text = creating ? item.name === java.name ? constructorText(item, java.keyword === 'enum', new Set(fields.map(field => field.name)), indent, eol) : methodText(item, java.keyword === 'interface', indent, eol) : `${indent}${javaLike(item.visibility)}${item.isStatic ? 'static ' : ''}${typeIn('java', item.type || 'Object')} ${item.name};`;
                  return {
                        label: creating ? `${item.name}(${item.params.map(param => param.name).join(', ')})` : item.name,
                        detail: text.trim().split(/\r?\n/)[0],
                        apply: (edit, doc, imported) => {
                              // Atributos tras el último atributo (o al empezar el cuerpo); métodos al final del cuerpo.
                              if (!creating) edit.insert(doc.uri, new vscode.Position(lastField ? doc.positionAt(lastField.end).line + 1 : doc.positionAt(java.open).line + 1, 0), text + eol);
                              else edit.insert(doc.uri, new vscode.Position(doc.positionAt(java.close).line, 0), eol + text + eol);
                              for (const line of importsFor(creating ? [item.type, ...item.params.map(param => param.type)] : [item.type], source)) {
                                    if (imported.has(line)) continue;
                                    imported.add(line);
                                    edit.insert(doc.uri, importPosition(doc), line + eol);
                              }
                        },
                  };
            });
            return { items, kept: [], note: missing.length ? undefined : `${java.name} ya tiene todos los ${creating ? 'métodos' : 'atributos'} del diagrama.` };
      }

      const deletingMethods = action === 'deleteMethods';
      const extra = (deletingMethods ? methods : fields).filter(item => !(deletingMethods ? wantedMethods : wantedFields).has(item.name));
      if (!extra.length) return { items: [], kept: [], note: `${java.name} no tiene ${deletingMethods ? 'métodos' : 'atributos'} que no estén en el diagrama.` };
      const kept: string[] = [];
      const keptNames: { name: string; reason: string }[] = [];
      const items: SyncPlan['items'] = [];
      const generating = !deletingMethods && (GENERATING.test(java.header) || java.keyword === 'record');
      for (const item of extra) {
            const reason = deletingMethods
                  ? item.annotated ? 'tiene anotaciones' : !item.empty ? 'tiene lógica' : await methodUsed(item, java, file) ? 'se usa' : undefined
                  : generating ? 'la clase genera código con sus atributos' : item.annotated ? 'tiene anotaciones' : item.shared ? 'se declara junto a otros' : await fieldUsed(item, java, file) ? 'se usa' : undefined;
            if (reason) { kept.push(`${item.name} (${reason})`); keptNames.push({ name: item.name, reason }); continue; }
            items.push({
                  label: deletingMethods ? `${item.name}(…)` : item.name,
                  detail: source.slice(item.start, item.end + 1).replace(/\s+/g, ' ').slice(0, 120),
                  apply: (edit, doc) => edit.delete(doc.uri, memberRange(doc, item)),
            });
      }
      return { items, kept, keptNames };
}

/** Lee el primer tipo del archivo: su cuerpo y sus miembros a profundidad 1, con sus posiciones. */
function readJava(source: string): JavaFile | undefined {
      const masked = mask(source);
      const header = /\b(?:(?:public|protected|private|abstract|final|static|sealed|non-sealed|strictfp)\s+)*(class|interface|enum|record)\s+([A-Za-z_$][\w$]*)/.exec(masked);
      if (!header) return undefined;
      const keyword = header[1] as JavaFile['keyword'];
      let index = header.index + header[0].length;
      if (keyword === 'record') {
            const paren = masked.indexOf('(', index), brace = masked.indexOf('{', index);
            if (paren >= 0 && (brace < 0 || paren < brace)) index = matching(masked, paren, '(', ')') + 1;
      }
      const open = masked.indexOf('{', index);
      if (open < 0) return undefined;
      const close = matching(masked, open, '{', '}');
      const name = header[2];
      const members: JavaMember[] = [];
      let constructed = false;
      let start = open + 1;
      if (keyword === 'enum') {
            // Las constantes van hasta el primer ';' de nivel superior (sin él, todo el cuerpo son constantes).
            let semicolon = -1;
            for (let i = start; i < close && semicolon < 0; i++) {
                  if (masked[i] === '(') i = matching(masked, i, '(', ')');
                  else if (masked[i] === '{') i = matching(masked, i, '{', '}');
                  else if (masked[i] === ';') semicolon = i;
            }
            start = semicolon < 0 ? close : semicolon + 1;
      }
      for (let i = start; i < close; i++) {
            const char = masked[i];
            if (char === '(') { i = matching(masked, i, '(', ')'); continue; }
            if (char !== ';' && char !== '{') continue;
            const head = masked.slice(start, i);
            // `= {1, 2}`: valor de un atributo, que sigue hasta el ';'.
            if (char === '{' && head.includes('=') && !head.slice(0, head.indexOf('=')).includes('(')) { i = matching(masked, i, '{', '}'); continue; }
            const end = char === '{' ? matching(masked, i, '{', '}') : i;
            const item = memberOf(source, masked, head, start, i, end, name);
            if (item) members.push(item);
            // Lo que va justo antes del primer paréntesis es el nombre del tipo, sin `=` (`Cliente(…) {`).
            else if (char === '{' && new RegExp(`(?:^|[^\\w$.@])${name.replace(/\$/g, '\\$')}\\s*\\($`).test(/^[^(=]*\(/.exec(head.replace(/@\s*[\w$.]+(?:\s*\((?:[^()]|\([^()]*\))*\))?/g, ' '))?.[0] ?? '')) constructed = true;
            i = end;
            start = end + 1;
      }
      return { name, keyword, constructed, open, close, members, masked, header: masked.slice(0, header.index) };
}

function memberOf(source: string, masked: string, head: string, start: number, at: number, end: number, typeName: string): JavaMember | undefined {
      const lead = head.length - head.trimStart().length;
      const text = head.trim();
      if (!text) return undefined;
      const annotated = /@\s*[A-Za-z_$]/.test(text);
      const plain = text.replace(/@\s*[A-Za-z_$][\w$.]*(\s*\((?:[^()]|\([^()]*\))*\))?/g, ' ').replace(/\s+/g, ' ').trim();
      if (!plain || /\b(?:class|interface|enum|record)\s+[A-Za-z_$]/.test(plain) || /^(?:static)?$/.test(plain)) return undefined;
      const paren = plain.indexOf('(');
      const equals = plain.indexOf('=');
      if (paren >= 0 && (equals < 0 || paren < equals)) {
            const name = /([A-Za-z_$][\w$]*)\s*$/.exec(plain.slice(0, paren))?.[1];
            // Constructor (el nombre del tipo) o algo sin nombre: no entra.
            if (!name || name === typeName) return undefined;
            const body = masked[at] === '{' ? masked.slice(at + 1, end).trim() : '';
            const original = masked[at] === '{' ? stripComments(source.slice(at + 1, end)).trim() : '';
            return { name, method: true, start: start + lead, end, empty: isEmptyBody(body) || isPlaceholder(original), annotated, shared: false };
      }
      const declaration = plain.split('=')[0];
      const name = /([A-Za-z_$][\w$]*)\s*(?:\[\s*\])*\s*$/.exec(splitTop(declaration, ',')[0] ?? '')?.[1];
      if (!name) return undefined;
      return { name, method: false, start: start + lead, end, empty: true, annotated, shared: splitTop(declaration, ',').length > 1 };
}

/** Cuerpo sin lógica: vacío, un "por implementar" o un `return` de un valor vacío. */
function isEmptyBody(body: string): boolean {
      const text = body.replace(/\s+/g, ' ').trim();
      return !text
            || /^throw new (?:java\.lang\.)?UnsupportedOperationException\s*\([^;]*\)\s*;$/.test(text)
            || /^return(?:\s+(?:null|0|0L|0\.0|0\.0f|false|true|"\s*"|Optional\.empty\(\)|Mono\.empty\(\)|Flux\.empty\(\)|List\.of\(\)|Collections\.empty\w*\(\)))?\s*;$/.test(text);
}

/**
 * Un `throw` de "por implementar" (el que se crea por defecto u otro): `UnsupportedOperationException`,
 * `NotImplementedException`… o una excepción cuyo mensaje dice "implementar", "implemented", "TODO" o "pendiente".
 */
function isPlaceholder(body: string): boolean {
      const text = body.replace(/\s+/g, ' ').trim();
      const thrown = /^throw new (?:[\w.]+\.)?(\w+)\s*\(([^;]*)\)\s*;$/.exec(text);
      if (!thrown) return false;
      return /UnsupportedOperation|NotImplemented|NotSupported/.test(thrown[1]) || /implement|todo|pendiente|not yet|no implementado/i.test(thrown[2]);
}

/** El texto sin comentarios (los textos entre comillas se quedan). */
function stripComments(text: string): string {
      return text.replace(/("(?:\\.|[^"\\\n])*")|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, (match, quoted) => quoted ?? ' ');
}

/** ¿Alguien llama al método? En el archivo (fuera de él) o en otro archivo Java o Kotlin. */
async function methodUsed(item: JavaMember, java: JavaFile, file: vscode.Uri): Promise<boolean> {
      const call = new RegExp(`(?:\\b${item.name}\\s*\\(|::\\s*${item.name}\\b)`);
      if (call.test(java.masked.slice(0, item.start)) || call.test(java.masked.slice(item.end + 1))) return true;
      return usedElsewhere(file, call);
}

/** ¿Se usa el atributo? En el archivo (fuera de su declaración), o fuera como `.nombre` o con su get/set. */
async function fieldUsed(item: JavaMember, java: JavaFile, file: vscode.Uri): Promise<boolean> {
      const own = new RegExp(`\\b${item.name}\\b`);
      if (own.test(java.masked.slice(0, item.start)) || own.test(java.masked.slice(item.end + 1))) return true;
      const cap = item.name[0].toUpperCase() + item.name.slice(1);
      return usedElsewhere(file, new RegExp(`(?:\\.${item.name}\\b|\\b(?:get|set|is)${cap}\\s*\\()`));
}

async function usedElsewhere(file: vscode.Uri, pattern: RegExp): Promise<boolean> {
      const files = await vscode.workspace.findFiles('**/*.{java,kt}', EXCLUDE, 5000);
      for (const other of files) {
            if (other.toString() === file.toString()) continue;
            const open = vscode.workspace.textDocuments.find(doc => doc.uri.toString() === other.toString());
            const text = open ? open.getText() : await vscode.workspace.fs.readFile(other).then(bytes => new TextDecoder().decode(bytes), () => '');
            if (pattern.test(text) && pattern.test(mask(text))) return true;
      }
      return false;
}

/** Otros archivos de código (de los lenguajes que se crean) que nombran la clase. */
export async function classUsers(name: string, file: vscode.Uri): Promise<vscode.Uri[]> {
      const pattern = new RegExp(`\\b${name}\\b`);
      const users: vscode.Uri[] = [];
      for (const other of await vscode.workspace.findFiles('**/*.{java,kt,cs,ts,js,py,php,rs,go}', EXCLUDE, 5000)) {
            if (other.toString() === file.toString()) continue;
            const text = await vscode.workspace.fs.readFile(other).then(bytes => new TextDecoder().decode(bytes), () => '');
            if (pattern.test(text) && pattern.test(mask(text))) users.push(other);
      }
      return users;
}

/** Líneas enteras del miembro, con el comentario (javadoc) justo encima y una línea en blanco de separación. */
function memberRange(doc: vscode.TextDocument, item: JavaMember): vscode.Range {
      let first = doc.positionAt(item.start).line;
      const last = doc.positionAt(item.end).line;
      while (first > 0 && /^\s*(?:\/\*\*?|\*|\/\/)/.test(doc.lineAt(first - 1).text)) first--;
      if (first > 0 && !doc.lineAt(first - 1).text.trim() && last + 1 < doc.lineCount && !doc.lineAt(last + 1).text.trim()) first--;
      return new vscode.Range(first, 0, Math.min(last + 1, doc.lineCount), 0);
}

/** Un constructor: asigna los parámetros que se llaman como un atributo. */
function constructorText(item: Member, inEnum: boolean, fields: ReadonlySet<string>, indent: string, eol: string): string {
      const params = item.params.map(param => `${typeIn('java', param.type || 'Object')} ${param.name}`).join(', ');
      return [`${indent}${inEnum ? '' : javaLike(item.visibility)}${item.name}(${params}) {`, ...item.params.filter(param => fields.has(param.name)).map(param => `${indent}${indent}this.${param.name} = ${param.name};`), `${indent}}`].join(eol);
}

function methodText(item: Member, inInterface: boolean, indent: string, eol: string): string {
      const signature = `${typeIn('java', item.type || 'void')} ${item.name}(${item.params.map(param => `${typeIn('java', param.type || 'Object')} ${param.name}`).join(', ')})`;
      if (inInterface && !item.isStatic) return `${indent}${signature};`;
      if (item.isAbstract && !inInterface) return `${indent}${javaLike(item.visibility)}abstract ${signature};`;
      return [`${indent}${inInterface ? '' : javaLike(item.visibility)}${item.isStatic ? 'static ' : ''}${signature} {`, `${indent}${indent}throw new UnsupportedOperationException("Por implementar");`, `${indent}}`].join(eol);
}

/** Sangría de los miembros del tipo (la del primero, o 4 espacios). */
function memberIndent(source: string, java: JavaFile): string {
      const first = java.members[0];
      if (first) {
            const lineStart = source.lastIndexOf('\n', first.start) + 1;
            const indent = /^[ \t]*/.exec(source.slice(lineStart))![0];
            if (indent) return indent;
      }
      return '    ';
}

/** `import` que faltan para los tipos usados (List, LocalDate, LocalDateTime, BigDecimal…). */
function importsFor(types: (string | undefined)[], source: string): string[] {
      const known: Record<string, string> = { List: 'java.util.List', Set: 'java.util.Set', Map: 'java.util.Map', Optional: 'java.util.Optional', UUID: 'java.util.UUID', LocalDate: 'java.time.LocalDate', LocalDateTime: 'java.time.LocalDateTime', OffsetDateTime: 'java.time.OffsetDateTime', BigDecimal: 'java.math.BigDecimal' };
      const needed = new Set<string>();
      for (const type of types) for (const word of typeIn('java', type ?? '').match(/[A-Za-z_]\w*/g) ?? []) if (known[word]) needed.add(known[word]);
      const escaped = (text: string) => text.replace(/\./g, '\\.');
      return [...needed]
            .filter(full => !new RegExp(`^\\s*import\\s+${escaped(full)}\\s*;`, 'm').test(source) && !new RegExp(`^\\s*import\\s+${escaped(full.slice(0, full.lastIndexOf('.')))}\\.\\*\\s*;`, 'm').test(source))
            .map(full => `import ${full};`);
}

/** Tras el último import, o tras el package. */
function importPosition(doc: vscode.TextDocument): vscode.Position {
      let line = -1;
      for (let i = 0; i < Math.min(doc.lineCount, 400); i++) {
            const text = doc.lineAt(i).text;
            if (/^\s*import\s/.test(text) || /^\s*package\s/.test(text)) line = i;
            else if (/^\s*(?:public|final|abstract|class|interface|enum|record|@)/.test(text)) break;
      }
      return new vscode.Position(line + 1, 0);
}

/** El texto con comentarios y el contenido de textos en blanco, con el mismo largo (las posiciones valen). */
export function mask(source: string): string {
      const blank = (from: number, to: number) => source.slice(from, to).replace(/[^\r\n]/g, ' ');
      let out = '';
      let i = 0;
      while (i < source.length) {
            if (source.startsWith('//', i)) { let end = source.indexOf('\n', i); if (end < 0) end = source.length; out += blank(i, end); i = end; continue; }
            if (source.startsWith('/*', i)) { let end = source.indexOf('*/', i + 2); end = end < 0 ? source.length : end + 2; out += blank(i, end); i = end; continue; }
            if (source.startsWith('"""', i)) {
                  const end = source.indexOf('"""', i + 3);
                  if (end < 0) { out += '"""' + blank(i + 3, source.length); break; }
                  out += '"""' + blank(i + 3, end) + '"""'; i = end + 3; continue;
            }
            const quote = source[i];
            if (quote === '"' || quote === "'") {
                  let j = i + 1;
                  while (j < source.length && source[j] !== quote && source[j] !== '\n') j += source[j] === '\\' ? 2 : 1;
                  j = Math.min(j, source.length);
                  if (j < source.length && source[j] === quote) { out += quote + blank(i + 1, j) + quote; i = j + 1; }
                  else { out += quote + blank(i + 1, j); i = j; }
                  continue;
            }
            out += source[i];
            i++;
      }
      return out;
}

function matching(text: string, open: number, start: string, end: string): number {
      let depth = 0;
      for (let i = open; i < text.length; i++) {
            if (text[i] === start) depth++;
            else if (text[i] === end && --depth === 0) return i;
      }
      return text.length;
}

function splitTop(text: string, separator: string): string[] {
      const parts: string[] = [];
      let depth = 0, start = 0;
      for (let i = 0; i < text.length; i++) {
            const char = text[i];
            if ('<([{'.includes(char)) depth++;
            else if ('>)]}'.includes(char)) depth = Math.max(0, depth - 1);
            else if (char === separator && depth === 0) { parts.push(text.slice(start, i)); start = i + 1; }
      }
      parts.push(text.slice(start));
      return parts.map(part => part.trim()).filter(Boolean);
}

/**
 * Un elemento del código del diagrama aunque esté dentro de un paquete o carpeta (`package dominio { class A {…} }`):
 * su declaración, sus miembros y las carpetas que lo contienen (nombre visible o alias), de fuera hacia dentro.
 */
export function locateElement(code: string, id: string): { element: DiagramElement; folders: string[] } | undefined {
      const lines = code.replace(/\r\n/g, '\n').split('\n');
      const stack: (string | null)[] = [];
      for (let index = 0; index < lines.length; index++) {
            const line = lines[index].trim();
            if (!line || line.startsWith('//')) continue;
            const opens = line.endsWith('{') && !line.endsWith('{}');
            const declared = /^((?:abstract\s+)?[a-z][a-z-]*)\s+([A-Za-z_$][\w$]*)\b(.*)$/.exec(line);
            if (declared && declared[2] === id && !/(?:--|->|\.\.|<-|==)/.test(declared[3].split(/\s+as\s+/)[0])
                  && !['package', 'folder', 'namespace', 'node', 'frame', 'rectangle', 'cloud'].includes(declared[1])) {
                  const label = /\bas\s+['"]([^'"]+)['"]/.exec(declared[3])?.[1] ?? /^\s*:\s*([A-Za-z_$][\w$]*)/.exec(declared[3])?.[1];
                  const element: DiagramElement = { keyword: declared[1].replace(/\s+/g, ' '), id, label, line: index, parts: [] };
                  if (opens) {
                        let depth = 1;
                        for (let next = index + 1; next < lines.length && depth > 0; next++) {
                              const text = lines[next].trim();
                              if (!text || text.startsWith('//')) continue;
                              if (text.startsWith('}')) { depth--; continue; }
                              if (text.endsWith('{')) depth++;
                              if (depth === 1 && !text.startsWith('@')) {
                                    const part = text.replace(/[;,]$/, '');
                                    element.parts.push({ text: part, line: next, kind: part.includes('(') ? 'method' : /^[A-Z][A-Z0-9_]*$/.test(part) ? 'literal' : 'attribute' });
                              }
                        }
                  }
                  return { element, folders: stack.filter((name): name is string => !!name) };
            }
            for (const char of line.replace(/(['"]).*?\1/g, '')) if (char === '}') stack.pop();
            if (opens) {
                  const group = /^(?:package|folder|namespace)\s+([A-Za-z_$][\w$.]*)(?:\s+as\s+['"]([^'"]+)['"])?/.exec(line);
                  stack.push(group ? (group[2] ?? group[1]) : null);
            }
      }
      return undefined;
}

/**
 * "Restaurar en el diagrama": los métodos y atributos del archivo que ya no están en el diagrama y que no se pueden
 * eliminar (tienen lógica, se usan, tienen anotaciones…), escritos como en el diagrama (`+total(): double`).
 */
export async function restorableMembers(element: DiagramElement, file: vscode.Uri): Promise<{ name: string; text: string; method: boolean; reason: string }[] | undefined> {
      const methods = await planSync('deleteMethods', element, file);
      const fields = await planSync('deleteAttributes', element, file);
      if (!methods || !fields) return undefined;
      const document = await vscode.workspace.openTextDocument(file);
      const lines = readJavaType(document.getText())?.members ?? [];
      const textOf = (name: string, method: boolean) => lines.find(line => {
            const match = /^[+\-#~]?([A-Za-z_$][\w$]*)\s*(\()?/.exec(line);
            return match?.[1] === name && !!match[2] === method;
      });
      const result: { name: string; text: string; method: boolean; reason: string }[] = [];
      for (const [plan, method] of [[methods, true], [fields, false]] as const) {
            for (const kept of plan.keptNames ?? []) {
                  const text = textOf(kept.name, method);
                  if (text && !result.some(item => item.text === text)) result.push({ name: kept.name, text, method, reason: kept.reason });
            }
      }
      return result;
}

/**
 * Agrega miembros al cuerpo del elemento en el código del diagrama: los atributos tras el último atributo, los
 * métodos al final. Si el elemento no tiene cuerpo (`boundary interfaz as "Interfaz"`), se le abre uno.
 */
export function insertMembers(code: string, element: DiagramElement, members: readonly { text: string; method: boolean }[]): string {
      if (!members.length) return code;
      const eol = code.includes('\r\n') ? '\r\n' : '\n';
      const lines = code.replace(/\r\n/g, '\n').split('\n');
      const declaration = lines[element.line] ?? '';
      const baseIndent = /^\s*/.exec(declaration)![0];
      const own = element.parts.filter(part => part.line >= 0);
      const indent = own.length ? /^\s*/.exec(lines[own[0].line])![0] : `${baseIndent}  `;
      const attributes = members.filter(item => !item.method).map(item => indent + item.text);
      const methods = members.filter(item => item.method).map(item => indent + item.text);
      const trimmed = declaration.trimEnd();
      if (!trimmed.endsWith('{')) {
            // Sin cuerpo (o `{}`): se le abre uno.
            lines.splice(element.line, 1, `${trimmed.replace(/\s*\{\s*\}$/, '')} {`, ...attributes, ...methods, `${baseIndent}}`);
            return lines.join(eol);
      }
      let close = element.line + 1;
      for (let depth = 1; close < lines.length; close++) {
            const text = lines[close].trim();
            if (text.endsWith('{')) depth++;
            if (text.startsWith('}') && --depth === 0) break;
      }
      const lastAttribute = own.filter(part => part.kind !== 'method').at(-1);
      lines.splice(close, 0, ...methods);
      lines.splice(lastAttribute ? lastAttribute.line + 1 : element.line + 1, 0, ...attributes);
      return lines.join(eol);
}

/**
 * Herencia de un elemento en el código del diagrama: `@extension Base` / `@implementation Pagable` (en su bloque o justo
 * antes de él) y las relaciones sueltas `Hijo --|> Base`, `Hijo ..|> Pagable`, `Base <|-- Hijo`, `Pagable <|.. Hijo`.
 */
export function relationsOf(code: string, id: string): { extends: string[]; implements: string[] } {
      const lines = code.replace(/\r\n/g, '\n').split('\n').map(line => line.trim());
      const parents = new Set<string>(), contracts = new Set<string>();
      const directive = (text: string) => {
            const match = /^@(extension|generalization|implementation|realization)\s+([A-Za-z_$][\w$]*)/i.exec(text);
            if (match) (/^(extension|generalization)$/i.test(match[1]) ? parents : contracts).add(match[2]);
      };
      const at = lines.findIndex(line => new RegExp(`^(?:abstract\\s+)?[a-z][a-z-]*\\s+${id}\\b`).test(line) && !/^(?:package|folder|namespace)\b/.test(line));
      if (at >= 0) {
            for (let i = at - 1; i >= 0 && lines[i].startsWith('@'); i--) directive(lines[i]);
            if (lines[at].endsWith('{')) {
                  for (let i = at + 1, depth = 1; i < lines.length && depth > 0; i++) {
                        if (lines[i].startsWith('}')) { depth--; continue; }
                        if (lines[i].endsWith('{')) depth++;
                        if (depth === 1) directive(lines[i]);
                  }
            }
      }
      for (const line of lines) {
            const forward = /^([A-Za-z_$][\w$]*)\s*(--|\.\.)\|>\s*([A-Za-z_$][\w$]*)/.exec(line);
            if (forward && forward[1] === id) (forward[2] === '--' ? parents : contracts).add(forward[3]);
            const backward = /^([A-Za-z_$][\w$]*)\s*<\|(--|\.\.)\s*([A-Za-z_$][\w$]*)/.exec(line);
            if (backward && backward[3] === id) (backward[2] === '--' ? parents : contracts).add(backward[1]);
      }
      parents.delete(id); contracts.delete(id);
      return { extends: [...parents], implements: [...contracts] };
}

/** Pone en la cabecera de la clase creada su herencia, como la escribe cada lenguaje (Rust y Go no tienen herencia). */
export function withInheritance(language: string, source: string, name: string, relations: { extends: string[]; implements: string[] }): string {
      if (!relations.extends.length && !relations.implements.length) return source;
      const header = new RegExp(`\\b(class|interface|record)\\s+${name}\\b(?:<[^>\\n]*>)?`).exec(source);
      if (!header) return source;
      const isInterface = header[1] === 'interface';
      const end = header.index + header[0].length;
      const all = [...relations.extends, ...relations.implements];
      let insert = '';
      if (['java', 'typescript', 'javascript', 'php'].includes(language)) {
            if (isInterface) insert = language === 'javascript' ? '' : ` extends ${all.join(', ')}`;
            else {
                  if (relations.extends.length) insert += ` extends ${relations.extends[0]}`;
                  if (relations.implements.length && language !== 'javascript') insert += ` implements ${relations.implements.join(', ')}`;
            }
      } else if (language === 'kotlin') {
            insert = ` : ${[...relations.extends.map(parent => isInterface ? parent : `${parent}()`), ...relations.implements].join(', ')}`;
      } else if (language === 'csharp') {
            insert = ` : ${all.join(', ')}`;
      } else if (language === 'python') {
            if (source[end] === '(') return `${source.slice(0, end + 1)}${all.join(', ')}, ${source.slice(end + 1)}`;
            insert = `(${all.join(', ')})`;
      }
      if (!insert) return source;
      // Kotlin y C#: un record o data class lleva sus datos entre paréntesis; la herencia va después.
      let at = end;
      if ((language === 'kotlin' || language === 'csharp') && source[at] === '(') {
            for (let depth = 0; at < source.length; at++) {
                  if (source[at] === '(') depth++;
                  else if (source[at] === ')' && --depth === 0) { at++; break; }
            }
      }
      return source.slice(0, at) + insert + source.slice(at);
}

/**
 * Sincronizar herencia: la cabecera de la clase (`class Hijo extends Base implements A, B {`) según el diagrama.
 * Se agrega lo que el diagrama tiene; se quita solo lo que apunta a una clase del diagrama sin esa relación (un
 * `implements Serializable` o un padre de fuera del diagrama se conservan). Java, TypeScript, JavaScript y PHP.
 * `undefined` si no se encuentra la cabecera.
 */
export function rewriteInheritance(source: string, name: string, desired: { extends: string[]; implements: string[] }, declared: ReadonlySet<string>, language: string):
      { source: string; before: string; after: string } | undefined {
      const masked = mask(source);
      const header = new RegExp(`\\b(class|interface|record|enum)\\s+${name}\\b`).exec(masked);
      if (!header) return undefined;
      let start = header.index + header[0].length;
      while (/\s/.test(masked[start] ?? '')) start++;
      if (masked[start] === '<') {
            for (let depth = 0; start < masked.length; start++) {
                  if (masked[start] === '<') depth++;
                  else if (masked[start] === '>' && --depth === 0) { start++; break; }
            }
      }
      while (/\s/.test(masked[start] ?? '')) start++;
      if (header[1] === 'record' && masked[start] === '(') start = matching(masked, start, '(', ')') + 1;
      const open = masked.indexOf('{', start);
      if (open < 0) return undefined;
      const segment = source.slice(start, open);
      const list = (keyword: string) => {
            const match = new RegExp(`\\b${keyword}\\s+([\\s\\S]*?)(?=\\b(?:extends|implements|permits)\\b|$)`).exec(segment);
            return match ? splitTop(match[1], ',') : [];
      };
      const simple = (raw: string) => raw.replace(/<[\s\S]*$/, '').trim().split(/[.\\]/).pop()!.trim();
      const permits = /\bpermits\b[\s\S]*$/.exec(segment)?.[0].trim();
      const merge = (current: string[], wanted: string[]) => {
            const kept = current.filter(raw => !declared.has(simple(raw)) || wanted.includes(simple(raw)));
            for (const target of wanted) if (!kept.some(raw => simple(raw) === target)) kept.push(target);
            return kept;
      };
      let parents: string[];
      let contracts: string[];
      if (header[1] === 'interface') {
            parents = merge(list('extends'), [...desired.extends, ...desired.implements]);
            contracts = [];
      } else if (header[1] === 'enum' || header[1] === 'record') {
            parents = list('extends');
            contracts = merge(list('implements'), desired.implements);
      } else {
            parents = merge(list('extends'), desired.extends.slice(0, 1));
            // Una clase hereda de una sola: manda la del diagrama.
            if (parents.length > 1) parents = desired.extends.length ? parents.filter(raw => simple(raw) === desired.extends[0]) : parents.slice(0, 1);
            contracts = language === 'javascript' ? [] : merge(list('implements'), desired.implements);
      }
      const parts = [parents.length ? `extends ${parents.join(', ')}` : '', contracts.length ? `implements ${contracts.join(', ')}` : '', permits ?? ''].filter(Boolean);
      const before = segment.replace(/\s+/g, ' ').trim();
      const after = parts.join(' ');
      if (before === after) return { source, before, after };
      return { source: source.slice(0, start).replace(/\s+$/, '') + (parts.length ? ` ${after} ` : ' ') + source.slice(open), before, after };
}
