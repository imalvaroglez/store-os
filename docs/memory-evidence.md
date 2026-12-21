# Evidencia del piloto de memoria · 13 de diciembre de 2026

Base de gobierno `45da36db0499b4c52e4643f9f6c96bdde360fcb0`.
[ADR, esquema, adopción y rollback](MEMORY.md). Inspección de configuración
y persistencia de lectura, pruebas en copias privadas y fixtures. Sin consulta
de conversaciones, ejecuciones históricas del scheduler ni tablero completo.

## Inventario

Codex (`~/.codex/config.toml`) y ZCode (`~/.zcode/cli/config.json`) configuran
`npx -y @modelcontextprotocol/server-memory` con el mismo MEMORY_FILE_PATH,
`~/.local/share/store-os/memory.jsonl` expandido. Comparten destino configurado.
No hay prueba de un proceso común ni de versiones idénticas en procesos vivos.
El paquete encontrado en caché npx activa declara 1.0.0. El lanzamiento no
fija versión. El archivo observado tenía permisos 0644, lo que no demuestra
acceso efectivo de terceros. No se cambiaron permisos activos.

Nueve herramientas. read_graph devuelve el grafo, open_nodes busca por
nombres, search_nodes por texto (esquema de esa versión hasta 2048 caracteres).
create_entities, create_relations, add_observations y sus tres borrados
mutan el grafo. Sin cursor de resultados, compare-and-swap por propietario,
TTL, transacción entre llamadas ni límite general de escritura acreditado.
La implementación local encola mutaciones, adquiere archivo exclusivo
(stale 30 s, espera máxima 60 s por defecto), reescribe a temporal y renombra.
No se midió un máximo de payload de transporte ni se forzó saturación activa.

Copia de 2,056,583 bytes, SHA-256
`0b24512ee82463454226511bd383ac1af25ce0d3d21476dba0fde25143b27a1d`.
565 líneas, 445 entidades, 120 relaciones, 3,795 observaciones, 4,360 segmentos,
8,853 pares segmento/número #N. Cero nombres exactamente duplicados y cero
extremos de relación inexistentes. Las menciones #N pueden ser PR, issue o
texto, sin certificación de validez externa de todas ellas.

| Entidad | Observaciones | Bytes UTF-8 de observaciones | Primera fecha ISO 12 / 13 dic, bytes |
|---|---:|---:|---:|
| Aprendizaje continuo | 347 | 301567 | 0 / 0 |
| Registro global de ejecuciones automatizadas | 188 | 123330 | 36758 / 79034 |
| Store OS workflow | 190 | 114637 | 28782 / 0 |
| Testing REST-only pending transitions | 163 | 102728 | 9596 / 0 |
| pending Project transitions degraded REST mode | 94 | 63038 | 24903 / 0 |
| Registro global de ejecuciones (canónico) | 23 | 11210 | 0 / 9929 |

La fecha mencionada no garantiza fecha de inserción. Sin serie comparable no
hay tasa diaria acreditada. Dos lecturas de tamaño durante la investigación
dieron 2,055,989 y 2,056,583 bytes (+594 netos). Los 83 KB iniciales no
describen el registro mayor de esta captura. Los segmentos 3993 y 4013 tienen
el mismo ID de ejecución con dos cierres a horas distintas. También 4065 y
4073. No fusionarlos. La observación 124 sobre scripts ausentes en una base
anterior sería obsoleta hoy, ambos scripts existen en la base verificada.
El segmento 3002 sí coincide con STATUS-MODEL.md en cb774522.

Se consultaron únicamente definiciones de automatizaciones de Store OS
en la tabla automations de ZCode, abierta de lectura. Las seis habilitadas
referencian store-os-memory. Cuatro comparten exclusión, heartbeat y omisiones.
Release pide recuperación amplia y Retrospectiva usa el grafo institucional.
No se editaron ni ejecutaron. No se acreditó truncamiento en la interfaz de
esta sesión. Hay antecedentes de recuperación incompleta en el segundo
registro y en Retrospectiva. El umbral aproximado de 50 KB es una observación
de cliente sin atribución causal verificada.

## Medición y alcance

| Lectura | Llamadas lógicas | Bytes de respuesta | Tiempo observado | Incompletas |
|---|---:|---:|---:|---:|
| MCP open_nodes registro / workflow / aprendizaje, separados | 3 | 125790 / 125144 / 316288 | 36 / 25 / 32 ms | 0/3 |
| MCP open_nodes agrupado | 1 | 567138 | 49 ms | 0/1 |
| CLI verificada, fixture inicial | 1 | ≤1160 | mediana 64.51 ms | 0/20 |
| CLI verificada, tras 180 × 24 ejecuciones | 1 | ≤1169 | mediana 69.54 ms | 0/20 |

MCP mide texto de content y tiempo de llamada caliente. El cliente incluye
arranque de procesos, verificación y trama. El fixture pide asignación,
decisión y dos reservas, excluye historia. Son estrategias de arranque,
no cargas idénticas ni tiempos humanos de localizar una decisión. El acceso
agrupado anterior también cabe en una llamada. La vista enfocada consume
aproximadamente 99.79 % menos bytes frente al lote. No se midieron tokens,
aceleración ni frecuencia de truncamiento en otros clientes. Cada mutación,
relectura o página posterior cuenta aparte. Sin promesa de una página para
todas las misiones.

SQLite pasó de 86,016 a 4,026,368 bytes con 8,643 eventos finales, sin purga.
El índice inicial del archivo sellado ocupó 798,720 bytes en el primer ensayo.
El usuario conserva también el archivo. Medir espacio y respaldos antes de
ampliar el horizonte. La reducción corresponde a lecturas, no al disco.

## Reproducción

Desde scripts/memory, Python 3.11.13 y SQLite 3.54.0 locales.

```sh
python3 -m unittest -v
python3 benchmark.py
node legacy.mjs "$SERVER_MEMORY_DIST_INDEX"
```

La última variable apunta al index.js absoluto del paquete instalado. El
ensayo usa dos procesos reales del gestor contra datos sintéticos en temporal.
Ambos leyeron vacío y ambos reclamos quedaron guardados. Esto demuestra la
carrera de lectura seguida de escritura, sin demostrar pérdida del archivo.
En SQLite ganó 1 de 8 conexiones y 1 de 4 procesos en pruebas distintas.
Las 8 reservas independientes prosperaron. Dos decisiones incompatibles
sobre la misma versión tuvieron un ganador. Las 12 pruebas cubren también
expiración con reloj controlado, fencing, omisiones, pérdida de respuesta,
archivo inaccesible, salida truncada, terminación abrupta durante escritura,
reintento, vistas por SHA, sustitución, privacidad básica, migración y rollback.

Dos importaciones de la copia completa y reconstrucción con cmp idéntico.
Promoción repetida del segmento 3002 a decision:status con referencia al
commit normativo. Se verificó checkpoint. La prueba de manifiesto sintético
conserva asignación, reserva nueva, handoff y decisión al repetirlo. La copia
real conserva todo el historial pero quedan **4,359 segmentos sin clasificar**.
Falta cotejar cada vigencia operativa contra las fuentes y el snapshot final.
El índice no acredita equivalencia semántica ni habilita el corte. Los
artefactos privados del ensayo se eliminan al finalizar. La evidencia
versionada solo contiene agregados y referencias técnicas.
