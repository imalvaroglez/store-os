# Memory v2 · paquete de preparación del corte (#845)

**Preparación, no activación.** Base `e985c67b` (candidato #846), rama
`codex/memory-v2`, worktree `memory-v2/store-os`. Este documento completa los
pendientes de preparación registrados en #845 (Bloqueados blq-50, 18-dic):
destino persistente e identidad, respaldo del estado actual, rollback
documentado, coordinación de pausa/reanudación y propuesta de primera ventana
segura de ~40 minutos. **La migración no se activa** hasta coordinación expresa
del PO. Ningún comando de este paquete se ejecutó contra la memoria activa:
toda validación se hizo sobre copias privadas y fixtures.

Referencias: [contrato de consumo](MEMORY.md), [conciliación y adopción](memory-adoption.md),
[evidencia del piloto](memory-evidence.md), [respaldos](BACKUPS.md),
equivalencia C2 acreditada el 14-dic (#845, issuecomment-7721948702),
propuesta de corte del 16-dic (#845) y ratificación PO del 18-dic (blq-50).

## 1. Destino persistente e identidad del ledger (C4)

Propuesta concreta, pendiente de ratificación PO:

| Elemento | Propuesta | Soporte en el candidato |
|---|---|---|
| Destino vivo | `~/.local/share/store-os-memory-v2/`, directorio privado 0700, mismo host y usuario, disco local. Jamás red, carpeta sincronizada ni copia por agente. | `ledger.init()` crea el directorio con `mode=0o700` y `private()` exige ruta absoluta resuelta, propietario del uid y sin bits 077. |
| Base | `ledger.sqlite` 0600 en ese directorio. | `init()` hace `touch(mode=0o600, exist_ok=False)`; `connect()` abre con `mode=rw` — nunca crea en silencio. |
| Archivo sellado | `sealed.jsonl` 0400 (snapshot importado, inmutable, origen histórico sin pérdida). | `archive.admin` exige `st_nlink == 1` y sin bits de escritura; `import`/`verify` cotejan firma `source(hash,size)`. |
| Perfil de lanzador | `~/.local/share/store-os-memory-v2/profile.json` 0600, generado una sola vez. | `ledger.py profile` (routes.prepare) ata `{directory, identity, physical:[st_dev,st_ino], consumers, transport:"local-cli"}`; `consume()` re-verifica el perfil contra el estado físico real en cada uso. |
| Respaldo | `~/.local/share/store-os-memory-v2-backups/` (0700): snapshot pre-corte, checkpoint base, checkpoint final drenado. Ver §2 y §3. | `export_snapshot.py` + `ledger.py checkpoint`. |

La ruta es hermana de `~/.local/share/store-os/` (grafo MCP vigente + colas del
tablero) pero físicamente distinta: ni el nombre ni el inodo pueden colisionar
con el almacén legado, y ninguna automatización lo inicializa (el contrato lo
prohíbe; `connect` falla con `wrong-database` si la identidad no coincide).

**Esquema de identidad.** `ledger.py init` provisiona una identidad `uuid4`
hex, guardada en la tabla `identity`. Toda apertura exige
`STORE_MEMORY_ID == identity` (guarda `wrong-database`), y el perfil añade la
verificación física (dispositivo + inodo). `checkpoint` y `recover` emiten
**identidad nueva** para la copia: un respaldo jamás puede abrirse como base
viva ni duplicarse por una copia binaria ajena al procedimiento. Un cambio de
base exige perfil nuevo. Ambos ejecutores (Codex y ZCode) se configuran con la
**misma ruta absoluta y el mismo ID**; a los revisores independientes se
entrega sólo la salida filtrada por rol, nunca el perfil ni la ruta.

**Mapeo de la equivalencia C2 acreditada.** La acreditación del 14-dic
(issuecomment-7721948702) acredita el **mecanismo** sobre el snapshot de ese
día (835 líneas, SHA-256 `7e6889b1…`): manifiesto incremental con reuso por
hash de línea, revisión dirigida de pendientes, extracción reversible del
registro de ejecuciones a sidecar, promote de ensayo con 0 segmentos sin
clasificar, replay idempotente, `integrity_check` ok y vistas por rol
operando sobre los datos migrados. El corte no reimplementa nada: ejecuta el
mismo camino de código del candidato aprobado sobre el snapshot final del día
D, en el orden ya propuesto en #845 (16-dic): freeze → regeneración
incremental del manifiesto/plan → init en el destino designado → instalar
sellado 0400 → `inventory` → `import` ×2 → `verify` → `promote` del plan del
día D → `coverage` sin sin-clasificar → vistas por rol. La condición C2 es el
mecanismo, no la cifra; por eso la equivalencia se transfiere al destino con
la sola re-ejecución acreditada sobre el snapshot final.

Constancia observada (19-dic, sobre copia privada): el archivo vivo
`~/.local/share/store-os/memory.jsonl` tiene 2,598,386 bytes, 926 líneas y
**251 líneas externas al esquema del grafo** (familia registro-de-ejecuciones),
la misma clase que el adaptador reversible de C2 procesó ese día. El import
del candidato exige grafo puro; la extracción sidecar acreditada es por tanto
paso obligatorio del día D antes de `import`.

## 2. Respaldo del estado actual (verificado, dry-run)

Herramienta nueva: `scripts/memory/export_snapshot.py` (pruebas en
`test_export.py`, 12 casos). Lee la fuente **sólo lectura**, nunca escribe en
su directorio, y publica la copia sellada más un manifiesto sólo tras
verificación independiente. Falla cerrada: JSON inválido o línea vacía
(`invalid-jsonl:line-N`), archivo vacío (`empty-source`), fuente que cambia
durante la captura (`source-changed`, no publica manifiesto), destino
existente (`exists`), destino con contenido (`dest-not-empty`), destino igual
al directorio del almacén (`dest-separate-required`).

```sh
cd scripts/memory   # revisión aprobada del candidato
# Ensayo (preparación): SIEMPRE contra una copia privada, jamás contra el vivo
python3 export_snapshot.py --source /ruta/privada/copia.jsonl \
  --dest-dir "$HOME/.local/share/store-os-memory-v2-backups/ensayo" --dry-run
python3 export_snapshot.py --source /ruta/privada/copia.jsonl \
  --dest-dir "$HOME/.local/share/store-os-memory-v2-backups/ensayo"
# Día D (freeze de la ventana, con autorización PO): la fuente es el vivo
python3 export_snapshot.py --source "$HOME/.local/share/store-os/memory.jsonl" \
  --dest-dir "$HOME/.local/share/store-os-memory-v2-backups/freeze-D"
```

Salida: JSON de una línea con `sha256`, `bytes`, `lines`, `types`
(entity/relation/other), `lossless` y rutas. La verificación es triple:
(1) los bytes copiados se releen y cotejan contra la primera pasada;
(2) la fuente se re-digiere tras escribir — si cambió, hay un escritor vivo y
**nada se publica** como respaldo válido; (3) pasada final independiente que
relee archivo y manifiesto desde disco. El manifiesto 0600 registra
`tool`, `created_utc`, `source`, `source_inode`, `source_size`, `sha256`,
`bytes`, `lines`, `types`. La copia queda 0400. `--dry-run` escribe cero
archivos y reporta el mismo análisis.

**Evidencia de esta preparación (19-dic, sobre COPIA).** Se copió el almacén
vivo a un temporal privado (el digest vivo se re-verificó idéntico antes y
después de la sesión: `dd4546ed8800d1ff2620b405a7a48f194334c34fd0489ffc2d99dba5a8a4d012`,
2,598,386 bytes). Dry-run y export real sobre la copia produjeron
`sha256` idéntico, 926 líneas, tipos 549 entity / 126 relation / 251 other,
copia 0400, manifiesto 0600, directorio 0700, fuente intacta (digest y
mtime). Los 251 «other» reproducen de forma independiente el hallazgo C2 de
251 líneas externas al esquema.

Segunda capa del respaldo (verificación de restaurabilidad, según MEMORY.md
paso 3), sobre la copia sellada y con el sidecar del adaptador reversible C2
ya aplicado cuando correspondan líneas externas:

```sh
python3 inventory.py "$BACKUPS/freeze-D/snapshot.jsonl"
python3 ledger.py import ; python3 ledger.py import ; python3 ledger.py verify
python3 ledger.py restore
cmp "$BACKUPS/freeze-D/snapshot.jsonl" "$STORE_MEMORY_DIR/recovered.jsonl"
```

Retención propuesta (control de espacio; la base del piloto ocupó ~4 MB con
8,643 eventos): snapshot freeze del día D, checkpoint base (pre-primera
escritura v2), checkpoint final drenado y un snapshot posterior a la primera
corrida ordinaria satisfactoria. Custodia privada, checksums ligados a los
recibos en la issue, disposición final por el PO vía Papelera (`trash`,
nunca borrado físico), según la disciplina de [BACKUPS.md](BACKUPS.md).

## 3. Procedimiento de rollback documentado

Dos fases con puntos de verificación; espejo de la disciplina de
[BACKUPS.md](BACKUPS.md): éxito sólo tras ciclo de verificación completo,
comprobantes ligados a SHA-256, falla de verificación no publica nada,
Papelera en vez de borrado, custodia humana, FileVault activo.

### Fase A — rollback antes de la primera escritura v2

1. Detener el corte. Registrar en la issue hora, paso fallido y salida exacta.
2. Revertir la configuración de las seis automatizaciones al texto de
   transporte anterior (grafo MCP) y retirar el perfil de ambos ejecutores.
   Verificación: una consulta del grafo legado responde (`read_graph`) y el
   digest de `~/.local/share/store-os/memory.jsonl` coincide con el del
   freeze registrado (el legado quedó intocable y sellado durante la ventana).
3. El ledger candidato (sin escrituras v2) se envía a la Papelera con
   autorización PO; conservar antes su manifiesto/checksum en la issue.
   Pérdida posible: ninguna — el original nunca se modificó.

### Fase B — rollback tras escrituras v2

1. Detener escritores: pausar las seis automatizaciones y las sesiones, igual
   que en la ventana (§4). Ningún escritor nuevo hasta cerrar el rollback.
2. Checkpoint final drenado: `python3 ledger.py checkpoint /ruta/privada/final`
   → registrar identidad y checksum devueltos. Verificación: `events` del
   checkpoint == eventos de la base viva; `integrity_check` ok.
3. Recuperación a destino NUEVO con ambos checkpoints verificados:
   `python3 ledger.py recover <base> <ID_BASE> <final> <ID_FINAL> <destino-nuevo>`.
   El comando exige: sin lease RUNNING sin drenar (`drain`), sin brechas de
   secuencia (`gap`), tablas de origen idénticas base vs final (`origin`) y
   prefijo de eventos idéntico (`divergence`); una petición repetida después
   del recover se deduplica por el fingerprint de `mutate`, no en `recover`.
4. Verificaciones del destino reconstruido (salida de `recover` + manual):
   `delta` esperado, checksum, `integrity_check`/`foreign_key_check` ok,
   cabezas por clave correctas y las seis rutas por rol leyendo la misma
   revisión (dev, testing, release, blocked, retro, history) antes y después.
5. Perfil nuevo con la identidad del recover en ambos ejecutores; revalidar
   las reservas antes de cambiar identidad (adquisición condicional con
   evidencia en `recovery`; nunca revivir leases por inferencia).
6. Reanudar sólo tras verificar; conservar el JSONL original y ambos
   checkpoints hasta que la primera corrida ordinaria de cada rol opere sin
   incidentes; entonces disponerlos por PO (Papelera).
7. Si el delta no se recupera: **sólo lectura** (fail closed). No existe
   exportación automática inversa a un escritor legado; volver al JSONL por sí
   solo perdería los cambios v2 posteriores — por eso el drenaje previo es
   condición, no opción.

## 4. Coordinación de pausa/reanudación de automatizaciones

Consumidores del almacén y su registro de ejecución observado en
`~/.local/share/store-os-runs/` (19-dic: 170 registros, dos familias de
esquema — legado `run_id/automation/state` y actual `id/role/status`; valores
observados COMPLETED/OMITIDA/STALE/RUNNING; cadencia sugerida por los
registros: ciclo horario cerca del minuto 03 — hipótesis, no definición
verificada):

| Automatización | Prefijo | Ruta v2 (routes) | Pausa | Verificación de pausa |
|---|---|---|---|---|
| zcode - por iniciar | `devpi` | `por-iniciar` (dev) | Coordinador deshabilita la entrada en la configuración de automatizaciones (autorización PO) | Último registro COMPLETED y sin registros nuevos durante el monitoreo |
| zcode - en progreso | `devep` | `en-progreso` (dev) | Ídem | Ídem |
| zcode - testing | `qa` | `testing` (sólo referencias y metadatos) | Ídem | Ídem |
| zcode - bloqueado | `blq` | `bloqueado` (blocked) | Ídem | Ídem |
| Daily Release Integrator & Guardian | `rel` | `release` | Ídem — además garantiza tren sin integración durante la ventana | Ídem |
| Retrospectiva continua de Store OS | sin registros observados en `store-os-runs` al 19-dic | `retrospectiva` (history) | Ídem | Configuración deshabilitada + digest del JSONL estable entre dos lecturas |

Transporte MCP vigente observado (sólo lectura de configuración; este paquete
no lo edita): `~/.codex/config.toml` `[mcp_servers.store-os-memory]` y
`~/.zcode/cli/config.json` `store-os-memory`, ambos con
`MEMORY_FILE_PATH=/Users/imalvaroglez/.local/share/store-os/memory.jsonl`.
Tras el corte, el contrato sustituye transporte por `routes.py` + perfil con
disparadores, horarios, modelos y gates intactos; la edición de prompts y
configuraciones la ejecuta el coordinador con autorización PO.

**Estado observado al preparar (19-dic 14:26 CST):** `devep-20261218-05`
figura RUNNING con heartbeat 14:50 (future-dated respecto del reloj del host)
y expiración 15:05 — un escritor en curso o pre-reservado que debe drenarse
antes de cualquier ventana. Es el ejemplo canónico de por qué la detección
falla cerrada.

**Detección de ventana quieta** (`scripts/memory/quiescence.py`, pruebas en
`test_quiescence.py`, 12 casos):

```sh
cd scripts/memory
# Pasada local: registros de ejecución + marcadores legados del grafo + CI de candidatos
python3 quiescence.py --runs-dir "$HOME/.local/share/store-os-runs" \
  --graph "$HOME/.local/share/store-os/memory.jsonl" \
  --github --idle-minutes 10
```

Salida: JSON de una línea con `quiet`, `blocking`, `stale`, `roles` (último
estado por prefijo) y, si se piden, `graph` y `github`. Código 0 = quieta;
1 = ocupada o no verificable; 2 = invocación inválida. Bloquea: RUNNING con
heartbeat dentro de la ventana (`running`), RUNNING vencido (`stale`; sólo
deja de bloquear con `--allow-stale` tras revisión humana), RUNNING sin
heartbeat legible, con heartbeat futuro o de esquema desconocido, o registro
ilegible (`unverifiable` — jamás se degrada), última marca `RUN|…|RUNNING` del
grafo (`graph-running`; heurística sobre texto legado: decide la última marca
por orden de archivo) y runs de GitHub Actions en progreso (`github-ci`).

Protocolo de quietud para el día D: (1) dos pasadas con salida 0 separadas
≥10 minutos; (2) ningún registro nuevo en `store-os-runs` entre pasadas;
(3) digest SHA-256 del JSONL legado idéntico en dos lecturas separadas 10
minutos; (4) `--github` sin runs in_progress. Cualquier drenaje (registros
stale, `devep-20261218-05`, leases legadas) se registra con su evidencia en
la issue antes de la pasada 1; una omisión no se reconstruye por inferencia.

## 5. Propuesta de primera ventana segura (~40 minutos)

Checklist ejecutable por el coordinador cuando el PO autorice. Los pasos del
corte siguen el orden acreditado (§1); aquí se fijan criterios go/no-go,
tiempos y evitación de conflictos de candidatos.

**Precondiciones Go (todas, verificables):**

1. Autorización expresa del PO de la ventana (C3) y ratificación del destino/
   identidad (C4, §1) registradas en #845.
2. Pausa ejecutada (§4) y dos pasadas `quiescence.py` con salida 0 — tras
   drenar `devep-20261218-05` y cualquier stale/unverifiable con constancia.
3. Digest del JSONL legado estable en dos lecturas; snapshot freeze capturado
   con `export_snapshot.py` y SHA-256 registrado en la issue.
4. Sin runs de CI en progreso al inicio de la ventana
   (`gh run list --status in_progress` vacío) y **ninguna PR en CI activo al
   momento del corte**: si hay candidatos de terceros corriendo, esperar su
   terminación natural antes de T-15 (no cancelar corridas ajenas). El
   candidato #846 **no se integra durante la ventana** — el corte opera desde
   los scripts de la revisión aprobada sin merge.
5. Sin operaciones externas en vuelo (`flight` sin `settle` en el ledger v2 de
   ensayo, si existiera; reservas legadas cerradas o drenadas).
6. Constancia PO-3 al instante del freeze: copia + SHA-256 de
   `~/.local/share/store-os/board-queue.json` al expediente (la cola derivada
   no se migra; el reconciliador arranca limpio sobre el ledger nuevo).
7. Tests de memoria en verde en el SHA del candidato (`python3 -m unittest -v
   test_ledger test_adoption test_semantic test_export test_quiescence`) y
   ~50 MB libres en el volumen del destino.
8. Decisiones PO vigentes incorporadas al plan del día D: #489/#389 cerradas
   (representación canónica), #784 sin bloqueo (cabeza según GitHub al día D),
   #647 excepción viva de alcance reducido, PO-3 histórico, PO-4 ratificación
   formal en el corte.

**No-Go (cualquiera):** quiescence distinta de 0 en cualquiera de las dos
pasadas; digest del JSONL que cambie entre lecturas (escritor vivo);
autorización PO ausente; plan del día D sin regenerar; PR en CI activo o
`rel` RUNNING; fallo de cualquier verificación de §1–§3. Ante No-Go: rollback
Fase A (§3) si ya hubo escrituras, re-agendar con el PO.

**Secuencia (tiempos relativos al inicio):**

| Momento | Acción | Verificación |
|---|---|---|
| T-15 | Pausar las seis automatizaciones; registrar hora | Config deshabilitada; sin registros nuevos |
| T-10 | Pasada 1 de quiescence (runs + graph + github) | Salida 0; JSON al expediente |
| T-5 | Pasada 2; doble digest del JSONL; constancia board-queue (PO-3); **freeze** con `export_snapshot.py` | Salida 0; digests idénticos; SHA-256 del freeze en la issue |
| T+0→10 | `init` en destino definitivo → identidad; sellar grafo puro (adaptador reversible C2 sobre el freeze cuando haya líneas externas); `install -m 400`; `inventory`; `import` ×2; `verify`; `find`/`restore` + `cmp` | 0 sin clasificar pendiente de promote; firma `source` idéntica dos veces; cmp exacto |
| T+10→20 | Regenerar manifiesto+plan del día D (reglas acreditadas: auto-históricos run-log + revisión dirigida de pendientes); `promote` dos veces (reanudable); `coverage`; cabezas; `integrity_check`; vistas por rol | 0 sin clasificar; cabezas cotejadas (#654/#859, #784 según GitHub, #489/#389 cerradas, #647 excepción); `ok`; vistas blocked/dev/retro+history operan |
| T+20→25 | `ledger.py profile` → perfil 0600; configurar ambos ejecutores (misma ruta + ID); consultas de lectura por rol sobre la base nueva | `prepare` reproduce el perfil; seis rutas responden; lecturas no reservan |
| T+25→30 | Re-apuntar las seis automatizaciones (texto común routes + perfil; disparadores/horarios/modelos/gates intactos) | Ninguna referencia residual al grafo MCP |
| T+30→35 | Reanudar automatizaciones; primera corrida ordinaria de cada rol sobre el ledger nuevo | Lease adquirida al reanudar por cada rol; recibos verificados |
| T+35→40 | Evidencia en #845: SHA-256 freeze/ledger/identidad, recibos promote, vistas, primeras corridas; checkpoint base pre-escrituras ya custodiado (§2/§3) | Original congelado e intocable hasta que las corridas ordinarias operen sin incidentes |

**Después de la ventana:** mantener el JSONL legado y los checkpoints hasta la
primera corrida ordinaria satisfactoria de cada rol (§3 Fase B paso 6);
disposición del original sólo por decisión PO (Papelera). Lección concisa a
`store-os-memory` cuando la memoria nueva esté activa.

## Qué sigue requiriendo activación (exacto)

1. **C3 (PO):** declaración de la ventana de quiescencia con fecha y hora.
2. **C4 (PO):** ratificación del destino e identidad propuestos (§1) o
   designación alternativa; con ella, `init` y perfil se ejecutan una sola vez.
3. **C2 del día D:** re-ejecución del mecanismo acreditado sobre el snapshot
   final (adaptador reversible + conciliación del expediente privado C2).
4. **Drenaje:** reservas legadas activas o no verificables (incluida la
   observada `devep-20261218-05`) y constancia PO-3 de la cola al freeze.
5. **Orden expresa de activación del PO** — la migración no se activa sin
   ella; la edición de configuraciones y prompts de las seis automatizaciones
   la ejecuta el coordinador autorizado en la ventana.
6. **Post-ventana:** primera corrida ordinaria verificada por rol antes de
   disponer del original (§3 Fase B).

## Evidencia de esta preparación

Observado (comandos ejecutados 19-dic, Python 3.11.13, SQLite 3.54.0):
suite completa del candidato + módulos nuevos 44/44 verde
(`test_ledger test_adoption test_semantic test_export test_quiescence`);
validación de `export_snapshot.py` sobre copia privada del almacén vivo
(SHA-256 `dd4546ed…`, 2,598,386 bytes, 926 líneas, 549/126/251, artefactos
0400/0600/0700, fuente intacta); validación de `quiescence.py` sobre copia
privada de `store-os-runs` (170 registros; esquema legado detectado y cubierto
por regresión; `devep-20261218-05` RUNNING señalado); digest vivo re-verificado
idéntico antes y después de la sesión; configuraciones MCP leídas sin editar.
Sin escrituras en la memoria activa, sin cambios de estado en #845, sin push.

Hipótesis no verificadas (no presentar como hecho): cadencia horaria exacta
de las automatizaciones (inferida de los registros, sin acceso a sus
definiciones); que Retrospectiva nunca escribe en `store-os-runs` (ausencia
observada al 19-dic, no certeza). El expediente privado C2
(`~/.local/share/store-os-memrev2/`) contiene el adaptador reversible y la
conciliación; este paquete no los modifica.
