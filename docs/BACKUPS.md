# Respaldos de producción: Mac → iCloud

> ## Estado — decisión del PO del 8 de diciembre de 2026
>
> La protección de producción de Firestore descansa en las **copias de seguridad
> programadas nativas de Firebase** (proyecto `store-os-f7cf8`, base `(default)`:
> programación diaria, retención de 14 días, instantáneas exitosas verificadas
> del 4 al 7 de diciembre de 2026; PITR inhabilitado). El PO decidió adoptar la
> vía nativa en lugar de continuar con la herramienta local de este documento,
> «que no funcionaba como esperábamos». La decisión es un hecho y rige desde su
> fecha; este archivo la registra para trazabilidad.
>
> La herramienta local quedó **retirada**: no hay `LaunchAgent` ni runtime
> instalados, y la última copia en el destino autorizado es del 17 de noviembre
> de 2026. El resto de este documento se conserva como referencia del diseño y
> las decisiones históricas de esa herramienta; sus procedimientos ya no
> describen el mecanismo de protección vigente.
>
> Actualización 18 de diciembre de 2026 (#647): la restauración aislada de la
> vía nativa quedó **acreditada** el 16 de diciembre de 2026. Para Auth y
> Storage existe ahora un **mecanismo de copias mensuales cifradas por
> componente** (`scripts/backups/component-cli.mjs`), probado sólo contra
> emuladores locales con datos sintéticos; la captura sobre producción es
> **sólo plan** y requiere la autorización exacta del PO descrita en
> «Protección por componente: Auth y Storage». La supervisión diaria local
> vive en `daily-status` y sólo lee estado local.
>
> Pendiente para cerrar el P0: primera captura mensual autorizada (identidad
> de lectura dedicada y aprobación exacta), comprobante de custodia
> independiente del archivo cifrado y verificación de recuperación de los
> tres servicios con supervisión entregada.

Herramienta interna para Firestore, Firebase Auth y Storage. No cambia la app ni
instala tareas al hacer merge. Refs #182. Su aceptación operativa requiere una
copia real restaurada por el propio script y una ejecución programada. La descarga remota de iCloud queda fuera del alcance por indicación del usuario.

## Protección por componente: Auth y Storage (#647)

Mecanismo local y reversible para copias **mensuales cifradas por componente**,
aprobado por el PO el 14 de diciembre de 2026 («reutilizando únicamente
componentes necesarios», sin reactivar el runtime integral retirado). El código
reusa la disciplina ya probada del respaldo integrado: manifiesto con SHA-256
por archivo, cifrado `age` con destinatario permanente más una identidad de
verificación desechable, publicación atómica `.partial → renombrar`, retención
por libro local de archivos propios (las últimas doce copias) y un comprobante
de verificación que sólo se emite si la copia descifrada se **restaura** en
emuladores dedicados, vacíos y en puertos de bucle propio (18080/19099/19199),
sin datos personales en el comprobante.

Alcance probado hoy: **emuladores locales del proyecto `store-os-dev` en
127.0.0.1 con datos sintéticos**. La captura contra producción es **sólo plan**:
`validateTarget` exige credenciales dedicadas, `productionReadApproved` y se
niega a restaurar en producción; este repositorio no contiene credenciales y
ninguna captura productiva se ha ejecutado.

### Comandos

Todos exigen `--config` explícito (nunca adoptan la configuración del runtime
retirado) y trabajan sobre un `home` privado 0700. Flujo mensual por componente:

```sh
node scripts/backups/component-cli.mjs check-key --config /ruta/config.json --identity /ruta/privada/identity.txt
node scripts/backups/component-cli.mjs preflight --component auth --config /ruta/config.json
# Revisar el reporte (conteos, estimaciones) y aprobar techos en la configuración:
#   "reviewedPreflightSha256": "<approvalSha256>", "maxUsers": <tope>   (auth)
#   "reviewedPreflightSha256": "<approvalSha256>", "maxStorageBytes": <tope> (storage)
node scripts/backups/component-cli.mjs capture --component auth --config /ruta/config.json
node scripts/backups/component-cli.mjs capture --component storage --config /ruta/config.json
node scripts/backups/component-cli.mjs status --component auth --config /ruta/config.json
```

`capture` completa el ciclo completo o no registra éxito: captura cuentas
(`auth.json` + parámetros SCRYPT en `auth-config.json`) u objetos con
generación fijada y SHA-256 (`storage.json` + `objects/`), cifra, publica sólo
si el candidato se restaura y compara en emuladores propios, y recién entonces
renombra el archivo final `backup-auth-<fecha UTC>.tar.gz.age` (o
`backup-storage-…`), guarda el comprobante en `<home>/<componente>-state.json`
y poda el exceso. Si la verificación falla, no se publica copia nueva, la
anterior y su comprobante se conservan, y el estado registra el código seguro
(`verificationFailure`). `verify` y `restore` operan con `--archive` e
`--identity` sobre emuladores locales **vacíos**; `restore` nunca escribe
producción. Sin credenciales de producción no hay lectura de cuentas ni objetos
reales; sin captura no hay consumo de cuota.

Archivos: los archivos cifrados viven en `<destination>/auth/` y
`<destination>/storage/`; el estado y los reportes de preflight en
`<home>/auth-state.json`, `<home>/storage-state.json`,
`<home>/auth-preflight.json` y `<home>/storage-preflight.json`. No borrar el
estado: contiene el inventario propio y el comprobante vigente.

### Supervisión diaria local (sin APIs de nube)

```sh
node scripts/backups/component-cli.mjs daily-status --config /ruta/config.json
```

Devuelve un resumen JSON con `healthy` global y el último buen estado por
componente. Salida 1 cuando algo no está sano, para que una revisión recurrente
lo detecte sin servicios nuevos:

- **firestore** (`native-managed`): lee `<home>/firestore-native.json`, un
  registro local que una persona o sesión escribe **después** de una consulta
  administrativa autorizada de metadatos de las copias nativas (`gcloud
  firestore backups list`). Nunca llama a APIs de nube. Se considera sano con
  instantánea de menos de 26 horas, retención observada ≥ 14 días y copia no
  vencida; reporta `SNAPSHOT_STALE`, `RETENTION_BELOW_POLICY`,
  `SNAPSHOT_EXPIRED`, `FIRESTORE_LEDGER_INVALID` o
  `FIRESTORE_LEDGER_MISSING` (desconocido nunca se reporta como sano).
- **auth** y **storage** (`monthly-archive`): comprobante de restauración
  vigente, existencia local del archivo y coincidencia de SHA-256; vencido si
  supera `maxComponentAgeHours` (744 por defecto, ~un mes).

Después de una consulta administrativa autorizada, registrar la evidencia con:

```sh
node scripts/backups/component-cli.mjs record-firestore --config /ruta/config.json --report /ruta/informe-revisado.json
```

donde el informe contiene `snapshotAt`, `expireAt`, `checkedAt`,
`retentionDays` y opcionalmente `readyCopies` y `backupId`; `record-firestore`
valida campos y coherencia (vencimiento posterior a la instantánea) antes de
escribir el registro. Fabricar o editar ese registro a mano anula su valor de
supervisión.

### Pruebas y límites del entorno local

`npm run test:backup` cubre con `node:test` la captura, validación de carga,
restauración y verificación de recibos, retención, compuertas de revisión y
supervisión con clientes sintéticos, sin nube ni `age`. Los roundtrips reales
de componentes viven en `npm run test:backup:emulator` (suite de CI, junto a
las pruebas integradas). En el entorno local de desarrollo de diciembre de
2026 esa suite no pudo ejecutarse: los puertos 8080/9099/9199/4000/4400 están
ocupados por emuladores de otra sesión (el sistema falla cerrado y nunca
reutiliza servidores ajenos) y los binarios `age`/`age-keygen` locales
instalados presentan una build deficiente que devuelve destinatarios
inválidos, lo que explica también las 4 fallas `INVALID_RECIPIENT`
preexistentes de `core.test.mjs`. Ambas condiciones son del entorno, no del
código.

### Autorización pendiente para producción (sólo plan)

Para la primera captura productiva se requiere, sin costo y antes de ejecutar:
(1) identidad de sólo lectura dedicada (`store-os-backup-reader` con
`scripts/backups/reader-role.json`, `roles/storage.objectViewer` sólo en el
bucket) y su credencial bajo custodia humana fuera de Git/iCloud; (2)
confirmación de costo incremental cero (exportación de cuentas y descarga de
objetos dentro de capa gratuita); (3) destinatario `age` permanente con
custodia separada y prueba `check-key`; (4) techos revisados en preflight;
(5) ventana sin releases activos; (6) verificación de recuperación en
emuladores y registro del comprobante en el issue. La captura no borra datos,
no mueve el bucket (`us-east1`) ni habilita servicios nuevos.

## Papelera y alcance de aceptación

Toda retirada de archivos utiliza `trash` de macOS (`trash-put` en CI Linux),
no borrado permanente. Esto incluye retención, copias pendientes y temporales.
La Papelera puede conservar documentos, cuentas y claves temporales de verificación;
no se vacía automáticamente. La custodia y el vaciado quedan bajo control humano.
La retención limita archivos en la carpeta activa, no el espacio total de la Papelera.
Mantener FileVault y acceso protegido también para este material.

La aceptación solicitada se limita al archivo local en el path configurado y su
restauración comprobada. La descarga remota desde iCloud queda fuera del alcance;
`cloudAvailability` permanece `not-verified`.

## Decisiones y límites

- Destino autorizado: `/Users/imalvaroglez/Library/Mobile Documents/com~apple~CloudDocs/Olivia/cio/backups`.
  Las barras invertidas del comando de terminal no forman parte de este nombre.
- Todos los días a las 21:00 `America/Mexico_City`; 30 últimas copias diarias
  y la última copia disponible de cada una de las 12 últimas semanas (lunes–domingo).
  Una misma copia puede satisfacer ambas retenciones. No se fabrican días omitidos.
- macOS puede negar mover a la Papelera archivos dentro de iCloud Drive a procesos
  sin Full Disk Access (NSCocoaErrorDomain 513); escribir y renombrar en el destino
  sí funcionan. Por decisión de 2026-11-08, el exceso de copias al superar la
  retención se retira manualmente desde Finder. Si la retención automática no
  puede retirar un archivo, el respaldo verificado sigue siendo válido: el run
  registra `lastRetentionError` (visible en `status` como `retentionError`) sin
  marcar la copia como fallida ni notificar. Los errores estructurales de
  retención (p. ej. `UNSAFE_RETENTION_ENTRY`) sí abortan el run.
- `launchd` comprueba al iniciar sesión y cada 15 minutos. El calendario local
  dispara también a las 21:00; el cálculo interno siempre usa Ciudad de México.
  Si cambia la zona del sistema, el intervalo ejecuta la tarea dentro de los
  siguientes 15 minutos. Dormida: se recupera al despertar; apagada o sin sesión:
  al volver a iniciar sesión. No despierta ni enciende la computadora.
- Preferencia de cero costos según decisión de Álvaro del 3 de noviembre de 2026.
  No se habilitan backups administrados, PITR ni nuevos servicios con cobro.
  Las lecturas/descargas normales consumen cuota; no se promete costo cero sin medir.
- Firestore se recorre por páginas incluyendo descendientes de documentos ausentes.
  Se conservan valores REST tipados: int64, dobles, bytes, timestamps, referencias,
  arreglos, mapas y geopuntos. No se reconstruyen padres ausentes. Metadatos de
  creación/actualización Firestore son administrados por Google y no se restauran.
- Capturas entre servicios y páginas no son atómicas. El manifiesto registra
  intervalos. Durante actividad concurrente puede haber referencias a datos
  modificados en otro intervalo; programar en horario de poca actividad.
- Storage captura objetos activos sin descompresión automática (incluidos gzip),
  verifica tamaño y fija generación al descargar y guarda sus
  metadatos completos. La restauración recupera contenido, nombre, tipo,
  cacheControl, disposition, encoding, language y metadatos personalizados.
  `customTime` también se restaura cuando está presente. Generaciones, fechas y otros campos administrados por Google se regeneran;
  no se respaldan versiones borradas, IAM, retenciones legales ni ACL de bucket.
- Auth conserva cuentas, UID, proveedores, claims y hashes, junto con parámetros
  SCRYPT. No incluye sesiones activas, credenciales OAuth de proveedores ni
  configuración de infraestructura externa. Configurar proveedores/dominios de
  Auth e IAM sigue siendo una tarea humana en una recuperación real.
- iCloud sincroniza también borrados. El estado local **no demuestra** que exista
  copia remota. Esta instalación no certifica sincronización con APIs privadas de Apple.
- Sólo se restaura en emuladores locales vacíos. No existe comando para restaurar
  producción. No usar datos reales para pruebas en dev remoto ni publicarlos en Git.

## Preparación humana después de integrar el PR

1. Actualizar `main` y verificar el commit aprobado. Instalar Node 22+, Firebase CLI,
   Java 21 y `age` desde sus distribuidores oficiales (`brew install age`). Comprobar
   que iCloud Drive funciona y que queda espacio local suficiente para datos,
   archivo comprimido y copia cifrada. El temporal vive fuera de iCloud con modo 0700.
   Activar FileVault: borrar temporales no garantiza borrado físico en APFS/SSD.
2. En Firebase/Google Cloud, verificar el nombre real del bucket de producción y
   backups/PITR existentes. `preflight` también consulta base y calendarios; no
   modifica su configuración. El ejemplo usa el sufijo `firebasestorage.app`;
   también se admite `store-os-f7cf8.appspot.com` si ése es el bucket real.
3. Una persona crea la cuenta `store-os-backup-reader` en `store-os-f7cf8`.
   Crear un rol personalizado usando `scripts/backups/reader-role.json` y asignarlo
   **sólo a esa cuenta en ese proyecto**. Para Storage asignar `roles/storage.objectViewer`
   únicamente al bucket indicado. El rol permite leer configuración de backups,
   documentos, cuentas y material de contraseña; no crear/modificar/borrar datos,
   administrar IAM ni ejecutar exportaciones. No reutilizar la cuenta de CI.
   Revisar estas concesiones antes de aplicarlas; el agente no las aplica.
4. Crear el directorio local e introducir allí la credencial dedicada por un canal
   seguro; no pegar el JSON en chat, issues ni historial de comandos:

   ```sh
   mkdir -p "$HOME/Library/Application Support/Store OS Backups"
   chmod 700 "$HOME/Library/Application Support/Store OS Backups"
   chmod 600 "$HOME/Library/Application Support/Store OS Backups/credentials.json"
   ```

   La cuenta de servicio debe pertenecer a producción. La credencial no puede
   vivir en iCloud, en el repositorio ni en un enlace hacia esos destinos.
   El equipo debe permanecer protegido y la cuenta sólo tener lectura.
5. Una persona genera un par de claves `age` en un temporal privado local y guarda
   **la identidad privada en su gestor de contraseñas**. Comprobar que puede
   recuperarla desde otro dispositivo. No compartirla en chat ni guardarla junto
   a los respaldos. Conservar sólo el destinatario público en la configuración;
   enviar a la Papelera el temporal privado después de la prueba de recuperación. La tarea
   automática nunca recibe la identidad privada de recuperación. Genera una
   identidad adicional temporal por ejecución para comprobar el archivo y la
   envía a la Papelera al terminar; la clave permanente sigue bajo tu custodia.
6. Copiar `scripts/backups/config.example.json` al directorio local como `config.json`
   (0600). Sustituir bucket, destinatario y rutas absolutas de `age` y `firebase`. Revisar
   `productionReadApproved` y ponerlo en `true` **únicamente** tras autorizar la
   lectura real con la identidad dedicada. Dejar límites y hash de revisión sin
   aprobar hasta completar el preflight. No guardar esta configuración en Git.
7. Desde el commit integrado, ejecutar:

   ```sh
   node scripts/backups/install.mjs --install-after-merge
   ```

   Instala código y dependencias fijadas por `package-lock.json` en
   `~/Library/Application Support/Store OS Backups/runtime`, más el plist en
   `~/Library/LaunchAgents/mx.store-os.backups.plist`. No activa `launchd`, no
   instala credenciales, no genera claves, no conecta a producción y no depende
   de la supervivencia del worktree. Conserva dependencias de desarrollo porque
   `firebase-admin` ya vive en ese grupo del lock; ignora scripts de instalación.
8. Recuperar una vez la identidad privada desde el gestor a un temporal privado
   fuera de Git/iCloud y comprobar que corresponde al destinatario configurado:

   ```sh
   node "$HOME/Library/Application Support/Store OS Backups/runtime/scripts/backups/cli.mjs" check-key --identity /ruta/privada/identity.txt
   ```

   Guarda únicamente `recovery-key-proof.json` (destinatario público, proyecto y
   fecha), nunca la identidad ni su ubicación. Eliminar el temporal privado
   después. Cambiar el destinatario exige repetir esta comprobación. `run`
   se niega a leer producción sin esta prueba inicial; no acepta `--identity`.

## Custodia en el Llavero de macOS

La configuración local también puede guardar la identidad de recuperación en
el Llavero de macOS como contraseña genérica con servicio
`Store OS backup recovery age` y cuenta `store-os-f7cf8`. Esto es distinto de
confirmar una entrada en la app Contraseñas o sincronización entre dispositivos.
El agente programado no consulta este elemento ni recibe la clave permanente.
Para una recuperación manual, crear primero un directorio privado fuera de
Git/iCloud y recuperar allí la clave, sin imprimirla:

```sh
umask 077
security find-generic-password -s 'Store OS backup recovery age' -a store-os-f7cf8 -w > /ruta/privada/identity.txt
```

Comprobar `check-key` y usar `verify`/`restore` con ese archivo. Al terminar,
enviar el archivo y su directorio temporal a la Papelera con `trash`.
Si se pierde esta Mac sin otra copia de la clave, los archivos cifrados podrían
quedar inaccesibles. La persona custodio debe conservar una vía independiente
de recuperación de la clave; la disponibilidad entre dispositivos no se certifica.

## Preflight y primer respaldo

Los siguientes comandos se ejecutan por una persona después del merge y la
configuración anterior. No usar variables de emuladores en la sesión productiva.

```sh
node "$HOME/Library/Application Support/Store OS Backups/runtime/scripts/backups/cli.mjs" preflight
```

Devuelve sólo conteos, bytes, configuración de backups y hash SHA-256 del reporte.
Lee Firestore completo sin descargar fotos, consulta usuarios y parámetros de
hash, enumera archivos y verifica acceso a las APIs. El reporte vive localmente;
no publica datos de cuentas, documentos ni material de contraseña.

Revisar `preflight.json`: lecturas diarias mínimas ≈ documentos + páginas vacías;
Storage mensual ≈ objetos × 31 descargas y bytes × 31. Añadir tráfico normal,
preflight, posibles reintentos y restauraciones. Las primeras lecturas para
medir volumen ya consumen cuota. Revisar Usage/Billing en consola: el reporte no
conoce el consumo diario acumulado ni garantiza ausencia de cobros.

Establecer `maxDocuments`, `maxStorageBytes`, `maxFirestoreReads` y
`maxDailyFirestoreReads` como techos explícitos autorizados
con margen acorde a esa revisión. El preflight informa las operaciones mínimas
de lectura observadas. El tope por ejecución se aplica durante la paginación;
cada intento reserva todo ese tope contra el presupuesto diario local antes de
leer producción, incluso si falla o se interrumpe. El presupuesto se renueva a
medianoche de Ciudad de México (es independiente del reinicio de cuota de Google).
No reemplaza la supervisión del consumo de la aplicación. Copiar `approvalSha256` a
`reviewedPreflightSha256`. Cambiar proyecto, bucket, destino o destinatario
invalida la aprobación y exige repetir preflight. No activar nuevos servicios.

```sh
node "$HOME/Library/Application Support/Store OS Backups/runtime/scripts/backups/cli.mjs" run
node "$HOME/Library/Application Support/Store OS Backups/runtime/scripts/backups/cli.mjs" status
```

Para una copia extraordinaria solicitada explícitamente:

```sh
node "$HOME/Library/Application Support/Store OS Backups/runtime/scripts/backups/cli.mjs" run --manual
```

Este modo requiere un runtime que incluya `--manual` y una copia programada
previa verificada. Si no existe, falla con `INITIAL_SCHEDULE_REQUIRED`: inicializar
primero mediante `run` normal. Esto mantiene compatibilidad con el runtime
programado anterior. Omite únicamente la
comprobación de que el ciclo diario ya se cumplió; conserva presupuesto,
bloqueo, cifrado, prueba de recuperación, retención y límites. Registra la copia
como manual sin adelantar `lastScheduledDate`: la ejecución nocturna sigue
pendiente. No borrar el estado ni alterar el reloj para forzar una copia.

Cada `run` exige completar este ciclo antes de anunciar éxito:

1. Capturar Firestore, Auth y archivos con manifiesto y hashes.
2. Generar una identidad de verificación descartable y cifrar **un solo archivo**
   para el destinatario permanente y el temporal.
3. Copiarlo a iCloud como `.partial`; releer y descifrar esa copia exacta, validar
   archivos/hashes y compararla con el manifiesto original de la captura.
4. Restaurar Firestore, Auth y Storage en emuladores propios, vacíos y temporales,
   con proyecto `store-os-dev`. Comparar documentos/tipos, cuentas/perfiles/fechas,
   proveedores/claims, hashes y sales de contraseña productivos, y contenido y
   metadatos de cada archivo. La verificación no vuelve a consultar producción.
5. Cerrar esos emuladores y enviar a la Papelera temporal, datos descifrados y clave temporal.
   Publicar el nombre final `backup-<fecha UTC>.tar.gz.age`, guardar el comprobante
   ligado al SHA-256 de ese archivo y sólo entonces registrar éxito y podar.

Si descifrar, comparar o restaurar falla —incluidos puertos ocupados, falta de
Java/Firebase o un verificador que termina sin comprobante— no se publica un
nuevo respaldo válido, no avanza `lastSuccess`/el ciclo satisfecho y no se ejecuta
retención. Se conservan la copia anterior y su comprobante. Nunca se sustituye la
restauración por un simple hash ni hay opción para omitirla.

El comprobante local incluye fecha, hash del cifrado y del manifiesto de origen,
conteos, verificación de la clave pública de recuperación y resultados de
restauración. No contiene datos personales ni claves privadas. Los éxitos de
versiones anteriores sin comprobante no cuentan como respaldos verificados.

Los puertos propios son Firestore 18080, Auth 19099, Storage 19199, hub 14400,
logging 14500 y websocket 19150, siempre en 127.0.0.1. El directorio temporal y
el archivo de coordinación del hub están aislados de los emuladores de desarrollo
8080/9099/9199. Si están ocupados, falla; no reutiliza ni borra servidores ajenos.
La restauración tiene un límite de tres minutos. Un supervisor separado sigue
activo si muere el proceso principal: cierra los procesos propios (incluidos
hijos separados), fuerza su terminación si no responden y envía datos y claves a la Papelera
antes de permitir publicación. El traslado de todo el espacio privado a la Papelera es
una condición de éxito. Los temporales abandonados por una caída del sistema se
envían a la Papelera al siguiente arranque antes de preflight, presupuesto y runtime; FileVault
sigue siendo necesario mientras el equipo está apagado. El borrado físico de temporales
no está garantizado en SSD/APFS: mantener FileVault y acceso al equipo protegido.

Sólo el cifrado pasa por iCloud; el archivo `.partial` nunca cuenta como éxito.
La retención sólo envía a la Papelera nombres registrados por esta instalación, después de
crear una copia nueva restaurada correctamente. Archivos ajenos nunca se podan.
No borrar `state.json`: contiene el inventario y el comprobante de la última copia.

La limpieza de arranque omite consultas de procesos si no hay temporales `capture-*`.
Las consultas de procesos tienen un plazo máximo de cinco segundos para tolerar
la ejecución en segundo plano; si se agota, se informa `PROCESS_INSPECTION_TIMEOUT`
y se conservan los temporales cuya propiedad no pudo determinarse. El supervisor
dispone de hasta quince segundos para iniciar.

La exclusión mutua reserva el puerto local 43827 mientras corre la tarea. Al
terminar, morir el proceso o reiniciar la Mac, el sistema libera el puerto. El
archivo `run.lock` es sólo diagnóstico: se reemplaza al obtener exclusividad.
Si otro programa ocupa ese puerto, la tarea no corre y el estado avisa cuando
el respaldo supera 26 horas.

Si aumenta el volumen por encima de los límites, falla explícitamente y suspende
reintentos hasta que una persona genere y apruebe un nuevo preflight. Al agotarse
el presupuesto diario se omiten intentos hasta el siguiente día. Volver a
preflight, revisar consumo y aprobar límites. No aumentar automáticamente.

## Suspensión por fallo de verificación

Si la fase de verificación de una captura falla (el comprobante de restauración no
coincide con lo capturado), el run registra un código seguro y específico —p. ej.
`VERIFICATION_COUNTS_MISMATCH`, `VERIFICATION_MANIFEST_MISMATCH`,
`VERIFICATION_RECEIPT_REQUIRED`— sin datos personales, rutas ni contenido de
Firestore, y suspende las capturas programadas. Sin esa suspensión, cada ciclo de
15 minutos repetiría la captura completa y agotaría el presupuesto diario de
lecturas. `status` lo expone como `suspended: true`, `verificationSuspended: true`
y `verificationFailure` con el código; la copia verificada anterior sigue siendo
válida mientras no venza.

Para reanudar: revisar el código en `status`, repetir `preflight` y aprobar de nuevo
los límites (con nuevo `reviewedPreflightSha256`), o ejecutar una captura manual
explícita (`run --manual`). El tope de lecturas por día también aplica al modo
manual; una recuperación manual exitosa limpia la suspensión (`suspended: false`)
y una fallida la conserva hasta revisión. Los avisos de macOS —respaldo vencido y
presupuesto agotado— se envían como máximo una vez cada 24 horas por tipo de aviso,
aunque alternen.

## Recuperación comprobable

1. Descargar un archivo `.age` desde iCloud web o un segundo dispositivo; no usar
   la misma ruta sincronizada como prueba. Comparar SHA-256 con el estado local.
   Conservar evidencia sanitizada de fecha, archivo, tamaño y hash. `status`
   seguirá indicando `cloudAvailability: not-verified`; la verificación externa
   es un registro humano, no una suposición automática.
2. Recuperar la identidad privada del gestor en un temporal protegido **fuera de
   iCloud y Git**. Crear configuración de prueba local separada con proyecto
   `store-os-dev`, bucket `store-os-dev.firebasestorage.app`, `home` temporal,
   `destination` temporal y ruta de `age`; no necesita credenciales productivas.
3. Desde el directorio `~/Library/Application Support/Store OS Backups/runtime`
   (incluye configuración y reglas para recuperación), iniciar emuladores vacíos; validar sólo localhost. Nunca usar un emulador
   compartido con otra tarea. Usar estos valores exactos en la sesión:

   ```sh
   export FIRESTORE_EMULATOR_HOST=127.0.0.1:8080
   export FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9099
   export FIREBASE_STORAGE_EMULATOR_HOST=127.0.0.1:9199
   firebase emulators:start --project store-os-dev --config firebase.emulator.json --only auth,firestore,storage
   ```

4. En otra terminal con las mismas variables, desde el runtime instalado:

   ```sh
   node scripts/backups/cli.mjs verify --config /ruta/privada/emulator-config.json --archive /ruta/privada/copia.age --identity /ruta/privada/identity.txt
   node scripts/backups/cli.mjs restore --config /ruta/privada/emulator-config.json --archive /ruta/privada/copia.age --identity /ruta/privada/identity.txt
   ```

   `verify` ahora también restaura en emuladores temporales propios y devuelve
   su comprobante; no altera los emuladores de desarrollo. `restore` es la
   restauración manual al destino local vacío indicado. Ambos verifican conjunto
   de archivos y hashes antes de escribir. Rechaza destinos
   remotos, proyecto productivo, emuladores incompletos o no vacíos. Remapea sólo
   referencias Firestore a `store-os-dev`, preservando UID y membresías. Comprueba
   documentos y tipos, cuentas/proveedores/claims y bytes/metadatos de fotos.
   Un fallo puede dejar restauración parcial **en emuladores**; descartarlos y
   reiniciar vacíos. No implica rollback ni escrituras en producción.
5. Comprobar relaciones de la tienda, pedidos, clientas y acceso con la app contra
   emuladores; no cambiar membresías para aparentar éxito. El emulador de Auth
   **no certifica** hashes SCRYPT reales: se conserva el material completo, pero
   `authPasswordLoginVerified` será `false`. La prueba sintética sí comprueba su
   propio inicio de sesión. Una recuperación real de cuentas exige un ensayo
   humano específico autorizado; no se declara verificada por el emulador.
6. Detener emuladores y enviar sus temporales y la identidad privada de prueba a la Papelera.
   Mantener sólo reporte sin PII y archivos cifrados. Repetir mensualmente y antes
   de cambios de esquema importantes.

## Activación, observación y mantenimiento

Tras verificar el primer respaldo local:

```sh
launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/mx.store-os.backups.plist"
launchctl print "gui/$(id -u)/mx.store-os.backups"
```

Guardar evidencia de la **primera ejecución programada** correcta, con fecha,
conteos y comprobación de su archivo. Hasta entonces, #182 no tiene aceptación
operativa. Autorizar notificaciones de la terminal si macOS las bloquea.

`status` muestra antigüedad, tamaño, bloqueo, comprobante y error sanitizado.
Comprueba además que el archivo actual conserva el SHA-256 que se restauró; si
no coincide, `hasVerifiedBackup` es falso. Las comprobaciones periódicas de
`launchd` usan el comprobante y la existencia del archivo, sin descargar ni
recalcular archivos grandes cada 15 minutos. La verificación completa de cada
nuevo archivo sigue siendo obligatoria. Fallas o antigüedad >26 horas generan aviso local, limitado a uno por
tipo al día. Si la Mac está apagada, la herramienta tampoco puede alertar: revisar
estado al volver. Logs del agente contienen sólo estados sanitizados; rotarlos
periódicamente cuando crezcan. La tarea omite silenciosamente ejecuciones sin
respaldo pendiente.

Tras una interrupción, el puerto se libera automáticamente y la siguiente ejecución recupera el trabajo.
Si existe un marcador `run.lock` antiguo, revisar el PID registrado. `unlock`
sólo lo retira si ese proceso ya no existe. Nunca quitarlo mientras haya una tarea
activa. La siguiente ejecución limpia temporales `capture-*` de esa instalación.
Borrado seguro físico no garantizado. Una copia incompleta `.partial` que quede
tras apagado se puede retirar manualmente después de comprobar que no hay tarea
activa; no se cuenta como copia válida.

Para actualizar: desactivar con `launchctl bootout`, comprobar que terminó el
proceso y que no hay bloqueo; conservar config, credencial, estado y copias;
retirar el runtime antiguo y el plist, instalar desde el nuevo commit integrado,
repetir pruebas y activar. No actualizar código mientras se ejecuta un respaldo.
Para desinstalar: bootout y retirar sólo plist/runtime. Las copias y claves no
se eliminan automáticamente. Rotar credenciales y recuperar la clave del gestor
son tareas humanas.

## Pruebas del desarrollo

```sh
npm run test:backup
npm run test:backup:emulator
npm run typecheck
npm run test
npm run build
```

Además del ensayo de 504 documentos y objetos gzip, la aceptación ejecuta los
comandos reales `preflight`, `run`, `verify` y `restore` con dos tiendas y 1,004
cuentas sintéticas (paginación de Auth, contraseña, proveedor Google y cuenta
deshabilitada). Compara datos y archivos con la fuente, comprueba saldo/existencias,
inicio de sesión y aislamiento entre tiendas. Cada `run` abre y restaura
automáticamente la copia cifrada en emuladores aislados; se prueba que el fallo
del verificador conserva el respaldo previo y que un proceso sin comprobante
no puede anunciar éxito. La clave permanente se retira de su ubicación durante
la ejecución para demostrar que la tarea no depende de ella. Se mata además
un `run` durante descifrado real y se comprueba que el supervisor envía a la Papelera claves,
datos privados y la copia pendiente, conservando el respaldo anterior. Los
procesos colgados y descendientes separados que ignoran SIGTERM se prueban con
terminación forzada. La verificación rechaza pérdidas de factores MFA y comprueba
hashes y sales con material SCRYPT sintético de formato productivo. Rechaza clave equivocada, cifrado
truncado, datos alterados con cifrado válido y destino ocupado, verificando que
los rechazos no creen datos ni cambien la recuperación anterior.

El ensayo completo usa sólo datos sintéticos en los emuladores de `store-os-dev`;
no accede a producción ni a iCloud. CI instala `age` y ejecuta el mismo ciclo.

Referencias: [tipos y documentos REST](https://firebase.google.com/docs/firestore/reference/rest/v1/projects.databases.documents),
[exportar usuarios y hashes](https://firebase.google.com/docs/auth/admin/manage-users),
[configuración de hash](https://docs.cloud.google.com/identity-platform/docs/reference/rest/v2/Config),
[cuotas](https://firebase.google.com/docs/firestore/quotas),
[programación macOS](https://developer.apple.com/library/archive/documentation/MacOSX/Conceptual/BPSystemStartup/Chapters/ScheduledJobs.html).
