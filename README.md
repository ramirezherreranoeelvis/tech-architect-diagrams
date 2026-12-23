# TechArchitect Diagrams

Diagramas escritos como código y acomodados en un lienzo, **dentro de VS Code** y unidos a tu proyecto.
Abre cualquier archivo `.tad` y lo verás como diagrama, con el mismo lienzo del editor web.

📘 **Documentación completa:** <https://www.techarchitectdiagrams.com/docs/extension>
🧪 **Pruébalo sin instalar nada:** <https://www.techarchitectdiagrams.com/prueba>

## Índice

1. [Instalación](#instalación)
2. [Tu primer diagrama](#tu-primer-diagrama)
3. [Qué hay en la barra TechArchitect](#qué-hay-en-la-barra-techarchitect)
4. [¿Diagrama o Proyecto diagrama?](#diagrama-o-proyecto-diagrama)
5. [El archivo .tad](#el-archivo-tad)
6. [Tipos de diagrama](#tipos-de-diagrama)
7. [Lo que hace con tu código](#lo-que-hace-con-tu-código)
8. [Atajos útiles](#atajos-útiles)
9. [Problemas frecuentes](#problemas-frecuentes)

## Instalación

Requiere **VS Code 1.90** o más reciente.

1. Abre **Extensiones** (Ctrl+Shift+X) y busca **TechArchitect Diagrams**.
2. Pulsa **Instalar**. → Aparece el icono de **TechArchitect** en la barra de la izquierda.

Las actualizaciones llegan solas desde el Marketplace; tus diagramas no se tocan.

**Desde un archivo `.vsix`** (sin Marketplace): **Extensiones** → **…** → **Instalar desde VSIX…**, elige `TechArchitectDiagram-<versión>.vsix` y ejecuta **Developer: Reload Window** (Ctrl+Shift+P). Para actualizar, instala el `.vsix` nuevo igual. O desde una terminal: `code --install-extension TechArchitectDiagram-<versión>.vsix`

## Tu primer diagrama

Primero abre la carpeta de tu proyecto en VS Code (**Archivo › Abrir carpeta…**).

**1. Crea el proyecto diagrama** (una sola vez)

1. Haz clic en el icono de **TechArchitect** en la barra de la izquierda. → Se abre el panel **Proyectos**.
2. Clic derecho sobre la carpeta principal → **Proyecto diagrama › Nuevo proyecto**. → Arriba aparece un cuadro con el nombre de la carpeta.
3. Pulsa **Enter**. → Sale el aviso "Proyecto diagrama creado en…".

**2. Crea un diagrama**

1. Clic derecho sobre la carpeta de la que trata (p. ej. `src/modelo`) → **Proyecto diagrama › Nuevo diagrama › Clases**.
2. Escribe el nombre y pulsa **Enter** (en clases, elige también los lenguajes). → El diagrama se abre, vacío.
3. Arrastra un `.java` desde el Explorador al lienzo **manteniendo Shift**. → La clase aparece con sus atributos y métodos.
4. Guarda con **Ctrl+S** (Ctrl+Z deshace).

¿Quieres ver un ejemplo de cómo se escribe cada tipo? Usa **Diagrama › Nuevo diagrama**: crea un diagrama suelto que trae un ejemplo.

## Qué hay en la barra TechArchitect

| Parte | Para qué sirve |
|---|---|
| **Proyectos** (izquierda) | Explorador solo de diagramas. Crear, mover, eliminar, copiar como instancia y arrastrar archivos al diagrama abierto. |
| **Vistas** (izquierda) | Qué se ve en el lienzo: etiquetas, cuerpo de las clases, zoom, puntos de conexión. |
| **Estilos del diagrama** (derecha) | Colores, tamaños y bordes del diagrama o del elemento seleccionado. |
| **Barra del editor** | Tema, código del diagrama, estilos en JSON y el archivo como texto. |

## ¿Diagrama o Proyecto diagrama?

| | **Proyecto diagrama** | **Diagrama** |
|---|---|---|
| Dónde se guarda | En la carpeta `.tad` del proyecto, copiando la ruta de la carpeta del clic | En la misma carpeta del clic |
| Cómo empieza | Vacío | Con un ejemplo |
| Extras | Nodos sueltos UML, casos de uso del proyecto, diagramas de carpetas ya vinculados | Lectura de código con `techarchitect.properties` |

```
mi-app/
  src/modelo/Usuario.java
  .tad/
    mi-app.tad                    el proyecto
    src/modelo/clases.class.tad   un diagrama del proyecto
```

En **Proyectos** los diagramas de `.tad` aparecen sobre su carpeta real (`src/modelo › clases`).

## El archivo .tad

El tipo sale del nombre (`tienda.use-case.tad`, `bd.er-mysql.tad`) o de la clave `"type"` en `nombre.tadiagram`.
Dentro hay un JSON:

| Clave | Qué guarda |
|---|---|
| `code` | El código del diagrama. |
| `styles` | Posiciones, tamaños y colores: lo que se mueve en el lienzo. |
| `theme` | Tema del diagrama. |
| `source` | Archivos `.sql` de un diagrama ER. |
| `root` | Carpeta real de un diagrama de carpetas. |
| `instanceOf` | La fuente de verdad, si es una instancia. |

## Tipos de diagrama

- **UML**: casos de uso, clases, secuencia, comunicación, actividad, objetos, componentes.
- **Entidad-relación**: lógico, MySQL, PostgreSQL, SQL Server.
- **Otros**: flujo, Gantt, componentes web, carpetas / paquetes.
- **Solo en la versión web**: BPMN, macroprocesos, estados y despliegue.

## Lo que hace con tu código

- **Clases**: arrastra un `.java` y entra con sus atributos, métodos y herencia. Crea clases, métodos y atributos que falten desde el diagrama.
- **Secuencia y comunicación**: los mensajes se vinculan a métodos reales y cambian cuando el método cambia.
- **Entidad-relación**: el diagrama lee tus `.sql` (incluso migraciones) y puede escribir los cambios.
- **Carpetas**: un mapa de las carpetas reales, que se sincroniza con el disco.
- **Casos de uso y Gantt**: casos de uso compartidos entre diagramas y secciones de Gantt vinculadas.
- **Instancias**: Ctrl+C / Ctrl+V en Proyectos pega un espejo del diagrama que siempre queda igual al original.
- Renombrar o borrar un archivo de clase se refleja en los diagramas que la usan.

Cada tema está explicado paso a paso en la [documentación](https://www.techarchitectdiagrams.com/docs/extension).

## Atajos útiles

| Gesto | Qué hace |
|---|---|
| **Clic con la rueda** en una clase o participante | Abre su archivo al lado |
| **Clic con la rueda** en un atributo o método (clases y componentes) | Abre la clase en él |
| **Clic con la rueda** en un mensaje vinculado | Abre la clase en ese método |
| **Ctrl+C / Ctrl+V** en Proyectos | Copia un diagrama y pega una instancia |
| **Shift** al soltar desde el Explorador | Añade lo arrastrado al diagrama |
| **Supr** en Proyectos | Eliminar (a la papelera) |

## Problemas frecuentes

| Qué pasa | Solución |
|---|---|
| No aparece una opción nueva | **Developer: Reload Window** |
| Al soltar desde el Explorador se añade la carpeta al espacio de trabajo | Suelta con **Shift**; si salió el aviso, *Cancel* |
| El diagrama muestra un error | El JSON no es válido: se conserva el último diagrama válido |

---

¿Quieres compilarla o colaborar? Mira [DEVELOPMENT.md](DEVELOPMENT.md) · Código: <https://github.com/ramirezherreranoeelvis/tech-architect-diagrams>
