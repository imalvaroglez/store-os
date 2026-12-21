# Diagnóstico de inventario — detección temprana (#887, incremento 2)

Herramientas **puras de evaluación**: clasifican anomalías sobre datos canónicos
ya cargados en memoria (pedidos, fichas, proyecciones públicas). No hay acceso a
Firestore, no hay listeners, no hay escaneos de producción, no hay costo y no hay
autoajustes. El código vive en `src/lib/inventoryDiagnostics.ts` y está probado
en `src/lib/inventoryDiagnostics.test.ts` con literales calculados a mano.

## Regla inquebrantable

**Los escaneos sobre producción requieren su propia historia y su propia
autorización del PO.** Esta herramienta se ejecuta sobre un export local
autorizado (respaldo o emulador), nunca contra el proyecto de producción. La
misma misión que aprueba esta herramienta NO autoriza lecturas de producción,
escaneos programados, listeners permanentes ni servicios con costo. Un
diagnóstico **nunca corrige nada**: sólo reporta por ID con evidencia y
remediación sugerida vía mecanismos existentes.

## Cómo ejecutar sobre un export local autorizado

1. Obtén el export autorizado (respaldo local de Firestore en JSON, o el export
   del emulador). Deben existir las colecciones `orders`, `products` y, para el
   detector 5, `publicProducts` y `stores`.
2. Crea un script temporal **fuera del repositorio** (por ejemplo
   `~/tmp/diag-887.mjs`) con `npx tsx` disponible en el repo:

```js
// ~/tmp/diag-887.mjs — ejecutar con: npx tsx ~/tmp/diag-887.mjs <ruta-del-export>
import { readFileSync } from "node:fs";
import { runInventoryDiagnostics } from "<ruta-del-repo>/src/lib/inventoryDiagnostics";

const base = process.argv[2];
const load = (name) => JSON.parse(readFileSync(`${base}/${name}.json`, "utf8"));

const findings = runInventoryDiagnostics({
  products: load("products"),
  orders: load("orders"),
  publicProducts: load("publicProducts"), // opcional
  stores: load("stores"),                 // opcional pero recomendado
});

for (const f of findings) {
  console.log(`[${f.severity}] ${f.kind} (${f.classification}) ids=${f.ids.join(",")} ${f.dimension ?? ""}`);
  console.log(`  esperado: ${f.expected}`);
  console.log(`  observado: ${f.observed}`);
  console.log(`  evidencia: ${f.evidencePath}`);
  console.log(`  remediación: ${f.remediation}`);
}
console.log(`Total: ${findings.length} hallazgo(s).`);
```

3. Los documentos deben venir **crudos** (como están en Firestore). Los
   detectores toleran pedidos legados (un solo producto) porque usan los mismos
   límites de compatibilidad que la app (`orderItems`, `effectiveOrderStatus`).

## Qué significa cada hallazgo

Todos los hallazgos se reportan, sin importar su tamaño — la materialidad
define severidad e impacto operativo, nunca si una diferencia se oculta
(FINANCIAL-INTEGRITY). La severidad (`high`/`medium`) es impacto operativo por
tipo; no filtra ni prioriza solo.

| `kind` | Qué detecta | Clasificación típica |
| --- | --- | --- |
| `cancelled_with_orphan_commitment` | Pedido cancelado que aún retiene piezas pendientes sin testigo `reservationRelease` (síntoma #859; la liberación #883 no dejó constancia). | sospecha que exige evidencia física |
| `delivery_beyond_items` | Evidencia de entrega que excede lo pedido por dimensión (renglón fantasma, eventos repetidos). | anomalía lógica verificable |
| `negative_availability` | Estante rastreado en negativo cuyo faltante **no** está cubierto por compromisos vigentes. | anomalía lógica verificable |
| `committed_untraceable_dimension` | Compromiso vigente que apunta a una dimensión que la ficha ya no tiene: color o combinación eliminada, o renglón legado sin color sobre un diseño por colores (la evidencia reconoce la traza fail-closed de producción: la liberación aterriza en el estante de diseño, sembrado en 0 si nunca se usó, y apartar piezas nuevas se rechaza). El modo sin seguimiento (#353/#785) NO entra aquí: es modalidad documentada y se omite. | datos no trazables |
| `mark_stock_contradiction` | Marca guardada que contradice la cantidad registrada: `sold_out` con stock positivo (clase acreditada #489) o `low_stock` con cantidad ≤ 0. | sospecha / verificable según la clase |
| `public_signal_divergence` | La proyección pública resuelve una señal distinta a la que deriva la ficha: los estantes en tiendas con inventario por niveles; la marca de disponibilidad en tiendas on_demand (#489). | anomalía lógica verificable |
| `public_projection_missing` | Ficha publicada (con slug) sin documento público. | datos no trazables |

### Clasificación (tres valores, según la issue)

- **Anomalía lógica verificable** — los propios registros prueban la
  contradicción (entrega de más, faltante sin compromiso que lo explique, dos
  proyecciones que se contradicen). No hace falta el conteo físico para saber
  que los registros no cuadran; sí hace falta para corregir.
- **Sospecha que exige evidencia física** — el estado puede ser legítimo
  (pausa deliberada con stock, retención monetaria previa a la liberación).
  Sólo el conteo físico o la confirmación de la operadora deciden. **Nunca se
  corrige automáticamente.**
- **Datos no trazables** — el registro no se puede atribuir a una identidad o
  proyección vigente. Primero se restaura la identidad; sin ella no hay
  corrección posible.

### Estados normales que NO producen hallazgos

- Pedido en curso con piezas apartadas (disponible/comprometido/físico
  coherente, p. ej. 6/4/10).
- **Bajo pedido pendiente (#783)**: estante en negativo con el faltante
  completamente cubierto por compromisos vigentes — la tarjeta ya muestra
  «Faltan N»; es un estado operativo normal, no una excepción.
- Cancelación simple sin dinero (la liberación ocurre en la misma
  transacción de guardado) y cancelación monetaria ya liberada con testigo.
- Marcas consistentes con la cantidad (`sold_out` con 0/faltan, `low_stock`
  con pocas) y proyecciones públicas concordantes.
- Mercancía sin seguimiento (#353/#785) y fichas en borrador: no se comparan;
  el desconocido nunca se rellena con cero ni con supuestos. Una mercancía sin
  seguimiento con pedido abierto (compromiso sin estante) es la modalidad
  documentada — la propia producción omite su escritura de stock — y NO
  produce hallazgo `committed_untraceable_dimension`: mismo criterio de
  omisión que los renglones sin talla (#461).
- **Tienda on_demand con estante rastreado heredado** (alcanzable desde el
  formulario de ficha #361): la comparación pública resuelve la marca de
  disponibilidad en ambos lados (#489); la señal derivada del estante que la
  proyección arrastra en `stockSignal` no produce divergencia — republicar la
  reescribiría idéntica — y la relación marca-cantidad es territorio de
  `mark_stock_contradiction`. La única divergencia on_demand que se reporta es
  una marca pública desactualizada, que republicar sí corrige.

## Remediación: sólo mecanismos existentes

Cada hallazgo incluye una remediación concreta. Las vías vigentes son:

- **Liberación de reservas de cancelados**: preview de sólo lectura + callable
  de liberación (`refundCancelledOrder`, action `releaseReservation`) — #883/#859.
  El preview no escribe nada; la liberación real exige identidad y
  precondiciones verificadas.
- **Corrección manual autorizada desde la app** tras conteo físico (#489/#859):
  nunca ajustar existencias por coincidencia de nombre; una corrección conserva
  motivo, responsable, fechas y vínculo al original.
- **Republicación de la proyección pública** (#229): si la divergencia persiste
  tras republicar con datos frescos, queda como excepción visible.
- **Corrección de evidencia de entrega** (#584; entrega no realizada → testigo
  `cancelled_delivered_not_performed` #883).

## Límites declarados

- El lado «ficha» de la comparación pública replica la derivación de señal de
  `publicStockSignal` (`src/app/firebase/firestoreData.ts`, SHA b937a4a0):
  `src/lib` no puede importar la capa de Firebase. Si esa derivación cambia,
  los espejos de `inventoryDiagnostics.ts` deben cambiar con ella (está
  anotado en el código).
- «Comprometido» se mide con la misma derivación de producción que muestra la
  tarjeta (`committedBreakdownForProduct`, #463): el diagnóstico no puede
  divergir de lo que la app le muestra a la operadora.
- Fuera de alcance en este incremento (no detectados aquí): movimientos o
  testigos duplicados, recepción confirmada sin delta, líneas de entrega
  malformadas (cantidad 0/negativa/fraccionaria), divergencias por variante a
  nivel color público. Cada uno requiere su propia historia si se implementa.
- La igualdad físico = disponible + comprometido sólo aplica a mercancía
  rastreada, presente y vendible; tránsito, dañados, cuarentena (#203),
  faltantes, sin seguimiento y ubicaciones distintas son excepciones
  documentadas. Los detectores no infieren conteos físicos: un backup con
  saldos idénticos no prueba ausencia de movimientos intermedios.
