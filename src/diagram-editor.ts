import * as vscode from 'vscode';
import { GENERAL_KINDS, generalUseCase, isUseCaseKind, sourceNodeOf, useCaseOfLine } from './use-cases';
import { openUseCaseSource } from './use-case-source';
import { addGanttUseCaseSections, droppedUseCases, findUseCaseDiagram } from './gantt-drop';
import { addToActivityCode, askActivityDrop, droppedClass } from './activity-drop';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { NEW_DIAGRAMS, typeFromFileName } from './diagram-types';
import { findPath, openFound, resolveRoot, rootEntry, rootPath, missingEntries } from './folder-link';
import { StylesDocuments } from './styles-document';
import { CLASS_FILES_KEY, classFilesFor } from './class-paths';
import { connectShared, elementIds, nodesForDrop } from './class-nodes';
import { folderInnerCode, realFolder, addToFolderCode, applyFolderOps, compactToContent, refreshFolder, syncFoldersWithDisk, isDiagramEntry, describeFolderOp, fillExpandedFolders, folderLinksOf, folderOpsOf, linkedPath, addMissing, folderHiddenOf, isHidden, parentOf, rootIdOf, topFolders, trackHidden, type FolderHidden } from './folder-drop';
import { linkedDiagramsOf, trackLinkedDiagrams, withLinkedDiagrams } from './linked-diagrams';
import { diagramsInside, trashDiagram } from './delete-diagram';
import { addToUmlCode, isUmlDropType } from './uml-drop';
import { NODE_SUFFIX, diagramElements, childDiagramsFolder, insideTad, isProjectDiagram, mirrorOf, projectOf, readCode, realOf, type DiagramElement } from './tad-project';
import { CLASS_LANGUAGES, classElements, classSource, languagesOf, pickLanguages } from './class-languages';
import { memberOffset } from './member-line';
import { SYNC_ACTIONS, classNames, slotsAsAttributes, classUsers, findClassFile, insertMembers, locateElement, relationsOf, restorableMembers, rewriteInheritance, withInheritance, planSync, type SyncAction } from './member-sync';
import { type JavaMethodInfo } from './java-members';
import { planRefresh } from './code-refresh';
import { extensionsOf, languageOfFile, linkTypes, type CodeType } from './code-types';
import { findCodeTypes } from './code-files';
import { syncDiagramWithCode } from './method-links';
import { sequenceFromClass } from './sequence-from-method';
import { consumeProjectsDrag, draggedFromProjects, recentProjectsDrag, revealInProjects, trackViewsPanel } from './projects-view';
import { definesTables, readLinkedSource, readText, sourceEntries, sourcePath, writeLinkedFile, type LinkedSource } from './sql-source';

/** Registro "TechArchitect" (Salida / Output): diagnóstico de arrastres y vínculos. */
export const log = vscode.window.createOutputChannel('TechArchitect', { log: true });

/** Mensajes con los webviews (ver src/vscode/host.ts en el proyecto Angular). */
/** Un método para el selector de un mensaje, con lo que se filtra. */
type MethodTag = 'static' | 'abstract' | 'implemented' | 'inherited';
interface MethodChoice { text: string; tags: MethodTag[] }

type ToWebview =
      | { kind: 'classMethods'; requestId: number; methods: MethodChoice[] }
      | { kind: 'folderDiagrams'; base: string; roots?: Record<string, string[]>; items: { folder: string[]; name: string; type: string; uri: string }[] }
      | { kind: 'missingEntries'; ids: string[] }
      | { kind: 'focusNode'; nodeId: string }
      /** "Agregar carpeta padre": el nombre y la ruta de la carpeta real en la que el lienzo mete el nodo. */
      | { kind: 'wrapFolder'; nodeId: string; label: string; path: string }
      | { kind: 'document'; text: string; type?: string; linked?: { code: string; editable: boolean; files: string[]; error?: string; pending?: boolean } }
      | { kind: 'setTheme'; code: string }
      | { kind: 'selection'; selection: unknown }
      | { kind: 'none' }
      | { kind: 'viewState'; state: ViewState }
      /** Botón de la barra del editor que necesita datos del lienzo (p. ej. "Crear carpetas que faltan…"). */
      | { kind: 'runAction'; id: string };
/** Opciones de vista compartidas por los webviews (ver ViewState en src/vscode/host.ts); no van en el diagrama. */
type ViewState = Record<string, unknown>;
type ThemeOption = { code: string; name: string; type: 'light' | 'dark' | 'auto' };
type FromWebview =
      | { kind: 'ready' }
      | { kind: 'themes'; current: string; options: ThemeOption[] }
      /** Lo que no viene no se cambia (las vistas Código y Estilos solo mandan lo suyo). */
      | { kind: 'change'; code?: string; styles?: unknown; theme?: string; routing?: string; folderOps?: unknown[]; folderParents?: unknown[] }
      | { kind: 'linkFiles'; uris: string[]; fromProjects?: boolean; ganttBefore?: string | null }
      /** Diagnóstico (p. ej. qué trae un arrastre): va al registro "TechArchitect" de la extensión. */
      | { kind: 'log'; message: string }
      | { kind: 'openNode'; names: string[]; id?: string; reveal?: boolean }
      /** Acción del menú del lienzo: `addAll` ("Agregar todo"), `applySql` / `discardSql` (cambios pendientes del SQL). */
      | { kind: 'hostAction'; id: string; data?: unknown }
      | { kind: 'selection'; selection: unknown }
      | { kind: 'viewState'; state: ViewState };

/** Diagramas cuyo código es SQL: los que se pueden vincular a archivos .sql. */
const SQL_TYPES = ['er-mysql', 'er-postgresql', 'er-sqlserver'];
/** Diagrama de carpetas: se vincula a la carpeta del proyecto (`"root"`, ver folder-link.ts). */
const FOLDER_TYPE = 'folder';
const KEY_ORDER = ['type', 'theme', 'relationshipRoutingMode', 'languages', 'source', 'pending', 'pendingFolders', 'root', 'folderLinks', 'folderHidden', 'linkedDiagrams', 'classFiles', 'nodeFiles', 'code', 'styles'];

/** Claves del diagrama de carpetas que acompañan a su código (ver folder-drop.ts). */
interface FolderKeys { folderLinks?: Record<string, unknown>; folderHidden?: FolderHidden }

/** Un editor de diagrama abierto. */
interface Session {
      document: vscode.TextDocument;
      panel: vscode.WebviewPanel;
      themes?: { current: string; options: ThemeOption[] };
      linked?: LinkedSource;
      /** Último documento enviado y última selección del lienzo: los recibe el panel de estilos. */
      shown?: ToWebview;
      selection?: unknown;
      send(force?: boolean): Promise<void>;
      /**
       * Aplica un cambio del lienzo (`external`: de un panel lateral, así que el lienzo también debe recibirlo).
       * `folders`: vínculos y ocultos del diagrama de carpetas que cambian con él (en la misma edición: se deshacen juntos).
       */
      change(message: Extract<FromWebview, { kind: 'change' }>, external: boolean, folders?: FolderKeys): Promise<void>;
}

/** Vista del panel de estilos en la barra lateral derecha (ver package.json, `techArchitect.styles`). */
export const STYLES_VIEW = 'techArchitect.styles';
/**
 * Vistas de la barra izquierda (contenedor TechArchitect de la barra de actividades) y su modo en `<vscode-panel view>`.
 * Sin paleta de elementos: arrastrar elementos al lienzo es solo del editor web (VS Code no pasa el arrastre entre paneles).
 */
export const PANEL_VIEWS = {
      'techArchitect.views': 'views',
} as const;
const VIEW_STATE_KEY = 'techArchitect.viewState';

/**
 * Editor de texto personalizado para `*.<tipo>.tad` y `*.tadiagram`: el documento de texto de VS Code es la fuente
 * de verdad (guardar, deshacer, rehacer, "archivo modificado" y edición como texto funcionan como en
 * cualquier archivo). El webview dibuja el diagrama con el lienzo de TechArchitect y devuelve los
 * cambios hechos en él, que se aplican al documento con un WorkspaceEdit.
 *
 * Con `"source"` el código viene de archivos .sql (ver sql-source.ts): se vigilan y, si es uno solo,
 * los cambios del lienzo en el esquema se escriben en ese .sql.
 */
export class DiagramEditorProvider implements vscode.CustomTextEditorProvider {
      static readonly viewType = 'techArchitect.diagram';

      /** El editor abierto de ese diagrama, si lo hay. */
      panelOf(uri: vscode.Uri): vscode.WebviewPanel | undefined {
            return [...this.sessions].find(session => session.document.uri.toString() === uri.toString())?.panel;
      }
      /** "Reabrir con → Código del diagrama": el código con el editor del proyecto (su resaltado y reglas). */
      static readonly codeViewType = 'techArchitect.code';
      /** "Reabrir con → Estilos (JSON)": los estilos en el editor de texto de VS Code (ver styles-document.ts). */
      static readonly stylesViewType = 'techArchitect.stylesJson';

      static register(context: vscode.ExtensionContext): vscode.Disposable {
            const provider = new DiagramEditorProvider(context);
            editorProvider = provider;
            return vscode.Disposable.from(
                  vscode.window.registerCustomEditorProvider(DiagramEditorProvider.viewType, provider, {
                        webviewOptions: { retainContextWhenHidden: true },
                        supportsMultipleEditorsPerDocument: true,
                  }),
                  vscode.window.registerCustomEditorProvider(DiagramEditorProvider.codeViewType, {
                        resolveCustomTextEditor: (document, panel) => provider.resolveEditor(document, panel, 'code'),
                  }, { webviewOptions: { retainContextWhenHidden: true }, supportsMultipleEditorsPerDocument: true }),
                  vscode.window.registerCustomEditorProvider(DiagramEditorProvider.stylesViewType, {
                        resolveCustomTextEditor: (document, panel) => provider.openStylesInstead(document, panel),
                  }, { supportsMultipleEditorsPerDocument: true }),
                  vscode.window.tabGroups.onDidChangeTabs(event => provider.catchDroppedTabs(event.opened)),
                  vscode.commands.registerCommand('techArchitect.projects.addToDiagram', (uri?: vscode.Uri, uris?: vscode.Uri[]) => {
                        const items = uris?.length ? uris : uri ? [uri] : [];
                        if (items.length) return provider.addToFolderDiagram(items);
                  }),
                  vscode.commands.registerCommand('techArchitect.diagram.openCode', (uri?: vscode.Uri) => {
                        const target = uri ?? provider.active()?.document.uri;
                        if (!target) { void vscode.window.showInformationMessage('Abre un diagrama para ver su código.'); return; }
                        return vscode.commands.executeCommand('vscode.openWith', target, DiagramEditorProvider.codeViewType, vscode.ViewColumn.Beside);
                  }),
                  vscode.commands.registerCommand('techArchitect.diagram.openStyles', (uri?: vscode.Uri) => {
                        const target = uri ?? provider.active()?.document.uri;
                        if (!target) { void vscode.window.showInformationMessage('Abre un diagrama para ver sus estilos.'); return; }
                        return StylesDocuments.open(target);
                  }),
                  vscode.window.registerWebviewViewProvider(STYLES_VIEW, { resolveWebviewView: view => provider.resolveSideView(view, 'vscode-styles') }, {
                        webviewOptions: { retainContextWhenHidden: true },
                  }),
                  ...Object.keys(PANEL_VIEWS).map(id => vscode.window.registerWebviewViewProvider(id, { resolveWebviewView: view => provider.resolveSideView(view, 'vscode-panel') }, {
                        webviewOptions: { retainContextWhenHidden: true },
                  })),
                  vscode.commands.registerCommand('techArchitect.diagram.selectTheme', () => provider.selectTheme()),
                  vscode.commands.registerCommand('techArchitect.diagram.linkSql', (uri?: vscode.Uri) => provider.linkSql(uri)),
                  vscode.commands.registerCommand('techArchitect.diagram.unlinkSql', (uri?: vscode.Uri) => provider.unlinkSql(uri)),
                  vscode.commands.registerCommand('techArchitect.diagram.applySql', (uri?: vscode.Uri) => provider.applySql(uri)),
                  vscode.commands.registerCommand('techArchitect.diagram.createFolders', () => { const panel = provider.active()?.panel; if (panel) void panel.webview.postMessage({ kind: 'runAction', id: 'createFolders' } satisfies ToWebview); }),
                  vscode.commands.registerCommand('techArchitect.diagram.languages', (uri?: vscode.Uri) => provider.chooseLanguages(uri)),
                  vscode.commands.registerCommand('techArchitect.diagram.createClasses', (uri?: vscode.Uri) => provider.createClasses(uri)),
                  vscode.commands.registerCommand('techArchitect.diagram.discardSql', (uri?: vscode.Uri) => provider.discardSql(uri)),
                  vscode.commands.registerCommand('techArchitect.diagram.linkFolder', (uri?: vscode.Uri) => provider.linkFolder(uri)),
                  vscode.commands.registerCommand('techArchitect.diagram.unlinkFolder', (uri?: vscode.Uri) => provider.unlinkFolder(uri)),
            );
      }

      private readonly sessions = new Set<Session>();
      /** Diagrama que muestran los paneles laterales: el último editor de diagrama activo. */
      private current?: Session;
      /** Paneles laterales abiertos (estilos a la derecha; código, estilos y vistas a la izquierda). */
      private readonly sideViews = new Set<vscode.WebviewView>();

      private constructor(private readonly context: vscode.ExtensionContext) {}

      active(): Session | undefined {
            return [...this.sessions].find(session => session.panel.active);
      }

      private setCurrent(session: Session | undefined): void {
            if (this.current === session) return;
            this.current = session;
            this.pushSide();
      }

      /** Envía a los paneles laterales (o a uno) el documento y la selección del diagrama actual. */
      private pushSide(only?: vscode.WebviewView): void {
            const session = this.current;
            for (const view of only ? [only] : this.sideViews) {
                  if (!session?.shown) { void view.webview.postMessage({ kind: 'none' } satisfies ToWebview); continue; }
                  void view.webview.postMessage(session.shown);
                  void view.webview.postMessage({ kind: 'selection', selection: session.selection ?? null } satisfies ToWebview);
            }
      }

      /** A todos los paneles laterales (p. ej. el documento nuevo del diagrama actual). */
      private toSide(message: ToWebview): void {
            for (const view of this.sideViews) void view.webview.postMessage(message);
      }

      private viewState(): ViewState {
            return this.context.globalState.get<ViewState>(VIEW_STATE_KEY) ?? {};
      }

      /** Opciones de vista cambiadas en un webview: se guardan y se pasan a todos los demás. */
      private async shareViewState(state: ViewState): Promise<void> {
            await this.context.globalState.update(VIEW_STATE_KEY, state);
            const message: ToWebview = { kind: 'viewState', state };
            for (const session of this.sessions) void session.panel.webview.postMessage(message);
            this.toSide(message);
      }

      /**
       * Panel lateral: el panel de propiedades del editor web a la derecha (`vscode-styles`) o una de las
       * vistas de la izquierda (`vscode-panel`: código, estilos y vistas), siempre para el diagrama activo. Sus cambios se aplican
       * al documento como los del lienzo.
       */
      resolveSideView(view: vscode.WebviewView, root: 'vscode-styles' | 'vscode-panel'): void {
            const media = vscode.Uri.joinPath(this.context.extensionUri, 'media', 'webview');
            view.webview.options = { enableScripts: true, localResourceRoots: [media] };
            const mode = (PANEL_VIEWS as Record<string, string>)[view.viewType];
            view.webview.html = this.html(view.webview, media, root, mode);
            this.sideViews.add(view);
            if (mode === 'views') trackViewsPanel(view);
            view.webview.onDidReceiveMessage(async (message: FromWebview) => {
                  if (message.kind === 'ready') {
                        this.current ??= this.active();
                        void view.webview.postMessage({ kind: 'viewState', state: this.viewState() } satisfies ToWebview);
                        this.pushSide(view);
                        return;
                  }
                  if (message.kind === 'viewState') { await this.shareViewState(message.state); return; }
                  if (message.kind === 'hostAction' && message.id === 'projectsFilter') { await vscode.commands.executeCommand('techArchitect.projects.filter'); return; }
                  if (message.kind === 'change' && this.current) await this.current.change(message, true);
            });
            view.onDidDispose(() => this.sideViews.delete(view));
      }

      /** Claves de contexto para los menús: si el editor activo es un diagrama SQL y si está vinculado. */
      private updateContext(): void {
            const session = this.active();
            const type = session && diagramType(session.document);
            void vscode.commands.executeCommand('setContext', 'techArchitect.diagram.isSql', !!type && SQL_TYPES.includes(type));
            void vscode.commands.executeCommand('setContext', 'techArchitect.diagram.linked', !!session?.linked);
            void vscode.commands.executeCommand('setContext', 'techArchitect.diagram.isFolder', type === FOLDER_TYPE);
            void vscode.commands.executeCommand('setContext', 'techArchitect.diagram.isClass', type === 'class');
            void vscode.commands.executeCommand('setContext', 'techArchitect.diagram.folderLinked', !!session && type === FOLDER_TYPE && !!rootEntry(parseObject(session.document.getText()) ?? {}));
            // Un diagrama del proyecto (en .tad) ya está unido a su carpeta real.
            void vscode.commands.executeCommand('setContext', 'techArchitect.diagram.inProject', !!session && insideTad(session.document.uri));
            // Cambios del lienzo aún no escritos en el .sql vinculado: botones Aplicar / Descartar.
            void vscode.commands.executeCommand('setContext', 'techArchitect.diagram.pendingSql', !!session?.linked && pendingOf(session.document) !== undefined);
      }

      private async selectTheme(): Promise<void> {
            const panel = this.active()?.panel;
            const themes = this.active()?.themes;
            if (!panel || !themes) { void vscode.window.showInformationMessage('Abre un diagrama para elegir su tema.'); return; }
            const item = (option: ThemeOption): vscode.QuickPickItem & { code?: string } => ({
                  label: option.name, code: option.code, description: option.code === themes.current ? 'actual' : undefined,
            });
            const items: (vscode.QuickPickItem & { code?: string })[] = [
                  { label: 'Según VS Code', kind: vscode.QuickPickItemKind.Separator }, ...themes.options.filter(option => option.type === 'auto').map(item),
                  { label: 'Claros', kind: vscode.QuickPickItemKind.Separator }, ...themes.options.filter(option => option.type === 'light').map(item),
                  { label: 'Oscuros', kind: vscode.QuickPickItemKind.Separator }, ...themes.options.filter(option => option.type === 'dark').map(item),
            ];
            const picked = await vscode.window.showQuickPick(items, { placeHolder: 'Tema del diagrama' });
            if (picked?.code) void panel.webview.postMessage({ kind: 'setTheme', code: picked.code } satisfies ToWebview);
      }

      resolveCustomTextEditor(document: vscode.TextDocument, panel: vscode.WebviewPanel): void {
            this.resolveEditor(document, panel, 'diagram');
      }

      /** "Reabrir con → Estilos (JSON)": se abre el archivo virtual de estilos en su lugar y se cierra este editor. */
      async openStylesInstead(document: vscode.TextDocument, panel: vscode.WebviewPanel): Promise<void> {
            panel.webview.html = '<!doctype html><html><body style="font-family: var(--vscode-font-family); padding: 16px; color: var(--vscode-descriptionForeground)">Abriendo los estilos…</body></html>';
            await StylesDocuments.open(document.uri, panel.viewColumn ?? vscode.ViewColumn.Active);
            panel.dispose();
      }

      /**
       * Editor de un diagrama: el lienzo (`diagram`) o su código con el editor del proyecto (`code`). Los dos
       * leen y escriben el mismo documento, así que se pueden tener abiertos lado a lado.
       */
      resolveEditor(document: vscode.TextDocument, panel: vscode.WebviewPanel, mode: 'diagram' | 'code'): void {
            const media = vscode.Uri.joinPath(this.context.extensionUri, 'media', 'webview');
            panel.webview.options = { enableScripts: true, localResourceRoots: [media] };
            panel.webview.html = mode === 'code' ? this.html(panel.webview, media, 'vscode-panel', 'code') : this.html(panel.webview, media);

            /** Texto que acaba de escribir este editor: no se reenvía al lienzo que lo produjo. */
            let written: string | undefined;
            let sequence = 0;
            let watched = '';
            let watchers: vscode.Disposable[] = [];
            let warnedReadonly = false;
            const watch = (linked: LinkedSource | undefined) => {
                  const key = linked?.patterns.map(pattern => `${pattern.baseUri.toString()}|${pattern.pattern}`).join('\n') ?? '';
                  if (key === watched) return;
                  watched = key;
                  watchers.forEach(watcher => watcher.dispose());
                  watchers = (linked?.patterns ?? []).map(pattern => {
                        const watcher = vscode.workspace.createFileSystemWatcher(pattern);
                        const refresh = () => void session.send(true);
                        return vscode.Disposable.from(watcher, watcher.onDidChange(refresh), watcher.onDidCreate(refresh), watcher.onDidDelete(refresh));
                  });
            };

            let folderDiagramsAt = 0;
            /** Lo que el lienzo pidió buscar en el disco ("Resaltar lo que no está en el proyecto"): se repite al cambiar el disco. */
            let checked: readonly { id: string; names: string[] }[] = [];
            const checkEntries = async () => {
                  if (!checked.length) return;
                  const asked = checked;
                  const ids = await missingEntriesOf(document, asked);
                  if (asked === checked) void panel.webview.postMessage({ kind: 'missingEntries', ids } satisfies ToWebview);
            };
            const session: Session = {
                  document, panel,
                  send: async (force = false) => {
                        const text = document.getText();
                        // Lo escribió este lienzo: no se le reenvía, pero el panel de estilos sí debe recibirlo.
                        const own = text === written && !force;
                        written = undefined;
                        const current = ++sequence;
                        const entries = sourceEntries(parseObject(text) ?? {});
                        const linked = entries ? await readLinkedSource(document.uri, entries).catch(error => ({
                              code: '', files: [], patterns: [], editable: false, error: `No se pudo leer el SQL vinculado: ${(error as Error).message}`,
                        } satisfies LinkedSource)) : undefined;
                        if (current !== sequence) return;
                        session.linked = linked;
                        watch(linked);
                        if (panel.active) this.updateContext();
                        // Vinculado a un solo .sql: lo cambiado en el lienzo y aún no aplicado ("pending") es lo que se ve.
                        const pending = linked?.editable ? pendingOf(document) : undefined;
                        session.shown = {
                              kind: 'document', text, type: typeFromFileName(document.uri),
                              linked: linked && { code: pending ?? linked.code, editable: linked.editable, files: linked.files.map(file => vscode.workspace.asRelativePath(file)), error: linked.error, pending: pending !== undefined },
                        };
                        if (!own) void panel.webview.postMessage(session.shown);
                        if (this.current === session) this.toSide(session.shown);
                        // Diagrama de carpetas: los diagramas de cada carpeta (como mucho cada 5 s).
                        if (typeFromFileName(document.uri) === 'folder' && (force || Date.now() - folderDiagramsAt > 5000)) {
                              folderDiagramsAt = Date.now();
                              void folderDiagramsOf(document).then(result => panel.webview.postMessage({ kind: 'folderDiagrams', ...result } satisfies ToWebview), () => undefined);
                        }
                  },
                  change: async (message, external, folders) => {
                        const linked = session.linked;
                        // Con un solo .sql, el cambio queda pendiente en el diagrama ("pending") hasta "Aplicar cambios" (ver
                        // applyChange); con varios, el esquema solo se edita en ellos.
                        if (linked && !linked.editable && message.code !== undefined && message.code !== linked.code) {
                              if (!warnedReadonly) void vscode.window.showInformationMessage('El esquema viene de varios archivos .sql: edítalo en ellos. En el diagrama solo se guardan posiciones y tema.');
                              warnedReadonly = true;
                              await session.send(true);
                        }
                        // Se marca antes de aplicar: onDidChangeTextDocument llega durante applyEdit. Un cambio de
                        // un panel lateral no se marca: el lienzo tiene que recibirlo.
                        // Diagrama de carpetas: lo que se acaba de expandir muestra sus subcarpetas con su contenido.
                        const filled = await this.fillExpanded(document, message.code);
                        if (filled !== undefined) message = { ...message, code: filled };
                        const keys = await this.folderKeys(document, message, folders);
                        await this.applyChange(document, message, linked, text => { if (!external) written = text; }, keys);
                        if (filled !== undefined) await session.send(true);
                        if (folderOpsOf(message.folderOps).length) this.offerFolderOps(session);
                  },
            };
            this.sessions.add(session);

            const subscriptions = [
                  vscode.workspace.onDidChangeTextDocument(event => {
                        if (!event.contentChanges.length) return;
                        const uri = event.document.uri.toString();
                        if (uri === document.uri.toString()) void session.send();
                        else if (session.linked?.files.some(file => file.toString() === uri)) void session.send(true);
                  }),
                  panel.onDidChangeViewState(() => { if (panel.active) { this.updateContext(); this.setCurrent(session); } }),
                  panel.webview.onDidReceiveMessage(async (message: FromWebview) => {
                        if (message.kind === 'ready') {
                              written = undefined;
                              void panel.webview.postMessage({ kind: 'viewState', state: this.viewState() } satisfies ToWebview);
                              await session.send(true);
                              if (panel.active || !this.current) this.setCurrent(session); else this.pushSide();
                              const focus = pendingFocus.get(document.uri.toString());
                              if (focus) { pendingFocus.delete(document.uri.toString()); void panel.webview.postMessage({ kind: 'focusNode', nodeId: focus } satisfies ToWebview); }
                              return;
                        }
                        if (message.kind === 'viewState') { await this.shareViewState(message.state); return; }
                        if (message.kind === 'selection') {
                              session.selection = message.selection;
                              if (this.current === session) this.toSide({ kind: 'selection', selection: message.selection });
                              return;
                        }
                        if (message.kind === 'themes') { session.themes = { current: message.current, options: message.options }; return; }
                        if (message.kind === 'openNode') { await this.openNode(document, message.names, message.reveal, message.id); return; }
                        if (message.kind === 'hostAction') {
                              if (message.id === 'addAll') await this.addAll(session);
                              else if (message.id === 'refreshFromCode') await this.refreshFromCode(session);
                              else if (message.id === 'applySql') await this.applySql(document.uri);
                              else if (message.id === 'discardSql') await this.discardSql(document.uri);
                              else if (message.id === 'languages') await this.chooseLanguages(document.uri);
                              else if (message.id === 'createClasses') await this.createClasses(document.uri);
                              else if (message.id === 'createFolders') await this.createFolders(session, message.data);
                              else if (message.id === 'compactDeep') await this.compactDeep(session, message.data);
                              else if (message.id === 'addParentFolder') await this.addParentFolder(session, message.data);
                              else if (message.id === 'addMissingFolders' || message.id === 'addMissingEntries') await this.addMissingEntries(session, message.data, message.id === 'addMissingFolders');
                              else if (message.id === 'linkedDiagram') await this.linkedDiagram(session, message.data);
                              else if (message.id === 'refreshFolder') await this.refreshFolderNode(session, message.data);
                              else if (message.id === 'openDiagram') { const uri = (message.data as { uri?: unknown } | undefined)?.uri; if (typeof uri === 'string') await openDiagramAt(vscode.Uri.parse(uri)); }
                              else if (message.id === 'classMethods') await this.classMethodsOf(session, message.data);
                              else if (message.id === 'createMethod') await this.createMessageMethod(session, message.data);
                              else if (message.id === 'missingEntries') { checked = entriesOf(message.data); await checkEntries(); }
                              else if (message.id === 'folderDiagrams') void session.panel.webview.postMessage({ kind: 'folderDiagrams', ...await folderDiagramsOf(session.document) } satisfies ToWebview);
                              else if (message.id === 'syncMembers') await this.syncMembers(session, message.data);
                              else if (message.id === 'openClass') await this.openClass(session, message.data);
                              else if (message.id === 'openCodeLink') await this.openCodeLink(session, message.data);
                              else if (message.id === 'openUseCase') await this.openUseCase(session, message.data);
                              else if (message.id === 'applyFolders') await this.applyFolders(session);
                              else if (message.id === 'discardFolders') await this.discardFolders(session);
                              return;
                        }
                        if (message.kind === 'log') { log.info(`[${path.posix.basename(document.uri.path)}] ${message.message}`); return; }
                        if (message.kind === 'linkFiles') {
                              log.info(`[${path.posix.basename(document.uri.path)}] soltado: rutas=${JSON.stringify(message.uris)} desdeProyectos=${message.fromProjects} recientes=${JSON.stringify(recentProjectsDrag().map(uri => uri.fsPath))}`);
                              // La misma ruta puede llegar en varios formatos del arrastre (otra codificación): una vez.
                              let uris = uniqueUris(message.uris.map(uri => vscode.Uri.parse(uri)));
                              // Varios arrastrados desde Proyectos: VS Code puede pasar solo uno; se usan todos los arrastrados.
                              if (uris.length && draggedFromProjects(uris)) { uris = withDragged(uris); consumeProjectsDrag(); }
                              // Soltado sin rutas en un diagrama de carpetas: viene de "Proyectos", que guarda lo arrastrado.
                              if (!uris.length && addsDropped(document)) {
                                    uris = recentProjectsDrag();
                                    consumeProjectsDrag();
                                    if (!uris.length) { void vscode.window.showInformationMessage('Arrastra carpetas o archivos desde Proyectos (TechArchitect) o el explorador y suéltalos con Shift.'); return; }
                              }
                              if (!uris.length) return;
                              // En un diagrama de carpetas o UML lo soltado (desde Proyectos o desde el explorador) se añade
                              // como elementos; vincular la carpeta del proyecto se hace con "Vincular carpeta…".
                              const add = addsDropped(document);
                              log.info(`  → ${add ? 'añadir al diagrama' : diagramType(document) === FOLDER_TYPE ? 'vincular carpeta' : 'vincular SQL'}: ${uris.map(uri => uri.fsPath).join(', ')}`);
                              if (add) await this.addDropped(uris, session, message.ganttBefore);
                              else if (diagramType(document) === FOLDER_TYPE) await this.linkFolder(document.uri, uris);
                              else await this.linkSql(document.uri, uris);
                              return;
                        }
                        // Borrar el último elemento deja el diagrama vacío sin preguntar (se deshace con Ctrl+Z).
                        if (message.kind === 'change') await session.change(message, false);
                  }),
            ];
            panel.onDidDispose(() => {
                  this.sessions.delete(session);
                  if (this.current === session) { this.current = undefined; this.setCurrent(this.active() ?? [...this.sessions].at(-1)); this.pushSide(); }
                  watchers.forEach(watcher => watcher.dispose());
                  subscriptions.forEach(subscription => subscription.dispose());
                  this.updateContext();
            });
            // Secuencia y comunicación: sus mensajes vinculados a un método, al día con el código al abrir.
            void syncDiagramWithCode(document).catch(error => log.warn(`Métodos vinculados: ${error}`));
            // Diagrama de carpetas: lo creado o borrado en el disco entra o sale solo de las carpetas que ya muestra.
            if (diagramType(document) === FOLDER_TYPE) {
                  const json = parseObject(document.getText()) ?? {};
                  const base = folderRoot(document.uri, json) ?? realOf(vscode.Uri.joinPath(document.uri, '..'));
                  const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(base, '**/*'), false, true, false);
                  let timer: ReturnType<typeof setTimeout> | undefined;
                  let checkTimer: ReturnType<typeof setTimeout> | undefined;
                  const changed = (uri: vscode.Uri) => {
                        clearTimeout(checkTimer);
                        checkTimer = setTimeout(() => void checkEntries(), 500);
                        if (/\/(?:\.tad|\.git|node_modules|target|build|dist|out)(?:\/|$)/.test(uri.path) || isDiagramEntry(path.posix.basename(uri.path))) return;
                        clearTimeout(timer);
                        timer = setTimeout(() => void (async () => {
                              const current = parseObject(document.getText());
                              if (!current || typeof current['code'] !== 'string') return;
                              const root = folderRoot(document.uri, current) ?? base;
                              const next = await syncFoldersWithDisk(current['code'], root, folderLinksOf(current, root), folderHiddenOf(current));
                              if (next === undefined) return;
                              log.info(`[${path.posix.basename(document.uri.path)}] carpetas actualizadas con el disco (${vscode.workspace.asRelativePath(uri)})`);
                              await session.change({ kind: 'change', code: next }, true);
                        })(), 700);
                  };
                  // Los diagramas de cada carpeta ("Ver diagramas en las carpetas"): al crear, borrar o renombrar uno (en la
                  // carpeta o en su espejo de `.tad`), la lista se vuelve a leer.
                  const diagramWatcher = vscode.workspace.createFileSystemWatcher('**/*.{tad,tadiagram}', false, true, false);
                  let diagramsTimer: ReturnType<typeof setTimeout> | undefined;
                  const diagramsChanged = (uri: vscode.Uri) => {
                        if (uri.toString() === document.uri.toString()) return;
                        clearTimeout(diagramsTimer);
                        diagramsTimer = setTimeout(() => void postFolderDiagrams(document, panel), 500);
                  };
                  const folderWatch = vscode.Disposable.from(watcher, watcher.onDidCreate(changed), watcher.onDidDelete(changed),
                        diagramWatcher, diagramWatcher.onDidCreate(diagramsChanged), diagramWatcher.onDidDelete(diagramsChanged));
                  panel.onDidDispose(() => { clearTimeout(timer); clearTimeout(checkTimer); clearTimeout(diagramsTimer); folderWatch.dispose(); });
            }
            if (panel.active) { this.updateContext(); this.setCurrent(session); }
      }

      /** Escribe en el documento el código, los estilos y el tema del lienzo; conserva el resto de claves. */
      private async applyChange(document: vscode.TextDocument, change: Extract<FromWebview, { kind: 'change' }>, linked: LinkedSource | undefined, writing: (text: string) => void, folders?: FolderKeys): Promise<void> {
            const current = parseObject(document.getText());
            if (!current) {
                  void vscode.window.showWarningMessage('El archivo no es un JSON válido: corrígelo como texto antes de editar el diagrama.');
                  return;
            }
            let next = { ...current };
            // Una carpeta con su propio diagrama lo conserva al moverla o renombrarla.
            if (change.code !== undefined && typeof current['code'] === 'string') next = withLinkedDiagrams(next, trackLinkedDiagrams(current['code'], change.code, linkedDiagramsOf(current)));
            if (change.theme !== undefined) next['theme'] = change.theme;
            // Enrutamiento de relaciones elegido en el panel de estilos (sin él, el del tipo de diagrama).
            if (change.routing !== undefined) next['relationshipRoutingMode'] = change.routing;
            // Vinculado: el código vive en el .sql, no se copia al diagrama. Con un solo .sql, lo distinto queda
            // pendiente ("pending") hasta "Aplicar cambios"; si vuelve a ser igual al .sql, deja de estarlo.
            if (!linked && change.code !== undefined) next['code'] = change.code;
            if (linked?.editable && change.code !== undefined) {
                  if (change.code === linked.code) delete next['pending'];
                  else next['pending'] = change.code;
            }
            if (change.styles !== undefined && change.styles !== null) next['styles'] = change.styles;
            // Crear carpeta padre / quitar carpeta en el lienzo: en el proyecto queda pendiente hasta aplicarlo.
            const ops = folderOpsOf(change.folderOps);
            if (ops.length) next['pendingFolders'] = [...folderOpsOf(current['pendingFolders']), ...ops];
            if (folders?.folderLinks) next['folderLinks'] = folders.folderLinks;
            if (folders?.folderHidden) {
                  if (Object.keys(folders.folderHidden).length) next['folderHidden'] = folders.folderHidden; else delete next['folderHidden'];
            }
            await replaceDocument(document, next, writing);
      }

      /**
       * Diagrama de carpetas: los vínculos y lo oculto que quedan con este cambio del código. Lo que se quita del diagrama
       * y sigue en el disco queda oculto (la sincronización no lo repone); una carpeta padre recién agregada se vincula a
       * la real y muestra solo lo que tiene.
       */
      private async folderKeys(document: vscode.TextDocument, message: Extract<FromWebview, { kind: 'change' }>, folders?: FolderKeys): Promise<FolderKeys | undefined> {
            if (message.code === undefined || diagramType(document) !== FOLDER_TYPE) return folders;
            const json = parseObject(document.getText());
            if (!json) return folders;
            const before = typeof json['code'] === 'string' ? json['code'] : '';
            const base = folderRoot(document.uri, json) ?? realOf(vscode.Uri.joinPath(document.uri, '..'));
            const stored = json['folderLinks'] && typeof json['folderLinks'] === 'object' ? json['folderLinks'] as Record<string, unknown> : {};
            let links = folders?.folderLinks;
            let hidden = folders?.folderHidden ?? folderHiddenOf(json);
            for (const parent of (message.folderParents ?? []) as { nodeId?: unknown; folderId?: unknown; path?: unknown }[]) {
                  if (typeof parent?.nodeId !== 'string' || typeof parent.folderId !== 'string' || typeof parent.path !== 'string') continue;
                  links = { ...(links ?? stored) };
                  delete links[parent.nodeId];
                  // En la raíz real no hace falta vínculo: se encuentra por su nombre (la propia base sí: dentro puede haber una igual).
                  if (parent.path.includes('/') || parent.path === '.') links[parent.folderId] = parent.path;
                  hidden = { ...hidden, [parent.path]: '*' };
            }
            if (message.code === before && !links && !folders?.folderHidden) return undefined;
            const after = { ...json, code: message.code, folderLinks: links ?? stored };
            const tracked = await trackHidden(before, message.code, hidden, base, folderLinksOf(after, base)).catch(error => { log.warn(`Carpetas ocultas: ${error}`); return undefined; });
            return { folderLinks: links, folderHidden: tracked ?? hidden };
      }

      /**
       * Añade carpetas (reducidas, con su contenido como lista) y archivos al diagrama de carpetas: al soltado,
       * o al activo o abierto si viene del menú de Proyectos. Van dentro de la carpeta del diagrama que
       * corresponde a su ruta (desde la carpeta vinculada o la del espacio de trabajo).
       */
      /** Lo soltado desde Proyectos sobre un diagrama, a la espera de juntarlo en un solo cambio. */
      private dropped?: { session: Session; uris: vscode.Uri[]; timer: ReturnType<typeof setTimeout> };

      /**
       * VS Code no pasa al lienzo (un webview) lo que se arrastra desde una vista de árbol: al soltarlo
       * sobre el editor, lo abre en una pestaña. Si esa pestaña es justo lo que se acaba de arrastrar
       * desde Proyectos y se abrió en el grupo de un diagrama de carpetas o UML, se cierra en el acto (sin
       * esperar, para que apenas se vea) y lo arrastrado se añade al diagrama.
       */
      catchDroppedTabs(opened: readonly vscode.Tab[]): void {
            for (const tab of opened) {
                  const uri = tab.input instanceof vscode.TabInputText || tab.input instanceof vscode.TabInputCustom ? tab.input.uri : undefined;
                  // Solo justo después de arrastrar (soltar abre la pestaña en el acto): más tarde es un clic para abrirlo.
                  if (!uri || !draggedFromProjects([uri], 10_000)) continue;
                  // El diagrama donde se soltó es el que estaba activo (el último enfocado); no otro del mismo grupo.
                  const accepts = (candidate: Session) => candidate.panel.viewColumn === tab.group.viewColumn && addsDropped(candidate.document) && candidate.document.uri.toString() !== uri.toString();
                  const session = this.current && accepts(this.current) ? this.current : [...this.sessions].find(accepts);
                  if (!session) { log.info(`Pestaña de ${uri.fsPath}: no hay diagrama de carpetas ni UML en ese grupo`); continue; }
                  if (this.dropped && this.dropped.session !== session) continue;
                  log.info(`Soltado en ${path.posix.basename(session.document.uri.path)}: ${uri.fsPath}`);
                  void Promise.resolve(vscode.window.tabGroups.close(tab, true)).catch(error => log.warn(`No se pudo cerrar la pestaña: ${error}`));
                  session.panel.reveal(session.panel.viewColumn);
                  this.dropped ??= { session, uris: [], timer: setTimeout(() => undefined, 0) };
                  this.dropped.uris.push(uri);
                  clearTimeout(this.dropped.timer);
                  // Varios elementos soltados abren varias pestañas seguidas: se juntan en un solo cambio.
                  this.dropped.timer = setTimeout(() => void this.finishDrop(), 120);
            }
      }

      private async finishDrop(): Promise<void> {
            const drop = this.dropped;
            this.dropped = undefined;
            // El arrastre se gasta al soltarlo; si no, el siguiente clic que abra el archivo también se cerraría.
            // Con varios arrastrados VS Code abre solo algunas pestañas (las carpetas, ninguna): entran todos los arrastrados.
            const uris = drop ? withDragged(drop.uris) : [];
            consumeProjectsDrag();
            if (drop) await this.addDropped(uris, drop.session);
      }

      /** Lo soltado sobre un diagrama: en uno de carpetas, carpetas y archivos; en uno UML, archivos como elementos. */
      private async addDropped(uris: vscode.Uri[], session: Session, ganttBefore?: string | null): Promise<void> {
            // Un elemento de otro diagrama (clase, componente…) solo entra en los UML: ahí pasa a ser un nodo del proyecto.
            if (!isUmlDropType(diagramType(session.document) ?? '')) uris = uris.filter(uri => !uri.fragment || /\.use-case\.tad$/i.test(uri.path));
            if (!uris.length) return;
            if (diagramType(session.document) === FOLDER_TYPE) await this.addToFolderDiagram(uris, session);
            else if (diagramType(session.document) === 'gantt') await this.addToGanttDiagram(uris, session, ganttBefore ?? null);
            else if (diagramType(session.document) === 'activity') await this.addToActivityDiagram(uris, session);
            else await this.addToUmlDiagram(uris, session);
      }

      /** Gantt: cada caso de uso soltado (o los de un sistema) entra como sección vinculada, donde se soltó. */
      private async addToGanttDiagram(items: vscode.Uri[], session: Session, before: string | null): Promise<void> {
            const cases = (await Promise.all(items.map(item => droppedUseCases(item).catch(() => [])))).flat();
            if (!cases.length) { void vscode.window.showInformationMessage('En un diagrama de Gantt solo entran casos de uso (o un sistema con los suyos): arrástralos desde Proyectos, dentro de un diagrama de casos de uso.'); return; }
            const current = parseObject(session.document.getText());
            if (!current) { void vscode.window.showWarningMessage('El diagrama no es un JSON válido: corrígelo como texto antes de añadirle secciones.'); return; }
            const code = typeof current['code'] === 'string' ? current['code'] : '';
            const result = addGanttUseCaseSections(code, cases, before);
            log.info(`  gantt: secciones [${result.added.join(', ')}] antes de ${before ?? '(al final)'}; ya estaban [${result.skipped.join(', ')}]`);
            if (result.code !== code) await session.change({ kind: 'change', code: result.code }, true);
            if (result.skipped.length) void vscode.window.showInformationMessage(`Ya tenía su sección: ${result.skipped.join(', ')}.`);
      }

      /** Clic con la rueda en una sección vinculada a un caso de uso: su fuente de verdad (nunca su instancia de "Nodos") o, si es de un diagrama, ese diagrama en él. */
      private async openUseCase(session: Session, data: unknown): Promise<void> {
            const info = data as { diagram?: unknown; id?: unknown } | undefined;
            if (typeof info?.id !== 'string') return;
            const node = await generalUseCase(info.id, session.document.uri);
            log.info(`Rueda en la sección de ${info.id}${typeof info.diagram === 'string' ? ` (${info.diagram})` : ''}: ${node ? vscode.workspace.asRelativePath(node) : 'sin caso general'}`);
            const source = await sourceNodeOf({ id: info.id }, session.document.uri) ?? await sourceNodeOf({ id: info.id, kind: 'usecaseBusiness' }, session.document.uri);
            if (source) { await openUseCaseSource(source, session.document.uri); return; }
            if (node) {
                  const useCase = (await readCode(node)).code.split(/\r?\n/).map(useCaseOfLine).find(item => !!item);
                  await openUseCaseSource(useCase ?? { id: info.id, label: info.id }, session.document.uri);
                  return;
            }
            const diagram = typeof info.diagram === 'string' ? await findUseCaseDiagram(info.diagram, session.document.uri) : undefined;
            if (diagram) { await openDiagramAt(diagram, info.id); return; }
            void vscode.window.showInformationMessage(`No se encontró el caso de uso ${info.id}${typeof info.diagram === 'string' ? ` en ${info.diagram}.use-case.tad` : ' en "Casos de uso" del proyecto'}.`);
      }

      /** Actividades: cada clase soltada entra como carril, como actividad de uno de sus métodos, o las dos (se pregunta). */
      private async addToActivityDiagram(items: vscode.Uri[], session: Session): Promise<void> {
            const skipped: string[] = [];
            for (const item of items) {
                  const found = await droppedClass(item).catch(() => undefined);
                  if (!found) { skipped.push(item.path.split('/').pop() ?? ''); continue; }
                  const choice = await askActivityDrop(found.name, found.methods);
                  if (!choice) continue;
                  const current = parseObject(session.document.getText());
                  if (!current) { void vscode.window.showWarningMessage('El diagrama no es un JSON válido: corrígelo como texto antes de añadirle elementos.'); return; }
                  const code = typeof current['code'] === 'string' ? current['code'] : '';
                  const result = addToActivityCode(code, choice);
                  log.info(`  actividades: añadido [${result.added.join(', ')}]`);
                  if (result.code !== code) await session.change({ kind: 'change', code: result.code }, true);
                  else void vscode.window.showInformationMessage(`${found.name} ya estaba en el diagrama así.`);
            }
            if (skipped.length) void vscode.window.showInformationMessage(`En un diagrama de actividades solo entran clases (y controles, actores, componentes…): ${skipped.join(', ')}.`);
      }

      private async addToUmlDiagram(items: vscode.Uri[], session: Session): Promise<void> {
            const type = diagramType(session.document) ?? '';
            if (!isUmlDropType(type)) return;
            // Lo que ya usa otro diagrama del proyecto se separa de él como nodo, y aquí entra ese nodo.
            const before = await elementIds(session.document.uri);
            items = await nodesForDrop(items, session.document.uri, type);
            if (!items.length) return;
            const current = parseObject(session.document.getText());
            if (!current) { void vscode.window.showWarningMessage('El diagrama no es un JSON válido: corrígelo como texto antes de añadirle elementos.'); return; }
            const code = typeof current['code'] === 'string' ? current['code'] : '';
            const result = await addToUmlCode(code, type, items, session.document.uri, languagesOf(current));
            log.info(`  añadido: [${result.added.join(', ')}] ya estaba: [${result.skipped.join(', ')}] carpetas: [${result.folders.join(', ')}]`);
            // Dónde está cada clase que entró: guardado en el diagrama, para abrirla sin buscarla (ver class-paths.ts).
            if (result.added.length && result.files.size) {
                  const stored = current[CLASS_FILES_KEY] as object | undefined;
                  await replaceDocument(session.document, { ...current, classFiles: { ...stored, ...classFilesFor(session.document.uri, result.files) } }, () => undefined);
            }
            if (result.added.length) {
                  await session.change({ kind: 'change', code: result.code }, true);
                  await connectShared(session.document.uri, [...await elementIds(session.document.uri)].filter(id => !before.has(id)));
            }
            const notes = [
                  ...(result.skipped.length ? [`Ya estaba en el diagrama: ${result.skipped.join(', ')}.`] : []),
                  ...(result.folders.length ? [`Las carpetas solo se añaden a los diagramas de carpetas (${result.folders.join(', ')}): suelta sus archivos.`] : []),
                  ...(result.ignored.length ? [`En un diagrama de casos de uso solo entran nodos UML y archivos de clase (${result.ignored.join(", ")}).`] : []),
            ];
            if (notes.length) void vscode.window.showInformationMessage(notes.join(' '));
      }

      async addToFolderDiagram(items: vscode.Uri[], target?: Session): Promise<void> {
            const sessions = [...this.sessions].filter(session => diagramType(session.document) === FOLDER_TYPE);
            const session = target ?? [this.active(), this.current, ...[...sessions].reverse()].find(candidate => candidate && sessions.includes(candidate));
            if (!session) { void vscode.window.showInformationMessage('Abre un diagrama de carpetas (*.folder.tad) para añadirle carpetas y archivos.'); return; }
            const current = parseObject(session.document.getText());
            if (!current) { void vscode.window.showWarningMessage('El diagrama no es un JSON válido: corrígelo como texto antes de añadirle carpetas.'); return; }
            const root = folderRoot(session.document.uri, current);
            const code = typeof current['code'] === 'string' ? current['code'] : '';
            // Los vínculos de lo que ya no está en el diagrama se olvidan: su id puede volver a usarse para otra carpeta.
            const before = current['folderLinks'] && typeof current['folderLinks'] === 'object' ? current['folderLinks'] as Record<string, unknown> : {};
            const stored = Object.fromEntries(Object.entries(before).filter(([id]) => new RegExp(`\\b(?:folder|package|file)\\s+${id}\\b`).test(code)));
            const result = await addToFolderCode(code, items, item => root ?? vscode.workspace.getWorkspaceFolder(item)?.uri, stored);
            // Sin carpeta vinculada las rutas se buscan junto al diagrama: la base (`.`) o lo de fuera de ella serían otras.
            if (!root) for (const [id, link] of Object.entries(result.links)) if (link === '.' || link.startsWith('../')) delete result.links[id];
            log.info(`  añadido: [${result.added.join(', ')}] ya estaba: [${result.skipped.join(', ')}] vinculado: [${Object.entries(result.links).map(([id, link]) => `${id} → ${link}`).join(', ')}]`);
            // Las sueltas en la raíz del diagrama que no están en la raíz real: su ruta real, en el diagrama (no en el código).
            const forgotten = Object.keys(stored).length !== Object.keys(before).length;
            // Las que entraron solo con lo elegido de dentro (`src` con `app`): lo demás no aparece al sincronizar.
            const partial = Object.fromEntries(result.partial.map(key => [key, '*' as const]));
            if (result.added.length) await session.change({ kind: 'change', code: result.code }, true, {
                  ...(Object.keys(result.links).length || forgotten ? { folderLinks: { ...stored, ...result.links } } : {}),
                  ...(result.partial.length ? { folderHidden: { ...folderHiddenOf(current), ...partial } } : {}),
            });
            if (result.added.length) await postFolderDiagrams(session.document, session.panel);
            if (result.skipped.length) void vscode.window.showInformationMessage(`Ya estaba en el diagrama: ${result.skipped.join(', ')}.`);
      }

      /**
       * Menú del lienzo → "Agregar todo". En un diagrama de carpetas: el contenido de su carpeta (la vinculada o,
       * en un proyecto, la real que le corresponde; si no, la del diagrama), con las carpetas comprimidas. En uno
       * de clases ("Agregar todas las clases"): las clases de esa carpeta y de las de dentro (los .java y los
       * nodos UML del proyecto).
       */
      private async addAll(session: Session): Promise<void> {
            const type = diagramType(session.document);
            const current = parseObject(session.document.getText());
            if (!current) { void vscode.window.showWarningMessage('El diagrama no es un JSON válido: corrígelo como texto antes de añadirle elementos.'); return; }
            const here = realOf(vscode.Uri.joinPath(session.document.uri, '..'));
            if (type === FOLDER_TYPE) {
                  const base = folderRoot(session.document.uri, current) ?? here;
                  const items = await folderItems(base);
                  if (!items.length) { void vscode.window.showInformationMessage(`No hay carpetas ni archivos en ${vscode.workspace.asRelativePath(base)}.`); return; }
                  const code = typeof current['code'] === 'string' ? current['code'] : '';
                  const result = await addToFolderCode(code, items, () => base, current['folderLinks'] && typeof current['folderLinks'] === 'object' ? current['folderLinks'] as Record<string, unknown> : {});
                  log.info(`Agregar todo (${vscode.workspace.asRelativePath(base)}): añadido [${result.added.join(', ')}] ya estaba [${result.skipped.join(', ')}]`);
                  if (result.added.length) await session.change({ kind: 'change', code: result.code }, true);
                  else void vscode.window.showInformationMessage('Ya estaba todo en el diagrama.');
                  return;
            }
            if (type !== 'class') return;
            // El código de los lenguajes del diagrama (todos, si no tiene): un archivo puede traer varias clases.
            const extensions = extensionsOf(languagesOf(current));
            const sources = (await vscode.workspace.findFiles(new vscode.RelativePattern(here, `**/*.{${extensions.join(',')}}`), `**/{${SKIPPED_FOLDERS.join(',')}}/**`, 2000)).filter(uri => !!languageOfFile(uri.path));
            const project = await projectOf(here);
            const nodes = project ? await vscode.workspace.findFiles(new vscode.RelativePattern(mirrorOf(project, here), `**/*${NODE_SUFFIX}`), undefined, 2000) : [];
            const classNodes = (await Promise.all(nodes.map(async node => (await readCode(node)).type === 'class' ? node : undefined))).filter((node): node is vscode.Uri => !!node);
            const byName = (a: vscode.Uri, b: vscode.Uri) => path.posix.basename(a.path).localeCompare(path.posix.basename(b.path), undefined, { numeric: true, sensitivity: 'base' });
            const items = [...sources.sort(byName), ...classNodes.sort(byName)];
            if (!items.length) { void vscode.window.showInformationMessage(`No hay clases (archivos de código ${extensions.map(extension => `.${extension}`).join(', ')} ni nodos UML) en ${vscode.workspace.asRelativePath(here)}.`); return; }
            await this.addToUmlDiagram(items, session);
      }

      /** Vincula el diagrama a archivos .sql (los elegidos, los soltados en el lienzo o los de un diálogo). */
      private async linkSql(target?: vscode.Uri, files?: vscode.Uri[]): Promise<void> {
            const diagram = target ?? this.active()?.document.uri;
            if (!diagram) { void vscode.window.showInformationMessage('Abre un diagrama ER (MySQL, PostgreSQL o SQL Server) para vincularlo.'); return; }
            const document = await vscode.workspace.openTextDocument(diagram);
            const current = parseObject(document.getText());
            if (!current) { void vscode.window.showWarningMessage('El diagrama no es un JSON válido: corrígelo como texto antes de vincularlo.'); return; }
            const type = diagramType(document);
            if (!type || !SQL_TYPES.includes(type)) { void vscode.window.showWarningMessage('Solo los diagramas ER de MySQL, PostgreSQL o SQL Server se vinculan a archivos .sql.'); return; }

            files ??= await vscode.window.showOpenDialog({
                  canSelectMany: true, openLabel: 'Vincular', title: 'Archivos SQL del diagrama',
                  defaultUri: diagram.with({ path: path.posix.dirname(diagram.path) }), filters: { SQL: ['sql'] },
            });
            if (!files?.length) return;
            const sql = files.filter(file => file.path.toLowerCase().endsWith('.sql'));
            if (sql.length !== files.length) void vscode.window.showWarningMessage('Solo se vinculan archivos .sql; el resto se ignoró.');
            if (!sql.length) return;
            sql.sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true, sensitivity: 'base' }));

            const names = sql.map(file => path.posix.basename(file.path)).join(', ');
            // Siempre se pregunta: al vincular, el diagrama pasa a dibujar el contenido de esos .sql.
            const code = typeof current['code'] === 'string' ? current['code'].trim() : '';
            const previous = sourceEntries(current);
            const withoutTables = (await Promise.all(sql.map(async file => definesTables(await readText(file).catch(() => '')) ? undefined : path.posix.basename(file.path)))).filter(Boolean);
            const detail = [
                  withoutTables.length === sql.length
                        ? `⚠ ${names} no tiene ningún CREATE TABLE (p. ej. solo INSERT de datos), así que el diagrama quedará sin tablas. Para el diagrama vincula el archivo del esquema.`
                        : withoutTables.length ? `⚠ ${withoutTables.join(', ')} no define tablas; solo se dibujan las del resto.` : '',
                  `El diagrama se volverá a dibujar con el contenido de ${names}.`,
                  previous ? `Deja de estar vinculado a ${previous.join(', ')} (ese archivo no se modifica).`
                        : code ? 'El SQL escrito ahora dentro del diagrama se reemplaza; si quieres conservarlo, cópialo antes a un archivo .sql.' : '',
                  sql.length === 1
                        ? `Mientras esté vinculado, lo que crees, cambies o borres en el diagrama se escribe en ${names}.`
                        : 'Con varios archivos, el esquema se edita en los .sql; el diagrama solo guarda posiciones y tema.',
                  'Las posiciones y el tema del diagrama se conservan.',
            ].filter(Boolean).join('\n\n');
            const answer = await vscode.window.showWarningMessage(`¿Vincular el diagrama con ${names}?`, { modal: true, detail }, 'Vincular');
            if (answer !== 'Vincular') return;
            const next = { ...current };
            delete next['code'];
            delete next['pending'];
            const sources = sql.map(file => sourcePath(diagram, file));
            next['source'] = sources.length === 1 ? sources[0] : sources;
            await this.save(document, next);
            void vscode.window.showInformationMessage(sql.length === 1
                  ? `Diagrama vinculado a ${names}: lo que cambies en el diagrama se escribe en ese archivo.`
                  : `Diagrama vinculado a ${names}: el esquema se edita en esos archivos.`);
      }

      /** Desvincula: copia el SQL actual al diagrama ("code") y quita "source"; los .sql no se tocan. */
      private async unlinkSql(target?: vscode.Uri): Promise<void> {
            const diagram = target ?? this.active()?.document.uri;
            if (!diagram) return;
            const document = await vscode.workspace.openTextDocument(diagram);
            const current = parseObject(document.getText());
            const entries = current && sourceEntries(current);
            if (!current || !entries) { void vscode.window.showInformationMessage('Este diagrama no está vinculado a archivos .sql.'); return; }
            const linked = await readLinkedSource(diagram, entries);
            const next = { ...current };
            delete next['source'];
            // Lo pendiente también se conserva: es lo que el diagrama mostraba.
            next['code'] = typeof current['pending'] === 'string' ? current['pending'] : linked.code;
            delete next['pending'];
            await this.save(document, next);
            void vscode.window.showInformationMessage(`Diagrama desvinculado: el SQL de ${linked.files.map(file => path.posix.basename(file.path)).join(', ') || 'los archivos'} se copió al diagrama y esos archivos ya no se modifican.`);
      }

      /** "Lenguajes del diagrama…" (diagramas de clases): para qué lenguajes se crean sus clases. */
      async chooseLanguages(target?: vscode.Uri): Promise<string[] | undefined> {
            const diagram = target ?? this.active()?.document.uri;
            if (!diagram) return undefined;
            const document = await vscode.workspace.openTextDocument(diagram);
            const current = parseObject(document.getText());
            if (!current) { void vscode.window.showWarningMessage('El diagrama no es un JSON válido: corrígelo como texto.'); return undefined; }
            if (diagramType(document) !== 'class') { void vscode.window.showInformationMessage('Los lenguajes son de los diagramas de clases.'); return undefined; }
            const languages = await pickLanguages(languagesOf(current));
            if (!languages) return undefined;
            await this.save(document, { ...current, languages });
            for (const session of this.sessions) if (session.document.uri.toString() === diagram.toString()) await session.send(true);
            return languages;
      }

      /**
       * "Crear clases que faltan…": las clases, interfaces, enums y records del diagrama que aún no tienen archivo
       * (en su carpeta real: la del proyecto si el diagrama está en `.tad`), en sus lenguajes. Se eligen cuáles.
       */
      async createClasses(target?: vscode.Uri): Promise<void> {
            const diagram = target ?? this.active()?.document.uri;
            if (!diagram) return;
            const document = await vscode.workspace.openTextDocument(diagram);
            const current = parseObject(document.getText());
            if (!current || diagramType(document) !== 'class') return;
            let languages = languagesOf(current);
            if (!languages.length) languages = await this.chooseLanguages(diagram) ?? [];
            if (!languages.length) return;
            if (languages.length > 1) {
                  const picked = await vscode.window.showQuickPick(CLASS_LANGUAGES.filter(language => languages.includes(language.id)).map(language => ({ label: language.label, id: language.id, picked: true })),
                        { title: 'Crear clases que faltan', placeHolder: '¿En qué lenguajes?', canPickMany: true });
                  if (!picked?.length) return;
                  languages = picked.map(item => item.id);
            }
            const folder = realOf(vscode.Uri.joinPath(diagram, '..'));
            const elements = classElements(diagramElements(typeof current['code'] === 'string' ? current['code'] : ''));
            if (!elements.length) { void vscode.window.showInformationMessage('El diagrama no tiene clases, interfaces, enums ni records.'); return; }
            const missing: (vscode.QuickPickItem & { uri: vscode.Uri; text: string })[] = [];
            for (const language of CLASS_LANGUAGES.filter(item => languages.includes(item.id))) {
                  for (const element of elements) {
                        const uri = vscode.Uri.joinPath(folder, language.file(element.id));
                        if (await vscode.workspace.fs.stat(uri).then(() => true, () => false)) continue;
                        missing.push({ label: path.posix.basename(uri.path), description: `${element.keyword} · ${language.label}`, picked: true, uri, text: classSource(language.id, element, packageOf(folder, language.id)) });
                  }
            }
            if (!missing.length) { void vscode.window.showInformationMessage(`Todas las clases ya tienen archivo en ${vscode.workspace.asRelativePath(folder)}.`); return; }
            const picked = await vscode.window.showQuickPick(missing, { title: `Crear clases que faltan en ${vscode.workspace.asRelativePath(folder)}`, placeHolder: 'Elige qué clases crear', canPickMany: true });
            if (!picked?.length) return;
            await vscode.workspace.fs.createDirectory(folder);
            for (const item of picked) await vscode.workspace.fs.writeFile(item.uri, new TextEncoder().encode(item.text));
            const open = 'Abrir';
            const answer = await vscode.window.showInformationMessage(`Creadas ${picked.length} ${picked.length === 1 ? 'clase' : 'clases'} en ${vscode.workspace.asRelativePath(folder)}.`, open);
            if (answer === open) for (const item of picked.slice(0, 10)) await vscode.window.showTextDocument(item.uri, { preview: false, preserveFocus: true });
      }

      /**
       * "Crear carpetas que faltan…" (diagrama de carpetas): las carpetas (y, si se eligen, archivos) del diagrama que
       * no existen en su carpeta real. `data`: las rutas de los nodos, de la carpeta exterior al nodo (las manda el lienzo).
       */
      private async createFolders(session: Session, data: unknown): Promise<void> {
            const current = parseObject(session.document.getText());
            if (!current || !Array.isArray(data)) return;
            const base = folderRoot(session.document.uri, current) ?? realOf(vscode.Uri.joinPath(session.document.uri, '..'));
            const links = folderLinksOf(current, base);
            const seen = new Set<string>();
            const missing: (vscode.QuickPickItem & { uri: vscode.Uri; folder: boolean })[] = [];
            for (const entry of data as { id?: unknown; names?: unknown; kind?: unknown }[]) {
                  const names = Array.isArray(entry?.names) ? entry.names.filter((name): name is string => typeof name === 'string') : [];
                  let parts = names.flatMap(name => name.split(/[\\/]+/)).map(part => part.trim()).filter(part => part && part !== '.' && part !== '..');
                  if (!parts.length || parts.some(part => part.startsWith('…') || /[:*?"<>|]/.test(part))) continue;
                  const linked = linkedPath(links, parts, typeof entry.id === 'string' ? rootIdOf(entry.id) : undefined);
                  // La carpeta exterior del diagrama puede ser la propia carpeta base (si no hay dentro otra con su nombre).
                  if (!linked && parts[0].toLowerCase() === path.posix.basename(base.path).toLowerCase()
                        && !await vscode.workspace.fs.stat(vscode.Uri.joinPath(base, parts[0])).then(() => true, () => false)) parts = parts.slice(1);
                  if (!parts.length) continue;
                  const uri = linked ?? vscode.Uri.joinPath(base, ...parts);
                  if (seen.has(uri.toString())) continue;
                  seen.add(uri.toString());
                  if (await vscode.workspace.fs.stat(uri).then(() => true, () => false)) continue;
                  const folder = entry?.kind !== 'file';
                  missing.push({ label: parts.join('/'), description: folder ? 'carpeta' : 'archivo vacío', picked: folder, uri, folder });
            }
            if (!missing.length) { void vscode.window.showInformationMessage(`Todo lo del diagrama ya existe en ${vscode.workspace.asRelativePath(base)}.`); return; }
            missing.sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true, sensitivity: 'base' }));
            const picked = await vscode.window.showQuickPick(missing, { title: `Crear lo que falta en ${vscode.workspace.asRelativePath(base)}`, placeHolder: 'Las carpetas vienen marcadas; los archivos, si los quieres, se crean vacíos', canPickMany: true });
            if (!picked?.length) return;
            for (const item of picked) {
                  if (item.folder) await vscode.workspace.fs.createDirectory(item.uri);
                  else { await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(item.uri, '..')); await vscode.workspace.fs.writeFile(item.uri, new Uint8Array()); }
            }
            void vscode.window.showInformationMessage(`Creado en ${vscode.workspace.asRelativePath(base)}: ${picked.length} ${picked.length === 1 ? 'elemento' : 'elementos'}.`);
      }

      /** Código con las subcarpetas de lo recién expandido rellenadas desde el disco; `undefined` si no cambia. */
      /** Tras crear una carpeta padre o quitar una carpeta en el lienzo: aviso (no modal) para aplicarlo ya o más tarde. */
      private offerFolderOps(session: Session): void {
            void vscode.window.showInformationMessage('El diagrama cambió. En el proyecto, el cambio de carpetas queda pendiente hasta que lo apliques (menú del lienzo).', 'Aplicar ahora', 'Más tarde')
                  .then(answer => answer === 'Aplicar ahora' ? this.applyFolders(session) : undefined);
      }

      /** "Aplicar cambios a las carpetas": hace en el disco lo pendiente, tras confirmarlo; lo que no se pudo hacer sigue pendiente. */
      private async applyFolders(session: Session): Promise<void> {
            const current = parseObject(session.document.getText());
            const ops = folderOpsOf(current?.['pendingFolders']);
            if (!current || !ops.length) { void vscode.window.showInformationMessage('No hay cambios de carpetas pendientes.'); return; }
            const code = typeof current['code'] === 'string' ? current['code'] : '';
            const base = folderRoot(session.document.uri, current) ?? vscode.workspace.getWorkspaceFolder(session.document.uri)?.uri;
            if (!base) { void vscode.window.showWarningMessage('El diagrama no está en un espacio de trabajo ni vinculado a una carpeta.'); return; }
            const answer = await vscode.window.showWarningMessage('¿Aplicar en el proyecto los cambios de carpetas del diagrama?', {
                  modal: true,
                  detail: `${ops.map(op => '• ' + describeFolderOp(op, code)).join('\n')}\n\nSe mueven carpetas y archivos como al renombrar en el explorador. No se sobrescribe nada: lo que choque con algo que ya existe no se hace.`,
            }, 'Aplicar en el proyecto');
            if (answer !== 'Aplicar en el proyecto') return;
            const result = await applyFolderOps(base, code, ops);
            const latest = parseObject(session.document.getText()) ?? current;
            const next = { ...latest };
            // Sigue pendiente lo que falló (para reintentarlo o descartarlo).
                        if (result.failed.length) next['pendingFolders'] = result.remaining; else delete next['pendingFolders'];
            await this.save(session.document, next);
            await session.send(true);
            if (result.failed.length) void vscode.window.showWarningMessage(`No se pudo aplicar: ${result.failed.join('; ')}.`);
            else void vscode.window.showInformationMessage(`Carpetas actualizadas en el proyecto: ${result.done.join('; ')}.`);
      }

      /** "Descartar cambios de carpetas": el diagrama se queda como está; el proyecto, también. */
      private async discardFolders(session: Session): Promise<void> {
            const current = parseObject(session.document.getText());
            if (!current || !('pendingFolders' in current)) return;
            const next = { ...current };
            delete next['pendingFolders'];
            await this.save(session.document, next);
            await session.send(true);
      }

      /** "Compactar hasta contenido": une la carpeta con las que siguen en el disco hasta la que tiene contenido propio. */
      /**
       * Sincronización → "Crear clase": su archivo en la carpeta del diagrama (o en la subcarpeta del paquete o
       * carpeta que la contiene en el diagrama), en los lenguajes del diagrama (Java si no tiene).
       */
      private async createClassFile(session: Session, element: DiagramElement, folders: string[]): Promise<void> {
            const json = parseObject(session.document.getText()) ?? {};
            const name = classNames(element)[0];
            const accepted = languagesOf(json).length ? languagesOf(json) : ['java'];
            // Varios lenguajes aceptados: se elige en cuál se crea (uno).
            let languages = accepted;
            if (accepted.length > 1) {
                  const picked = await vscode.window.showQuickPick(CLASS_LANGUAGES.filter(language => accepted.includes(language.id)).map(language => ({ label: language.label, description: `${language.file(name)} · ${language.kinds}`, id: language.id })),
                        { title: `Crear clase ${name}`, placeHolder: '¿En qué lenguaje?' });
                  if (!picked) return;
                  languages = [picked.id];
            }
            const folder = vscode.Uri.joinPath(realOf(vscode.Uri.joinPath(session.document.uri, '..')), ...folders.flatMap(part => part.split(/[\\/.]+/)).filter(part => part && part !== '..'));
            const shape: DiagramElement = { ...element, id: name, keyword: ['class', 'abstract class', 'interface', 'enum', 'record'].includes(element.keyword) ? element.keyword : 'class' };
            const created: vscode.Uri[] = [];
            const existing: vscode.Uri[] = [];
            for (const language of CLASS_LANGUAGES.filter(item => languages.includes(item.id))) {
                  const uri = vscode.Uri.joinPath(folder, language.file(name));
                  const other = (await findClassFile([name], session.document.uri, [language.id], true))?.uri;
                  if (other || await vscode.workspace.fs.stat(uri).then(() => true, () => false)) { existing.push(other ?? uri); continue; }
                  await vscode.workspace.fs.createDirectory(folder);
                  // Con su herencia del diagrama (`@extension Base`, `Hijo ..|> Pagable`…).
                  const source = withInheritance(language.id, classSource(language.id, shape, packageOf(folder, language.id)), name, relationsOf(typeof json['code'] === 'string' ? json['code'] : '', element.id));
                  await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(source));
                  created.push(uri);
            }
            if (created.length) await vscode.window.showTextDocument(created[0], { preview: false, preserveFocus: true });
            const open = 'Abrir';
            const text = [created.length ? `Creada ${created.map(uri => vscode.workspace.asRelativePath(uri)).join(', ')}.` : '', existing.length ? `Ya existe ${existing.map(uri => vscode.workspace.asRelativePath(uri)).join(', ')}.` : ''].filter(Boolean).join(' ');
            const answer = await vscode.window.showInformationMessage(text, ...(!created.length && existing.length ? [open] : []));
            if (answer === open) await vscode.window.showTextDocument(existing[0], { preview: false });
      }

      /** Sincronización → "Sincronizar herencia": `extends` / `implements` del archivo según las relaciones del diagrama. */
      private async syncInheritance(code: string, element: DiagramElement, file: vscode.Uri, language: string): Promise<void> {
            const where = vscode.workspace.asRelativePath(file);
            if (!['java', 'typescript', 'javascript', 'php'].includes(language)) { void vscode.window.showInformationMessage(`La herencia, por ahora, se sincroniza en Java, TypeScript, JavaScript y PHP (no en ${where}).`); return; }
            const document = await vscode.workspace.openTextDocument(file);
            const text = document.getText();
            const declared = new Set([...code.matchAll(/^\s*(?:abstract\s+)?(?:class|interface|enum|record)\s+([A-Za-z_$][\w$]*)/gm)].map(match => match[1]));
            const name = classNames(element).find(candidate => new RegExp(`\\b(?:class|interface|record|enum)\\s+${candidate}\\b`).test(text)) ?? classNames(element)[0];
            const result = rewriteInheritance(text, name, relationsOf(code, element.id), declared, language);
            if (!result) { void vscode.window.showWarningMessage(`No se encontró la declaración de ${name} en ${where}.`); return; }
            if (result.source === text) { void vscode.window.showInformationMessage(`La herencia de ${name} ya coincide con el diagrama${result.after ? ` (${result.after})` : ''}.`); return; }
            const apply = 'Aplicar';
            const answer = await vscode.window.showWarningMessage(`¿Cambiar la herencia de ${name}?`, {
                  modal: true,
                  detail: `${where}\n\nAntes: ${result.before || '(sin herencia)'}\nDespués: ${result.after || '(sin herencia)'}\n\nLos tipos de fuera del diagrama (Serializable…) se conservan. Queda sin guardar: Ctrl+Z lo deshace.`,
            }, apply);
            if (answer !== apply) return;
            const edit = new vscode.WorkspaceEdit();
            edit.replace(file, new vscode.Range(document.positionAt(0), document.positionAt(text.length)), result.source);
            if (!await vscode.workspace.applyEdit(edit)) { void vscode.window.showWarningMessage(`No se pudo cambiar ${where}.`); return; }
            await vscode.window.showTextDocument(document, { preview: false, preserveFocus: true });
      }

      /**
       * Sincronización → "Restaurar en el diagrama": vuelve a poner en el elemento los métodos y atributos de su archivo
       * que se quitaron del diagrama pero no se pueden eliminar del código (tienen lógica, se usan…).
       */
      private async restoreMembers(session: Session, code: string, element: DiagramElement, file: vscode.Uri): Promise<void> {
            const where = vscode.workspace.asRelativePath(file);
            const members = await restorableMembers(element, file);
            if (!members) { void vscode.window.showWarningMessage(`${where} no se pudo leer como una clase Java.`); return; }
            if (!members.length) { void vscode.window.showInformationMessage(`El diagrama ya tiene todo lo de ${where} que no se puede eliminar.`); return; }
            const picked = await vscode.window.showQuickPick(members.map(item => ({ label: item.text, description: item.reason, picked: true, item })), {
                  title: `Restaurar en el diagrama · ${where}`, placeHolder: 'Métodos y atributos que se quitaron del diagrama pero siguen en el código', canPickMany: true,
            });
            if (!picked?.length) return;
            const current = locateElement(code, element.id);
            if (!current) return;
            await session.change({ kind: 'change', code: insertMembers(code, current.element, picked.map(choice => choice.item)) }, true);
            void vscode.window.showInformationMessage(`Restaurados ${picked.length} en ${element.label ?? element.id}.`);
      }

      /**
       * "Actualizar desde el código" (diagrama de clases; ver code-refresh.ts): deja las clases como en sus .java
       * (miembros, tipo y relaciones con su multiplicidad). Sin `ids`, todas; con ellos, solo esas y sus relaciones.
       * Se elige qué cambiar; lo demás queda como está.
       */
      private async refreshFromCode(session: Session, ids?: string[]): Promise<void> {
            const json = parseObject(session.document.getText());
            if (!json || typeof json['code'] !== 'string') { void vscode.window.showWarningMessage('El diagrama no es un JSON válido: corrígelo como texto antes de actualizarlo.'); return; }
            if (diagramType(session.document) !== 'class') return;
            const code = json['code'];
            const elements = diagramElements(code).filter(element => /^(?:abstract class|class|interface|enum|record)$/.test(element.keyword));
            if (!elements.length) { void vscode.window.showInformationMessage('El diagrama no tiene clases.'); return; }
            const scope = ids?.length ? new Set(ids) : undefined;
            // Se leen todas (no solo las elegidas): una relación depende también de lo que guarda la otra clase.
            // En los lenguajes del diagrama (todos, si no tiene); una clase puede estar en un archivo con otras (`modelo.ts`).
            const found = await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: 'Leyendo las clases del diagrama' },
                  () => findCodeTypes(elements.slice(0, 400).flatMap(element => classNames(element)), session.document.uri, languagesOf(json)));
            const read: { id: string; type: CodeType }[] = [];
            const missing: string[] = [];
            for (const element of elements) {
                  const hit = classNames(element).map(name => found.get(name)).find(Boolean);
                  if (hit) read.push({ id: element.id, type: hit.type });
                  else if (!scope || scope.has(element.id)) missing.push(element.id);
            }
            // Las pistas de JavaScript (`cliente` → Cliente) y las bases que son interfaces, con todas las clases del diagrama.
            const linked = linkTypes(read.map(item => item.type), elements.map(element => element.id));
            const types = new Map(read.map((item, index) => [item.id, linked[index]]));
            const changes = planRefresh(code, types, scope);
            const without = missing.length ? `Sin archivo de código (no se tocan): ${missing.slice(0, 8).join(', ')}${missing.length > 8 ? '…' : ''}.` : '';
            if (!changes.length) { void vscode.window.showInformationMessage([scope ? 'Lo elegido ya está como en el código.' : 'El diagrama ya está como en el código.', without].filter(Boolean).join(' ')); return; }
            const picked = await vscode.window.showQuickPick(changes.map(change => ({ label: change.label, description: change.description, detail: change.detail, picked: true, change })), {
                  title: `Actualizar desde el código${scope ? ` · ${scope.size === 1 ? [...scope][0] : `${scope.size} elementos`}` : ''}`,
                  placeHolder: ['Elige qué volver a dejar como en el código', without].filter(Boolean).join(' · '),
                  canPickMany: true, matchOnDescription: true, matchOnDetail: true,
            });
            if (!picked?.length) return;
            const next = picked.reduce((text, choice) => choice.change.apply(text), code);
            if (next === code) return;
            await session.change({ kind: 'change', code: next }, true);
            log.info(`Actualizar desde el código: ${picked.map(choice => choice.label).join(' | ')}`);
            void vscode.window.showInformationMessage(`Actualizado desde el código: ${picked.length} ${picked.length === 1 ? 'cambio' : 'cambios'}.`);
      }

      /** Lenguajes aceptados por el diagrama (`"languages"`); Java si no tiene. */
      /** Los lenguajes en que se busca el código de una clase: los del diagrama o, si no los tiene (secuencia, comunicación…), todos. */
      private classLanguages(session: Session): string[] {
            const json = parseObject(session.document.getText()) ?? {};
            return languagesOf(json).length ? languagesOf(json) : CLASS_LANGUAGES.map(language => language.id);
      }

      /** Sincronización → "Eliminar clase": su archivo a la papelera, tras confirmar (avisando si otros archivos la usan). */
      private async deleteClassFile(session: Session, element: DiagramElement): Promise<void> {
            const names = classNames(element);
            const file = (await findClassFile(names, session.document.uri, this.classLanguages(session)))?.uri;
            if (!file) { void vscode.window.showInformationMessage(`No hay archivo de ${names[0]} que eliminar.`); return; }
            const base = path.posix.basename(file.path).replace(/\.[^.]+$/, '');
            const name = /^[A-Z]/.test(base) ? base : names[0];
            const users = await classUsers(name, file);
            const where = vscode.workspace.asRelativePath(file);
            const detail = users.length
                  ? `La usan ${users.length} ${users.length === 1 ? 'archivo' : 'archivos'}: ${users.slice(0, 6).map(uri => path.posix.basename(uri.path)).join(', ')}${users.length > 6 ? '…' : ''}. Dejarán de compilar.`
                  : 'Ningún otro archivo la usa.';
            const remove = 'Eliminar (a la papelera)';
            if (await vscode.window.showWarningMessage(`¿Eliminar ${where}?`, { modal: true, detail: `${detail} Se puede recuperar desde la papelera. El elemento sigue en el diagrama.` }, remove) !== remove) return;
            for (const tab of vscode.window.tabGroups.all.flatMap(group => group.tabs)) {
                  if (tab.input instanceof vscode.TabInputText && tab.input.uri.toString() === file.toString()) await vscode.window.tabGroups.close(tab);
            }
            await vscode.workspace.fs.delete(file, { useTrash: true });
            void vscode.window.showInformationMessage(`${where} se movió a la papelera.`);
      }

      /** Clic de la rueda sobre una clase, boundary, control, entity…: abre su archivo y lo muestra en Proyectos. */
      private async openClass(session: Session, data: unknown): Promise<void> {
            const json = parseObject(session.document.getText());
            const nodeId = (data as { nodeId?: unknown } | undefined)?.nodeId;
            const { method, member } = (data ?? {}) as { method?: unknown; member?: unknown };
            if (!json || typeof json['code'] !== 'string' || typeof nodeId !== 'string') return;
            // Un caso de uso (también dentro de un sistema): su fuente de verdad, no su instancia de "Nodos"; si aún es del diagrama, se avisa.
            const useCase = json['code'].split(/\r?\n/).map(useCaseOfLine).find(item => item?.id === nodeId.split('.').pop());
            // Un actor sin nodo general sigue abriendo su clase, como antes.
            const node = useCase && ((await sourceNodeOf(useCase, session.document.uri))?.uri ?? await generalUseCase(useCase.id, session.document.uri));
            if (useCase && (node || isUseCaseKind(useCase.kind))) {
                  log.info(`Rueda en ${useCase.id}: ${node ? vscode.workspace.asRelativePath(node) : 'aún es del diagrama'}`);
                  if (node) await openUseCaseSource(useCase, session.document.uri);
                  else void vscode.window.showInformationMessage(`"${useCase.label}" es solo de este diagrama. Guarda el diagrama (o arrástralo a "${GENERAL_KINDS.find(item => item.kind === (useCase.kind ?? 'usecase'))?.title}" en Proyectos) para que sea general y se abra con la rueda.`);
                  return;
            }
            const found = locateElement(json['code'], nodeId);
            if (!found) return;
            const names = classNames(found.element);
            const file = (await findClassFile(names, session.document.uri, this.classLanguages(session)))?.uri;
            if (!file) { void vscode.window.showInformationMessage(`No se encontró el archivo de ${names[0]}. Créalo con clic derecho → Sincronización → Crear clase.`); return; }
            await this.openClassFile(file, typeof method === 'string' ? method : undefined, typeof member === 'string' ? { names, text: member } : undefined);
      }

      /** Una clase abierta al lado; con `method` o `member` (un atributo o método de la clase del diagrama), en él (resaltado un momento). */
      private async openClassFile(file: vscode.Uri, method?: string, member?: { names: readonly string[]; text: string }): Promise<void> {
            const line = member ? memberLine(await vscode.workspace.openTextDocument(file), member.names, member.text)
                  : method ? methodLine(await vscode.workspace.openTextDocument(file), method) : undefined;
            if (line) {
                  const editor = await vscode.window.showTextDocument(file, { viewColumn: vscode.ViewColumn.Beside, preview: true, selection: line.name });
                  editor.revealRange(line.whole, vscode.TextEditorRevealType.InCenter);
                  flashRange(editor, line.whole);
            } else await vscode.commands.executeCommand('vscode.open', file, { viewColumn: vscode.ViewColumn.Beside, preview: true });
            await revealInProjects(file).catch(() => false);
      }

      /** Actividades: un carril o una actividad vinculados (`@class Hijo`, `@method Hijo.metodos`) abren su clase. */
      private async openCodeLink(session: Session, data: unknown): Promise<void> {
            const info = data as { className?: unknown; method?: unknown } | undefined;
            if (typeof info?.className !== 'string') return;
            const file = (await findClassFile([info.className], session.document.uri, this.classLanguages(session)))?.uri;
            if (!file) { void vscode.window.showInformationMessage(`No se encontró el archivo de ${info.className}.`); return; }
            await this.openClassFile(file, typeof info.method === 'string' ? info.method : undefined);
      }

      /**
       * "Sincronización" (menú de un elemento con atributos y métodos): crea en su archivo .java lo que falta del
       * diagrama, o quita lo que sobra solo si es seguro (ver member-sync.ts). Siempre se elige qué cambiar y se
       * puede deshacer (es una edición del archivo, que queda abierto sin guardar).
       */
      private async syncMembers(session: Session, data: unknown): Promise<void> {
            const json = parseObject(session.document.getText());
            const info = data as { nodeId?: unknown; action?: unknown } | undefined;
            if (!json || typeof json['code'] !== 'string' || typeof info?.nodeId !== 'string' || typeof info.action !== 'string') return;
            const code = json['code'];
            const found = locateElement(code, info.nodeId);
            if (!found) return;
            if (info.action === 'refreshFromCode') {
                  const ids = Array.isArray((data as { ids?: unknown }).ids) ? ((data as { ids: unknown[] }).ids).filter((id): id is string => typeof id === 'string') : [info.nodeId];
                  await this.refreshFromCode(session, ids);
                  return;
            }
            const element = slotsAsAttributes(found.element);
            if (info.action === 'sequenceFromMethod') {
                  // "Crear diagrama → Secuencia / Comunicación": el panel con quién lo llama y la vista previa (ver sequence-from-method.ts).
                  const method = (data as { method?: unknown }).method;
                  const languages = diagramType(session.document) === 'class' ? languagesOf(json) : [];
                  await sequenceFromClass({ names: classNames(element), method: typeof method === 'string' ? method : undefined, near: session.document.uri,
                        languages: languages.length ? languages : undefined, folder: vscode.Uri.joinPath(session.document.uri, '..'),
                        diagram: (data as { diagram?: unknown }).diagram === 'communication' ? 'communication' : 'sequence' }, openDiagramAt);
                  return;
            }
            if (info.action === 'createClass') { await this.createClassFile(session, element, found.folders); return; }
            if (info.action === 'deleteClass') { await this.deleteClassFile(session, element); return; }
            if (!(info.action in SYNC_ACTIONS) && info.action !== 'restoreMembers' && info.action !== 'syncInheritance') return;
            const action = info.action as SyncAction;
            // Las líneas `@extension …` de un cuerpo son relaciones, no miembros; en comunicación, los mensajes que
            // recibe (`a -> b: 1: procesar()`) también son métodos suyos.
            element.parts = element.parts.filter(part => !part.text.startsWith('@'));
            if (diagramType(session.document) === 'communication') {
                  for (const call of receivedCalls(code, element.id)) element.parts.push({ text: `+${call}: void`, kind: 'method', line: -1 });
            }
            const names = classNames(element);
            const languages = this.classLanguages(session);
            const located = await findClassFile(names, session.document.uri, languages);
            if (!located) { void vscode.window.showInformationMessage(`No se encontró el archivo de ${names[0]} en ${CLASS_LANGUAGES.filter(language => languages.includes(language.id)).map(language => language.label).join(', ')}.`); return; }
            const file = located.uri;
            if (info.action === 'syncInheritance') { await this.syncInheritance(code, element, file, located.language.id); return; }
            if (located.language.id !== 'java') { void vscode.window.showInformationMessage(`${vscode.workspace.asRelativePath(file)} es ${located.language.label}: por ahora métodos y atributos solo se sincronizan en Java.`); return; }
            if (info.action === 'restoreMembers') { await this.restoreMembers(session, code, element, file); return; }
            const plan = await planSync(action, element, file);
            const where = vscode.workspace.asRelativePath(file);
            if (!plan) { void vscode.window.showWarningMessage(`${where} no se pudo leer como una clase Java.`); return; }
            const kept = plan.kept.length ? `Se conservan: ${plan.kept.join(', ')}.` : '';
            if (!plan.items.length) { void vscode.window.showInformationMessage([plan.note ?? (action.startsWith('delete') ? `Nada que se pueda eliminar con seguridad en ${where}.` : `Nada que crear en ${where}.`), kept].filter(Boolean).join(' ')); return; }
            const deleting = action.startsWith('delete');
            const picked = await vscode.window.showQuickPick(plan.items.map(item => ({ label: item.label, detail: item.detail, picked: !deleting, item })), {
                  title: `${SYNC_ACTIONS[action]} · ${where}`,
                  placeHolder: deleting ? `Solo se ofrecen los vacíos y sin uso. ${kept}`.trim() : 'Elige qué crear (los métodos quedan vacíos, por implementar)',
                  canPickMany: true, matchOnDetail: true,
            });
            if (!picked?.length) return;
            const document = await vscode.workspace.openTextDocument(file);
            const edit = new vscode.WorkspaceEdit();
            const imported = new Set<string>();
            for (const choice of picked) choice.item.apply(edit, document, imported);
            if (!await vscode.workspace.applyEdit(edit)) { void vscode.window.showWarningMessage(`No se pudo cambiar ${where}.`); return; }
            await vscode.window.showTextDocument(document, { preview: false, preserveFocus: true });
            void vscode.window.showInformationMessage(`${deleting ? 'Eliminados' : 'Creados'} ${picked.length} en ${where} (sin guardar: revísalo y guarda, o deshaz con Ctrl+Z).${kept && deleting ? ` ${kept}` : ''}`);
      }

      /**
       * Selector de método de un mensaje: los métodos del archivo Java de la clase del elemento, cada uno con lo que
       * se filtra: estático, abstracto, implementado (está en una interfaz que implementa, o es de una interfaz y la clase
       * no lo escribe) o heredado (de sus padres, o en una interfaz, de las interfaces que extiende).
       */
      private async classMethodsOf(session: Session, data: unknown): Promise<void> {
            const info = data as { nodeId?: unknown; requestId?: unknown } | undefined;
            if (typeof info?.requestId !== 'number') return;
            const reply = (methods: MethodChoice[]) => void session.panel.webview.postMessage({ kind: 'classMethods', requestId: info.requestId as number, methods } satisfies ToWebview);
            const json = parseObject(session.document.getText());
            const found = json && typeof json['code'] === 'string' && typeof info.nodeId === 'string' ? locateElement(json['code'], info.nodeId) : undefined;
            if (!found) { reply([]); return; }
            // En cualquier lenguaje (los del diagrama, o todos): una clase puede compartir archivo con otras (`modelo.ts`).
            const languages = languagesOf(json ?? {});
            const read = async (names: string[]) => {
                  const types = await findCodeTypes(names, session.document.uri, languages).catch(() => undefined);
                  const hit = names.map(name => types?.get(name)).find(Boolean);
                  return hit && { type: hit.type, methods: hit.type.methods };
            };
            const own = await read(classNames(found.element));
            if (!own) { reply([]); return; }
            const tags = (method: JavaMethodInfo): MethodTag[] => [...(method.isStatic ? ['static' as const] : []), ...(method.isAbstract ? ['abstract' as const] : [])];
            // Cada tipo se lee una sola vez (un padre y sus interfaces pueden repetirse).
            const loaded = new Map<string, ReturnType<typeof read>>();
            const load = (name: string) => { if (!loaded.has(name)) loaded.set(name, read([name])); return loaded.get(name)!; };
            // Nombre y cantidad de parámetros: así una sobrecarga del padre (`guardar(u)` y `guardar(u, forzar)`) no se pierde,
            // y un método de interfaz genérico (`guardar(e: T)`) se reconoce en la clase (`guardar(e: Usuario)`).
            const key = (method: JavaMethodInfo) => {
                  const inner = /\((.*)\)/.exec(method.text)?.[1].trim() ?? '';
                  return `${method.name}/${inner ? inner.split(/\b[A-Za-z_$][\w$]*:\s/).length - 1 : 0}`;
            };
            const isInterface = own.type.kind === 'interface';
            // Interfaces: las que implementa ella y sus padres, y las que extiende cada interfaz (`interface A extends B`).
            const contracts: string[] = [...(isInterface ? own.type.extends ?? [] : own.type.implements ?? [])];
            // Heredados: los de sus padres (hasta 4 niveles) que no redefine y no son privados.
            const parents: { methods: JavaMethodInfo[] }[] = [];
            let parent = isInterface ? undefined : own.type.extends?.[0];
            for (let depth = 0; parent && depth < 4; depth++) {
                  const base = await load(parent);
                  if (!base) break;
                  parents.push(base);
                  contracts.push(...base.type.implements ?? []);
                  parent = base.type.extends?.[0];
            }
            const interfaces: { methods: JavaMethodInfo[] }[] = [];
            const visited = new Set<string>();
            for (let i = 0; i < contracts.length && visited.size < 20; i++) {
                  if (visited.has(contracts[i])) continue;
                  visited.add(contracts[i]);
                  const contract = await load(contracts[i]);
                  if (!contract) continue;
                  interfaces.push(contract);
                  contracts.push(...contract.type.extends ?? []);
            }
            const promised = new Set(interfaces.flatMap(contract => contract.methods.filter(method => !method.isStatic).map(key)));
            const methods: MethodChoice[] = own.methods.map(method => ({ text: method.text, tags: [...tags(method), ...(!isInterface && promised.has(key(method)) ? ['implemented' as const] : [])] }));
            const seen = new Set(own.methods.map(key));
            for (const base of parents) for (const method of base.methods.filter(item => !item.isConstructor)) {
                  if (seen.has(key(method)) || method.text.startsWith('-')) continue;
                  seen.add(key(method));
                  methods.push({ text: method.text, tags: [...tags(method), 'inherited', ...(promised.has(key(method)) ? ['implemented' as const] : [])] });
            }
            // De las interfaces, los que nadie escribió: los `default` (que se heredan) y los que una clase abstracta deja
            // pendientes. Los `static` de una interfaz no se heredan (se llaman `Interfaz.metodo()`).
            for (const contract of interfaces) for (const method of contract.methods) {
                  if (method.isStatic || seen.has(key(method))) continue;
                  seen.add(key(method));
                  methods.push({ text: method.text, tags: [...tags(method), isInterface ? 'inherited' : 'implemented'] });
            }
            reply(methods);
      }

      /**
       * Método nuevo creado desde un mensaje: también en el archivo Java de la clase, vacío (por implementar).
       * El mensaje en sí no escribe código.
       */
      private async createMessageMethod(session: Session, data: unknown): Promise<void> {
            const info = data as { nodeId?: unknown; method?: unknown } | undefined;
            const json = parseObject(session.document.getText());
            if (!json || typeof json['code'] !== 'string' || typeof info?.nodeId !== 'string' || typeof info.method !== 'string') return;
            const found = locateElement(json['code'], info.nodeId);
            if (!found) return;
            const file = await findClassFile(classNames(found.element), session.document.uri, this.classLanguages(session), true).catch(() => undefined);
            if (!file) return;
            if (file.language.id !== 'java') return;
            const method = info.method;
            const name = /^[+\-#~]?\s*([A-Za-z_$][\w$]*)/.exec(method)?.[1] ?? '';
            const element: DiagramElement = { ...found.element, parts: [...found.element.parts.filter(part => !part.text.includes(`${name}(`)), { text: method, line: -1, kind: 'method' }] };
            const plan = await planSync('createMethods', element, file.uri);
            const item = plan?.items.find(candidate => candidate.label.startsWith(`${name}(`));
            const where = vscode.workspace.asRelativePath(file.uri);
            if (!item) return;
            const document = await vscode.workspace.openTextDocument(file.uri);
            const edit = new vscode.WorkspaceEdit();
            item.apply(edit, document, new Set<string>());
            if (!await vscode.workspace.applyEdit(edit)) { void vscode.window.showWarningMessage(`No se pudo crear ${name} en ${where}.`); return; }
            const open = await vscode.window.showInformationMessage(`Método ${name} creado en ${where} (sin guardar, por implementar).`, 'Abrir');
            if (open) await vscode.window.showTextDocument(document, { viewColumn: vscode.ViewColumn.Beside, preview: true });
      }

      /** Sincronización → "Actualizar" (diagrama de carpetas): agrega lo nuevo del disco y quita lo que ya no existe. */
      private async refreshFolderNode(session: Session, data: unknown): Promise<void> {
            const json = parseObject(session.document.getText());
            const info = data as { nodeId?: unknown; names?: unknown } | undefined;
            if (!json || typeof json['code'] !== 'string' || typeof info?.nodeId !== 'string' || !Array.isArray(info.names)) return;
            const names = info.names.filter((name): name is string => typeof name === 'string');
            // También la lista de diagramas de las carpetas, que puede haber cambiado aunque los archivos no.
            await postFolderDiagrams(session.document, session.panel);
            const base = folderRoot(session.document.uri, json) ?? realOf(vscode.Uri.joinPath(session.document.uri, '..'));
            const result = await refreshFolder(json['code'], info.nodeId, names, base, folderLinksOf(json, base));
            if (!result) { void vscode.window.showInformationMessage(`No se encontró ${names.join('/')} en ${vscode.workspace.asRelativePath(base)}.`); return; }
            // Lo que se quitó del diagrama a propósito se ofrece aparte y sin marcar.
            const hidden = folderHiddenOf(json);
            const fresh = result.added.filter(item => !isHidden(hidden, result.key, item.name)), kept = result.added.filter(item => !fresh.includes(item));
            if (!result.added.length && !result.removed.length) { void vscode.window.showInformationMessage(`${names.at(-1)} ya está al día con el disco.`); return; }
            type Item = vscode.QuickPickItem & { name?: string; adding?: boolean };
            const items: Item[] = [
                  ...(fresh.length ? [{ label: 'Nuevo en el disco', kind: vscode.QuickPickItemKind.Separator } as Item] : []),
                  ...fresh.map(item => ({ label: `$(add) ${item.name}`, description: item.isFolder ? 'carpeta' : 'archivo', picked: true, name: item.name, adding: true })),
                  ...(kept.length ? [{ label: 'No se muestra en el diagrama', kind: vscode.QuickPickItemKind.Separator } as Item] : []),
                  ...kept.map(item => ({ label: `$(add) ${item.name}`, description: item.isFolder ? 'carpeta' : 'archivo', picked: false, name: item.name, adding: true })),
                  ...(result.removed.length ? [{ label: 'Ya no está en el disco', kind: vscode.QuickPickItemKind.Separator } as Item] : []),
                  ...result.removed.map(item => ({ label: `$(remove) ${item.name}`, description: 'se quita del diagrama', picked: true, name: item.name, adding: false })),
            ];
            const picked = await vscode.window.showQuickPick(items, { title: `Actualizar ${names.at(-1)}`, placeHolder: 'Elige qué agregar o quitar del diagrama', canPickMany: true });
            if (!picked?.length) return;
            const next = result.apply({ added: picked.filter(item => item.adding).map(item => item.name!), removed: picked.filter(item => item.adding === false).map(item => item.name!) });
            if (next !== json['code']) await session.change({ kind: 'change', code: next }, true);
      }

      /**
       * "Agregar carpeta padre" de una suelta: la carpeta real que la contiene, solo con ella (sin sus hermanas). El lienzo la
       * dibuja alrededor sin mover nada (ver wrapFolder) y devuelve el cambio con `folderParents` (ver folderKeys).
       */
      private async addParentFolder(session: Session, data: unknown): Promise<void> {
            const json = parseObject(session.document.getText());
            const info = data as { nodeId?: unknown; names?: unknown } | undefined;
            if (!json || typeof info?.nodeId !== 'string' || !Array.isArray(info.names)) return;
            const names = info.names.filter((name): name is string => typeof name === 'string');
            const base = folderRoot(session.document.uri, json) ?? realOf(vscode.Uri.joinPath(session.document.uri, '..'));
            const parent = await parentOf(names, base, folderLinksOf(json, base), rootIdOf(info.nodeId));
            if (!parent) { void vscode.window.showInformationMessage(`${names.at(-1)} no tiene una carpeta padre dentro de ${vscode.workspace.asRelativePath(base)} (o no se encontró en el disco).`); return; }
            void session.panel.webview.postMessage({ kind: 'wrapFolder', nodeId: info.nodeId, ...parent } satisfies ToWebview);
      }

      /** "Agregar carpetas faltantes" / "Agregar elementos faltantes": lo de la carpeta real que no está en el diagrama. */
      private async addMissingEntries(session: Session, data: unknown, onlyFolders: boolean): Promise<void> {
            const json = parseObject(session.document.getText());
            const info = data as { nodeId?: unknown; names?: unknown } | undefined;
            if (!json || typeof json['code'] !== 'string' || typeof info?.nodeId !== 'string' || !Array.isArray(info.names)) return;
            const names = info.names.filter((name): name is string => typeof name === 'string');
            const base = folderRoot(session.document.uri, json) ?? realOf(vscode.Uri.joinPath(session.document.uri, '..'));
            const result = await addMissing(json['code'], info.nodeId, names, onlyFolders, base, folderLinksOf(json, base));
            if (!result) { void vscode.window.showInformationMessage(`No se encontró ${names.join('/')} en ${vscode.workspace.asRelativePath(base)}.`); return; }
            if (!result.added) { void vscode.window.showInformationMessage(`A ${names.at(-1)} no le falta ${onlyFolders ? 'ninguna carpeta' : 'nada'}.`); return; }
            // Deja de ser "solo lo elegido": lo que se cree después entra solo; lo que sigue sin verse, no.
            const hidden = folderHiddenOf(json);
            if (result.rest.length) hidden[result.key] = result.rest; else delete hidden[result.key];
            await session.change({ kind: 'change', code: result.code }, true, { folderHidden: hidden });
      }

      /** Diagrama de carpetas propio de una carpeta: crearlo y vincularlo, abrirlo (clic de la rueda) o quitar el vínculo. */
      private async linkedDiagram(session: Session, data: unknown): Promise<void> {
            const info = data as { action?: unknown; nodeId?: unknown; names?: unknown } | undefined;
            const document = session.document, json = parseObject(document.getText());
            if (!json || diagramType(document) !== FOLDER_TYPE || typeof info?.nodeId !== 'string' || !Array.isArray(info.names)) return;
            const id = info.nodeId, names = info.names.filter((name): name is string => typeof name === 'string');
            const label = names.at(-1) ?? id, entry = linkedDiagramsOf(json)[id];
            const target = entry === undefined ? undefined : resolveRoot(document.uri, entry);
            const exists = (uri: vscode.Uri) => vscode.workspace.fs.stat(uri).then(() => true, () => false);
            /** Guarda el vínculo (o lo quita). El diagrama se guarda en el acto si no tenía otros cambios sin guardar. */
            const link = async (value?: string) => {
                  const current = parseObject(document.getText());
                  if (!current) return;
                  const links = linkedDiagramsOf(current), dirty = document.isDirty;
                  if (value === undefined) delete links[id]; else links[id] = value;
                  await replaceDocument(document, withLinkedDiagrams(current, links), () => undefined);
                  if (!dirty) await document.save();
            };
            if (info.action === 'create') {
                  if (target && await exists(target)) { await openDiagramAt(target); return; }
                  const base = folderRoot(document.uri, json) ?? realOf(vscode.Uri.joinPath(document.uri, '..'));
                  const folder = await realFolder(base, names.flatMap(name => name.split('/')).filter(Boolean), folderLinksOf(json, base), rootIdOf(id));
                  // En un proyecto, dentro de este diagrama; si no, a su lado.
                  const place = isProjectDiagram(document.uri) ? childDiagramsFolder(document.uri) : vscode.Uri.joinPath(document.uri, '..');
                  const name = label.replace(/[\\/:*?"<>|.]+/g, '-').replace(/^-+|-+$/g, '').trim() || 'carpeta';
                  let uri = vscode.Uri.joinPath(place, `${name}.folder.tad`);
                  for (let number = 2; await exists(uri); number++) uri = vscode.Uri.joinPath(place, `${name}-${number}.folder.tad`);
                  // Con lo que tiene la carpeta real (como "Agregar todo"); si solo está en el diagrama, con lo dibujado dentro.
                  const code = folder ? (await addToFolderCode('', await folderItems(folder), () => folder)).code : folderInnerCode(typeof json['code'] === 'string' ? json['code'] : '', id);
                  try {
                        await vscode.workspace.fs.createDirectory(place);
                        await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(`${JSON.stringify({ ...(json['theme'] !== undefined ? { theme: json['theme'] } : {}), ...(folder ? { root: rootPath(uri, folder) } : {}), code }, null, 2)}\n`));
                  } catch (error) { void vscode.window.showErrorMessage(`No se pudo crear el diagrama de ${label}: ${(error as Error).message}`); return; }
                  await link(rootPath(document.uri, uri));
                  log.info(`[${path.posix.basename(document.uri.path)}] ${id} vinculada a ${vscode.workspace.asRelativePath(uri)}`);
                  if (await vscode.window.showInformationMessage(`Diagrama de ${label} creado y vinculado. Clic con la rueda sobre la carpeta para abrirlo.`, 'Abrir') === 'Abrir') await openDiagramAt(uri);
                  return;
            }
            if (!target) return;
            const file = path.posix.basename(target.path), found = await exists(target);
            if (info.action === 'open') {
                  if (found) { await openDiagramAt(target); return; }
                  if (await vscode.window.showWarningMessage(`El diagrama vinculado a ${label} (${file}) ya no existe.`, 'Desvincular') === 'Desvincular') await link();
                  return;
            }
            if (info.action !== 'unlink') return;
            if (!found) { await link(); return; }
            const inside = (await diagramsInside(target)).length;
            const keep = 'Solo quitar el vínculo', remove = 'Borrar también el diagrama';
            const answer = await vscode.window.showWarningMessage(`¿Desvincular ${file} de la carpeta ${label}?`, {
                  modal: true,
                  detail: `Puedes conservar el diagrama o moverlo a la papelera${inside ? `, con ${inside === 1 ? 'el diagrama que tiene' : `los ${inside} diagramas que tiene`} dentro` : ''}. La carpeta del proyecto no se toca.`,
            }, keep, remove);
            if (answer === undefined) return;
            await link();
            if (answer === remove) await trashDiagram(target).then(undefined, error => vscode.window.showErrorMessage(`No se pudo borrar ${file}: ${(error as Error).message}`));
      }

      private async compactDeep(session: Session, data: unknown): Promise<void> {
            const json = parseObject(session.document.getText());
            const info = data as { nodeId?: unknown; names?: unknown; levels?: unknown } | undefined;
            if (!json || typeof json['code'] !== 'string' || typeof info?.nodeId !== 'string' || !Array.isArray(info.names)) return;
            const names = info.names.filter((name): name is string => typeof name === 'string');
            const base = folderRoot(session.document.uri, json) ?? vscode.workspace.getWorkspaceFolder(session.document.uri)?.uri;
            if (!base || !names.length) return;
            const next = await compactToContent(json['code'], info.nodeId, names, base, folderLinksOf(json, folderRoot(session.document.uri, json) ?? base), typeof info.levels === 'number' ? info.levels : undefined);
            if (next === undefined) { void vscode.window.showInformationMessage('No hay nada que compactar: esa carpeta no tiene dentro solo otra carpeta. Quita del diagrama las que no quieras ver y vuelve a compactar.'); return; }
            await session.change({ kind: 'change', code: next }, true);
      }

      private async fillExpanded(document: vscode.TextDocument, code: string | undefined): Promise<string | undefined> {
            if (code === undefined || diagramType(document) !== FOLDER_TYPE) return undefined;
            const json = parseObject(document.getText());
            const before = typeof json?.['code'] === 'string' ? json['code'] : '';
            if (!json || !/type\s*:\s*list/i.test(before)) return undefined;
            const base = folderRoot(document.uri, json) ?? vscode.workspace.getWorkspaceFolder(document.uri)?.uri;
            if (!base) return undefined;
            const filled = await fillExpandedFolders(before, code, base, folderLinksOf(json, folderRoot(document.uri, json) ?? base));
            return filled === code ? undefined : filled;
      }

      /** "Aplicar cambios al SQL": escribe lo pendiente del lienzo (tablas agregadas o quitadas…) en el .sql vinculado. */
      async applySql(target?: vscode.Uri): Promise<void> {
            const diagram = target ?? this.active()?.document.uri;
            if (!diagram) return;
            const document = await vscode.workspace.openTextDocument(diagram);
            const current = parseObject(document.getText());
            const entries = current && sourceEntries(current);
            const pending = pendingOf(document);
            if (!current || !entries || pending === undefined) { void vscode.window.showInformationMessage('No hay cambios pendientes para el SQL.'); return; }
            const linked = await readLinkedSource(diagram, entries);
            if (!linked.editable || !linked.files[0]) { void vscode.window.showWarningMessage('El diagrama está vinculado a varios archivos .sql: edítalos en ellos.'); return; }
            await writeLinkedFile(linked.files[0], pending);
            await vscode.workspace.openTextDocument(linked.files[0]).then(sql => sql.isDirty ? sql.save() : undefined);
            const next = { ...current };
            delete next['pending'];
            await this.save(document, next);
            this.updateContext();
            void vscode.window.showInformationMessage(`Cambios aplicados en ${path.posix.basename(linked.files[0].path)}.`);
      }

      /** "Descartar cambios": el diagrama vuelve a mostrar lo que dice el .sql. */
      async discardSql(target?: vscode.Uri): Promise<void> {
            const diagram = target ?? this.active()?.document.uri;
            if (!diagram) return;
            const document = await vscode.workspace.openTextDocument(diagram);
            const current = parseObject(document.getText());
            if (!current || typeof current['pending'] !== 'string') return;
            const next = { ...current };
            delete next['pending'];
            await this.save(document, next);
            for (const session of this.sessions) if (session.document.uri.toString() === diagram.toString()) await session.send(true);
            this.updateContext();
      }

      /** Vincula un diagrama de carpetas a la carpeta del proyecto (la elegida, la soltada en el lienzo o la de un diálogo). */
      private async linkFolder(target?: vscode.Uri, dropped?: vscode.Uri[]): Promise<void> {
            const diagram = target ?? this.active()?.document.uri;
            if (!diagram) { void vscode.window.showInformationMessage('Abre un diagrama de carpetas para vincularlo.'); return; }
            const document = await vscode.workspace.openTextDocument(diagram);
            const current = parseObject(document.getText());
            if (!current) { void vscode.window.showWarningMessage('El diagrama no es un JSON válido: corrígelo como texto antes de vincularlo.'); return; }
            if (diagramType(document) !== FOLDER_TYPE) { void vscode.window.showWarningMessage('Solo los diagramas de carpetas (*.folder.tad) se vinculan a una carpeta.'); return; }

            let folder: vscode.Uri | undefined;
            if (dropped) {
                  for (const uri of dropped) {
                        const stat = await vscode.workspace.fs.stat(uri).then(value => value, () => undefined);
                        if (stat && stat.type & vscode.FileType.Directory) { folder = uri; break; }
                  }
                  if (!folder) { void vscode.window.showWarningMessage('Suelta una carpeta (no un archivo) para vincularla al diagrama.'); return; }
            } else {
                  folder = (await vscode.window.showOpenDialog({
                        canSelectFiles: false, canSelectFolders: true, canSelectMany: false, openLabel: 'Vincular', title: 'Carpeta del proyecto del diagrama',
                        defaultUri: diagram.with({ path: path.posix.dirname(diagram.path) }),
                  }))?.[0];
                  if (!folder) return;
            }
            const name = path.posix.basename(folder.path) || folder.fsPath;
            const previous = rootEntry(current);
            const answer = await vscode.window.showInformationMessage(`¿Vincular el diagrama con la carpeta ${name}?`, {
                  modal: true,
                  detail: [
                        'Con clic de la rueda del mouse sobre una carpeta o archivo del diagrama se abre el que coincide dentro de esa carpeta.',
                        previous ? `Deja de estar vinculado a ${previous}.` : '',
                        'El diagrama no cambia: no se crean ni borran carpetas.',
                  ].filter(Boolean).join('\n\n'),
            }, 'Vincular');
            if (answer !== 'Vincular') return;
            await this.save(document, { ...current, root: rootPath(diagram, folder) });
            this.updateContext();
            void vscode.window.showInformationMessage(`Diagrama vinculado a la carpeta ${name}: clic de la rueda sobre un nodo para abrirlo.`);
      }

      private async unlinkFolder(target?: vscode.Uri): Promise<void> {
            const diagram = target ?? this.active()?.document.uri;
            if (!diagram) return;
            const document = await vscode.workspace.openTextDocument(diagram);
            const current = parseObject(document.getText());
            if (!current || !rootEntry(current)) { void vscode.window.showInformationMessage('Este diagrama no está vinculado a una carpeta.'); return; }
            const next = { ...current };
            delete next['root'];
            await this.save(document, next);
            this.updateContext();
            void vscode.window.showInformationMessage('Diagrama desvinculado de la carpeta. El diagrama y la carpeta no cambian.');
      }

      /**
       * Clic de la rueda sobre un nodo de un diagrama de carpetas: abre la carpeta o archivo que coincide.
       * Sin `"root"` se busca junto al diagrama y en las carpetas del espacio de trabajo.
       */
      private async openNode(document: vscode.TextDocument, names: string[], reveal = false, id?: string): Promise<void> {
            if (diagramType(document) !== FOLDER_TYPE || !names.length) return;
            const entry = rootEntry(parseObject(document.getText()) ?? {});
            const root = folderRoot(document.uri, parseObject(document.getText()) ?? {});
            const bases = root
                  ? [root]
                  : [document.uri.with({ path: path.posix.dirname(document.uri.path) }), ...(vscode.workspace.workspaceFolders ?? []).map(folder => folder.uri)];
            // Una suelta vinculada (o algo dentro de ella): su ruta real.
            const json = parseObject(document.getText()) ?? {};
            const linked = linkedPath(folderLinksOf(json, root ?? realOf(vscode.Uri.joinPath(document.uri, '..'))), names, id === undefined ? undefined : rootIdOf(id));
            const stat = linked && await vscode.workspace.fs.stat(linked).then(value => value, () => undefined);
            if (linked && stat) { await openFound({ uri: linked, directory: (stat.type & vscode.FileType.Directory) !== 0 }, reveal); return; }
            const found = await findPath(bases, names, !!root);
            if (found) { await openFound(found, reveal); return; }
            const where = entry ? `la carpeta vinculada (${entry})` : root ? `la carpeta del proyecto (${vscode.workspace.asRelativePath(root)})` : 'la carpeta del diagrama ni en el espacio de trabajo';
            const action = root ? undefined : 'Vincular carpeta…';
            const answer = await vscode.window.showInformationMessage(`No existe ${names.join('/')} en ${where}.`, ...(action ? [action] : []));
            if (answer === action && action) await this.linkFolder(document.uri);
      }

      /** Aplica el cambio; si el diagrama no está abierto en un editor, lo guarda (si no, se guarda con Ctrl+S como siempre). */
      private async save(document: vscode.TextDocument, next: Record<string, unknown>): Promise<void> {
            const wasDirty = document.isDirty;
            await replaceDocument(document, next, () => undefined);
            const open = [...this.sessions].some(session => session.document.uri.toString() === document.uri.toString());
            if (!open && !wasDirty) await document.save();
      }

      private html(webview: vscode.Webview, media: vscode.Uri, root: 'vscode-diagram' | 'vscode-styles' | 'vscode-panel' = 'vscode-diagram', mode?: string): string {
            const script = vscode.Uri.joinPath(media, 'main.js');
            if (!existsSync(script.fsPath)) {
                  return `<!doctype html><html lang="es"><body style="font-family: var(--vscode-font-family); padding: 16px">
                        <h3>Falta el bundle del diagramador</h3>
                        <p>Compílalo desde <code>vscode-extension/</code> con <code>npm run build:webview</code> y vuelve a abrir el archivo.</p>
                  </body></html>`;
            }
            const nonce = randomBytes(16).toString('base64');
            const csp = [
                  `default-src 'none'`,
                  `img-src ${webview.cspSource} data: blob:`,
                  `style-src ${webview.cspSource} 'unsafe-inline' https://fonts.googleapis.com`,
                  `font-src ${webview.cspSource} data: https://fonts.gstatic.com`,
                  `script-src 'nonce-${nonce}' ${webview.cspSource}`,
                  `connect-src ${webview.cspSource} data: blob:`,
                  `worker-src blob:`,
            ].join('; ');
            return `<!doctype html>
<html lang="es">
<head>
  <meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="${csp}">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <base href="${webview.asWebviewUri(media)}/">
  <link href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;600;700&family=Rajdhani:wght@500;600;700;800&family=Share+Tech+Mono&family=Space+Grotesk:wght@500;700&family=Syne:wght@700;800&display=swap" rel="stylesheet">
  <link rel="stylesheet" href="${webview.asWebviewUri(vscode.Uri.joinPath(media, 'styles.css'))}">
  <style>html, body { margin: 0; padding: 0; height: 100%; overflow: hidden; }</style>
</head>
<body>
  <${root}${mode ? ` view="${mode}"` : ''}></${root}>
  <script type="module" nonce="${nonce}" src="${webview.asWebviewUri(script)}"></script>
</body>
</html>`;
      }
}

export function parseObject(text: string): Record<string, unknown> | undefined {
      try {
            const parsed: unknown = JSON.parse(text.trim() ? text : '{}');
            return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
      } catch {
            return undefined;
      }
}

/**
 * Paquete o espacio de nombres de las clases creadas en la carpeta: en Java y Kotlin, lo que va tras `java/` o
 * `kotlin/` (`src/main/java/com/app/modelo` → `com.app.modelo`); en Go, el nombre de la carpeta.
 */
function packageOf(folder: vscode.Uri, language: string): string | undefined {
      const parts = folder.path.split('/').filter(Boolean);
      if (language === 'go') return parts.at(-1)?.replace(/\W+/g, '_').toLowerCase();
      if (language !== 'java' && language !== 'kotlin') return undefined;
      const index = Math.max(parts.lastIndexOf('java'), parts.lastIndexOf('kotlin'));
      const rest = index >= 0 ? parts.slice(index + 1) : [];
      return rest.length && rest.every(part => /^[A-Za-z_]\w*$/.test(part)) ? rest.join('.') : undefined;
}

/** Código del lienzo aún no aplicado al .sql vinculado (`"pending"`), si lo hay. */
function pendingOf(document: vscode.TextDocument): string | undefined {
      const pending = parseObject(document.getText())?.['pending'];
      return typeof pending === 'string' ? pending : undefined;
}

/** Carpetas que no se añaden con "Agregar todo" (compilación, dependencias). */
const SKIPPED_FOLDERS = ['node_modules', '.git', '.angular', '.gradle', '.idea', '.next', '.nuxt', '.venv', '__pycache__', 'dist', 'out', 'target', 'build', 'bin', 'obj', 'coverage'];

/** Lo que entra de una carpeta con "Agregar todo": sus carpetas y archivos, sin los ocultos ni los de compilación. */
async function folderItems(base: vscode.Uri): Promise<vscode.Uri[]> {
      const entries = await vscode.workspace.fs.readDirectory(base).then(value => value, () => [] as [string, vscode.FileType][]);
      return entries
            .filter(([name, kind]) => !name.startsWith('.') && !((kind & vscode.FileType.Directory) && SKIPPED_FOLDERS.includes(name)))
            .sort(([a, kindA], [b, kindB]) => Number((kindB & vscode.FileType.Directory) !== 0) - Number((kindA & vscode.FileType.Directory) !== 0) || a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }))
            .map(([name]) => vscode.Uri.joinPath(base, name));
}

/** Carpeta real de un diagrama de carpetas: la vinculada (`"root"`) o, en un proyecto (.tad), la que le corresponde. */
function folderRoot(diagram: vscode.Uri, json: Record<string, unknown>): vscode.Uri | undefined {
      const entry = rootEntry(json);
      if (entry) return resolveRoot(diagram, entry);
      return insideTad(diagram) ? realOf(vscode.Uri.joinPath(diagram, '..')) : undefined;
}

/** Tipo del diagrama: el del nombre (`*.<tipo>.tad`) o el de `"type"`. */
function diagramType(document: vscode.TextDocument): string | undefined {
      const type = typeFromFileName(document.uri) ?? parseObject(document.getText())?.['type'];
      return typeof type === 'string' ? type : undefined;
}

/** Lo soltado más todo lo arrastrado a la vez desde Proyectos, sin repetir y en el orden del arrastre. */
function withDragged(uris: readonly vscode.Uri[]): vscode.Uri[] {
      return uniqueUris([...recentProjectsDrag(), ...uris]);
}

function uniqueUris(uris: readonly vscode.Uri[]): vscode.Uri[] {
      const seen = new Set<string>();
      return uris.filter(uri => {
            const key = uri.scheme === 'file' ? uri.fsPath.toLowerCase() + (uri.fragment ? `#${uri.fragment}` : '') : uri.toString();
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
      });
}

/** Diagramas a los que lo soltado se añade: el de carpetas y los UML de uml-drop.ts. */
function addsDropped(document: vscode.TextDocument): boolean {
      const type = diagramType(document) ?? '';
      return type === FOLDER_TYPE || type === 'activity' || type === 'gantt' || isUmlDropType(type);
}

/** Reescribe el JSON del diagrama (claves conocidas primero) con un WorkspaceEdit: Ctrl+S y deshacer de VS Code. */
export async function replaceDocument(document: vscode.TextDocument, value: Record<string, unknown>, writing: (text: string) => void): Promise<void> {
      const ordered: Record<string, unknown> = {};
      for (const key of KEY_ORDER) if (value[key] !== undefined) ordered[key] = value[key];
      for (const [key, entry] of Object.entries(value)) if (!KEY_ORDER.includes(key) && entry !== undefined) ordered[key] = entry;
      const eol = document.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n';
      const text = `${JSON.stringify(ordered, null, 2)}\n`.replace(/\n/g, eol);
      if (text === document.getText()) return;
      const edit = new vscode.WorkspaceEdit();
      edit.replace(document.uri, new vscode.Range(0, 0, document.lineCount, 0), text);
      writing(text);
      await vscode.workspace.applyEdit(edit);
}

/** Comunicación: nombres de los mensajes que recibe un elemento (`a -> b: 1.1: procesar(id) as x` → `procesar(id)`). */
function receivedCalls(code: string, id: string): string[] {
      const calls: string[] = [];
      for (const raw of code.replace(/\r\n/g, '\n').split('\n')) {
            const match = /^\s*[A-Za-z_$][\w$]*\s*(?:->|<-)\s*([A-Za-z_$][\w$]*)\s*:\s*(?:[\d.]+\s*:\s*)?([A-Za-z_$][\w$]*\s*\([^)]*\))/.exec(raw);
            if (!match) continue;
            // `a <- b`: el mensaje va a `a`.
            const target = raw.includes('<-') ? /^\s*([A-Za-z_$][\w$]*)/.exec(raw)![1] : match[1];
            if (target === id && !calls.includes(match[2])) calls.push(match[2]);
      }
      return calls;
}

let editorProvider: DiagramEditorProvider | undefined;
/** Nodo al que llevar el lienzo cuando el diagrama termine de abrirse (por su URI). */
const pendingFocus = new Map<string, string>();

/** Abre el diagrama y, si se da `nodeId`, lleva el lienzo a ese nodo con una animación (ver focusNode en el lienzo). */
export async function openDiagramAt(uri: vscode.Uri, nodeId?: string): Promise<void> {
      const panel = editorProvider?.panelOf(uri);
      if (nodeId && !panel) pendingFocus.set(uri.toString(), nodeId);
      await vscode.commands.executeCommand('vscode.openWith', uri, DiagramEditorProvider.viewType);
      if (nodeId && panel) void panel.webview.postMessage({ kind: 'focusNode', nodeId } satisfies ToWebview);
}

/**
 * Diagramas de carpetas: los diagramas que hay en cada carpeta real (sueltos o de su proyecto, en `.tad`), para la
 * sección "Diagramas" de cada carpeta en el lienzo (opción de vista "Ver diagramas en las carpetas").
 */
/** Envía al lienzo de un diagrama de carpetas los diagramas de cada carpeta, leídos de nuevo del disco. */
async function postFolderDiagrams(document: vscode.TextDocument, panel: vscode.WebviewPanel): Promise<void> {
      const result = await folderDiagramsOf(document).catch(() => undefined);
      if (result) await panel.webview.postMessage({ kind: 'folderDiagrams', ...result } satisfies ToWebview);
}

/** Entradas pedidas por el lienzo: id del nodo y sus nombres desde la carpeta exterior. */
function entriesOf(data: unknown): { id: string; names: string[] }[] {
      return Array.isArray(data) ? data.filter((entry): entry is { id: string; names: string[] } =>
            typeof entry?.id === 'string' && Array.isArray(entry.names) && entry.names.length > 0 && entry.names.every((name: unknown) => typeof name === 'string')) : [];
}

/** Las que no existen en el proyecto: se buscan en la carpeta vinculada o, sin ella, junto al diagrama y en el espacio de trabajo. */
async function missingEntriesOf(document: vscode.TextDocument, entries: readonly { id: string; names: string[] }[]): Promise<string[]> {
      const json = parseObject(document.getText()) ?? {};
      const root = folderRoot(document.uri, json), beside = realOf(vscode.Uri.joinPath(document.uri, '..'));
      const links = folderLinksOf(json, root ?? beside);
      return missingEntries(root ? [root] : [beside, ...(vscode.workspace.workspaceFolders ?? []).map(folder => folder.uri)], entries, (name, id) => linkedPath(links, [name], rootIdOf(id)));
}

async function folderDiagramsOf(document: vscode.TextDocument): Promise<{ base: string; roots: Record<string, string[]>; items: { folder: string[]; name: string; type: string; uri: string }[] }> {
      const json = parseObject(document.getText()) ?? {};
      const base = folderRoot(document.uri, json) ?? realOf(vscode.Uri.joinPath(document.uri, '..'));
      // Los diagramas del proyecto viven en su `.tad` (`.tad/src/...`): se busca en la carpeta y en su espejo.
      const project = await projectOf(base);
      const roots = [base, ...(project ? [mirrorOf(project, base)] : [])].filter((root, index, all) => all.findIndex(other => other.toString() === root.toString()) === index);
      const seen = new Set<string>();
      const found = (await Promise.all(roots.map(root => vscode.workspace.findFiles(new vscode.RelativePattern(root, '**/*.{tad,tadiagram}'), '**/{node_modules,target,build,out,dist,.git}/**', 3000))))
            .flat().filter(uri => !seen.has(uri.toString()) && !!seen.add(uri.toString()));
      const items: { folder: string[]; name: string; type: string; uri: string }[] = [];
      for (const uri of found) {
            if (uri.toString() === document.uri.toString()) continue;
            const folder = realOf(vscode.Uri.joinPath(uri, '..'));
            const relative = path.posix.relative(base.path, folder.path);
            if (relative.startsWith('..')) continue;
            const file = path.posix.basename(uri.path);
            const type = typeFromFileName(uri) ?? '';
            if (!type && !/\.tadiagram$/i.test(file)) continue;
            const name = file.replace(/\.tadiagram$/i, '').replace(type ? new RegExp(`\\.${type}\\.tad$`, 'i') : /\.tad$/i, '');
            const title = NEW_DIAGRAMS.find(item => item.type === type)?.title ?? (type || 'Diagrama');
            items.push({ folder: relative.split('/').filter(Boolean), name, type: title, uri: uri.toString() });
      }
      items.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
      log.info(`Diagramas de carpetas: ${items.length} desde ${vscode.workspace.asRelativePath(base)}`);
      return { base: path.posix.basename(base.path), roots: await topFolders(json, base), items };
}

/**
 * La declaración del método `name` en un archivo de código: la primera línea que lo declara (no una llamada: sin
 * `.`, `=` ni `return` antes, con un tipo, modificador o `def`/`fun`/`func`/`fn` delante, o en la línea él solo).
 */
function memberLine(document: vscode.TextDocument, names: readonly string[], text: string): { name: vscode.Range; whole: vscode.Range } | undefined {
      const language = languageOfFile(document.uri.path);
      const found = language && memberOffset(document.getText(), language, names, text);
      if (!found) return undefined;
      const name = new vscode.Range(document.positionAt(found.start), document.positionAt(found.start + found.length));
      return { name, whole: document.lineAt(name.start.line).range };
}

export function methodLine(document: vscode.TextDocument, name: string): { name: vscode.Range; whole: vscode.Range } | undefined {
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const declaration = new RegExp(`^\\s*(?:(?:[@\\w<>\\[\\],?.:]+\\s+)*?)(${escaped})\\s*(?:<[^>]*>\\s*)?\\(`);
      // TypeScript y JavaScript: un atributo que es una función flecha (`evtGuardar = async (x: X): R => {`).
      const arrow = new RegExp(`^\\s*(?:(?:public|private|protected|readonly|static|override|declare|accessor)\\s+)*#?(${escaped})\\s*[!?]?\\s*(?::[^=]*)?=\\s*(?:async\\s+)?(?:<[^>]*>\\s*)?(?:\\(|[A-Za-z_$][\\w$]*\\s*=>)`);
      for (let index = 0; index < document.lineCount; index++) {
            const text = document.lineAt(index).text;
            const property = arrow.exec(text);
            if (property) {
                  const start = property.index + property[0].search(new RegExp(`(?<=^|\\s|#)${escaped}\\s*[!?]?\\s*[:=]`));
                  return { name: new vscode.Range(index, start, index, start + name.length), whole: document.lineAt(index).range };
            }
            const match = declaration.exec(text);
            if (!match) continue;
            const before = text.slice(0, match.index + match[0].lastIndexOf(match[1]));
            if (/(?:\breturn\b|=|\.\s*$|\bnew\b|\bif\b|\bwhile\b|\bfor\b|\bswitch\b|\bcatch\b|\bthrow\b)/.test(before)) continue;
            const start = before.length;
            return { name: new vscode.Range(index, start, index, start + name.length), whole: document.lineAt(index).range };
      }
      return undefined;
}

/** Resalta un rango y lo apaga poco a poco (≈1,5 s): para encontrar a la vista lo que se acaba de abrir. */
export function flashRange(editor: vscode.TextEditor, range: vscode.Range): void {
      const steps = [0.42, 0.42, 0.42, 0.34, 0.26, 0.18, 0.1, 0.04];
      let previous: vscode.TextEditorDecorationType | undefined;
      steps.forEach((alpha, index) => setTimeout(() => {
            const decoration = vscode.window.createTextEditorDecorationType({ isWholeLine: true, backgroundColor: `rgba(255, 196, 0, ${alpha})`,
                  ...(index < 3 ? { border: '1px solid rgba(255, 196, 0, 0.8)' } : {}) });
            editor.setDecorations(decoration, [range]);
            previous?.dispose();
            previous = decoration;
      }, index * (index < 3 ? 220 : 120)));
      setTimeout(() => previous?.dispose(), 3 * 220 + steps.length * 120 + 200);
}
