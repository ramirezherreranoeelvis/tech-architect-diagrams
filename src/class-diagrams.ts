import * as vscode from 'vscode';
import * as path from 'node:path';
import { openDiagramAt } from './diagram-editor';

/**
 * "Ver en qué diagramas está" (botón arriba de un archivo de código): los diagramas del espacio de trabajo (también
 * los de un proyecto diagrama, en `.tad`) que tienen alguna de las clases del archivo, para abrir uno.
 */
export const SHOW_CLASS_DIAGRAMS = 'techArchitect.code.showDiagrams';

const EXCLUDE = '**/{node_modules,target,build,out,dist,bin,.git,.gradle,.idea}/**';
const DECLARATION = /^\s*((?:abstract\s+)?(?:class|interface|enum|record|boundary|control|entity|object|participant|actor))\s+([A-Za-z_$][\w$]*)(.*)$/;

export function registerClassDiagrams(): vscode.Disposable {
      return vscode.commands.registerCommand(SHOW_CLASS_DIAGRAMS, async (target?: vscode.Uri) => {
            const uri = target instanceof vscode.Uri ? target : vscode.window.activeTextEditor?.document.uri;
            if (!uri) return;
            const document = await vscode.workspace.openTextDocument(uri);
            const names = typeNames(document.getText(), uri);
            if (!names.length) { void vscode.window.showInformationMessage('Este archivo no declara ninguna clase.'); return; }
            const found: (vscode.QuickPickItem & { uri: vscode.Uri; nodeId: string })[] = [];
            await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: 'Buscando en los diagramas…' }, async () => {
                  for (const diagram of await vscode.workspace.findFiles('**/*.{tad,tadiagram}', EXCLUDE, 2000)) {
                        const code = await codeOf(diagram);
                        const hits = code ? elementsNamed(code, names) : [];
                        if (!hits.length) continue;
                        found.push({ label: path.posix.basename(diagram.path), description: vscode.workspace.asRelativePath(diagram), detail: hits.map(hit => hit.text).join(' · '), uri: diagram, nodeId: hits[0].id });
                  }
            });
            if (!found.length) { void vscode.window.showInformationMessage(`${names.join(', ')} no está en ningún diagrama.`); return; }
            found.sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: 'base' }));
            const picked = await vscode.window.showQuickPick(found, { title: `Diagramas con ${names.join(', ')}`, placeHolder: `${found.length} ${found.length === 1 ? 'diagrama' : 'diagramas'}: elige cuál abrir`, matchOnDescription: true, matchOnDetail: true });
            if (picked) await openDiagramAt(picked.uri, picked.nodeId);
      });
}

/** Clases, interfaces, enums… que declara el archivo (y, si no se leen, la del nombre del archivo). */
function typeNames(text: string, uri: vscode.Uri): string[] {
      const names = new Set<string>();
      const clean = text.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|#[^\n]*/g, ' ');
      for (const match of clean.matchAll(/\b(?:class|interface|enum|record|struct|trait|object|type)\s+([A-Z][\w$]*)/g)) names.add(match[1]);
      if (!names.size) {
            const base = path.posix.basename(uri.path).replace(/\.[^.]+$/, '');
            const pascal = base.split(/[^A-Za-z0-9]+/).filter(Boolean).map(word => word[0].toUpperCase() + word.slice(1)).join('');
            if (pascal) names.add(pascal);
      }
      return [...names];
}

async function codeOf(diagram: vscode.Uri): Promise<string | undefined> {
      try {
            const json = JSON.parse(new TextDecoder().decode(await vscode.workspace.fs.readFile(diagram))) as Record<string, unknown>;
            return typeof json['code'] === 'string' ? json['code'] : undefined;
      } catch { return undefined; }
}

/** Elementos del diagrama que son una de esas clases: por nombre, por su tipo (`obj: Pedido`) o por su etiqueta. */
function elementsNamed(code: string, names: readonly string[]): { id: string; text: string }[] {
      const hits: { id: string; text: string }[] = [];
      for (const line of code.replace(/\r\n/g, '\n').split('\n')) {
            const match = DECLARATION.exec(line);
            if (!match) continue;
            const label = /\bas\s+['"]([^'"]+)['"]/.exec(match[3])?.[1] ?? '';
            const typed = /:\s*([A-Za-z_$][\w$]*)\s*['"]?\s*$/.exec(label)?.[1] ?? /^\s*:\s*([A-Za-z_$][\w$]*)/.exec(match[3])?.[1];
            const pascal = label.normalize('NFD').replace(/[̀-ͯ]/g, '').split(/[^A-Za-z0-9]+/).filter(Boolean).map(word => word[0].toUpperCase() + word.slice(1)).join('');
            const hit = names.find(name => name === match[2] || name === typed || name === label || name === pascal);
            if (hit && !hits.some(item => item.id === match[2])) hits.push({ id: match[2], text: `${match[1]} ${match[2]}` });
      }
      return hits;
}
