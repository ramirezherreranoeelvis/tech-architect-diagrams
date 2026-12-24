import * as vscode from 'vscode';
import { registerDiagramInstances } from './diagram-instances';
import { DiagramEditorProvider, STYLES_VIEW } from './diagram-editor';
import { registerNewDiagramCommands } from './new-diagram';
import { registerClassDiagrams } from './class-diagrams';
import { registerDeleteDiagram } from './delete-diagram';
import { registerClassNodes } from './class-nodes';
import { ProjectsView, revealInProjects, selectedInProjects } from './projects-view';
import { StylesDocuments } from './styles-document';

/** Registra el editor de diagramas para los archivos *.tadiagram y los comandos para cambiar entre diagrama y texto. */
import { registerMethodLinkSync } from './method-links';
import { registerClassFileIndex } from './member-sync';
import { registerTypeSync } from './type-links';
import { registerClassFileSync } from './class-file-sync';
import { registerCaseFolders } from './case-folder';
import { registerLinkFollow } from './link-follow';
import { registerUseCaseLinks } from './use-case-links';
import { registerSequenceFromMethod } from './sequence-from-method';
import { openDiagramAt } from './diagram-editor';

export function activate(context: vscode.ExtensionContext): void {
      context.subscriptions.push(
            // El primero: al mover algo, los demás ya preguntan por lo que hay ahora.
            registerCaseFolders(),
            DiagramEditorProvider.register(context),
            ...registerNewDiagramCommands(),
            registerClassDiagrams(),
            registerDeleteDiagram(),
            // Mensajes vinculados a un método: siguen al .java al guardarlo (también si se renombra).
            registerMethodLinkSync(),
            registerClassFileIndex(),
            registerTypeSync(),
            registerClassFileSync(),
            registerLinkFollow(),
            registerUseCaseLinks(),
            // Clic derecho en un método del código → "Crear secuencia desde este método".
            registerSequenceFromMethod(openDiagramAt),
            registerDiagramInstances(),
            // Clases, componentes y participantes separados de su diagrama como nodos del proyecto.
            registerClassNodes({ selected: selectedInProjects, open: openDiagramAt, reveal: uri => revealInProjects(uri, { focus: false }) }),
            // Menú contextual de Proyectos: lo mismo que en el explorador de VS Code.
            vscode.commands.registerCommand('techArchitect.projects.revealInExplorer', (uri?: vscode.Uri) => uri && vscode.commands.executeCommand('revealInExplorer', uri)),
            vscode.commands.registerCommand('techArchitect.projects.revealInOS', (uri?: vscode.Uri) => uri && vscode.commands.executeCommand('revealFileInOS', uri)),
            // Como "Abrir en terminal integrado" del explorador: en la carpeta, o en la carpeta del archivo.
            vscode.commands.registerCommand('techArchitect.projects.openInTerminal', (uri?: vscode.Uri) => uri && vscode.commands.executeCommand('openInIntegratedTerminal', uri)),
            vscode.commands.registerCommand('techArchitect.projects.copyPath', (uri?: vscode.Uri) => uri && vscode.env.clipboard.writeText(uri.fsPath)),
            vscode.commands.registerCommand('techArchitect.projects.copyRelativePath', (uri?: vscode.Uri) => uri && vscode.env.clipboard.writeText(vscode.workspace.asRelativePath(uri, false))),
            vscode.commands.registerCommand('techArchitect.diagram.showSource', (uri?: vscode.Uri) => {
                  const target = uri ?? activeTabUri();
                  if (target) return vscode.commands.executeCommand('vscode.openWith', target, 'default');
            }),
            // `<vista>.focus` lo crea VS Code para cada vista: abre la barra lateral secundaria con el panel.
            vscode.commands.registerCommand('techArchitect.diagram.showStyles', () => vscode.commands.executeCommand(`${STYLES_VIEW}.focus`)),
            // Contenedor de la barra de actividades (Proyectos y Vistas).
            vscode.commands.registerCommand('techArchitect.diagram.showTools', () => vscode.commands.executeCommand(`${ProjectsView.id}.focus`)),
            vscode.commands.registerCommand('techArchitect.diagram.showDiagram', (uri?: vscode.Uri) => {
                  const target = uri ?? vscode.window.activeTextEditor?.document.uri;
                  if (target?.scheme === StylesDocuments.scheme) return StylesDocuments.reopen(target, DiagramEditorProvider.viewType);
                  if (target) return vscode.commands.executeCommand('vscode.openWith', target, DiagramEditorProvider.viewType);
            }),
            // Pestaña de estilos (JSON): su propio "Reabrir con", porque VS Code no le pone el selector del .tad.
            vscode.commands.registerCommand('techArchitect.styles.reopenWith', async (uri?: vscode.Uri) => {
                  const target = uri ?? vscode.window.activeTextEditor?.document.uri;
                  if (target?.scheme !== StylesDocuments.scheme) return;
                  const picked = await vscode.window.showQuickPick([
                        { label: 'Diagrama de TechArchitect', viewType: DiagramEditorProvider.viewType },
                        { label: 'Código del diagrama', viewType: DiagramEditorProvider.codeViewType },
                        { label: 'Estilos del diagrama (JSON)', description: 'actual', viewType: '' },
                        { label: 'Editor de texto', description: 'el .tad completo', viewType: 'default' },
                  ], { title: 'Reabrir con' });
                  if (picked?.viewType) await StylesDocuments.reopen(target, picked.viewType);
            }),
      );
      ProjectsView.register(context);
      StylesDocuments.register(context);
}

export function deactivate(): void {
      // Sin recursos propios: todo se libera con context.subscriptions.
}

function activeTabUri(): vscode.Uri | undefined {
      const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
      return input instanceof vscode.TabInputCustom || input instanceof vscode.TabInputText ? input.uri : undefined;
}
