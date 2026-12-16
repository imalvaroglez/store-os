# #784 · Catálogo de Olivia en ChatGPT Business

Esta fuente de Firebase Functions v2 está aislada del despliegue normal. No está registrada en firebase.json ni en el tren 1.37.0. No existe un endpoint activo. El alcance es únicamente Firebase y la conversación de Fer en ChatGPT Business. El servidor no gestiona sesiones de Store OS.

## Contrato

Una herramienta MCP por Streamable HTTP, `catalogo_olivia`. No acepta proyectos, tiendas, rutas, búsquedas arbitrarias ni nombres de campos. La primera llamada recibe `{}`. Repetir con el objeto `siguiente` hasta recibir null. Cada página incluye hasta 40 productos con `id`, `nombre`, `categoria` (lista), `fotografias` (lista de URL) y `disponibilidad`. El resumen incluye la foto principal. Para obtener la galería usar exclusivamente el id devuelto, por ejemplo `{"id":"olivia/ejemplo"}`. Una foto ausente queda como lista vacía.

El identificador preserva el slug público, estable durante ediciones ordinarias. No se garantiza continuidad tras borrar y volver a crear un artículo. Se usa la proyección pública sin consultar pedidos. La señal pocas se presenta como disponible. La señal agotado se presenta como sin_disponibilidad porque también puede reflejar reservas. No se afirma una causa privada. Una señal ausente falla. El resultado representa la proyección publicada, no una comprobación de existencias físicas.

La revisión incluye updateTime del manifiesto y de cada segmento. Las actualizaciones de stock pueden conservar la versión del catálogo. No mezclar páginas si cambia la revisión. Se comprueba el manifiesto tras leer segmentos o una galería. Lecturas independientes no equivalen a un snapshot transaccional. No se almacenan productos, tokens ni resultados. No se descargan imágenes.

## Límites y aislamiento

El adaptador usa GET público sin credenciales y sin redirecciones. Los campos de los arrays públicos que Firestore no permite enmascarar individualmente se descartan antes de responder. El OAuth de ChatGPT nunca se reenvía. La identidad dedicada de ejecución indicada en el código es una referencia prevista, no un alta. No debe heredar permisos de datos ni roles administrativos. No se requiere otorgar a Fer acceso IAM a Firestore.

Con catálogo integrado se realiza un GET por página y tres por galería. Con N segmentos se realizan N + 2 o N + 3 respectivamente, con un máximo de 12 segmentos. Las lecturas de reglas y el tráfico también consumen cuota. El límite de 60 GET por instancia durante 24 horas se reinicia con la instancia. Con una instancia y concurrencia uno no se garantiza un límite de facturación. El despliegue permanece detenido por decisión del PO.

## Autenticación y corte de acceso

El servidor verifica tokens de acceso RS256 emitidos para el recurso exacto y el único permiso `catalog:read`. El emisor debe soportar Authorization Code con PKCE S256, renovación, revocación y JWKS en /.well-known/jwks.json. No usar un ID token de Firebase, credenciales de servicio ni un token de Google con cloud-platform como sustituto. No hay emisor compatible configurado ni flujo de autorización real acreditado. Esta fuente solo implementa el lado del recurso protegido.

Variables de ejecución independientes de la interfaz de Store OS

- OLIVIA_RESOURCE es el origen HTTPS exclusivo de la función seguido de /mcp. Se requiere que el mismo origen sirva /.well-known/oauth-protected-resource/mcp.
- OLIVIA_ISSUER es el emisor HTTPS de confianza con barra final. OLIVIA_CLIENT_ID identifica el cliente registrado y OLIVIA_SUBJECT identifica exclusivamente a Fer.
- OLIVIA_ENABLED debe ser true para admitir llamadas. OLIVIA_NOT_BEFORE es el instante Unix mínimo de emisión en segundos. Los tokens caducan en un máximo de 15 minutos.
- Para revocar, deshabilitar el recurso y retirar el consentimiento y la renovación en el emisor. Verificar el rechazo del token anterior antes de habilitar una nueva identidad. El cambio de configuración debe alcanzar todas las instancias. Desconectar en ChatGPT por sí solo no demuestra la invalidación de tokens emitidos.

## Evidencia reproducible

Con Node 22 y npm 11, instalar en la raíz con npm ci y ejecutar `node_modules/.bin/vitest run integrations/olivia`. Las pruebas usan firmas locales y respuestas de Firestore simuladas. Para verificar la carga del paquete, instalar con npm ci dentro de esta carpeta y ejecutar `node -e "import('./index.mjs').then(m=>console.log(m.oliviaCatalog.__endpoint.platform))"`. No habilitar el servicio. Los emuladores y proyectos que no sean producción se rechazan en la envoltura para impedir que las pruebas alcancen la proyección real.

Solo tras resolver la restricción de capacidad, contar con un emisor compatible y superar Testing y Release, el administrador de Business podrá registrar el endpoint con OAuth. Fer deberá autorizarlo una vez. La aceptación exige dos consultas desde Business con una actualización documentada entre ellas, rechazo de otra identidad y de escritura, revocación efectiva y ausencia de datos ajenos.
