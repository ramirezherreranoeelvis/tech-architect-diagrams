import * as vscode from 'vscode';
import * as path from 'path';
import { classFileIndex } from './member-sync';
import { codeScope, readCodeFile } from './code-files';
import { languageOfFile } from './code-types';
import { DIAGRAM_EXTENSION } from './diagram-types';
import { classFilesFor } from './class-paths';
import { diagramElements, isNodeFile, mirrorOf, projectOf, readCode } from './tad-project';
import { FLOW_LANGUAGES, FlowIndex, callTree, communicationCode, memberText, methodKey, methodLabel, previewOf, sequenceCode, type CallNode, type FlowLanguage, type FlowMethod, type FlowSource, type SequenceOptions } from './call-flow';

/**
 * "Crear secuencia (o comunicación) desde un método": desde una clase de un diagrama (clases, secuencia, comunicación,
 * objetos, componentes web) o desde el propio código, un panel:
 * - a la izquierda, los métodos de la clase y el elegido (el punto de inicio);
 * - a la derecha, quién lo llama: elegir uno lo vuelve el punto de inicio (y así se sube hasta el controlador o `main`);
 * - abajo, el nombre, el tipo de diagrama, ocultar getters y setters, qué clase atiende una interfaz con varias
 *   implementaciones, y una vista previa dibujada. "Crear diagrama" escribe `<nombre>.sequence.tad` (o
 *   `.communication.tad`) y lo abre.
 * Todo lo que hace el método entra al diagrama (call-flow.ts): `if`/`switch`/`when`/`try` → `alt` u `opt` (guardas en
 * comunicación), `for`/`while`/`forEach` → `loop` (iteración `*[…]` en comunicación).
 */

const sources = new Map<string, { version: number; source: FlowSource }>();

/** Los archivos de código del proyecto de `near` en los lenguajes con llaves (los leídos se recuerdan mientras no cambien). */
async function projectSources(near: vscode.Uri, languages?: readonly string[]): Promise<FlowSource[]> {
      const index = await classFileIndex();
      // Solo el proyecto del diagrama o archivo (la carpeta con su `.tad`): otro proyecto abierto puede tener las mismas clases.
      const inScope = await codeScope(near);
      const wanted = (uri: vscode.Uri) => {
            const language = languageOfFile(uri.path);
            return !!language && FLOW_LANGUAGES.includes(language as FlowLanguage) && (!languages?.length || languages.includes(language)) && inScope(uri);
      };
      // Sin carpetas ocultas (`.claude`, `.angular`…: copias o salidas del proyecto, no su código), y primero lo más
      // cercano al archivo de partida, que nunca queda fuera del límite.
      const hidden = (uri: vscode.Uri) => {
            const root = vscode.workspace.getWorkspaceFolder(uri)?.uri.path ?? '';
            return uri.path.slice(root.length).split('/').slice(0, -1).some(part => part.startsWith('.'));
      };
      const nearFolder = near.path.slice(0, near.path.lastIndexOf('/') + 1).toLowerCase();
      const distance = (uri: vscode.Uri) => {
            const a = nearFolder.split('/'), b = uri.path.toLowerCase().split('/');
            let same = 0; while (same < a.length && same < b.length && a[same] === b[same]) same++;
            return a.length - same + b.length - same;
      };
      const uris = [...index.values()].flat().filter(uri => wanted(uri) && !hidden(uri)).sort((a, b) => distance(a) - distance(b)).slice(0, 6000);
      if (FLOW_LANGUAGES.includes(languageOfFile(near.path) as FlowLanguage) && !uris.some(uri => uri.toString() === near.toString())) uris.unshift(near);
      const open = new Map(vscode.workspace.textDocuments.filter(document => document.isDirty).map(document => [document.uri.toString(), document.getText()]));
      const out: FlowSource[] = [];
      for (let i = 0; i < uris.length; i += 32) {
            await Promise.all(uris.slice(i, i + 32).map(async uri => {
                  const key = uri.toString();
                  const language = languageOfFile(uri.path) as FlowLanguage;
                  const dirty = open.get(key);
                  if (dirty !== undefined) { out.push({ file: key, text: dirty, language }); return; }
                  const stat = await vscode.workspace.fs.stat(uri).then(value => value, () => undefined);
                  if (!stat) return;
                  const version = stat.mtime + stat.size;
                  const known = sources.get(key);
                  if (known?.version === version) { out.push(known.source); return; }
                  const text = await vscode.workspace.fs.readFile(uri).then(bytes => new TextDecoder().decode(bytes), () => undefined);
                  if (text === undefined || text.length > 600_000) return;
                  const source: FlowSource = { file: key, text, language };
                  sources.set(key, { version, source });
                  out.push(source);
            }));
      }
      const read = (uri: vscode.Uri) => open.get(uri.toString()) ?? vscode.workspace.fs.readFile(uri).then(bytes => new TextDecoder().decode(bytes), () => undefined);
      // Los templates en otro archivo (`templateUrl` de Angular): enlazan componentes con métodos (siempre frescos).
      await Promise.all(out.map(async (source, k) => {
            const urls = [...source.text.matchAll(/\btemplateUrl\s*:\s*['"`]([^'"`]+)['"`]/g)].map(match => match[1]);
            if (!urls.length) return;
            const markup: Record<string, string> = {};
            for (const url of urls) { const text = await read(vscode.Uri.joinPath(vscode.Uri.parse(source.file), '..', url)); if (text !== undefined) markup[url] = text; }
            out[k] = { ...source, markup };
      }));
      // Vue: el código de sus `<script>` y su `<template>`.
      if (!languages?.length || languages.includes('typescript') || languages.includes('javascript')) {
            const vue = (await vscode.workspace.findFiles('**/*.vue', '**/node_modules/**', 2000)).filter(uri => inScope(uri) && !hidden(uri));
            await Promise.all(vue.map(async uri => {
                  const text = await read(uri);
                  if (text === undefined) return;
                  const scripts = [...text.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)];
                  const template = /<template\b[^>]*>([\s\S]*)<\/template>/.exec(text)?.[1];
                  out.push({
                        file: uri.toString(), text: scripts.map(match => match[2]).join('\n'),
                        language: scripts.some(match => /\blang\s*=\s*["']ts/.test(match[1])) ? 'typescript' : 'javascript',
                        ...(template ? { markup: { '': template } } : {}),
                  });
            }));
      }
      return out;
}

async function buildIndex(near: vscode.Uri, languages?: readonly string[]): Promise<FlowIndex> {
      return vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: 'Leyendo el código del proyecto…' }, async () => new FlowIndex(await projectSources(near, languages)));
}

export interface SequenceRequest {
      /** Nombres posibles de la clase (el del diagrama, su alias, el tipo tras `:`). */
      names: readonly string[];
      method?: string;
      /** El diagrama o archivo desde el que se pide (para buscar el código y dónde crear el diagrama). */
      near: vscode.Uri;
      languages?: readonly string[];
      /** Carpeta del diagrama nuevo (sin ella, se pregunta al crear). */
      folder?: vscode.Uri;
      /** El diagrama que se propone crear (comunicación si se pide desde uno de comunicación). */
      diagram?: DiagramKind;
      /** Se pidió desde un método concreto (no desde la clase): el panel no lista los métodos de la clase. */
      focused?: boolean;
}

export type DiagramKind = 'sequence' | 'communication';

/** Desde una clase de un diagrama. */
export async function sequenceFromClass(request: SequenceRequest, open: (uri: vscode.Uri) => Promise<void>): Promise<void> {
      const index = await buildIndex(request.near, request.languages);
      const type = request.names.find(name => index.types.has(name));
      if (!type) {
            const python = request.names.length && await vscode.workspace.findFiles(`**/*.py`, '**/node_modules/**', 1).then(found => found.length > 0, () => false);
            void vscode.window.showInformationMessage(`No encontré ${request.names[0] ?? 'la clase'} en el código del proyecto (Java, Kotlin, C#, TypeScript, JavaScript, PHP, Rust o Go)${python ? '. Python aún no se lee para secuencias.' : '.'}`);
            return;
      }
      const method = request.method && index.method(type, request.method) ? request.method : undefined;
      SequencePanel.show(index, { type, method }, { ...request, focused: !!method }, open);
}

/** Desde el código: el método donde está el cursor (o la clase, para elegir uno). */
async function sequenceFromEditor(open: (uri: vscode.Uri) => Promise<void>): Promise<void> {
      const editor = vscode.window.activeTextEditor;
      const document = editor?.document;
      const language = document && languageOfFile(document.uri.path);
      if (!editor || !document || !language || !FLOW_LANGUAGES.includes(language as FlowLanguage)) {
            void vscode.window.showInformationMessage('Abre un archivo de Java, Kotlin, C#, TypeScript, JavaScript, PHP, Rust o Go y pon el cursor en un método.');
            return;
      }
      const index = await buildIndex(document.uri);
      const offset = document.offsetAt(editor.selection.active);
      const file = document.uri.toString();
      let best: { type: string; method?: string; size: number } | undefined;
      for (const type of index.types.values()) {
            if (type.source.file !== file) continue;
            for (const method of type.methods) {
                  if (method.script) continue;
                  const end = (method.body ?? method.expression)?.end ?? method.at;
                  if (offset >= method.at && offset <= end + 1 && (!best || end - method.at < best.size)) best = { type: type.name, method: method.name, size: end - method.at };
            }
      }
      if (!best) {
            // Fuera de un método: la clase en la que está el cursor (la última declarada antes).
            // Fuera de un método: la clase en la que está el cursor (la última declarada antes) o el código suelto del archivo.
            const owner = [...index.types.values()].filter(type => type.source.file === file && !type.module && type.at <= offset).sort((a, b) => b.at - a.at)[0];
            const script = [...index.types.values()].find(type => type.source.file === file && type.module && type.methods.some(method => method.script));
            const fallback = owner ?? [...index.types.values()].find(type => type.source.file === file && !type.module);
            if (!owner && script) best = { type: script.name, method: 'script', size: 0 };
            else if (fallback) best = { type: fallback.name, size: 0 };
            else { void vscode.window.showInformationMessage('No encontré una clase en este archivo.'); return; }
      }
      const project = await projectOf(document.uri);
      const folder = project ? mirrorOf(project, vscode.Uri.joinPath(document.uri, '..')) : undefined;
      SequencePanel.show(index, { type: best.type, method: best.method }, { names: [best.type], near: document.uri, folder, focused: !!best.method }, open);
}

export function registerSequenceFromMethod(open: (uri: vscode.Uri) => Promise<void>): vscode.Disposable {
      return vscode.Disposable.from(
            vscode.commands.registerCommand('techArchitect.code.sequenceFromMethod', () => sequenceFromEditor(open)),
            vscode.commands.registerCommand('techArchitect.node.sequenceFromMethod', (arg?: unknown) => sequenceFromNode(arg, 'sequence', open)),
            vscode.commands.registerCommand('techArchitect.node.communicationFromMethod', (arg?: unknown) => sequenceFromNode(arg, 'communication', open)),
      );
}

/** Desde un nodo de clase (`<Clase>.uml.tad`, en Proyectos o el explorador): el mismo panel, con sus métodos. */
async function sequenceFromNode(arg: unknown, diagram: DiagramKind, open: (uri: vscode.Uri) => Promise<void>): Promise<void> {
      const uri = arg instanceof vscode.Uri ? arg : (arg as { resourceUri?: vscode.Uri } | undefined)?.resourceUri;
      if (!uri) return;
      // Un archivo de código: sus clases (el panel elige entre sus métodos).
      if (!isNodeFile(uri)) {
            const types = languageOfFile(uri.path) ? await readCodeFile(uri) : [];
            if (!types.length) { void vscode.window.showInformationMessage('No encontré una clase en este archivo.'); return; }
            const project = await projectOf(uri);
            await sequenceFromClass({ names: types.map(type => type.name), near: uri, folder: project ? mirrorOf(project, vscode.Uri.joinPath(uri, '..')) : undefined, diagram }, open);
            return;
      }
      const element = diagramElements((await readCode(uri)).code)[0];
      if (!element || /^(?:actor|usecase|component|object)$/i.test(element.keyword)) {
            void vscode.window.showInformationMessage('Este nodo no es una clase.');
            return;
      }
      await sequenceFromClass({ names: [element.id, ...(element.label ? [element.label] : [])], near: uri, folder: vscode.Uri.joinPath(uri, '..'), diagram }, open);
}

// ─── Panel ───────────────────────────────────────────────────────────────────────────────────────────────────────────

interface Start { type: string; method?: string }

type FromPanel =
      | { kind: 'ready' }
      | { kind: 'pick'; method: string }
      | { kind: 'startAt'; type: string; method: string }
      | { kind: 'back' }
      | { kind: 'implementation'; type: string; method: string; value: string }
      | { kind: 'options'; hideAccessors: boolean; actor: boolean; name: string; diagram: DiagramKind }
      | { kind: 'openCode'; type: string; method: string }
      | { kind: 'refresh' }
      | { kind: 'create' };

class SequencePanel {
      private start: Start;
      private readonly history: Start[] = [];
      private readonly implementations = new Map<string, string>();
      private hideAccessors = true;
      private actor = true;
      private diagram: DiagramKind;
      private name = '';
      private nameEdited = false;

      static show(index: FlowIndex, start: Start, request: SequenceRequest, open: (uri: vscode.Uri) => Promise<void>): void {
            const panel = vscode.window.createWebviewPanel('techArchitect.sequenceFromMethod', SequencePanel.title(start), vscode.ViewColumn.Active, { enableScripts: true, retainContextWhenHidden: true });
            new SequencePanel(panel, index, start, request, open);
      }

      private static title(start: Start): string { return `Diagrama desde ${start.type}${start.method ? `.${start.method}` : ''}`; }

      private constructor(private readonly panel: vscode.WebviewPanel, private index: FlowIndex, start: Start, private readonly request: SequenceRequest, private readonly open: (uri: vscode.Uri) => Promise<void>) {
            this.start = start;
            this.diagram = request.diagram ?? 'sequence';
            panel.webview.html = this.html();
            panel.webview.onDidReceiveMessage((message: FromPanel) => void this.receive(message).catch(error => void vscode.window.showErrorMessage(`Diagrama desde un método: ${String(error)}`)));
      }

      /** Todo lo que hace el método entra al diagrama; un actor lo llama (así se ve desde qué método empieza). */
      private options(): SequenceOptions {
            return { expand: () => true, actor: this.actor ? 'Usuario' : undefined, implementation: (type, method) => this.implementations.get(methodKey(type, method)), hideAccessors: this.hideAccessors };
      }

      private async receive(message: FromPanel): Promise<void> {
            switch (message.kind) {
                  case 'ready': break;
                  case 'pick': this.history.length = 0; this.start = { type: this.start.type, method: message.method }; break;
                  case 'startAt': if (this.start.method) this.history.push(this.start); this.start = { type: message.type, method: message.method }; break;
                  case 'back': { const previous = this.history.pop(); if (previous) this.start = previous; break; }
                  case 'implementation':
                        if (message.value) this.implementations.set(methodKey(message.type, message.method), message.value);
                        else this.implementations.delete(methodKey(message.type, message.method));
                        break;
                  case 'options':
                        this.hideAccessors = message.hideAccessors; this.actor = message.actor; this.diagram = message.diagram;
                        if (message.name !== this.name) { this.name = message.name; this.nameEdited = true; }
                        break;
                  case 'openCode': await this.openCode(message.type, message.method); return;
                  case 'refresh': this.index = await buildIndex(this.request.near, this.request.languages); break;
                  case 'create': await this.create(); return;
            }
            this.panel.title = SequencePanel.title(this.start);
            void this.panel.webview.postMessage({ kind: 'state', state: this.state() });
      }

      private defaultName(): string {
            const module = this.index.types.get(this.start.type)?.module;
            if (module && this.start.method === 'script') return module.replace(/\.[^.]+$/, '');
            return `${this.start.type}-${this.start.method ?? 'metodo'}`.replace(/[\\/:*?"<>|.]/g, '-');
      }

      private code(): string {
            if (!this.start.method) return '';
            const start = { type: this.start.type, method: this.start.method };
            return this.diagram === 'communication' ? communicationCode(this.index, start, this.options()) : sequenceCode(this.index, start, this.options());
      }

      /** Llamadas a una interfaz o clase abstracta con varias implementaciones: el usuario elige cuál la atiende. */
      private choices(): { type: string; method: string; options: string[]; value: string }[] {
            if (!this.start.method) return [];
            const out = new Map<string, { type: string; method: string; options: string[]; value: string }>();
            const visit = (nodes: readonly CallNode[]) => {
                  for (const node of nodes) {
                        const key = methodKey(node.type, node.method);
                        if (node.implementations.length > 1 && !out.has(key)) out.set(key, { type: node.type, method: node.method, options: node.implementations, value: this.implementations.get(key) ?? '' });
                        visit(node.children);
                  }
            };
            visit(callTree(this.index, { type: this.start.type, method: this.start.method }, this.options()));
            return [...out.values()];
      }

      private label(method: FlowMethod): string {
            const module = this.index.types.get(method.owner)?.module;
            if (method.script) return `${module ?? method.owner} (código del archivo)`;
            return module ? `${module} › ${method.name}()` : `${method.owner}.${method.name}()`;
      }

      private state(): unknown {
            const type = this.index.types.get(this.start.type)!;
            const methods = type.methods.filter(method => !method.isConstructor).map(method => ({ name: method.name, text: methodLabel(method), body: !!(method.body || method.expression) }));
            const start = this.start.method ? { type: this.start.type, method: this.start.method } : undefined;
            const root = start && this.index.method(start.type, start.method);
            if (!this.nameEdited) this.name = this.defaultName();
            const code = this.code();
            return {
                  type: type.name, title: type.module ?? `${type.kind === 'abstract' ? 'abstract class' : type.kind} ${type.name}`, methods,
                  method: start?.method, signature: root ? methodLabel(root) : '', focused: !!this.request.focused,
                  callers: start ? this.index.callers(start.type, start.method).map(method => ({ type: method.owner, method: method.name, label: this.label(method) })) : [],
                  history: this.history.map(item => { const method = this.index.method(item.type, item.method!); return method ? this.label(method) : `${item.type}.${item.method}()`; }),
                  choices: this.choices(),
                  preview: code ? previewOf(code, this.diagram) : undefined,
                  options: { hideAccessors: this.hideAccessors, actor: this.actor, name: this.name, diagram: this.diagram },
                  folder: this.request.folder ? vscode.workspace.asRelativePath(this.request.folder) : '',
            };
      }

      private async openCode(typeName: string, methodName: string): Promise<void> {
            const method = this.index.method(typeName, methodName);
            const type = this.index.types.get(typeName);
            const source = method?.source ?? type?.source;
            if (!source) return;
            const document = await vscode.workspace.openTextDocument(vscode.Uri.parse(source.file));
            const position = document.positionAt(method?.at ?? type!.at);
            await vscode.window.showTextDocument(document, { viewColumn: vscode.ViewColumn.Beside, selection: new vscode.Range(position, position), preview: true });
      }

      private async create(): Promise<void> {
            if (!this.start.method) return;
            const code = this.code();
            const suffix = `.${this.diagram}${DIAGRAM_EXTENSION}`;
            const name = (this.name.trim() || this.defaultName()).replace(/[\\/:*?"<>|.]/g, '-');
            let target: vscode.Uri | undefined;
            if (this.request.folder) {
                  await vscode.workspace.fs.createDirectory(this.request.folder);
                  for (let n = 1; n < 100; n++) {
                        const candidate = vscode.Uri.joinPath(this.request.folder, `${n === 1 ? name : `${name}-${n}`}${suffix}`);
                        if (!await vscode.workspace.fs.stat(candidate).then(() => true, () => false)) { target = candidate; break; }
                  }
            } else {
                  const base = vscode.workspace.getWorkspaceFolder(this.request.near)?.uri ?? vscode.Uri.joinPath(this.request.near, '..');
                  target = await vscode.window.showSaveDialog({ defaultUri: vscode.Uri.joinPath(base, `${name}${suffix}`), filters: { Diagrama: ['tad'] }, title: 'Guardar el diagrama' });
                  if (target && !target.path.toLowerCase().endsWith(suffix)) target = target.with({ path: target.path.replace(/(\.(?:sequence|communication))?(\.tad)?$/i, suffix) });
            }
            if (!target) return;
            // Dónde está cada clase del diagrama (ya se sabe: se leyó de ahí), para abrirla sin buscarla (ver class-paths.ts).
            const files = new Map<string, vscode.Uri>();
            for (const element of diagramElements(code)) {
                  for (const name of [element.type, element.label, element.id]) {
                        const type = name ? this.index.types.get(name) : undefined;
                        if (type && !type.module) { files.set(type.name, vscode.Uri.parse(type.source.file)); break; }
                  }
            }
            const classFiles = classFilesFor(target, files);
            await vscode.workspace.fs.writeFile(target, new TextEncoder().encode(`${JSON.stringify({ ...(Object.keys(classFiles).length ? { classFiles } : {}), code }, null, 2)}\n`));
            void vscode.window.showInformationMessage(`Se creó ${path.posix.basename(target.path)}.`);
            this.panel.dispose();
            await this.open(target);
      }

      private html(): string {
            const nonce = Array.from({ length: 24 }, () => Math.floor(Math.random() * 36).toString(36)).join('');
            return `<!DOCTYPE html>
<html lang="es"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>
  body { font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground); padding: 12px 16px; margin: 0; }
  h2 { font-size: 11px; text-transform: uppercase; letter-spacing: .06em; opacity: .75; margin: 0 0 8px; font-weight: 600; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 16px; align-items: start; }
  .grid > section, .grid > div { min-width: 0; }
  .box { overflow: hidden; border: 1px solid var(--vscode-panel-border, var(--vscode-widget-border, #8884)); border-radius: 6px; padding: 10px; background: var(--vscode-sideBar-background, transparent); }
  .stack { display: flex; flex-direction: column; gap: 14px; }
  .selected { border: 2px solid var(--vscode-focusBorder); border-radius: 6px; padding: 12px; text-align: center; }
  .selected .cls { opacity: .75; font-size: 12px; }
  .selected .sig { font-family: var(--vscode-editor-font-family); font-weight: 600; margin-top: 4px; word-break: break-word; text-align: center; }
  .row { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 8px; min-height: 24px; }
  .mono { font-family: var(--vscode-editor-font-family); font-size: 12px; }
  .muted { opacity: .6; }
  .link { background: none; border: none; color: var(--vscode-textLink-foreground); cursor: pointer; padding: 0; font: inherit; text-align: left; }
  .link:hover { text-decoration: underline; }
  .method { display: block; width: 100%; text-align: left; padding: 3px 6px; border-radius: 4px; border: none; background: none; color: inherit; cursor: pointer; font-family: var(--vscode-editor-font-family); font-size: 12px; }
  .method:hover, .caller:hover { background: var(--vscode-list-hoverBackground); }
  .method.on { background: var(--vscode-list-activeSelectionBackground); color: var(--vscode-list-activeSelectionForeground); }
  .list { max-height: 220px; overflow: auto; }
  .callers { max-height: 330px; overflow: auto; }
  .caller { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 4px 6px; border-radius: 4px; }
  .caller .link { font-family: var(--vscode-editor-font-family); font-size: 12px; }
  select, input[type=text] { background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border, #8884); border-radius: 3px; padding: 3px 5px; font: inherit; max-width: 100%; }
  .fields { display: flex; flex-direction: column; gap: 10px; }
  .fields input[type=text] { width: 100%; box-sizing: border-box; margin-top: 4px; }
  .kinds { display: flex; gap: 14px; }
  .preview { max-height: 440px; overflow: auto; padding: 6px; }
  .preview svg { display: block; }
  .preview svg.fit { max-width: 100%; height: auto; }
  button.primary { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: none; border-radius: 3px; padding: 6px 14px; cursor: pointer; font: inherit; }
  button.primary:hover { background: var(--vscode-button-hoverBackground); }
  button.primary:disabled { opacity: .5; cursor: default; }
  button.secondary { background: none; color: var(--vscode-textLink-foreground); border: none; padding: 6px 4px; cursor: pointer; font: inherit; }
  .hint { font-size: 11px; opacity: .65; }
</style></head>
<body>
<div class="grid">
  <section class="stack">
    <div id="methodsSection"><h2 id="methodsTitle">Métodos</h2><div class="box list" id="methods"></div></div>
    <div><h2>Punto de inicio</h2><div class="selected" id="selected"></div><div id="history" class="hint" style="margin-top:6px"></div></div>
  </section>
  <section><h2>Quién lo llama</h2><div class="box callers" id="callers"></div><div class="hint" style="margin-top:6px">Elige quién lo llama para empezar el diagrama desde ahí (y sigue subiendo si quieres).</div></section>
</div>
<div class="grid" style="margin-top:16px">
  <div class="fields">
    <h2>Diagrama</h2>
    <label>Nombre<input type="text" id="name"></label>
    <div class="kinds"><label class="row"><input type="radio" name="diagram" value="sequence" id="kindSequence"> Secuencia</label><label class="row"><input type="radio" name="diagram" value="communication" id="kindCommunication"> Comunicación</label></div>
    <label class="row"><input type="checkbox" id="actor"> Empezar con un actor (Usuario)</label>
    <label class="row"><input type="checkbox" id="accessors"> Ocultar getters y setters</label>
    <div id="choices"></div>
    <div class="hint" id="folder"></div>
    <div class="row"><button class="primary" id="create">Crear diagrama</button><button class="secondary" id="refresh" title="Volver a leer el código del proyecto">Releer código</button></div>
  </div>
  <div><h2>Vista previa</h2><div class="box preview" id="preview"></div></div>
</div>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const $ = (id) => document.getElementById(id);
  const el = (tag, props = {}, ...children) => { const node = document.createElement(tag); Object.assign(node, props); for (const child of children) node.append(child); return node; };
  const NS = 'http://www.w3.org/2000/svg';
  const svgEl = (tag, attrs = {}, text) => { const node = document.createElementNS(NS, tag); for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value)); if (text !== undefined) node.textContent = text; return node; };
  let state;
  const send = (message) => vscode.postMessage(message);
  const diagramKind = () => $('kindCommunication').checked ? 'communication' : 'sequence';
  const sendOptions = () => send({ kind: 'options', hideAccessors: $('accessors').checked, actor: $('actor').checked, name: $('name').value, diagram: diagramKind() });
  $('actor').addEventListener('change', sendOptions);
  $('name').addEventListener('change', sendOptions);
  $('accessors').addEventListener('change', sendOptions);
  $('kindSequence').addEventListener('change', sendOptions);
  $('kindCommunication').addEventListener('change', sendOptions);
  $('create').addEventListener('click', () => { sendOptions(); send({ kind: 'create' }); });
  $('refresh').addEventListener('click', () => send({ kind: 'refresh' }));
  const short = (text, max) => text.length > max ? text.slice(0, max - 1) + '…' : text;
  const css = (name, fallback) => getComputedStyle(document.body).getPropertyValue(name).trim() || fallback;
  const colors = () => ({ fg: css('--vscode-foreground', '#ccc'), line: css('--vscode-editorLineNumber-foreground', '#888'), accent: css('--vscode-textLink-foreground', '#4daafc'), box: css('--vscode-editorWidget-background', '#252526'), back: css('--vscode-sideBar-background', '#181818') });

  function markers(svg, fg) {
    const defs = svgEl('defs');
    const arrow = svgEl('marker', { id: 'a', viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: 'auto-start-reverse' });
    arrow.append(svgEl('path', { d: 'M0,0 L10,5 L0,10 z', fill: fg }));
    const open = svgEl('marker', { id: 'o', viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: 'auto-start-reverse' });
    open.append(svgEl('path', { d: 'M0,0 L10,5 L0,10', fill: 'none', stroke: fg }));
    defs.append(arrow, open); svg.append(defs);
  }

  function sequencePreview(preview) {
    const c = colors();
    const col = 150, top = 46, step = 24, n = preview.participants.length;
    const width = Math.max(320, n * col + 20);
    let depth = 0, y = top + 18;
    const items = [], frames = [], stack = [];
    for (const row of preview.rows) {
      if (row.t === 'open') { const frame = { y, depth, frame: row.frame, cond: row.cond, splits: [] }; frames.push(frame); stack.push(frame); depth++; y += 26; continue; }
      if (row.t === 'else') { const frame = stack[stack.length - 1]; if (frame) frame.splits.push({ y, cond: row.cond }); y += 26; continue; }
      if (row.t === 'end') { const frame = stack.pop(); if (frame) frame.end = y; depth = Math.max(0, depth - 1); y += 8; continue; }
      items.push({ ...row, y }); y += step;
    }
    const height = y + 16;
    const svg = svgEl('svg', { width, height, viewBox: '0 0 ' + width + ' ' + height, 'font-size': 11, 'font-family': 'var(--vscode-font-family)' });
    markers(svg, c.fg);
    const x = (index) => 10 + index * col + col / 2;
    preview.participants.forEach((name, index) => {
      svg.append(svgEl('line', { x1: x(index), y1: top, x2: x(index), y2: height - 6, stroke: c.line, 'stroke-dasharray': '4 3' }));
      svg.append(svgEl('rect', { x: x(index) - col / 2 + 8, y: 8, width: col - 16, height: 28, rx: 4, fill: c.box, stroke: c.accent }));
      svg.append(svgEl('text', { x: x(index), y: 26, 'text-anchor': 'middle', fill: c.fg }, short(name, 20)));
    });
    for (const frame of frames) {
      const left = 4 + frame.depth * 6, right = width - 4 - frame.depth * 6, end = frame.end ?? height - 8;
      svg.append(svgEl('rect', { x: left, y: frame.y, width: right - left, height: end - frame.y, fill: 'none', stroke: c.line, rx: 3 }));
      svg.append(svgEl('text', { x: left + 4, y: frame.y + 13, fill: c.accent, 'font-weight': 600 }, frame.frame + '  [' + short(frame.cond, 60) + ']'));
      for (const split of frame.splits) {
        svg.append(svgEl('line', { x1: left, y1: split.y, x2: right, y2: split.y, stroke: c.line, 'stroke-dasharray': '5 3' }));
        svg.append(svgEl('text', { x: left + 4, y: split.y + 13, fill: c.accent }, '[' + short(split.cond, 60) + ']'));
      }
    }
    for (const item of items) {
      const a = x(item.from), b = x(item.to);
      if (a === b) {
        svg.append(svgEl('path', { d: 'M' + a + ',' + (item.y - 2) + ' h24 v10 h-22', fill: 'none', stroke: c.fg, 'marker-end': 'url(#a)' }));
        svg.append(svgEl('text', { x: a + 30, y: item.y + 6, fill: c.fg }, short(item.text, 30)));
        continue;
      }
      svg.append(svgEl('line', { x1: a, y1: item.y + 4, x2: b, y2: item.y + 4, stroke: item.ret ? c.line : c.fg, 'stroke-dasharray': item.ret ? '4 3' : '', 'marker-end': item.ret ? 'url(#o)' : 'url(#a)' }));
      const span = Math.abs(b - a);
      svg.append(svgEl('text', { x: (a + b) / 2, y: item.y, 'text-anchor': 'middle', fill: item.ret ? c.line : c.fg }, short(item.text, Math.max(10, Math.floor(span / 6)))));
    }
    return svg;
  }

  function communicationPreview(preview) {
    // Como UML: cada objeto es «:Clase» subrayado (el actor, un muñeco), un enlace por pareja y, junto al enlace, una
    // flecha pequeña por sentido con sus mensajes numerados encima (los retornos, punteados).
    const c = colors();
    // En círculo (el primero arriba): así dos enlaces casi nunca comparten recta ni punto medio.
    const n = preview.participants.length, radius = Math.max(90, n * 34);
    const width = 2 * radius + 200, height = 2 * radius + 90, cx = width / 2, cy = radius + 45;
    const pos = preview.participants.map((_, index) => { const angle = -Math.PI / 2 + 2 * Math.PI * index / Math.max(1, n); return { x: cx + radius * Math.cos(angle), y: cy + radius * Math.sin(angle) }; });
    const svg = svgEl('svg', { class: 'fit', width, height, viewBox: '0 0 ' + width + ' ' + height, 'font-size': 11, 'font-family': 'var(--vscode-font-family)' });
    markers(svg, c.fg);
    const halo = { 'paint-order': 'stroke', stroke: c.back, 'stroke-width': 3, 'stroke-linejoin': 'round' };
    const list = (items) => items.length > 4 ? [...items.slice(0, 3), { text: '… +' + (items.length - 3), ret: items[3].ret }] : items;
    const labels = [];
    for (const link of preview.links) {
      const a = pos[link.a], b = pos[link.b];
      if (link.a === link.b) {
        svg.append(svgEl('path', { d: 'M' + (a.x - 30) + ',' + (a.y - 14) + ' C' + (a.x - 30) + ',' + (a.y - 60) + ' ' + (a.x + 30) + ',' + (a.y - 60) + ' ' + (a.x + 30) + ',' + (a.y - 14), fill: 'none', stroke: c.line }));
        list([...link.forward, ...link.backward]).forEach((item, i, all) => labels.push(svgEl('text', { x: a.x, y: a.y - 52 - (all.length - 1 - i) * 13, 'text-anchor': 'middle', fill: item.ret ? c.line : c.fg, ...halo }, short(item.text, 40))));
        continue;
      }
      svg.append(svgEl('line', { x1: a.x, y1: a.y, x2: b.x, y2: b.y, stroke: c.line }));
      const length = Math.hypot(b.x - a.x, b.y - a.y) || 1;
      const ux = (b.x - a.x) / length, uy = (b.y - a.y) / length;
      // La normal hacia arriba (o a la derecha si el enlace es vertical): ahí van los mensajes de a hacia b.
      let nx = -uy, ny = ux;
      if (ny > 0.01 || (Math.abs(ny) <= 0.01 && nx < 0)) { nx = -nx; ny = -ny; }
      const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
      const side = (texts, sign, dx, dy) => {
        if (!texts.length) return;
        const ox = mx + nx * sign * 9, oy = my + ny * sign * 9;
        const dashed = texts.every((item) => item.ret);
        labels.push(svgEl('line', { x1: ox - dx * 16, y1: oy - dy * 16, x2: ox + dx * 16, y2: oy + dy * 16, stroke: c.fg, 'stroke-dasharray': dashed ? '3 2' : '', 'marker-end': dashed ? 'url(#o)' : 'url(#a)' }));
        const shown = list(texts);
        const anchor = Math.abs(nx * sign) > 0.6 ? (nx * sign > 0 ? 'start' : 'end') : 'middle';
        const up = ny * sign < 0;
        shown.forEach((item, i) => {
          const k = up ? shown.length - 1 - i : i;
          labels.push(svgEl('text', { x: ox + nx * sign * 10, y: oy + ny * sign * 12 + (up ? -k * 13 : k * 13 + 8), 'text-anchor': anchor, fill: item.ret ? c.line : c.fg, ...halo }, short(item.text, 36)));
        });
      };
      side(link.forward, 1, ux, uy);
      side(link.backward, -1, -ux, -uy);
    }
    preview.participants.forEach((name, index) => {
      const p = pos[index], kind = preview.kinds[index];
      if (kind === 'actor') {
        const g = svgEl('g', { stroke: c.fg, fill: 'none', 'stroke-width': 1.3 });
        g.append(svgEl('circle', { cx: p.x, cy: p.y - 22, r: 6, fill: c.box }), svgEl('path', { d: 'M' + p.x + ',' + (p.y - 16) + ' v14 M' + (p.x - 9) + ',' + (p.y - 10) + ' h18 M' + p.x + ',' + (p.y - 2) + ' l-8,12 M' + p.x + ',' + (p.y - 2) + ' l8,12' }));
        svg.append(g);
        svg.append(svgEl('text', { x: p.x, y: p.y + 24, 'text-anchor': 'middle', fill: c.fg }, short(name, 22)));
        return;
      }
      svg.append(svgEl('rect', { x: p.x - 75, y: p.y - 14, width: 150, height: 28, rx: 2, fill: c.box, stroke: c.accent }));
      svg.append(svgEl('text', { x: p.x, y: p.y + 4, 'text-anchor': 'middle', fill: c.fg, 'text-decoration': 'underline' }, short(kind === 'file' ? name : ':' + name, 22)));
    });
    svg.append(...labels);
    return svg;
  }

  function render() {
    $('methodsTitle').textContent = 'Métodos de ' + state.type;
    const methods = $('methods'); methods.replaceChildren();
    if (!state.methods.length) methods.append(el('div', { className: 'muted', textContent: 'No tiene métodos.' }));
    for (const method of state.methods) {
      const button = el('button', { className: 'method' + (method.name === state.method ? ' on' : ''), textContent: method.text + (method.body ? '' : '  (sin cuerpo)') });
      button.addEventListener('click', () => send({ kind: 'pick', method: method.name }));
      methods.append(button);
    }
    const selected = $('selected'); selected.replaceChildren();
    if (state.method) {
      selected.append(el('div', { className: 'cls', textContent: state.title }));
      const sig = el('button', { className: 'link sig', textContent: state.signature, title: 'Ver en el código' });
      sig.addEventListener('click', () => send({ kind: 'openCode', type: state.type, method: state.method }));
      selected.append(sig);
    } else selected.append(el('div', { className: 'muted', textContent: 'Elige un método de la lista.' }));
    const history = $('history'); history.replaceChildren();
    if (state.history.length) {
      const back = el('button', { className: 'link', textContent: '← volver a ' + state.history[state.history.length - 1] });
      back.addEventListener('click', () => send({ kind: 'back' }));
      history.append(back);
    }
    const callers = $('callers'); callers.replaceChildren();
    if (!state.method) callers.append(el('div', { className: 'muted', textContent: '—' }));
    else if (!state.callers.length) callers.append(el('div', { className: 'muted', textContent: 'Nadie lo llama en el código del proyecto.' }));
    for (const caller of state.callers) {
      const start = el('button', { className: 'link', textContent: caller.label, title: 'Empezar desde aquí' });
      start.addEventListener('click', () => send({ kind: 'startAt', type: caller.type, method: caller.method }));
      const code = el('button', { className: 'link', textContent: '↗', title: 'Ver en el código' });
      code.addEventListener('click', () => send({ kind: 'openCode', type: caller.type, method: caller.method }));
      callers.append(el('div', { className: 'caller' }, start, code));
    }
    const choices = $('choices'); choices.replaceChildren();
    if (state.choices.length) choices.append(el('div', { className: 'hint', textContent: 'Interfaces con varias implementaciones: quién atiende la llamada' }));
    for (const choice of state.choices) {
      const select = el('select');
      select.append(el('option', { value: '', textContent: choice.type + ' (la interfaz)' }));
      for (const option of choice.options) select.append(el('option', { value: option, textContent: option, selected: option === choice.value }));
      select.addEventListener('change', () => send({ kind: 'implementation', type: choice.type, method: choice.method, value: select.value }));
      choices.append(el('div', { className: 'row' }, el('span', { className: 'mono', textContent: choice.type + '.' + choice.method + '()' }), select));
    }
    if (document.activeElement !== $('name')) $('name').value = state.options.name;
    $('accessors').checked = state.options.hideAccessors;
    $('actor').checked = state.options.actor;
    // Desde un método concreto no se listan los métodos de la clase: solo quién lo llama.
    $('methodsSection').style.display = state.focused ? 'none' : '';
    $('kindSequence').checked = state.options.diagram !== 'communication';
    $('kindCommunication').checked = state.options.diagram === 'communication';
    $('folder').textContent = state.folder ? 'Se creará en ' + state.folder : 'Al crear se pregunta dónde guardarlo.';
    const preview = $('preview'); preview.replaceChildren();
    if (!state.preview) preview.append(el('div', { className: 'muted', textContent: 'Elige un método.' }));
    else preview.append(state.preview.kind === 'communication' ? communicationPreview(state.preview) : sequencePreview(state.preview));
    $('create').disabled = !state.method;
  }

  window.addEventListener('message', (event) => { if (event.data?.kind === 'state') { state = event.data.state; render(); } });
  send({ kind: 'ready' });
</script></body></html>`;
      }
}
