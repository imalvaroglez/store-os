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

Los revisores registran su veredicto en una review de GitHub sobre el head SHA exacto del PR. Usa una review separada por rol; para UX se permite `NO_APLICA` con justificación en el cuerpo. No copies estas líneas en la descripción del PR: deben formar parte de la review del revisor.

```text
Store-OS-Code: APPROVED
Store-OS-UX: APPROVED
Store-OS-Financial: APPROVED
```

Las cuentas de GitHub de distintas sesiones pueden coincidir. Testing y Release verifican la independencia de las sesiones mediante el handoff vigente; el control automático exige una review separada por rol, pero no infiere identidad de sesión a partir del usuario de GitHub. Para `fin:F2`/`fin:F3`, Integridad Financiera requiere una review adicional de Testing en el head SHA actual. La ventana de release comprueba cada review; falta, rechazo, clasificación ausente o SHA distinto detiene el despacho.
