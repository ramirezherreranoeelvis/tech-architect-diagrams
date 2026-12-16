import type * as vscode from 'vscode';

/** Archivos de diagrama: `nombre.<tipo>.tad` (el tipo sale del nombre) o `nombre.tadiagram` (el tipo va en "type"). */
export const DIAGRAM_EXTENSION = '.tad';

/**
 * Tipos de diagrama. `group` es el submenú de "Nuevo diagrama" en package.json
 * (techArchitect.menu.newDiagram.uml, .bpmn, .er); `null` va suelto. `fileName` es el nombre sugerido.
 */
export const NEW_DIAGRAMS: readonly { type: string; title: string; group: 'uml' | 'bpmn' | 'er' | null; fileName: string }[] = [
      { type: 'use-case', title: 'Casos de uso', group: 'uml', fileName: 'casos-de-uso' },
      { type: 'class', title: 'Clases', group: 'uml', fileName: 'clases' },
      { type: 'sequence', title: 'Secuencia', group: 'uml', fileName: 'secuencia' },
      { type: 'communication', title: 'Comunicación / Colaboración', group: 'uml', fileName: 'comunicacion' },
      { type: 'activity', title: 'Actividad', group: 'uml', fileName: 'actividad' },
      { type: 'state', title: 'Estados', group: 'uml', fileName: 'estados' },
      { type: 'object', title: 'Objetos', group: 'uml', fileName: 'objetos' },
      { type: 'component', title: 'Componentes', group: 'uml', fileName: 'componentes' },
      { type: 'deployment', title: 'Despliegue', group: 'uml', fileName: 'despliegue' },
      { type: 'bpmn-process', title: 'Procesos', group: 'bpmn', fileName: 'proceso' },
      { type: 'bpmn-collaboration', title: 'Colaboración', group: 'bpmn', fileName: 'colaboracion' },
      { type: 'bpmn-choreography', title: 'Coreografía', group: 'bpmn', fileName: 'coreografia' },
      { type: 'bpmn-conversation', title: 'Conversación', group: 'bpmn', fileName: 'conversacion' },
      { type: 'er-logical', title: 'Lógico', group: 'er', fileName: 'modelo' },
      { type: 'er-mysql', title: 'MySQL (físico)', group: 'er', fileName: 'base-datos' },
      { type: 'er-postgresql', title: 'PostgreSQL (físico)', group: 'er', fileName: 'base-datos' },
      { type: 'er-sqlserver', title: 'SQL Server (físico)', group: 'er', fileName: 'base-datos' },
      { type: 'flow', title: 'Flujo', group: null, fileName: 'flujo' },
      { type: 'macro-process', title: 'Macroprocesos', group: null, fileName: 'macroprocesos' },
      { type: 'gantt', title: 'Gantt', group: null, fileName: 'cronograma' },
      { type: 'web-component', title: 'Componentes web', group: null, fileName: 'componentes-web' },
      { type: 'folder', title: 'Carpetas / Paquetes', group: null, fileName: 'carpetas' },
      { type: 'system', title: 'Sistema', group: null, fileName: 'sistema' },
];

/** Los que se crean desde la extensión (Diagrama y Proyecto diagrama): sin BPMN ni Macroprocesos, que se siguen abriendo. */
// Estados y despliegue no se crean desde la extensión (los que ya existen se siguen abriendo).
export const CREATABLE_DIAGRAMS = NEW_DIAGRAMS.filter(diagram => diagram.group !== 'bpmn' && !['macro-process', 'state', 'deployment'].includes(diagram.type));

/**
 * Tipo según el nombre: `tienda.use-case.tad` → `use-case`. También acepta el tipo sin guiones
 * (`tienda.usecase.tad`, `bd.ermysql.tad`). `undefined` si el nombre no trae un tipo conocido.
 */
export function typeFromFileName(uri: vscode.Uri): string | undefined {
      const match = /\.([A-Za-z-]+)\.tad$/i.exec(uri.path);
      if (!match) return undefined;
      const suffix = match[1].toLowerCase().replace(/-/g, '');
      return NEW_DIAGRAMS.find(diagram => diagram.type.replace(/-/g, '') === suffix)?.type;
}
