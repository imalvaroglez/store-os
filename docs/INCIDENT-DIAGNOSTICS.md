# Diagnóstico reproducible en desarrollo

En un entorno autenticado de desarrollo, abre **Diagnóstico dev** en el pie de la aplicación. Selecciona #783 o #785, genera la secuencia, filtra por módulo o código y descarga el JSON sanitizado.

La herramienta crea cinco eventos sintéticos para #783 y siete para #785. Cada uno incluye evento y secuencia, tiempo relativo simulado, módulo, paso, capa frontend/backend cuando aplica, resultado, código permitido y versión/SHA. No incluye tienda, usuario, clienta, producto real, ticket ni texto libre. El export se limita a 40 eventos y 12 KB; los esquemas y valores se validan antes de serializar. Con versión 1.32.0 y SHA `fb61ae2`, los JSON completos medían 2,046 bytes (#783) y 2,828 bytes (#785).

La evidencia existe sólo en memoria mientras la pantalla siga abierta. No se escribe en Firestore, `localStorage` ni `sessionStorage`; no hace llamadas de red ni modifica operaciones comerciales. Consumo adicional de Firestore y egress: **0 lecturas, 0 escrituras y 0 bytes**. El tamaño del JSON exportado se muestra en pantalla.

Los recorridos sirven para probar reconstrucción, orden y exportación. Sus códigos, tiempos y pasos son sintéticos y no prueban qué pasó en #783 o #785 ni habilitan consulta de incidentes reales. La ruta y el módulo se excluyen del build de producción. Captura de operaciones reales o persistencia requiere otro diseño, revisión de privacidad/seguridad, presupuesto y autorización.
