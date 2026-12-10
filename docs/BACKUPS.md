# Protección de respaldos

## Política vigente

- Por decisión del PO, la estrategia de protección de Firestore usa las copias programadas nativas de Firebase. La definición, evidencia y pendientes vigentes se llevan en [#647](https://github.com/imalvaroglez/store-os/issues/647).
- Las copias exitosas acreditan capturas. No acreditan por sí solas una restauración: **no hay restauración verificada** y no se debe declarar recuperación comprobada sin evidencia.
- La estrategia para Firebase Authentication y Cloud Storage, junto con la verificación de recuperabilidad, permanece bajo #647.
- Por decisión del PO del 10-dic-2026, **#693 se retiró como trabajo no planeado** y el PR #730 se cerrará conservando su historial. La compuerta y las excepciones propuestas allí no son política vigente de release. Los gates ordinarios de CI/CD, seguridad, integridad financiera y Release siguen aplicando.
- No iniciar operaciones productivas ni servicios facturables sin autorización explícita del PO.

## Referencia histórica

La herramienta local Mac/iCloud descrita por versiones anteriores de este documento fue retirada y ya no es el mecanismo de protección vigente. Su historial técnico permanece en el repositorio y en la issue de origen; este archivo conserva solo el estado y la política actuales.