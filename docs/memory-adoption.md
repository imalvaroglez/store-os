# Memory v2 · conciliación y ensayo de adopción

Complemento del [contrato de consumo](MEMORY.md). Revisión de Gobernanza
del 13-dic, sin activación. Los resultados son de copias privadas puntuales.
No se publica texto de memoria. La revisión anterior aplica a bfb80077.

## Reproducción en destino privado nuevo

Desde scripts/memory, después de init e import. Mismo Python y SQLite del
[ensayo inicial](memory-evidence.md). Usar archivos físicos privados 0600,
directorio 0700 y copia sellada 0400. Ningún comando de administración se
ejecuta desde un consumidor ordinario.

```sh
python3 -m unittest -v test_ledger test_adoption test_semantic
python3 collect.py "$STORE_MEMORY_DIR/sealed.jsonl" "$OVERRIDES" "$FACTS"
python3 ledger.py analyze "$FACTS"
python3 ledger.py queue decision-check 0
python3 ledger.py queue run-conflict 0
python3 ledger.py handoffs "$FACTS"
python3 ledger.py owners "$FACTS"
python3 ledger.py promote "$PLAN"
python3 ledger.py coverage "$FACTS"
python3 ledger.py verify
```

collect.py lee por REST paginado metadatos de issues y PR, y referencias
a SHA en comentarios de las issues en Testing y por liberar. No consulta
Projects. Para repetir sobre los mismos datos conservar FACTS, sin repetir
consultas. No inferir una foto transaccional de GitHub. En la ventana final
revalidar referencias y cambios desde la extracción. Si cambia un insumo
usar otro destino y conservar el anterior. La cobertura de un snapshot
anterior no se hereda.

OVERRIDES mínimo es un JSON con snapshot (SHA-256 de sealed.jsonl) y
decisions (objeto vacío al descubrir). Solo incorporar evidencia revisada
en la siguiente ejecución sobre destino nuevo. Claves adicionales opcionales:

- decisions, por hash de observación, con kind decision-current,
  decision-replaced o decision-pending y source normativa. Validar alcance
  y sustitución. Registrar la versión aplicable con promote.
- links, por número de PR, con issue, sha y source verificadas si falta Refs.
  release, por issue, con sha y source de la entrega contrastada. Es un
  puntero para localizar la evidencia, jamás un veredicto.
- owners, por issue, con kind assignment o block, source, owner y data
  según MEMORY.md. Las importaciones crean y cierran reservas técnicas en
  el ensayo. Nunca recuperan posesión de una sesión a partir del historial.
- resolutions, por hash de observación con source y result historical para
  exclusiones justificadas de candidatos pendientes. No usar clasificaciones
  masivas por defecto. PLAN no debe duplicar acciones de owners ni handoffs.

FACTS añade issues como [n, estado GitHub, esPR, etiquetas status, updatedAt],
prs como [n, SHA, referencias], comments como [issue en texto, id, SHA[]].
El ensayo empleó exportación REST y cotejo dirigido de referencias, incluidos
PR #824 y #847 por título. Los resultados dependen del instante de extracción.
Un hash de FACTS diferente impide mezclar análisis. Repetir analyze, handoffs,
owners y promote con los mismos insumos. El manifiesto debe citar todas las
cabezas esperadas. Revisar las diferencias agrupadas por issue y línea, no
enviar el archivo a agentes. queue pagina ocho filas con hash, línea, parte,
segmento y hasta doce referencias, más refCount. Usar next como cursor. Para
una excepción precisa recuperar solo el segmento por part. Los vínculos
#N son pistas y pueden tener otro significado.

## Cobertura y excepciones

Las dos copias se analizaron dos veces. Se reconstruyó la primera por
prefijos de los dos registros crecientes y se exigió coincidencia exacta
con el SHA-256 inicial antes de usarla. La segunda dio
`a349ec8f71bfab6b3e3cedc325f7fe2948ee8f716302149319c7a171695959db`.
Los insumos REST incluyeron 846 registros entre issues y PR y 19 PR abiertos.
El análisis abarca cada segmento y conserva el origen. La categoría sugerida
no acredita por sí sola la vigencia.

| Grupo | Inicial | Nueva |
|---|---:|---:|
| Total | 4360 | 4389 |
| Entidades y relaciones indexadas | 565 | 565 |
| Aprendizajes indexados, sin elevarlos a reglas | 767 | 767 |
| Evidencia y cierres explícitos | 67 | 69 |
| Asignaciones e intercambios asociados solo a referencias terminales | 1052 | 1052 |
| Segmentos vinculados a decisión normativa contrastada | 4 | 4 |
| Sin interpretación segura | 898 | 898 |
| Decisiones por contrastar | 280 | 282 |
| Asignaciones por contrastar | 295 | 297 |
| Handoffs por contrastar | 300 | 301 |
| Ejecuciones vinculadas a cierre, sin certificar identidad | 87 | 89 |
| Ejecuciones sin cierre inequívoco | 29 | 49 |
| Segmentos de ejecuciones con cierres contradictorios | 16 | 16 |
| **Sin disposición definitiva** | **1905** | **1932** |

De los 4359 pendientes iniciales se resolvió la disposición preliminar de
2454 adicionales. Contrastamos la decisión de etiquetas con STATUS-MODEL
en cb774522. No se promueve una hipótesis. Los marcadores de ejecución con
ID reutilizado no permiten asignar el cierre por orden de llegada. Las
clases automáticas son reglas conservadoras sobre texto, no una prueba de
completitud semántica. Verificar especialmente textos con varios hechos
y referencias mixtas antes de aceptar una disposición histórica.

La comparación independiente por issue activa identificó lo siguiente:

- Cuatro punteros Testing (#633, #653, #683 y #791) y cuatro de Release
  (#317, #671, #795 y #841) reconstruidos dos veces con el mismo resultado.
  Revalidar SHA y gates antes de usarlos. Un comentario no sustituye CI.
- Tres bloqueos contrastados en #356, #607 y #522 y una asignación de
  gobierno #845 en el momento de captura. Cero reservas importadas vivas.
- #840, #784, #672, #647 y #388 tienen avances o autorizaciones. No bastan
  para afirmar un propietario actual. #595 y #525 son épicas, diferenciar
  responsable de seguimiento de escritor de las hijas. Reconstruir estos
  siete alcances en la ventana con el responsable acreditado o una declaración
  explícita de ausencia de escritor. No asignarlos por inferencia.
- #667 referencia PR #678 ya integrado. #489 documenta seguimiento sin
  candidato abierto ordinario. Release debe acreditar el vínculo vigente
  o la excepción documentada antes de incluirlos. No cambiar etiquetas.
- Priorizar queue run-conflict, decision-check y asignaciones por issue.
  Los 898 desconocidos se agrupan en 165 líneas de origen en la muestra.
  Clasificar por evidencia de grupo solo si cubre cada observación. El resto
  queda retenido. Ninguna necesidad de revisión concede permiso para editar
  memoria o contactar a una sesión.

Condición necesaria para considerar un corte: coverage sin unresolved, gaps
ni running, verify íntegro, manifiesto revisado y equivalencia acreditada
contra fuentes finales. El código de salida de coverage solo indica que pudo
generarse el informe. Un informe vacío no acredita por sí mismo equivalencia.
Verificar también ausencia de efectos externos en vuelo y compatibilidad de
todos los escritores. **C2 sigue abierta.**

## Ensayo, CI y recuperación

El paso obligatorio de ci-required ejecuta tres módulos explícitos incluso
si se omiten suites de producto. Un fallo o módulo ausente falla el job.
Se conservan los runners, gates y pruebas de producto. El run 49155009266
resolvió Editar pedido pero el panel de Cobros interceptó el clic móvil en
smoke.spec.ts:1040. El mismo árbol de producto pasó rules-and-e2e en
49130893274. Es compatible con intermitencia, sin causa raíz acreditada.

Las pruebas usan procesos con reloj controlado y archivos privados. Cuatro
issues avanzan en paralelo, dos aspirantes a integración tienen un ganador y
seis actualizaciones concurrentes se conservan tras relectura y CAS. Un
efecto externo simulado se completa después de expirar la reserva. Solo se
desbloquea su recurso después de registrar evidencia definitiva. El ensayo
de transición usa perfiles sintéticos de Codex y ZCode, mismos seis horarios
de entrada y salida, y transporte local único. El adaptador Testing rechaza
retro y elimina texto libre de decisiones. No hay aislamiento entre procesos
del mismo usuario.

Tras importar dos veces se hizo checkpoint base y se registraron cuatro
eventos nuevos. La recuperación se negó con lease abierto. Tras drenarlo se
reconstruyó un destino nuevo a partir de la base y del delta, con identidad
nueva, verificación de tablas, archivo exacto y deduplicación de la petición
posterior. Las seis rutas leyeron la misma revisión antes y después. Esto
prueba recuperación v2, no escritura inversa a JSONL. Si no se dispone de
la cola completa de eventos mantener solo lectura.

Para el corte aplicar los pasos de [MEMORY.md](MEMORY.md) únicamente tras
revisión independiente y autorización expresa. Capturar respaldo previo a las
primeras escrituras y uno final drenado antes de rollback. Verificar sus
checksums contra los recibos, conservar ambos y ejecutar recover sobre la
copia final con la base como argumento. No cambiar el perfil sin verificar
delta y repetir las seis consultas. Sin doble escritura en ningún momento.
