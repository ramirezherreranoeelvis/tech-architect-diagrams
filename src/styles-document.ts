import * as vscode from 'vscode';
import { parseObject, replaceDocument } from './diagram-editor';

/**
 * "Estilos (JSON)" de un diagrama en el editor de texto de VS Code: un archivo virtual
 * (`tad-styles:/…/<diagrama>.styles.json`) con los `styles` del .tad formateados. Tiene el resaltado,
 * plegado, validación y formato de JSON de VS Code.
 *
 * - Lo que se escribe (si es JSON válido) se pasa al diagrama al momento: el lienzo se actualiza.
 * - Guardar (Ctrl+S) guarda el .tad. Con un JSON no válido no se guarda y se dice por qué.
 * - Lo que cambia en el diagrama (lienzo, panel de estilos…) aparece aquí.
 */
export class StylesDocuments implements vscode.FileSystemProvider {
      static readonly scheme = 'tad-styles';

      private readonly emitter = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
      readonly onDidChangeFile = this.emitter.event;
      /** Fecha de cada archivo virtual: cambia cuando cambian los estilos del diagrama, para que VS Code lo recargue. */
      private readonly mtimes = new Map<string, number>();

      static register(context: vscode.ExtensionContext): StylesDocuments {
            const provider = new StylesDocuments();
            context.subscriptions.push(
                  vscode.workspace.registerFileSystemProvider(StylesDocuments.scheme, provider, { isCaseSensitive: true }),
                  vscode.workspace.onDidChangeTextDocument(event => provider.changed(event)),
            );
            return provider;
      }

      /** Archivo virtual de estilos de un diagrama. */
      static uri(diagram: vscode.Uri): vscode.Uri {
            const name = diagram.path.replace(/\.(tad|tadiagram)$/i, '');
            return vscode.Uri.from({ scheme: StylesDocuments.scheme, path: `${name}.styles.json`, query: diagram.toString() });
      }

      /** Abre los estilos del diagrama en el editor de texto de VS Code. */
      static async open(diagram: vscode.Uri, column: vscode.ViewColumn = vscode.ViewColumn.Beside): Promise<void> {
            const document = await vscode.workspace.openTextDocument(StylesDocuments.uri(diagram));
            if (document.languageId !== 'json') await vscode.languages.setTextDocumentLanguage(document, 'json');
            await vscode.window.showTextDocument(document, { viewColumn: column, preview: false });
      }

      /** Diagrama del que son unos estilos (`tad-styles:`), o la misma Uri si no lo es. */
      static diagramOf(uri: vscode.Uri): vscode.Uri {
            return uri.scheme === StylesDocuments.scheme && uri.query ? vscode.Uri.parse(uri.query) : uri;
      }

      /**
       * Como "Reabrir con" en la pestaña de estilos (que, al ser otro archivo, no tiene el selector del .tad):
       * abre el diagrama con ese editor en el mismo lugar y cierra los estilos si no tienen cambios sin guardar.
       */
      static async reopen(styles: vscode.Uri, viewType: string): Promise<void> {
            const tab = vscode.window.tabGroups.all.flatMap(group => group.tabs)
                  .find(candidate => candidate.input instanceof vscode.TabInputText && candidate.input.uri.toString() === styles.toString());
            const column = tab?.group.viewColumn ?? vscode.ViewColumn.Active;
            await vscode.commands.executeCommand('vscode.openWith', StylesDocuments.diagramOf(styles), viewType, column);
            if (tab && !tab.isDirty) await vscode.window.tabGroups.close(tab);
      }

      watch(): vscode.Disposable {
            return new vscode.Disposable(() => undefined);
      }

      async stat(uri: vscode.Uri): Promise<vscode.FileStat> {
            const content = await this.readFile(uri);
            return { type: vscode.FileType.File, ctime: 0, mtime: this.mtime(uri), size: content.byteLength };
      }

      async readFile(uri: vscode.Uri): Promise<Uint8Array> {
            const diagram = await this.diagram(uri);
            return Buffer.from(formatStyles(stylesOf(diagram)), 'utf8');
      }

      /** Ctrl+S: los estilos van al .tad y se guarda. */
      async writeFile(uri: vscode.Uri, content: Uint8Array): Promise<void> {
            const styles = parseStyles(Buffer.from(content).toString('utf8'));
            if (typeof styles === 'string') throw vscode.FileSystemError.NoPermissions(styles);
            const diagram = await this.diagram(uri);
            await this.apply(diagram, styles);
            await diagram.save();
            this.mtimes.set(uri.toString(), Date.now());
      }

      readDirectory(): [string, vscode.FileType][] { return []; }
      createDirectory(): void { throw vscode.FileSystemError.NoPermissions('Los estilos del diagrama son un solo archivo.'); }
      delete(): void { throw vscode.FileSystemError.NoPermissions('Los estilos se borran desde el diagrama.'); }
      rename(): void { throw vscode.FileSystemError.NoPermissions('Los estilos del diagrama no se pueden renombrar.'); }

      private mtime(uri: vscode.Uri): number {
            const key = uri.toString();
            if (!this.mtimes.has(key)) this.mtimes.set(key, Date.now());
            return this.mtimes.get(key)!;
      }

      private async diagram(uri: vscode.Uri): Promise<vscode.TextDocument> {
            if (!uri.query) throw vscode.FileSystemError.FileNotFound(uri);
            return vscode.workspace.openTextDocument(vscode.Uri.parse(uri.query));
      }

      private async apply(diagram: vscode.TextDocument, styles: Record<string, unknown>): Promise<void> {
            const current = parseObject(diagram.getText());
            if (!current) throw vscode.FileSystemError.NoPermissions('El diagrama no es un JSON válido: corrígelo como texto antes de editar sus estilos.');
            if (JSON.stringify(current['styles'] ?? {}) === JSON.stringify(styles)) return;
            await replaceDocument(diagram, { ...current, styles }, () => undefined);
      }

      private changed(event: vscode.TextDocumentChangeEvent): void {
            if (!event.contentChanges.length) return;
            const document = event.document;
            // Se escribe en los estilos: si es JSON válido, el diagrama se actualiza ya (sin guardar).
            if (document.uri.scheme === StylesDocuments.scheme) {
                  const styles = parseStyles(document.getText());
                  if (typeof styles !== 'string') void this.diagram(document.uri).then(diagram => this.apply(diagram, styles)).catch(() => undefined);
                  return;
            }
            // Cambió un diagrama: sus estilos abiertos se ponen al día.
            const diagram = document.uri.toString();
            for (const open of vscode.workspace.textDocuments) {
                  if (open.uri.scheme !== StylesDocuments.scheme || open.uri.query !== diagram) continue;
                  const styles = stylesOf(document);
                  const shown = parseStyles(open.getText());
                  if (typeof shown !== 'string' && JSON.stringify(shown) === JSON.stringify(styles)) continue;
                  if (open.isDirty) {
                        // Con cambios sin guardar no se recarga: se reemplaza el texto (sigue sin guardar).
                        const edit = new vscode.WorkspaceEdit();
                        edit.replace(open.uri, new vscode.Range(0, 0, open.lineCount, 0), formatStyles(styles));
                        void vscode.workspace.applyEdit(edit);
                  } else {
                        this.mtimes.set(open.uri.toString(), Date.now());
                        this.emitter.fire([{ type: vscode.FileChangeType.Changed, uri: open.uri }]);
                  }
            }
      }
}

function stylesOf(diagram: vscode.TextDocument): unknown {
      return parseObject(diagram.getText())?.['styles'] ?? {};
}

function formatStyles(styles: unknown): string {
      return `${JSON.stringify(styles ?? {}, null, 2)}\n`;
}

/** Los estilos escritos, o por qué no valen. */
function parseStyles(text: string): Record<string, unknown> | string {
      let value: unknown;
      try { value = text.trim() ? JSON.parse(text) : {}; }
      catch (error) { return `JSON no válido: ${(error as Error).message}. Corrígelo para guardar los estilos.`; }
      return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : 'Los estilos deben ser un objeto JSON ({ … }).';
}
