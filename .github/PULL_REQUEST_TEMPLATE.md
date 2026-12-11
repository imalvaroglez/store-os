<!--
  #694: referencia las historias con «Refs #N» — nunca Closes/Fixes/Resolves.
  Integrar este PR no publica ni cierra la historia: solo Release cierra tras
  acreditar alcance, criterios, versión y SHA servidos por producción
  (LOOPS.md). La guardia del workflow «PR guards» bloquea los cierres por
  referencia; un entregable operativo verificado puede llevar la etiqueta
  «cierre-directo».
-->

## Historia

Refs #

## Objetivo de negocio

Qué intenta lograr quien opera, y por qué.

## Qué cambió

## Validaciones

- typecheck / test / build:
- Misión de operadora y revisión adversarial cuando apliquen (evidencia de UX por PR):

## Integridad financiera

Obligatoria si el cambio puede afectar dinero o su trazabilidad, directamente o por debajo (precios, costos, inventario, cobros, saldos, gastos, cierres, repartos; o sus fechas, consultas, identificadores y navegación). Reglas y clases F0–F3: [docs/FINANCIAL-INTEGRITY.md](https://github.com/imalvaroglez/store-os/blob/main/docs/FINANCIAL-INTEGRITY.md). Etiqueta la historia y el PR con `fin:F0` a `fin:F3`. Los cambios F2 y F3 requieren dictamen de Integridad Financiera.

- Clase de riesgo y justificación (F0: una frase que explique por qué no puede afectar dinero ni su trazabilidad):
- Reglas de negocio de origen (decisión del PO, issue o spec):
- Invariantes afectados y evidencia por SHA (oráculo independiente, conciliación exacta, negativos con el resultado prohibido inalcanzable, datos históricicos, consumidores del contrato):
- Excepciones y riesgos residuales para Testing:

### Dictámenes independientes de revisión

Development registra en el handoff el ID del thread de Codex que implementó el cambio. Cada revisor registra su veredicto y el ID de su thread de Codex en una review de GitHub separada, sobre el head SHA exacto. Code, UX y Release usan sesiones distintas entre sí y de Development; para UX se permite `NO_APLICA` con justificación en el cuerpo. Para F2/F3, Testing registra Integridad Financiera en otra sesión distinta. No copies estos marcadores en el cuerpo del PR: pertenecen a la review de cada rol, excepto el marcador de Development.

```text
# En el cuerpo del PR, junto al handoff:
Store-OS-Development-Session: <UUID del thread de Codex>

# En cada review, con el marcador de rol correspondiente:
Store-OS-Code: APPROVED
Store-OS-UX: APPROVED
Store-OS-Financial: APPROVED
Store-OS-Release: APPROVED
Store-OS-Session: <UUID del thread de Codex de esta review>
```

La ventana valida UUIDs presentes y distintos, además de reviews separadas, marcadores y SHA actual. El ID no autentica por sí solo el thread: la sesión Release abre el registro de threads/handoffs de Codex y confirma que cada UUID corresponde al rol y SHA indicados antes de firmar `Store-OS-Release: APPROVED`. Sin esa fuente externa, Release no firma y el dispatch queda bloqueado. GitHub puede mostrar la misma cuenta para sesiones distintas.
