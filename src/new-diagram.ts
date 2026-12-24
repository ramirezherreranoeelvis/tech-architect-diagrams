import * as vscode from 'vscode';
import { caseFolderOf } from './case-folder';
import { editContents, enterCaseFolder, linkPath, ownedFolder, useCaseHostOf, withLink } from './use-case-contents';
import { caseNodeKinds, createCaseNode } from './use-case-source';
import * as path from 'node:path';
import { PROJECT_TYPES } from './templates';
import { DiagramEditorProvider } from './diagram-editor';
import { CREATABLE_DIAGRAMS, DIAGRAM_EXTENSION, NEW_DIAGRAMS } from './diagram-types';
import { createProject, createProjectDiagram, createNodesFromCode, createUmlNode, insideTad, isNodeFile, realOf } from './tad-project';
import { pickLanguages } from './class-languages';

/**
 * Menú contextual (explorador y Proyectos), dos secciones:
 *
 * - "Diagrama → Nuevo diagrama": siempre un diagrama independiente `<nombre>.<tipo>.tad` en la carpeta del clic.
 * - "Proyecto diagrama": "Nuevo proyecto" (`.tad` en la carpeta), "Nuevo diagrama" (en la copia de la carpeta
 *   dentro del `.tad` más cercano) y "Nuevo nodo UML" (`<Nombre>.uml.tad`, ver tad-project.ts).
 *
 * El código y los estilos iniciales salen de las plantillas del proyecto (src/app/home/new-project/templates),
 * empaquetadas en out/templates.js.
 */
export const newDiagramCommand = (type: string) => `techArchitect.newDiagram.${type}`;
export const newProjectDiagramCommand = (type: string) => `techArchitect.newProjectDiagram.${type}`;

export function registerNewDiagramCommands(): vscode.Disposable[] {
      const groups = { uml: 'UML', bpmn: 'BPMN', er: 'Entidad-relación' } as const;
      const open = (uri: vscode.Uri | undefined) => uri && vscode.commands.executeCommand('vscode.openWith', uri, DiagramEditorProvider.viewType);
      return [
            ...CREATABLE_DIAGRAMS.map(diagram => vscode.commands.registerCommand(newDiagramCommand(diagram.type), (uri?: vscode.Uri) => createDiagram(diagram.type, uri))),
            ...CREATABLE_DIAGRAMS.map(diagram => vscode.commands.registerCommand(newProjectDiagramCommand(diagram.type), async (uri?: vscode.Uri) => {
                  const owner = uri && await useCaseHostOf(uri);
                  if (owner) { await createInCase(diagram.type, owner); return; }
                  const folder = await targetFolder(uri);
                  if (!folder) { if (!inUseCases(uri)) void vscode.window.showWarningMessage('Abre una carpeta para crear el diagrama.'); return; }
                  // Clic derecho sobre un diagrama del proyecto: el nuevo va dentro de él.
                  const clicked = uri?.with({ fragment: '' });
                  const parent = clicked && !uri?.fragment && insideTad(clicked) && /\.(tad|tadiagram)$/i.test(clicked.path) && !isNodeFile(clicked) ? clicked : undefined;
                  await open(await createProjectDiagram(folder, diagram.type, parent));
                  if (parent) await vscode.commands.executeCommand('techArchitect.projects.refresh', true);
            })),
            vscode.commands.registerCommand('techArchitect.newDiagram', async (uri?: vscode.Uri) => {
                  const picked = await vscode.window.showQuickPick(
                        CREATABLE_DIAGRAMS.map(diagram => ({ label: diagram.title, description: diagram.group ? groups[diagram.group] : undefined, type: diagram.type })),
                        { placeHolder: 'Tipo de diagrama' },
                  );
                  if (picked) await createDiagram(picked.type, uri);
            }),
            // "Proyecto diagrama → Nuevo proyecto": `.tad` en la carpeta del clic (ver tad-project.ts).
            vscode.commands.registerCommand('techArchitect.newProject', async (uri?: vscode.Uri) => {
                  const folder = await targetFolder(uri);
                  if (!folder) { if (!inUseCases(uri)) void vscode.window.showWarningMessage('Abre una carpeta para crear el proyecto.'); return; }
                  const project = await createProject(folder);
                  if (project) void vscode.window.showInformationMessage(`Proyecto diagrama creado en ${vscode.workspace.asRelativePath(project.root)}: con clic derecho → Proyecto diagrama crea sus diagramas y nodos.`);
            }),
            // "Proyecto diagrama → Nuevo nodo UML".
            vscode.commands.registerCommand('techArchitect.newUmlNode', async (uri?: vscode.Uri) => {
                  const folder = await targetFolder(uri);
                  if (!folder) { if (!inUseCases(uri)) void vscode.window.showWarningMessage('Abre una carpeta para crear el nodo.'); return; }
                  // Clase, componente…, o un caso de uso o actor (de negocio o no), que queda como fuente de verdad.
                  const node = await createUmlNode(folder, caseNodeKinds(), createCaseNode);
                  await vscode.commands.executeCommand('techArchitect.projects.refresh', true);
                  await open(node);
            }),
            // Menú contextual de un archivo de código: "Convertir en nodo" (un nodo de clase vinculado a cada tipo del archivo).
            vscode.commands.registerCommand('techArchitect.code.toNode', async (uri?: vscode.Uri) => {
                  const file = uri ?? vscode.window.activeTextEditor?.document.uri;
                  if (!file || file.scheme !== 'file') return;
                  const result = await createNodesFromCode(file);
                  if (!result) return;
                  const name = path.posix.basename(file.path);
                  if (!result.created.length && !result.existing.length) { void vscode.window.showWarningMessage(`${name} no tiene clases, interfaces ni enums.`); return; }
                  if (!result.created.length) { void vscode.window.showInformationMessage(`Ya existe el nodo de ${result.existing.map(item => path.posix.basename(item.path, '.uml.tad')).join(', ')}.`); await open(result.existing[0]); return; }
                  void vscode.window.showInformationMessage(`Nodo creado: ${result.created.map(item => path.posix.basename(item.path, '.uml.tad')).join(', ')}. Arrástralo desde Proyectos a un diagrama.`);
                  await open(result.created[0]);
            }),
      ];
}

/**
 * "Nuevo diagrama" en un caso de uso o actor fuente de verdad (o en una de sus carpetas): el diagrama es del caso (la
 * fuente de verdad), vive en su carpeta interna y queda donde se creó. Vacío, como los demás del proyecto.
 */
async function createInCase(type: string, owner: { node: vscode.Uri; folders: string[] }): Promise<void> {
      // Con su primer diagrama, el caso pasa a tener su carpeta (solo cuando ya se sabe el nombre: cancelar no cambia nada).
      let node = owner.node;
      const uri = await createProjectDiagram(realOf(vscode.Uri.joinPath(node, '..')), type, undefined, {
            name: path.posix.basename(node.path).replace(/\.uml\.tad$/i, ''),
            current: caseFolderOf(node) && ownedFolder(node),
            enter: async () => { node = await enterCaseFolder(node); return caseFolderOf(node) && ownedFolder(node); },
      });
      if (!uri) return;
      const link = await linkPath(node, uri);
      if (link && owner.folders.length) await editContents(node, contents => withLink(contents, owner.folders, link));
      await vscode.commands.executeCommand('techArchitect.projects.refresh', true);
      await vscode.commands.executeCommand('vscode.openWith', uri, DiagramEditorProvider.viewType);
}

/** Crea `<nombre>.<tipo>.tad` con la plantilla del tipo en la carpeta elegida y lo abre como diagrama. */
async function createDiagram(type: string, target?: vscode.Uri): Promise<void> {
      const owner = target && await useCaseHostOf(target);
      if (owner) { await createInCase(type, owner); return; }
      const folder = await targetFolder(target);
      if (!folder) { if (!inUseCases(target)) void vscode.window.showWarningMessage('Abre una carpeta para crear el diagrama.'); return; }
      const diagram = NEW_DIAGRAMS.find(item => item.type === type)!;
      const name = await vscode.window.showInputBox({
            title: `Nuevo diagrama: ${diagram.title}`,
            prompt: `Se creará <nombre>.${type}${DIAGRAM_EXTENSION} en ${vscode.workspace.asRelativePath(folder)}`,
            value: diagram.fileName,
            valueSelection: [0, diagram.fileName.length],
            validateInput: async value => {
                  const file = fileName(value, type);
                  if (!file) return 'Escribe un nombre.';
                  if (/[\\/:*?"<>|]/.test(file)) return 'El nombre no puede tener \\ / : * ? " < > |';
                  return await exists(vscode.Uri.joinPath(folder, file)) ? `Ya existe ${file}.` : undefined;
            },
      });
      if (name === undefined) return;
      // Diagrama de clases: para qué lenguajes se crean sus clases (se cambia luego con "Lenguajes del diagrama…").
      const languages = type === 'class' ? await pickLanguages(['java'], 'Lenguajes del diagrama de clases (para crear sus clases)') : undefined;
      if (type === 'class' && !languages) return;
      const file = fileName(name, type);
      const uri = vscode.Uri.joinPath(folder, file);
      if (await exists(uri)) { void vscode.window.showErrorMessage(`Ya existe ${file}.`); return; }
      await vscode.workspace.fs.writeFile(uri, Buffer.from(template(type, file.toLowerCase().endsWith('.tadiagram'), languages), 'utf8'));
      await vscode.commands.executeCommand('vscode.openWith', uri, DiagramEditorProvider.viewType);
}

/** En `*.<tipo>.tad` el tipo ya va en el nombre; solo `*.tadiagram` lo lleva dentro. */
function template(type: string, withType: boolean, languages?: string[]): string {
      const project = PROJECT_TYPES.find(item => item.id === type);
      const file: Record<string, unknown> = withType ? { type } : {};
      if (languages) file['languages'] = languages;
      file['code'] = project?.defaultCode ?? '';
      if (project?.defaultStyles) {
            try { file['styles'] = JSON.parse(project.defaultStyles); } catch { /* sin estilos: el lienzo los calcula */ }
      }
      return `${JSON.stringify(file, null, 2)}\n`;
}

/** `tienda` → `tienda.use-case.tad`; si el nombre ya termina en `.tad` o `.tadiagram` se respeta. */
const fileName = (value: string, type: string): string => {
      const name = value.trim();
      return !name ? '' : /\.(tad|tadiagram)$/i.test(name) ? name : `${name}.${type}${DIAGRAM_EXTENSION}`;
};

async function exists(uri: vscode.Uri): Promise<boolean> {
      try { await vscode.workspace.fs.stat(uri); return true; } catch { return false; }
}

/**
 * Carpeta del clic derecho; si fue sobre un archivo (o un elemento de un diagrama), su carpeta; sin clic, la
 * primera carpeta abierta. Lo que está dentro de `.tad` cuenta por su carpeta real: "Nuevo diagrama" sobre un
 * diagrama del proyecto crea el independiente junto a los archivos reales, y el de proyecto vuelve a `.tad`.
 */
/** Si es "Nodos" o algo suyo (ahí no se crea nada). */
function inUseCases(uri?: vscode.Uri): boolean {
      return !!uri && /\/\.tad\/\.nodos(?:\/|$)/.test(uri.path);
}

async function targetFolder(clicked?: vscode.Uri): Promise<vscode.Uri | undefined> {
      if (!clicked) return vscode.workspace.workspaceFolders?.[0]?.uri;
      const target = clicked.with({ fragment: '' });
      // "Nodos" no es una carpeta: ahí no vive nada.
      if (inUseCases(target)) {
            void vscode.window.showInformationMessage('En "Nodos" no se crea nada: crea el diagrama en una carpeta del proyecto o en la fuente de verdad del caso de uso.');
            return undefined;
      }
      let folder: vscode.Uri;
      try {
            const stat = await vscode.workspace.fs.stat(target);
            folder = stat.type & vscode.FileType.Directory ? target : target.with({ path: path.posix.dirname(target.path) });
      } catch {
            return vscode.workspace.workspaceFolders?.[0]?.uri;
      }
      return insideTad(folder) ? realOf(folder) : folder;
}
