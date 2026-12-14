# TechArchitect Diagrams: desarrollo y notas técnicas

Guía para compilar, probar y empaquetar la extensión, y notas detalladas de cada función. La guía para usuarios está en [README.md](README.md) y en <https://www.techarchitectdiagrams.com/docs/extension>.

Abre los archivos `*.tad` y `*.tadiagram` directamente como diagrama, con el mismo lienzo del diagramador
de este proyecto (`UiCanvasDiagram`), igual que VS Code muestra una vista previa al abrir un `.svg`.

## Nombre y formato del archivo

Dos formas de nombrar un diagrama:

| Nombre | Tipo |
|---|---|
| `nombre.<tipo>.tad`, p. ej. `tienda.use-case.tad`, `pago.sequence.tad`, `bd.er-mysql.tad` | Sale del nombre; `"type"` no hace falta. También vale sin guiones: `tienda.usecase.tad`, `bd.ermysql.tad`. |
| `nombre.tadiagram` (o `nombre.tad` sin tipo en el nombre) | Va dentro del JSON en `"type"`. |

Si el nombre trae un tipo y el JSON también, manda el del nombre.

El contenido es un JSON con los mismos datos que usa el modo prueba:

```json
{
  "type": "flow",
  "theme": "none-light",
  "code": "start inicio = Inicio\nprocess proceso = Procesar\nend fin = Fin\n\ninicio --> proceso\nproceso --> fin",
  "styles": {
    "nodes": {
      "inicio": { "x": 240, "y": 40 },
      "proceso": { "x": 240, "y": 160, "width": 200 }
    }
  }
}
```

| Clave    | Obligatoria | Qué es |
|----------|-------------|--------|
| `type`   | solo en `*.tadiagram` | Tipo de diagrama: `use-case`, `communication`, `sequence`, `class`, `er-logical`, `er-mysql`, `er-postgresql`, `er-sqlserver`, `flow`, `activity`, `component`, `web-component`, `folder`, `gantt`, `macro-process`, `bpmn-process`, `bpmn-collaboration`, `bpmn-choreography`, `bpmn-conversation`, `object`, `state`, `deployment`. |
| `code`   | sí (salvo con `source`) | Código del diagrama, con la misma sintaxis que el editor. |
| `styles` | no | JSON de estilos del lienzo: posiciones y tamaños (`nodes`), lados y rutas de las relaciones (`edges`), etc. Lo que se mueve en el lienzo se guarda aquí, nunca en `code`. |
| `theme`  | no | Tema del diagrama (`none-light`, `none-dark` o uno de los temas por defecto, p. ej. los del selector "Tema"). Sin él se usa `none-light` o `none-dark` según el tema de VS Code. |

| `source` | no | Archivos `.sql` de los que sale el código (solo diagramas ER de MySQL, PostgreSQL y SQL Server). Ver *SQL vinculado*. |

Las demás claves se conservan al guardar.

Ejemplos: `examples/biblioteca.use-case.tad`, `examples/tienda.er-mysql.tad` (vinculado a `examples/db/tienda.sql`), `examples/flujo-pedido.tadiagram` y
`examples/clases-tienda.tadiagram`.

## Cómo funciona

- `src/diagram-editor.ts` registra un `CustomTextEditorProvider` para `*.tad` y `*.tadiagram` (prioridad
  `default`: se abre como diagrama al hacer clic en el archivo).
- El webview carga un build aparte del proyecto Angular (proyecto `vscode-webview` en
  `angular.json`, entrada `src/vscode/main.ts`) que solo monta `UiCanvasDiagram` con los datos del
  archivo. Se compila en `vscode-extension/media/webview/`.
- El documento de texto es la fuente de verdad. Al mover nodos, redimensionarlos, editar en el
  lienzo o cambiar el tema, el webview envía `code`, `styles` y `theme` y la extensión los escribe
  con un `WorkspaceEdit`. Por eso funcionan **Ctrl+S**, **deshacer/rehacer** y el indicador de
  archivo modificado de VS Code.
- El diagrama ocupa todo el editor. El tema se elige con el botón **Tema del diagrama** (ícono de
  paleta) de la barra de título del editor, junto a **Abrir como texto (JSON)**.
- Si se edita el archivo como texto (botón **Abrir como texto (JSON)** en la barra del editor,
  o *Reopen Editor With… → Text Editor*), el diagrama abierto al lado se actualiza solo.
- Si el JSON no es válido, el diagrama muestra el error y conserva el último diagrama válido.

Limitaciones actuales:

- El código del diagrama se edita como texto JSON (campo `code`); el webview no incluye el editor
  de código del modo prueba.
- Las fuentes (JetBrains Mono, etc.) se cargan de Google Fonts; sin conexión se usan las del sistema.

## Diagramas de clases: lenguajes y crear clases

Al crear un diagrama de clases sale una ventana para elegir sus **lenguajes** (Java, Kotlin, C#, TypeScript,
JavaScript, Python, PHP, Rust, Go; varios a la vez). Se guardan en `"languages"` y se cambian con **Lenguajes del
diagrama…** (clic derecho en el lienzo, en el archivo, en Proyectos o la barra del editor).

**Crear clases que faltan…** crea, en la carpeta real del diagrama, el archivo de cada clase, clase abstracta,
interfaz, enum o record que aún no exista, con sus atributos y métodos vacíos; antes eliges cuáles. Si el lenguaje
no tiene esa figura usa lo más parecido: un record es `data class` en Kotlin, `@dataclass(frozen=True)` en Python,
un `type` de solo lectura en TypeScript, `readonly class` en PHP, un `struct` en Rust y Go; una interfaz es un
`trait` en Rust o un `Protocol`/`ABC` en Python.

## Diagrama de carpetas: crear lo que falta

**Crear carpetas que faltan…** (clic derecho en el lienzo o botón de la barra del editor) lista las carpetas y
archivos del diagrama que no existen en la carpeta real. Las carpetas vienen marcadas y los archivos, si los marcas,
se crean vacíos.

## Diagrama de carpetas: compactar, crear carpeta padre y quitar carpeta

En el menú de una carpeta del lienzo:

- **Compactar un nivel** / **Compactar hasta contenido**: une carpetas que solo tienen otra carpeta dentro (`java/org/techarquitec/backend`). En VS Code, "hasta contenido" sigue la carpeta en el disco, aunque las de dentro estén comprimidas. **Separar ruta** lo deshace. Solo cambia el diagrama.
- **Crear carpeta padre**: mete la carpeta (o el archivo) en una carpeta nueva, `nueva-carpeta`; cámbiale el nombre en el mismo menú.
- **Eliminar carpeta y conservar contenido**: quita la carpeta; lo que tenía pasa a la de arriba. Nada se mueve en el lienzo.

Estos dos últimos cambian el diagrama en el acto; en el proyecto quedan **pendientes** (`pendingFolders` en el .tad) hasta **Aplicar cambios a las carpetas** (menú del lienzo, o "Aplicar ahora" en el aviso). Antes de aplicar se muestra qué se moverá. Se mueve como al renombrar en el explorador (las extensiones de cada lenguaje pueden actualizar imports); nunca se sobrescribe: lo que choque con algo que ya existe no se hace y sigue pendiente. Una carpeta quitada se borra (a la papelera) solo si quedó vacía. **Descartar cambios de carpetas** deja el proyecto como está.

## SQL vinculado (diagramas ER de MySQL, PostgreSQL y SQL Server)

Para no repetir el SQL dentro del diagrama, el `.tad` puede apuntar a tus archivos `.sql` con
`"source"`, en lugar de `"code"`. Las rutas son relativas a la carpeta del propio `.tad`:

```json
{ "source": "../db/schema.sql" }
{ "source": ["../db/01-tablas.sql", "../db/02-relaciones.sql"] }
{ "source": "../db/migrations/*.sql" }
```

- **Un solo archivo**: lo que cambies en el diagrama (agregar o quitar tablas, columnas, relaciones) queda
  **pendiente**: el diagrama lo muestra y lo guarda en `"pending"`, pero el `.sql` no se toca. **Aplicar cambios
  al SQL** (clic derecho en el lienzo o el botón ✓ de la barra del editor) lo escribe y guarda en el `.sql`;
  **Descartar cambios** vuelve a lo que dice el `.sql`.
- **Varios archivos o un patrón** (`*` y `?` solo en el nombre del archivo): se unen en orden natural
  de nombre (`V1__`, `V2__`, `V10__`), por lo que las migraciones con `ALTER TABLE` se aplican en orden.
  El esquema se edita en los `.sql`; en el diagrama solo se guardan posiciones y tema.
- Si editas el `.sql` (aunque no lo hayas guardado), cambias de rama o aparece una migración nueva,
  el diagrama se actualiza solo.
- Si un archivo no existe, el diagrama lo indica arriba con la ruta que buscó.

**En un proyecto diagrama**: **Proyecto diagrama › Nuevo diagrama › Entidad-relación › MySQL / PostgreSQL / SQL
Server** crea `<nombre>.sql` en la carpeta del clic (o usa el que ya existe) y el diagrama en `.tad`, ya
vinculado a él.

**Eliminar**: en Proyectos, clic derecho sobre un diagrama → **Eliminar** (o Supr) lo manda a la papelera. Si está
vinculado a un `.sql`, pregunta si borrar también el SQL: por defecto (Enter) **no**.

**Vincular**
- Arrastra uno o varios `.sql` desde el explorador y suéltalos sobre el diagrama **manteniendo
  Shift** (sin Shift, VS Code abre el archivo en lugar de dárselo al diagrama).
- O usa **Vincular con archivo SQL…**: clic derecho sobre el `.tad` en el explorador, el menú
  **⋯** de la barra del editor del diagrama o la paleta de comandos.
- Siempre pide confirmación. Al aceptar, el diagrama se vuelve a dibujar con el contenido de esos
  `.sql` (si tenía SQL escrito en `"code"`, se reemplaza); posiciones y tema se conservan.

**Desvincular**: **Desvincular SQL** (clic derecho sobre el `.tad` o menú **⋯** del editor). Copia el
SQL actual al diagrama (`"code"`) y quita `"source"`; los `.sql` no se tocan.

El menú del clic derecho *dentro* del lienzo es el del propio diagramador, por eso estas opciones
están en el explorador y en la barra del editor.

## Carpeta vinculada (diagramas de carpetas)

Un diagrama de carpetas (`*.folder.tad`) puede vincularse a la carpeta real del proyecto con `"root"` (ruta relativa al `.tad`):

```json
{
  "root": "../backend",
  "code": "folder backend {
  folder src { ... }
}"
}
```

- **Ver carpeta / Ver archivo** (clic derecho sobre una carpeta o archivo del diagrama, también en las carpetas comprimidas) lo muestra en la barra lateral: en **Proyectos** de TechArchitect si es la vista abierta y lo tiene; si no, en el explorador de VS Code (o en el del sistema si está fuera del espacio de trabajo).
- **Clic de la rueda del mouse** sobre una carpeta hace lo mismo; sobre un archivo lo abre en el editor de al lado. En una carpeta comprimida, cada fila de la lista es su subcarpeta o archivo. Arrastrar con la rueda sigue moviendo el lienzo.
- **Ver comprimido / Ver expandido** (clic derecho sobre una carpeta con contenido) pone o quita su `type: list`.
- La coincidencia usa los nombres del diagrama (`as 'nombre'` o el alias) desde la carpeta exterior hasta el nodo. La carpeta exterior del diagrama puede ser la propia carpeta vinculada (`backend { src { … } }` con `"root": "../backend"`) o una hija suya; un nombre puede traer varias carpetas (`'src/main/java'`).
- Sin `"root"` se busca junto al `.tad` y en las carpetas del espacio de trabajo; si no hay coincidencia, el aviso ofrece vincular una carpeta.
- Para vincular: usa **Vincular con carpeta del proyecto…** (botón de la barra del editor o clic derecho sobre el `.folder.tad`). **Desvincular carpeta** solo quita `"root"`: no cambia ni el diagrama ni la carpeta.

## Barra izquierda: Proyectos y Vistas

En la barra de actividades (a la izquierda, junto al explorador) está **TechArchitect**, con dos secciones:

- **Proyectos**: un explorador como el de VS Code (con los iconos de tu tema) que solo muestra los diagramas (`.tad`) y las carpetas que llevan a ellos. Con clic derecho → **Archivos visibles…** (o el botón del filtro) eliges qué más ver: otros tipos de archivo (p. ej. `.java`), todos los archivos o todas las carpetas. El menú contextual trae **Nuevo diagrama** en las carpetas, **Abrir como texto** y vincular `.sql` o carpeta en los diagramas, mostrar en el explorador y copiar la ruta. Arrastrar desde Proyectos o desde el Explorador a un **diagrama de carpetas** **añade** lo arrastrado: una carpeta entra reducida (`type: list`, su contenido directo como lista) y un archivo como `file`, dentro de la carpeta del diagrama que corresponde a su ruta (si no hay ninguna, al final). Lo que ya está no se repite. También con clic derecho → **Añadir al diagrama de carpetas**. En los diagramas UML de **clases, componentes, secuencia, comunicación y objetos** se pueden soltar archivos del mismo modo: cada uno entra como un elemento con el nombre del archivo sin extensión (`class`, `component`, participante `object` u `object nombre: Clase`). Un `.java` soltado en un diagrama de clases entra con su tipo (`class`, `abstract class`, `interface`, `enum` o `record`), sus atributos y sus métodos con su visibilidad. Las carpetas solo entran en los diagramas de carpetas. Desde el Explorador hay que mantener **Shift** al soltar: sin Shift, VS Code añade las carpetas al espacio de trabajo (y pide reiniciar las extensiones; responde *Cancel*).
  - El clic derecho (sobre cualquier carpeta o archivo, o en **"…"** de la barra para la raíz) tiene dos secciones, cada una con lo suyo. La carpeta del espacio de trabajo se ve siempre como nodo para poder usar su menú.
    - **Proyecto diagrama ›**: **Nuevo proyecto** (crea `.tad` en la carpeta), **Nuevo diagrama ›** (en el proyecto) y **Nuevo nodo UML**.
    - **Diagrama ›**: diagramas independientes (`nombre.<tipo>.tad`, todo en un archivo, en la carpeta del clic). Trae **Nuevo diagrama ›** y **Configurar lectura de código**. Siempre crea un diagrama independiente, también dentro de un proyecto diagrama.
  - **Proyecto diagrama**: una carpeta `.tad` (como `.vscode`, pero de diagramas) marca dónde empieza el proyecto: la carpeta que la contiene y todo lo que hay dentro. `.tad` es una copia de la estructura del proyecto solo para sus diagramas y nodos sueltos: un diagrama creado con **Proyecto diagrama › Nuevo diagrama** sobre `src/modelo` se guarda en `.tad/src/modelo/`. Puede haber otro `.tad` más adentro (p. ej. en `backend/`): cada diagrama va al `.tad` más cercano hacia arriba. Si la carpeta no está en ningún proyecto, se ofrece crearlo ahí.

    ```
    mi-app/
      src/modelo/Usuario.java
      .tad/
        mi-app.tad                    { "name": "mi-app", "version": 1 }
        src/modelo/clases.class.tad   un diagrama del proyecto
        src/modelo/Pedido.uml.tad     un nodo suelto UML
    ```

    En el explorador se ve `.tad`; en Proyectos no: sus diagramas y nodos aparecen sobre la carpeta real (`src/modelo › clases`), como en el editor web. Al desplegar un diagrama se ven sus elementos y, en cada uno, sus atributos y métodos. La carpeta del proyecto lleva su nombre al lado.
  - **Nodo suelto UML** (`<Nombre>.uml.tad`): una clase, interfaz, enumeración, actor o componente que no está en ningún diagrama, solo para arrastrarlo desde Proyectos a uno. Se abre y edita como un diagrama de un solo elemento. Soltado en un diagrama del mismo tipo entra con su código (una clase con sus atributos y métodos); en otro, por su nombre.
  - **Diagrama de carpetas del proyecto**: empieza vacío y ya está unido a su carpeta real (sin **Vincular carpeta**). Arrastra lo que quieras o, con clic derecho en el lienzo, **Agregar todo**: añade el contenido de esa carpeta, con las carpetas comprimidas (clic derecho sobre una → **Ver expandido / Ver comprimido**). En un diagrama de clases, **Agregar todas las clases** añade los `.java` de su carpeta (y de las de dentro) y los nodos UML de clase del proyecto.
  - **Lectura de código** (diagramas independientes): un `techarchitect.properties` en una carpeta dice qué código se lee en ella y debajo (clic derecho → **Diagrama › Configurar lectura de código** lo crea). Esos archivos se ven en Proyectos junto a los diagramas para arrastrarlos, y al soltarlos en un diagrama de clases entran con su tipo, atributos y métodos. Sin ningún `.properties` se leen todos los lenguajes que la extensión sabe leer (hoy, Java).

    ```properties
    # *: todos los lenguajes que se saben leer (por defecto)
    types=*
    # o solo algunos, separados por comas:
    # types=java, python
    ```

    `*`, `types` vacío o sin la clave también son todos.
- **Vistas**: etiquetas de relaciones, cuerpo de las clases, etiquetas condicionales, controles de zoom y puntos de conexión; en diagramas ER, además, qué columnas y datos se ven (esas sí se guardan en el diagrama). Las demás no van en el diagrama: VS Code las recuerda y se aplican a todos los diagramas.

El código y los estilos de un diagrama se abren desde **Reabrir con** (la flecha junto al nombre del editor) o con los botones de la barra del diagrama, que los abren al lado:

- **Código del diagrama**: el código con el editor del proyecto (su resaltado y reglas) sobre el fondo del editor de VS Code. Si el diagrama está vinculado a un `.sql`, se edita ese archivo.
- **Estilos del diagrama (JSON)**: los `styles` en el editor de texto de VS Code (`<diagrama>.styles.json`), con su resaltado, plegado y validación de JSON. Lo que escribes se ve en el diagrama al momento si el JSON es válido; Ctrl+S guarda el `.tad`. Con un JSON no válido no se guarda y VS Code dice por qué.
- **Editor de texto**: el `.tad` completo como JSON. La paleta de elementos para arrastrar al lienzo es solo del editor web: VS Code no pasa el arrastre entre paneles.

**Eliminar** (menú o Supr) en Proyectos sirve para diagramas, carpetas y archivos: todo va a la papelera tras confirmar. Al borrar una carpeta con diagramas en `.tad`, por defecto esos diagramas se conservan (o elige "Eliminar también sus diagramas"). Las carpetas del espacio de trabajo y la propia `.tad` no se borran desde aquí.

**Sincronización** (clic derecho sobre una clase, interfaz, boundary, control o entity en un diagrama de clases o de comunicación): **Crear métodos faltantes** / **Crear atributos faltantes** escriben en su archivo `.java` lo que el diagrama tiene y el archivo no (los métodos, vacíos y por implementar; en comunicación también cuentan los mensajes que recibe). **Eliminar métodos sobrantes** / **Eliminar atributos sobrantes** solo ofrecen lo seguro: métodos vacíos que nadie llama y atributos que no se usan, sin anotaciones; los que tienen lógica no se tocan y nada se renombra. Siempre eliges qué cambiar y el archivo queda sin guardar (Ctrl+Z lo deshace). También están **Crear clase** (su archivo en la carpeta del diagrama, o en la subcarpeta del paquete o carpeta que la contiene en el diagrama) y **Eliminar clase** (a la papelera tras confirmar, avisando si otros archivos la usan; el elemento sigue en el diagrama). Si el diagrama acepta varios lenguajes, **Crear clase** pregunta en cuál, y lo demás busca el archivo en cualquiera de ellos (métodos y atributos, por ahora, solo en Java).

**Clic de la rueda** sobre una clase, boundary, control, entity u objeto: abre su archivo al lado y lo señala en Proyectos.

**Ver en qué diagramas está** (botón arriba de un archivo de código): lista los diagramas que tienen sus clases y abre el que elijas, llevando el lienzo hasta ese elemento (brilla unos instantes). También con clic derecho sobre el archivo en Proyectos o en el explorador. **Sincronizar herencia (extends / implements)** ajusta la cabecera del archivo a las relaciones del diagrama, sin tocar los tipos de fuera del diagrama. **Crear clase** escribe también su herencia del diagrama (`@extension` / `@implementation`); al soltar archivos `.java`, su `extends` / `implements` pasa al diagrama si la otra clase está en él.

Los diagramas creados con **Proyecto diagrama** empiezan vacíos (los de **Nuevo diagrama** traen un ejemplo).

## Panel de estilos (barra lateral derecha)

El panel de propiedades del editor web está en la **barra lateral secundaria** (la derecha, donde aparecen los chats de otras extensiones): vista **Estilos del diagrama**. Ábrelo con el botón del pincel en la barra del editor del diagrama o con **TechArchitect: Mostrar panel de estilos**. Si prefieres tenerlo en otro lado, arrástralo; VS Code recuerda dónde lo dejas.

- Muestra los estilos del diagrama activo y del elemento seleccionado en el lienzo; al cambiar de pestaña sigue al diagrama que abras.
- Lo que cambias ahí se escribe en el documento como los cambios del lienzo (`styles` del `.tad`; Ctrl+S y deshacer de siempre) y el lienzo se actualiza.
- Funciona con una copia oculta del lienzo en el panel (el panel de propiedades trabaja sobre un lienzo), sincronizada con el documento y con la selección del lienzo visible.
- La barra lateral secundaria para extensiones requiere una versión reciente de VS Code.

## Crear diagramas desde el explorador

Clic derecho sobre una carpeta (o un archivo) en el explorador → **Diagrama › Nuevo diagrama** (independiente) o **Proyecto diagrama › Nuevo diagrama** (en el `.tad` del proyecto); los dos ofrecen los mismos tipos:

- **UML** → Casos de uso, Clases, Secuencia, Comunicación / Colaboración, Actividad, Estados, Objetos, Componentes, Despliegue.
- **Entidad-relación** → Lógico, MySQL, PostgreSQL, SQL Server.
- Sueltos: Flujo, Gantt, Componentes web, Carpetas / Paquetes.

BPMN y Macroprocesos no se crean desde la extensión (los `.tad` que ya existen se siguen abriendo).

Pide el nombre del archivo, crea `<nombre>.<tipo>.tad` en esa carpeta (p. ej. `tienda.use-case.tad`;
si escribes el nombre terminado en `.tadiagram`, crea ese y guarda el tipo dentro) con la plantilla del tipo
(la misma de la app: `src/app/home/new-project/templates`) y lo abre como diagrama. También está
en la paleta de comandos: **TechArchitect: Nuevo diagrama…**.

Las plantillas se empaquetan con esbuild en `out/templates.js` al ejecutar `npm run compile`
(script `templates`); los menús están en `contributes.submenus` y `contributes.menus` de
`package.json`, y los tipos y grupos en `src/new-diagram.ts`.

## Compilar

Requisitos: las dependencias del proyecto Angular instaladas en la raíz (`bun install` o
`npm install`) y Node 20+.

```powershell
cd vscode-extension
npm install
npm run build
```

`npm run build` hace dos cosas:

1. `npm run build:webview` → `ng build vscode-webview` en la raíz (bundle Angular en `media/webview/`, tarda unos minutos).
2. `npm run compile` → `tsc` de la extensión en `out/`.

Mientras se trabaja solo en la extensión basta con `npm run compile` (o `npm run watch`). Tras
cambiar código Angular del lienzo hay que repetir `npm run build:webview`.

## Probar con F5 (Extension Development Host)

1. Abrir la carpeta `vscode-extension/` en VS Code (`code vscode-extension`).
2. Compilar el bundle del webview al menos una vez: `npm run build:webview`.
3. Pulsar **F5** (configuración *Ejecutar extensión (diagramas de ejemplo)*). Compila la extensión
   y abre una ventana nueva con la carpeta `examples/`.
4. En esa ventana, abrir `biblioteca.use-case.tad` o `flujo-pedido.tadiagram`: se muestra el diagrama. Mover un nodo marca el
   archivo como modificado; Ctrl+S lo guarda y Ctrl+Z lo deshace.

Para depurar el webview: en la ventana de pruebas, *Developer: Open Webview Developer Tools*.

## Empaquetar con `vsce`

```powershell
cd vscode-extension
npm run package
```

Genera `TechArchitectDiagram-<versión>.vsix` (ejecuta antes `vscode:prepublish`, que compila el
webview y la extensión). Para instalarlo:

```powershell
code --install-extension TechArchitectDiagram-<versión>.vsix
```

El identificador es `GatomontesRoselll.TechArchitectDiagram`; el icono está en `media/icon.png` (su original editable, `media/icon.svg`).

## Notas de cambios

### Diagrama de carpetas: Sincronización y diagramas

- Clic derecho en una carpeta → **Sincronización**:
  - **Actualizar**: compara la carpeta con el disco. Agrega las carpetas y archivos nuevos (por ejemplo, creados a mano) y quita los que ya no existen. Antes de aplicar te deja elegir qué cambios hacer.
  - **Crear carpeta padre**.
  - **Eliminar carpeta y conservar contenido**.
- El diagrama de carpetas nunca incluye la carpeta `.tad` ni los diagramas (`*.tad`, `*.tadiagram`), ni al agregar ni al actualizar.
- Vistas → **Ver diagramas en las carpetas** (desactivado por defecto): debajo de una línea, del color del borde, cada carpeta lista sus diagramas con su nombre y su tipo.
- Carpetas comprimidas (`type: list`): las filas van sin `+` por defecto. Haz clic en una fila para seleccionarla. Con clic derecho se abre su menú: **Visibilidad** (ninguna, `+`, `-`, `#`, `~`; se guarda en el estilo de la carpeta como `listVisibility`), renombrar y eliminar.
- Clic con la rueda del ratón también funciona en los participantes del diagrama de secuencia: abre el archivo de su clase.
- Secuencia: un `.java` arrastrado entra como clase con figura de objeto (`class pedido as "Pedido" { @shape = 'object' }`). **Cambiar tipo** solo cambia la palabra de su declaración, y se conservan el nombre, los atributos, los métodos, la figura y el icono. **Figura** (`@shape`) solo cambia el dibujo en este diagrama. Ninguno de los dos crea otro participante.
- Secuencia y comunicación: al crear un mensaje se abre **Método de …**. Ahí eliges un método del destino (los del diagrama y, en VS Code, los de su archivo `.java`) o escribes uno nuevo (`calcular(total: double): int`). Uno nuevo se agrega a la clase en el diagrama y en su `.java` (vacío, por implementar, sin guardar). El mensaje no escribe más código.
- Borrar el último elemento de un diagrama ya no pide confirmación (se deshace con Ctrl+Z).
- Secuencia: la figura **componente** se dibuja como en el diagrama de componentes: una caja con su icono, sin cuerpo. En las figuras clase y componente, clic derecho → **Ver cuerpo (atributos y métodos)** muestra el cuerpo de ese elemento; viene desmarcado por defecto y se guarda en sus estilos (`body.isVisible: true`).
- Selector de método de un mensaje: tiene un filtro (por defecto **Todos menos estáticos**; también Todos, Propios, Implementados, Heredados, Abstractos y Estáticos) y una lista de métodos. En Java los métodos se leen de su `.java` y de los de su padre (`extends`). Aparte hay un campo para crear un método nuevo.
- Diagrama de carpetas: **Ver diagramas en las carpetas** es de cada diagrama (`showDiagrams: true` en sus estilos). Cada diagrama sale con el icono del panel, y clic con la rueda del ratón lo abre.
- Secuencia: el nombre de un componente sin cuerpo va centrado y en letra normal, igual que en las demás figuras.
- Los nombres no se parten a mitad de palabra: una palabra larga queda entera y la caja crece. Para partirla hay que pedirlo en los estilos del elemento con `text.breakWords: true`.
- Arrastrar desde Proyectos: lo soltado va al diagrama activo, aunque en el mismo grupo haya otro diagrama abierto (por ejemplo, uno de carpetas).
- "Ver diagramas en las carpetas" también busca en el espejo `.tad` del proyecto, donde viven sus diagramas: funciona en un diagrama de una subcarpeta (por ejemplo, `src`), no solo en el de la raíz.
- Secuencia y comunicación: un mensaje se puede **vincular al método** que llama. Al elegir el método, la casilla "Vincular al método" viene marcada y escribe `@method` en el mensaje (`cli -> pedido: total(x) @method`).
  - El mensaje muestra la firma del método de la clase destino: parámetros, tipo de retorno y propiedades (`{async}`, `{final}`, `{static}`, `{abstract}`, escritas al final del método: `+cargar(id: int): Promise<Pedido> {async}`).
  - El retorno que contesta a esa llamada lleva el nombre que se le dé, con el tipo de retorno del método (`total: double`).
  - Si el método cambia en la clase (en el diagrama, o desde el código o desde otro diagrama mediante la sincronización), el mensaje cambia con él. Sin `@method`, el texto es libre.
  - Si se vincula un método del `.java` que la clase del diagrama aún no tiene, se le agrega.
- Diagrama de carpetas:
  - lo creado o borrado en el disco entra o sale solo de las carpetas que el diagrama ya muestra;
  - al expandir, cada subcarpeta sale comprimida con su contenido y compactada hasta él (`application/service`);
  - el código escrito con la forma interna (`folder x = { __as: 'X'`) se vuelve a escribir en la forma normal.
- Al guardar un `.java`, los diagramas de secuencia y comunicación del proyecto que tienen esa clase ponen al día sus métodos **vinculados** (`@method`). Si un método vinculado ya no está en el archivo y hay uno solo nuevo con los mismos tipos de parámetros y de retorno, se toma como renombrado: cambian el método de la clase y los mensajes que lo llaman.
- Editar un texto en el lienzo (mensaje, nombre, marco, condición): un clic o doble clic dentro del campo no cancela la edición. Se termina con Enter o con un clic fuera, y las dos guardan.
- Mensajes vinculados a un método: la clase de todos los diagramas es la de su archivo de código. Al abrir un diagrama de secuencia o comunicación, y al vincular un mensaje, la clase del diagrama toma de su `.java` la firma de cada método vinculado (y lo agrega si le falta). Un método renombrado en el `.java` se detecta comparando el archivo antes y después de guardarlo.
- Menú contextual de un mensaje (secuencia y comunicación): "Vincular al método" / "Desvincular del método". Copiar y pegar mensajes, y cambiar su estereotipo, conserva el vínculo.
- "Vista" (menú de una clase, objeto o componente, en secuencia y comunicación): ver u ocultar el cuerpo, y en la figura de clase sus atributos y sus métodos. Por defecto una clase muestra el cuerpo (con sus compartimentos aunque estén vacíos), un objeto no y un componente solo si tiene atributos o métodos.
- Clic con la rueda en un mensaje vinculado a un método: abre el archivo de la clase en ese método y lo resalta un momento.
- El selector de métodos de un mensaje es inmediato: los archivos de clase se buscan en un índice por nombre (se arma al activar y sigue lo que se crea o borra) en lugar de recorrer el proyecto en cada búsqueda.
- El **tipo** de un elemento (clase, objeto, boundary, control, entity, actor, componente…) es del proyecto: cambiarlo en un diagrama de secuencia o comunicación lo cambia en los demás que tienen esa clase (el último cambio manda). La **figura** (`@shape`) es de cada diagrama: los otros diagramas conservan la suya; en el diagrama donde se elige el tipo, la figura propia se quita para que se vea el tipo nuevo ("Predeterminada" = la del tipo).
- "Cambiar tipo" marca el tipo declarado, no la figura con que se dibuja. En comunicación, cambiar el tipo ya no borra el cuerpo (atributos y métodos).
- Al soltar un archivo de clase en un diagrama de secuencia o comunicación, entra con el tipo que la clase ya tiene en el proyecto (el de su declaración en el diagrama de secuencia o comunicación modificado más recientemente): `actor hijo as "Hijo"`, sin figura propia. Si no se usó en ninguno, como antes (clase dibujada como objeto en secuencia). Una clase ya declarada como `class` o componente cuenta como "ya estaba".
- Diagrama de flujo: el inicio y el fin son cápsulas (redondeados del todo) también en el tema "Ninguno" y en cualquier tema que no les dé otro radio.
- Diagrama de actividades: al soltar una clase (o un control, actor, componente…) se elige si entra como **carril** (`lane hijo as 'Hijo' @class Hijo`), como **actividad de uno de sus métodos** (`activity metodos = metodos() @method Hijo.metodos`, dentro del carril de su clase si lo hay) o las dos cosas. El vínculo es solo para navegar: clic con la rueda en el carril abre la clase, y en la actividad la abre en el método. La actividad sigue siendo abstracta, vive solo en el diagrama. Renombrar el carril o la actividad conserva el vínculo.
- El archivo de la clase es la fuente de verdad de los diagramas:
  - **Renombrarlo** (explorador, F2, o una refactorización que renombra el archivo) renombra la clase en todos los diagramas del proyecto que la usan, sin preguntar: declaración, etiqueta, tipos, relaciones y vínculos `@class` / `@method`. Los ids internos no cambian, así que el diseño se conserva.
  - **Borrarlo** (en Proyectos o en el explorador) pregunta si quitarla también de los diagramas que la usan; por defecto (Enter) se conservan. Si se elige quitarla, se borran su elemento, sus relaciones y mensajes y, en actividades, sus carriles y actividades vinculados (deshacer con Ctrl+Z en cada diagrama).
- Actividades, al soltar una clase: **Carril de la clase** (`lane hijo as 'Hijo' @class Hijo`) o **Carril de un método** (`lane hijoMetodos as 'Hijo.metodos' @method Hijo.metodos`; clic con la rueda: abre la clase en ese método). Ya no se ofrece crear una actividad de un método.
- Diagrama de objetos: un objeto pertenece a la clase de su tipo (`object ana: Cliente`). El clic con la rueda abre `Cliente`, no `ana`; si no existe, avisa que se puede crear con clic derecho → Sincronización → Crear clase. El tipo es opcional: un objeto sin tipo busca la clase por su nombre. Al crear la clase desde un objeto, sus valores pasan a ser atributos con el tipo deducido (`nombre = 'Ana'` → `String nombre`, `vip = true` → `boolean`, `2` → `int`, `59.80` → `double`).
- Diagrama de carpetas con "Ver diagramas en las carpetas": la lista de diagramas de cada carpeta se actualiza sola al crear, borrar o renombrar un diagrama del proyecto (en la carpeta o en su espejo de `.tad`), y también con Sincronización → Actualizar.
- Gantt: una sección puede (opcionalmente) estar vinculada a un caso de uso: `section "Gestionar acceso" @usecase casos-de-uso.acceso`. Se crea al arrastrar desde Proyectos un caso de uso (o un sistema: una sección por cada caso suyo) y soltarlo en el Gantt: a la altura de la primera sección entra como la primera, a la de la última al final, y entre dos secciones entre ellas. El clic con la rueda en la sección abre el diagrama de casos de uso en ese caso. Renombrar la sección conserva el vínculo; sin vínculo, una sección es como siempre.
- Las secciones de Gantt vinculadas siguen a su caso de uso: si se renombra, la sección se renombra sola; si se borra (o se borra su diagrama), se pregunta si quitar también la sección: por defecto (Enter) se conserva; o se quita y sus tareas pasan a la sección de arriba; o se quita con sus tareas (las que dependían de ellas dejan de hacerlo). Renombrar el diagrama de casos de uso actualiza los vínculos.
- **Casos de uso del proyecto**: en Proyectos, la carpeta de cada proyecto tiene "Casos de uso" (una abstracción: no se borra; está en `.tad/.use-cases/`). Ahí van los casos de uso generales, uno por nodo (`acceso.uml.tad`). Arrastra a ella un caso de uso (o un sistema: todos sus casos) de un diagrama de casos de uso para que sea general, y de ella a los diagramas (casos de uso, Gantt). Un caso que se usa en más de un lugar sube solo a general: al soltarlo en un Gantt, la sección queda `@usecase acceso`.
  - El clic con la rueda en una sección de Gantt abre solo el caso (su nodo), no el diagrama donde está.
  - Cambiar el nombre de un caso general (en su nodo o en cualquier diagrama) lo cambia en todos lados. Quitarlo de un diagrama solo lo quita de ese diagrama. Borrar su nodo pregunta si quitarlo también de los diagramas y Gantt que lo usan. Renombrar su nodo cambia su id en todos lados.
- Un caso de uso es del diagrama por defecto; solo se vuelve general al arrastrarlo a "Casos de uso" (ya no sube solo al usarlo en un Gantt: la sección queda `@usecase casos-de-uso.acceso`, o `@usecase acceso` si ese caso ya es general). El caso del diagrama se conserva y queda vinculado al general (mismo id), que es su fuente de verdad. Si ya hay un caso general con el mismo texto, se pregunta si vincular con ese (Enter): el caso del diagrama toma su id y su nombre (con su posición), y sus secciones de Gantt pasan al general; o crear uno nuevo. El clic con la rueda en una sección abre el caso general, o su diagrama si aún no lo es.
- En "Casos de uso", cada caso general es una carpeta: el clic abre solo el caso y despliega su carpeta. Dentro se ordena como se quiera, sin mover nada en el disco:
  - arrastra un diagrama del proyecto (secuencia, actividades…) a un caso o a una de sus carpetas para **vincularlo** (no se mueve);
  - clic derecho → **Nueva carpeta** (carpetas ficticias, una dentro de otra), **Renombrar carpeta**, **Quitar del caso de uso** (los diagramas no se tocan);
  - arrastra carpetas y vínculos para reordenarlos (o a otro caso de uso).
  - Se guarda en el nodo del caso (`"contents"`). Si un diagrama vinculado se renombra o se mueve en el explorador, el vínculo lo sigue; si ya no existe, se ve con un aviso.
  - Dentro de la carpeta de cada caso, primero el propio caso (su nodo: la fuente de verdad) y los diagramas de casos de uso que lo tienen (por su id). Estos salen solos, al revés de como se ve en el diagrama: no son vínculos agregados a mano ni la fuente de verdad, solo muestran el vínculo; para quitarlos, se quita el caso de ese diagrama. Los vínculos a mano pueden ser de cualquier tipo de diagrama.
- Clic con la rueda en un caso de uso de un diagrama de casos de uso (o en una sección de Gantt vinculada): abre solo su caso general y muestra su carpeta en Proyectos → "Casos de uso", desplegada; si aún es del diagrama, avisa que se arrastre a "Casos de uso".
- En un caso de uso (o una de sus carpetas) se puede crear un diagrama (clic derecho → Nuevo diagrama): vive en el caso (`.tad/.use-cases/<id>/…`), que es su dueño y su fuente de verdad, y queda vinculado donde se creó (se ve "· del caso"). Quitarlo del caso lo elimina (a la papelera, preguntando); eliminar el caso también elimina sus diagramas; renombrar el caso mueve su carpeta. "Proyecto diagrama" y "Añadir a diagrama" no se ofrecen ahí.
- "Casos de uso": un caso arrastrado ahí queda solo como caso (sin carpeta). Al desplegarlo muestra los diagramas de casos de uso donde está y sus relaciones (asociación, «include», «extend», generalización, con → si sale del caso y ← si llega). Se vuelve carpeta cuando se le vincula un diagrama, se le crea una carpeta o un diagrama: entonces muestra el caso (que se despliega igual) y lo vinculado.
- Diagrama de secuencia: arrastrar una lifeline a los lados sin pasar a sus vecinas cambia su distancia con la de la izquierda (`sequenceGap` en sus estilos, sumado a la automática; no deja que se monten). Las de la derecha la siguen y conservan su distancia. Pasar a una vecina la reordena como antes. Menú contextual de la lifeline → "Restablecer distancia" (solo con la de la izquierda).
- Un caso de uso general que no está en ningún diagrama de casos de uso (y sin contenido) se ve sin flecha para desplegar: no tiene nada que mostrar.
- Diagrama de secuencia: las lifelines con figura de caja también se arrastran agarrándolas por su nombre o estereotipo (antes eso movía el lienzo).
- Diagrama de secuencia: pasar el ratón sobre una barra de activación también ofrece crear un mensaje (como sobre la línea de vida).
- Instancias de diagramas (Proyectos): Ctrl+C / Ctrl+V (o clic derecho → Copiar / Pegar como instancia) pega una **instancia** del diagrama, que queda como **fuente de verdad**. Son un espejo exacto (código, posiciones, tamaños, colores) en ambos sentidos. Ícono verde: fuente de verdad; ámbar punteado: instancia. Clic derecho en una instancia → "Convertir en fuente de verdad" (la anterior pasa a ser instancia). Arrastrar sigue moviendo. Al mover la fuente de verdad sus instancias la siguen; al borrarla, su primera instancia pasa a serlo. La instancia guarda `"instanceOf": "<ruta>"`.
- Clic derecho en una instancia → "Abrir la fuente de verdad": abre el diagrama original y lo muestra en Proyectos.
- Un caso de uso creado en un diagrama de casos de uso pasa solo a "Casos de uso" del proyecto al guardar el diagrama (su caso general, sin carpeta). Si ya hay un caso general con el mismo nombre, pregunta si vincularlo con ese o crear uno nuevo.
- Proyectos: en el clic derecho y en el menú … de la barra, **Proyecto diagrama ›** va antes que **Diagrama ›**.
- README para usuarios (índice, instalación, primeros pasos) y documentación web en `/docs/extension` (buscador, índice por secciones, selector en móvil). Las notas técnicas pasaron a este archivo.
- Panel de estilos en VS Code: siempre en nivel **Esencial**, sin el selector "Mostrar" (`fixedStyleLevel` de `ui-panel-properties`). En la web el selector sigue igual.
- Proyectos muestra por defecto todos los archivos y carpetas (como el Explorador). **Archivos visibles…** está también en el panel **Vistas** (siempre, haya o no diagrama abierto) y en el **…** de la barra de Proyectos.
- Proyectos tiene cuatro carpetas generales por proyecto, con la misma lógica que "Casos de uso" (al guardar llegan solos, se vinculan por id, clic con la rueda): **Casos de uso** (`usecase`, `.tad/.use-cases/`), **Casos de uso de negocio** (`usecaseBusiness`, `.tad/.business-use-cases/`), **Actores** (`actor`, `.tad/.actors/`) y **Actores de negocio** (`actorBusiness`, `.tad/.business-actors/`). `GENERAL_KINDS` en `use-cases.ts`. Al Gantt solo van casos de uso, no actores. Rueda sobre un actor sin nodo general sigue abriendo su clase.
- Diagramas de casos de uso: aceptan `object` (menús "Añadir" y "Cambiar tipo"). Una clase soltada (nodo de clase o archivo de código) entra como `object <id>: <Clase>`, no como `actor`; el lienzo la dibuja `pedido : Pedido` (`typeName` del nodo, solo visual).
- Al guardar un diagrama de casos de uso pasa a su carpeta general todo caso o actor que aún no tiene nodo (no solo los nuevos desde que se abrió). No se vuelven a subir los que se borraron de la carpeta o cuya pregunta de vincular se cerró (en esa sesión). Cada elemento general lleva el ícono y la descripción de su carpeta. Los elementos con palabra clave camelCase (`actorBusiness`, `usecaseBusiness`…) ya se leen en Proyectos (antes salían como "nodo UML").
- Preparación para el Marketplace: `keywords`, `preview: true` y nueva `description` en package.json; `CHANGELOG.md` (va en el paquete); el README explica primero la instalación desde el Marketplace.
