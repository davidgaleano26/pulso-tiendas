# Pulso · control de tiendas ecommerce

Panel interno para operar varias tiendas Shopify desde un solo lugar. Lee pedidos, productos e inventario, detecta problemas con reglas automáticas y envía cada mañana un resumen redactado con IA por WhatsApp.

**Demo en vivo:** https://davidgaleano26.github.io/pulso-tiendas/ (modo demo, con datos ficticios)

![Panel de Pulso](docs/panel.png)

## Qué resuelve

Quien maneja varias tiendas revisa cada admin de Shopify por separado y se entera tarde de lo que importa. Pulso junta todo y avisa:

- **Tablero único**: ventas, pedidos, ticket promedio, pago contraentrega y cancelaciones, por tienda y en total, frente al periodo anterior.
- **Alertas automáticas**: ventas en caída, pedidos sin despachar hace más de 48 horas, cancelaciones altas, productos agotados o por agotarse.
- **Resumen diario con IA por WhatsApp**: el cierre del día anterior, priorizado y con una recomendación. Se puede revisar y editar antes de enviarlo, o programarlo a una hora fija.

![Resumen diario por WhatsApp](docs/resumen-whatsapp.png)

## Probarlo en un minuto

Requiere Node 20 o superior. No tiene dependencias que instalar.

```bash
git clone https://github.com/davidgaleano26/pulso-tiendas.git && cd pulso-tiendas
npm start
# http://localhost:3000
```

Sin configuración arranca en **modo demo**: cuatro tiendas ficticias con 60 días de pedidos generados, cada una con un problema distinto para que las alertas tengan algo que detectar. En modo demo el envío por WhatsApp se simula y el resumen se redacta por reglas.

`public/` también funciona sola como página estática (GitHub Pages, Netlify): si no encuentra el servidor, genera los datos de demostración en el navegador.

## Cómo está construido

```
Shopify (Admin API GraphQL)          WhatsApp Cloud API        API de Anthropic (Claude)
          │                                   ▲                          ▲
          ▼                                   │                          │
   src/shopify.js ──► formato normalizado ──► public/core.js ──► src/ai.js ──► src/whatsapp.js
                                              métricas, alertas,
                                              datos del resumen
                                                    │
                                                    ▼
                                    server.js (API) ──► public/ (panel)
```

| Archivo | Responsabilidad |
|---|---|
| `public/core.js` | Lógica de negocio pura: métricas, reglas de alerta, cobertura de inventario y datos del resumen. La comparten el servidor y el navegador, y es lo que cubren los tests. |
| `src/shopify.js` | Conector de Shopify: autenticación, paginación, control de límites de consumo y normalización de pedidos. |
| `src/ai.js` | Redacción del resumen con Claude, con respaldo por reglas. |
| `src/whatsapp.js` | Envío por la Cloud API de Meta, en texto libre o con plantilla. |
| `server.js` | Servidor HTTP, caché, autenticación del panel y envío programado. |
| `public/app.js` | Interfaz: filtros, gráfico, tablas y flujo de envío. |

Decisiones que vale la pena explicar:

- **La IA redacta, no calcula.** Todas las cifras salen de `core.js`. El modelo recibe un JSON con los números ya calculados y la instrucción de no usar ninguno más. Así el resumen no puede inventar una venta.
- **El resumen siempre sale.** Si no hay clave de API o la llamada falla, se envía la versión por reglas.
- **Agregar otra fuente es escribir un conector.** Cualquier plataforma que entregue pedidos en el formato normalizado (ver la cabecera de `core.js`) usa el mismo tablero y las mismas alertas.
- **Los días se cortan en la hora del negocio**, no en UTC (`TZ_OFFSET_MINUTES`).
- **Una tienda caída no tumba el panel.** Si una falla, se muestran las demás y un aviso con el error.

## Conectar datos reales

Copia `.env.example` como `.env` y `stores.example.json` como `stores.json`. Ninguno de los dos se sube al repositorio.

### Shopify

1. Crea una app en el [Dev Dashboard](https://shopify.dev/docs/apps/build/dev-dashboard) de la organización dueña de las tiendas e instálala en cada una.
2. Permisos: `read_orders`, `read_products`, `read_inventory`.
3. En `stores.json` pon el dominio `*.myshopify.com` con el `clientId` y `clientSecret` de la app. El servidor pide el token con *client credentials* y lo renueva antes de que venza (dura 24 horas).
4. Si la tienda tiene una app personalizada antigua con token fijo (`shpat_...`), usa `accessToken` en lugar del par anterior.

Se usa la versión `2026-10` de la API (`SHOPIFY_API_VERSION`). Shopify entrega por defecto los pedidos de los últimos 60 días, que es justo la ventana que usa el panel.

### WhatsApp

1. En Meta for Developers, agrega WhatsApp a una app y toma el identificador del número y un token de usuario del sistema.
2. Completa `WHATSAPP_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID` y `WHATSAPP_TO`.
3. El texto libre solo llega si el destinatario le escribió al número en las últimas 24 horas. Para el envío programado crea una plantilla aprobada con una variable en el cuerpo y ponla en `WHATSAPP_TEMPLATE`.

Los destinatarios se definen en el servidor. El navegador nunca decide a qué número se envía.

### IA

Pon `ANTHROPIC_API_KEY`. El modelo se cambia con `AI_MODEL`.

### Envío programado

`DAILY_BRIEF_AT=08:00` envía el resumen todos los días a esa hora local.

## Seguridad

- Define `PANEL_PASSWORD` antes de publicar el panel: todo queda detrás de usuario y clave.
- Los tokens viven en `.env` y `stores.json`, fuera del repositorio, y nunca llegan al navegador.
- El token de cada tienda solo se envía a dominios `*.myshopify.com`.
- Los nombres de tiendas y productos se insertan como texto, no como HTML.

## Tests

```bash
npm test
```

Cubren el cálculo de métricas, el corte de días por zona horaria, cada regla de alerta, el filtro de tiendas, el resumen, la normalización de pedidos de Shopify y el armado de mensajes de WhatsApp.

## Límites actuales y siguientes pasos

- El gráfico distingue hasta ocho tiendas por color.
- Se asume una sola moneda entre tiendas.
- La lectura es por consulta paginada con caché de 5 minutos. Para tiendas de mucho volumen el siguiente paso es usar *bulk operations* y webhooks de pedidos.
- Siguientes conectores: Dropi (guías y novedades de entrega), Meta Ads y TikTok Ads (gasto y retorno por tienda), y respuesta a preguntas por WhatsApp sobre los datos del panel.

---

Hecho por David Galeano · [DG Software Solutions](https://www.dgsoftwaresolution.com)
