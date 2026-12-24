import * as vscode from 'vscode';
import { languageOfFile } from './code-types';
import { hasStoredClassFile, linkOf, mayHaveClassFile, nodeElementOf, nodeRole, onDidChangeNodes, separateElements, setTreeElements } from './class-nodes';
import { isParticipantType } from './class-node-code';
import { diagramRole, freeName as freeDiagramName, instancesOf, makeSource, onDidChangeInstances, pasteInstances, sourceOf } from './diagram-instances';
import { trashDiagram } from './delete-diagram';
import { openUseCaseSource } from './use-case-source';
import { type ContentEntry, linkedDiagram, linksIn, ownedFolder, ownedIn, ownsLink, placeInCase, plainFolder, editContents, entryOf, entryUri, isFolderItem, itemsAt, linkPath, moved, readContents, registerUseCaseContents, renamedFolder, withFolder, withLink, without } from './use-case-contents';
import { GENERAL_KINDS, NODES_GROUP, SOURCE_NODE_KEYWORDS, generalFolderKind, useCaseOfLine, useCaseRelations, generalUseCaseId, generalUseCases, isGeneralUseCase, isNodesGroup, isSourceNode, isUseCasesFolder, nodesGroup, promoteUseCase, useCasesOfItem, type UseCase } from './use-cases';
import { diagramsWith, linkToGeneral, useCaseIdsInDiagrams } from './use-case-links';
import * as path from 'path';
import { log } from './diagram-editor';
import { NEW_DIAGRAMS, typeFromFileName } from './diagram-types';
import { SOURCE_FILE, configOf, findSourceConfigs, sourceTemplate, type SourceConfig } from './source-config';
import { PROJECT_FOLDER, childDiagramsFolder, childFolderOwner, isProjectDiagram, diagramElements, insideTad, isNodeFile, mirrorOf, projectOf, readCode, readManifest, realOf, type DiagramElement, type TadProject } from './tad-project';

/**
 * "Proyectos" en la barra izquierda (contenedor TechArchitect): un explorador como el de VS Code que solo
 * muestra los diagramas (.tad) y las carpetas que llevan a ellos. Con clic derecho se eligen otros tipos
 * de archivo para ver también (p. ej. .java) o que se vean todas las carpetas. La carpeta del espacio de
 * trabajo se ve siempre como nodo: su menú contextual hace de clic en el vacío del explorador.
 *
 * Proyectos diagrama (una carpeta `.tad`, ver tad-project.ts): `.tad` no se ve. Sus diagramas y nodos sueltos
 * aparecen sobre la carpeta real a la que corresponden, como en el editor web: cada diagrama con sus
 * elementos, y cada elemento (o nodo suelto) con sus atributos y métodos. La carpeta del proyecto lleva su
 * nombre al lado.
 *
 * Diagramas independientes: un `techarchitect.properties` (ver source-config.ts) dice qué código se lee
 * en su carpeta; esos archivos se ven aquí junto a los diagramas para poder arrastrarlos.
 *
 * Los elementos del árbol son Uri: las de archivos y carpetas, iguales que en el explorador (los comandos
 * del menú contextual las reciben igual); los diagramas y nodos del proyecto, con su ruta real dentro de
 * `.tad`. Un elemento de un diagrama es la Uri del diagrama con `#element:<n>`, y una parte, con
 * `#part:<n>:<m>`.
 */
/** Si se ve "Nodos" en Proyectos (estado global y clave de contexto del menú ⋯). */
const NODES_KEY = 'techArchitect.projects.showNodes';

export class ProjectsView implements vscode.TreeDataProvider<vscode.Uri>, vscode.TreeDragAndDropController<vscode.Uri> {
      static readonly id = 'techArchitect.projects';
      static readonly filterCommand = 'techArchitect.projects.filter';
      static readonly refreshCommand = 'techArchitect.projects.refresh';
      static readonly sourcesCommand = 'techArchitect.projects.configureSources';
      /** Menú ⋯ de Proyectos: mostrar u ocultar "Nodos" (oculto por defecto). */
      static readonly showNodesCommand = 'techArchitect.projects.showNodes';
      static readonly hideNodesCommand = 'techArchitect.projects.hideNodes';

      readonly dragMimeTypes = ['text/uri-list'];
      /** Soltar en "Casos de uso" casos de uso (o sistemas) arrastrados desde el propio árbol: suben a generales. */
      readonly dropMimeTypes = ['application/vnd.code.tree.techarchitect.projects', 'text/uri-list'];

      private readonly changed = new vscode.EventEmitter<vscode.Uri | undefined | void>();
      readonly onDidChangeTreeData = this.changed.event;
      /** Carpetas con algún archivo visible dentro (a cualquier profundidad), por Uri. */
      private visibleFolders?: Promise<Set<string>>;
      private readonly kinds = new Map<string, vscode.FileType>();
      /** Configuraciones de lectura de código (búsqueda en curso) y las ya leídas, para `shows`. */
      private configsFound?: Promise<SourceConfig[]>;
      private configs: SourceConfig[] = [];
      /** Lo que se muestra de un proyecto o de un diagrama del proyecto (getTreeItem no puede esperar). */
      private readonly projectNames = new Map<string, string>();
      private readonly elements = new Map<string, DiagramElement[]>();
      /** Proyecto de cada carpeta ya listada (el `.tad` más cercano), por Uri. */
      private readonly projects = new Map<string, Promise<TadProject | undefined>>();
      private pending?: ReturnType<typeof setTimeout>;

      constructor(private readonly state: vscode.Memento, private readonly extensionUri: vscode.Uri) {}

      /** Si se ve "Nodos" en cada proyecto (lo elige el usuario en el menú ⋯; por defecto no). */
      private showNodes(): boolean {
            return this.state.get<boolean>(NODES_KEY, false);
      }

      async setShowNodes(show: boolean): Promise<void> {
            await this.state.update(NODES_KEY, show);
            await vscode.commands.executeCommand('setContext', NODES_KEY, show);
            this.refresh();
      }

      /**
       * Un caso de uso, de negocio, actor o actor de negocio que el usuario tiene en una carpeta suya del proyecto: la
       * fuente de verdad, a la que se vinculan diagramas (se despliega como carpeta). Los de "Nodos" no lo son.
       */
      private sourceNode(uri: vscode.Uri): boolean {
            return !uri.fragment && isNodeFile(uri) && insideTad(uri) && !isGeneralUseCase(uri)
                  && SOURCE_NODE_KEYWORDS.has(this.elements.get(uri.toString())?.[0]?.keyword ?? '');
      }

      /** El id del caso de un nodo fuente de verdad (el de su elemento). */
      private sourceNodeId(uri: vscode.Uri): string {
            return this.elements.get(uri.toString())?.[0]?.id ?? path.posix.basename(uri.path).replace(/\.uml\.tad$/i, '');
      }

      /** El id del elemento de un diagrama que muestra el árbol (`#element:n`). */
      elementId(uri: vscode.Uri): string | undefined {
            const [kind, index] = uri.fragment.split(':');
            return kind === 'element' ? this.elements.get(uri.with({ fragment: '' }).toString())?.[Number(index)]?.id : undefined;
      }

      /** Nodos con el archivo de su clase guardado (getTreeItem no puede esperar). */
      private readonly classFileNodes = new Set<string>();

      /** Menú y etiqueta de un nodo suelto de clase, componente… (ver class-nodes.ts). */
      private markNode(item: vscode.TreeItem, uri: vscode.Uri, element?: DiagramElement): void {
            const role = nodeRole(uri);
            const isClass = !!element && !/^(?:component|actor|usecase)/i.test(element.keyword);
            const stored = this.classFileNodes.has(uri.toString());
            item.contextValue = ['diagram uml-node', role ? 'node-used' : '', isClass ? stored ? 'class-node class-linked has-class' : `class-node class-free${mayHaveClassFile(element.id) ? ' has-class' : ''}` : ''].filter(Boolean).join(' ');
            if (!role) return;
            item.description = `${item.description} · ${role === 'source' ? 'fuente de verdad' : 'instancia'}`;
            item.tooltip = `${item.tooltip}\n${role === 'source' ? 'Fuente de verdad: lo que cambies aquí o en sus diagramas se copia en todos.' : 'La fuente de verdad es un elemento de secuencia o comunicación.'}`;
      }

      /** Menú y etiqueta de un elemento de un diagrama que es, o puede ser, un nodo del proyecto. */
      private markElement(item: vscode.TreeItem, diagram: vscode.Uri, id: string): void {
            const element = nodeElementOf(diagram, id);
            if (!element) return;
            const link = linkOf(diagram, id);
            item.contextValue = ['element', link ? 'node-linked' : 'node-free', link && isParticipantType(element.type) ? 'can-swap' : '', element.family === 'class' && mayHaveClassFile(element.name) ? 'has-class' : ''].filter(Boolean).join(' ');
            if (!link) return;
            item.description = `${item.description} · ${link.source ? 'fuente de verdad' : 'instancia'}`;
            item.tooltip = link.source ? `Fuente de verdad del nodo ${vscode.workspace.asRelativePath(realOf(link.node))}.` : `Instancia del nodo ${vscode.workspace.asRelativePath(realOf(link.node))}.`;
      }

      /** Ícono del explorador web (media/tree): `project`, `diagram`, `element-<figura>`, `node-<figura>`, `part-<tipo>`. */
      /** Fuente de verdad (ícono verde) o instancia (ícono ámbar) de un diagrama copiado con Ctrl+C / Ctrl+V. */
      private markRole(item: vscode.TreeItem, uri: vscode.Uri): void {
            const role = diagramRole(uri);
            if (!role) return;
            item.iconPath = this.icon(role === 'source' ? 'diagram-source' : 'diagram-instance');
            item.contextValue = `${item.contextValue ?? ''} diagram-${role}`;
            const tag = role === 'source' ? 'fuente de verdad' : 'instancia';
            item.description = item.description ? `${item.description} · ${tag}` : tag;
            const source = sourceOf(uri);
            item.tooltip = role === 'source'
                  ? `${item.tooltip ?? ''}\nFuente de verdad de ${instancesOf(uri).length} instancia(s): lo que cambies aquí o en ellas se copia en todas.`
                  : `${item.tooltip ?? ''}\nInstancia de ${source ? vscode.workspace.asRelativePath(source) : '?'}: es un espejo de su fuente de verdad.`;
      }

      private icon(name: string): { light: vscode.Uri; dark: vscode.Uri } {
            const tree = vscode.Uri.joinPath(this.extensionUri, 'media', 'tree');
            return { light: vscode.Uri.joinPath(tree, `${name}-light.svg`), dark: vscode.Uri.joinPath(tree, `${name}-dark.svg`) };
      }

      static register(context: vscode.ExtensionContext): void {
            const view = new ProjectsView(context.globalState, context.extensionUri);
            const watcher = vscode.workspace.createFileSystemWatcher('**/*', false, true, false);
            // Cambios de contenido que cambian el árbol: la lectura de código, el nombre de un proyecto y el código de sus diagramas.
            const contents = [SOURCE_FILE, `${PROJECT_FOLDER}/**/*.tad`]
                  .map(pattern => vscode.workspace.createFileSystemWatcher(`**/${pattern}`, true, false, true));
            const tree = vscode.window.createTreeView(ProjectsView.id, { treeDataProvider: view, dragAndDropController: view, showCollapseAll: true, canSelectMany: true });
            void vscode.commands.executeCommand('setContext', NODES_KEY, view.showNodes());
            projects = { view, tree };
            setTreeElements(uri => view.elementId(uri));
            context.subscriptions.push(tree.onDidChangeVisibility(() => { otherPanel = false; }));
            context.subscriptions.push(
                  tree,
                  watcher,
                  ...contents,
                  ...contents.map(content => content.onDidChange(() => view.refreshSoon())),
                  watcher.onDidCreate(() => view.refreshSoon()),
                  watcher.onDidDelete(() => view.refreshSoon()),
                  vscode.workspace.onDidChangeWorkspaceFolders(() => view.refresh()),
                  vscode.commands.registerCommand(ProjectsView.refreshCommand, () => view.refresh()),
                  vscode.commands.registerCommand(ProjectsView.filterCommand, () => view.chooseFilter()),
                  vscode.commands.registerCommand(ProjectsView.sourcesCommand, (uri?: vscode.Uri) => view.configureSources(uri)),
                  vscode.commands.registerCommand(ProjectsView.showNodesCommand, () => view.setShowNodes(true)),
                  vscode.commands.registerCommand(ProjectsView.hideNodesCommand, () => view.setShowNodes(false)),
                  registerUseCaseContents(() => view.refresh()),
                  onDidChangeInstances(() => view.refreshSoon()),
                  onDidChangeNodes(() => view.refreshSoon()),
                  // Ctrl+C / Ctrl+X / Ctrl+V, como en el explorador: copiar un diagrama pega una instancia suya (que queda
                  // como fuente de verdad); los demás archivos y carpetas se copian tal cual; cortar los mueve.
                  vscode.commands.registerCommand('techArchitect.projects.copy', (uri?: vscode.Uri, uris?: vscode.Uri[]) => clip(uri, uris, false)),
                  vscode.commands.registerCommand('techArchitect.projects.cut', (uri?: vscode.Uri, uris?: vscode.Uri[]) => clip(uri, uris, true)),
                  vscode.commands.registerCommand('techArchitect.projects.paste', async (uri?: vscode.Uri) => {
                        const target = uri ?? selectedInProjects()[0];
                        if (!target || !clipboard.uris.length) return;
                        // En un caso de uso o actor fuente de verdad: copiado, entra una instancia; cortado, pasa a vivir en él.
                        const host = view.useCaseHost(target);
                        const inCase = host ? clipboard.uris.filter(item => /\.(tad|tadiagram)$/i.test(item.path) && !isNodeFile(item)) : [];
                        if (host && inCase.length) {
                              if (clipboard.cut) {
                                    await view.moveToCase(host, inCase);
                                    clipboard = { uris: [], cut: false };
                                    void vscode.commands.executeCommand('setContext', 'techArchitect.projects.canPaste', false);
                              } else await view.addInstances(host, inCase);
                              return;
                        }
                        if (/^uc|ucn:|ucd:|ucr:/.test(target.fragment) || isNodesGroup(target) || isUseCasesFolder(target) || isGeneralUseCase(target)) {
                              void vscode.window.showInformationMessage('Se pega en una carpeta del proyecto, no en "Nodos".');
                              return;
                        }
                        const folder = await isFolder(target) ? target : vscode.Uri.joinPath(target, '..');
                        // Sobre un diagrama del proyecto, los diagramas van dentro de él (su carpeta `X.<tipo>.diagrams`).
                        const inside = isProjectDiagram(target) ? childDiagramsFolder(target) : undefined;
                        const pasted: vscode.Uri[] = [];
                        if (clipboard.cut) {
                              const edit = new vscode.WorkspaceEdit();
                              if (inside) await vscode.workspace.fs.createDirectory(inside);
                              for (const item of clipboard.uris) {
                                    // (No dentro de sí mismo ni de uno de sus propios diagramas de dentro.)
                                    const own = childDiagramsFolder(item).path;
                                    const into = inside && /\.(tad|tadiagram)$/i.test(item.path) && item.toString() !== target.with({ fragment: '' }).toString()
                                          && inside.path !== own && !inside.path.startsWith(`${own}/`) ? inside : folder;
                                    const to = vscode.Uri.joinPath(into, path.posix.basename(item.path));
                                    if (to.toString() === item.toString()) continue;
                                    edit.renameFile(item, to, { overwrite: false, ignoreIfExists: false });
                                    pasted.push(to);
                              }
                              await vscode.workspace.applyEdit(edit);
                              clipboard = { uris: [], cut: false };
                              void vscode.commands.executeCommand('setContext', 'techArchitect.projects.canPaste', false);
                        } else {
                              const diagrams = clipboard.uris.filter(item => /\.(tad|tadiagram)$/i.test(item.path));
                              if (diagrams.length) pasted.push(...await pasteInstances(diagrams, target));
                              for (const item of clipboard.uris.filter(item => !diagrams.includes(item))) {
                                    const to = await freeName(folder, path.posix.basename(item.path));
                                    await vscode.workspace.fs.copy(item, to, { overwrite: false });
                                    pasted.push(to);
                              }
                        }
                        view.refresh();
                        if (pasted[0]) await revealInProjects(pasted[0], { focus: true });
                  }),
                  // Como en el explorador: nueva carpeta, cambiar nombre (F2), buscar en la carpeta y agregar al chat.
                  vscode.commands.registerCommand('techArchitect.projects.newFolder', async (uri?: vscode.Uri) => {
                        const target = uri ?? selectedInProjects()[0];
                        if (!target) return;
                        const parent = await isFolder(target) ? target : vscode.Uri.joinPath(target, '..');
                        const name = await vscode.window.showInputBox({
                              title: 'Nueva carpeta', prompt: `En ${vscode.workspace.asRelativePath(parent)}`,
                              validateInput: async value => !value.trim() ? 'Escribe un nombre.' : /[\\:*?"<>|]/.test(value) ? 'El nombre no puede tener \\ : * ? " < > |'
                                    : await pathExists(vscode.Uri.joinPath(parent, value.trim())) ? `Ya existe ${value.trim()}.` : undefined,
                        });
                        if (!name) return;
                        const created = vscode.Uri.joinPath(parent, name.trim());
                        await vscode.workspace.fs.createDirectory(created);
                        view.refresh();
                        await revealInProjects(created, { focus: true });
                  }),
                  vscode.commands.registerCommand('techArchitect.projects.rename', async (uri?: vscode.Uri) => {
                        const target = (uri ?? selectedInProjects()[0])?.with({ fragment: '' });
                        if (!target) return;
                        const old = path.posix.basename(target.path);
                        const dot = old.indexOf('.', 1);
                        const folderTarget = await isFolder(target);
                        const name = await vscode.window.showInputBox({
                              title: 'Cambiar nombre', value: old, valueSelection: [0, dot > 0 && !folderTarget ? dot : old.length],
                              validateInput: async value => !value.trim() ? 'Escribe un nombre.' : /[\\/:*?"<>|]/.test(value) ? 'El nombre no puede tener \\ / : * ? " < > |'
                                    : value.trim() !== old && await pathExists(vscode.Uri.joinPath(target, '..', value.trim())) ? `Ya existe ${value.trim()}.` : undefined,
                        });
                        if (!name || name.trim() === old) return;
                        // Como el explorador: con WorkspaceEdit, así se renombra también la clase en el código y los diagramas.
                        const edit = new vscode.WorkspaceEdit();
                        const to = vscode.Uri.joinPath(target, '..', name.trim());
                        edit.renameFile(target, to);
                        await vscode.workspace.applyEdit(edit);
                        view.refresh();
                        await revealInProjects(to, { focus: true });
                  }),
                  vscode.commands.registerCommand('techArchitect.projects.findInFolder', async (uri?: vscode.Uri) => {
                        const target = uri ?? selectedInProjects()[0];
                        if (!target) return;
                        await vscode.commands.executeCommand('workbench.action.findInFiles', { filesToInclude: vscode.workspace.asRelativePath(target.with({ fragment: '' }), true), triggerSearch: false });
                  }),
                  vscode.commands.registerCommand('techArchitect.projects.addFileToChat', (uri?: vscode.Uri) => {
                        const target = uri ?? selectedInProjects()[0];
                        return target && vscode.commands.executeCommand('workbench.action.chat.attachFile', target.with({ fragment: '' }));
                  }),
                  vscode.commands.registerCommand('techArchitect.projects.addFolderToChat', (uri?: vscode.Uri) => {
                        const target = uri ?? selectedInProjects()[0];
                        return target && vscode.commands.executeCommand('workbench.action.chat.attachFolder', target.with({ fragment: '' }));
                  }),
                  // Una instancia: abre su fuente de verdad (y la muestra en Proyectos).
                  vscode.commands.registerCommand('techArchitect.diagram.openSource', async (uri?: vscode.Uri) => {
                        const target = uri ?? selectedInProjects()[0];
                        const entry = target && entryOf(target);
                        const file = entry?.diagram ? await linkedDiagram(entry.node, entry.diagram) : target?.with({ fragment: '' });
                        // (Un vínculo directo de un caso ya apunta a la fuente de verdad.)
                        const source = file && (sourceOf(file) ?? (entry ? file : undefined));
                        if (!source) return;
                        await vscode.commands.executeCommand('vscode.openWith', source, 'techArchitect.diagram');
                        await revealInProjects(source, { focus: false });
                  }),
                  vscode.commands.registerCommand('techArchitect.diagram.makeSource', async (uri?: vscode.Uri) => {
                        const target = uri ?? selectedInProjects()[0];
                        const entry = target && entryOf(target);
                        if (entry?.diagram) { await view.makeEntrySource({ ...entry, diagram: entry.diagram }); return; }
                        if (target) { await makeSource(target.with({ fragment: '' })); view.refresh(); }
                  }),
                  // Un nodo de "Nodos" es solo una instancia: lleva a su fuente de verdad (o ofrece crearla).
                  vscode.commands.registerCommand('techArchitect.useCases.openSource', async (uri?: vscode.Uri) => {
                        const target = uri ?? selectedInProjects()[0];
                        const useCase = target && (await useCasesOfItem(target).catch(() => []))[0];
                        if (target && useCase) await openUseCaseSource(useCase, target);
                  }),
                  // Clic en un caso de uso general: se ve solo el caso, y de paso se abre su carpeta.
                  vscode.commands.registerCommand('techArchitect.useCases.open', async (uri: vscode.Uri) => {
                        await vscode.commands.executeCommand('vscode.openWith', uri, 'techArchitect.diagram', OPEN_KEEPING_FOCUS);
                        await tree.reveal(uri, { expand: true, select: true, focus: false }).then(undefined, () => undefined);
                  }),
                  vscode.commands.registerCommand('techArchitect.useCases.newFolder', (uri?: vscode.Uri) => uri && view.newUseCaseFolder(uri)),
                  vscode.commands.registerCommand('techArchitect.useCases.renameFolder', (uri?: vscode.Uri) => uri && view.renameUseCaseFolder(uri)),
                  vscode.commands.registerCommand('techArchitect.useCases.remove', (uri?: vscode.Uri, uris?: vscode.Uri[]) => view.removeUseCaseEntries(uris?.length ? uris : uri ? [uri] : [])),
            );
      }

      /** Dónde está una entrada de un caso de uso general: el caso y la carpeta (vacía: su raíz); un vínculo, en la suya. */
      private useCaseHost(uri: vscode.Uri): { node: vscode.Uri; folders: string[] } | undefined {
            if (this.sourceNode(uri)) return { node: uri, folders: [] };
            if (/^uc[ndr]:/.test(uri.fragment)) return { node: uri.with({ fragment: '' }), folders: [] };
            const entry = entryOf(uri);
            return entry && { node: entry.node, folders: entry.folders };
      }

      /** Diagramas vinculados que ya no están (se muestran avisando). */
      private readonly missingLinks = new Set<string>();
      /** Vínculos a diagramas que viven en su caso de uso (se crearon ahí). */
      private readonly ownedLinks = new Set<string>();
      /** Casos de uso y actores fuente de verdad con contenido (diagramas vinculados, carpetas): se ven como carpeta. Sin él, solo el caso. */
      private readonly useCaseFolderMode = new Set<string>();
      /** Casos de uso y actores fuente de verdad que no están en ningún diagrama (sin contenido): no se despliegan. */
      private readonly useCaseUnused = new Set<string>();
      /** Las relaciones mostradas (`ucr:`): su texto y el diagrama donde están. */
      private readonly relationItems = new Map<string, { label: string; description: string; diagram?: vscode.Uri }>();

      /** Lo que se ve al desplegar un caso: los diagramas de casos de uso que lo tienen y sus relaciones en ellos. */
      private async useCaseUsage(node: vscode.Uri): Promise<vscode.Uri[]> {
            const id = generalUseCaseId(node) ?? this.sourceNodeId(node);
            const found: vscode.Uri[] = [];
            const project = await projectOf(node);
            if (project) this.useCaseProjects.set(node.toString(), project.root);
            const relations: vscode.Uri[] = [];
            const diagrams = await diagramsWith(id, node).catch(error => { log.warn(`Casos de uso: no se pudo buscar dónde está ${id}: ${error}`); return []; });
            for (const diagram of diagrams) {
                  const relative = await linkPath(node, diagram.uri) ?? vscode.workspace.asRelativePath(diagram.uri, false);
                  found.push(node.with({ fragment: `ucd:${relative}` }));
                  const code = (await readCode(diagram.uri)).code;
                  useCaseRelations(code, id).forEach((relation, index) => {
                        const uri = node.with({ fragment: `ucr:${relative}|${index}` });
                        const name = path.posix.basename(relative).replace(/\.use-case\.tad$/i, '');
                        this.relationItems.set(uri.toString(), {
                              label: `${relation.kind} ${relation.outgoing ? '→' : '←'} ${relation.other}`,
                              description: diagrams.length > 1 ? `en ${name}` : '',
                              diagram: diagram.uri,
                        });
                        relations.push(uri);
                  });
            }
            log.info(`Casos de uso: ${id} está en ${diagrams.length} diagrama(s), ${relations.length} relación(es)`);
            return [...found, ...relations];
      }

      async newUseCaseFolder(uri: vscode.Uri): Promise<void> {
            const host = this.useCaseHost(uri);
            if (!host) return;
            const existing = itemsAt(await readContents(host.node), host.folders) ?? [];
            const name = await vscode.window.showInputBox({
                  title: 'Nueva carpeta en el caso de uso', prompt: 'Una carpeta solo para ordenar (no existe en el disco)', placeHolder: 'Secuencias',
                  validateInput: value => !value.trim() ? 'Escribe un nombre.' : existing.some(item => isFolderItem(item) && item.folder === value.trim()) ? 'Ya hay una carpeta con ese nombre aquí.' : undefined,
            });
            if (!name?.trim()) return;
            await editContents(host.node, contents => withFolder(contents, host.folders, name.trim()));
            this.refresh();
      }

      async renameUseCaseFolder(uri: vscode.Uri): Promise<void> {
            const entry = entryOf(uri);
            if (!entry || entry.diagram !== undefined || !entry.folders.length) return;
            const current = entry.folders.at(-1)!;
            const siblings = itemsAt(await readContents(entry.node), entry.folders.slice(0, -1)) ?? [];
            const name = await vscode.window.showInputBox({
                  title: 'Renombrar carpeta', value: current,
                  validateInput: value => !value.trim() ? 'Escribe un nombre.' : value.trim() !== current && siblings.some(item => isFolderItem(item) && item.folder === value.trim()) ? 'Ya hay una carpeta con ese nombre aquí.' : undefined,
            });
            if (!name?.trim() || name.trim() === current) return;
            await editContents(entry.node, contents => renamedFolder(contents, entry, name.trim()));
            this.refresh();
      }

      /** Quita carpetas y vínculos de un caso de uso (los diagramas no se tocan). */
      async removeUseCaseEntries(uris: readonly vscode.Uri[]): Promise<void> {
            const entries = uris.map(entryOf).filter((entry): entry is ContentEntry => !!entry);
            if (!entries.length) return;
            // Los diagramas que viven en el caso (creados ahí) no quedan sueltos: se eliminan (a la papelera), avisando.
            const owned: vscode.Uri[] = [];
            // Una instancia se quita sin más pérdida: su fuente de verdad sigue en su sitio.
            for (const entry of entries) {
                  const project = await projectOf(entry.node);
                  for (const link of await ownedIn(entry.node, await readContents(entry.node), entry)) if (project) owned.push(vscode.Uri.joinPath(project.root, ...link.split('/')));
            }
            if (owned.length) {
                  const remove = 'Quitar y eliminar';
                  const answer = await vscode.window.showWarningMessage(owned.length === 1 ? `¿Eliminar ${path.posix.basename(owned[0].path)}?` : `¿Eliminar ${owned.length} diagramas?`, {
                        modal: true, detail: `${owned.map(uri => `${path.posix.basename(uri.path)}${diagramRole(uri) === 'instance' ? ' (instancia: su fuente de verdad se conserva)' : ''}`).join('\n')}\n\nEstán en el caso de uso: se moverán a la papelera.`,
                  }, remove);
                  if (answer !== remove) return;
                  // (Si era la fuente de verdad de otros, su primera instancia pasa a serlo.)
                  for (const uri of owned) await trashDiagram(uri).catch(error => log.warn(`Casos de uso: no se pudo quitar ${uri.fsPath}: ${error}`));
            }
            const folders = entries.filter(entry => entry.diagram === undefined);
            if (folders.length && !owned.length) {
                  const remove = 'Quitar';
                  const answer = await vscode.window.showWarningMessage(folders.length === 1 ? `¿Quitar la carpeta ${folders[0].folders.at(-1)}?` : `¿Quitar ${folders.length} carpetas?`,
                        { modal: true, detail: 'Se quitan del caso de uso con sus vínculos. Los diagramas no se tocan.' }, remove);
                  if (answer !== remove) return;
            }
            for (const entry of entries) await editContents(entry.node, contents => without(contents, entry));
            this.refresh();
      }

      /**
       * En la carpeta de un caso general: el propio caso (`ucn:`, la fuente de verdad) y los diagramas de casos de uso que
       * lo tienen (`ucd:<ruta>`, por su id). Estos no se agregan ni se quitan aquí: solo muestran el vínculo, al revés.
       */
      private useCaseSourceItem(uri: vscode.Uri): vscode.TreeItem {
            const node = uri.with({ fragment: '' });
            const project = this.useCaseProjects.get(node.toString());
            if (uri.fragment === 'ucn:') {
                  const element = this.elements.get(node.toString())?.[0];
                  const item = new vscode.TreeItem(element?.label ?? element?.id ?? path.posix.basename(node.path), vscode.TreeItemCollapsibleState.Collapsed);
                  item.id = uri.toString();
                  const general = GENERAL_KINDS.find(kind => kind.kind === element?.keyword);
                  item.description = `${general?.one ?? 'caso de uso'} · fuente de verdad`;
                  item.tooltip = 'La fuente de verdad: el caso de uso o actor de tu carpeta, con los diagramas que le vinculas.';
                  item.iconPath = this.icon(general?.icon ?? 'node-usecase');
                  item.contextValue = 'uc-node';
                  item.command = { command: 'vscode.openWith', title: 'Abrir', arguments: [node, 'techArchitect.diagram', OPEN_KEEPING_FOCUS] };
                  return item;
            }
            if (uri.fragment.startsWith('ucr:')) {
                  const relation = this.relationItems.get(uri.toString());
                  const item = new vscode.TreeItem(relation?.label ?? 'relación', vscode.TreeItemCollapsibleState.None);
                  item.id = uri.toString();
                  item.description = relation?.description;
                  item.tooltip = 'Relación del caso de uso en su diagrama de casos de uso.';
                  item.iconPath = new vscode.ThemeIcon(relation?.label.includes('←') ? 'arrow-left' : 'arrow-right');
                  item.contextValue = 'uc-relation';
                  if (relation?.diagram) item.command = { command: 'vscode.openWith', title: 'Abrir', arguments: [relation.diagram, 'techArchitect.diagram', OPEN_KEEPING_FOCUS] };
                  return item;
            }
            const relative = uri.fragment.slice('ucd:'.length);
            const file = path.posix.basename(relative);
            const item = new vscode.TreeItem(file.replace(/\.use-case\.tad$/i, ''), vscode.TreeItemCollapsibleState.None);
            item.id = uri.toString();
            item.description = 'Casos de uso · lo contiene';
            item.tooltip = `${relative}\nDiagrama de casos de uso que tiene este caso (vinculado por su id). Se muestra solo: para quitarlo, quítalo de ese diagrama.`;
            item.iconPath = this.icon('diagram');
            item.contextValue = 'uc-derived';
            if (project) item.command = { command: 'vscode.openWith', title: 'Abrir', arguments: [vscode.Uri.joinPath(project, ...relative.split('/')), 'techArchitect.diagram', OPEN_KEEPING_FOCUS] };
            return item;
      }

      /** Una carpeta ficticia o un diagrama vinculado de un caso de uso general. */
      private useCaseEntryItem(uri: vscode.Uri, entry: ContentEntry): vscode.TreeItem {
            if (entry.diagram === undefined) {
                  const item = new vscode.TreeItem(entry.folders.at(-1) ?? '?', vscode.TreeItemCollapsibleState.Collapsed);
                  item.id = uri.toString();
                  item.iconPath = new vscode.ThemeIcon('folder');
                  item.tooltip = 'Carpeta del caso de uso (solo para ordenar: no existe en el disco). Arrastra aquí un diagrama para añadir una instancia suya.';
                  item.contextValue = 'uc-folder';
                  return item;
            }
            const file = path.posix.basename(entry.diagram);
            const type = typeFromFileName(vscode.Uri.file(file));
            const item = new vscode.TreeItem(type ? file.slice(0, -(type.length + '..tad'.length)) : file.replace(/\.(tad|tadiagram)$/i, ''), vscode.TreeItemCollapsibleState.None);
            item.id = uri.toString();
            const missing = this.missingLinks.has(uri.toString());
            const owned = this.ownedLinks.has(uri.toString());
            const title = NEW_DIAGRAMS.find(diagram => diagram.type === type)?.title;
            const project = this.useCaseProjects.get(entry.node.toString());
            const target = project && vscode.Uri.joinPath(project, ...entry.diagram.split('/'));
            // Creado en el caso: la fuente de verdad. Arrastrado o pegado: una instancia (o un vínculo directo, de antes).
            const role = target && diagramRole(target);
            const instance = role === 'instance' || !owned;
            const source = target && (sourceOf(target) ?? target);
            item.description = missing ? 'no existe' : `${title ?? 'Diagrama'} · ${instance ? 'instancia' : 'fuente de verdad'}`;
            item.tooltip = missing ? `${entry.diagram} (ya no existe)`
                  : instance ? `${entry.diagram}\nInstancia de ${source ? vscode.workspace.asRelativePath(source) : '?'}: lo que cambies en cualquiera de los dos se copia en el otro. Con clic derecho puedes convertirla en la fuente de verdad.`
                        : `${entry.diagram}\nFuente de verdad: vive en este caso de uso.${target && instancesOf(target).length ? ` Tiene ${instancesOf(target).length} instancia(s).` : ''}`;
            item.iconPath = missing ? new vscode.ThemeIcon('warning') : this.icon(instance ? 'diagram-instance' : 'diagram-source');
            item.contextValue = missing ? 'uc-link' : `uc-link diagram-${instance ? 'instance' : 'source'}`;
            if (target && !missing) item.command = { command: 'vscode.openWith', title: 'Abrir', arguments: [target, 'techArchitect.diagram', OPEN_KEEPING_FOCUS] };
            return item;
      }

      /** Diagramas arrastrados o pegados en un caso de uso o actor: entra una instancia de cada uno; la fuente de verdad no se mueve. */
      async addInstances(host: { node: vscode.Uri; folders: string[] }, diagrams: readonly vscode.Uri[]): Promise<void> {
            const skipped: string[] = [], already: string[] = [];
            for (const diagram of diagrams) {
                  const name = path.posix.basename(diagram.path);
                  if (!await linkPath(host.node, diagram)) { skipped.push(name); continue; }
                  const wanted = (sourceOf(diagram) ?? diagram).toString().toLowerCase();
                  // Ya está en el caso: él mismo, o una instancia suya.
                  let inside = false;
                  for (const link of linksIn(await readContents(host.node))) {
                        const file = await linkedDiagram(host.node, link);
                        if (file && (sourceOf(file) ?? file).toString().toLowerCase() === wanted) inside = true;
                  }
                  if (inside) { already.push(name); continue; }
                  const [created] = await pasteInstances([diagram], host.node, ownedFolder(host.node));
                  const link = created && await linkPath(host.node, created);
                  if (link) await editContents(host.node, contents => withLink(contents, host.folders, link));
            }
            if (skipped.length) void vscode.window.showInformationMessage(`Solo entran diagramas del mismo proyecto que el caso de uso: ${skipped.join(', ')}.`);
            if (already.length) void vscode.window.showInformationMessage(`Ya está en el caso de uso: ${already.join(', ')}.`);
            this.refresh();
      }

      /** Diagramas cortados y pegados en un caso de uso o actor: se mueven a él, que pasa a ser su dueño. */
      async moveToCase(host: { node: vscode.Uri; folders: string[] }, diagrams: readonly vscode.Uri[]): Promise<void> {
            const folder = ownedFolder(host.node);
            await vscode.workspace.fs.createDirectory(folder);
            for (const diagram of diagrams) {
                  const to = await freeDiagramName(folder, path.posix.basename(diagram.path), true);
                  const link = await linkPath(host.node, to);
                  if (!link || !await linkPath(host.node, diagram)) { void vscode.window.showInformationMessage(`Solo entran diagramas del mismo proyecto que el caso de uso: ${path.posix.basename(diagram.path)}.`); continue; }
                  const edit = new vscode.WorkspaceEdit();
                  edit.renameFile(diagram, to);
                  if (await vscode.workspace.applyEdit(edit)) await editContents(host.node, contents => withLink(contents, host.folders, link));
            }
            this.refresh();
      }

      /** "Convertir en fuente de verdad" en un diagrama de un caso: el del caso pasa a serlo, y el otro queda como su instancia. */
      async makeEntrySource(entry: ContentEntry & { diagram: string }): Promise<void> {
            let file = await linkedDiagram(entry.node, entry.diagram);
            if (!file) return;
            // Un vínculo directo (de antes): primero, su instancia en el caso.
            if (!await ownsLink(entry.node, entry.diagram)) {
                  const [created] = await pasteInstances([file], entry.node, ownedFolder(entry.node));
                  const link = created && await linkPath(entry.node, created);
                  if (!link) return;
                  await editContents(entry.node, contents => withLink(without(contents, entry), entry.folders, link));
                  file = created;
            }
            await makeSource(file);
            this.refresh();
      }

      /** La carpeta del proyecto de cada caso general listado (getTreeItem no puede esperar). */
      private readonly useCaseProjects = new Map<string, vscode.Uri>();

      /** Lo que hay en un caso general o en una de sus carpetas. */
      private async useCaseChildren(node: vscode.Uri, folders: string[]): Promise<vscode.Uri[]> {
            const items = itemsAt(await readContents(node), folders) ?? [];
            const project = await projectOf(node);
            if (project) this.useCaseProjects.set(node.toString(), project.root);
            const children: vscode.Uri[] = [];
            for (const item of items) {
                  const uri = entryUri(isFolderItem(item) ? { node, folders: [...folders, item.folder] } : { node, folders, diagram: item.diagram });
                  if (!isFolderItem(item)) {
                        const target = project && vscode.Uri.joinPath(project.root, ...item.diagram.split('/'));
                        const exists = !!target && await vscode.workspace.fs.stat(target).then(() => true, () => false);
                        if (exists) this.missingLinks.delete(uri.toString()); else this.missingLinks.add(uri.toString());
                        if (await ownsLink(node, item.diagram)) this.ownedLinks.add(uri.toString()); else this.ownedLinks.delete(uri.toString());
                  }
                  children.push(uri);
            }
            return children;
      }

      getTreeItem(uri: vscode.Uri): vscode.TreeItem {
            if (/^uc[ndr]:/.test(uri.fragment)) return this.useCaseSourceItem(uri);
            const entry = entryOf(uri);
            if (entry) return this.useCaseEntryItem(uri, entry);
            if (uri.fragment) return this.elementItem(uri);
            // "Nodos" del proyecto (si el usuario lo muestra): actores y casos de uso, de negocio o no, como nodos.
            if (isNodesGroup(uri)) {
                  const item = new vscode.TreeItem('Nodos', vscode.TreeItemCollapsibleState.Collapsed);
                  item.id = `nodes:${uri.toString()}`;
                  item.description = 'actores y casos de uso';
                  item.tooltip = 'Los actores y casos de uso (de negocio o no) de los diagramas del proyecto, solo como nodos (instancias): no son fuente de verdad ni tienen diagramas vinculados. Para eso, crea el caso de uso o el actor en una carpeta tuya. Se oculta desde el menú ⋯ de Proyectos.';
                  item.iconPath = new vscode.ThemeIcon('symbol-namespace');
                  item.contextValue = 'general-nodes';
                  return item;
            }
            // Una carpeta de "Nodos" (casos de uso, de negocio, actores…): una abstracción (no se borra); dentro, sus nodos.
            const general = generalFolderKind(uri);
            if (general) {
                  const item = new vscode.TreeItem(general.title, vscode.TreeItemCollapsibleState.Collapsed);
                  item.id = `use-cases:${uri.toString()}`;
                  item.description = 'del proyecto';
                  item.tooltip = `${general.title} del proyecto: los de los diagramas de casos de uso y los que creas en tus carpetas llegan aquí solos, y de aquí se arrastran a los diagramas. Son nodos (instancias), no fuentes de verdad.`;
                  item.iconPath = this.icon(general.icon);
                  item.contextValue = 'use-cases';
                  return item;
            }
            const folder = this.kinds.get(uri.toString()) === vscode.FileType.Directory;
            const item = new vscode.TreeItem(uri, folder ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);
            const name = path.posix.basename(uri.path);
            item.tooltip = vscode.workspace.asRelativePath(uri, true);

            // Carpeta del espacio de trabajo: se ve siempre (abierta si es la única), para poder usar su menú
            // contextual (nuevo diagrama, proyecto diagrama…) como el clic en el vacío del explorador.
            const roots = vscode.workspace.workspaceFolders ?? [];
            if (roots.some(root => samePath(root.uri) === samePath(uri))) {
                  item.iconPath = new vscode.ThemeIcon('root-folder');
                  if (roots.length === 1) item.collapsibleState = vscode.TreeItemCollapsibleState.Expanded;
            }
            // Carpeta de un proyecto diagrama (tiene `.tad`): su nombre al lado.
            const project = folder ? this.projectNames.get(uri.toString()) : undefined;
            if (project !== undefined) {
                  item.description = `proyecto ${project}`;
                  item.iconPath = this.icon('project');
            }

            // Lo que vive en `.tad` se ve sobre su carpeta real: diagramas del proyecto y nodos sueltos.
            if (insideTad(uri) && !folder) {
                  item.tooltip = `${vscode.workspace.asRelativePath(realOf(uri), true)} (en ${PROJECT_FOLDER})`;
                  const elements = this.elements.get(uri.toString());
                  if (isNodeFile(uri)) {
                        const element = elements?.[0];
                        item.label = name.slice(0, -'.uml.tad'.length);
                        item.description = element?.keyword ?? 'nodo UML';
                        // Un nodo de "Nodos": solo el nodo (una instancia), su nombre y su id al lado; nada que desplegar.
                        if (isGeneralUseCase(uri)) {
                              const general = generalFolderKind(uri.with({ path: path.posix.dirname(uri.path) }));
                              if (element) { item.label = element.label ?? element.id; item.description = element.id; }
                              item.collapsibleState = vscode.TreeItemCollapsibleState.None;
                              item.iconPath = this.icon(general?.icon ?? 'node-usecase');
                              item.tooltip = `${item.tooltip}\n${general?.one ?? 'Caso de uso'} del proyecto, como nodo (instancia). Con clic derecho → Ver fuente de verdad, se abre el que tiene sus diagramas.`;
                              item.contextValue = 'diagram uml-node general-node';
                              item.command = { command: 'vscode.openWith', title: 'Abrir', arguments: [uri, 'techArchitect.diagram', OPEN_KEEPING_FOCUS] };
                              return item;
                        }
                        // Un caso de uso o actor del usuario (fuente de verdad): su nombre, y su id al lado.
                        if (this.sourceNode(uri)) {
                              // Como una carpeta: sus carpetas y diagramas vinculados; el clic abre el caso y la despliega.
                              if (element) { item.label = element.label ?? element.id; item.description = `${element.id} · fuente de verdad`; }
                              item.collapsibleState = vscode.TreeItemCollapsibleState.Collapsed;
                              if (!this.useCaseFolderMode.has(uri.toString())) {
                                    item.iconPath = this.icon(GENERAL_KINDS.find(kind => kind.kind === element?.keyword)?.icon ?? 'node-usecase');
                                    if (this.useCaseUnused.has(uri.toString())) item.collapsibleState = vscode.TreeItemCollapsibleState.None;
                                    item.tooltip = `${item.tooltip}\nAl desplegarlo: los diagramas donde está y sus relaciones.`;
                              } else item.iconPath = new vscode.ThemeIcon('folder');
                              item.contextValue = 'diagram uml-node use-case-general';
                              item.tooltip = `${item.tooltip}\nClic derecho → Nuevo diagrama: vive aquí (fuente de verdad). Arrastra un diagrama: entra una instancia suya.`;
                              item.command = { command: 'techArchitect.useCases.open', title: 'Abrir', arguments: [uri] };
                              return item;
                        }
                        item.iconPath = this.icon(`node-${figure(element?.keyword ?? '')}`);
                        item.collapsibleState = element && !element.parts.length ? vscode.TreeItemCollapsibleState.None : vscode.TreeItemCollapsibleState.Collapsed;
                        this.markNode(item, uri, element);
                  } else {
                        const type = typeFromFileName(uri);
                        item.label = type ? name.slice(0, -(type.length + '..tad'.length)) : name.replace(/\.(tad|tadiagram)$/i, '');
                        item.description = NEW_DIAGRAMS.find(diagram => diagram.type === type)?.title;
                        const nested = this.nested.has(uri.toString());
                        item.collapsibleState = !nested && (elements && !elements.length || type === 'folder') ? vscode.TreeItemCollapsibleState.None : vscode.TreeItemCollapsibleState.Collapsed;
                        if (nested) item.tooltip = `${item.tooltip}\nTiene diagramas dentro (en ${path.posix.basename(childDiagramsFolder(uri).path)}).`;
                        item.contextValue = `${diagramContext(name)} project-diagram`;
                        item.iconPath = this.icon('diagram');
                        this.markRole(item, uri);
                  }
                  item.command = { command: 'vscode.openWith', title: 'Abrir', arguments: [uri, 'techArchitect.diagram', OPEN_KEEPING_FOCUS] };
                  return item;
            }
            if (folder && insideTad(uri)) item.tooltip = `${vscode.workspace.asRelativePath(realOf(uri), true)} (solo en ${PROJECT_FOLDER})`;

            // El menú contextual se elige por esto: vincular .sql en los ER y carpeta en los de carpetas.
            // Los archivos de código llevan `code`: el menú no puede preguntar por la extensión del archivo en esta vista.
            item.contextValue = folder ? 'folder' : !isDiagram(name) ? (languageOfFile(name) ? 'file code' : 'file') : diagramContext(name);
            // Los diagramas se abren siempre como diagrama, aunque VS Code tenga otro editor por defecto para .tad.
            if (!folder && isDiagram(name)) { item.iconPath = this.icon('diagram'); this.markRole(item, uri); }
            if (!folder) item.command = isDiagram(name)
                  ? { command: 'vscode.openWith', title: 'Abrir', arguments: [uri, 'techArchitect.diagram', OPEN_KEEPING_FOCUS] }
                  : { command: 'vscode.open', title: 'Abrir', arguments: [uri, OPEN_KEEPING_FOCUS] };
            return item;
      }

      /** Un elemento del código de un diagrama del proyecto, o una de sus partes: al hacer clic, se abre el diagrama. */
      private elementItem(uri: vscode.Uri): vscode.TreeItem {
            const diagram = uri.with({ fragment: '' });
            const [kind, first, second] = uri.fragment.split(':');
            const element = this.elements.get(diagram.toString())?.[Number(first)];
            const part = kind === 'part' ? element?.parts[Number(second)] : undefined;
            const item = new vscode.TreeItem(part ? part.text : element ? element.label ?? element.id : '?',
                  !part && element?.parts.length ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);
            if (element && !part) item.description = element.label ? `${element.keyword} ${element.id}` : element.keyword;
            // Las partes de un nodo suelto y las de un elemento, como en la web; los nodos sueltos en verde azulado.
            item.iconPath = this.icon(part ? `part-${part.kind === 'method' ? 'method' : 'attribute'}` : `element-${figure(element?.keyword ?? '')}`);
            item.contextValue = part ? 'part' : 'element';
            if (element && !part) this.markElement(item, diagram, element.id);
            item.command = { command: 'vscode.openWith', title: 'Abrir', arguments: [diagram, 'techArchitect.diagram', OPEN_KEEPING_FOCUS] };
            return item;
      }

      async getChildren(parent?: vscode.Uri): Promise<vscode.Uri[]> {
            if (!parent) {
                  // Las carpetas del espacio de trabajo como nodos (también si hay una sola): así se puede hacer
                  // clic derecho en la raíz, que en una vista de extensión no tiene menú en el vacío.
                  const roots = vscode.workspace.workspaceFolders ?? [];
                  roots.forEach(root => this.kinds.set(root.uri.toString(), vscode.FileType.Directory));
                  for (const root of roots) await this.noteProject(root.uri);
                  return roots.map(root => root.uri);
            }
            const entry = entryOf(parent);
            if (entry) return entry.diagram === undefined ? this.useCaseChildren(entry.node, entry.folders) : [];
            if (parent.fragment === 'ucn:') return this.useCaseUsage(parent.with({ fragment: '' }));
            if (/^uc[dr]:/.test(parent.fragment)) return [];
            // "Nodos": sus cuatro carpetas (casos de uso, de negocio, actores, de negocio).
            if (isNodesGroup(parent)) {
                  const tad = parent.with({ path: path.posix.dirname(parent.path) });
                  const folders = GENERAL_KINDS.map(kind => vscode.Uri.joinPath(tad, kind.folder));
                  folders.forEach(folder => this.kinds.set(folder.toString(), vscode.FileType.Directory));
                  return folders;
            }
            if (!parent.fragment && isNodeFile(parent) && insideTad(parent) && !isGeneralUseCase(parent)) {
                  if (!this.elements.has(parent.toString())) this.elements.set(parent.toString(), diagramElements((await readCode(parent)).code));
                  // Un caso de uso o actor fuente de verdad. Solo el caso: dónde está y sus relaciones. Como carpeta: el
                  // caso (que se despliega igual) y lo vinculado.
                  if (this.sourceNode(parent)) {
                        if (!this.useCaseFolderMode.has(parent.toString())) return this.useCaseUsage(parent);
                        return [parent.with({ fragment: 'ucn:' }), ...await this.useCaseChildren(parent, [])];
                  }
            }
            if (parent.fragment) {
                  const element = this.elements.get(parent.with({ fragment: '' }).toString())?.[Number(parent.fragment.split(':')[1])];
                  return (element?.parts ?? []).map((_, index) => parent.with({ fragment: `part:${parent.fragment.split(':')[1]}:${index}` }));
            }
            // Un diagrama del proyecto: sus elementos; un nodo suelto: sus atributos y métodos.
            if (insideTad(parent) && this.kinds.get(parent.toString()) !== vscode.FileType.Directory) {
                  const { code } = await readCode(parent);
                  const elements = diagramElements(code);
                  this.elements.set(parent.toString(), elements);
                  if (isNodeFile(parent)) return (elements[0]?.parts ?? []).map((_, index) => parent.with({ fragment: `part:0:${index}` }));
                  const inside = await this.childDiagrams(parent);
                  return [...inside, ...(typeFromFileName(parent) === 'folder' ? [] : elements.map((_, index) => parent.with({ fragment: `element:${index}` })))];
            }

            await this.configList();
            const filter = this.filter();
            const visible = filter.allFolders ? undefined : await this.folders();
            // Una carpeta que solo existe en `.tad` (su carpeta real no está) se lista desde ahí.
            const real = insideTad(parent) ? realOf(parent) : parent;
            const listed: { uri: vscode.Uri; name: string; folder: boolean }[] = [];
            const names = new Set<string>();
            if (!insideTad(parent)) {
                  let entries: [string, vscode.FileType][] = [];
                  try { entries = await vscode.workspace.fs.readDirectory(parent); } catch { /* sin carpeta real */ }
                  for (const [name, type] of entries) {
                        const uri = vscode.Uri.joinPath(parent, name);
                        const folder = (type & vscode.FileType.Directory) !== 0;
                        // Con el filtro, solo las carpetas con algo visible; las vacías sí (recién creadas: para llenarlas).
                        const hidden = folder && visible && !visible.has(uri.toString()) && !await isEmptyFolder(uri);
                        if (folder ? name === PROJECT_FOLDER || SKIPPED_FOLDERS.has(name) || hidden : !this.shows(name, uri)) continue;
                        listed.push({ uri, name, folder });
                        names.add(name.toLowerCase());
                  }
            }
            // Lo del proyecto para esta carpeta: diagramas y nodos de su copia en `.tad`, y sus carpetas que no existen aquí.
            const project = await this.projectFor(real);
            const mirror = project && mirrorOf(project, real);
            if (mirror) {
                  const entries = await vscode.workspace.fs.readDirectory(mirror).then(value => value, () => [] as [string, vscode.FileType][]);
                  const atTop = samePath(mirror) === samePath(project.tad);
                  const siblings = entries.map(([name]) => name);
                  for (const [name, type] of entries) {
                        const uri = vscode.Uri.joinPath(mirror, name);
                        const folder = (type & vscode.FileType.Directory) !== 0;
                        if (folder && childFolderOwner(name, siblings)) continue;
                        // La carpeta de antes de un caso de uso (`<id>/`): sus diagramas ya se ven dentro del caso.
                        if (folder && !names.has(name.toLowerCase()) && siblings.includes(`${name}.uml.tad`) && await this.allInCase(uri, vscode.Uri.joinPath(mirror, `${name}.uml.tad`))) continue;
                        if (folder ? names.has(name.toLowerCase()) || name === PROJECT_FOLDER || name === NODES_GROUP || GENERAL_KINDS.some(item => item.folder === name) || isUseCasesFolder(mirror) : !isDiagram(name) || (atTop && !typeFromFileName(uri) && !isNodeFile(uri))) continue;
                        listed.push({ uri, name, folder });
                  }
                  // En la carpeta del proyecto, "Nodos" (actores y casos de uso), solo si el usuario lo muestra (menú ⋯).
                  if (atTop && this.showNodes()) listed.push({ uri: nodesGroup(project.tad), name: NODES_GROUP, folder: true });
            }
            let usedIds: Set<string> | undefined;
            for (const child of listed) {
                  this.kinds.set(child.uri.toString(), child.folder ? vscode.FileType.Directory : vscode.FileType.File);
                  if (child.folder && !insideTad(child.uri)) await this.noteProject(child.uri);
                  if (!child.folder && insideTad(child.uri)) { this.elements.set(child.uri.toString(), diagramElements((await readCode(child.uri)).code)); await this.noteNested(child.uri); }
                  if (!child.folder && isNodeFile(child.uri)) { if (await hasStoredClassFile(child.uri)) this.classFileNodes.add(child.uri.toString()); else this.classFileNodes.delete(child.uri.toString()); }
                  if (!child.folder && this.sourceNode(child.uri)) {
                        if ((await readContents(child.uri)).length) this.useCaseFolderMode.add(child.uri.toString()); else this.useCaseFolderMode.delete(child.uri.toString());
                        // Sin lugar en ningún diagrama (ni relaciones) y sin contenido: nada que desplegar.
                        usedIds ??= await useCaseIdsInDiagrams(child.uri).catch(() => undefined);
                        const unused = !this.useCaseFolderMode.has(child.uri.toString()) && !!usedIds && !usedIds.has(this.sourceNodeId(child.uri));
                        if (unused) this.useCaseUnused.add(child.uri.toString()); else this.useCaseUnused.delete(child.uri.toString());
                  }
            }
            listed.sort((a, b) => Number(b.folder) - Number(a.folder) || Number(insideTad(b.uri)) - Number(insideTad(a.uri))
                  || a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
            return listed.map(child => child.uri);
      }

      /** Si todo lo que hay en la carpeta `folder` son diagramas que ya se ven dentro del caso de uso o actor `node`. */
      private async allInCase(folder: vscode.Uri, node: vscode.Uri): Promise<boolean> {
            if (folder.path !== plainFolder(node).path || !await isSourceNode(node)) return false;
            const files = await vscode.workspace.findFiles(new vscode.RelativePattern(folder, '**/*'), null, 500);
            const links = new Set(linksIn(await readContents(node)));
            for (const file of files) if (!links.has(await linkPath(node, file) ?? '')) return false;
            return files.length > 0;
      }

      /** Los diagramas de proyecto que tienen diagramas dentro (su carpeta `X.<tipo>.diagrams` no está vacía). */
      private readonly nested = new Set<string>();

      /** Anota si el diagrama tiene diagramas dentro. */
      private async noteNested(diagram: vscode.Uri): Promise<void> {
            if (!isDiagram(path.posix.basename(diagram.path)) || isNodeFile(diagram)) return;
            const entries = await vscode.workspace.fs.readDirectory(childDiagramsFolder(diagram)).then(value => value, () => [] as [string, vscode.FileType][]);
            if (entries.some(([name, type]) => (type & vscode.FileType.File) !== 0 && isDiagram(name))) this.nested.add(diagram.toString()); else this.nested.delete(diagram.toString());
      }

      /** Los diagramas de dentro de un diagrama del proyecto, en orden. */
      private async childDiagrams(diagram: vscode.Uri): Promise<vscode.Uri[]> {
            const entries = await vscode.workspace.fs.readDirectory(childDiagramsFolder(diagram)).then(value => value, () => [] as [string, vscode.FileType][]);
            const out: vscode.Uri[] = [];
            for (const [name] of entries.filter(([name, type]) => (type & vscode.FileType.File) !== 0 && isDiagram(name)).sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }))) {
                  const uri = vscode.Uri.joinPath(childDiagramsFolder(diagram), name);
                  this.kinds.set(uri.toString(), vscode.FileType.File);
                  this.elements.set(uri.toString(), diagramElements((await readCode(uri)).code));
                  await this.noteNested(uri);
                  out.push(uri);
            }
            return out;
      }

      /** El proyecto (`.tad` más cercano) de una carpeta real, una vez por actualización. */
      private projectFor(folder: vscode.Uri): Promise<TadProject | undefined> {
            const key = folder.toString();
            let found = this.projects.get(key);
            if (!found) { found = projectOf(folder); this.projects.set(key, found); }
            return found;
      }

      /** Si la carpeta tiene `.tad`, guarda el nombre de su proyecto (getTreeItem lo muestra al lado). */
      private async noteProject(folder: vscode.Uri): Promise<void> {
            const tad = vscode.Uri.joinPath(folder, PROJECT_FOLDER);
            const isProject = await vscode.workspace.fs.stat(tad).then(stat => (stat.type & vscode.FileType.Directory) !== 0, () => false);
            if (isProject) this.projectNames.set(folder.toString(), (await readManifest(tad)).name);
            else this.projectNames.delete(folder.toString());
      }

      /** Padre en el árbol: lo de `.tad` cuelga de su carpeta real (si existe). */
      async getParent(uri: vscode.Uri): Promise<vscode.Uri | undefined> {
            if (uri.fragment === 'ucn:') return uri.with({ fragment: '' });
            if (/^uc[dr]:/.test(uri.fragment)) {
                  const node = uri.with({ fragment: '' });
                  return this.useCaseFolderMode.has(node.toString()) ? node.with({ fragment: 'ucn:' }) : node;
            }
            const entry = entryOf(uri);
            if (entry) {
                  const folders = entry.diagram === undefined ? entry.folders.slice(0, -1) : entry.folders;
                  return folders.length ? entryUri({ node: entry.node, folders }) : entry.node;
            }
            if (uri.fragment) {
                  const [kind, first] = uri.fragment.split(':');
                  if (kind === 'part' && isNodeFile(uri)) return uri.with({ fragment: '' });
                  return kind === 'part' ? uri.with({ fragment: `element:${first}` }) : uri.with({ fragment: '' });
            }
            if (isUseCasesFolder(uri)) return nodesGroup(vscode.Uri.joinPath(uri, '..'));
            let parent = vscode.Uri.joinPath(uri, '..');
            if (insideTad(parent)) {
                  const real = realOf(parent);
                  if (await vscode.workspace.fs.stat(real).then(() => true, () => false)) parent = real;
            }
            if (!vscode.workspace.getWorkspaceFolder(parent) || parent.toString() === uri.toString()) return undefined;
            return parent;
      }

      /**
       * Arrastrar desde el árbol a un editor. Se recuerda qué se arrastró: soltado en un diagrama de
       * carpetas se añade a él (desde el explorador de VS Code, en cambio, la carpeta se vincula). Los
       * elementos de un diagrama del proyecto no son archivos: no se arrastran.
       */
      async handleDrop(target: vscode.Uri | undefined, data: vscode.DataTransfer): Promise<void> {
            const fromTree = data.get(this.dropMimeTypes[0])?.value as readonly vscode.Uri[] | undefined;
            const listed = fromTree?.length ? undefined : await data.get('text/uri-list')?.asString();
            const sources = fromTree?.length ? fromTree : (listed ?? '').split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith('#')).map(line => vscode.Uri.parse(line));
            log.info(`Proyectos: soltado en ${target?.toString() ?? '(vacío)'}: ${sources.map(source => source.toString()).join(', ')}`);
            if (!target || !sources.length) return;
            // En un caso fuente de verdad (o una de sus carpetas): de lo arrastrado entra una instancia; lo suyo se reordena.
            const host = this.useCaseHost(target);
            if (host) {
                  const entries = sources.map(entryOf).filter((entry): entry is ContentEntry => !!entry);
                  const diagrams = sources.filter(source => !source.fragment && /\.(tad|tadiagram)$/i.test(source.path) && !isNodeFile(source));
                  if (entries.length || diagrams.length) {
                        for (const entry of entries) {
                              if (entry.node.toString() === host.node.toString()) { await editContents(host.node, contents => moved(contents, entry, host.folders)); continue; }
                              // De otro caso de uso: aquí entra una instancia; allí sigue como estaba.
                              const file = entry.diagram !== undefined ? await linkedDiagram(entry.node, entry.diagram) : undefined;
                              if (file) diagrams.push(file);
                        }
                        await this.addInstances(host, diagrams);
                        return;
                  }
            }
            const folder = isUseCasesFolder(target) ? target : isGeneralUseCase(target) ? vscode.Uri.joinPath(target, '..') : undefined;
            // Arrastrar dentro del árbol, como en el explorador: diagramas, archivos y carpetas se mueven a la carpeta
            // soltada (o a la del archivo sobre el que se suelta).
            if (!folder) { if (fromTree?.length) await this.moveInto(target, fromTree); return; }
            const added: string[] = [], already: string[] = [], linked: string[] = [];
            let found = 0;
            for (const source of sources) {
                  const fromDiagram = !!source.fragment && /\.use-case\.tad$/i.test(source.path);
                  const read = await useCasesOfItem(source).catch(error => { log.warn(`Casos de uso de ${source.toString()}: ${error}`); return []; });
                  for (const useCase of read.length ? read : this.treeUseCases(source)) {
                        found++;
                        const generals = await generalUseCases(folder, useCase.kind ?? 'usecase');
                        if (generals.some(general => general.id === useCase.id)) { already.push(useCase.label); continue; }
                        const same = generals.find(general => general.label.trim().toLowerCase() === useCase.label.trim().toLowerCase());
                        if (same && fromDiagram) {
                              // El primer botón es el de Enter: vincular con el que ya existe (no se repite el caso).
                              const link = 'Vincular con el existente', create = 'Crear uno nuevo';
                              const answer = await vscode.window.showWarningMessage(`Ya hay un caso de uso general "${same.label}". ¿Vincular con ese?`, {
                                    modal: true,
                                    detail: `El caso ${useCase.id} de ${path.posix.basename(source.path)} pasará a ser ese caso general (id ${same.id}), que será su fuente de verdad. Con "Crear uno nuevo" quedan dos casos generales distintos.`,
                              }, link, create);
                              if (answer === undefined) continue;
                              if (answer === link) { await linkToGeneral(source.with({ fragment: '' }), useCase.id, same); linked.push(same.label); continue; }
                        }
                        if (await promoteUseCase(useCase, folder)) added.push(useCase.label);
                  }
            }
            if (!added.length && !already.length && !linked.length) { if (!found) void vscode.window.showInformationMessage('En "Casos de uso" solo entran casos de uso (o un sistema con los suyos) de un diagrama de casos de uso.'); return; }
            void vscode.window.showInformationMessage([added.length ? `Casos de uso generales: ${added.join(', ')}.` : '', linked.length ? `Vinculados con el general: ${linked.join(', ')}.` : '', already.length ? `Ya lo eran: ${already.join(', ')}.` : ''].filter(Boolean).join(' '));
            this.refresh();
      }

      /** Mueve lo arrastrado en Proyectos a la carpeta de `target` (con WorkspaceEdit: renombra también en el código y los diagramas). */
      private async moveInto(target: vscode.Uri, sources: readonly vscode.Uri[]): Promise<void> {
            if (target.fragment || isNodesGroup(target)) return;
            const folder = await isFolder(target) ? target : vscode.Uri.joinPath(target, '..');
            // Un elemento de un diagrama (clase, componente, participante…): se separa como nodo del proyecto en esa carpeta.
            const elements = sources.flatMap(source => { const id = this.elementId(source); return id && nodeElementOf(source.with({ fragment: '' }), id) ? [{ diagram: source.with({ fragment: '' }), id }] : []; });
            if (elements.length) { await separateElements(elements, { reveal: uri => revealInProjects(uri, { focus: false }) }, folder); this.refresh(); }
            const edit = new vscode.WorkspaceEdit();
            const moved: vscode.Uri[] = [];
            const clash: string[] = [];
            for (const source of sources) {
                  if (source.fragment || isGeneralUseCase(source) || path.posix.basename(source.path) === PROJECT_FOLDER) continue;
                  const name = path.posix.basename(source.path);
                  // Lo del proyecto (dentro de `.tad`) sigue en `.tad`: a la copia de la carpeta soltada, no a la carpeta real.
                  const project = insideTad(source) ? await projectOf(source) : undefined;
                  const to = vscode.Uri.joinPath(project ? mirrorOf(project, realOf(folder)) : folder, name);
                  const from = source.path.toLowerCase(), into = folder.path.toLowerCase();
                  // Ya está ahí, o es la propia carpeta (o una de dentro de ella).
                  if (to.path.toLowerCase() === from || into === from || into.startsWith(`${from}/`)) continue;
                  if (await pathExists(to)) { clash.push(name); continue; }
                  if (project) await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(to, '..'));
                  edit.renameFile(source, to);
                  moved.push(to);
            }
            if (clash.length) void vscode.window.showWarningMessage(`Ya existe en ${path.posix.basename(folder.path)}: ${clash.join(', ')}.`);
            if (!moved.length) return;
            log.info(`Proyectos: movido a ${folder.fsPath}: ${moved.map(uri => path.posix.basename(uri.path)).join(', ')}`);
            await vscode.workspace.applyEdit(edit);
            this.refresh();
            await revealInProjects(moved[0], { focus: true });
      }

      /** Los casos de uso de un elemento o parte del árbol, por lo que el árbol ya leyó de su diagrama. */
      private treeUseCases(uri: vscode.Uri): UseCase[] {
            if (!uri.fragment || !/\.use-case\.tad$/i.test(uri.path)) return [];
            const [kind, first, second] = uri.fragment.split(':');
            const element = this.elements.get(uri.with({ fragment: '' }).toString())?.[Number(first)];
            if (!element) return [];
            const own = /^(?:usecase|use-case|caso|usecaseBusiness|actor|actorBusiness)$/i.test(element.keyword) ? [useCaseOfLine(`${element.keyword} ${element.id}`)!].map(item => ({ ...item, label: element.label ?? element.id })) : [];
            const parts = (kind === 'part' ? [element.parts[Number(second)]] : element.parts).map(part => part && useCaseOfLine(part.text)).filter((item): item is UseCase => !!item);
            return kind === 'part' ? parts : [...own, ...parts];
      }

      handleDrag(items: readonly vscode.Uri[], data: vscode.DataTransfer): void {
            // Lo arrastrado tal cual, para soltarlo en el propio árbol (VS Code no lo añade solo): casos de uso a
            // "Casos de uso", diagramas a un caso, y carpetas y vínculos de un caso para reordenarlos.
            data.set(this.dropMimeTypes[0], new vscode.DataTransferItem([...items]));
            // De los elementos de un diagrama: casos de uso y sistemas (a un Gantt: secciones), y los que pueden ser nodos del proyecto.
            const uris = items.filter(uri => !uri.fragment || /\.use-case\.tad$/i.test(uri.path) || !!nodeElementOf(uri.with({ fragment: '' }), this.elementId(uri) ?? ''));
            // Nada que llevar a un diagrama: que no se use lo arrastrado antes.
            if (!uris.length) { lastDrag = undefined; return; }
            lastDrag = { uris: new Set(uris.map(uri => uri.toString())), time: Date.now() };
            log.info(`Proyectos: arrastrando ${uris.map(uri => uri.fsPath).join(', ')}`);
            data.set('text/uri-list', new vscode.DataTransferItem(uris.map(uri => uri.toString()).join('\r\n')));
      }

      refresh(): void {
            this.visibleFolders = undefined;
            this.configsFound = undefined;
            this.kinds.clear();
            this.projects.clear();
            this.changed.fire();
      }

      private refreshSoon(): void {
            clearTimeout(this.pending);
            this.pending = setTimeout(() => this.refresh(), 400);
      }

      private filter(): ProjectsFilter {
            return { ...DEFAULT_FILTER, ...this.state.get<ProjectsFilter>(FILTER_KEY) };
      }

      /** Configuraciones de lectura de código del espacio de trabajo (se buscan una vez por actualización). */
      private configList(): Promise<SourceConfig[]> {
            this.configsFound ??= findSourceConfigs(EXCLUDE).then(found => { this.configs = found; return found; }, error => {
                  log.warn(`No se pudieron leer los ${SOURCE_FILE}: ${error}`);
                  this.configs = [];
                  return [];
            });
            return this.configsFound;
      }

      /** Si el archivo se ve: los diagramas, el .properties y lo que lee, y los tipos del filtro. */
      private shows(name: string, uri?: vscode.Uri): boolean {
            if (isDiagram(name) || name === SOURCE_FILE) return true;
            const types = this.filter().types;
            if (types.includes('*') || types.includes(extension(name))) return true;
            const config = uri && configOf(this.configs, uri);
            return !!config && (config.types.includes('*') || config.types.includes(extension(name)));
      }

      /** Busca una vez los archivos visibles y guarda las carpetas que los contienen. */
      private folders(): Promise<Set<string>> {
            this.visibleFolders ??= (async () => {
                  await this.configList();
                  const types = [...new Set([...this.filter().types, ...this.configs.flatMap(config => config.types), 'properties'])];
                  const include = types.includes('*') ? '**/*' : `**/*.{${['tad', 'tadiagram', ...types].join(',')}}`;
                  const files = await vscode.workspace.findFiles(include, EXCLUDE, 50000);
                  const folders = new Set<string>();
                  for (const file of files) {
                        if (!this.shows(path.posix.basename(file.path), file)) continue;
                        const root = vscode.workspace.getWorkspaceFolder(file)?.uri.toString();
                        // Lo de `.tad` hace visibles las carpetas reales sobre las que se ve.
                        let folder = vscode.Uri.joinPath(insideTad(file) ? realOf(file) : file, '..');
                        while (!folders.has(folder.toString()) && folder.toString() !== root && folder.path !== '/') {
                              folders.add(folder.toString());
                              folder = vscode.Uri.joinPath(folder, '..');
                        }
                  }
                  return folders;
            })();
            return this.visibleFolders;
      }

      /**
       * "Configurar lectura de código": crea el `techarchitect.properties` de la carpeta (si no lo tiene) y
       * lo abre. Con las reglas del explorador: en una carpeta, esa carpeta; en un archivo, la suya; sin
       * elemento (barra "…" o paleta), la carpeta del espacio de trabajo (si hay varias, se elige).
       */
      async configureSources(uri?: vscode.Uri): Promise<void> {
            const roots = vscode.workspace.workspaceFolders ?? [];
            const target = uri?.with({ fragment: '' }) ?? (roots.length === 1 ? roots[0].uri
                  : (await vscode.window.showWorkspaceFolderPick({ placeHolder: 'Carpeta cuyo código se lee' }))?.uri);
            if (!target) return;
            const stat = await vscode.workspace.fs.stat(target).then(value => value, () => undefined);
            const folder = stat && !(stat.type & vscode.FileType.Directory) ? vscode.Uri.joinPath(target, '..') : target;
            const file = vscode.Uri.joinPath(folder, SOURCE_FILE);
            const exists = await vscode.workspace.fs.stat(file).then(() => true, () => false);
            if (!exists) await vscode.workspace.fs.writeFile(file, new TextEncoder().encode(await sourceTemplate(folder)));
            this.refresh();
            await vscode.window.showTextDocument(file);
      }

      /** Clic derecho → "Archivos visibles…": qué más mostrar además de los diagramas. */
      private async chooseFilter(): Promise<void> {
            const current = this.filter();
            const found = await vscode.window.withProgress({ location: { viewId: ProjectsView.id } }, () => countExtensions());
            const types = [...new Set([...COMMON_TYPES.filter(type => found.has(type)), ...[...found.keys()].sort((a, b) => found.get(b)! - found.get(a)!).slice(0, 25), ...current.types.filter(type => type !== '*')])]
                  .filter(type => type !== 'tad' && type !== 'tadiagram');
            type Item = vscode.QuickPickItem & { value?: string };
            const items: Item[] = [
                  { label: '$(folder) Todas las carpetas', description: 'también las que no tienen diagramas', value: 'folders', picked: current.allFolders },
                  { label: '$(files) Todos los archivos', value: '*', picked: current.types.includes('*') },
                  { label: 'Tipos de archivo', kind: vscode.QuickPickItemKind.Separator },
                  ...types.map(type => ({ label: `.${type}`, description: found.has(type) ? `${found.get(type)} archivos` : undefined, value: type, picked: current.types.includes(type) })),
            ];
            const picked = await vscode.window.showQuickPick(items, {
                  canPickMany: true, title: 'Archivos visibles en Proyectos', placeHolder: 'Los diagramas (.tad) se ven siempre; elige qué más mostrar',
            });
            if (!picked) return;
            const values = picked.map(item => item.value).filter((value): value is string => !!value);
            await this.state.update(FILTER_KEY, { allFolders: values.includes('folders'), types: values.filter(value => value !== 'folders') } satisfies ProjectsFilter);
            this.refresh();
      }
}

let projects: { view: ProjectsView; tree: vscode.TreeView<vscode.Uri> } | undefined;
/** Los diagramas copiados con Ctrl+C en Proyectos (Ctrl+V los pega como instancias). */
let clipboard: { uris: vscode.Uri[]; cut: boolean } = { uris: [], cut: false };

/** Lo seleccionado (archivos, carpetas y diagramas del proyecto; no los nodos de "Nodos" ni las partes) al portapapeles. */
function clip(uri: vscode.Uri | undefined, uris: vscode.Uri[] | undefined, cut: boolean): void {
      const picked = (uris?.length ? uris : uri ? [uri] : selectedInProjects()).filter(item => !item.fragment && !isGeneralUseCase(item));
      if (!picked.length) return;
      clipboard = { uris: picked, cut };
      void vscode.commands.executeCommand('setContext', 'techArchitect.projects.canPaste', true);
      vscode.window.setStatusBarMessage(`${cut ? 'Cortado' : 'Copiado'}: ${picked.map(item => path.posix.basename(item.path)).join(', ')}`, 4000);
}

async function isFolder(uri: vscode.Uri): Promise<boolean> {
      const stat = await vscode.workspace.fs.stat(uri.with({ fragment: '' })).then(value => value, () => undefined);
      return !!stat && !!(stat.type & vscode.FileType.Directory);
}

async function pathExists(uri: vscode.Uri): Promise<boolean> {
      return vscode.workspace.fs.stat(uri).then(() => true, () => false);
}

/** `Pedido.java` → `Pedido copy.java` (o `Pedido copy 2.java`…) si ya existe en la carpeta, como el explorador. */
async function freeName(folder: vscode.Uri, file: string): Promise<vscode.Uri> {
      let to = vscode.Uri.joinPath(folder, file);
      const dot = file.indexOf('.', 1);
      const [base, ext] = dot > 0 ? [file.slice(0, dot), file.slice(dot)] : [file, ''];
      for (let count = 1; await pathExists(to); count++) to = vscode.Uri.joinPath(folder, `${base} copy${count > 1 ? ` ${count}` : ''}${ext}`);
      return to;
}

/**
 * Muestra la carpeta o archivo en "Proyectos" si esa vista está abierta en la barra lateral y lo tiene
 * (el filtro puede ocultarlo). Devuelve si se mostró; si no, se usa el explorador de VS Code.
 */
/** El panel "Vistas", del mismo contenedor que Proyectos: si se ve, TechArchitect está abierto aunque Proyectos esté plegada. */
let viewsPanel: vscode.WebviewView | undefined;
/** El último panel abierto no es TechArchitect (se comprobó y desde entonces no se ha vuelto a ver). */
let otherPanel = false;
export function trackViewsPanel(view: vscode.WebviewView): void {
      viewsPanel = view;
      otherPanel = false;
      view.onDidChangeVisibility(() => { otherPanel = false; });
      view.onDidDispose(() => { if (viewsPanel === view) viewsPanel = undefined; });
}

/**
 * Si TechArchitect es el panel de la barra lateral o, con la barra cerrada, el último que estuvo abierto. VS Code no
 * dice cuál fue: se le pide enfocar la barra lateral, que se abre con él, y se mira si es el nuestro.
 */
export async function techArchitectWasLast(): Promise<boolean> {
      const shown = () => !!projects?.tree.visible || !!viewsPanel?.visible;
      if (shown()) return true;
      if (otherPanel) return false;
      await vscode.commands.executeCommand('workbench.action.focusSideBar').then(undefined, () => undefined);
      for (let wait = 0; wait < 8 && !shown(); wait++) await new Promise(resolve => setTimeout(resolve, 50));
      otherPanel = !shown();
      return !otherPanel;
}

export async function revealInProjects(uri: vscode.Uri, options: { focus?: boolean; show?: boolean } = {}): Promise<boolean> {
      // Con `show`, la vista Proyectos se abre si no se veía.
      if (options.show && projects && !projects.tree.visible) await vscode.commands.executeCommand(`${ProjectsView.id}.focus`).then(undefined, () => undefined);
      if (!projects?.tree.visible) return false;
      const { view, tree } = projects;
      try {
            // Un diagrama que vive en un caso de uso o actor se ve dentro de él.
            if (!uri.fragment) uri = await placeInCase(uri) ?? uri;
            // Cada carpeta de la ruta tiene que estar en el árbol (y lo mismo el elemento).
            const chain: vscode.Uri[] = [];
            for (let current: vscode.Uri | undefined = uri; current; current = await view.getParent(current)) chain.unshift(current);
            let parent: vscode.Uri | undefined;
            for (const item of chain) {
                  const children = await view.getChildren(parent);
                  const match = children.find(child => samePath(child) === samePath(item));
                  if (!match) return false;
                  parent = match;
            }
            if (!parent) return false;
            await tree.reveal(parent, { select: true, focus: options.focus ?? true, expand: true });
            return true;
      } catch (error) {
            log.warn(`No se pudo mostrar ${uri.fsPath} en Proyectos: ${error}`);
            return false;
      }
}

/** Lo seleccionado en Proyectos (para los atajos de teclado, que no reciben el elemento). */
export function selectedInProjects(): vscode.Uri[] {
      return [...(projects?.tree.selection ?? [])];
}

/**
 * Un clic en Proyectos abre el archivo y deja el foco en el panel (como el explorador de VS Code): así Supr,
 * F2 o las flechas siguen actuando sobre lo seleccionado.
 */
const OPEN_KEEPING_FOCUS: vscode.TextDocumentShowOptions = { preserveFocus: true };

let lastDrag: { uris: Set<string>; time: number } | undefined;

/** Ruta comparable (VS Code puede dar la misma con otra codificación o mayúsculas de unidad). */
function samePath(uri: vscode.Uri): string {
      return uri.scheme === 'file' ? uri.fsPath.toLowerCase() + (uri.fragment ? `#${uri.fragment}` : '') : uri.toString();
}

/** Lo último arrastrado desde Proyectos (en el último minuto): VS Code no pasa esas rutas al webview. */
export function recentProjectsDrag(): vscode.Uri[] {
      if (!lastDrag || Date.now() - lastDrag.time > 60_000) return [];
      return [...lastDrag.uris].map(uri => vscode.Uri.parse(uri));
}

/**
 * Lo arrastrado ya se usó (se soltó en un diagrama): se olvida, para que abrir después ese mismo archivo
 * (un clic en Proyectos o en el explorador) no se tome como otro arrastre y se cierre su pestaña.
 */
export function consumeProjectsDrag(): void {
      lastDrag = undefined;
}

/** Si lo soltado viene de arrastrar desde Proyectos (por defecto, en los últimos dos minutos). */
export function draggedFromProjects(uris: readonly vscode.Uri[], maxAge = 120_000): boolean {
      if (!lastDrag || Date.now() - lastDrag.time > maxAge || !uris.length) return false;
      const dragged = new Set([...lastDrag.uris].map(uri => samePath(vscode.Uri.parse(uri))));
      return uris.every(uri => dragged.has(samePath(uri)));
}

interface ProjectsFilter {
      /** Extensiones (sin punto) que se ven además de los diagramas; '*' son todas. */
      types: string[];
      /** Ver también las carpetas sin archivos visibles. */
      allFolders: boolean;
}

const FILTER_KEY = 'techArchitect.projects.filter';
/** Si la carpeta no tiene nada (ni archivos ni subcarpetas). */
async function isEmptyFolder(folder: vscode.Uri): Promise<boolean> {
      return vscode.workspace.fs.readDirectory(folder).then(entries => entries.length === 0, () => false);
}

const DEFAULT_FILTER: ProjectsFilter = { types: ['*'], allFolders: true };
const SKIPPED_FOLDERS = new Set(['node_modules', '.git', '.angular', '.gradle', '.idea', '.next', '.nuxt', '.venv', '__pycache__', 'dist', 'out', 'target', 'build', 'bin', 'obj', 'coverage']);
const EXCLUDE = `**/{${[...SKIPPED_FOLDERS].join(',')}}/**`;
const COMMON_TYPES = ['java', 'kt', 'ts', 'js', 'py', 'cs', 'go', 'php', 'sql', 'json', 'yml', 'yaml', 'xml', 'properties', 'md', 'html', 'css'];

function isDiagram(name: string): boolean {
      return /\.(tad|tadiagram)$/i.test(name);
}

/** contextValue de un diagrama: vincular .sql en los ER y carpeta en los de carpetas (ver package.json). */
function diagramContext(name: string): string {
      return /\.er-?(mysql|postgresql|sqlserver)\.tad$/i.test(name) ? 'diagram sql' : /\.folder\.tad$/i.test(name) ? 'diagram folder-diagram' : /\.class\.tad$/i.test(name) ? 'diagram class-diagram' : 'diagram';
}

function extension(name: string): string {
      return path.posix.extname(name).slice(1).toLowerCase();
}

/** Figura del ícono de un elemento (ver media/tree): la de su palabra clave, o `other`. */
function figure(keyword: string): string {
      const key = keyword.replace(/^abstract\s+/, '').replace(/business$/, '');
      if (key === 'record') return 'class';
      if (key === 'table') return 'database';
      return ['actor', 'usecase', 'system', 'class', 'interface', 'enum', 'component', 'database', 'package', 'folder', 'boundary', 'control', 'entity'].includes(key) ? key : 'other';
}

/** Extensiones del espacio de trabajo y cuántos archivos tiene cada una. */
async function countExtensions(): Promise<Map<string, number>> {
      const counts = new Map<string, number>();
      for (const file of await vscode.workspace.findFiles('**/*', EXCLUDE, 20000)) {
            const type = extension(file.path);
            if (type) counts.set(type, (counts.get(type) ?? 0) + 1);
      }
      return counts;
}
