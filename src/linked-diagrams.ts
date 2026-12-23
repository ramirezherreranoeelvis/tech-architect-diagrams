import { plainFolderCode } from './folder-drop';

/**
 * Carpetas de un diagrama de carpetas con su propio diagrama de carpetas: `"linkedDiagrams": { "src.app": "./mapa.folder.diagrams/app.folder.tad" }`
 * en su JSON (ids desde la carpeta exterior → ruta relativa al .tad, como `"root"`). Se crea y se quita desde el menú de
 * la carpeta, y el clic de la rueda sobre ella abre ese diagrama. Las rutas siguen a los diagramas (ver link-follow.ts).
 */
export const LINKED_DIAGRAMS_KEY = 'linkedDiagrams';

export function linkedDiagramsOf(json: Record<string, unknown>): Record<string, string> {
      const value = json[LINKED_DIAGRAMS_KEY];
      if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
      return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string' && !!entry[1].trim()));
}

/** El JSON con esos vínculos (sin ninguno, sin la clave). */
export function withLinkedDiagrams(json: Record<string, unknown>, links: Record<string, string>): Record<string, unknown> {
      const next = { ...json };
      if (Object.keys(links).length) next[LINKED_DIAGRAMS_KEY] = links; else delete next[LINKED_DIAGRAMS_KEY];
      return next;
}

/** Los ids de cada carpeta del código, desde la exterior (`src.app`). */
function folderPaths(code: string): Set<string> {
      const found = new Set<string>();
      const stack: string[] = [];
      for (const line of plainFolderCode(code).replace(/\r\n/g, '\n').split('\n')) {
            const open = /^\s*(?:folder|package)\s+([A-Za-z_]\w*)\b.*?(\{)?\s*$/i.exec(line);
            if (open) {
                  const at = stack.length ? `${stack.at(-1)}.${open[1]}` : open[1];
                  found.add(at);
                  if (open[2]) stack.push(at);
            } else if (/^\s*\}\s*$/.test(line)) stack.pop();
      }
      return found;
}

/**
 * Los vínculos tras un cambio del código: una carpeta movida (dentro de otra, o fuera) o con otro id conserva su
 * diagrama. El de una carpeta borrada se deja guardado: si vuelve, sigue vinculada.
 */
export function trackLinkedDiagrams(before: string, after: string, links: Record<string, string>): Record<string, string> {
      if (before === after || !Object.keys(links).length) return links;
      const old = folderPaths(before), now = folderPaths(after);
      const added = [...now].filter(id => !old.has(id)), removed = [...old].filter(id => !now.has(id));
      const last = (id: string) => id.slice(id.lastIndexOf('.') + 1), parent = (id: string) => id.slice(0, Math.max(0, id.lastIndexOf('.')));
      const next: Record<string, string> = {};
      for (const [id, target] of Object.entries(links)) {
            let to = id;
            if (removed.includes(id)) {
                  const moved = added.filter(other => last(other) === last(id));
                  const renamed = added.filter(other => parent(other) === parent(id));
                  if (moved.length === 1) to = moved[0];
                  else if (!moved.length && renamed.length === 1 && removed.filter(other => parent(other) === parent(id)).length === 1) to = renamed[0];
            }
            next[to] = target;
      }
      return next;
}
