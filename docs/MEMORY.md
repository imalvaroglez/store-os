# Store OS Memory · ADR 845 y contrato de consumo

**Piloto aislado, 13-dic-2026. Sin corte autorizado.** Mientras no exista una
decisión de activación, sigue vigente la configuración actual. No se puede
inferir exclusividad de una observación MCP. Ante esa incertidumbre, limitar
la operación incompatible a diagnóstico y documentar en GitHub. Continuar lo
independiente. [Evidencia del piloto](memory-evidence.md).

## Decisión

Mantener el nombre lógico `store-os-memory`. Tras el corte, sustituir el
grafo mutable por un cliente local de Python 3.11 con SQLite y JSON1 en el
mismo host y usuario. Un único directorio privado, una identidad provisionada
y una base sobre disco local, compartidos por todos los worktrees y agentes.
Sin red, paquetes adicionales, daemon ni servicios facturables. Los agentes
ejecutan el cliente por CLI desde una instalación común de la revisión
aprobada. No es un servidor MCP ni requiere que funcione el transporte MCP.

Un evento inmutable por operación, clave estable y puntero a última versión.
El archivo sellado conserva el origen y se consulta por segmento. Las
decisiones apuntan a la evidencia, los aprendizajes a hechos o hipótesis y
las ejecuciones a su ámbito. La autoridad se rige por
[STATUS-MODEL](STATUS-MODEL.md), [AGENTS](../AGENTS.md) y [LOOPS](../LOOPS.md).
La issue conserva contrato y etiqueta, el PR/SHA/CI aporta evidencia y el PO
autoriza. Los documentos versionados gobiernan. Ninguna fila cambia estados
de GitHub, sustituye gates ni alimenta otro tablero o reconciliador.

Alternativas descartadas. Dividir entidades MCP reduce volumen pero conserva
la carrera entre leer y escribir. Un archivo por agente no coordina escritores.
Un servicio remoto añade operación, superficie de acceso y exposición a costo.
SQLite proporciona una transacción local común. No usar en red, carpetas
sincronizadas, copias por agente o distintos hosts. Si no se acredita la
misma ruta física, identidad, reloj fiable y cliente compatible, solo lectura.
La identidad evita aperturas accidentales y la creación silenciosa. Una copia
binaria ajena al procedimiento podría duplicarla. No sustituye control de acceso.

## Consumo compartido tras activación

Ejecutar desde `scripts/memory` de la revisión común. Parámetros de conexión
provisionados una sola vez en ambos ejecutores. Nunca inicializar desde una
automatización. Solicitud JSON UTF-8 por stdin, hasta 4096 bytes. Ejemplos
para un piloto con issue 845 y sin reserva previa.

```sh
echo '{"role":"dev","issue":845}' | python3 client.py query
echo '{"issue":845,"sha":"bfb800776cbe07057a7afb6347b6f159b3659f18"}' | python3 testing.py
echo '{"role":"dev","issue":845,"key":"decision:status"}' | python3 client.py query
echo '{"request":"r001","key":"lease:845","issue":845,"expected":0,"op":"acquire","data":{"owner":"run-001","role":"dev","branch":"codex/memory-v2","worktree":"memory-v2/store-os","pr":"-","sha":"-","activity":"inventory","progress":"-","recovery":"-"}}' | python3 client.py mutate
```

Respuesta única `{bytes,data,sha256}` con LF final. El cliente verifica longitud,
digest de JSON canónico y trama exacta antes de exponerla. Integraciones Python
usan `client.call(command, raw)` o `ledger.unpack(raw)` sobre salida completa.
Exigir código cero, trama completa y ausencia de error. Una salida recortada
por el consumidor se descarta. Recuperar con clave específica o página nueva.
Máximo 12 000 bytes de contenido, cuatro registros por página, orden de
secuencia ascendente. Repetir los mismos filtros con `after=next` y `snapshot`
hasta `next=null`. Ante `restart`, descartar páginas y reiniciar. Nunca inferir
ausencia de una página parcial. Un resultado vacío tampoco autoriza una acción.

| Rol | Primera consulta tras verificar ámbito | Qué se consume |
|---|---|---|
| Development | `dev`, issue | Asignación, dependencias, reserva, decisiones globales y relacionadas, impedimento y entrega dirigida. Aprendizaje puntual por `key=lesson:id`. |
| Testing | `testing`, issue y `sha` completo del PR | Decisiones, metadatos mínimos de exclusión y referencias a criterios y evidencia del SHA dirigido a Testing. Sin reflexiones, progreso del autor ni archivo. |
| Release | `release`, issue y `sha` completo | Asignación, restricciones, reserva y referencias dirigidas a Release. Verificar elegibilidad y CI en GitHub. |
| Bloqueados | `blocked`, issue | Responsable, causa, decisión pendiente, siguiente acción y condición de retorno. |
| Retrospectiva | `retro`, issue, `history=true` | Historial paginado de la issue y global. Filtrar por clave para reconstruir recurrencias y resultados. Para archivo anterior usar `find` y `part` solo con acceso autorizado. |

Para Testing y Release exigir SHA completo en consultas de issue. La ruta
Testing fija el rol, no admite history ni comandos administrativos y filtra
decisiones a identificador, fecha, vigencia y referencia normativa validada.
Si aparece needsSource consultar la autoridad original antes de proceder.
Una entrega ausente o desfasada bloquea su consumo. El filtro
por rol protege el contexto en clientes cooperantes, no es aislamiento entre
usuarios del SO. Nunca dar al revisor acceso al archivo, a consultas de otro
rol o a comentarios con conclusiones del autor. Comprobar que las referencias
son admisibles antes de suministrarlas. Roles y autorización del PO permanecen
fuera del almacén. No guardar secretos, PII, importes ni datos de producción.
Usar identificadores opacos y referencias saneadas. El filtro de patrones es
defensa parcial.

## Esquema de escritura

`request` único por operación, `issue` entero (0 global), `key`, `expected`
igual al `seq` observado o 0 si falta, `op`, `data` de hasta 1800 bytes.
Identificadores en minúsculas, números, punto, guion y guion bajo, 1–80.
Todos los campos de data son cadenas no vacías. Usar guion para metadatos
que aún no apliquen. Validación ejecutable en [ledger.py](../scripts/memory/ledger.py).
`receipt` identifica el evento confirmado y `current` indica si seguía en
cabeza al releer. Reintentar una respuesta perdida con la misma solicitud
exacta. La misma clave de petición con otro contenido falla. Ante conflicto
releer y reevaluar, nunca reintentar a ciegas con otra versión.

* `lease:N` para escribir la issue N. No adquirir reserva global por iniciar
  una automatización. Las lecturas no reservan. Un aprendizaje independiente
  usa su propia clave inmutable. Para adquirir añadir `resources` como lista
  de recursos físicos compartidos realmente modificados. Ejemplos
  `["branch:codex/one","worktree:/ruta/fisica","file:/ruta/fisica/f"]`.
  Incluir la rama y worktree en toda escritura sobre ese checkout y file
  para archivos compartidos fuera de él. Usar la ruta física común, sin
  enlaces ni rutas relativas. No asumir jerarquía implícita entre claves.
  Reservar `integration:main` solo al integrar en esa referencia y
  `reconcile:projects` solo en una reconciliación incompatible. Una lectura
  de PR o una revisión independiente no necesita ninguna de ellas.
  El conjunto se adquiere en una transacción. Ante conflicto dejar intactos
  los recursos y seguir con otra issue, sin esperar, sondear ni omitir toda
  la misión. Para cambiar el conjunto cerrar y readquirir. Un escritor que
  omite un recurso no declarado queda fuera de esta garantía.
  `acquire` usa el ejemplo anterior con ID de ejecución irrepetible por
  recurso, p. ej. UUID más sufijo de recurso. `renew` lleva owner, activity,
  progress, branch, worktree, pr, sha. `skip` lleva caller, suma una omisión
  y no extiende el vencimiento. `complete` o `fail` llevan owner y result.
  Tiempos Unix en segundos del host, informes en America/Mexico_City.
* `assignment:N` con owner, branch, worktree, pr, sha, dependencies, next.
  `block:N` con cause, owner, pending, returnWhen, next. `handoff:N` con pr,
  sha de 40 hex, criteria (`issue:N`), evidence (`pr:P`), target
  (dev/testing/release/closed). Se admiten anclas de comentarios y reviews.
  Los tres usan `put` y `fence:[owner,seq]` de la reserva de issue vigente.
  La asignación es contexto, solo la reserva vigente acredita propiedad.
  Transferir publicando handoff, completar, adquirir con nuevo dueño y actualizar
  asignación. Un impedimento histórico no prevalece sobre la etiqueta.
* `decision:scope` con date ISO, scope canónico estable, ruling, source, stories
  (global o lista de números separados por coma incluyendo la issue principal),
  restrictions, state (pending/current/withdrawn), previous (guion o seq anterior).
  Un reemplazo identifica exactamente al predecesor, que permanece en historial.
  Conservar alcance y lista. Las propuestas sobre una vigente van a clave
  pendiente separada sin autoridad. Revisar coincidencias semánticas, fuentes
  y contradicciones contra el PO. Ante conflicto entre claves, suspender la
  decisión afectada. Nunca elevar un texto legado por antigüedad o frecuencia.
* `lesson:id` inmutable, con problem, evidence, cause, certainty
  (proven/hypothesis), action, result, reuse, prevention, refs y class
  (info/preventive/approved). Para approved exigir referencia a autorización.
  El validador rechaza hipótesis aprobadas. Solo la fuente normativa obliga.

`BEGIN IMMEDIATE` serializa comparación, escritura del evento, índices y
puntero. Journal DELETE y synchronous FULL. Un escritor obsoleto no puede
actualizar la nueva reserva. Antes de efectos externos verificar las
condiciones de propiedad y alcance, dueño, versión y `state=RUNNING`, `until>now`. Una
omisión cambia seq, por lo que hay que releer. Renovar cada cinco minutos
cuando sea posible, plazo de 15 minutos. Registrar skip solo para una omisión real del mismo ámbito y continuar lo compatible. Tras cinco omisiones o expiración verificar avance,
CI, GitHub y ausencia de operación incompatible. No desplazar una reserva
vigente. Para una vencida exigir evidencia en recovery y nueva adquisición
condicional. El registro anterior se conserva. Nunca renovar una vencida.
Ante caída, demora, reloj incierto o pérdida de propiedad parar mutaciones,
consultar estado real y reconciliar el resultado. SQLite no bloquea GitHub
ni revoca una petición externa en vuelo.

Antes de una mutación externa, persistir `dispatch` sobre la reserva con
`{owner,operation}` (ID único), releer la versión y comprobar precondiciones
remotas. Un resultado incierto conserva el marcador `flight` más allá del
TTL. No repetir el efecto por recibir un recibo idempotente. Reconciliar con
GitHub y registrar `settle` con `{operation,evidence,outcome}` solo con prueba
de resultado definitivo (`confirmed` o `not-applied`). El operador de
recuperación puede hacerlo tras vencer el lease. No se libera por ausencia
momentánea de evidencia. Luego cerrar si sigue vigente o adquirir de nuevo
con recovery. El cliente verifica forma y versión, no autenticidad de la
prueba remota. Sin precondición segura o certeza de fin, mantener el ámbito
bloqueado. Aunque cambie el propietario local una llamada ya emitida puede
completarse.

## Seis automatizaciones · sustitución diferida

En cada definición conservar disparador, zona, horario, modelo, límites,
responsabilidad y gates. Sustituir exclusivamente las instrucciones de
transporte, reserva global y lectura general por el siguiente texto común,
con el nombre de ruta de la tabla.

> Usa el contrato de docs/MEMORY.md y el perfil instalado por el PO.
> Ejecuta python3 "$BIN/routes.py" "$PROFILE" RUTA query con JSON por stdin,
> sin especificar role. Para escribir usa mutate con el mismo perfil y ruta.
> Reserva la issue y solo los recursos incompatibles. Verifica cada recibo,
> registra operaciones externas y continúa otros ámbitos ante conflicto.
> Ningún fallo autoriza volver al grafo ni inicializar otra base.

| Automatización | RUTA | Alcance |
|---|---|---|
| zcode - por iniciar | por-iniciar | Development sobre issue elegible |
| zcode - en progreso | en-progreso | Development sobre issue asignada |
| zcode - testing | testing | Issue y SHA exacto, solo referencias y metadatos mínimos. No entregar el perfil a revisores |
| zcode - bloqueado | bloqueado | Impedimentos y retorno, reconciliación solo cuando proceda |
| Daily Release Integrator & Guardian | release | Issue y SHA, integración limitada al recurso afectado |
| Retrospectiva continua de Store OS | retrospectiva | history paginada, aprendizajes por clave |

`BIN` apunta a scripts/memory de la revisión común y `PROFILE` al archivo
privado generado con `python3 ledger.py profile /ruta/fisica/perfil.json`.
El lanzador comprueba ruta, dispositivo, inodo, identidad y mapa cerrado de
roles. Un cambio de base exige perfil nuevo. El mismo usuario puede llamar
otra ruta deliberadamente. A los revisores independientes entregar solo la
salida filtrada, nunca perfil, ruta de la base, archivo o consultas retro.
Los textos libres de decisiones también se excluyen de Testing.

## Transición y recuperación fuera de línea

1. Revisión independiente de código, procedimiento, independencia y evidencia.
   Solicitar al PO ventana de quiescencia, lectura directa del snapshot final
   fuera de MCP, cambios de configuración y prompts, migración y activación.
   El API del grafo no ofrece exportación byte a byte con snapshot y cursor.
   El acceso de archivo solo sirve para copiar y verificar. No editar el original.
2. En la ventana autorizada acreditar cero escritores incompatibles, operaciones
   en vuelo y reservas pendientes sin resolver. Drenar, registrar propietarios
   y cotejar asignaciones, handoffs y decisiones con GitHub y PO. Si falta
   evidencia cancelar el corte. No revivir leases por inferencia.
3. Desde `scripts/memory`, en directorio físico privado nuevo, usar una copia
   protegida y cerrada. Ejemplo de ensayo con variable de origen apuntando
   **solo a un fixture o snapshot privado ya aprobado**.

```sh
umask 077
export STORE_MEMORY_DIR="$(cd "$(mktemp -d)" && pwd -P)/pilot"
python3 ledger.py init
# Configurar STORE_MEMORY_ID con data.identity devuelta por init.
export STORE_MEMORY_ID
install -m 400 "$SNAPSHOT" "$STORE_MEMORY_DIR/sealed.jsonl"
python3 inventory.py "$STORE_MEMORY_DIR/sealed.jsonl"
python3 ledger.py import
python3 ledger.py import
python3 ledger.py verify
python3 ledger.py find 845 0
python3 ledger.py restore
cmp "$STORE_MEMORY_DIR/sealed.jsonl" "$STORE_MEMORY_DIR/recovered.jsonl"
```

4. Aplicar [conciliación semántica](memory-adoption.md) antes de cualquier selección de perfil. El índice conserva número de línea, posición, hash y referencias literales
   #N. `find N after` da hasta 100 IDs. `part ID offset` devuelve fragmentos
   base64 de hasta 6000 bytes y digest total. Parte cero representa la línea
   completa. Reservar estas herramientas a migración y recuperación privada.
   Preparar manifiesto privado por digest de snapshot, con `changes` de
   `{segments:[id],command:solicitud}`, `historical` de IDs clasificados como
   archivo y `heads` de campos esperados por clave contrastados externamente.
   Ver ejemplo ejecutable `test_replay_reviewed_manifest`. Usar reservas nuevas
   controladas para asignaciones y handoffs. Ejecutar dos veces
   `python3 ledger.py promote /ruta/privada/plan.json`. Es reanudable por
   solicitud. Ante plan incorrecto descartar la candidatura y reconstruir
   en destino nuevo. Conservar manifiesto y origen. Sin reclasificar pendientes
   como históricos por defecto. Exigir cero sin clasificar, integridad, cotejo
   completo de vigentes y ausencia de conflictos antes de habilitar.
5. `python3 ledger.py checkpoint /ruta/privada/nueva` crea respaldo consistente
   de la base con archivo sellado e identidad nueva. Custodiar checksum e ID.
   Repetir desde el respaldo a otra ruta vacía, verificar archivo, historial,
   punteros y vistas. Mantener los respaldos privados y controlar espacio según
   crecimiento. Nunca purgar el historial para compactar.
6. Aprobar el resultado con el PO. Configurar en ambos clientes la misma ruta
   absoluta y el mismo ID, probar consultas cruzadas y contención con fixtures
   antes de habilitar un escritor. Retirar transporte anterior y habilitar el
   resto solo tras verificar lecturas. El archivo antiguo queda inmutable.
7. Rollback previo a escrituras nuevas, descartar la selección del piloto y
   restaurar configuración anterior en modo seguro. Tras escrituras v2, detener
   escritores, preservar delta y checkpoint, recuperar en directorio nuevo,
   ejecutar con las variables del checkpoint final drenado
   `python3 ledger.py recover /ruta/base ID_BASE /ruta/nueva`. La base inicial
   y final deben compartir archivo, análisis y prefijo de eventos. Verificar
   checksum, delta, vistas y perfil nuevo. Revalidar reservas antes de cambiar
   identidad en ambos clientes. Si no se recupera el delta mantener solo lectura.
   Volver al JSONL inicial por sí solo perdería cambios posteriores. No hay
   exportación automática inversa a un escritor legado.
