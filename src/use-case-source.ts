import * as vscode from 'vscode';
import { log, openDiagramAt } from './diagram-editor';
import { revealInProjects } from './projects-view';
import { NODE_SUFFIX, insideTad, mirrorOf, projectOf, realOf } from './tad-project';
import { diagramsWith, useCaseIdsInDiagrams } from './use-case-links';
import { nodesChanged } from './project-nodes';
import { GENERAL_KINDS, generalUseCase, generalUseCases, sourceNodeOf, sourceNodes, useCaseIdFor, useCaseNodeText, type UseCase } from './use-cases';

/**
 * La fuente de verdad de un caso de uso o actor: el nodo `<id>.uml.tad` que está en una carpeta del usuario (con sus
 * diagramas dentro). "Nodos" solo lo muestra: el clic con la rueda y "Ver fuente de verdad" llevan siempre a
 * la fuente de verdad y, si aún no tiene, ofrecen crearla.
 */

/** Las clases de nodo que ofrece "Nuevo nodo UML", con su nombre. */
export const caseNodeKinds = () => GENERAL_KINDS.map(item => ({ kind: item.kind, label: item.one.charAt(0).toUpperCase() + item.one.slice(1) }));

const exists = (uri: vscode.Uri) => vscode.workspace.fs.stat(uri).then(() => true, () => false);
const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** Escribe la fuente de verdad de `useCase` en `folder` (dentro de `.tad`). */
export async function writeSourceNode(useCase: UseCase, folder: vscode.Uri): Promise<vscode.Uri> {
      let uri = vscode.Uri.joinPath(folder, `${useCase.id}${NODE_SUFFIX}`);
      // Otro nodo (una clase…) con ese nombre de archivo: el id no cambia, solo el archivo.
      for (let count = 2; await exists(uri); count++) uri = vscode.Uri.joinPath(folder, `${useCase.id}${count}${NODE_SUFFIX}`);
      await vscode.workspace.fs.createDirectory(folder);
      await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(useCaseNodeText(useCase)));
      nodesChanged(uri);
      log.info(`Casos de uso: ${useCase.label} (${useCase.id}) tiene su fuente de verdad en ${vscode.workspace.asRelativePath(uri)}`);
      return uri;
}

/**
 * "Nuevo nodo UML" → caso de uso, actor o sus variantes de negocio: pide el nombre y crea la fuente de verdad en
 * `folder`. Si en "Nodos" ya hay uno con ese nombre, es ese mismo caso (su id), no otro.
 */
export async function createCaseNode(kind: string, folder: vscode.Uri): Promise<vscode.Uri | undefined> {
      const general = GENERAL_KINDS.find(item => item.kind === kind);
      if (!general) return undefined;
      const name = await vscode.window.showInputBox({
            title: `Nuevo nodo: ${general.one}`,
            prompt: `Se creará en ${vscode.workspace.asRelativePath(realOf(folder))} como fuente de verdad; dentro puedes crear sus diagramas`,
            placeHolder: kind.startsWith('actor') ? 'Cliente' : 'Pagar pedido',
            validateInput: value => !value.trim() ? 'Escribe un nombre.' : /['"{}\\]/.test(value) ? 'El nombre no puede tener comillas, llaves ni \\' : !/[\p{L}\p{N}]/u.test(value) ? 'Usa al menos una letra o un número.' : undefined,
      });
      const label = name?.trim();
      if (!label) return undefined;
      const known = (await generalUseCases(folder, general.kind)).find(item => sameName(item.label, label));
      const sources = await sourceNodes(folder);
      const already = sources.find(item => (item.kind ?? 'usecase') === kind && (sameName(item.label, label) || item.id === known?.id));
      if (already) {
            void vscode.window.showInformationMessage(`"${already.label}" ya tiene su fuente de verdad en ${vscode.workspace.asRelativePath(realOf(vscode.Uri.joinPath(already.uri, '..')))}.`);
            return already.uri;
      }
      let id = known?.id;
      if (!id) {
            // Un id que no sea de otro caso o actor del proyecto (el id es lo que los identifica en todos los diagramas).
            const inDiagrams = await useCaseIdsInDiagrams(folder);
            const used = async (value: string) => inDiagrams.has(value) || sources.some(item => item.id === value) || !!await generalUseCase(value, folder);
            const base = useCaseIdFor(label);
            id = base;
            for (let count = 2; await used(id); count++) id = `${base}${count}`;
      }
      return writeSourceNode({ id, label, kind: general.kind }, folder);
}

/** Muestra un caso de uso o actor en Proyectos (si se ve) y lo abre. */
async function show(node: vscode.Uri): Promise<void> {
      await revealInProjects(node, { show: true, focus: false });
      await openDiagramAt(node);
}

/** Clic en un nodo de "Nodos": su fuente de verdad o, si no tiene, el primer diagrama donde está. */
export async function openNode(useCase: UseCase, near: vscode.Uri): Promise<void> {
      const node = (await generalUseCases(near)).find(item => item.id === useCase.id);
      if (node?.source) await openDiagramAt(node.source);
      else if (node?.diagrams.length) await openDiagramAt(node.diagrams[0], useCase.id);
}

/** Abre la fuente de verdad de un caso de uso o actor (nunca su instancia de "Nodos"); si no tiene, ofrece crearla. */
export async function openUseCaseSource(useCase: UseCase, near: vscode.Uri): Promise<void> {
      const source = await sourceNodeOf(useCase, near);
      if (source) { await show(source.uri); return; }
      const project = await projectOf(near);
      if (!project) return;
      const diagrams = await diagramsWith(useCase.id, near).catch((): { uri: vscode.Uri; code: string }[] => []);
      // Junto al diagrama de casos de uso que lo tiene; si no está en ninguno, en la carpeta del proyecto.
      const beside = diagrams.find(item => insideTad(item.uri));
      const owner = beside && await projectOf(beside.uri);
      const folder = beside && owner ? mirrorOf(owner, vscode.Uri.joinPath(realOf(beside.uri), '..')) : project.tad;
      const create = 'Crear la fuente de verdad', open = 'Abrir el diagrama que lo tiene';
      const answer = await vscode.window.showInformationMessage(
            `"${useCase.label}" aún no tiene fuente de verdad: solo está en sus diagramas. Se puede crear en ${vscode.workspace.asRelativePath(realOf(folder))}.`,
            ...(diagrams.length ? [create, open] : [create]));
      if (answer === create) {
            const uri = await writeSourceNode(useCase, folder);
            await vscode.commands.executeCommand('techArchitect.projects.refresh', true);
            await show(uri);
      } else if (answer === open) await openDiagramAt(diagrams[0].uri, useCase.id);
}
