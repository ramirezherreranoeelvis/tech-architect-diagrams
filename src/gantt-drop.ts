import * as vscode from 'vscode';
import * as path from 'node:path';
import { generalUseCase, isGeneralUseCase, isSourceNode, isUseCaseKind, useCasesOfItem, type UseCase } from './use-cases';

/**
 * Gantt: una sección puede (opcionalmente) estar vinculada a un caso de uso:
 * - general (del proyecto): `section "Gestionar acceso" @usecase acceso`;
 * - de un diagrama (forma anterior): `@usecase casos-de-uso.acceso` (`casos-de-uso.use-case.tad`, caso `acceso`).
 * Al soltar un caso de uso (de la carpeta "Casos de uso" o de un diagrama, que entonces sube a general) se crea su
 * sección; el clic con la rueda en ella abre solo el caso. Sin vínculo, una sección es como siempre.
 */

export interface DroppedUseCase extends UseCase { diagram?: string }

const USE_CASE_SUFFIX = /\.use-case\.tad$/i;
const SECTION = /^(\s*)(?:section|seccion|sección)\s+(.+?)\s*$/i;
const LINK = /\s+@usecase\s+(?:(\S+)\.)?([A-Za-z_$][\w$]*)\s*$/;

/** El nombre de un diagrama de casos de uso en el vínculo: `casos-de-uso.use-case.tad` → `casos-de-uso`. */
export function useCaseDiagramName(uri: vscode.Uri): string | undefined {
      const file = path.posix.basename(uri.path);
      return USE_CASE_SUFFIX.test(file) ? file.replace(USE_CASE_SUFFIX, '') : undefined;
}

const linkOf = (item: { diagram?: string; id: string }) => item.diagram ? `${item.diagram}.${item.id}` : item.id;

/**
 * Los casos de uso de lo soltado: los generales, o los de un diagrama (vinculados al general si lo tienen).
 */
export async function droppedUseCases(uri: vscode.Uri): Promise<DroppedUseCase[]> {
      const cases = (await useCasesOfItem(uri)).filter(item => isUseCaseKind(item.kind));
      if (isGeneralUseCase(uri.with({ fragment: '' })) || await isSourceNode(uri.with({ fragment: '' }))) return cases;
      const diagram = useCaseDiagramName(uri);
      const result: DroppedUseCase[] = [];
      // Del diagrama, salvo que ya esté vinculado a uno general (mismo id): subir es arrastrarlo a "Casos de uso".
      for (const item of cases) result.push(await generalUseCase(item.id, uri.with({ fragment: '' })) ? item : { ...item, diagram });
      return result;
}

/**
 * El código con una sección por caso de uso, antes de la sección `before` (por su nombre; `null`: al final). Un caso
 * que ya tiene su sección no se repite.
 */
export function addGanttUseCaseSections(code: string, cases: readonly DroppedUseCase[], before: string | null): { code: string; added: string[]; skipped: string[] } {
      const eol = code.includes('\r\n') ? '\r\n' : '\n';
      const lines = code.replace(/\r\n/g, '\n').split('\n');
      const sections = lines.map((line, index) => {
            const match = SECTION.exec(line);
            if (!match) return undefined;
            const link = LINK.exec(match[2]);
            const raw = (link ? match[2].slice(0, link.index) : match[2]).trim();
            return { index, label: raw.replace(/^(['"])(.*)\1$/, '$2'), link: link ? linkOf({ diagram: link[1], id: link[2] }) : undefined, id: link?.[2] };
      }).filter((item): item is { index: number; label: string; link: string | undefined; id: string | undefined } => !!item);
      // Ya está si tiene una sección con el mismo vínculo, o (general) con el mismo caso de un diagrama.
      const has = (item: DroppedUseCase) => sections.some(section => section.link === linkOf(item) || !item.diagram && section.id === item.id);
      const fresh = cases.filter(item => !has(item));
      const skipped = cases.filter(has).map(item => item.label);
      if (!fresh.length) return { code, added: [], skipped };
      const block = fresh.map(item => `section "${item.label.replace(/"/g, "'")}" @usecase ${linkOf(item)}`);
      const target = before === null ? undefined : sections.find(section => section.label === before);
      if (target) {
            lines.splice(target.index, 0, ...block.flatMap(line => [line, '']));
      } else if (before !== null && sections.length) {
            // La sección de arriba sin nombre (tareas antes de la primera sección): va antes de la primera.
            lines.splice(sections[0].index, 0, ...block.flatMap(line => [line, '']));
      } else {
            while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
            lines.push(...block.flatMap(line => ['', line]), '');
      }
      return { code: lines.join('\n').replace(/\n{3,}/g, '\n\n').split('\n').join(eol), added: fresh.map(item => item.label), skipped };
}

/** El diagrama de casos de uso `name` del proyecto de `near` (el más cercano), si existe. */
export async function findUseCaseDiagram(name: string, near: vscode.Uri): Promise<vscode.Uri | undefined> {
      const folder = vscode.workspace.getWorkspaceFolder(near);
      const file = `${name}.use-case.tad`;
      const pattern = folder ? new vscode.RelativePattern(folder, `**/${file}`) : `**/${file}`;
      const found = await vscode.workspace.findFiles(pattern, '**/{node_modules,target,build,out,dist,.git}/**', 50);
      const from = path.posix.dirname(near.path);
      const distance = (uri: vscode.Uri) => path.posix.relative(from, path.posix.dirname(uri.path)).split('/').filter(Boolean).length;
      return found.sort((a, b) => distance(a) - distance(b))[0];
}
