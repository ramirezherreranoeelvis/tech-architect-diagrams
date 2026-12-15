import * as vscode from 'vscode';
import * as path from 'node:path';
import { extensionsOf, languageOfFile } from './code-types';

/**
 * Lectura de código para los diagramas independientes (no los de un proyecto diagrama, ver
 * tad-project.ts): un `techarchitect.properties` en una carpeta dice qué archivos de código hay ahí
 * (y debajo) para leer sus tipos, atributos y métodos al arrastrarlos a un diagrama. Formato de un
 * .properties de Java (`clave=valor`, comentarios con `#` o `!`):
 *
 * ```properties
 * types=*
 * # o solo algunos, separados por comas:
 * # types=java, python
 * ```
 *
 * - `types`: extensiones de código que se leen al soltarlas en un diagrama, y que en Proyectos se ven
 *   dentro de esa carpeta además de los diagramas (para poder arrastrarlas). `*`, vacío o sin la clave:
 *   todos los que la extensión sabe leer (ver code-types.ts). Vale la extensión (`py`) o el lenguaje (`python`).
 *
 * Sin ningún archivo, también se leen todos.
 */
export const SOURCE_FILE = 'techarchitect.properties';
/** Extensiones cuyos tipos y miembros se saben leer (ver code-types.ts). */
export const READABLE_TYPES = extensionsOf();

export interface SourceConfig {
      folder: vscode.Uri;
      file: vscode.Uri;
      types: string[];
}

export async function findSourceConfigs(exclude: string): Promise<SourceConfig[]> {
      const configs: SourceConfig[] = [];
      for (const file of await vscode.workspace.findFiles(`**/${SOURCE_FILE}`, exclude, 500)) {
            try { configs.push(readSourceConfig(file, new TextDecoder().decode(await vscode.workspace.fs.readFile(file)))); }
            catch { /* ilegible: se ignora */ }
      }
      return configs;
}

export function readSourceConfig(file: vscode.Uri, text: string): SourceConfig {
      const values = parseProperties(text);
      const listed = (values.get('types') ?? '').split(/[,;\s]+/).map(item => item.trim().replace(/^\*?\./, '').toLowerCase()).filter(Boolean);
      // `*` o nada: todos los lenguajes que se saben leer.
      const types = !listed.length || listed.includes('*') ? [...READABLE_TYPES] : [...new Set(listed)];
      return { folder: vscode.Uri.joinPath(file, '..'), file, types };
}

/** La configuración que rige una ruta: la de la carpeta más cercana hacia arriba. */
export function configOf(configs: readonly SourceConfig[], uri: vscode.Uri): SourceConfig | undefined {
      return configs.filter(config => inside(uri, config.folder)).sort((a, b) => b.folder.path.length - a.folder.path.length)[0];
}

/** Si al soltar este archivo se leen sus tipos y miembros: según su configuración o, sin ella, si se sabe leer. */
export async function readsMembers(file: vscode.Uri): Promise<boolean> {
      const type = path.posix.extname(file.path).slice(1).toLowerCase();
      if (!READABLE_TYPES.includes(type)) return false;
      const config = await nearestConfig(file);
      return !config || config.types.includes(type) || config.types.includes(languageOfFile(file.path) ?? type);
}

/** Contenido inicial: todos los lenguajes por defecto, con los de la carpeta como ejemplo para elegir solo algunos. */
export async function sourceTemplate(folder: vscode.Uri): Promise<string> {
      const found = new Set<string>();
      for (const file of await vscode.workspace.findFiles(new vscode.RelativePattern(folder, `**/*.{${READABLE_TYPES.join(',')}}`), '**/node_modules/**', 200)) {
            found.add(path.posix.extname(file.path).slice(1).toLowerCase());
      }
      const example = [...new Set([...found, ...READABLE_TYPES, 'python'])].join(', ');
      return [
            '# TechArchitect: código que se lee en esta carpeta (y debajo) para los diagramas independientes.',
            '# Al arrastrar uno de estos archivos a un diagrama de clases entra con su tipo, atributos y métodos;',
            '# en Proyectos se ven junto a los diagramas para poder arrastrarlos.',
            `# *: todos los lenguajes que se saben leer (hoy: ${READABLE_TYPES.join(', ')}).`,
            '# Para leer solo algunos, sepáralos por comas, por ejemplo:',
            `#   types=${example}`,
            'types=*',
            '',
      ].join('\n');
}

/** Busca hacia arriba, hasta la carpeta del espacio de trabajo, el `techarchitect.properties` más cercano. */
async function nearestConfig(file: vscode.Uri): Promise<SourceConfig | undefined> {
      const root = vscode.workspace.getWorkspaceFolder(file)?.uri;
      let folder = vscode.Uri.joinPath(file, '..');
      for (let i = 0; i < 64; i++) {
            const candidate = vscode.Uri.joinPath(folder, SOURCE_FILE);
            const text = await vscode.workspace.fs.readFile(candidate).then(bytes => new TextDecoder().decode(bytes), () => undefined);
            if (text !== undefined) return readSourceConfig(candidate, text);
            if (!root || comparable(folder) === comparable(root)) return undefined;
            const parent = vscode.Uri.joinPath(folder, '..');
            if (parent.path === folder.path) return undefined;
            folder = parent;
      }
      return undefined;
}

/** `clave=valor` o `clave: valor`; las líneas que acaban en `\` siguen en la siguiente. */
function parseProperties(text: string): Map<string, string> {
      const values = new Map<string, string>();
      for (const raw of text.replace(/\\\r?\n\s*/g, '').split(/\r?\n/)) {
            const line = raw.trim();
            if (!line || line.startsWith('#') || line.startsWith('!')) continue;
            const match = /^([^=:\s]+)\s*[=:\s]\s*(.*)$/.exec(line);
            if (match) values.set(match[1].toLowerCase(), match[2]);
      }
      return values;
}

function inside(uri: vscode.Uri, folder: vscode.Uri): boolean {
      const a = comparable(uri);
      const b = comparable(folder);
      return a === b || a.startsWith(b.endsWith('/') ? b : `${b}/`);
}

function comparable(uri: vscode.Uri): string {
      return uri.scheme === 'file' ? uri.fsPath.replace(/\\/g, '/').toLowerCase() : uri.toString();
}
