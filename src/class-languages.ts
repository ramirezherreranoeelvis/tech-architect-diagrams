import * as vscode from 'vscode';
import type { DiagramElement } from './tad-project';

/**
 * Lenguajes de un diagrama de clases (`"languages"` del .tad): para qué lenguajes se crean los archivos de sus
 * clases con "Crear clases que faltan…". Se eligen al crear el diagrama y se cambian con "Lenguajes del diagrama…".
 *
 * Cada figura del diagrama (clase, clase abstracta, interfaz, enumeración, record) se escribe con lo que el
 * lenguaje tiene; si no lo tiene, con lo más parecido (un record es `@dataclass(frozen=True)` en Python, `data
 * class` en Kotlin, un `type` de solo lectura en TypeScript, un `struct` en Rust o Go…).
 */
export interface ClassLanguage {
      id: string;
      label: string;
      /** Cómo queda cada figura en el lenguaje (lo que se muestra al elegirlo). */
      kinds: string;
      file: (name: string) => string;
}

export const CLASS_LANGUAGES: readonly ClassLanguage[] = [
      { id: 'java', label: 'Java', kinds: 'class, abstract class, interface, enum, record', file: name => `${name}.java` },
      { id: 'kotlin', label: 'Kotlin', kinds: 'class, abstract class, interface, enum class, data class', file: name => `${name}.kt` },
      { id: 'csharp', label: 'C#', kinds: 'class, abstract class, interface, enum, record', file: name => `${name}.cs` },
      { id: 'typescript', label: 'TypeScript', kinds: 'class, abstract class, interface, enum, type', file: name => `${name}.ts` },
      { id: 'javascript', label: 'JavaScript', kinds: 'class, Object.freeze (enum)', file: name => `${name}.js` },
      { id: 'python', label: 'Python', kinds: 'class, ABC, Protocol, Enum, dataclass', file: name => `${snake(name)}.py` },
      { id: 'php', label: 'PHP', kinds: 'class, abstract class, interface, enum, readonly class', file: name => `${name}.php` },
      { id: 'rust', label: 'Rust', kinds: 'struct, trait, enum', file: name => `${snake(name)}.rs` },
      { id: 'go', label: 'Go', kinds: 'struct, interface, const (enum)', file: name => `${snake(name)}.go` },
];

/** Lenguajes guardados en el diagrama (`"languages"`), solo los conocidos. */
export function languagesOf(json: Record<string, unknown>): string[] {
      const value = json['languages'];
      return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string' && CLASS_LANGUAGES.some(language => language.id === id)) : [];
}

/** Ventana para elegir los lenguajes del diagrama (varios). `undefined` si se cancela. */
export async function pickLanguages(current: readonly string[], title = 'Lenguajes del diagrama de clases'): Promise<string[] | undefined> {
      const picked = await vscode.window.showQuickPick(
            CLASS_LANGUAGES.map(language => ({ label: language.label, description: language.kinds, id: language.id, picked: current.includes(language.id) })),
            { title, placeHolder: 'Lenguajes para los que se crean las clases del diagrama (puedes cambiarlos después)', canPickMany: true },
      );
      return picked?.map(item => item.id);
}

/** Figuras del diagrama de clases que se escriben como archivos. */
export function classElements(elements: readonly DiagramElement[]): DiagramElement[] {
      return elements.filter(element => ['class', 'abstract class', 'interface', 'enum', 'record'].includes(element.keyword));
}

export interface Member {
      visibility: '+' | '-' | '#' | '~' | ''; name: string; type: string; params: { name: string; type: string }[]; method: boolean; literal: boolean;
      /** `{static}`: de la clase, no de cada objeto. */
      isStatic?: boolean;
      /** `{abstract}`: un método sin cuerpo. */
      isAbstract?: boolean;
}

/** `+guardar(id: int): void {static}`, `-nombre: String`, `String nombre`, `ACTIVO` → partes de un miembro. */
export function member(text: string, kind: string): Member | undefined {
      let rest = text.trim().replace(/[;,]$/, '');
      if (!rest) return undefined;
      // Propiedades UML al final: `{static}`, `{abstract}`, `{readOnly}`…
      const props = new Set<string>();
      rest = rest.replace(/\s*((?:\{[^{}]*\}\s*)+)$/, (_, block: string) => {
            for (const match of block.matchAll(/\{([^}]*)\}/g)) match[1].split(',').forEach(prop => props.add(prop.trim().toLowerCase()));
            return '';
      });
      const visibility = /^[+\-#~]/.test(rest) ? rest[0] as Member['visibility'] : '';
      if (visibility) rest = rest.slice(1).trim();
      for (let word; (word = /^(static|final|abstract)\s+/.exec(rest));) { props.add(word[1]); rest = rest.slice(word[0].length); }
      const parsed = memberParts(rest, visibility, kind);
      if (!parsed) return undefined;
      if (props.has('static') && !parsed.literal) parsed.isStatic = true;
      if (props.has('abstract') && parsed.method) parsed.isAbstract = true;
      return parsed;
}

function memberParts(rest: string, visibility: Member['visibility'], kind: string): Member | undefined {
      if (kind === 'enum' && /^[A-Za-z_]\w*$/.test(rest)) return { visibility, name: rest, type: '', params: [], method: false, literal: true };
      const call = /^([A-Za-z_]\w*)\s*\(([^)]*)\)\s*(?::\s*(.+))?$/.exec(rest);
      if (call) {
            const params = call[2].split(',').map(param => param.trim()).filter(Boolean).map(param => {
                  const named = /^([A-Za-z_]\w*)\s*:\s*(.+)$/.exec(param);
                  if (named) return { name: named[1], type: named[2].trim() };
                  const typed = /^(.+)\s+([A-Za-z_]\w*)$/.exec(param);
                  return typed ? { name: typed[2], type: typed[1].trim() } : { name: param, type: '' };
            });
            return { visibility, name: call[1], type: (call[3] ?? 'void').trim(), params, method: true, literal: false };
      }
      const named = /^([A-Za-z_]\w*)\s*:\s*(.+)$/.exec(rest);
      if (named) return { visibility, name: named[1], type: named[2].trim(), params: [], method: false, literal: false };
      const typed = /^(.+)\s+([A-Za-z_]\w*)$/.exec(rest);
      if (typed) return { visibility, name: typed[2], type: typed[1].trim(), params: [], method: false, literal: false };
      return /^[A-Za-z_]\w*$/.test(rest) ? { visibility, name: rest, type: '', params: [], method: false, literal: kind === 'enum' } : undefined;
}

/** Tipo del diagrama (`string`, `int`, `List<Pedido>`…) en el lenguaje; los que no conoce, tal cual. */
export function typeIn(language: string, type: string): string {
      const text = type.trim();
      const generic = /^(?:List|ArrayList|Set|Collection|Array)<(.+)>$/.exec(text) ?? /^(.+)\[\]$/.exec(text);
      if (generic) {
            const item = typeIn(language, generic[1]);
            return ({ java: `List<${item}>`, kotlin: `List<${item}>`, csharp: `List<${item}>`, typescript: `${item}[]`, javascript: `${item}[]`, python: `list[${item}]`, php: 'array', rust: `Vec<${item}>`, go: `[]${item}` } as Record<string, string>)[language] ?? text;
      }
      const base = ({ string: 'string', str: 'string', char: 'string', number: 'double', int: 'int', integer: 'int', long: 'long', short: 'int', byte: 'int', double: 'double', float: 'float', decimal: 'double', bigdecimal: 'double', boolean: 'bool', bool: 'bool', void: 'void', date: 'date', localdate: 'date', localdatetime: 'datetime', datetime: 'datetime', any: 'any', object: 'any' } as Record<string, string>)[text.toLowerCase()];
      if (!base) return text;
      const table: Record<string, Record<string, string>> = {
            java: { string: 'String', int: 'int', long: 'long', double: 'double', float: 'float', bool: 'boolean', void: 'void', date: 'LocalDate', datetime: 'LocalDateTime', any: 'Object' },
            kotlin: { string: 'String', int: 'Int', long: 'Long', double: 'Double', float: 'Float', bool: 'Boolean', void: 'Unit', date: 'LocalDate', datetime: 'LocalDateTime', any: 'Any' },
            csharp: { string: 'string', int: 'int', long: 'long', double: 'double', float: 'float', bool: 'bool', void: 'void', date: 'DateOnly', datetime: 'DateTime', any: 'object' },
            typescript: { string: 'string', int: 'number', long: 'number', double: 'number', float: 'number', bool: 'boolean', void: 'void', date: 'Date', datetime: 'Date', any: 'unknown' },
            javascript: { string: 'string', int: 'number', long: 'number', double: 'number', float: 'number', bool: 'boolean', void: 'void', date: 'Date', datetime: 'Date', any: '*' },
            python: { string: 'str', int: 'int', long: 'int', double: 'float', float: 'float', bool: 'bool', void: 'None', date: 'date', datetime: 'datetime', any: 'Any' },
            php: { string: 'string', int: 'int', long: 'int', double: 'float', float: 'float', bool: 'bool', void: 'void', date: '\\DateTimeImmutable', datetime: '\\DateTimeImmutable', any: 'mixed' },
            rust: { string: 'String', int: 'i32', long: 'i64', double: 'f64', float: 'f32', bool: 'bool', void: '()', date: 'String', datetime: 'String', any: 'String' },
            go: { string: 'string', int: 'int', long: 'int64', double: 'float64', float: 'float32', bool: 'bool', void: '', date: 'time.Time', datetime: 'time.Time', any: 'any' },
      };
      return table[language]?.[base] ?? text;
}

/** Valor por defecto de un retorno en los lenguajes que lo piden en un esqueleto. */
export const javaLike = (vis: Member['visibility']) => ({ '+': 'public ', '-': 'private ', '#': 'protected ', '~': '', '': 'public ' })[vis];

/**
 * Código de una clase del diagrama en el lenguaje: su figura, sus atributos y sus métodos (vacíos, con un
 * "por implementar"). `pkg`: el paquete o espacio de nombres, si se sabe (Java, Kotlin, C#, PHP).
 */
export function classSource(language: string, element: DiagramElement, pkg?: string): string {
      const kind = element.keyword;
      const name = element.id;
      const members = element.parts.map(part => member(part.text, kind)).filter((item): item is Member => !!item);
      const fields = members.filter(item => !item.method && !item.literal);
      // Un método con el nombre de la clase es su constructor: asigna los parámetros que se llaman como un atributo.
      const constructors = kind === 'interface' || kind === 'record' ? [] : members.filter(item => item.method && item.name === name);
      // Los lenguajes con un solo constructor escriben el más completo.
      const single = [...constructors].sort((a, b) => b.params.length - a.params.length).slice(0, 1);
      const methods = members.filter(item => item.method && item.name !== name);
      const assigned = (m: Member) => m.params.flatMap(p => fields.filter(f => f.name === p.name && !f.isStatic));
      const literals = members.filter(item => item.literal);
      const lines: string[] = [];
      const t = (type: string) => typeIn(language, type);
      const todo = 'por implementar';
      switch (language) {
            case 'java': {
                  if (pkg) lines.push(`package ${pkg};`, '');
                  if (kind === 'record') {
                        lines.push(`public record ${name}(${fields.map(f => `${t(f.type)} ${f.name}`).join(', ')}) {`);
                  } else if (kind === 'enum') {
                        lines.push(`public enum ${name} {`, `    ${literals.map(l => l.name).join(', ')}${methods.length || constructors.length ? ';' : ''}`);
                  } else {
                        lines.push(`public ${kind === 'abstract class' ? 'abstract class' : kind === 'interface' ? 'interface' : 'class'} ${name} {`);
                        for (const f of fields) lines.push(`    ${kind === 'interface' ? '' : javaLike(f.visibility)}${f.isStatic ? 'static ' : ''}${t(f.type)} ${f.name};`);
                  }
                  for (const m of constructors) lines.push(`    ${kind === 'enum' ? '' : javaLike(m.visibility)}${name}(${m.params.map(p => `${t(p.type || 'Object')} ${p.name}`).join(', ')}) {`, ...assigned(m).map(f => `        this.${f.name} = ${f.name};`), '    }');
                  for (const m of methods) {
                        const signature = `${t(m.type)} ${m.name}(${m.params.map(p => `${t(p.type || 'Object')} ${p.name}`).join(', ')})`;
                        if (kind === 'interface' && m.visibility === '-') lines.push(`    private ${m.isStatic ? 'static ' : ''}${signature} {`, `        throw new UnsupportedOperationException("${todo}");`, '    }');
                        else if (kind === 'interface' && !m.isStatic) lines.push(`    ${signature};`);
                        else if (m.isAbstract && kind === 'abstract class') lines.push(`    ${javaLike(m.visibility)}abstract ${signature};`);
                        else lines.push(`    ${kind === 'interface' ? '' : javaLike(m.visibility)}${m.isStatic ? 'static ' : ''}${signature} {`, `        throw new UnsupportedOperationException("${todo}");`, '    }');
                  }
                  lines.push('}');
                  break;
            }
            case 'kotlin': {
                  if (pkg) lines.push(`package ${pkg}`, '');
                  const props = fields.map(f => `val ${f.name}: ${t(f.type)}`).join(', ');
                  if (kind === 'record') lines.push(`data class ${name}(${props})`);
                  else if (kind === 'enum') lines.push(`enum class ${name} {`, `    ${literals.map(l => l.name).join(', ')}`, '}');
                  else {
                        lines.push(`${kind === 'abstract class' ? 'abstract class' : kind === 'interface' ? 'interface' : 'class'} ${name} {`);
                        // Lo estático va en el `companion object`.
                        const body = (statics: boolean, pad: string) => {
                              for (const f of fields.filter(item => !!item.isStatic === statics)) lines.push(`${pad}${kind === 'interface' && !statics ? '' : f.visibility === '-' ? 'private ' : ''}var ${f.name}: ${t(f.type)}${kind === 'interface' && !statics ? '' : ' = TODO()'}`);
                              for (const m of methods.filter(item => !!item.isStatic === statics)) {
                                    const signature = `fun ${m.name}(${m.params.map(p => `${p.name}: ${t(p.type || 'Any')}`).join(', ')}): ${t(m.type)}`;
                                    lines.push(kind === 'interface' && !statics ? `${pad}${signature}` : m.isAbstract && kind === 'abstract class' ? `${pad}abstract ${signature}` : `${pad}${signature} = TODO("${todo}")`);
                              }
                        };
                        for (const m of constructors) lines.push(`    ${m.visibility === '-' ? 'private ' : m.visibility === '#' ? 'protected ' : ''}constructor(${m.params.map(p => `${p.name}: ${t(p.type || 'Any')}`).join(', ')}) {`, ...assigned(m).map(f => `        this.${f.name} = ${f.name}`), '    }');
                        body(false, '    ');
                        if ([...fields, ...methods].some(item => item.isStatic)) { lines.push('    companion object {'); body(true, '        '); lines.push('    }'); }
                        lines.push('}');
                  }
                  break;
            }
            case 'csharp': {
                  if (pkg) lines.push(`namespace ${pkg};`, '');
                  if (kind === 'record') lines.push(`public record ${name}(${fields.map(f => `${t(f.type)} ${cap(f.name)}`).join(', ')});`);
                  else if (kind === 'enum') lines.push(`public enum ${name}`, '{', `    ${literals.map(l => l.name).join(', ')}`, '}');
                  else {
                        lines.push(`public ${kind === 'abstract class' ? 'abstract class' : kind === 'interface' ? 'interface' : 'class'} ${name}`, '{');
                        for (const f of fields) lines.push(`    ${kind === 'interface' ? '' : javaLike(f.visibility)}${f.isStatic ? 'static ' : ''}${t(f.type)} ${cap(f.name)} { get; set; }`);
                        for (const m of constructors) lines.push(`    ${javaLike(m.visibility)}${name}(${m.params.map(p => `${t(p.type || 'object')} ${p.name}`).join(', ')})`, '    {', ...assigned(m).map(f => `        ${cap(f.name)} = ${f.name};`), '    }');
                        for (const m of methods) {
                              const signature = `${t(m.type)} ${cap(m.name)}(${m.params.map(p => `${t(p.type || 'object')} ${p.name}`).join(', ')})`;
                              lines.push(kind === 'interface' && !m.isStatic ? `    ${signature};`
                                    : m.isAbstract && kind === 'abstract class' ? `    ${javaLike(m.visibility)}abstract ${signature};`
                                    : `    ${kind === 'interface' ? '' : javaLike(m.visibility)}${m.isStatic ? 'static ' : ''}${signature} => throw new NotImplementedException("${todo}");`);
                        }
                        lines.push('}');
                  }
                  break;
            }
            case 'typescript': {
                  if (kind === 'record') lines.push(`export type ${name} = Readonly<{`, ...fields.map(f => `    ${f.name}: ${t(f.type)};`), '}>;');
                  else if (kind === 'enum') lines.push(`export enum ${name} {`, ...literals.map(l => `    ${l.name} = '${l.name}',`), '}');
                  else if (kind === 'interface') lines.push(`export interface ${name} {`, ...fields.map(f => `    ${f.name}: ${t(f.type)};`), ...methods.map(m => `    ${m.name}(${m.params.map(p => `${p.name}: ${t(p.type || 'unknown')}`).join(', ')}): ${t(m.type)};`), '}');
                  else {
                        lines.push(`export ${kind === 'abstract class' ? 'abstract class' : 'class'} ${name} {`);
                        const vis = (v: Member['visibility']) => v === '-' ? 'private ' : v === '#' ? 'protected ' : '';
                        for (const f of fields) lines.push(f.isStatic ? `    ${vis(f.visibility)}static ${f.name}: ${t(f.type)};` : `    ${vis(f.visibility)}${f.name}!: ${t(f.type)};`);
                        for (const m of single) lines.push(`    ${vis(m.visibility)}constructor(${m.params.map(p => `${p.name}: ${t(p.type || 'unknown')}`).join(', ')}) {`, ...assigned(m).map(f => `        this.${f.name} = ${f.name};`), '    }');
                        for (const m of methods) {
                              const signature = `${m.name}(${m.params.map(p => `${p.name}: ${t(p.type || 'unknown')}`).join(', ')}): ${t(m.type)}`;
                              if (m.isAbstract && kind === 'abstract class') lines.push(`    ${vis(m.visibility)}abstract ${signature};`);
                              else lines.push(`    ${vis(m.visibility)}${m.isStatic ? 'static ' : ''}${signature} {`, `        throw new Error('${todo}');`, '    }');
                        }
                        lines.push('}');
                  }
                  break;
            }
            case 'javascript': {
                  if (kind === 'enum') lines.push(`export const ${name} = Object.freeze({`, ...literals.map(l => `    ${l.name}: '${l.name}',`), '});');
                  else {
                        lines.push(...(kind === 'interface' ? ['/** Interfaz: impleméntala en una clase. */'] : kind === 'abstract class' ? ['/** Clase abstracta: no se instancia directamente. */'] : []));
                        lines.push(`export class ${name} {`);
                        for (const f of fields.filter(item => item.isStatic)) lines.push(`    /** @type {${t(f.type)}} */`, `    static ${f.visibility === '-' ? '#' : ''}${f.name};`);
                        const own = fields.filter(item => !item.isStatic);
                        const written = single[0];
                        if (written) lines.push(`    constructor(${written.params.map(p => p.name).join(', ')}) {`, ...own.map(f => `        /** @type {${t(f.type)}} */\n        this.${f.name} = ${assigned(written).includes(f) ? f.name : 'undefined'};`), '    }');
                        else if (own.length) lines.push(`    constructor(${own.map(f => f.name).join(', ')}) {`, ...own.map(f => `        /** @type {${t(f.type)}} */\n        this.${f.name} = ${f.name};`), ...(kind === 'record' ? ['        Object.freeze(this);'] : []), '    }');
                        for (const m of methods) lines.push(`    ${m.isStatic ? 'static ' : ''}${m.visibility === '-' ? '#' : ''}${m.name}(${m.params.map(p => p.name).join(', ')}) {`, `        throw new Error('${todo}');`, '    }');
                        lines.push('}');
                  }
                  break;
            }
            case 'python': {
                  const imports = new Set<string>();
                  const body: string[] = [];
                  const args = (m: Member) => [...(m.isStatic ? [] : ['self']), ...m.params.map(p => `${p.name}: ${t(p.type || 'Any')}`)].join(', ');
                  if (kind === 'enum') { imports.add('from enum import Enum'); body.push(`class ${name}(Enum):`, ...(literals.length ? literals.map(l => `    ${l.name} = "${l.name}"`) : ['    pass'])); }
                  else if (kind === 'record') { imports.add('from dataclasses import dataclass'); body.push('@dataclass(frozen=True)', `class ${name}:`, ...(fields.length ? fields.map(f => `    ${f.name}: ${t(f.type)}`) : ['    pass'])); }
                  else {
                        const abstract = kind === 'abstract class' || kind === 'interface';
                        if (abstract) imports.add('from abc import ABC, abstractmethod');
                        if (fields.some(f => f.isStatic)) imports.add('from typing import ClassVar');
                        body.push(`class ${name}${abstract ? '(ABC)' : ''}:`);
                        for (const f of fields) body.push(`    ${f.visibility === '-' ? '_' : ''}${f.name}: ${f.isStatic ? `ClassVar[${t(f.type)}]` : t(f.type)}`);
                        for (const m of single) body.push(`    def __init__(${args(m)}) -> None:`, ...(assigned(m).length ? assigned(m).map(f => `        self.${f.visibility === '-' ? '_' : ''}${f.name} = ${f.name}`) : ['        pass']));
                        // En una clase abstracta solo los `{abstract}`; en una interfaz, todos los que no son estáticos.
                        for (const m of methods) body.push(...(m.isStatic ? ['    @staticmethod'] : kind === 'interface' || m.isAbstract && abstract ? ['    @abstractmethod'] : []), `    def ${m.name}(${args(m)}) -> ${t(m.type)}:`, `        raise NotImplementedError("${todo}")`);
                        if (!fields.length && !methods.length && !constructors.length) body.push('    pass');
                  }
                  if ([...fields, ...methods].some(item => /\b(date|datetime)\b/.test(t(item.type)))) imports.add('from datetime import date, datetime');
                  if (body.join('\n').includes('Any')) imports.add('from typing import Any');
                  lines.push(...imports, ...(imports.size ? ['', ''] : []), ...body);
                  break;
            }
            case 'php': {
                  lines.push('<?php', '');
                  if (pkg) lines.push(`namespace ${pkg};`, '');
                  const vis = (v: Member['visibility']) => v === '-' ? 'private' : v === '#' ? 'protected' : 'public';
                  if (kind === 'enum') lines.push(`enum ${name}: string`, '{', ...literals.map(l => `    case ${l.name} = '${l.name}';`), '}');
                  else if (kind === 'record') lines.push(`final readonly class ${name}`, '{', `    public function __construct(${fields.map(f => `public ${t(f.type)} $${f.name}`).join(', ')}) {}`, '}');
                  else {
                        lines.push(`${kind === 'abstract class' ? 'abstract class' : kind === 'interface' ? 'interface' : 'class'} ${name}`, '{');
                        if (kind !== 'interface') for (const f of fields) lines.push(`    ${vis(f.visibility)} ${f.isStatic ? 'static ' : ''}${t(f.type)} $${f.name};`);
                        for (const m of single) lines.push(`    ${vis(m.visibility)} function __construct(${m.params.map(p => `${p.type ? `${t(p.type)} ` : ''}$${p.name}`).join(', ')})`, '    {', ...assigned(m).map(f => `        $this->${f.name} = $${f.name};`), '    }');
                        for (const m of methods) {
                              const signature = `${vis(m.visibility)} ${m.isStatic ? 'static ' : ''}function ${m.name}(${m.params.map(p => `${p.type ? `${t(p.type)} ` : ''}$${p.name}`).join(', ')}): ${t(m.type)}`;
                              const bodyless = kind === 'interface' || m.isAbstract && kind === 'abstract class';
                              lines.push(bodyless ? `    ${kind === 'interface' ? '' : 'abstract '}${signature};` : `    ${signature}`, ...(bodyless ? [] : ['    {', `        throw new \\RuntimeException('${todo}');`, '    }']));
                        }
                        lines.push('}');
                  }
                  break;
            }
            case 'rust': {
                  const pubOf = (v: Member['visibility']) => v === '-' ? '' : 'pub ';
                  // Estático: una función asociada, sin `&self`.
                  const fn = (m: Member) => `fn ${snake(m.name)}(${[...(m.isStatic ? [] : ['&self']), ...m.params.map(p => `${snake(p.name)}: ${t(p.type || 'String')}`)].join(', ')})${t(m.type) === '()' ? '' : ` -> ${t(m.type)}`}`;
                  if (kind === 'enum') lines.push('#[derive(Debug, Clone, Copy, PartialEq, Eq)]', `pub enum ${name} {`, ...literals.map(l => `    ${cap(l.name.toLowerCase())},`), '}');
                  else if (kind === 'interface' || kind === 'abstract class') lines.push(`pub trait ${name} {`, ...methods.map(m => `    ${fn(m)};`), '}');
                  else {
                        lines.push(`#[derive(Debug, Clone${kind === 'record' ? ', PartialEq' : ''})]`, `pub struct ${name} {`, ...fields.map(f => `    ${pubOf(f.visibility)}${snake(f.name)}: ${t(f.type)},`), '}');
                        if (methods.length || constructors.length) lines.push('', `impl ${name} {`, ...single.flatMap(m => [`    ${pubOf(m.visibility)}fn new(${m.params.map(p => `${snake(p.name)}: ${t(p.type || 'String')}`).join(', ')}) -> Self {`, `        todo!("${todo}")`, '    }']), ...methods.flatMap(m => [`    ${pubOf(m.visibility)}${fn(m)} {`, `        todo!("${todo}")`, '    }']), '}');
                  }
                  break;
            }
            case 'go': {
                  lines.push(`package ${pkg ?? 'main'}`, '');
                  const exported = (text: string, v: Member['visibility']) => v === '-' ? text.charAt(0).toLowerCase() + text.slice(1) : cap(text);
                  const sig = (m: Member) => `${exported(m.name, m.visibility)}(${m.params.map(p => `${p.name} ${t(p.type || 'any')}`).join(', ')})${t(m.type) ? ` ${t(m.type)}` : ''}`;
                  if ([...fields, ...methods].some(item => t(item.type).includes('time.'))) lines.push('import "time"', '');
                  if (kind === 'enum') lines.push(`type ${name} string`, '', 'const (', ...literals.map(l => `    ${name}${cap(l.name.toLowerCase())} ${name} = "${l.name}"`), ')');
                  else if (kind === 'interface' || kind === 'abstract class') lines.push(`type ${name} interface {`, ...methods.map(m => `    ${sig(m)}`), '}');
                  else {
                        lines.push(`type ${name} struct {`, ...fields.map(f => `    ${exported(f.name, f.visibility)} ${t(f.type)}`), '}');
                        for (const m of single) lines.push('', `func New${cap(name)}(${m.params.map(p => `${p.name} ${t(p.type || 'any')}`).join(', ')}) *${name} {`, `    return &${name}{${assigned(m).map(f => `${exported(f.name, f.visibility)}: ${f.name}`).join(', ')}}`, '}');
                        // Estático: una función del paquete, sin receptor.
                        for (const m of methods) lines.push('', `func ${m.isStatic ? '' : `(r *${name}) `}${sig(m)} {`, `    panic("${todo}")`, '}');
                  }
                  break;
            }
      }
      return `${lines.join('\n')}\n`;
}

function cap(text: string): string {
      return text.charAt(0).toUpperCase() + text.slice(1);
}

function snake(text: string): string {
      return text.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[\s-]+/g, '_').toLowerCase();
}
